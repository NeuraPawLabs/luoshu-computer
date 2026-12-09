import {createServer} from 'node:http';
import {expect,test} from 'vitest';
import {discoverModelProviders} from '../../src/runtime/model-providers.js';

test('discovers models using the configured API and merges duplicate aliases for a backend',async()=>{
 const server=createServer((request,response)=>{
  if(request.url !== '/api/v1/models') {response.writeHead(404).end();return;}
  response.setHeader('content-type','application/json');
  response.end(JSON.stringify({data:[{id:'demo'},{id:'demo'}]}));
 });
 await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
 try {
  const address=server.address();if(!address||typeof address==='string')throw Error('missing address');
  const base_url=`http://127.0.0.1:${address.port}/api/v1`;
  const inventory=await discoverModelProviders([
   {source_id:'a',base_url,api_key:'private-api-key',protocols:['anthropic_messages']},
   {source_id:'b',base_url,api_key:'private-api-key',protocols:['openai_chat_completions']},
  ],new AbortController().signal);
  expect(inventory.models).toMatchObject([{model_id:'demo',protocols:['anthropic_messages','openai_chat_completions'],status:'ready'}]);
  expect(JSON.stringify(inventory.models)).not.toContain('private-api-key');
  const model=inventory.models[0]!;
  expect(inventory.route({...model,client_protocol:'anthropic_messages'})?.base_url).toBe(base_url);
  expect(inventory.route({...model,client_protocol:'openai_responses'})).toBeUndefined();
 } finally {server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}
});

import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {WebSocketServer,type WebSocket} from 'ws';
import {WorkerClient} from '../../src/runtime/client.js';
import {buildEnvironmentReport,loadWorkerConfig,writeWorkerConfig} from '../../src/runtime/environment.js';
import {PROTOCOL_VERSION,workerMessageSchema,type WorkerMessage,type ServerMessage} from '../../src/protocol/index.js';
import {saveWorkerConfig} from '../helpers/worker-config.js';

test('Engine source credentials stay in memory and source updates replace the catalog',async()=>{
 const state=await mkdtemp(join(tmpdir(),'luoshu-model-sources-'));
 const requests:string[]=[];
 const http=createServer((request,response)=>{
  requests.push(`${request.url} ${request.headers.authorization}`);
  response.setHeader('content-type','application/json');
  response.end(JSON.stringify({data:[{id:request.url==='/second/models'?'second':'first'}]}));
 });
 const wss=new WebSocketServer({server:http});
 await new Promise<void>(resolve=>http.listen(0,'127.0.0.1',resolve));
 const address=http.address();if(!address||typeof address==='string')throw Error('missing address');
 const origin=`http://127.0.0.1:${address.port}`;
 const config=await saveWorkerConfig(state,{url:origin,model_direct_host:null});
 await writeWorkerConfig(state,{...config,legacy_model_sources:[{base_url:origin,api_key:'local-key'}]} as typeof config);
 expect(await loadWorkerConfig(state)).not.toHaveProperty('legacy_model_sources');
 expect(await readFile(join(state,'config.json'),'utf8')).not.toContain('local-key');
 const report=await buildEnvironmentReport({probe:async()=>undefined});
 const frames:WorkerMessage[]=[];
 let socket:WebSocket|undefined;
 wss.on('connection',peer=>{
  socket=peer;
  peer.on('message',raw=>{
   const frame=workerMessageSchema.parse(JSON.parse(raw.toString()));
   frames.push(frame);
   if(frame.type==='auth')peer.send(JSON.stringify({type:'welcome',device_id:config.worker_id,connection_generation:1,heartbeat_ms:60000}));
  });
  peer.send(JSON.stringify({type:'challenge',nonce:'test',connection_generation:1,protocol_version:PROTOCOL_VERSION}));
 });
 const client=new WorkerClient({stateDir:state,config,describe:async()=>report,assertAuthorized:()=>{},onReady:()=>{},onRevoked:()=>{},
  development:{attach:()=>({detach:()=>{},receive:()=>{}})} as never});
 const send=(frame:ServerMessage)=>socket!.send(JSON.stringify(frame));
 const catalogs=()=>frames.filter((frame):frame is Extract<WorkerMessage,{type:'model_catalog'}>=>frame.type==='model_catalog');
 const source=(revision:number,base_url:string|null)=>({type:'model_source_config' as const,source_id:'source',revision,base_url,
  protocols:base_url?['openai_chat_completions' as const]:[],source_token:base_url?'a'.repeat(43):null,expires_at:Date.now()+60000});
 client.start();
 try{
  await expect.poll(()=>frames.some(frame=>frame.type==='heartbeat')).toBe(true);
  send(source(1,`${origin}/first`));
  await expect.poll(()=>frames.some(frame=>frame.type==='model_source_credentials_request')).toBe(true);
  expect(requests).toEqual([]);
  send({type:'model_source_credentials',source_id:'source',revision:1,api_key:'private-first-key'});
  await expect.poll(()=>catalogs().at(-1)?.models[0]?.model_id).toBe('first');
  expect(requests).toContain('/first/models Bearer private-first-key');
  send(source(2,`${origin}/second`));
  send({type:'model_source_credentials',source_id:'source',revision:1,api_key:'stale-key'});
  send({type:'model_source_credentials',source_id:'source',revision:2,api_key:'private-second-key'});
  await expect.poll(()=>catalogs().at(-1)?.models[0]?.model_id).toBe('second');
  expect(requests).toContain('/second/models Bearer private-second-key');
  expect(requests.some(request=>request.includes('stale-key'))).toBe(false);
  send(source(3,null));
  await expect.poll(()=>catalogs().at(-1)?.models).toEqual([]);
  send(source(2,`${origin}/first`));
  send({type:'model_source_credentials',source_id:'source',revision:2,api_key:'stale-key'});
  send({type:'model_catalog_request',request_id:'after-tombstone'});
  const previousRevision=catalogs().at(-1)!.revision;
  await expect.poll(()=>catalogs().at(-1)?.revision).toBeGreaterThan(previousRevision);
  expect(catalogs().at(-1)?.models).toEqual([]);
  expect(catalogs().map(frame=>frame.revision)).toEqual([...catalogs().keys()].map(index=>index+1));
  expect(JSON.stringify(catalogs())).not.toContain('private-');
  expect(JSON.stringify(catalogs())).not.toContain('api_key');
  expect(await readFile(join(state,'config.json'),'utf8')).not.toContain('private-');
 }finally{
  client.close();
  for(const peer of wss.clients)peer.terminate();
  await new Promise<void>(resolve=>wss.close(()=>resolve()));
  http.closeAllConnections();
  await new Promise<void>(resolve=>http.close(()=>resolve()));
  await rm(state,{recursive:true,force:true});
 }
});

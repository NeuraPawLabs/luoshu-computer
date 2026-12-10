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
import {buildEnvironmentReport} from '../../src/runtime/environment.js';
import {PROTOCOL_VERSION,workerMessageSchema,type WorkerMessage,type ServerMessage} from '../../src/protocol/index.js';
import {saveWorkerConfig} from '../helpers/worker-config.js';

test('Worker discovers local model endpoints from its environment and keeps secrets out of catalogs',async()=>{
 const state=await mkdtemp(join(tmpdir(),'luoshu-local-models-'));
 const requests:string[]=[];
 const http=createServer((request,response)=>{
  requests.push(`${request.url} ${request.headers.authorization}`);
  response.setHeader('content-type','application/json');
  response.end(JSON.stringify({data:[{id:'local-model'}]}));
 });
 const wss=new WebSocketServer({server:http});
 await new Promise<void>(resolve=>http.listen(0,'127.0.0.1',resolve));
 const address=http.address();if(!address||typeof address==='string')throw Error('missing address');
 const origin=`http://127.0.0.1:${address.port}`;
 const config=await saveWorkerConfig(state,{url:origin,model_direct_host:null});
 const previousBase=process.env.OPENAI_BASE_URL,previousKey=process.env.OPENAI_API_KEY;
 process.env.OPENAI_BASE_URL=`${origin}/v1`;
 process.env.OPENAI_API_KEY='private-local-key';
 const report=await buildEnvironmentReport({probe:async()=>undefined});
 const frames:WorkerMessage[]=[];
 let socket:WebSocket|undefined;
 wss.on('connection',peer=>{
  socket=peer;
  peer.on('message',raw=>{
   const frame=workerMessageSchema.parse(JSON.parse(raw.toString()));
   frames.push(frame);
   if(frame.type==='auth'){
    peer.send(JSON.stringify({type:'welcome',device_id:config.worker_id,connection_generation:1,heartbeat_ms:60000}));
   }
  });
  peer.send(JSON.stringify({type:'challenge',nonce:'test',connection_generation:1,protocol_version:PROTOCOL_VERSION}));
 });
 const client=new WorkerClient({stateDir:state,config,describe:async()=>report,assertAuthorized:()=>{},onReady:()=>{},onRevoked:()=>{},
  development:{attach:()=>({detach:()=>{},receive:()=>{}})} as never});
 const send=(frame:ServerMessage)=>socket!.send(JSON.stringify(frame));
 const catalogs=()=>frames.filter((frame):frame is Extract<WorkerMessage,{type:'model_catalog'}>=>frame.type==='model_catalog');
 client.start();
 try{
  await expect.poll(()=>frames.some(frame=>frame.type==='heartbeat')).toBe(true);
  await expect.poll(()=>catalogs().at(-1)?.models[0]?.model_id).toBe('local-model');
  expect(requests).toContain('/v1/models Bearer private-local-key');
  expect(JSON.stringify(catalogs())).not.toContain('private-local-key');
  expect(JSON.stringify(catalogs())).not.toContain('api_key');
  expect(catalogs().every(frame=>frame.type==='model_catalog')).toBe(true);
  expect(await readFile(join(state,'config.json'),'utf8')).not.toContain('private-local-key');
  send({type:'model_catalog_request',request_id:'refresh'});
  await expect.poll(()=>catalogs().length).toBeGreaterThan(1);
 }finally{
  if(previousBase===undefined)delete process.env.OPENAI_BASE_URL;else process.env.OPENAI_BASE_URL=previousBase;
  if(previousKey===undefined)delete process.env.OPENAI_API_KEY;else process.env.OPENAI_API_KEY=previousKey;
  client.close();
  for(const peer of wss.clients)peer.terminate();
  await new Promise<void>(resolve=>wss.close(()=>resolve()));
  http.closeAllConnections();
  await new Promise<void>(resolve=>http.close(()=>resolve()));
  await rm(state,{recursive:true,force:true});
 }
});

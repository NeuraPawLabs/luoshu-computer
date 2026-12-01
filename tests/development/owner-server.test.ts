import {expect,test} from 'vitest';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {OwnerAccess} from '../../src/development/owner-access.js';
import {startOwnerDevelopmentServer} from '../../src/development/owner-server.js';

const owner={issuer:'https://accounts.example.test',subject:'owner-id'};
const origin='https://console.example.test';
async function fixture(){
 const root=await mkdtemp(join(tmpdir(),'native-server-'));const access=new OwnerAccess(root);
 const agent=join(root,'agent');await writeFile(agent,'#!/usr/bin/env node\nprocess.stdin.setEncoding("utf8");process.stdin.on("data",d=>process.stdout.write("echo:"+d));\n',{mode:0o700});
 const server=await startOwnerDevelopmentServer({stateDir:root,roots:[root],agentPaths:{codex:agent},port:0,origins:[origin]});
 const request=(path:string,body:unknown,credential?:string,requestOrigin=origin)=>fetch(server.url+path,{method:'POST',headers:{'Content-Type':'application/json',Origin:requestOrigin,...(credential?{Authorization:`Bearer ${credential}`}:{})},body:JSON.stringify(body)});
 const pair=async()=>{const proof=access.preparePair(owner);return (await request('/native/v1/pair',{proof:proof.proof})).json() as Promise<{credential:string;credential_id:string;generation:string}>;};
 return {root,access,server,request,pair,close:async()=>{await server.close();access.close();await rm(root,{recursive:true,force:true});}};
}

test('all native reads and writes require the dedicated owner credential and explicit browser origin',async()=>{
 const f=await fixture();try{
  for(const body of [{action:'roots'},{action:'list',path:f.root},{action:'active_sessions'},{action:'read',session_id:'leaked',after:0},{action:'input',session_id:'leaked',data:'secret'},{action:'stop',session_id:'leaked'}]){
   const denied=await f.request('/native/v1/commands',body,'engine-token');expect(denied.status).toBe(401);expect(await denied.json()).toEqual({error:'Unauthorized'});
  }
  const paired=await f.pair();const result=await f.request('/native/v1/commands',{action:'roots'},paired.credential);
  expect(result.headers.get('Access-Control-Allow-Origin')).toBe(origin);expect(result.headers.get('Cache-Control')).toBe('no-store');expect(await result.json()).toEqual({action:'roots',roots:[f.root]});
  const denied=await f.request('/native/v1/commands',{action:'roots'},paired.credential,'https://evil.test');expect(denied.status).toBe(403);expect(denied.headers.get('Access-Control-Allow-Origin')).toBeNull();
  const preflight=await fetch(f.server.url+'/native/v1/commands',{method:'OPTIONS',headers:{Origin:origin,'Access-Control-Request-Method':'POST','Access-Control-Request-Headers':'authorization,content-type'}});
  expect(preflight.status).toBe(204);expect(preflight.headers.get('Access-Control-Allow-Origin')).toBe(origin);expect(preflight.headers.get('Access-Control-Allow-Headers')).toContain('Authorization');
 }finally{await f.close();}
});

test('terminal survives a disconnected client, rejects revoked reads and input, and reconnects by cursor',async()=>{
 const f=await fixture();try{
  const paired=await f.pair();
  const call=async(body:unknown)=>{const response=await f.request('/native/v1/commands',body,paired.credential);expect(response.status).toBe(200);return response.json();};
  expect(await call({action:'open',session_id:'local',agent:'codex',cwd:f.root,mode:'new',cols:80,rows:24})).toMatchObject({action:'open',session:{id:'local',status:'running'}});
  await call({action:'input',session_id:'local',data:'hello\n'});
  await expect.poll(async()=>JSON.stringify(await call({action:'read',session_id:'local',after:0}))).toContain('echo:hello');
  f.access.revoke(paired.credential_id);
  for(const action of [{action:'read',session_id:'local',after:0},{action:'input',session_id:'local',data:'forbidden'}])expect((await f.request('/native/v1/commands',action,paired.credential)).status).toBe(401);
  const next=await f.pair();const active=await f.request('/native/v1/commands',{action:'active_sessions'},next.credential);expect(await active.json()).toMatchObject({sessions:[{id:'local',status:'running'}]});
 }finally{await f.close();}
});

test('rebinding isolates the previous native process catalog and rejects old sessions',async()=>{
 const f=await fixture();try{
  const paired=await f.pair();await f.request('/native/v1/commands',{action:'open',session_id:'old',agent:'codex',cwd:f.root,mode:'new',cols:80,rows:24},paired.credential);
  f.access.unbind();const proof=f.access.preparePair({...owner,subject:'new-owner'});const next=await (await f.request('/native/v1/pair',{proof:proof.proof})).json() as any;
  expect(next.generation).not.toBe(paired.generation);
  expect(await (await f.request('/native/v1/commands',{action:'active_sessions'},next.credential)).json()).toMatchObject({sessions:[]});
  expect((await f.request('/native/v1/commands',{action:'read',session_id:'old',after:0},next.credential)).status).toBe(400);
 }finally{await f.close();}
});

test('non-loopback listeners require explicit TLS and wildcard browser origins are rejected',async()=>{
 const root=await mkdtemp(join(tmpdir(),'native-server-config-'));try{
  await expect(startOwnerDevelopmentServer({stateDir:root,roots:[root],host:'0.0.0.0',port:0})).rejects.toThrow(/TLS/);
  await expect(startOwnerDevelopmentServer({stateDir:root,roots:[root],origins:['*'],port:0})).rejects.toThrow(/origin/i);
 }finally{await rm(root,{recursive:true,force:true});}
});

test('an old owner request delayed while sending its body cannot tear down the new owner generation',async()=>{
 const {request}=await import('node:http');const f=await fixture();try{
  const old=await f.pair();const body=JSON.stringify({action:'active_sessions'});
  const delayed=request(f.server.url+'/native/v1/commands',{method:'POST',headers:{Authorization:`Bearer ${old.credential}`,'Content-Type':'application/json','Content-Length':Buffer.byteLength(body)}});
  const response=new Promise<number>((resolve,reject)=>{delayed.on('response',res=>{res.resume();resolve(res.statusCode!);});delayed.on('error',reject);});
  delayed.write(body.slice(0,1));await new Promise(resolve=>setTimeout(resolve,20));
  f.access.unbind();const proof=f.access.preparePair({...owner,subject:'new-owner'});const next=await (await f.request('/native/v1/pair',{proof:proof.proof})).json() as any;
  await f.request('/native/v1/commands',{action:'open',session_id:'new-process',agent:'codex',cwd:f.root,mode:'new',cols:80,rows:24},next.credential);
  delayed.end(body.slice(1));expect(await response).toBe(401);
  expect(await (await f.request('/native/v1/commands',{action:'active_sessions'},next.credential)).json()).toMatchObject({sessions:[{id:'new-process',status:'running'}]});
 }finally{await f.close();}
});

test('revoked pairing proof and caller-supplied identity never disclose binding metadata',async()=>{
 const f=await fixture();try{
  const proof=f.access.preparePair(owner);f.access.unbind();
  for(const body of [{proof:proof.proof},{proof:'unknown',owner},{proof:'unknown',subject:owner.subject}]){
   const response=await f.request('/native/v1/pair',body);expect(response.status).toBe(401);expect(await response.json()).toEqual({error:'Unauthorized'});
  }
 }finally{await f.close();}
});

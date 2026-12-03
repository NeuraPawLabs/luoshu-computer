import {expect,test} from 'vitest';
import {randomUUID} from 'node:crypto';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {OwnerAccess} from '../../src/development/owner-access.js';
import {startOwnerDevelopmentServer} from '../../src/development/owner-server.js';

const owner={issuer:'https://accounts.example.test',subject:'owner-id'};
const origin=owner.issuer;
async function fixture(){
 const root=await mkdtemp(join(tmpdir(),'native-server-'));const access=new OwnerAccess(root);
 const agent=join(root,'agent');await writeFile(agent,'#!/usr/bin/env node\nprocess.stdin.setEncoding("utf8");process.stdin.on("data",d=>process.stdout.write("echo:"+d));\n',{mode:0o700});
 const server=await startOwnerDevelopmentServer({stateDir:root,roots:[root],agentPaths:{codex:agent}});
 const request=(path:string,body:unknown,credential?:string,requestOrigin=origin)=>fetch(server.url+path,{method:'POST',headers:{'Content-Type':'application/json',Origin:requestOrigin,...(credential?{Authorization:`Bearer ${credential}`}:{})},body:JSON.stringify(body)});
 const device=randomUUID();
 const authorize=(subject=owner.subject)=>{
  const {binding_id}=access.bindDevelopment({...owner,subject},device),iat=Date.now();
  return access.redeemDevelopmentTicket({iss:origin,sub:subject,aud:origin,device_id:device,binding_id,iat,exp:iat+60_000,jti:randomUUID()});
 };
 access.bindDevelopment(owner,device);
 return {root,access,server,request,authorize,close:async()=>{await server.close();access.close();await rm(root,{recursive:true,force:true});}};
}

test('all native reads and writes require the dedicated owner credential and the bound relay origin',async()=>{
 const f=await fixture();try{
  for(const body of [{action:'roots'},{action:'list',path:f.root},{action:'active_sessions'},{action:'read',session_id:'leaked',after:0},{action:'input',session_id:'leaked',data:'secret'},{action:'stop',session_id:'leaked'}]){
   const denied=await f.request('/native/v1/commands',body,'engine-token');expect(denied.status).toBe(401);expect(await denied.json()).toEqual({error:'Unauthorized'});
  }
  const paired=f.authorize();const result=await f.request('/native/v1/commands',{action:'roots'},paired.credential);
  expect(result.headers.get('Cache-Control')).toBe('no-store');expect(await result.json()).toEqual({action:'roots',roots:[f.root]});
  const denied=await f.request('/native/v1/commands',{action:'roots'},paired.credential,'https://evil.test');expect(denied.status).toBe(403);expect(denied.headers.get('Access-Control-Allow-Origin')).toBeNull();
  expect(new URL(f.server.url).hostname).toBe('127.0.0.1');
  expect((await f.request('/native/v1/pair',{proof:'obsolete'})).status).toBe(404);
 }finally{await f.close();}
});

test('terminal survives a disconnected client, rejects revoked reads and input, and reconnects by cursor',async()=>{
 const f=await fixture();try{
  const paired=f.authorize();
  const call=async(body:unknown)=>{const response=await f.request('/native/v1/commands',body,paired.credential);expect(response.status).toBe(200);return response.json();};
  expect(await call({action:'open',session_id:'local',agent:'codex',cwd:f.root,mode:'new',cols:80,rows:24})).toMatchObject({action:'open',session:{id:'local',status:'running'}});
  await call({action:'input',session_id:'local',data:'hello\n'});
  await expect.poll(async()=>JSON.stringify(await call({action:'read',session_id:'local',after:0}))).toContain('echo:hello');
  f.access.revoke(paired.credential_id);
  for(const action of [{action:'read',session_id:'local',after:0},{action:'input',session_id:'local',data:'forbidden'}])expect((await f.request('/native/v1/commands',action,paired.credential)).status).toBe(401);
  const next=f.authorize();const active=await f.request('/native/v1/commands',{action:'active_sessions'},next.credential);expect(await active.json()).toMatchObject({sessions:[{id:'local',status:'running'}]});
 }finally{await f.close();}
});

test('rebinding isolates the previous native process catalog and rejects old sessions',async()=>{
 const f=await fixture();try{
  const paired=f.authorize();await f.request('/native/v1/commands',{action:'open',session_id:'old',agent:'codex',cwd:f.root,mode:'new',cols:80,rows:24},paired.credential);
  f.access.unbind();const next=f.authorize('new-owner');
  expect(next.generation).not.toBe(paired.generation);
  expect(await (await f.request('/native/v1/commands',{action:'active_sessions'},next.credential)).json()).toMatchObject({sessions:[]});
  expect((await f.request('/native/v1/commands',{action:'read',session_id:'old',after:0},next.credential)).status).toBe(400);
 }finally{await f.close();}
});

test('an old owner request delayed while sending its body cannot tear down the new owner generation',async()=>{
 const {request}=await import('node:http');const f=await fixture();try{
  const old=f.authorize();const body=JSON.stringify({action:'active_sessions'});
  const delayed=request(f.server.url+'/native/v1/commands',{method:'POST',headers:{Authorization:`Bearer ${old.credential}`,Origin:origin,'Content-Type':'application/json','Content-Length':Buffer.byteLength(body)}});
  const response=new Promise<number>((resolve,reject)=>{delayed.on('response',res=>{res.resume();resolve(res.statusCode!);});delayed.on('error',reject);});
  delayed.write(body.slice(0,1));await new Promise(resolve=>setTimeout(resolve,20));
  f.access.unbind();const next=f.authorize('new-owner');
  await f.request('/native/v1/commands',{action:'open',session_id:'new-process',agent:'codex',cwd:f.root,mode:'new',cols:80,rows:24},next.credential);
  delayed.end(body.slice(1));expect(await response).toBe(401);
  expect(await (await f.request('/native/v1/commands',{action:'active_sessions'},next.credential)).json()).toMatchObject({sessions:[{id:'new-process',status:'running'}]});
 }finally{await f.close();}
});

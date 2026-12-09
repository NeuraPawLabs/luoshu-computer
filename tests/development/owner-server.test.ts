import {expect,test} from 'vitest';
import {randomUUID} from 'node:crypto';
import {mkdir,mkdtemp,writeFile,rm,symlink} from 'node:fs/promises';
import Database from 'better-sqlite3';
import {join,dirname} from 'node:path';
import {tmpdir} from 'node:os';
import {OwnerAccess} from '../../src/development/owner-access.js';
import {startOwnerDevelopmentServer} from '../../src/development/owner-server.js';
import type {OwnerServerOptions} from '../../src/development/owner-server.js';

const owner={issuer:'https://accounts.example.test',subject:'owner-id'};
const origin=owner.issuer;
async function fixture(options?:(root:string)=>Promise<Partial<OwnerServerOptions>>){
 const root=await mkdtemp(join(tmpdir(),'native-server-'));const access=new OwnerAccess(root);
 const agent=join(root,'agent');await writeFile(agent,'#!/usr/bin/env node\nprocess.stdin.setEncoding("utf8");process.stdin.on("data",d=>process.stdout.write("echo:"+d));\n',{mode:0o700});
 const codexHome=join(root,'owner-codex');await mkdir(codexHome);
 const db=new Database(join(codexHome,'state_1.sqlite'));
 db.exec('CREATE TABLE threads (id TEXT, cwd TEXT, rollout_path TEXT, archived INTEGER)');
 db.prepare('INSERT INTO threads VALUES (?, ?, NULL, 0)').run('native-owner',root);db.close();
 const server=await startOwnerDevelopmentServer({stateDir:root,agentPaths:{codex:agent},shell:'/bin/bash',
  environment:{HOME:root,CODEX_HOME:codexHome,PATH:`${dirname(process.execPath)}:/usr/bin:/bin`},...await options?.(root)});
 const request=(path:string,body:unknown,credential?:string,requestOrigin=origin)=>fetch(server.url+path,{method:'POST',headers:{'Content-Type':'application/json',Origin:requestOrigin,...(credential?{Authorization:`Bearer ${credential}`}:{})},body:JSON.stringify(body)});
 const device=randomUUID();
 const authorize=(subject=owner.subject)=>{
  const {binding_id}=access.bindDevelopment({...owner,subject},device),iat=Date.now();
  return access.redeemDevelopmentTicket({iss:origin,sub:subject,aud:origin,device_id:device,binding_id,iat,exp:iat+60_000,jti:randomUUID()});
 };
 access.bindDevelopment(owner,device);
 return {root,access,server,request,authorize,close:async()=>{await server.close();access.close();await rm(root,{recursive:true,force:true});}};
}

test('the owner workbench uses the same Shell environment, Agent profiles and history as the local project',async()=>{
 const f=await fixture(async home=>{
  const cwd=join(home,'project');
  const second=join(home,'other-project');
  const custom=join(home,'custom-project');
  const bin=join(home,'tools');
  const projectBin=join(cwd,'bin');
  const codexHome=join(home,'codex-profile');
  const customCodexHome=join(custom,'local-profile');
  const openCodeHome=join(home,'custom-data','opencode');
  await Promise.all([projectBin,second,bin,codexHome,openCodeHome,customCodexHome].map(path=>mkdir(path,{recursive:true})));
  const linked=join(home,'linked-project');
  await symlink(tmpdir(),linked);
  const rollout=join(codexHome,'history.jsonl');
  await writeFile(rollout,JSON.stringify({type:'response_item',payload:{type:'message',role:'user',content:[{type:'input_text',text:'original local conversation'}]}})+'\n');
  const codex=new Database(join(codexHome,'state_99.sqlite'));
  try {
   codex.exec('CREATE TABLE threads (id TEXT, cwd TEXT, title TEXT, rollout_path TEXT, created_at INTEGER, updated_at INTEGER, archived INTEGER, source TEXT, first_user_message TEXT)');
   codex.prepare('INSERT INTO threads VALUES (?,?,?,?,1,2,0,?,NULL)').run('local-codex',cwd,'Local Codex',rollout,'cli');
  } finally {codex.close();}
  const customCodex=new Database(join(customCodexHome,'state_99.sqlite'));
  try {
   customCodex.exec('CREATE TABLE threads (id TEXT, cwd TEXT, title TEXT, created_at INTEGER, updated_at INTEGER, archived INTEGER)');
   customCodex.prepare('INSERT INTO threads VALUES (?,?,?,1,6,0)').run('custom-codex',custom,'Project profile');
  } finally {customCodex.close();}
  const opencode=new Database(join(openCodeHome,'opencode.db'));
  try {
   opencode.exec('CREATE TABLE session (id TEXT, directory TEXT, title TEXT, time_created INTEGER, time_updated INTEGER, time_archived INTEGER)');
   opencode.prepare('INSERT INTO session VALUES (?,?,?,1,2,NULL)').run('local-opencode',cwd,'Local OpenCode');
   opencode.prepare('INSERT INTO session VALUES (?,?,?,1,5,NULL)').run('second-opencode',second,'Other project');
   opencode.prepare('INSERT INTO session VALUES (?,?,?,1,8,NULL)').run('outside-opencode',tmpdir(),'Outside project directory');
   opencode.prepare('INSERT INTO session VALUES (?,?,?,1,9,NULL)').run('linked-opencode',linked,'Disallowed symbolic link');
  } finally {opencode.close();}
  await writeFile(join(home,'.bashrc'),`echo 'interactive banner'\nexport PATH="${bin}:$PATH"\nexport CODEX_HOME="${codexHome}"\nexport XDG_DATA_HOME="${join(home,'custom-data')}"\nexport XDG_CONFIG_HOME="${join(home,'custom-config')}"\nexport GIT_SSH_COMMAND='ssh -F local-config'\n`);
  const agent=`#!/bin/sh\nprintf '%s|%s|%s|%s|%s|%s|%s\\n' "$PWD" "$CODEX_HOME" "$XDG_CONFIG_HOME" "$XDG_DATA_HOME" "$GIT_SSH_COMMAND" "$PROJECT_ENV" "$*"\n`;
  await Promise.all([
   ...['codex','opencode'].map(name=>writeFile(join(projectBin,name),agent,{mode:0o700})),
   writeFile(join(bin,'mise'),`#!/bin/sh\n[ "$1" = exec ] && [ "$2" = -- ] || exit 1\nshift 2\nif [ "$PWD" = '${cwd}' ]; then export PATH="./bin:$PATH" MISE_TEST=loaded; fi\nexec "$@"\n`,{mode:0o700}),
   writeFile(join(bin,'direnv'),`#!/bin/sh\n[ "$1" = exec ] && [ "$2" = "$PWD" ] || exit 1\nshift 2\nif [ "$MISE_TEST" = loaded ]; then export PROJECT_ENV=loaded; fi\nif [ "$PWD" = '${custom}' ]; then export CODEX_HOME='${customCodexHome}'; fi\nexec "$@"\n`,{mode:0o700}),
  ]);
  return {agentPaths:{},shell:'/bin/bash',environment:{HOME:home,PATH:'/usr/bin:/bin',TERM:'xterm-256color'}};
 });
 try {
  const {credential}=f.authorize(),cwd=join(f.root,'project');
  const call=async(body:unknown)=>{
   const response=await f.request('/native/v1/commands',body,credential);
   const result=await response.json();
   expect(response.status,JSON.stringify(result)).toBe(200);
   return result;
  };
  const listed=await call({action:'sessions',path:cwd});
  expect(listed.sessions.map((item:{id:string})=>item.id)).toEqual(['local-codex','local-opencode']);
  const catalog=await call({action:'session_catalog',recent_paths:[]});
  expect(catalog.sessions.map((item:{id:string})=>item.id)).toEqual(['local-codex','outside-opencode','second-opencode','local-opencode']);
  const withProject=await call({action:'session_catalog',recent_paths:[join(f.root,'custom-project'),join(f.root,'linked-project'),tmpdir()]});
  expect(withProject.sessions.map((item:{id:string})=>item.id)).toEqual(['custom-codex','local-codex','outside-opencode','second-opencode','local-opencode']);
  expect((await call({action:'history',path:cwd,agent:'codex',engine_session_id:'local-codex'})).messages).toMatchObject([{role:'user',text:'original local conversation'}]);
  expect(await call({action:'agents',path:f.root})).toMatchObject({agents:[]});
  expect(await call({action:'agents',path:cwd})).toMatchObject({agents:['codex','opencode']});
  for(const [agent,id,args] of [['codex','local-codex','resume local-codex'],['opencode','local-opencode','--session local-opencode']] as const){
   await call({action:'open',session_id:agent,agent,cwd,mode:'resume',engine_session_id:id,cols:80,rows:24});
   await expect.poll(async()=>JSON.stringify(await call({action:'read',session_id:agent,after:0}))).toContain(
    [cwd,join(f.root,'codex-profile'),join(f.root,'custom-config'),join(f.root,'custom-data'),'ssh -F local-config','loaded',args].join('|'));
  }
 }finally{await f.close();}
});

test('all native reads and writes require the dedicated owner credential and the bound relay origin',async()=>{
 const f=await fixture();try{
  for(const body of [{action:'list'},{action:'list',path:f.root},{action:'session_catalog',recent_paths:[]},{action:'active_sessions'},{action:'read',session_id:'leaked',after:0},{action:'input',session_id:'leaked',data:'secret'},{action:'stop',session_id:'leaked'}]){
   const denied=await f.request('/native/v1/commands',body,'engine-token');expect(denied.status).toBe(401);expect(await denied.json()).toEqual({error:'Unauthorized'});
  }
  const paired=f.authorize();const result=await f.request('/native/v1/commands',{action:'list',path:f.root},paired.credential);
  expect(result.headers.get('Cache-Control')).toBe('no-store');expect(await result.json()).toMatchObject({action:'list',path:f.root});
  const denied=await f.request('/native/v1/commands',{action:'list',path:f.root},paired.credential,'https://evil.test');expect(denied.status).toBe(403);expect(denied.headers.get('Access-Control-Allow-Origin')).toBeNull();
  expect(new URL(f.server.url).hostname).toBe('127.0.0.1');
  expect((await f.request('/native/v1/pair',{proof:'obsolete'})).status).toBe(404);
 }finally{await f.close();}
});

test('terminal survives a disconnected client, rejects revoked reads and input, and reconnects by cursor',async()=>{
 const f=await fixture();try{
  const paired=f.authorize();
  const call=async(body:unknown)=>{const response=await f.request('/native/v1/commands',body,paired.credential);expect(response.status).toBe(200);return response.json();};
  expect(await call({action:'open',session_id:'local',agent:'codex',cwd:f.root,mode:'resume',engine_session_id:'native-owner',cols:80,rows:24})).toMatchObject({action:'open',session:{id:'local',status:'running'}});
  await call({action:'input',session_id:'local',data:'hello\n'});
  await expect.poll(async()=>JSON.stringify(await call({action:'read',session_id:'local',after:0}))).toContain('echo:hello');
  f.access.revoke(paired.credential_id);
  for(const action of [{action:'read',session_id:'local',after:0},{action:'input',session_id:'local',data:'forbidden'}])expect((await f.request('/native/v1/commands',action,paired.credential)).status).toBe(401);
  const next=f.authorize();const active=await f.request('/native/v1/commands',{action:'active_sessions'},next.credential);expect(await active.json()).toMatchObject({sessions:[{id:'local',status:'running'}]});
 }finally{await f.close();}
});

test('a pending terminal read returns new PTY output without waiting for its deadline',async()=>{
 const f=await fixture();try{
  const {credential}=f.authorize();
  const command=(body:unknown)=>f.request('/native/v1/commands',body,credential);
  expect((await command({action:'open',session_id:'live',agent:'codex',cwd:f.root,mode:'resume',engine_session_id:'native-owner',cols:80,rows:24})).status).toBe(200);
  let returned=false;
  const output=command({action:'read',session_id:'live',after:0,wait_ms:2000}).then(response=>{returned=true;return response;});
  await new Promise(resolve=>setTimeout(resolve,50));
  expect(returned).toBe(false);
  expect((await command({action:'input',session_id:'live',data:'render now\n'})).status).toBe(200);
  await expect.poll(()=>returned,{timeout:1000,interval:25}).toBe(true);
  const response=await output;
  expect(response.status).toBe(200);
  const result=await response.json();
  expect(result.chunks.map((chunk:{data:string})=>chunk.data).join('')).toContain('render now');
  const idle=await command({action:'read',session_id:'live',after:result.next_sequence-1,wait_ms:30});
  expect(idle.status).toBe(200);
  await idle.json();
 }finally{await f.close();}
});

test('rebinding isolates the previous native process catalog and rejects old sessions',async()=>{
 const f=await fixture();try{
  const paired=f.authorize();await f.request('/native/v1/commands',{action:'open',session_id:'old',agent:'codex',cwd:f.root,mode:'resume',engine_session_id:'native-owner',cols:80,rows:24},paired.credential);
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
  await f.request('/native/v1/commands',{action:'open',session_id:'new-process',agent:'codex',cwd:f.root,mode:'resume',engine_session_id:'native-owner',cols:80,rows:24},next.credential);
  delayed.end(body.slice(1));expect(await response).toBe(401);
  expect(await (await f.request('/native/v1/commands',{action:'active_sessions'},next.credential)).json()).toMatchObject({sessions:[{id:'new-process',status:'running'}]});
 }finally{await f.close();}
});

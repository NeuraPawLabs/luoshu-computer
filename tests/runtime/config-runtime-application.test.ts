import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {expect,test} from 'vitest';
import {saveWorkerConfig,updateWorkerConfig} from '../../src/runtime/environment.js';
import {WorkerConfigController} from '../../src/runtime/config-controller.js';
import Database from 'better-sqlite3';
import {DevelopmentService} from '../../src/development/service.js';
import {readFile} from 'node:fs/promises';
import {CodexPermissions} from '../../src/runtime/codex-permissions.js';
import {Executor} from '../../src/runtime/executor.js';
import {WorkerState} from '../../src/runtime/state.js';

test('later task launches use new executable and mode while a running task keeps its snapshot',async()=>{
 const root=await mkdtemp(join(tmpdir(),'config-executor-')),first=join(root,'first'),second=join(root,'second');
 await writeFile(first,'#!/bin/sh\nexit 0\n',{mode:0o700});await writeFile(second,'#!/bin/sh\nexit 0\n',{mode:0o700});
 await saveWorkerConfig(root,{worker_id:'w',url:'https://example.test',name:'device',capacity:2,agent_paths:{codex:first}});
 const state=new WorkerState(join(root,'worker.db')),controller=new WorkerConfigController(root),inputs:any[]=[];let finish!:()=>void;
 const executor=new Executor({state,stateDir:root,agentPaths:{codex:first},codexPermissions:new CodexPermissions(root),emit:()=>{},agents:{codex:async input=>{inputs.push(input);if(inputs.length===1)await new Promise<void>(resolve=>finish=resolve);return{exitCode:0,summary:'done',checks:[],events:[],argv:[]};}}});
 controller.onApplied(config=>executor.updateConfig(config.agent_paths,config.codex_sandbox));
 const assignment={attempt_id:'first',lease_epoch:1,agent:'codex' as const,instruction:'inspect',input_files:[],codebases:[],timeout_seconds:30};
 state.recordStart('first',1,assignment);const running=executor.runAttempt(assignment,10000);
 try{
  await expect.poll(()=>inputs.length).toBe(1);const before=await controller.state();
  const result=await controller.apply({request_id:'edit',desired_revision:crypto.randomUUID(),expected_revision:before.applied_revision,config:{...before.applied,agent_paths:{codex:second},codex_sandbox:'danger-full-access'}});expect(result.status).toBe('applied');
  const next={...assignment,attempt_id:'second'};state.recordStart('second',1,next);await executor.runAttempt(next,10000);
  expect(inputs.map(input=>[input.executable,input.sandboxMode])).toEqual([[first,'workspace-write'],[second,'danger-full-access']]);expect(inputs[0].signal.aborted).toBe(false);
 }finally{finish?.();await running;await executor.stopAll('cleanup');await executor.delivery.close();state.close();await rm(root,{recursive:true,force:true});}
});

test('resumed PTYs receive updated Agent paths and sandbox policy and old configuration endpoints cannot bypass managed settings',async()=>{
 const root=await mkdtemp(join(tmpdir(),'config-pty-path-')),first=join(root,'first'),second=join(root,'second'),calls=join(root,'calls');
 for(const [path,label] of [[first,'first'],[second,'second']])await writeFile(path,`#!/usr/bin/env node\nrequire('fs').appendFileSync(${JSON.stringify(calls)},JSON.stringify([${JSON.stringify(label)},process.argv.slice(2)])+'\\n');process.stdin.resume();`,{mode:0o700});
 await saveWorkerConfig(root,{worker_id:'w',url:'https://example.test',name:'device',capacity:2,agent_paths:{codex:first}});
 const db=new Database(join(root,'state_1.sqlite'));
 db.exec('CREATE TABLE threads (id TEXT, cwd TEXT, rollout_path TEXT, archived INTEGER)');
 const insert=db.prepare('INSERT INTO threads VALUES (?, ?, NULL, 0)');
 for(const id of ['native-one','native-two'])insert.run(id,root);
 db.close();
 const controller=new WorkerConfigController(root),service=new DevelopmentService({codexHome:root,maxSessions:2,agentPaths:{codex:first},codexPermissions:new CodexPermissions(root)});
 controller.onApplied(config=>service.sessions.updateConfig(config.agent_paths,config.capacity,config.codex_sandbox));
 try{
  const open={action:'open',agent:'codex',cwd:root,mode:'resume',cols:80,rows:24};await service.handle({...open,session_id:'one',engine_session_id:'native-one'});
  await expect.poll(async()=>{try{return (await readFile(calls,'utf8')).trim().split('\n').length;}catch{return 0;}}).toBe(1);
  const before=await controller.state();await controller.apply({request_id:'edit',desired_revision:crypto.randomUUID(),expected_revision:before.applied_revision,config:{...before.applied,agent_paths:{codex:second},codex_sandbox:'danger-full-access'}});
  await service.handle({...open,session_id:'two',engine_session_id:'native-two'});await expect.poll(async()=>(await readFile(calls,'utf8')).trim().split('\n').length).toBe(2);
  const captured=(await readFile(calls,'utf8')).trim().split('\n').map(line=>JSON.parse(line));expect(captured[0][0]).toBe('first');expect(captured[1][0]).toBe('second');expect(captured[1][1]).toContain('danger-full-access');expect(service.sessions.read('one',0).session.status).toBe('running');
  await expect(service.handle({action:'codex_settings_update',mode:'workspace-write',expected_revision:''})).rejects.toThrow();
 }finally{await service.stopAll();await rm(root,{recursive:true,force:true});}
});

test('reading after a local config edit reconciles runtime capacity before reporting it applied',async()=>{
 const root=await mkdtemp(join(tmpdir(),'config-local-reconcile-'));
 await saveWorkerConfig(root,{worker_id:'w',url:'https://example.test',name:'worker',capacity:1});
 const controller=new WorkerConfigController(root);let capacity=0;
 controller.onApplied(config=>{capacity=config.capacity;});
 try{await controller.state();await updateWorkerConfig(root,current=>({...current,capacity:2}));const state=await controller.state();
  expect(state.applied?.capacity).toBe(2);expect(capacity).toBe(2);
 }finally{await rm(root,{recursive:true,force:true});}
});

test('a rejected stale update also reconciles the local configuration it reports as applied',async()=>{
 const root=await mkdtemp(join(tmpdir(),'config-local-conflict-'));
 await saveWorkerConfig(root,{worker_id:'w',url:'https://example.test',name:'worker',capacity:1});
 const controller=new WorkerConfigController(root);let capacity=0;
 controller.onApplied(config=>{capacity=config.capacity;});
 try{const before=await controller.state();await updateWorkerConfig(root,current=>({...current,capacity:2}));
  const response=await controller.apply({request_id:'stale',desired_revision:crypto.randomUUID(),expected_revision:before.applied_revision,config:{...before.applied,name:'remote'}});
  expect(response).toMatchObject({status:'failed',applied:{capacity:2}});expect(capacity).toBe(2);
 }finally{await rm(root,{recursive:true,force:true});}
});

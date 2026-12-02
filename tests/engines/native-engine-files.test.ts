import {mkdtemp,mkdir,readFile,writeFile,symlink,link,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {createHash,randomBytes} from 'node:crypto';
import {tmpdir} from 'node:os';
import Database from 'better-sqlite3';
import {expect,test} from 'vitest';
import {NativeRunFiles} from '../../src/engines/native-files.js';
import {verifyNativeDelivery} from '../../src/protocol/assistant-engine-files-hash.js';
import {CodexSessionStore} from '../../src/engines/session-store.js';

async function fixture(){const root=await mkdtemp(join(tmpdir(),'luoshu-native-files-')),db=new Database(':memory:');const files=new NativeRunFiles(db,()=>true);return{root,db,files,close:async()=>{db.close();await rm(root,{recursive:true,force:true});}};}
const bytes=Buffer.from('authorized input');
const file={file_key:'file_0',name:'input.txt',mime_type:'text/plain',size_bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')};
const input=(cwd:string,run='run-a')=>({cwd,engine_session_id:'session',run_id:run,submission_id:'submission-'+run,input_files:[file]});
const prepare=async(files:NativeRunFiles,valueOrCwd:ReturnType<typeof input>|string,run?:string)=>{
 const value=typeof valueOrCwd==='string'?input(valueOrCwd,run):valueOrCwd;await files.writeInput(value,file.file_key,0,bytes,()=>{});return files.prepare(value);
};
const output=async(files:NativeRunFiles,delivery:ReturnType<typeof verifyNativeDelivery>)=>
 files.outputChunk(delivery,delivery.delivery_id,delivery.manifest[0].file_key,0,()=>{});

test('native file intents give each Run separate outputs and replay only identical inputs',async()=>{
 const f=await fixture();try{
  const first=await prepare(f.files,f.root),second=await prepare(f.files,f.root,'run-b');
  expect(first.outputs).toBe(join(f.root,'runs','run-a','outputs'));expect(second.outputs).not.toBe(first.outputs);
  expect(await readFile(join(first.inputs,'input.txt'),'utf8')).toBe('authorized input');
  expect(await f.files.prepare(input(f.root))).toEqual(first);
  await expect(f.files.prepare({...input(f.root),input_files:[{...file,sha256:'0'.repeat(64)}]})).rejects.toThrow(/conflict/i);
 }finally{await f.close();}
});
test('matching input fragments can be retried and cancelling frees staged bytes',async()=>{
 const f=await fixture();try{
  const value=input(f.root);
  await f.files.writeInput(value,file.file_key,0,bytes,()=>{});
  await f.files.writeInput(value,file.file_key,0,bytes,()=>{});
  await expect(f.files.writeInput(value,file.file_key,0,Buffer.alloc(bytes.length,0x65),()=>{})).rejects.toThrow(/retransmission conflict/);
  await f.files.cancelPreparation(value);
  await expect(readFile(join(f.root,'runs',value.run_id,'inputs',file.name))).rejects.toMatchObject({code:'ENOENT'});
  await expect(f.files.prepare(value)).rejects.toThrow(/cancelled/);
 }finally{await f.close();}
});

test('native delivery hook adds derived documentation before the immutable output snapshot',async()=>{
 const f=await fixture();try{
  const files=new NativeRunFiles(f.db,()=>true,async()=>[],async()=>[],async(_identity,sha)=>({content:[{kind:'outputs',sha256:sha}],checks:[]}),async(_identity,outputs)=>{await mkdir(join(outputs,'documents','app'),{recursive:true});await writeFile(join(outputs,'documents','app','spec.md'),'derived spec');});
  await prepare(files,f.root);const delivery=await files.collect('session','run-a','submission-run-a');
  expect(delivery.manifest.map(file=>file.name)).toEqual(['documents.zip']);
  expect((await output(files,delivery)).subarray(0,2).toString()).toBe('PK');
 }finally{await f.close();}
});
test('output subdirectories become ZIPs and immutable collection never includes another Run',async()=>{
 const f=await fixture();try{
  const first=await prepare(f.files,f.root),second=await prepare(f.files,f.root,'run-b');
  await mkdir(join(first.outputs,'lottery'));await writeFile(join(first.outputs,'lottery','index.html'),'<h1>Draw</h1>');
  await writeFile(join(second.outputs,'different.txt'),'second run');
  const delivery=await f.files.collect('session','run-a','submission-run-a');
  expect(verifyNativeDelivery(delivery)).toEqual(delivery);
  expect(delivery.manifest.map(f=>f.name)).toEqual(['lottery.zip']);expect((await output(f.files,delivery)).subarray(0,2).toString()).toBe('PK');
  await writeFile(join(first.outputs,'lottery','index.html'),'changed after publication');
  expect(await f.files.collect('session','run-a','submission-run-a')).toEqual(delivery);
  await expect(f.files.collect('session','run-a','foreign')).rejects.toThrow(/identity|scope/i);
 }finally{await f.close();}
});

test('native ZIP outputs can exceed the ordinary task limit',async()=>{
 const f=await fixture();try{
  const {outputs}=await prepare(f.files,f.root);
  const size=12*1024*1024;
  await mkdir(join(outputs,'project'));
  await writeFile(join(outputs,'project','data.bin'),randomBytes(size));
  const delivery=await f.files.collect('session','run-a','submission-run-a');
  expect(delivery.manifest[0]).toMatchObject({name:'project.zip',mime_type:'application/zip'});
  expect(delivery.manifest[0].size_bytes).toBeGreaterThan(size);
 }finally{await f.close();}
});

test.each(['sweep','collect'] as const)('terminal transfer cache gives priority to the %s that starts first',async first=>{
 const f=await fixture();try{
  const store=new CodexSessionStore(f.db);
  store.ensure({role:'main',session_id:'room',agent_id:'agent',actor_id:'alice',agent_revision:1,authorization_revision:1,
   engine:{kind:'device',device_id:'worker',agent:'codex',adapter_version:1}},'session',f.root);
  const {inputs,outputs}=await prepare(f.files,f.root);
  await writeFile(join(outputs,'answer.txt'),'result');
  f.db.prepare("INSERT INTO codex_native_submissions VALUES('submission-run-a','session',?,'thread','turn','completed',0,0)").run(file.sha256);

  if(first==='sweep'){
   const sweep=f.files.sweepTransferCaches();
   try{await expect(f.files.collect('session','run-a','submission-run-a')).rejects.toThrow(/expired/i);}
   finally{await sweep;}
  }else{
   const collecting=f.files.collect('session','run-a','submission-run-a');
   await f.files.sweepTransferCaches();
   const delivery=await collecting;
   await f.files.sweepTransferCaches();
   expect(await output(f.files,delivery)).toEqual(Buffer.from('result'));
   const afterExpiry=Date.now()+24*60*60*1000+1000;
   const downloading=output(f.files,delivery);
   await f.files.sweepTransferCaches(afterExpiry);
   expect(await downloading).toEqual(Buffer.from('result'));
   await f.files.sweepTransferCaches(afterExpiry);
   await expect(f.files.collect('session','run-a','submission-run-a')).rejects.toThrow(/expired/i);
  }
  await expect(readFile(join(inputs,'input.txt'))).rejects.toMatchObject({code:'ENOENT'});
  expect(await readFile(join(outputs,'answer.txt'),'utf8')).toBe('result');
 }finally{await f.close();}
});
test('links cannot escape native input or output roots and an input cannot be overwritten on replay',async()=>{
 const f=await fixture();try{
  const external=join(f.root,'external');await mkdir(external);await symlink(external,join(f.root,'runs'));
  await expect(prepare(f.files,input(f.root))).rejects.toThrow(/link|directory/i);
 }finally{await f.close();}
 const g=await fixture();try{
  const paths=await prepare(g.files,g.root);
  await writeFile(join(paths.inputs,'input.txt'),'tampered');await expect(g.files.prepare(input(g.root))).rejects.toThrow(/conflict|changed/i);
  await writeFile(join(g.root,'secret'),'private');await link(join(g.root,'secret'),join(paths.outputs,'linked.txt'));
  await expect(g.files.collect('session','run-a','submission-run-a')).rejects.toThrow(/link/i);
 }finally{await g.close();}
});
test('output collection is forbidden before reliable native completion',async()=>{
 const f=await fixture();try{
  await prepare(f.files,f.root);const active=new NativeRunFiles(f.db,()=>false);
  await expect(active.collect('session','run-a','submission-run-a')).rejects.toThrow(/active|terminal/i);
  expect(f.db.prepare('SELECT delivery_json FROM assistant_native_run_files').get()).toEqual({delivery_json:null});
 }finally{await f.close();}
});
test('concurrent preparation and collection keep one stable intent and delivery after reopening the store',async()=>{
 const f=await fixture();try{
  await f.files.writeInput(input(f.root),file.file_key,0,bytes,()=>{});
  const paths=await Promise.all([f.files.prepare(input(f.root)),f.files.prepare(input(f.root))]);expect(paths[0]).toEqual(paths[1]);
  await writeFile(join(paths[0].outputs,'answer.txt'),'one result');
  const results=await Promise.all([f.files.collect('session','run-a','submission-run-a'),f.files.collect('session','run-a','submission-run-a')]);
  expect(results[0]).toEqual(results[1]);
  const reopened=new NativeRunFiles(f.db,()=>true);expect(await reopened.collect('session','run-a','submission-run-a')).toEqual(results[0]);
  expect(f.db.prepare('SELECT COUNT(*) AS count FROM assistant_native_run_files').get()).toEqual({count:1});
 }finally{await f.close();}
});
test('failed collection can be retried without recreating inputs or mutating the persisted intent',async()=>{
 const f=await fixture();try{
  const paths=await prepare(f.files,f.root);await symlink(join(f.root,'missing'),join(paths.outputs,'bad.txt'));
  await expect(f.files.collect('session','run-a','submission-run-a')).rejects.toThrow(/link/i);
  expect(f.db.prepare('SELECT state,delivery_json FROM assistant_native_run_files').get()).toEqual({state:'ready',delivery_json:null});
  await rm(join(paths.outputs,'bad.txt'));await writeFile(join(paths.outputs,'result.txt'),'safe output');
  const result=await f.files.collect('session','run-a','submission-run-a');expect(result.manifest.map(file=>file.name)).toEqual(['result.txt']);
  expect(await readFile(join(paths.inputs,'input.txt'),'utf8')).toBe('authorized input');
 }finally{await f.close();}
});
test('owned workspace cleanup refuses nested symlinks without changing their target',async()=>{
 const f=await fixture();try{
  const paths=await prepare(f.files,f.root),outside=join(f.root,'outside');
  await f.files.collect('session','run-a','submission-run-a'); // Reach actual cleanup, not its pending-delivery guard.
  await writeFile(outside,'keep');await symlink(outside,join(paths.outputs,'escape'));
  await expect(f.files.cleanupSession('session')).rejects.toThrow(/link/i);expect(await readFile(outside,'utf8')).toBe('keep');expect(await readFile(join(paths.outputs,'escape'),'utf8')).toBe('keep');
 }finally{await f.close();}
});
test('cleanup validates every Run before deleting any settled predecessor',async()=>{
 const f=await fixture();try{
  const first=await prepare(f.files,f.root),second=await prepare(f.files,f.root,'run-b');
  await f.files.collect('session','run-a','submission-run-a');
  await expect(f.files.cleanupSession('session')).rejects.toThrow(/not settled/);
  expect(await readFile(join(first.inputs,'input.txt'),'utf8')).toBe('authorized input');
  expect(await readFile(join(second.inputs,'input.txt'),'utf8')).toBe('authorized input');
 }finally{await f.close();}
});
test('cleanup cannot delete a prepared Run while a replay is still writing inputs',async()=>{
 const f=await fixture();try{
  const paths=await prepare(f.files,f.root);await f.files.collect('session','run-a','submission-run-a');
  const replay=f.files.prepare(input(f.root));
  await expect(f.files.cleanupSession('session')).rejects.toThrow(/not settled/);await replay;
  expect(await readFile(join(paths.inputs,'input.txt'),'utf8')).toBe('authorized input');
 }finally{await f.close();}
});
test('immutable delivery freezes native command receipts alongside files without recollecting on retry',async()=>{
 const f=await fixture();let collected=0;
 const commands=[{native_thread_id:'thread',turn_id:'turn',item_id:'command',command:'npm test',cwd:f.root,status:'completed' as const,exit_code:0,duration_ms:5}];
 try{
  const files=new NativeRunFiles(f.db,()=>true,async()=>[],identity=>{collected++;expect(identity).toEqual({engine_session_id:'session',run_id:'run-a',submission_id:'submission-run-a'});return commands;});
  const paths=await prepare(files,f.root);await writeFile(join(paths.outputs,'result.txt'),'result');
  const first=await files.collect('session','run-a','submission-run-a');expect(first.commands).toEqual(commands);
  commands[0].exit_code=1;expect(await new NativeRunFiles(f.db,()=>true).collect('session','run-a','submission-run-a')).toEqual(first);expect(collected).toBe(1);
 }finally{await f.close();}
});

test('file data purge requires a transaction and preserves a foreign session delivery',async()=>{
 const f=await fixture();try{
  await prepare(f.files,f.root);await f.files.collect('session','run-a','submission-run-a');
  const foreignInput={...input(f.root,'foreign'),engine_session_id:'foreign'};
  await f.files.writeInput(foreignInput,file.file_key,0,bytes,()=>{});await f.files.prepare(foreignInput);await f.files.collect('foreign','foreign','submission-foreign');
  const foreign=f.db.prepare("SELECT * FROM assistant_native_run_files WHERE session_id='foreign'").get();
  expect(()=>f.files.purgeSessionData('session')).toThrow(/transaction/);
  await f.files.cleanupSession('session');f.db.transaction(()=>f.files.purgeSessionData('session'))();
  expect(f.db.prepare('SELECT * FROM assistant_native_run_files').all()).toEqual([foreign]);
  expect(f.files.cached('session','run-a','submission-run-a')).toBeNull();
 }finally{await f.close();}
});
test('file data purge rejects uncollected and in-flight preparation before discarding records',async()=>{
 const f=await fixture();try{
  await prepare(f.files,f.root);const purge=()=>f.db.transaction(()=>f.files.purgeSessionData('session'))();
  expect(purge).toThrow(/not settled/);await f.files.collect('session','run-a','submission-run-a');
  const replay=f.files.prepare(input(f.root));expect(purge).toThrow(/not settled/);await replay;
  expect(f.db.prepare('SELECT COUNT(*) AS n FROM assistant_native_run_files').get()).toEqual({n:1});
 }finally{await f.close();}
});

import {createHash,randomUUID} from 'node:crypto';
import {constants} from 'node:fs';
import {mkdir,open,unlink,type FileHandle} from 'node:fs/promises';
import {isAbsolute,normalize,join} from 'node:path';
import type Database from 'better-sqlite3';
import {nativeFileManifestSchema,NATIVE_CHUNK_BYTES,NATIVE_FILE_LIMIT,nativeCodebaseReceiptsSchema,type NativeCodebaseReceipt,type NativeFileEntry,type NativeDelivery} from '../protocol/index.js';
import {sealNativeDelivery,verifyNativeDelivery} from '../protocol/assistant-engine-files-hash.js';
import {withOutputRoot,visitOutputSnapshot,removeOwnedWorkspace} from '../runtime/files.js';
import type {NativeCheckTarget,NativeDeliveredCheck} from '../protocol/index.js';

interface Identity {engine_session_id:string;run_id:string;submission_id:string}
interface Input extends Identity {cwd:string;input_files:NativeFileEntry[]}
interface Row extends Identity {cwd:string;input_sha256:string;state:'preparing'|'ready'|'cancelled'|'released'|'expiring'|'expired';delivery_json:string|null}
export type NativeFileDelivery=NativeDelivery;
const digest=(value:string|Buffer)=>createHash('sha256').update(value).digest('hex');
const CACHE_LIFETIME_MS=24*60*60*1000;
const outputLimits={fileBytes:NATIVE_FILE_LIMIT,totalBytes:NATIVE_FILE_LIMIT};
const descriptor=(handle:FileHandle)=>'/proc/self/fd/'+handle.fd;
const flags=constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW|constants.O_NONBLOCK;
function id(value:string){if(!/^[a-zA-Z0-9_-]{1,100}$/.test(value))throw Error('Invalid native file identity');return value;}

/** Run-local file intent and immutable output snapshot, independent of Task.
 * The caller supplies a trusted native terminal-state check, not a model claim. */
export class NativeRunFiles {
 private readonly preparing=new Map<string,Promise<{inputs:string;outputs:string}>>();
 private readonly collecting=new Map<string,Promise<NativeFileDelivery>>();
 private readonly uploading=new Set<string>();
 private readonly cancelling=new Map<string,Promise<void>>();
 private readonly readers=new Map<string,number>();
 private readonly removing=new Set<string>();
 constructor(private db:Database.Database,private terminal:(identity:Identity)=>boolean,private collectCodebases:(identity:Identity,assertCurrent:()=>void)=>Promise<NativeCodebaseReceipt[]>=async()=>[],private collectCommands:(identity:Identity)=>Promise<import('../protocol/index.js').NativeCommandReceipt[]>=async()=>[],private collectChecks:(identity:Identity,outputSha:string,current:()=>void)=>Promise<{content:NativeCheckTarget[];checks:NativeDeliveredCheck[]}>=async(_i,sha)=>({content:[{kind:'outputs',sha256:sha}],checks:[]}),private collectDocuments:(identity:Identity,outputs:string,current:()=>void)=>Promise<void>=async()=>{}){db.exec(`
  CREATE TABLE IF NOT EXISTS assistant_native_run_files(
   run_id TEXT PRIMARY KEY,session_id TEXT NOT NULL,submission_id TEXT NOT NULL UNIQUE,cwd TEXT NOT NULL,
   input_sha256 TEXT NOT NULL,state TEXT NOT NULL,delivery_json TEXT,delivery_accessed_at INTEGER);
 CREATE TABLE IF NOT EXISTS assistant_native_input_chunks(run_id TEXT NOT NULL,file_key TEXT NOT NULL,offset INTEGER NOT NULL,bytes BLOB NOT NULL,PRIMARY KEY(run_id,file_key,offset));
 CREATE TABLE IF NOT EXISTS assistant_native_delivery_files(run_id TEXT NOT NULL,file_key TEXT NOT NULL,bytes BLOB NOT NULL,PRIMARY KEY(run_id,file_key));
 CREATE TABLE IF NOT EXISTS assistant_native_delivery_releases(run_id TEXT PRIMARY KEY,delivery_id TEXT NOT NULL,package_sha256 TEXT NOT NULL);`);
  const columns=db.prepare('PRAGMA table_info(assistant_native_run_files)').all() as {name:string}[];
  if(!columns.some(column=>column.name==='delivery_accessed_at'))db.exec('ALTER TABLE assistant_native_run_files ADD COLUMN delivery_accessed_at INTEGER');
 }
 private row(run:string){return this.db.prepare('SELECT run_id,session_id AS engine_session_id,submission_id,cwd,input_sha256,state,delivery_json FROM assistant_native_run_files WHERE run_id=?').get(run) as Row|undefined;}
 pending():Identity[]{return this.db.prepare("SELECT session_id AS engine_session_id,run_id,submission_id FROM assistant_native_run_files WHERE state='expiring' OR (delivery_json IS NULL AND state NOT IN ('cancelled','expired'))").all() as Identity[];}
 private busy(run:string){
  return this.preparing.has(run)||this.uploading.has(run)||this.cancelling.has(run)||this.collecting.has(run)||this.readers.has(run)||this.removing.has(run);
 }
 private settledSession(session:string){
  const rows=this.db.prepare('SELECT run_id,cwd,state,delivery_json FROM assistant_native_run_files WHERE session_id=?').all(session) as Pick<Row,'run_id'|'cwd'|'state'|'delivery_json'>[];
  for(const row of rows){
   id(row.run_id);
   if(row.state==='expiring'||(!row.delivery_json&&row.state!=='cancelled'&&row.state!=='expired')||this.busy(row.run_id))throw Error('Native owned file delivery is not settled');
  }
  return rows;
 }
 purgeSessionData(session:string):void{
  if(!this.db.inTransaction)throw Error('Native data purge requires the final close transaction');
  this.settledSession(session);
  for(const row of this.settledSession(session))for(const table of ['assistant_native_input_chunks','assistant_native_delivery_files','assistant_native_delivery_releases'])this.db.prepare(`DELETE FROM ${table} WHERE run_id=?`).run(row.run_id);
  this.db.prepare('DELETE FROM assistant_native_run_files WHERE session_id=?').run(session);
 }
 async cleanupSession(session:string,current:()=>void=()=>{}):Promise<void>{
  current();const rows=this.settledSession(session);
  for(const row of rows){current();await removeOwnedWorkspace(join(row.cwd,'runs',row.run_id),current);current();}
 }
 assertSubmissionAllowed(session:string,run:string,submission:string):void{
  const pending=this.db.prepare("SELECT run_id,submission_id FROM assistant_native_run_files WHERE session_id=? AND delivery_json IS NULL AND state NOT IN ('cancelled','expired')").all(session) as Array<{run_id:string;submission_id:string}>;
  if(pending.some(row=>row.run_id!==run||row.submission_id!==submission))throw Error('Native delivery is pending; collect the original result before another turn');
 }
 cached(session:string,run:string,submission:string):NativeFileDelivery|null{
  const row=this.row(id(run));if(!row)return null;
  if(row.engine_session_id!==session||row.submission_id!==submission)throw Error('Native delivery scope identity mismatch');
  return row.delivery_json?verifyNativeDelivery(JSON.parse(row.delivery_json)):null;
 }
 activeCount():number{return(this.db.prepare(`SELECT COUNT(*) AS n FROM assistant_native_run_files f WHERE f.delivery_json IS NULL AND f.state NOT IN ('cancelled','expired') AND NOT EXISTS(SELECT 1 FROM codex_native_submissions s WHERE s.submission_id=f.submission_id)`).get() as {n:number}).n;}
 async cancelPreparation(identity:Identity):Promise<void>{
  const row=this.row(identity.run_id);if(!row)return;
  if(row.engine_session_id!==identity.engine_session_id||row.submission_id!==identity.submission_id||row.delivery_json)throw Error('Native file cancellation identity conflict');
  const active=this.cancelling.get(row.run_id);if(active)return active;
  if(this.busy(row.run_id)||row.state==='expiring'||row.state==='expired')throw Error('Native file work has not drained');
  const work=removeOwnedWorkspace(join(row.cwd,'runs',id(row.run_id))).then(()=>{
   this.db.prepare("UPDATE assistant_native_run_files SET state='cancelled' WHERE run_id=?").run(identity.run_id);
  });this.cancelling.set(row.run_id,work);
  try{await work;}finally{this.cancelling.delete(row.run_id);}
 }
 hasIntent(session:string,run:string,submission:string):boolean{const row=this.row(run);if(row&&(row.engine_session_id!==session||row.submission_id!==submission))throw Error('Native file intent identity conflict');return Boolean(row);}
 preparationCancelled(session:string,run:string,submission:string):boolean{
  const row=this.row(run);if(!row)return true;
  if(row.engine_session_id!==session||row.submission_id!==submission)throw Error('Native file inspection identity conflict');return row.state==='cancelled';
 }
 async fingerprint(identity:Identity,current:()=>void):Promise<string>{
  current();const row=this.row(identity.run_id);if(!row||row.state!=='ready'||row.engine_session_id!==identity.engine_session_id||row.submission_id!==identity.submission_id)throw Error('Native check output scope mismatch');
  const fingerprint=await visitOutputSnapshot(join(row.cwd,'runs',row.run_id,'outputs'),async(_name,_mime,source,size)=>transfer(source,size,current),outputLimits);current();return fingerprint;
 }
 private register(raw:Input){
  id(raw.run_id);id(raw.engine_session_id);id(raw.submission_id);
  if(!isAbsolute(raw.cwd)||normalize(raw.cwd)!==raw.cwd)throw Error('Native workspace requires a normalized absolute directory');
  const files=nativeFileManifestSchema.parse(raw.input_files),sha=digest(JSON.stringify(files)),prior=this.row(raw.run_id);
  if(prior?.state==='cancelled')throw Error('Native preparation was cancelled');
  if(prior&&(prior.engine_session_id!==raw.engine_session_id||prior.submission_id!==raw.submission_id||prior.cwd!==raw.cwd||prior.input_sha256!==sha))throw Error('Native file intent conflict');
  if(prior&&((prior.state!=='preparing'&&prior.state!=='ready')||this.removing.has(raw.run_id)))throw Error('Native input workspace is closed');
  if(!prior)this.db.prepare("INSERT INTO assistant_native_run_files(run_id,session_id,submission_id,cwd,input_sha256,state,delivery_json) VALUES(?,?,?,?,?,'preparing',NULL)").run(raw.run_id,raw.engine_session_id,raw.submission_id,raw.cwd,sha);
  return files;
 }
 plan(raw:Input){this.register(raw);}
 async writeInput(raw:Input,fileKey:string,offset:number,bytes:Buffer,current:()=>void){
  current();
  if(this.uploading.has(raw.run_id)||this.preparing.has(raw.run_id)||this.row(raw.run_id)?.state==='ready')throw Error('Native input transfer is busy or sealed');
  const file=this.register(raw).find(value=>value.file_key===fileKey);
  if(!file||offset%NATIVE_CHUNK_BYTES!==0||offset>=file.size_bytes||bytes.length!==Math.min(NATIVE_CHUNK_BYTES,file.size_bytes-offset))throw Error('Native input chunk does not match its manifest');
  this.uploading.add(raw.run_id);
  try{await this.withRunDirectory(raw,'inputs',async inputs=>{
   current();
   const writer=await open(join(descriptor(inputs),file.name),constants.O_RDWR|constants.O_CREAT|constants.O_NOFOLLOW|constants.O_NONBLOCK,0o600);
   try{
    const info=await writer.stat();
    if(!info.isFile()||info.nlink!==1||offset>info.size||info.size>file.size_bytes)throw Error('Native input offset or file conflict');
    const existing=Math.min(info.size-offset,bytes.length),previous=Buffer.alloc(existing);
    if(existing){
     const {bytesRead}=await writer.read(previous,0,existing,offset);
     if(bytesRead!==existing||!previous.equals(bytes.subarray(0,existing)))throw Error('Native input retransmission conflict');
    }
    current();
    if(existing<bytes.length){
     const result=await writer.write(bytes,existing,bytes.length-existing,offset+existing);
     if(result.bytesWritten!==bytes.length-existing)throw Error('Incomplete native input write');
    }
    await writer.sync();current();
   }finally{await writer.close();}
  });}finally{this.uploading.delete(raw.run_id);}
 }
 async prepare(raw:Input):Promise<{inputs:string;outputs:string}>{
  if(this.uploading.has(raw.run_id))throw Error('Native input transfer is busy');
  const files=this.register(raw);
  const active=this.preparing.get(raw.run_id);if(active)return active;
  const promise=this.stage({...raw,input_files:files});this.preparing.set(raw.run_id,promise);
  try{return await promise;}finally{this.preparing.delete(raw.run_id);}
 }
 private async directory(parent:FileHandle,name:string):Promise<FileHandle>{
  const path=join(descriptor(parent),name);
  try{await mkdir(path,{mode:0o700});}catch(error){if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error;}
  try{return await open(path,flags);}catch{throw Error('Native workspace must be a real directory; links are forbidden');}
 }
 private async withRunDirectory<T>(row:{cwd:string;run_id:string},name:string,action:(directory:FileHandle)=>Promise<T>){
  return withOutputRoot(row.cwd,async root=>{
   const handles:FileHandle[]=[];
   try{
    const runs=await this.directory(root,'runs');handles.push(runs);
    const run=await this.directory(runs,id(row.run_id));handles.push(run);
    const directory=await this.directory(run,name);handles.push(directory);
    const result=await action(directory);
    for(const handle of [...handles].reverse())await handle.sync();await root.sync();
    return result;
   }finally{for(const handle of handles.reverse())await handle.close();}
  });
 }
 private async stage(input:Input){
  await this.withRunDirectory(input,'outputs',async()=>{});
  await this.withRunDirectory(input,'inputs',async inputs=>{
    for(const file of input.input_files){
     const path=join(descriptor(inputs),file.name);
     const reader=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK|(file.size_bytes===0?constants.O_CREAT:0),0o600);
     try{
      const before=await reader.stat();if(!before.isFile()||before.nlink!==1||before.size!==file.size_bytes)throw Error('Native input changed or link conflict');
      const sha=await transfer(reader,file.size_bytes,()=>{});
      const after=await reader.stat();
      if(after.size!==before.size||after.mtimeMs!==before.mtimeMs||after.ctimeMs!==before.ctimeMs||after.nlink!==1||sha!==file.sha256)throw Error('Native input changed or content conflict');
     }finally{await reader.close();}
    }
  });
  this.db.prepare("UPDATE assistant_native_run_files SET state='ready' WHERE run_id=? AND submission_id=?").run(input.run_id,input.submission_id);
  return{inputs:join(input.cwd,'runs',input.run_id,'inputs'),outputs:join(input.cwd,'runs',input.run_id,'outputs')};
 }
 async outputChunk(identity:Identity,deliveryId:string,fileKey:string,offset:number,current:()=>void){
  current();const row=this.row(id(identity.run_id));
  const delivery=this.cached(identity.engine_session_id,identity.run_id,identity.submission_id);
  const file=delivery?.manifest.find(value=>value.file_key===fileKey);
  if(!row||row.state!=='ready'||this.removing.has(row.run_id)||delivery?.delivery_id!==deliveryId||!file||offset%NATIVE_CHUNK_BYTES!==0||offset>=file.size_bytes||!this.terminal(identity))throw Error('Native output chunk is outside the original available delivery');
  this.touchDelivery(row.run_id);
  this.readers.set(row.run_id,(this.readers.get(row.run_id)??0)+1);
  try{
   return await withOutputRoot(join(row.cwd,'runs',row.run_id,'delivery'),async directory=>{
    const reader=await open(join(descriptor(directory),file.file_key),constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    try{
     const info=await reader.stat();if(!info.isFile()||info.nlink!==1||info.size!==file.size_bytes)throw Error('Native output snapshot changed');
     const bytes=Buffer.alloc(Math.min(NATIVE_CHUNK_BYTES,file.size_bytes-offset));
     const {bytesRead}=await reader.read(bytes,0,bytes.length,offset);current();
     if(bytesRead!==bytes.length)throw Error('Incomplete native output chunk');
     return bytes;
    }finally{await reader.close();}
   });
  }finally{
   const remaining=this.readers.get(row.run_id)!-1;
   if(remaining)this.readers.set(row.run_id,remaining);else this.readers.delete(row.run_id);
  }
 }
 private touchDelivery(run:string){
  this.db.prepare('UPDATE assistant_native_run_files SET delivery_accessed_at=? WHERE run_id=?').run(Date.now(),run);
 }
 async releaseDelivery(identity:Identity,deliveryId:string,packageHash:string,current:()=>void){
  current();const row=this.row(id(identity.run_id)),delivery=this.cached(identity.engine_session_id,identity.run_id,identity.submission_id);
  if(!row||delivery?.delivery_id!==deliveryId||delivery.package_sha256!==packageHash||!this.terminal(identity))throw Error('Native delivery release identity mismatch');
  if(row.state==='released'||row.state==='expired')return;
  if(row.state==='expiring'||this.busy(row.run_id))throw Error('Native delivery cleanup or transfer is in progress');
  await this.removeTransferCache(row,'released',current);
 }
 private async removeTransferCache(row:Pick<Row,'cwd'|'run_id'|'submission_id'>,state:'released'|'expired',current:()=>void=()=>{}){
  this.removing.add(row.run_id);
  try{
   const root=join(row.cwd,'runs',id(row.run_id));
   await removeOwnedWorkspace(join(root,'delivery'),current);
   await removeOwnedWorkspace(join(root,'inputs'),current);
   current();
   this.db.prepare('UPDATE assistant_native_run_files SET state=? WHERE run_id=? AND submission_id=?').run(state,row.run_id,row.submission_id);
  }finally{this.removing.delete(row.run_id);}
 }
 async sweepTransferCaches(now=Date.now(),hooks:{
  canExpire?:(identity:Identity)=>boolean|Promise<boolean>;
  onExpired?:(identity:Identity)=>void;
 }={}){
  const cutoff=now-CACHE_LIFETIME_MS;
  const entries=this.db.prepare(`SELECT f.run_id,f.session_id AS engine_session_id,f.submission_id,f.cwd,s.updated_at AS terminal_at FROM assistant_native_run_files f
   JOIN codex_native_submissions s ON s.submission_id=f.submission_id AND s.session_key=f.session_id
   WHERE s.status IN ('completed','failed','cancelled')
    AND (f.state='expiring' OR (f.state='ready' AND COALESCE(f.delivery_accessed_at,s.updated_at)<=?))
   ORDER BY COALESCE(f.delivery_accessed_at,s.updated_at) LIMIT 16`).all(cutoff) as (Identity&{cwd:string;terminal_at:number})[];
  const claim=this.db.prepare(`UPDATE assistant_native_run_files SET state='expiring' WHERE run_id=? AND submission_id=?
   AND (state='expiring' OR (state='ready' AND COALESCE(delivery_accessed_at,?)<=?))`);
  const errors:unknown[]=[];
  for(const row of entries){
   if(this.busy(row.run_id)||!this.terminal(row))continue;
   if(hooks.canExpire&&(!await hooks.canExpire(row)||this.busy(row.run_id)))continue;
   // Recheck the deadline before claiming the Run. Earlier deletions in this batch may have yielded to a downloader.
   if(!claim.run(row.run_id,row.submission_id,row.terminal_at,cutoff).changes)continue;
   try{await this.removeTransferCache(row,'expired');hooks.onExpired?.(row);}
   catch(error){errors.push(error);}
  }
  if(errors.length)throw new AggregateError(errors,'Native file transfer cache cleanup failed');
 }
 async collect(session:string,run:string,submission:string,assertCurrent:()=>void=()=>{},assertQuiescent?:()=>Promise<void>):Promise<NativeFileDelivery>{
  assertCurrent();
  const row=this.row(id(run));if(!row||row.engine_session_id!==session||row.submission_id!==submission)throw Error('Native delivery scope identity mismatch');
  if(!this.terminal(row))throw Error('Native execution is active or terminal state is unknown');
  if(row.state==='expiring'||row.state==='expired')throw Error('Native delivery transfer cache has expired');
  if(this.removing.has(run))throw Error('Native delivery release is in progress');
  if(row.delivery_json){
   const delivery=verifyNativeDelivery(JSON.parse(row.delivery_json));
   if(row.state==='ready')this.touchDelivery(run);
   return delivery;
  }
  if(row.state!=='ready')throw Error('Native file intent was not sealed');
  const current=this.collecting.get(run);if(current)return current;
  const promise=(async()=>{
   await assertQuiescent?.();
   return this.snapshot(row,assertCurrent).catch(async error=>{
    if(!this.row(row.run_id)?.delivery_json)await removeOwnedWorkspace(join(row.cwd,'runs',row.run_id,'delivery'));
    throw error;
   });
  })();
  this.collecting.set(run,promise);
  try{return await promise;}finally{this.collecting.delete(run);}
 }
 private async snapshot(row:Row,assertCurrent:()=>void):Promise<NativeFileDelivery>{
  assertCurrent();const codebases=nativeCodebaseReceiptsSchema.parse(await this.collectCodebases({engine_session_id:row.engine_session_id,run_id:row.run_id,submission_id:row.submission_id},assertCurrent));assertCurrent();
  const identity={engine_session_id:row.engine_session_id,run_id:row.run_id,submission_id:row.submission_id};
  const outputs=join(row.cwd,'runs',row.run_id,'outputs');await this.collectDocuments({engine_session_id:row.engine_session_id,run_id:row.run_id,submission_id:row.submission_id},outputs,assertCurrent);assertCurrent();
  const manifest:NativeFileEntry[]=[];
  const source_sha256=await this.withRunDirectory(row,'delivery',directory=>visitOutputSnapshot(outputs,async(name,mime_type,source,size)=>{
   assertCurrent();const file_key=`file_${manifest.length}`,path=join(descriptor(directory),file_key);
   await unlink(path).catch(error=>{if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;});
   const writer=await open(path,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
   try{
    const sha256=await transfer(source,size,assertCurrent,writer);await writer.sync();
    manifest.push({file_key,name,mime_type,size_bytes:size,sha256});return sha256;
   }finally{await writer.close();}
  },outputLimits));
  const commands=await this.collectCommands(identity);assertCurrent();
  const evidence=await this.collectChecks(identity,source_sha256,assertCurrent);assertCurrent();
  return this.db.transaction(()=>{
   assertCurrent();
   if(!this.terminal(row))throw Error('Native terminal state changed during collection');
   const prior=this.row(row.run_id);if(prior?.delivery_json)return verifyNativeDelivery(JSON.parse(prior.delivery_json));
   const result=sealNativeDelivery({engine_session_id:row.engine_session_id,run_id:row.run_id,submission_id:row.submission_id,delivery_id:randomUUID(),manifest,source_sha256,codebases,commands,...evidence});
   this.db.prepare('UPDATE assistant_native_run_files SET delivery_json=?,delivery_accessed_at=? WHERE run_id=? AND submission_id=?').run(JSON.stringify(result),Date.now(),row.run_id,row.submission_id);
   return result;
  })();
 }
}

async function transfer(source:Buffer|FileHandle,size:number,current:()=>void,destination?:FileHandle){
 const hash=createHash('sha256');
 if(Buffer.isBuffer(source)){current();hash.update(source);await destination?.writeFile(source);return hash.digest('hex');}
 const buffer=Buffer.alloc(Math.min(size,NATIVE_CHUNK_BYTES));
 for(let offset=0;offset<size;){
  current();const {bytesRead}=await source.read(buffer,0,Math.min(buffer.length,size-offset),offset);
  if(!bytesRead)throw Error('Native file ended early');
  const bytes=buffer.subarray(0,bytesRead);hash.update(bytes);await destination?.writeFile(bytes);offset+=bytesRead;
 }
 current();return hash.digest('hex');
}

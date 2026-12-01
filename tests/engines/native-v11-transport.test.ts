import {test,expect} from 'vitest';
import Database from 'better-sqlite3';
import {mkdtemp,writeFile,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {NativeRunFiles} from '../../src/engines/native-files.js';
import {NATIVE_CHUNK_BYTES,PROTOCOL_VERSION} from '../../src/protocol/index.js';
const sha=(v:Buffer)=>createHash('sha256').update(v).digest('hex');
test('v11 chunks survive replay and restart, deliver large immutable snapshots and require exact release acknowledgement',async()=>{
 const cwd=await mkdtemp(join(tmpdir(),'native-v11-')),db=new Database(':memory:');db.exec('CREATE TABLE codex_native_submissions(submission_id TEXT,status TEXT)');
 const identity={engine_session_id:'session',run_id:'run',submission_id:'submission'},bytes=Buffer.alloc(12*1024*1024+17,0x5d),manifest=[{file_key:'file_0',name:'input.bin',mime_type:'application/octet-stream',size_bytes:bytes.length,sha256:sha(bytes)}];
 try{
  expect(PROTOCOL_VERSION).toBe(11);let files=new NativeRunFiles(db,()=>true);await files.prepare({cwd,...identity,input_files:manifest});
  for(let offset=0;offset<bytes.length;offset+=NATIVE_CHUNK_BYTES){const content=bytes.subarray(offset,offset+NATIVE_CHUNK_BYTES);files.inputChunk({...identity,manifest,file_key:'file_0',offset,content_base64:content.toString('base64')});files.inputChunk({...identity,manifest,file_key:'file_0',offset,content_base64:content.toString('base64')});}
  expect(()=>files.inputChunk({...identity,manifest,file_key:'file_0',offset:0,content_base64:Buffer.from('bad').toString('base64')})).toThrow();
  files=new NativeRunFiles(db,()=>true);files.assertInputsComplete(identity,manifest);const paths=await files.prepare({cwd,...identity,input_files:manifest});expect(sha(await readFile(join(paths.inputs,'input.bin')))).toBe(sha(bytes));await writeFile(join(paths.outputs,'output.bin'),bytes);
  const delivery=await files.collect(identity.engine_session_id,identity.run_id,identity.submission_id);expect(delivery).not.toHaveProperty('files');expect(delivery.manifest[0]).toMatchObject({size_bytes:bytes.length,sha256:sha(bytes)});
  const chunks=[];for(let offset=0;offset<bytes.length;offset+=NATIVE_CHUNK_BYTES)chunks.push(Buffer.from(await files.outputChunk(identity,delivery.delivery_id,'file_0',offset),'base64'));expect(sha(Buffer.concat(chunks))).toBe(sha(bytes));
  await expect(files.releaseDelivery(identity,delivery.delivery_id,'0'.repeat(64))).rejects.toThrow();await files.releaseDelivery(identity,delivery.delivery_id,delivery.package_sha256);await expect(readFile(join(paths.inputs,'input.bin'))).rejects.toThrow();expect(sha(await readFile(join(paths.outputs,'output.bin')))).toBe(sha(bytes));
 }finally{db.close();await rm(cwd,{recursive:true,force:true});}
},15000);

test('v11 rejects incomplete and foreign manifests before native input use, and release is replayable',async()=>{
 const cwd=await mkdtemp(join(tmpdir(),'native-v11-replay-')),db=new Database(':memory:');const identity={engine_session_id:'session',run_id:'run',submission_id:'submission'},bytes=Buffer.from('input'),manifest=[{file_key:'file_0',name:'input.txt',mime_type:'text/plain',size_bytes:5,sha256:sha(bytes)}];
 try{const files=new NativeRunFiles(db,()=>true);await files.prepare({cwd,...identity,input_files:manifest});expect(()=>files.assertInputsComplete(identity,manifest)).toThrow(/incomplete/);expect(()=>files.assertInputsComplete({...identity,engine_session_id:'foreign'},[])).toThrow(/identity/);
 files.inputChunk({...identity,manifest,file_key:'file_0',offset:0,content_base64:bytes.toString('base64')});await files.prepare({cwd,...identity,input_files:manifest});const delivery=await files.collect('session','run','submission');await files.releaseDelivery(identity,delivery.delivery_id,delivery.package_sha256);await expect(files.releaseDelivery(identity,delivery.delivery_id,delivery.package_sha256)).resolves.toBeUndefined();
 }finally{db.close();await rm(cwd,{recursive:true,force:true});}
});

test('v11 accepts and materializes a verified empty attachment without any chunks',async()=>{
 const cwd=await mkdtemp(join(tmpdir(),'native-v11-empty-')),db=new Database(':memory:');
 const identity={engine_session_id:'session',run_id:'run',submission_id:'submission'};
 const empty=Buffer.alloc(0),manifest=[{file_key:'file_0',name:'empty.txt',mime_type:'text/plain',size_bytes:0,sha256:sha(empty)}];
 try{
  const files=new NativeRunFiles(db,()=>true);
  expect(()=>files.assertInputsComplete(identity,[{...manifest[0]!,sha256:'0'.repeat(64)}])).toThrow(/checksum|incomplete/);
  expect(()=>files.assertInputsComplete(identity,[{...manifest[0]!,size_bytes:1}])).toThrow(/incomplete/);
  expect(()=>files.assertInputsComplete(identity,manifest)).not.toThrow();
  const paths=await files.prepare({cwd,...identity,input_files:manifest});
  expect(await readFile(join(paths.inputs,'empty.txt'))).toEqual(empty);
 }finally{db.close();await rm(cwd,{recursive:true,force:true});}
});

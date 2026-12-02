import {createHash} from 'node:crypto';
import {NATIVE_CHUNK_BYTES,type NativeDelivery,type NativeFileEntry} from '../../src/protocol/index.js';
import type {NativeRunFiles} from '../../src/engines/native-files.js';
export const manifestFile=(name:string,content:Buffer|string,mime_type='text/plain'):NativeFileEntry=>{const bytes=Buffer.isBuffer(content)?content:Buffer.from(content);return {file_key:'file_0',name,mime_type,size_bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')};};
export async function uploadNative(files:NativeRunFiles,input:Parameters<NativeRunFiles['prepare']>[0],contents:ReadonlyMap<string,Buffer>){
 files.plan(input);
 for(const file of input.input_files){const bytes=contents.get(file.file_key);if(!bytes)throw Error('Missing test input bytes');for(let offset=0;offset<bytes.length;offset+=NATIVE_CHUNK_BYTES)await files.writeInput(input,file.file_key,offset,bytes.subarray(offset,offset+NATIVE_CHUNK_BYTES),()=>{});}
 return files.prepare(input);
}
export async function downloadNative(files:NativeRunFiles,delivery:NativeDelivery,key=delivery.manifest[0]?.file_key){
 const file=delivery.manifest.find(file=>file.file_key===key);if(!file)throw Error('Missing test output');const chunks:Buffer[]=[];
 for(let offset=0;offset<file.size_bytes;offset+=NATIVE_CHUNK_BYTES)chunks.push(await files.outputChunk(delivery,delivery.delivery_id,file.file_key,offset,()=>{}));
 return Buffer.concat(chunks);
}

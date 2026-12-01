import {z} from 'zod';
import {idSchema} from './wire-base.js';
import {taskFileSchema,MAX_TASK_FILES,fileByteLength,validBase64} from './task-files.js';
import {codebaseExecutionResultSchema} from './execution.js';
import {nativeCommandReceiptsSchema} from './assistant-engine-evidence.js';
import {nativeCheckTargetsSchema,nativeDeliveredChecksSchema,sameCheckTargets} from './assistant-engine-checks.js';
const sha=z.string().regex(/^[a-f0-9]{64}$/);
export const NATIVE_FILE_LIMIT=128*1024*1024;
export const NATIVE_CHUNK_BYTES=512*1024;
export const nativeFileKeySchema=z.string().regex(/^file_[0-3]$/u);
export const nativeFileOffsetSchema=z.number().int().nonnegative().max(NATIVE_FILE_LIMIT);
export const nativeFileChunkSchema=z.string().min(4).max(Math.ceil(NATIVE_CHUNK_BYTES/3)*4).refine(value=>validBase64(value)&&fileByteLength(value)<=NATIVE_CHUNK_BYTES,'Invalid native file chunk');
export const nativeFileManifestSchema=z.array(z.object({file_key:nativeFileKeySchema,
 name:taskFileSchema.shape.name.refine(value=>new TextEncoder().encode(value).length<=255),mime_type:taskFileSchema.shape.mime_type,size_bytes:nativeFileOffsetSchema,sha256:sha}).strict())
 .max(MAX_TASK_FILES).refine(files=>new Set(files.map(file=>file.file_key)).size===files.length&&
 new Set(files.map(file=>file.name.normalize('NFC').toLowerCase())).size===files.length&&files.reduce((total,file)=>total+file.size_bytes,0)<=NATIVE_FILE_LIMIT,'Invalid native file manifest');
export type NativeFileEntry=z.infer<typeof nativeFileManifestSchema>[number];
export const nativeCodebaseReceiptSchema=codebaseExecutionResultSchema.safeExtend({base_commit:z.string().regex(/^[a-f0-9]{40,64}$/)});
export const nativeCodebaseReceiptsSchema=z.array(nativeCodebaseReceiptSchema).max(32).refine(rows=>new Set(rows.map(r=>r.codebase_id)).size===rows.length,'Duplicate native Codebase receipt');
export type NativeCodebaseReceipt=z.infer<typeof nativeCodebaseReceiptSchema>;
export const nativeDeliverySchema=z.object({
 engine_session_id:idSchema,submission_id:idSchema,run_id:idSchema,delivery_id:idSchema,
 source_sha256:sha,package_sha256:sha,
 manifest:nativeFileManifestSchema,
 codebases:nativeCodebaseReceiptsSchema,
 commands:nativeCommandReceiptsSchema,
 content:nativeCheckTargetsSchema,checks:nativeDeliveredChecksSchema,
}).strict().superRefine((value,ctx)=>{
 if(value.content.find(t=>t.kind==='outputs')?.sha256!==value.source_sha256)ctx.addIssue({code:'custom',message:'Native check output hash mismatch'});
 for(const check of value.checks){
  if((check.binding==='current')!==sameCheckTargets(check.after,value.content))ctx.addIssue({code:'custom',message:'Native check content binding mismatch'});
  if(check.command_ids.some(id=>!value.commands.some(c=>c.native_thread_id===check.native_thread_id&&c.turn_id===check.turn_id&&c.item_id===id)))ctx.addIssue({code:'custom',message:'Native check command missing'});
  if(check.status==='passed'&&check.command_ids.some(id=>!value.commands.some(c=>c.item_id===id&&c.native_thread_id===check.native_thread_id&&c.turn_id===check.turn_id&&c.status==='completed'&&c.exit_code===0&&c.command!==null&&c.cwd!==null)))ctx.addIssue({code:'custom',message:'Passed native check lacks successful command'});
 }
});
export type NativeDelivery=z.infer<typeof nativeDeliverySchema>;

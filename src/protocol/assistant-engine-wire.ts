import {z} from 'zod';
import {engineBindingSchema,engineSubmissionSchema,nativeSessionRefSchema} from './assistant-engine-session.js';
import {engineEventPayloadSchema,engineEventSourceSchema,engineWaitingInputSchema,engineWaitingApprovalSchema,engineInteractionOutcomeSchema} from './assistant-engine-events.js';
import {idSchema,positive} from './wire-base.js';
import {engineTaskResultSchema} from './assistant-engine-tasks.js';
import {engineTitleResultSchema} from './assistant-engine-titles.js';
import {engineKnowledgeResultSchema} from './project-knowledge.js';
import {nativeDeliverySchema,nativeFileChunkSchema,nativeFileKeySchema,nativeFileManifestSchema,nativeFileOffsetSchema} from './assistant-engine-files.js';
import {codebasePrepareResultSchema} from './execution.js';

const requestId=idSchema;
const text=z.string().max(64_000);
const control={request_id:requestId,engine_session_id:idSchema,submission_id:idSchema,run_id:idSchema,authorization_revision:positive};
const inputChunk={file_key:nativeFileKeySchema,offset:nativeFileOffsetSchema};
const outputChunk={delivery_id:idSchema,...inputChunk};
const deliveryReceipt={delivery_id:idSchema,package_sha256:z.string().regex(/^[a-f0-9]{64}$/u)};
const lease=z.number().int().min(1).max(120000);
export const engineNativeResultSchema=z.object({status:z.enum(['completed','failed','cancelled']),replies:z.array(engineEventPayloadSchema.options[1]),reason:z.string().nullable()}).strict();
export const engineWireRequestSchema=z.discriminatedUnion('action',[
 z.object({action:z.literal('session_close'),request_id:requestId,engine_session_id:idSchema,binding:engineBindingSchema}).strict(),
 z.object({action:z.literal('session_prepare'),request_id:requestId,engine_session_id:idSchema,binding:engineBindingSchema,execution_workspace_id:idSchema,developer_instructions:z.string().max(64000).optional(),resources:z.object({run_id:idSchema,submission_id:idSchema}).strict().optional()}).strict(),
 z.object({action:z.literal('workspace_prepare'),request_id:requestId,submission:engineSubmissionSchema.refine(s=>Boolean(s.codebases?.length),'Native Codebase source specs required'),execution_workspace_id:idSchema,developer_instructions:z.string().max(64000).optional(),input_files:nativeFileManifestSchema,lease_ms:lease}).strict(),
 z.object({action:z.literal('workspace_cancel'),request_id:requestId,submission:engineSubmissionSchema}).strict(),
 z.object({action:z.literal('workspace_inspect'),request_id:requestId,submission:engineSubmissionSchema}).strict(),
 z.object({action:z.literal('workspace_renew'),request_id:requestId,submission:engineSubmissionSchema.refine(s=>Boolean(s.codebases?.length),'Native Codebase source specs required'),lease_ms:lease}).strict(),
 z.object({action:z.literal('session_inspect'),request_id:requestId,engine_session_id:idSchema,binding:engineBindingSchema}).strict(),
 z.object({action:z.literal('submit'),request_id:requestId,submission:engineSubmissionSchema,input:z.array(z.object({type:z.literal('text'),text}).strict()).min(1).max(128),input_files:nativeFileManifestSchema.optional(),lease_ms:lease}).strict(),
 z.object({action:z.literal('input_chunk'),...control,submission:engineSubmissionSchema,manifest:nativeFileManifestSchema,...inputChunk,content_base64:nativeFileChunkSchema,lease_ms:lease}).strict(),
 z.object({action:z.literal('renew'),...control,lease_ms:lease}).strict(),
 z.object({action:z.literal('result'),...control}).strict(),
 z.object({action:z.literal('collect_result'),...control}).strict(),
 z.object({action:z.literal('output_chunk'),...control,...outputChunk}).strict(),
 z.object({action:z.literal('release_delivery'),...control,...deliveryReceipt}).strict(),
 z.object({action:z.literal('inspect'),...control}).strict(),
 z.object({action:z.literal('interrupt'),...control,turn_id:z.string().min(1).max(200)}).strict(),
 z.object({action:z.literal('interaction_response'),...control,turn_id:z.string().min(1).max(200),interaction_id:z.string().min(1).max(200),response:z.unknown()}).strict(),
 z.object({action:z.literal('reconcile'),...control}).strict(),
 z.object({action:z.literal('task_response'),...control,turn_id:z.string().min(1).max(200),call_id:z.string().min(1).max(200),result:engineTaskResultSchema}).strict(),
 z.object({action:z.literal('title_response'),...control,turn_id:z.string().min(1).max(200),call_id:z.string().min(1).max(200),result:engineTitleResultSchema}).strict(),
 z.object({action:z.literal('knowledge_response'),...control,turn_id:z.string().min(1).max(200),call_id:z.string().min(1).max(200),result:engineKnowledgeResultSchema}).strict(),
]);
export type EngineWireRequest=z.infer<typeof engineWireRequestSchema>;

export const engineWireResponseSchema=z.discriminatedUnion('action',[
 z.object({action:z.literal('session_close'),request_id:requestId,engine_session_id:idSchema,binding:engineBindingSchema,state:z.literal('closed')}).strict(),
 z.object({action:z.literal('workspace_prepare'),...control,codebases:z.array(codebasePrepareResultSchema).min(1).max(32)}).strict(),
 z.object({action:z.literal('workspace_cancel'),...control,session_state:z.enum(['idle','creating','unknown','closed','missing']),native:nativeSessionRefSchema.nullable()}).strict(),
 z.object({action:z.literal('workspace_inspect'),...control,state:z.enum(['missing','open','submitted','cancelling','cancelled']),session_state:z.enum(['idle','creating','unknown','closed','missing']),native:nativeSessionRefSchema.nullable()}).strict(),
 z.object({action:z.literal('workspace_renew'),...control}).strict(),
 z.object({action:z.literal('session_prepare'),request_id:requestId,engine_session_id:idSchema,native:nativeSessionRefSchema}).strict(),
 z.object({action:z.literal('session_inspect'),request_id:requestId,engine_session_id:idSchema,binding:engineBindingSchema,state:z.enum(['idle','creating','unknown','closed','missing']),native:nativeSessionRefSchema.nullable()}).strict(),
 z.object({action:z.literal('submit'),request_id:requestId,engine_session_id:idSchema,turn_id:z.string().min(1).max(200)}).strict(),
 z.object({action:z.literal('input_chunk'),...control,...inputChunk}).strict(),
 z.object({action:z.literal('renew'),...control}).strict(),
 z.object({action:z.literal('result'),...control,result:engineNativeResultSchema.nullable()}).strict(),
 z.object({action:z.literal('collect_result'),...control,delivery:nativeDeliverySchema}).strict(),
 z.object({action:z.literal('output_chunk'),...control,...outputChunk,content_base64:nativeFileChunkSchema}).strict(),
 z.object({action:z.literal('release_delivery'),...control,...deliveryReceipt}).strict(),
 z.object({action:z.literal('inspect'),...control,native:z.object({native_thread_id:z.string().min(1).max(200),turn_id:z.string().min(1).max(200).nullable()}).strict().nullable(),state:z.enum(['prepared','starting','running','stopping','unknown','completed','failed','cancelled']),attached:z.boolean(),event_sequence:z.number().int().nonnegative(),interactions:z.array(z.union([engineWaitingInputSchema,engineWaitingApprovalSchema])),interaction_outcomes:z.array(engineInteractionOutcomeSchema)}).strict(),
 z.object({action:z.literal('interrupt'),...control,turn_id:z.string().min(1).max(200)}).strict(),
 z.object({action:z.literal('interaction_response'),...control,turn_id:z.string().min(1).max(200),interaction_id:z.string().min(1).max(200)}).strict(),
 z.object({action:z.literal('reconcile'),...control,status:z.enum(['idle','running','unknown','not_dispatched'])}).strict(),
 z.object({action:z.literal('task_response'),...control,turn_id:z.string().min(1).max(200),call_id:z.string().min(1).max(200)}).strict(),
 z.object({action:z.literal('title_response'),...control,turn_id:z.string().min(1).max(200),call_id:z.string().min(1).max(200)}).strict(),
 z.object({action:z.literal('knowledge_response'),...control,turn_id:z.string().min(1).max(200),call_id:z.string().min(1).max(200)}).strict(),
]);
export type EngineWireResponse=z.infer<typeof engineWireResponseSchema>;

export const engineWireEventSchema=z.object({
 type:z.literal('assistant_engine_event'),event_id:idSchema,engine_session_id:idSchema,connection_generation:positive,event_sequence:positive,
 source:engineEventSourceSchema,event:engineEventPayloadSchema,
}).strict().superRefine((value,ctx)=>{
 if(value.source.device_id===null||value.source.connection_generation!==value.connection_generation||value.source.engine_session_id!==value.engine_session_id)ctx.addIssue({code:'custom',message:'Device event provenance mismatch'});
});
export type EngineWireEvent=z.infer<typeof engineWireEventSchema>;

export const engineWireRequestMessageSchema=z.object({type:z.literal('assistant_engine_request'),request:engineWireRequestSchema}).strict();
export const engineWireResponseMessageSchema=z.object({type:z.literal('assistant_engine_response'),response:engineWireResponseSchema}).strict();
export const engineWireErrorMessageSchema=z.object({type:z.literal('assistant_engine_error'),request_id:requestId,code:z.string().max(100),message:z.string().max(2000),retryable:z.boolean()}).strict();
export const engineWireMessageSchema=z.discriminatedUnion('type',[engineWireRequestMessageSchema,engineWireResponseMessageSchema,engineWireErrorMessageSchema,engineWireEventSchema]);
export type EngineWireMessage=z.infer<typeof engineWireMessageSchema>;

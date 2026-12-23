import {z} from 'zod';

const path = z.string().min(1).max(4096).startsWith('/').regex(/^[^\x00-\x1f\x7f]+$/u);
const id = z.uuid();
const nativeId = z.string().min(1).max(100).regex(/^[a-zA-Z0-9_-]+$/u);
const nativeSession = nativeId.nullable().optional();
const workspaceId = z.uuid();
const workspaceMode = z.enum(['directory','worktree']);
const repositoryInfo = z.strictObject({repository_path:path,root_path:z.string().min(1).max(500),default_branch:z.string().min(1).max(200),current_branch:z.string().min(1).max(200).nullable().optional(),clean:z.boolean().optional(),head_commit:z.string().regex(/^[0-9a-f]{40,64}$/).optional()});
export const workspaceInspectionSchema = z.strictObject({workspace_id:workspaceId,mode:workspaceMode,source_path:path,workspace_path:path,status:z.enum(['ready','merged_pending_cleanup','needs_review','broken','deleted']),clean:z.boolean(),merged:z.boolean(),head_commit:z.string().regex(/^[0-9a-f]{40,64}$/).nullable(),base_commit:z.string().regex(/^[0-9a-f]{40,64}$/).nullable(),branch:z.string().max(255).nullable(),reason:z.string().max(2000).optional()});
export type WorkspaceInspection=z.infer<typeof workspaceInspectionSchema>;
const interactionId = z.string().min(1).max(200);
const description = z.string().max(8000);
export const chatFilePath = z.string().min(1).max(4096).refine(value=>
  !/[\\\x00-\x1f\x7f]/u.test(value)&&value.split('/').every(part=>part.length>0&&part!=='.'&&part!=='..'&&part!=='.git'));
export const chatAgentSchema = z.enum(['codex','opencode','pi','claude_code']);
const decision = z.enum(['allow_once','deny','cancel']);
export const chatInteractionSchema = z.discriminatedUnion('kind',[
  z.strictObject({id:interactionId,kind:z.literal('approval'),prompt:description,decisions:z.array(decision).min(1).max(3)}),
  z.strictObject({id:interactionId,kind:z.literal('input'),prompt:description,questions:z.array(z.strictObject({
    id:interactionId,prompt:description,options:z.array(z.string().min(1).max(1000)).max(32),multiple:z.boolean(),
  })).min(1).max(16)}),
]);
export const chatOutputBatchSchema=z.strictObject({turn_id:id,chunks:z.array(z.strictObject({sequence:z.number().int().positive(),
  channel:z.enum(['progress','command','stdout','stderr','result']),text:z.string().min(1).max(32768),continuation:z.boolean()})).min(1).max(12)});
export type ChatOutputBatch=z.infer<typeof chatOutputBatchSchema>;
export type ChatOutputChunk=ChatOutputBatch['chunks'][number];
const telemetrySource=z.enum(['provider','agent','estimated','unavailable']);
export const chatTelemetrySchema=z.strictObject({
  plugin_id:z.string().min(1).max(120).optional(),plugin_version:z.string().min(1).max(120).optional(),
  capabilities:z.array(z.string().regex(/^[a-z][a-z0-9_]{0,63}$/u)).max(16).optional(),
  elapsed_ms:z.number().int().min(0).max(7_200_000).nullable().optional(),
  queue_ms:z.number().int().min(0).max(7_200_000).nullable().optional(),
  execution_ms:z.number().int().min(0).max(7_200_000).nullable().optional(),
  context:z.strictObject({used_tokens:z.number().int().min(0).max(100_000_000).nullable(),window_tokens:z.number().int().positive().nullable(),cached_input_tokens:z.number().int().min(0).max(100_000_000).nullable(),source:telemetrySource,at:z.number().int().min(0)}).optional(),
});
export type ChatTelemetry=z.infer<typeof chatTelemetrySchema>;
const response = z.discriminatedUnion('kind',[
  z.strictObject({kind:z.literal('approval'),decision}),
  z.strictObject({kind:z.literal('input'),answers:z.record(interactionId,z.array(z.string().min(1).max(4000)).min(1).max(32))
    .refine(answers=>Object.keys(answers).length<=16)}),
]);
const turnRef={turn_id:id,chat_id:id,path,agent:chatAgentSchema,workspace_id:id.optional()};
const turnInput={...turnRef,text:z.string().min(1).max(16_000).refine(value=>Boolean(value.trim())),input_kind:z.literal('native_command').optional()};
const responseFields={turn_id:id,request_id:id,interaction_id:interactionId,response};
export const developmentChatCommand = z.discriminatedUnion('action',[
  z.strictObject({action:z.literal('chat_worker_info')}),
  z.strictObject({action:z.literal('chat_project_check'),path}),
  z.strictObject({action:z.literal('chat_workspace_create'),workspace_id:workspaceId,source_path:path}),
  z.strictObject({action:z.literal('chat_workspace_inspect'),workspace_id:workspaceId}),
  z.strictObject({action:z.literal('chat_workspace_remove'),workspace_id:workspaceId}),
  z.strictObject({action:z.literal('chat_workspace_discard'),workspace_id:workspaceId}),
  z.strictObject({action:z.literal('chat_workspace_attach'),workspace_id:workspaceId,source_path:path}),
  z.strictObject({action:z.literal('chat_workspace_members'),workspace_id:workspaceId}),
  z.strictObject({action:z.literal('chat_audit_read'),scope_id:id,after:z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),limit:z.number().int().positive().max(500).default(200)}),
  z.strictObject({action:z.literal('chat_commands'),chat_id:id,path,agent:chatAgentSchema,native_session_id:nativeSession}),
  z.strictObject({action:z.literal('chat_turn_start'),...turnInput,native_session_id:nativeSession,model_session_id:id.optional()}),
  z.strictObject({action:z.literal('chat_turn_prepare'),...turnInput}),
  z.strictObject({action:z.literal('chat_turn_dispatch'),...turnRef,native_session_id:nativeSession,model_session_id:id.optional()}),
  z.strictObject({action:z.literal('chat_turn_content'),chat_id:id,turn_ids:z.array(id).min(1).max(4)}),
  z.strictObject({action:z.literal('chat_turn_output'),turn_id:id,after:z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)}),
  z.strictObject({action:z.literal('chat_content_delete'),chat_id:id,native_session_ids:z.array(nativeId).max(64).default([])}),
  z.strictObject({action:z.literal('chat_turn_read'),turn_id:id}),
  z.strictObject({action:z.literal('chat_turn_cancel'),turn_id:id}),
  z.strictObject({action:z.literal('chat_turn_file'),turn_id:id,path:chatFilePath}),
  z.strictObject({action:z.literal('chat_turn_respond'),...responseFields}),
  z.strictObject({action:z.literal('chat_response_prepare'),...responseFields}),
  z.strictObject({action:z.literal('chat_response_dispatch'),turn_id:id,request_id:id}),
]);
export type ChatCommand = z.infer<typeof developmentChatCommand>;
export type ChatStart = Extract<ChatCommand,{action:'chat_turn_start'}>;
export type ChatInput = Omit<Extract<ChatCommand,{action:'chat_turn_prepare'}>,'action'>;
export type ChatCommandList = Extract<ChatCommand,{action:'chat_commands'}>;
export type ChatRespond = Extract<ChatCommand,{action:'chat_turn_respond'}>;
export type ChatAgent = z.infer<typeof chatAgentSchema>;
export type ChatResponse = z.infer<typeof response>;
export type ChatInteraction = z.infer<typeof chatInteractionSchema>;
export interface ChatFile {path:string;name:string;size_bytes:number}
export interface ChatTurn {
  id:string;
  status:'running'|'waiting'|'completed'|'failed'|'cancelled'|'unknown';
  reply:string;
  progress:string;
  native_session_id?:string;
  native_turn_id?:string;
  title?:string;
  error?:string;
  interaction?:ChatInteraction;
  files?:ChatFile[];
  started_at?:number;
  first_output_at?:number;
  finished_at?:number;
  telemetry?:ChatTelemetry;
}
export interface ChatWorkerInfo {
  workspace:{agents:ChatAgent[];platform:{os:string;arch:string;computer_version:string}};
}
export type ChatResult = {path:string;agents:ChatAgent[];repository?:z.infer<typeof repositoryInfo>} | {workspace:WorkspaceInspection} | {members:WorkspaceInspection[]} | {removed:true} | {commands:Array<{name:string;description:string}>} | {audit:{events:Array<Record<string,unknown>>;next_after:number;more:boolean}} | {turn:ChatTurn|null} | {file:ChatFile&{content_base64:string}} |
  {prepared:true} | {deleted:true} | {items:Array<{id:string;text:string;turn:ChatTurn|null;output_sequence:number}>} |
  {chunks:ChatOutputChunk[];next_after:number;more:boolean} | ChatWorkerInfo;

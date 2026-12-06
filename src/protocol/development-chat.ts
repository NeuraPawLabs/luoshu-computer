import {z} from 'zod';
import type {DevelopmentAgentSessionSummary,DevelopmentHistoryMessage} from './development.js';

const path = z.string().min(1).max(4096).startsWith('/').regex(/^[^\x00-\x1f\x7f]+$/u);
const id = z.uuid();
const nativeId = z.string().min(1).max(100).regex(/^[a-zA-Z0-9_-]+$/u);
const interactionId = z.string().min(1).max(200);
const description = z.string().max(8000);
export const chatFilePath = z.string().min(1).max(4096).refine(value=>
  !/[\\\x00-\x1f\x7f]/u.test(value)&&value.split('/').every(part=>part.length>0&&part!=='.'&&part!=='..'&&part!=='.git'));
export const chatAgentSchema = z.enum(['codex','opencode']);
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
const response = z.discriminatedUnion('kind',[
  z.strictObject({kind:z.literal('approval'),decision}),
  z.strictObject({kind:z.literal('input'),answers:z.record(interactionId,z.array(z.string().min(1).max(4000)).min(1).max(32))
    .refine(answers=>Object.keys(answers).length<=16)}),
]);
export const developmentChatCommand = z.discriminatedUnion('action',[
  z.strictObject({action:z.literal('chat_worker_info')}),
  z.strictObject({action:z.literal('chat_project_check'),path}),
  z.strictObject({action:z.literal('chat_saved_catalog')}),
  z.strictObject({action:z.literal('chat_saved_history'),path,agent:chatAgentSchema,native_session_id:nativeId}),
  z.strictObject({action:z.literal('chat_commands'),chat_id:id,path,agent:chatAgentSchema,native_session_id:nativeId.optional()}),
  z.strictObject({action:z.literal('chat_turn_start'),turn_id:id,chat_id:id,path,agent:chatAgentSchema,
    text:z.string().min(1).max(16_000).refine(value=>Boolean(value.trim())),native_session_id:nativeId.optional(),input_kind:z.literal('native_command').optional()}),
  z.strictObject({action:z.literal('chat_turn_read'),turn_id:id}),
  z.strictObject({action:z.literal('chat_turn_cancel'),turn_id:id}),
  z.strictObject({action:z.literal('chat_turn_file'),turn_id:id,path:chatFilePath}),
  z.strictObject({action:z.literal('chat_turn_respond'),turn_id:id,request_id:id,interaction_id:interactionId,response}),
]);
export type ChatCommand = z.infer<typeof developmentChatCommand>;
export type ChatStart = Extract<ChatCommand,{action:'chat_turn_start'}>;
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
  title?:string;
  error?:string;
  interaction?:ChatInteraction;
  files?:ChatFile[];
}
export interface ChatSavedCatalog {sessions:DevelopmentAgentSessionSummary[];truncated:boolean}
export interface ChatSavedHistory {messages:DevelopmentHistoryMessage[];truncated:boolean}
export interface ChatWorkerInfo {
  workspace:{roots:string[];agents:ChatAgent[];platform:{os:string;arch:string;computer_version:string}};
}
export type ChatResult = {path:string;agents:ChatAgent[]} | {commands:Array<{name:string;description:string}>} | {turn:ChatTurn|null} | {file:ChatFile&{content_base64:string}} |
  ChatSavedCatalog | ChatSavedHistory | ChatWorkerInfo;

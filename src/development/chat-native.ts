import {realpath,stat} from 'node:fs/promises';
import {delimiter,dirname,isAbsolute,relative} from 'node:path';
import type {NativeUnitLease} from '../engines/native-unit-registry.js';
import type {ChatAgent,ChatInteraction,ChatOutputBatch,ChatResponse,ChatTelemetry,ChatTurn} from '../protocol/development-chat.js';
import {redact} from '../shared/security.js';
import type {ModelProxy} from '../runtime/model-sessions.js';
import type {AuditScope} from './audit.js';
import type {AuditCollectorRuntime} from './audit-collector.js';

export class UnknownChatOutcome extends Error {}

export interface ChatAgentContext {
  id:string;
  chatId:string;
  cwd:string;
  agent:ChatAgent;
  prompt:string;
  executable:string;
  environment:NodeJS.ProcessEnv;
  stateDir:string;
  nativeSessionId?:string;
  inputKind?:'native_command';
  signal:AbortSignal;
  assertCurrent:()=>void;
  nativeLease:()=>Promise<NativeUnitLease>;
  publish:(update:Partial<Omit<ChatTurn,'id'|'interaction'|'files'>>)=>void;
  output:(channel:ChatOutputBatch['chunks'][number]['channel'],text:string,continuation?:boolean)=>void;
  interaction:(value:ChatInteraction)=>void;
  resolved:(id:string)=>void;
  artifact:(path:string)=>void;
  model?:ModelProxy;
  audit?:AuditScope;
  auditRuntime?:(runtime:AuditCollectorRuntime)=>void;
}

export interface ChatNativeAgent {
  run:()=>Promise<void>;
  respond:(id:string,response:ChatResponse)=>Promise<void>;
  stop:()=>Promise<void>;
}

export const chatText=(value:string,max:number)=>redact(value).slice(0,max);

const record=(value:unknown):Record<string,unknown>|undefined=>value&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,unknown>:undefined;
const integer=(value:unknown)=>typeof value==='number'&&Number.isSafeInteger(value)&&value>=0?value:undefined;
const firstInteger=(value:Record<string,unknown>|undefined,keys:readonly string[])=>{
 for(const key of keys){
  const parsed=integer(value?.[key]);
  if(parsed!==undefined)return parsed;
 }
 return undefined;
};
const contextTelemetry=(input:number|undefined,cached:number|undefined,window:number|undefined):ChatTelemetry|undefined=>{
 if(input===undefined&&cached===undefined&&window===undefined)return undefined;
 return {context:{used_tokens:input??null,window_tokens:window??null,cached_input_tokens:cached??null,source:'provider',at:Date.now()}};
};
export function providerTelemetry(raw:unknown):ChatTelemetry|undefined {
  const value=record(raw),turn=record(value?.turn),usage=record(value?.usage)??record(turn?.usage)??record(record(value?.message)?.usage);
  if(!usage)return undefined;
  const details=record(usage.input_tokens_details)??record(usage.prompt_tokens_details);
  const used=firstInteger(usage,['input_tokens','prompt_tokens','inputTokens','promptTokens','input']);
  const cached=firstInteger(usage,['cached_input_tokens','cache_read_input_tokens','cache_read_tokens','cachedInputTokens','cacheReadInputTokens','cacheRead','cache_read'])??
    firstInteger(details,['cached_tokens','cached_input_tokens','cache_read_tokens','cachedTokens']);
  const window=firstInteger(usage,['context_tokens','context_window','max_context_tokens','max_input_tokens','contextTokens','contextWindow','maxInputTokens']);
  return contextTelemetry(used,cached,window);
}

/** OpenCode reports exact per-message usage under message.info.tokens. */
export function openCodeTelemetry(raw:unknown):ChatTelemetry|undefined {
 const value=record(raw),info=record(value?.info)??value,tokens=record(info?.tokens),cache=record(tokens?.cache);
 if(!tokens)return undefined;
 const input=firstInteger(tokens,['input','input_tokens','inputTokens']);
 const cached=firstInteger(tokens,['cached_input_tokens','cache_read_input_tokens','cacheReadInputTokens'])??firstInteger(cache,['read','cached_input_tokens','cache_read_input_tokens','cacheReadInputTokens']);
 return contextTelemetry(input,cached,undefined);
}

export function chatLatch() {
  let resolve!:()=>void,reject!:(reason:unknown)=>void;
  const promise=new Promise<void>((ready,failed)=>{resolve=ready;reject=failed;});
  return {promise,resolve,reject};
}

export async function chatToolchain(environment:NodeJS.ProcessEnv):Promise<{path:string;readOnly:string[]}> {
  const system=['/usr/local/bin','/usr/bin','/bin'];
  const available:string[]=[],readOnly=new Set<string>();
  const home=environment.HOME;
  if (home&&isAbsolute(home)) for (const directory of (environment.PATH??'').split(delimiter).filter(isAbsolute)) {
    const location=relative(home,directory);
    const node=/^\.nvm\/versions\/node\/v\d+\.\d+\.\d+\/bin$/u.test(location);
    if (!node&&!['.local/bin','.bun/bin'].includes(location)) continue;
    const root=node?dirname(directory):directory;
    try {
      if (await realpath(directory)!==directory||!(await stat(directory)).isDirectory()) continue;
      readOnly.add(root);available.push(directory);
    } catch { /* Missing toolchain paths are optional. */ }
  }
  return {path:[...new Set([...available,...system])].join(delimiter),readOnly:[...readOnly]};
}

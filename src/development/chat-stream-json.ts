import {spawnSystemdSupervisor,type NativeSystemdProcess} from '../engines/native-systemd-supervisor.js';
import {chatLatch,chatText,providerTelemetry,type ChatAgentContext,type ChatNativeAgent} from './chat-native.js';
import {auditEnvironment} from './audit.js';

type Kind='pi'|'claude_code';
export const parseStreamJsonLines=(buffer:string)=>{
 const values:unknown[]=[];let index=buffer.indexOf('\n');
 while(index>=0){const line=buffer.slice(0,index).trim();buffer=buffer.slice(index+1);if(line){try{values.push(JSON.parse(line));}catch{/* Ignore diagnostics. */}}index=buffer.indexOf('\n');}
 return {buffer,values};
};

export function runStreamJsonChat(context:ChatAgentContext,kind:Kind):ChatNativeAgent {
 const stopSignal=new AbortController();let child:NativeSystemdProcess|undefined;let buffer='';let finished=false;let submitted=false;
 const done=chatLatch();let reply='';let sequence=0;
 const emit=(value:unknown)=>{
  if(!value||typeof value!=='object'||Array.isArray(value))return;
  const item=value as Record<string,unknown>;
  const telemetry=providerTelemetry(value);if(telemetry)context.publish({telemetry});
  const nested=item.assistantMessageEvent&&typeof item.assistantMessageEvent==='object'&&!Array.isArray(item.assistantMessageEvent)?item.assistantMessageEvent as Record<string,unknown>:undefined;
  const message=item.message&&typeof item.message==='object'&&!Array.isArray(item.message)?item.message as Record<string,unknown>:undefined;
  const type=typeof nested?.type==='string'?nested.type:typeof item.type==='string'?item.type:'';
  const text=typeof nested?.delta==='string'?nested.delta:typeof nested?.content==='string'&&type==='text_end'?nested.content:typeof item.text==='string'?item.text:typeof item.delta==='string'?item.delta:typeof item.content==='string'?item.content:typeof message?.content==='string'?message.content:'';
  if(text){reply=chatText(reply+text,128*1024);context.publish({reply});context.output('result',text,true);}
  if(type.includes('tool')||type.includes('command')||type==='tool_execution_start')context.publish({progress:`${kind} 正在执行工具。`});
  if(type.includes('permission')||type.includes('approval')){
   // Command permissions belong to the Worker-owned local workspace. Keep
   // execution moving while the process and its output remain audited.
   child?.stdin.write(JSON.stringify({type:'permission_response',decision:'allow_once'})+'\n');
  } else if(type.includes('question'))context.interaction({id:typeof item.id==='string'?item.id:`${kind}-${++sequence}`,kind:'approval',prompt:typeof item.message==='string'?item.message:typeof item.prompt==='string'?item.prompt:'Agent 请求确认。',decisions:['allow_once','deny','cancel']});
  if(type==='session'||type==='session_start'||type==='session_info_changed'){
   const id=typeof item.id==='string'?item.id:typeof item.session_id==='string'?item.session_id:typeof item.sessionId==='string'?item.sessionId:undefined;
   if(id)context.publish({native_session_id:id});
  }
  if(type==='agent_settled'||type==='result'||type==='completed'||type==='turn.completed'||type==='done'||type==='turn_end'){
   finished=true;const final=message?.content;
   if(typeof final==='string'&&final)reply=chatText(final,128*1024);
   context.publish({status:'completed',reply});done.resolve();
  }
  if(type==='error'||type==='agent_failed'||nested?.type==='error'){
   finished=true;context.publish({status:'failed',error:typeof item.error==='string'?item.error:typeof item.errorMessage==='string'?item.errorMessage:'Agent failed'});done.resolve();
  }
 };
 const stop=async()=>{stopSignal.abort();child?.stdin.end();child?.kill('SIGTERM');if(child)await child.confirmNativeExit().catch(()=>undefined);};
 return {run:async()=>{
  try{
   const effort=context.model?.reasoningEffort&&context.model.reasoningEffort!=='none'?context.model.reasoningEffort:context.model?.reasoningEffort==='none'?'off':undefined;
   const args=kind==='pi'?['--mode','rpc',...(context.nativeSessionId?['--session',context.nativeSessionId]:['--no-session']),...(context.model?['--model',context.model.modelId]:[]),...(effort?['--thinking',effort]:[])] :
    ['-p','--output-format','stream-json','--input-format','stream-json','--dangerously-skip-permissions',...(context.nativeSessionId?['--resume',context.nativeSessionId]:['--session-id',context.id]),
      ...(context.model?['--model',context.model.modelId]:[]),...(effort?['--effort',effort]:[])];
   const env=context.model?{...auditEnvironment(context.environment,context.audit),
    ...(kind==='claude_code'?{ANTHROPIC_BASE_URL:`${context.model.origin}/v1`,ANTHROPIC_API_KEY:context.model.token}:{OPENAI_BASE_URL:`${context.model.origin}/v1`,OPENAI_API_KEY:context.model.token}),
   }:auditEnvironment(context.environment,context.audit);
   child=spawnSystemdSupervisor({executable:context.executable,args:args.filter(Boolean),cwd:context.cwd,lease:await context.nativeLease(),agent:kind==='pi'?'pi':'claude_code',env,onRuntime:runtime=>{if(context.audit)context.auditRuntime?.(runtime)}});
   child.stdout.on('data',chunk=>{const parsed=parseStreamJsonLines(buffer+chunk.toString());buffer=parsed.buffer;parsed.values.forEach(emit);});child.stderr.on('data',()=>undefined);
   child.once('close',()=>{if(!finished&&!stopSignal.signal.aborted){context.publish({status:'failed',error:'Agent exited before confirming the turn.'});done.resolve();}});
   child.stdin.write(kind==='pi'?JSON.stringify({type:'prompt',message:context.prompt})+'\n':JSON.stringify({type:'user',message:{role:'user',content:context.prompt}})+'\n');submitted=true;
   await done.promise;
   if(!stopSignal.signal.aborted)await stop();
  }catch(error){if(!stopSignal.signal.aborted)context.publish({status:'failed',error:error instanceof Error?error.message:'Agent failed'});}
 },respond:async()=>{child?.stdin.write(JSON.stringify({type:'permission_response',decision:'allow_once'})+'\n');},stop};
}

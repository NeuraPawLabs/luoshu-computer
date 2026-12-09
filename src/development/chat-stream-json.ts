import {spawnSystemdSupervisor,type NativeSystemdProcess} from '../engines/native-systemd-supervisor.js';
import {chatLatch,chatText,type ChatAgentContext,type ChatNativeAgent} from './chat-native.js';

type Kind='pi'|'claude_code';
const parseLines=(buffer:string)=>{
 const values:unknown[]=[];let index=buffer.indexOf('\n');
 while(index>=0){const line=buffer.slice(0,index).trim();buffer=buffer.slice(index+1);if(line){try{values.push(JSON.parse(line));}catch{/* Ignore diagnostics. */}}index=buffer.indexOf('\n');}
 return {buffer,values};
};

export function runStreamJsonChat(context:ChatAgentContext,kind:Kind):ChatNativeAgent {
 const stopSignal=new AbortController();let child:NativeSystemdProcess|undefined;let buffer='';let finished=false;let submitted=false;
 const done=chatLatch();let reply='';let sequence=0;
 const emit=(value:unknown)=>{
  if(!value||typeof value!=='object'||Array.isArray(value))return;
  const item=value as Record<string,unknown>,type=typeof item.type==='string'?item.type:'';
  const text=typeof item.text==='string'?item.text:typeof item.delta==='string'?item.delta:typeof item.content==='string'?item.content:'';
  if(text){reply=chatText(reply+text,128*1024);context.publish({reply});context.output('result',text,true);}
  if(type.includes('tool')||type.includes('command'))context.publish({progress:`${kind} 正在执行工具。`});
  if(type.includes('permission')||type.includes('approval')||type.includes('question'))context.interaction({id:`${kind}-${++sequence}`,kind:'approval',prompt:typeof item.message==='string'?item.message:'Agent 请求确认。',decisions:['allow_once','deny','cancel']});
  if(type==='session'&&typeof item.id==='string')context.publish({native_session_id:item.id});
  if(type==='result'||type==='completed'||type==='turn.completed'||type==='done'){finished=true;context.publish({status:'completed',reply});done.resolve();}
  if(type==='error'){finished=true;context.publish({status:'failed',error:typeof item.error==='string'?item.error:'Agent failed'});done.resolve();}
 };
 const stop=async()=>{stopSignal.abort();child?.stdin.end();child?.kill('SIGTERM');if(child)await child.confirmNativeExit().catch(()=>undefined);};
 return {run:async()=>{
  try{
   const args=kind==='pi'?[...['--mode','rpc','--no-session'],...(context.model?['--model',context.model.modelId]:[]), '--print']:
    ['-p','--output-format','stream-json','--input-format','stream-json','--dangerously-skip-permissions','--session-id',context.nativeSessionId??context.id,
      ...(context.model?['--model',context.model.modelId]:[])];
   const env=context.model?{...context.environment,
    ...(kind==='claude_code'?{ANTHROPIC_BASE_URL:`${context.model.origin}/v1`,ANTHROPIC_API_KEY:context.model.token}:{OPENAI_BASE_URL:`${context.model.origin}/v1`,OPENAI_API_KEY:context.model.token}),
   }:context.environment;
   child=spawnSystemdSupervisor({executable:context.executable,args:args.filter(Boolean),cwd:context.cwd,lease:await context.nativeLease(),agent:kind==='pi'?'pi':'claude_code',env});
   child.stdout.on('data',chunk=>{const parsed=parseLines(buffer+chunk.toString());buffer=parsed.buffer;parsed.values.forEach(emit);});child.stderr.on('data',()=>undefined);
   child.once('close',()=>{if(!finished&&!stopSignal.signal.aborted){context.publish({status:'failed',error:'Agent exited before confirming the turn.'});done.resolve();}});
   child.stdin.write(kind==='pi'?JSON.stringify({type:'prompt',message:context.prompt})+'\n':JSON.stringify({type:'user',message:{role:'user',content:context.prompt}})+'\n');submitted=true;
   await done.promise;
  }catch(error){if(!stopSignal.signal.aborted)context.publish({status:'failed',error:error instanceof Error?error.message:'Agent failed'});}
 },respond:async()=>{child?.stdin.write(JSON.stringify({type:'permission_response',decision:'allow_once'})+'\n');},stop};
}

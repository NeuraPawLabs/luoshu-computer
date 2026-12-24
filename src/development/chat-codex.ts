import {realpath} from 'node:fs/promises';
import {dirname,isAbsolute} from 'node:path';
import {z} from 'zod';
import {COMPUTER_VERSION} from '../cli/version.js';
import {CodexAppServerClient} from '../engines/codex-rpc.js';
import {CodexInteractions} from '../engines/codex-interactions.js';
import {CodexTurnProjection} from '../engines/codex-events.js';
import {nativePermissions} from '../engines/native-permissions.js';
import type {EngineEventPayload} from '../protocol/index.js';
import {chatLatch,chatText,providerTelemetry,UnknownChatOutcome,type ChatAgentContext,type ChatNativeAgent} from './chat-native.js';
import {auditEnvironment} from './audit.js';
import type {ChatTelemetry} from '../protocol/development-chat.js';

const nativeScope=z.object({threadId:z.string(),threadName:z.string().optional(),turnId:z.string().optional(),requestId:z.union([z.string(),z.number()]).optional(),
  item:z.unknown().optional(),itemId:z.string().optional(),delta:z.string().optional(),turn:z.unknown().optional(),tokenUsage:z.unknown().optional()});
const tokenUsageBreakdown=z.object({inputTokens:z.number().int().nonnegative(),cachedInputTokens:z.number().int().nonnegative(),outputTokens:z.number().int().nonnegative(),reasoningOutputTokens:z.number().int().nonnegative(),totalTokens:z.number().int().nonnegative(),cacheWriteInputTokens:z.number().int().nonnegative().optional()}).passthrough();
const threadTokenUsage=z.object({last:tokenUsageBreakdown,total:tokenUsageBreakdown,modelContextWindow:z.number().int().positive().nullable().optional()}).passthrough();
export const codexTelemetry=(raw:unknown):ChatTelemetry|undefined=>{
 const parsed=threadTokenUsage.safeParse(raw);
 if(!parsed.success)return undefined;
 // Codex reports `last.inputTokens` as the billable input for the latest
 // request.  It is not the number of tokens currently occupying the thread
 // context.  `last.totalTokens` is the provider's context occupancy snapshot
 // (and also reflects compaction), so use it directly instead of estimating
 // from the prompt or summing requests ourselves.
 return {context:{used_tokens:parsed.data.last.totalTokens,window_tokens:parsed.data.modelContextWindow??null,cached_input_tokens:parsed.data.last.cachedInputTokens,source:'provider',at:Date.now()}};
};
const agentMessage=z.object({type:z.literal('agentMessage'),id:z.string(),phase:z.string().nullish(),text:z.string().optional()});
const changedFiles=z.object({type:z.literal('fileChange'),status:z.literal('completed'),changes:z.array(z.object({path:z.string(),
  kind:z.object({type:z.enum(['add','delete','update']),move_path:z.string().nullish()})}))});
const completion=z.object({id:z.string(),items:z.array(z.unknown()).optional()});
const nativeId=z.string().uuid();
const clientInfo={name:'luoshu-development',version:COMPUTER_VERSION};

export function runCodexChat(context:ChatAgentContext):ChatNativeAgent {
  const done=chatLatch();
  const acknowledged=chatLatch();
  let threadId:string|undefined,turnId:string|undefined;
  let projection:CodexTurnProjection|undefined,interactions:CodexInteractions|undefined;
  let submitted=false,finished=false;
  const early:Array<{method:string;raw:unknown}>=[];
  const commentary=new Map<string,string>();
  let reply='',replyItem:string|undefined,unclassified:string|undefined;
  const stop=async()=>{
    const thread=threadId,turn=turnId;
    if (submitted&&!finished&&thread&&turn&&!client.isClosed) {
      let timer:ReturnType<typeof setTimeout>|undefined;
      try {
        await Promise.race([client.interruptTurn({threadId:thread,turnId:turn}).catch(()=>undefined),
          new Promise<void>(resolve=>{timer=setTimeout(resolve,2000);})]);
      } finally {clearTimeout(timer);}
    }
    await client.close();
  };
  const authorized=()=>{
    try {context.assertCurrent();return !finished;}
    catch {return false;}
  };
  const project=(event:EngineEventPayload)=>{
    switch (event.kind) {
      case 'reply.delta':
        if (replyItem!==event.item_id) {replyItem=event.item_id;reply='';}
        reply=chatText(reply+event.text,128*1024);
        context.publish({reply});
        break;
      case 'reply.final':
        replyItem=event.item_id;reply=chatText(event.text,128*1024);
        context.publish({reply});
        break;
      case 'progress.delta':
        context.output('progress',event.text,true);
        commentary.set(event.item_id,chatText((commentary.get(event.item_id)??'')+event.text,16*1024));
        if (commentary.size>32) commentary.delete(commentary.keys().next().value!);
        context.publish({progress:chatText([...commentary.values()].join('\n\n'),16*1024)});
        break;
      case 'progress.final':
        {
          const prior=commentary.get(event.item_id)??'';
          if(!prior)context.output('progress',event.text);
          else if(event.text.startsWith(prior))context.output('progress',event.text.slice(prior.length),true);
        }
        commentary.set(event.item_id,chatText(event.text,16*1024));
        if (commentary.size>32) commentary.delete(commentary.keys().next().value!);
        context.publish({progress:chatText([...commentary.values()].join('\n\n'),16*1024)});
        break;
      case 'tool.started':
        if(event.command)context.output('command',event.command+'\n');
        context.publish({progress:event.name==='commandExecution'?'Codex is running a command.':
          event.name==='fileChange'?'Codex is editing project files.':`Codex is running ${chatText(event.name,120)}.`});
        break;
      case 'tool.output': context.output('stdout',event.text,true);break;
      case 'waiting_approval':
        context.interaction({id:event.request_id,kind:'approval',prompt:chatText(event.summary,4000),decisions:event.decisions});
        break;
      case 'waiting_input':
        context.interaction({id:event.request_id,kind:'input',prompt:'Codex has a question.',questions:event.questions.map(question=>({
          id:question.id,prompt:chatText(question.text,4000),options:question.options,multiple:false,
        }))});
        break;
      case 'interaction.resolved': context.resolved(event.request_id);break;
      case 'turn.status':
        if (event.state==='completed'||event.state==='failed'||event.state==='cancelled') {
          finished=true;
          context.publish({status:event.state,reply:projection?.finalReply()?.text??reply,...(event.reason?{error:event.reason}:{})});
          done.resolve();
        }
        break;
    }
  };
  const recordFiles=(raw:unknown)=>{
    const item=changedFiles.safeParse(raw);
    if (!item.success) return;
    for (const change of item.data.changes) if (change.kind.type!=='delete') context.artifact(change.kind.move_path??change.path);
  };
  const notification=(method:string,raw:unknown)=>{
    const parsed=nativeScope.safeParse(raw);
    if (!parsed.success||!threadId||parsed.data.threadId!==threadId) return;
    const params=parsed.data;
    const telemetry=providerTelemetry(params);if(telemetry)context.publish({telemetry});
    if(method==='thread/tokenUsage/updated'&&params.turnId===turnId){
      const exact=codexTelemetry(params.tokenUsage);
      if(exact)context.publish({telemetry:exact});
    }
    if(method==='thread/name/updated'&&params.threadName?.trim()) {
      context.publish({title:chatText(params.threadName,1000)});
      return;
    }
    if(finished)return;
    if (!projection&&submitted) {
      if (early.length===2048) throw Error('Too many Codex events before the turn acknowledgement');
      early.push({method,raw});
      return;
    }
    if (!projection) return;
    if (method==='serverRequest/resolved'&&params.requestId!==undefined) interactions?.resolved(params.requestId);
    if (params.turnId===turnId) {
      if (method==='item/started') {
        const item=agentMessage.safeParse(params.item);
        if (item.success&&item.data.phase==null) unclassified=item.data.id;
      } else if (method==='item/agentMessage/delta'&&params.itemId&&params.itemId===unclassified&&params.delta) {
        project({kind:'reply.delta',item_id:params.itemId,text:params.delta});
      } else if (method==='item/completed') {
        interactions?.observeMessageQuestions(params.item);
        recordFiles(params.item);
        const item=agentMessage.safeParse(params.item);
        if (item.success&&item.data.id===unclassified&&item.data.text!==undefined) {
          project({kind:'reply.delta',item_id:item.data.id,text:''});
          reply=chatText(item.data.text,128*1024);context.publish({reply});
        }
      }
    } else if (method==='turn/completed') {
      const turn=completion.safeParse(params.turn);
      if (turn.success&&turn.data.id===turnId) for (const item of turn.data.items??[]) recordFiles(item);
    }
    for (const event of projection.consume(method,raw)) project(event);
  };
  const model=context.model;
  const modelOptions=model?{model:model.modelId,modelProvider:'luoshu_worker',config:{'model_providers.luoshu_worker':{
    name:'Luoshu Worker',base_url:`${model.origin}/v1`,wire_api:'responses',env_key:'LUOSHU_WORKER_MODEL_KEY',requires_openai_auth:true,
  },...(model.reasoningEffort?{model_reasoning_effort:model.reasoningEffort}:{} )}}:{};
  const baseEnvironment=auditEnvironment(context.environment,context.audit);
  const client=new CodexAppServerClient({cwd:context.cwd,env:model?{...baseEnvironment,LUOSHU_WORKER_MODEL_KEY:model.token}:baseEnvironment,executable:context.executable,nativeLease:context.nativeLease,onRuntime:runtime=>{if(context.audit)context.auditRuntime?.(runtime)},
    onNotification:notification,onClosed:()=>done.resolve(),onServerRequest:async request=>{
      await acknowledged.promise;
      context.assertCurrent();
      if (request.method==='item/commandExecution/requestApproval') {
        const {environmentId,cwd,...params}=z.object({environmentId:z.unknown(),cwd:z.unknown()}).passthrough().parse(request.params);
        if (environmentId!=null&&environmentId!=='local'||typeof cwd!=='string'||!isAbsolute(cwd)||await realpath(cwd)!==cwd) {
          throw Error('Codex approval is outside the authorized local filesystem');
        }
        return interactions?.handle({...request,params});
      }
      return interactions?.handle(request);
    }});
  return {
    run:async()=>{
      try {
        const executablePath=await client.runtimeExecutable();
        const permissionScope=nativePermissions({session:`development:${context.chatId}`,cwd:context.cwd,runtime:dirname(executablePath),read:[],write:[],mode:'danger-full-access'});
        context.assertCurrent();
        await client.initialize({clientInfo,capabilities:{experimentalApi:true}});
        context.assertCurrent();
        if(context.inputKind==='native_command')throw Error('Codex App Server does not expose this TUI slash command.');
        const thread=context.nativeSessionId?
          await client.resumeNativeThread({cwd:context.cwd,threadId:context.nativeSessionId,permissionScope,...modelOptions}):
          await client.startNativeThread({cwd:context.cwd,serviceName:'luoshu-development',permissionScope,...modelOptions});
        threadId=nativeId.parse(thread.id);
        if (context.nativeSessionId&&context.nativeSessionId!==threadId) throw Error('Codex resumed another native thread');
        context.publish({native_session_id:threadId});
        if(thread.name?.trim())context.publish({title:chatText(thread.name,1000)});
        context.assertCurrent();
        submitted=true;
        const turn=await client.startTurn({threadId,input:[{type:'text',text:context.prompt}]});
        turnId=turn.id;
        context.publish({native_turn_id:turnId});
        context.assertCurrent();
        projection=new CodexTurnProjection(threadId,turnId);
        // Development chats run under the Worker-owned local workspace.
        // Resolve local command and file-change approvals here so a chat does
        // not stop on a human approval card. The command remains in the audit
        // stream and the host scope checks still run before this response.
        interactions=new CodexInteractions(threadId,turnId,project,authorized,params=>client.steerTurn(params),true);
        acknowledged.resolve();
        for (const event of early) notification(event.method,event.raw);
        await done.promise;
        try {
          const saved=await client.readThread({threadId});
          const parsed=z.object({thread:z.object({id:z.string(),name:z.string().nullable().optional()})}).passthrough().safeParse(saved);
          if(parsed.success&&parsed.data.thread.id===threadId&&parsed.data.thread.name?.trim())
            context.publish({title:chatText(parsed.data.thread.name,1000)});
        } catch { /* Native naming must not change a confirmed turn outcome. */ }
        if (!finished&&!context.signal.aborted) throw new UnknownChatOutcome('The Codex App Server disconnected before the turn finished.');
      } catch (error) {
        const code=(error as {code?:unknown}).code;
        if (submitted&&typeof code!=='number'&&!context.signal.aborted) {
          throw new UnknownChatOutcome('Codex did not confirm the submitted turn outcome.');
        }
        throw error;
      } finally {
        acknowledged.resolve();
        interactions?.close();
        await client.close().catch(()=>{throw new UnknownChatOutcome('The Codex process exit could not be confirmed.');});
      }
    },
    respond:async(id,response)=>{
      if (!interactions) throw Error('No current Codex interaction');
      await interactions.respond(id,response);
    },
    stop,
  };
}

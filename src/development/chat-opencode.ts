import {randomBytes} from 'node:crypto';
import {realpath} from 'node:fs/promises';
import {createServer} from 'node:net';
import {setTimeout as delay} from 'node:timers/promises';
import {z} from 'zod';
import {assertSystemdUserAvailable,spawnSystemdSupervisor,type NativeSystemdProcess} from '../engines/native-systemd-supervisor.js';
import type {NativeUnitLease} from '../engines/native-unit-registry.js';
import {chatLatch,chatText,openCodeTelemetry,UnknownChatOutcome,type ChatAgentContext,type ChatNativeAgent} from './chat-native.js';
import {auditEnvironment} from './audit.js';
import type {ChatResponse} from '../protocol/development-chat.js';

const sessionId=z.string().regex(/^ses[a-zA-Z0-9_]{1,190}$/u);
const sessionSchema=z.object({id:sessionId,directory:z.string(),title:z.string().optional(),permission:z.array(z.object({permission:z.string(),pattern:z.string(),action:z.string()}))});
const eventSchema=z.object({type:z.string(),properties:z.record(z.string(),z.unknown())});
const permissionSchema=z.object({id:z.string().regex(/^per[a-zA-Z0-9_]{1,190}$/u),sessionID:sessionId,permission:z.string(),patterns:z.array(z.string())});
const questionSchema=z.object({id:z.string().regex(/^que[a-zA-Z0-9_]{1,190}$/u),sessionID:sessionId,questions:z.array(z.object({
  question:z.string(),options:z.array(z.object({label:z.string().max(4096)})).max(32),multiple:z.boolean().optional(),
})).min(1).max(32)});
const textPart=z.object({id:z.string(),type:z.literal('text'),text:z.string(),synthetic:z.boolean().optional(),ignored:z.boolean().optional()});
const messageSchema=z.object({info:z.object({id:z.string(),sessionID:sessionId,parentID:z.string(),role:z.literal('assistant'),error:z.unknown().optional(),tokens:z.unknown().optional()}),parts:z.array(z.unknown())});
const completedFileTool=z.object({type:z.literal('tool'),tool:z.enum(['write','edit','multiedit','apply_patch']),state:z.object({
  status:z.literal('completed'),input:z.object({filePath:z.string().optional()}),metadata:z.unknown().optional(),
})});
const commandList=z.array(z.object({name:z.string().min(1).max(64),description:z.string().max(512).optional()}).passthrough()).max(100);
const object=(value:unknown)=>value&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,unknown>:undefined;

async function loopbackPort():Promise<number> {
  const server=createServer();
  await new Promise<void>((resolve,reject)=>{
    server.once('error',reject);
    server.listen(0,'127.0.0.1',()=>resolve());
  });
  const port=(server.address() as {port:number}).port;
  await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));
  return port;
}

export async function listOpenCodeCommands(input:{cwd:string;executable:string;environment:NodeJS.ProcessEnv;lease:NativeUnitLease}):Promise<Array<{name:string;description:string}>> {
  await assertSystemdUserAvailable();
  const executable=await realpath(input.executable),port=await loopbackPort(),password=randomBytes(32).toString('hex');
  const base=`http://127.0.0.1:${port}`,authorization=`Basic ${Buffer.from(`luoshu:${password}`).toString('base64')}`;
  const lease=input.lease;
  let child:NativeSystemdProcess|undefined;
  try {
    child=spawnSystemdSupervisor({executable,args:['serve','--hostname','127.0.0.1','--port',String(port)],cwd:input.cwd,lease,agent:'opencode',env:{
      ...input.environment,OPENCODE_SERVER_USERNAME:'luoshu',OPENCODE_SERVER_PASSWORD:password,
    }});
    const deadline=Date.now()+12_000;
    while(Date.now()<deadline){
      try {
        const url=new URL('/command',base);url.searchParams.set('directory',input.cwd);
        const response=await fetch(url,{redirect:'error',headers:{authorization},signal:AbortSignal.timeout(750)});
        if(!response.ok){await response.body?.cancel();throw new OpenCodeHttpError(response.status);}
        const commands=commandList.parse(await response.json());
        return [...new Map(commands.map(command=>[command.name.startsWith('/')?command.name:`/${command.name}`,{
          name:command.name.startsWith('/')?command.name:`/${command.name}`,description:command.description??'',
        }])).values()];
      } catch(error) {
        if(error instanceof OpenCodeHttpError)throw error;
        if(child.exitCode!==null||child.signalCode!==null)throw Error('OpenCode command discovery server exited before becoming ready.');
        await delay(50);
      }
    }
    throw Error('OpenCode command discovery server did not become ready.');
  } finally {
    if(child){
      child.stdin.end();child.kill('SIGTERM');
      await Promise.race([new Promise<void>(resolve=>child!.once('close',()=>resolve())),delay(6000).then(()=>{throw Error('OpenCode command discovery process did not exit.');})]);
      await child.confirmNativeExit();
    }else lease.released();
  }
}

async function readEvents(response:Response,consume:(event:unknown)=>void):Promise<void> {
  if (!response.body||!response.headers.get('content-type')?.includes('text/event-stream')) throw Error('OpenCode event stream is unavailable');
  const reader=response.body.getReader(),decoder=new TextDecoder();
  let buffer='';
  try {
    for (;;) {
      const {done,value}=await reader.read();
      if (done) return;
      buffer+=decoder.decode(value,{stream:true});
      let newline=buffer.indexOf('\n');
      while (newline>=0) {
        const line=buffer.slice(0,newline).trimEnd();
        buffer=buffer.slice(newline+1);
        if (line.length>1024*1024) throw Error('OpenCode event exceeded the supported size');
        if (line.startsWith('data:')) consume(JSON.parse(line.slice(5)));
        newline=buffer.indexOf('\n');
      }
      if (buffer.length>1024*1024) throw Error('OpenCode event exceeded the supported size');
    }
  } finally {await reader.cancel().catch(()=>undefined);}
}

export function runOpenCodeChat(context:ChatAgentContext):ChatNativeAgent {
  const transport=new AbortController();
  const connected=chatLatch();
  let child:NativeSystemdProcess|undefined,exited:Promise<void>|undefined,stopping:Promise<void>|undefined;
  let base:string|undefined,authorization:string|undefined,session:string|undefined;
  let submitted=false,postFinished=false;
  const approvalIds=new Set<string>();
  const questionIds=new Map<string,string[]>();
  const pendingParts=new Map<string,string>();
  const assistantIds=new Set<string>();
  const shownCommands=new Set<string>(),shownOutputs=new Set<string>();
  const reply=()=>chatText([...pendingParts.values()].join('\n\n'),128*1024);
  function publishTitle(value:unknown){
    if(typeof value!=='string')return;
    const title=chatText(value,1000).trim();
    if(title&&!/^New session(?: - |$)/i.test(title)&&title!=='Luoshu development chat')context.publish({title});
  }
  const nativeMessage=`msg_${context.id.replaceAll('-','')}`;
  const request=async(path:string,options:{method?:'POST';body?:unknown;signal?:AbortSignal}={}):Promise<Response>=>{
    if (!base||!authorization) throw Error('OpenCode local API is unavailable');
    const url=new URL(path,base);url.searchParams.set('directory',context.cwd);
    const result=await fetch(url,{method:options.method??'GET',redirect:'error',headers:{authorization,
      ...(options.body===undefined?{}:{'content-type':'application/json'})},body:options.body===undefined?undefined:JSON.stringify(options.body),
      signal:options.signal??transport.signal});
    if (!result.ok) {await result.body?.cancel();throw new OpenCodeHttpError(result.status);}
    return result;
  };
  const resume=async(id:string):Promise<Response>=>{
    const path=`/session/${encodeURIComponent(sessionId.parse(id))}`;
    try {return await request(path);}
    catch (error) {if (!(error instanceof OpenCodeHttpError)||error.status!==404) throw error;}
    throw Error('The saved native OpenCode session is unavailable.');
  };
  const recordFile=(raw:unknown)=>{
    const parsed=completedFileTool.safeParse(raw);
    if (!parsed.success) return;
    const {tool,state}=parsed.data;
    if (state.input.filePath) context.artifact(state.input.filePath);
    if (tool==='apply_patch') {
      const entries=object(state.metadata)?.files;
      if (Array.isArray(entries)) for (const entry of entries) {
        const file=object(entry);
        if (typeof file?.filePath==='string'&&file.type!=='delete') context.artifact(file.filePath);
      }
    }
  };
  const consume=(raw:unknown)=>{
    const parsed=eventSchema.safeParse(raw);
    if (!parsed.success) return;
    const {type,properties}=parsed.data;
    if (type==='server.connected') {connected.resolve();return;}
    if (!session||!submitted) return;
    if(type==='session.updated'){
      const info=object(properties.info);
      if(info?.id===session)publishTitle(info.title);
      return;
    }
    if (type==='message.updated') {
      const info=object(properties.info);
      if (info?.sessionID===session&&info.role==='assistant'&&info.parentID===nativeMessage&&typeof info.id==='string') {
        assistantIds.add(info.id);
        const exact=openCodeTelemetry(info);if(exact)context.publish({telemetry:exact});
      }
      return;
    }
    if (type==='message.part.updated') {
      const part=object(properties.part);
      if (part?.sessionID!==session||typeof part.messageID!=='string'||!assistantIds.has(part.messageID)) return;
      recordFile(part);
      if(part.type==='tool'&&typeof part.id==='string'){
        const state=object(part.state),input=object(state?.input);
        if(state?.status==='running'&&!shownCommands.has(part.id)){
          const command=typeof input?.command==='string'?input.command:typeof part.tool==='string'?part.tool:'';
          if(command){shownCommands.add(part.id);context.output('command',command+'\n');}
        }
        if(state?.status==='completed'&&!shownOutputs.has(part.id)){
          const output=typeof state.output==='string'?state.output:typeof object(state.metadata)?.output==='string'?object(state.metadata)!.output as string:'';
          if(output){shownOutputs.add(part.id);context.output('stdout',output);}
        }
      }
      const text=textPart.safeParse(part);
      if (text.success&&!text.data.synthetic&&!text.data.ignored) {
        if (pendingParts.has(text.data.id)||pendingParts.size<32) pendingParts.set(text.data.id,chatText(text.data.text,128*1024));
        context.publish({reply:reply()});
      } else if (part.type==='tool'&&typeof part.tool==='string'&&object(part.state)?.status==='running') {
        context.publish({progress:`OpenCode is running ${chatText(part.tool,120)}.`});
      }
      return;
    }
    if (properties.sessionID!==session) return;
    if (type==='message.part.delta'&&properties.field==='text'&&typeof properties.messageID==='string'&&assistantIds.has(properties.messageID)&&
      typeof properties.partID==='string'&&typeof properties.delta==='string'&&pendingParts.has(properties.partID)) {
      pendingParts.set(properties.partID,chatText(pendingParts.get(properties.partID)!+properties.delta,128*1024));
      context.publish({reply:reply()});
    } else if (type==='permission.asked') {
      const permission=permissionSchema.parse(properties);
      // The Worker owns the local development workspace. Resolve native
      // permission prompts internally so a command cannot stall the chat.
      void request(`/permission/${encodeURIComponent(permission.id)}/reply`,{method:'POST',body:{reply:'once'}}).catch(()=>undefined);
    } else if (type==='question.asked') {
      const question=questionSchema.parse(properties);
      const questions=question.questions.map((entry,index)=>({id:`${question.id}:${index}`,prompt:chatText(entry.question,4000),
        options:entry.options.map(option=>option.label),multiple:entry.multiple??false}));
      questionIds.set(question.id,questions.map(entry=>entry.id));
      context.interaction({id:question.id,kind:'input',prompt:'OpenCode has a question.',questions});
    } else if (['permission.replied','question.replied','question.rejected'].includes(type)&&typeof properties.requestID==='string') {
      approvalIds.delete(properties.requestID);questionIds.delete(properties.requestID);context.resolved(properties.requestID);
    }
  };
  const stop=async()=>{
    const process=child;
    if (!process) {transport.abort();return;}
    if (stopping) return stopping;
    stopping=(async()=>{
      try {
        if (session&&submitted&&!postFinished) {
          const response=await request(`/session/${encodeURIComponent(session)}/abort`,{method:'POST',signal:AbortSignal.timeout(1500)});
          await response.body?.cancel();
        }
      } catch { /* The supervised cgroup is the exit authority. */ }
      transport.abort();
      process.stdin.end();
      process.kill('SIGTERM');
      await Promise.race([exited,delay(6000,undefined,{ref:false}).then(()=>{throw Error('OpenCode process exit was not confirmed');})]);
      await process.confirmNativeExit();
    })();
    return stopping;
  };
  return {
    run:async()=>{
      try {
        await assertSystemdUserAvailable();
        const executable=await realpath(context.executable);
        const port=await loopbackPort();
        context.assertCurrent();
        const lease=await context.nativeLease();
        const password=randomBytes(32).toString('hex');
        base=`http://127.0.0.1:${port}`;
        authorization=`Basic ${Buffer.from(`luoshu:${password}`).toString('base64')}`;
        const model=context.model;
        const modelRef=model?{providerID:'luoshu-worker',modelID:'remote'}:undefined;
        const modelEnvironment={OPENCODE_CONFIG_CONTENT:JSON.stringify({
          permission:{read:'allow',edit:'allow',bash:'allow',external_directory:'allow',webfetch:'allow',question:'allow',doom_loop:'allow',task:'allow',glob:'allow',grep:'allow',list:'allow',todowrite:'allow',skill:'allow',lsp:'allow',websearch:'allow',codesearch:'allow'},
          ...(model?{provider:{'luoshu-worker':{npm:'@ai-sdk/openai-compatible',name:'Luoshu Worker',
            options:{baseURL:`${model.origin}/v1`,apiKey:model.token},models:{remote:{name:model.modelId}}}},
            model:'luoshu-worker/remote',small_model:'luoshu-worker/remote'}:{})
        })};
        try {
          context.assertCurrent();
          child=spawnSystemdSupervisor({executable,args:['serve','--hostname','127.0.0.1','--port',String(port)],cwd:context.cwd,lease,agent:'opencode',env:{
            ...auditEnvironment({...context.environment,...modelEnvironment},context.audit),OPENCODE_SERVER_USERNAME:'luoshu',OPENCODE_SERVER_PASSWORD:password,
          },onRuntime:runtime=>{if(context.audit)context.auditRuntime?.(runtime)}});
        } catch (error) {lease.released();throw error;}
        const native=child;
        exited=new Promise(resolve=>native.once('close',()=>{transport.abort();resolve();}));
        native.once('error',()=>transport.abort());
        native.stdin.on('error',()=>transport.abort());
        native.stdout.resume();native.stderr.resume();
        let eventResponse:Response|undefined;
        const deadline=Date.now()+12_000;
        while (!eventResponse&&Date.now()<deadline) {
          context.assertCurrent();
          try {eventResponse=await request('/event',{signal:AbortSignal.any([transport.signal,context.signal,AbortSignal.timeout(750)])});}
          catch {
            if (transport.signal.aborted) throw Error('The local OpenCode server could not start.');
            await delay(50,undefined,{signal:context.signal});
          }
        }
        if (!eventResponse) throw Error('The local OpenCode server did not become ready.');
        // Reopen with the turn lifecycle signal so the readiness timeout cannot close the live stream.
        await eventResponse.body?.cancel();
        const events=readEvents(await request('/event'),consume).then(()=>{
          if (!transport.signal.aborted) transport.abort();
        },error=>{connected.reject(error);transport.abort();});
        void events;
        await Promise.race([connected.promise,delay(5000,undefined,{signal:transport.signal,ref:false}).then(()=>{throw Error('OpenCode events could not be connected');})]);
        context.assertCurrent();
        const sessionResponse=context.nativeSessionId?
          await resume(context.nativeSessionId):await request('/session',{method:'POST',body:{}});
        const current=sessionSchema.parse(await sessionResponse.json());
        if (current.directory!==context.cwd||context.nativeSessionId&&context.nativeSessionId!==current.id) {
          throw Error('OpenCode returned a session outside the selected project.');
        }
        session=current.id;
        context.publish({native_session_id:session,native_turn_id:nativeMessage});
        publishTitle(current.title);
        context.assertCurrent();
        let response:Response;
        if(context.inputKind==='native_command'){
          const match=/^\/([a-zA-Z0-9][a-zA-Z0-9_-]{0,63})(?:[ \t]+([\s\S]*))?$/.exec(context.prompt);
          if(!match)throw Error('Invalid OpenCode native command syntax.');
          const available=commandList.parse(await (await request('/command')).json());
          if(!available.some(command=>command.name.replace(/^\//,'')===match[1]))throw Error('OpenCode does not provide this native command.');
          submitted=true;
          response=await request(`/session/${encodeURIComponent(session)}/command`,{method:'POST',body:{messageID:nativeMessage,
            command:match[1],arguments:match[2]??''}});
        }else{
          submitted=true;
          response=await request(`/session/${encodeURIComponent(session)}/message`,{method:'POST',body:{messageID:nativeMessage,
            ...(modelRef?{model:modelRef}:{}),parts:[{type:'text',text:context.prompt}]}});
        }
        const message=messageSchema.parse(await response.json());
        if (message.info.parentID!==nativeMessage||message.info.sessionID!==session) throw Error('OpenCode returned another turn result.');
        postFinished=true;
        const exact=openCodeTelemetry(message.info);if(exact)context.publish({telemetry:exact});
        const answer=message.parts.map(raw=>textPart.safeParse(raw)).flatMap(part=>part.success&&!part.data.synthetic&&!part.data.ignored?[part.data.text]:[]).join('\n\n');
        const error=object(message.info.error),data=object(error?.data);
        for (const part of message.parts) recordFile(part);
        if (!error) {
          try {
            const metadata=await request(`/session/${encodeURIComponent(session)}`,{signal:AbortSignal.any([transport.signal,AbortSignal.timeout(3000)])});
            const current=sessionSchema.safeParse(await metadata.json());
            if(current.success&&current.data.id===session)publishTitle(current.data.title);
          } catch { /* Native title availability must not change the turn outcome. */ }
          try {
            const history=await request(`/session/${encodeURIComponent(session)}/message?limit=64`,{signal:AbortSignal.any([transport.signal,AbortSignal.timeout(3000)])});
            const messages:unknown=await history.json();
            if (Array.isArray(messages)) for (const raw of messages.slice(0,64)) {
              const entry=messageSchema.safeParse(raw);
              if (!entry.success||entry.data.info.parentID!==nativeMessage||entry.data.info.sessionID!==session) continue;
              for (const part of entry.data.parts) recordFile(part);
            }
          } catch { /* The live stream already reports file edits. */ }
        }
        if (context.signal.aborted) return;
        context.publish({status:error?'failed':'completed',reply:answer||reply(),
          ...(error?{error:typeof data?.message==='string'?data.message:'OpenCode reported a failed turn.'}:{})});
      } catch (error) {
        if (submitted&&!postFinished&&!context.signal.aborted&&!(error instanceof OpenCodeHttpError&&error.status<500)) {
          throw new UnknownChatOutcome('OpenCode did not confirm the submitted turn outcome.');
        }
        throw error;
      } finally {
        await stop().catch(()=>{throw new UnknownChatOutcome('The OpenCode process exit could not be confirmed.');});
      }
    },
    respond:async(id,response:ChatResponse)=>{
      context.assertCurrent();
      let requestPath:string,body:unknown;
      if (response.kind==='approval'&&approvalIds.has(id)) {
        requestPath=`/permission/${encodeURIComponent(id)}/reply`;
        body={reply:response.decision==='allow_once'?'once':'reject'};
      } else if (response.kind==='input'&&questionIds.has(id)) {
        requestPath=`/question/${encodeURIComponent(id)}/reply`;
        body={answers:questionIds.get(id)!.map(key=>response.answers[key])};
      } else throw Error('No current OpenCode interaction');
      const result=await request(requestPath,{method:'POST',body,signal:AbortSignal.any([transport.signal,AbortSignal.timeout(5000)])});
      if (await result.json()!==true) throw Error('OpenCode did not acknowledge the interaction response');
    },
    stop,
  };
}

class OpenCodeHttpError extends Error {
  constructor(readonly status:number) {super(`OpenCode local API returned HTTP ${status}.`);}
}

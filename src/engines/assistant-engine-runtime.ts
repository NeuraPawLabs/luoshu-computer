import {createHash,randomUUID} from 'node:crypto';
import {cp,chmod,mkdir,readFile,rm,writeFile,lstat} from 'node:fs/promises';
import {execFile} from 'node:child_process';
import {dirname,join,relative,resolve,sep} from 'node:path';
import {promisify} from 'node:util';
import {z} from 'zod';
import {
  engineWireRequestSchema,engineWireResponseSchema,type EngineBinding,type EngineEventPayload,
  type EngineWireEvent,type EngineWireRequest,type EngineWireResponse,type NativeCodebaseSpec,type NativeDelivery,
  nativeFileManifestSchema,type NativeFileEntry,engineNativeResultSchema,engineWaitingInputSchema,engineWaitingApprovalSchema,
  NATIVE_FILE_LIMIT,
  nativeTaskTools,nativeTitleTools,nativeKnowledgeTools,nativeCheckTools,parseNativeTaskTool,parseNativeTitleTool,
  parseNativeKnowledgeTool,parseNativeCheckTool,nativeCodebaseSpecSchema,
} from '../protocol/index.js';
import {sealNativeDelivery} from '../protocol/assistant-engine-files-hash.js';
import {CodexAppServerClient,type CodexRpcServerRequest} from './codex-rpc.js';
import {CodexInteractions} from './codex-interactions.js';
import {CodexTurnProjection} from './codex-events.js';
import {nativePermissions,type NativePermissions} from './native-permissions.js';
import {resolveAgentPaths} from '../runtime/environment.js';
import type {NativeUnitLease} from './native-unit-registry.js';

const execFileAsync=promisify(execFile);
const chunkBytes=512*1024;
const maxDeliveryFiles=4;
const sha256=(bytes:Uint8Array|string)=>createHash('sha256').update(bytes).digest('hex');
const textError=(error:unknown)=>String(error instanceof Error?error.message:error).slice(0,2000);
const object=(value:unknown):Record<string,unknown>|undefined=>value&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,unknown>:undefined;

type WorkspaceCodebase={spec:NativeCodebaseSpec;path:string;checkoutPath:string;baseCommit:string;branch:string|null};
type Workspace={runId:string;root:string;codebases:Map<string,WorkspaceCodebase>;inputFiles:Map<string,{entry:NativeFileEntry;bytes:Buffer}>;manifest:NativeFileEntry[];leaseUntil:number};
type Delivery={value:NativeDelivery;files:Map<string,Buffer>};
type PersistedSession={binding:EngineBinding;runId:string;workspaceRoot:string;codebases:Array<{spec:NativeCodebaseSpec;path:string;checkoutPath:string;baseCommit:string;branch:string|null}>;thread?:{id:string;sessionId?:string};turnId?:string};
type PendingTool={kind:'task'|'title'|'knowledge';resolve:(value:unknown)=>void;reject:(error:unknown)=>void};
type EngineNativeResult=z.infer<typeof engineNativeResultSchema>;
type Session={
 binding:EngineBinding;
 workspace?:Workspace;
 client?:CodexAppServerClient;
 permission?:NativePermissions;
 thread?:{id:string;sessionId?:string};
 turnId?:string;
 projection?:CodexTurnProjection;
 interactions?:CodexInteractions;
 interactionReady?:Promise<void>;
 resolveInteractionReady?:()=>void;
 status:'prepared'|'starting'|'running'|'stopping'|'unknown'|'completed'|'failed'|'cancelled';
 eventSequence:number;
 replies:Extract<EngineEventPayload,{kind:'reply.final'}>[];
 result?:EngineNativeResult;
 currentSubmission?:import('../protocol/index.js').EngineSubmission;
 delivery?:Delivery;
 pendingTools:Map<string,PendingTool>;
 pendingNotifications:Array<{method:string;raw:unknown}>;
 leaseUntil:number;
};

export interface AssistantEngineRuntimeOptions {
  stateDir:string;
  deviceId:string;
  loadAgentPaths?:()=>Promise<Partial<Record<import('../protocol/index.js').AgentId,string>>>;
  assertAuthorized:()=>void;
  nativeLease?:(owner:string)=>Promise<NativeUnitLease>;
}

export interface AssistantEngineTransport {
  setSender(sender:(event:EngineWireEvent)=>void):void;
  setConnectionGeneration(generation:number):void;
  clearConnection():void;
  disconnect():Promise<void>;
  handle(request:EngineWireRequest):Promise<EngineWireResponse>;
}

export class AssistantEngineRuntime implements AssistantEngineTransport {
  private readonly sessions=new Map<string,Session>();
  private readonly workspaces=new Map<string,Workspace>();
  private generation=1;
  private sender?:(event:EngineWireEvent)=>void;
  private disconnected=false;
  constructor(private readonly options:AssistantEngineRuntimeOptions) {}

  setSender(sender:(event:EngineWireEvent)=>void):void { this.sender=sender; }
  setConnectionGeneration(generation:number):void { this.generation=generation;this.disconnected=false; }
  clearConnection():void { this.disconnected=true;for(const session of this.sessions.values()) if(session.status==='running'||session.status==='starting'){session.status='unknown';void this.saveSession(session).catch(()=>undefined);} }
  activeCount():number { return [...this.sessions.values()].filter(session=>['starting','running','stopping'].includes(session.status)).length; }
  async disconnect():Promise<void> { this.clearConnection();for(const session of this.sessions.values()) await this.closeClient(session); }

  async handle(raw:EngineWireRequest):Promise<EngineWireResponse> {
    this.options.assertAuthorized();
    const request=engineWireRequestSchema.parse(raw);
    switch(request.action){
      case 'session_prepare': return this.sessionPrepare(request);
      case 'session_inspect': return this.sessionInspect(request);
      case 'session_close': return this.sessionClose(request);
      case 'workspace_prepare': return this.workspacePrepare(request);
      case 'workspace_cancel': return this.workspaceCancel(request);
      case 'workspace_inspect': return this.workspaceInspect(request);
      case 'workspace_renew': return this.workspaceRenew(request);
      case 'input_chunk': return this.inputChunk(request);
      case 'submit': return this.submit(request);
      case 'renew': return this.renew(request);
      case 'result': return this.result(request);
      case 'collect_result': return this.collectResult(request);
      case 'output_chunk': return this.outputChunk(request);
      case 'release_delivery': return this.releaseDelivery(request);
      case 'inspect': return this.inspect(request);
      case 'interrupt': return this.interrupt(request);
      case 'interaction_response': return this.interactionResponse(request);
      case 'reconcile': return this.reconcile(request);
      case 'task_response': return this.toolResponse(request,'task');
      case 'title_response': return this.toolResponse(request,'title');
      case 'knowledge_response': return this.toolResponse(request,'knowledge');
    }
  }

  private session(request:Extract<EngineWireRequest,{action:'session_prepare'|'session_inspect'|'session_close'}>):Session {
    const session=this.sessions.get(request.engine_session_id);
    if(!session)throw Error('Assistant engine session is unavailable');
    if(JSON.stringify(session.binding)!==JSON.stringify('binding' in request?request.binding:session.binding))throw Error('Assistant engine binding changed');
    return session;
  }

  private async sessionPrepare(request:Extract<EngineWireRequest,{action:'session_prepare'}>):Promise<EngineWireResponse> {
    let session=this.sessions.get(request.engine_session_id);
    if(session&&JSON.stringify(session.binding)!==JSON.stringify(request.binding))throw Error('Assistant engine binding changed');
    if(!session){
      const saved=await this.loadSession(request.engine_session_id);
      if(saved&&JSON.stringify(saved.binding)!==JSON.stringify(request.binding))throw Error('Persisted assistant engine binding changed');
      session={binding:request.binding,status:'unknown',eventSequence:0,replies:[],pendingTools:new Map(),pendingNotifications:[],leaseUntil:Date.now()+120_000};
      if(saved){
        session.thread=saved.thread;session.turnId=saved.turnId;
        session.workspace=await this.restoreWorkspace(saved,request.execution_workspace_id);
      }
      this.sessions.set(request.engine_session_id,session);
    }
    if(!session.client){
      const runId=request.resources?.run_id??request.execution_workspace_id;
      const existing=this.workspaces.get(runId);if(existing&&resolve(existing.root)!==resolve(join(this.options.stateDir,'assistant-runs',request.execution_workspace_id)))throw Error('Assistant workspace identity changed');
      session.workspace=existing??await this.createWorkspace(runId,request.execution_workspace_id,undefined);
      session.workspace.leaseUntil=Date.now()+120_000;
      await this.startNativeSession(session,request.developer_instructions);
    }
    await this.saveSession(session);
    return {action:'session_prepare',request_id:request.request_id,engine_session_id:request.engine_session_id,native:{native_thread_id:session.thread!.id,session_tree_id:session.thread!.sessionId??null}};
  }

  private sessionInspect(request:Extract<EngineWireRequest,{action:'session_inspect'}>):EngineWireResponse {
    const session=this.session(request);
    return {action:'session_inspect',request_id:request.request_id,engine_session_id:request.engine_session_id,binding:session.binding,state:session.status==='prepared'?'idle':session.status==='unknown'?'unknown':session.status==='completed'||session.status==='failed'||session.status==='cancelled'?'closed':'creating',native:session.thread?{native_thread_id:session.thread.id,session_tree_id:session.thread.sessionId??null}:null};
  }

  private async sessionClose(request:Extract<EngineWireRequest,{action:'session_close'}>):Promise<EngineWireResponse> {
    const session=this.session(request);
    await this.closeClient(session);
    session.status='cancelled';
    this.sessions.delete(request.engine_session_id);
    await rm(this.sessionPath(request.engine_session_id),{force:true});
    return {action:'session_close',request_id:request.request_id,engine_session_id:request.engine_session_id,binding:request.binding,state:'closed'};
  }

  private async workspacePrepare(request:Extract<EngineWireRequest,{action:'workspace_prepare'}>):Promise<EngineWireResponse> {
    const workspace=await this.prepareWorkspace(request.submission.run_id,request.execution_workspace_id,request.submission.codebases??[],request.input_files);
    const session=this.sessions.get(request.submission.engine_session_id);if(session){session.workspace=workspace;await this.saveSession(session);}
    return {action:'workspace_prepare',request_id:request.request_id,engine_session_id:request.submission.engine_session_id,submission_id:request.submission.submission_id,run_id:request.submission.run_id,authorization_revision:request.submission.binding.authorization_revision,codebases:[...workspace.codebases.values()].map(codebase=>({codebase_id:codebase.spec.id,base_commit:codebase.baseCommit,branch:codebase.branch,checkout_path:codebase.checkoutPath,read_isolation:codebase.spec.access_mode==='read'?'enforced' as const:undefined}))};
  }

  private workspace(request:{submission:import('../protocol/index.js').EngineSubmission}):Workspace {
    const workspace=this.workspaces.get(request.submission.run_id);
    if(!workspace)throw Error('Assistant workspace is unavailable');
    return workspace;
  }

  private workspaceCancel(request:Extract<EngineWireRequest,{action:'workspace_cancel'}>):EngineWireResponse {
    const workspace=this.workspaces.get(request.submission.run_id);
    const session=this.sessions.get(request.submission.engine_session_id);
    const sessionState=!session?'missing':session.status==='prepared'?'idle':session.status==='unknown'?'unknown':session.status==='completed'||session.status==='cancelled'?'closed':'creating';
    if(session?.status==='prepared'||!session)this.workspaces.delete(request.submission.run_id);
    return {action:'workspace_cancel',request_id:request.request_id,engine_session_id:request.submission.engine_session_id,submission_id:request.submission.submission_id,run_id:request.submission.run_id,authorization_revision:request.submission.binding.authorization_revision,session_state:sessionState,native:session?.thread?{native_thread_id:session.thread.id,session_tree_id:session.thread.sessionId??null}:null};
  }

  private workspaceInspect(request:Extract<EngineWireRequest,{action:'workspace_inspect'}>):EngineWireResponse {
    const workspace=this.workspaces.get(request.submission.run_id),session=this.sessions.get(request.submission.engine_session_id);
    const state=!workspace?'missing':session?.status==='running'?'submitted':session?.status==='unknown'?'cancelled':'open';
    const sessionState=!session?'missing':session.status==='prepared'?'idle':session.status==='unknown'?'unknown':session.status==='completed'||session.status==='failed'||session.status==='cancelled'?'closed':'creating';
    return {action:'workspace_inspect',request_id:request.request_id,engine_session_id:request.submission.engine_session_id,submission_id:request.submission.submission_id,run_id:request.submission.run_id,authorization_revision:request.submission.binding.authorization_revision,state,session_state:sessionState,native:session?.thread?{native_thread_id:session.thread.id,session_tree_id:session.thread.sessionId??null}:null};
  }

  private workspaceRenew(request:Extract<EngineWireRequest,{action:'workspace_renew'}>):EngineWireResponse {
    const workspace=this.workspace(request);workspace.leaseUntil=Date.now()+request.lease_ms;
    const session=this.sessions.get(request.submission.engine_session_id);if(session)session.leaseUntil=workspace.leaseUntil;
    return {action:'workspace_renew',request_id:request.request_id,engine_session_id:request.submission.engine_session_id,submission_id:request.submission.submission_id,run_id:request.submission.run_id,authorization_revision:request.submission.binding.authorization_revision};
  }

  private async inputChunk(request:Extract<EngineWireRequest,{action:'input_chunk'}>):Promise<EngineWireResponse> {
    const workspace=this.workspace(request);
    if(workspace.manifest.length&&JSON.stringify(workspace.manifest)!==JSON.stringify(request.manifest))throw Error('Input manifest changed after workspace preparation');
    if(!workspace.manifest.length)workspace.manifest=request.manifest;
    const entry=request.manifest.find(file=>file.file_key===request.file_key);if(!entry)throw Error('Unknown input file');
    const bytes=Buffer.from(request.content_base64,'base64');if(bytes.length>chunkBytes)throw Error('Input chunk exceeds limit');
    const current=workspace.inputFiles.get(entry.file_key);const existing=current?.bytes??Buffer.alloc(0);
    if(request.offset!==existing.length)throw Error('Input chunk offset does not match the staged file');
    const merged=Buffer.concat([existing,bytes]);if(merged.length>entry.size_bytes)throw Error('Input file exceeds its manifest size');
    workspace.inputFiles.set(entry.file_key,{entry,bytes:merged});
    if(merged.length===entry.size_bytes&&sha256(merged)!==entry.sha256)throw Error('Input file digest mismatch');
    return {action:'input_chunk',request_id:request.request_id,engine_session_id:request.engine_session_id,submission_id:request.submission_id,run_id:request.run_id,authorization_revision:request.authorization_revision,file_key:request.file_key,offset:request.offset};
  }

  private async submit(request:Extract<EngineWireRequest,{action:'submit'}>):Promise<EngineWireResponse> {
    const session=await this.ensureSession(request.submission.binding,request.submission.run_id);
    if(session.status==='running')throw Error('Assistant engine turn is already running');
    session.currentSubmission=request.submission;session.leaseUntil=Date.now()+request.lease_ms;session.status='starting';
    const inputText=request.input.map(item=>item.text).join('\n\n');
    const attachments=[...(request.input_files??[])].map(file=>{const staged=session.workspace?.inputFiles.get(file.file_key);return staged?`\nAttachment ${file.name}: ${join(session.workspace!.root,'.luoshu','input',file.name)}`:''}).join('');
    if(session.workspace){
      if(session.workspace.manifest.length&&JSON.stringify(session.workspace.manifest)!==JSON.stringify(request.input_files??[]))throw Error('Submit input manifest changed after staging');
      if(!session.workspace.manifest.length&&request.input_files?.length)session.workspace.manifest=request.input_files;
      for(const file of request.input_files??[]){
        const staged=session.workspace.inputFiles.get(file.file_key);
        if(!staged&&file.size_bytes!==0)throw Error('Input file was not fully staged');
        if(!staged)session.workspace.inputFiles.set(file.file_key,{entry:file,bytes:Buffer.alloc(0)});
      }
      for(const staged of session.workspace.inputFiles.values()){const target=join(session.workspace.root,'.luoshu','input',staged.entry.name);await mkdir(dirname(target),{recursive:true,mode:0o700});await writeFile(target,staged.bytes,{mode:0o600});}
    }
    const turn=await session.client!.startTurn({threadId:session.thread!.id,input:[{type:'text',text:inputText+attachments}],runtimeWorkspaceRoots:session.permission!.runtimeWorkspaceRoots,permissions:session.permission!.id,outputSchema:request.submission.output_schema});
    session.turnId=turn.id;session.projection=new CodexTurnProjection(session.thread!.id,turn.id);
    session.interactions=new CodexInteractions(session.thread!.id,turn.id,event=>this.publish(session,event),()=>{try{this.options.assertAuthorized();return session.status==='running'||session.status==='starting';}catch{return false;}},params=>session.client!.steerTurn(params));
    session.status='running';session.resolveInteractionReady?.();
    await this.saveSession(session);
    const pending=session.pendingNotifications.splice(0);for(const notification of pending)this.nativeNotification(session,notification.method,notification.raw);
    this.publish(session,{kind:'turn.status',state:'running',reason:null});
    return {action:'submit',request_id:request.request_id,engine_session_id:request.submission.engine_session_id,turn_id:turn.id};
  }

  private renew(request:Extract<EngineWireRequest,{action:'renew'}>):EngineWireResponse {
    const session=this.scoped(request);session.leaseUntil=Date.now()+request.lease_ms;return {action:'renew',request_id:request.request_id,engine_session_id:request.engine_session_id,submission_id:request.submission_id,run_id:request.run_id,authorization_revision:request.authorization_revision};
  }

  private result(request:Extract<EngineWireRequest,{action:'result'}>):EngineWireResponse {
    const session=this.scoped(request);return {action:'result',request_id:request.request_id,engine_session_id:request.engine_session_id,submission_id:request.submission_id,run_id:request.run_id,authorization_revision:request.authorization_revision,result:session.result??null};
  }

  private async collectResult(request:Extract<EngineWireRequest,{action:'collect_result'}>):Promise<EngineWireResponse> {
    const session=this.scoped(request);if(!session.result)throw Error('Assistant engine result is not complete');
    if(!session.delivery){session.delivery=await this.buildDelivery(session);this.publish(session,{kind:'delivery.ready',delivery_id:session.delivery.value.delivery_id,manifest_sha256:sha256(JSON.stringify(session.delivery.value.manifest))});}
    return {action:'collect_result',request_id:request.request_id,engine_session_id:request.engine_session_id,submission_id:request.submission_id,run_id:request.run_id,authorization_revision:request.authorization_revision,delivery:session.delivery.value};
  }

  private outputChunk(request:Extract<EngineWireRequest,{action:'output_chunk'}>):EngineWireResponse {
    const session=this.scoped(request),delivery=session.delivery;if(!delivery)throw Error('Assistant delivery is unavailable');
    if(delivery.value.delivery_id!==request.delivery_id)throw Error('Assistant delivery identity changed');
    const entry=delivery.value.manifest.find(file=>file.file_key===request.file_key);if(!entry)throw Error('Unknown output file');
    const bytes=delivery.files.get(request.file_key);if(!bytes||request.offset>bytes.length||request.offset>entry.size_bytes)throw Error('Output offset is invalid');
    return {action:'output_chunk',request_id:request.request_id,engine_session_id:request.engine_session_id,submission_id:request.submission_id,run_id:request.run_id,authorization_revision:request.authorization_revision,delivery_id:request.delivery_id,file_key:request.file_key,offset:request.offset,content_base64:bytes.subarray(request.offset,request.offset+chunkBytes).toString('base64')};
  }

  private releaseDelivery(request:Extract<EngineWireRequest,{action:'release_delivery'}>):EngineWireResponse {
    const session=this.scoped(request),delivery=session.delivery;if(!delivery||delivery.value.delivery_id!==request.delivery_id||delivery.value.package_sha256!==request.package_sha256)throw Error('Assistant delivery receipt does not match');
    session.delivery=undefined;return {action:'release_delivery',request_id:request.request_id,engine_session_id:request.engine_session_id,submission_id:request.submission_id,run_id:request.run_id,authorization_revision:request.authorization_revision,delivery_id:request.delivery_id,package_sha256:request.package_sha256};
  }

  private inspect(request:Extract<EngineWireRequest,{action:'inspect'}>):EngineWireResponse {
    const session=this.scoped(request);return {action:'inspect',request_id:request.request_id,engine_session_id:request.engine_session_id,submission_id:request.submission_id,run_id:request.run_id,authorization_revision:request.authorization_revision,native:session.thread&&session.turnId?{native_thread_id:session.thread.id,turn_id:session.turnId}:session.thread?{native_thread_id:session.thread.id,turn_id:null}:null,state:session.status,attached:Boolean(session.client&&!session.client.isClosed),event_sequence:session.eventSequence,interactions:session.interactions?.snapshot()??[],interaction_outcomes:session.interactions?.outcomes()??[]};
  }

  private async interrupt(request:Extract<EngineWireRequest,{action:'interrupt'}>):Promise<EngineWireResponse> {
    const session=this.scoped(request);if(session.turnId!==request.turn_id)throw Error('Foreign assistant turn');session.status='stopping';await session.client?.interruptTurn({threadId:session.thread!.id,turnId:session.turnId});return {action:'interrupt',request_id:request.request_id,engine_session_id:request.engine_session_id,submission_id:request.submission_id,run_id:request.run_id,authorization_revision:request.authorization_revision,turn_id:request.turn_id};
  }

  private async interactionResponse(request:Extract<EngineWireRequest,{action:'interaction_response'}>):Promise<EngineWireResponse> {
    const session=this.scoped(request);if(session.turnId!==request.turn_id||!session.interactions)throw Error('Assistant interaction is unavailable');await session.interactions.respond(request.interaction_id,request.response);return {action:'interaction_response',request_id:request.request_id,engine_session_id:request.engine_session_id,submission_id:request.submission_id,run_id:request.run_id,authorization_revision:request.authorization_revision,turn_id:request.turn_id,interaction_id:request.interaction_id};
  }

  private reconcile(request:Extract<EngineWireRequest,{action:'reconcile'}>):EngineWireResponse {
    const session=this.scoped(request);const status=session.status==='running'||session.status==='starting'||session.status==='stopping'?(this.disconnected?'unknown':'running'):session.status==='unknown'?'unknown':session.status==='prepared'?'idle':'not_dispatched';return {action:'reconcile',request_id:request.request_id,engine_session_id:request.engine_session_id,submission_id:request.submission_id,run_id:request.run_id,authorization_revision:request.authorization_revision,status};
  }

  private async toolResponse(request:Extract<EngineWireRequest,{action:'task_response'|'title_response'|'knowledge_response'}>,kind:PendingTool['kind']):Promise<EngineWireResponse> {
    const session=this.scoped(request),pending=session.pendingTools.get(request.call_id);if(!pending||pending.kind!==kind)throw Error('Unknown native tool call');session.pendingTools.delete(request.call_id);pending.resolve('result' in request?request.result:undefined);return {action:request.action,request_id:request.request_id,engine_session_id:request.engine_session_id,submission_id:request.submission_id,run_id:request.run_id,authorization_revision:request.authorization_revision,turn_id:request.turn_id,call_id:request.call_id};
  }

  private scoped(request:{engine_session_id:string;submission_id:string;run_id:string;authorization_revision:number}):Session {
    const session=this.sessions.get(request.engine_session_id);if(!session||!session.currentSubmission)throw Error('Assistant engine session is unavailable');
    if(session.currentSubmission.submission_id!==request.submission_id||session.currentSubmission.run_id!==request.run_id||session.binding.authorization_revision!==request.authorization_revision)throw Error('Assistant engine scope changed');
    return session;
  }

  private async ensureSession(binding:EngineBinding,runId:string):Promise<Session> {
    const session=this.sessions.get(binding.session_id);if(!session)throw Error('Assistant engine session is not prepared');
    if(JSON.stringify(session.binding)!==JSON.stringify(binding))throw Error('Assistant engine binding changed');
    if(!session.client){session.workspace=session.workspace??this.workspaces.get(runId)??await this.createWorkspace(runId,runId,undefined);await this.startNativeSession(session);}
    return session;
  }

  private async startNativeSession(session:Session,developerInstructions?:string):Promise<void> {
    const workspace=session.workspace!;const paths=await this.options.loadAgentPaths?.()??{};const executable=paths.codex??'codex';
    const client=new CodexAppServerClient({executable,cwd:workspace.root,env:{...process.env},nativeLease:()=>this.options.nativeLease?.('assistant:'+session.binding.session_id) ?? Promise.reject(Error('Native unit lease is unavailable')),onClosed:()=>{if(session.status==='running'||session.status==='starting')session.status='unknown';}});
    const executablePath=await client.runtimeExecutable();
    const read=Array.from(workspace.codebases.values()).filter(c=>c.spec.access_mode==='read').map(c=>c.checkoutPath);
    const write=Array.from(workspace.codebases.values()).filter(c=>c.spec.access_mode==='write').map(c=>c.checkoutPath);
    const permission=nativePermissions({session:session.binding.session_id,cwd:workspace.root,runtime:dirname(executablePath),read,write});
    await client.assertPermissionProfileAvailable(workspace.root,permission.id);
    session.client=client;session.permission=permission;session.status='starting';
    session.interactionReady=new Promise(resolve=>{session.resolveInteractionReady=resolve;});
    client.onNotification=(method,raw)=>this.nativeNotification(session,method,raw);
    const dynamicTools=[...nativeTaskTools(),...nativeTitleTools(),...nativeKnowledgeTools(),...nativeCheckTools()];
    client.onServerRequest=request=>this.handleNativeRequest(session,request);
    await client.initialize({clientInfo:{name:'luoshu-computer',version:'0.7.0'},capabilities:{experimentalApi:true}});
    const thread=session.thread?.id
      ? await client.resumeThread({threadId:session.thread.id,cwd:workspace.root,permissionScope:permission,developerInstructions,dynamicTools})
      : await client.startThread({cwd:workspace.root,permissionScope:permission,developerInstructions,dynamicTools});
    session.thread={id:thread.id,sessionId:thread.sessionId};
    session.status='prepared';
    await this.saveSession(session);
  }

  private async handleNativeRequest(session:Session,request:CodexRpcServerRequest):Promise<unknown> {
    await session.interactionReady;
    if(session.interactions&&(request.method==='item/commandExecution/requestApproval'||request.method==='item/fileChange/requestApproval'||request.method==='item/tool/requestUserInput'))return session.interactions.handle(request);
    const params=object(request.params),name=typeof params?.name==='string'?params.name:typeof params?.toolName==='string'?params.toolName:undefined;
    if(!name)throw Object.assign(Error('Unsupported Codex server request'),{code:-32601});
    const args=params?.arguments??params?.input??{};
    if(name.startsWith('luoshu_task_')){const operation=parseNativeTaskTool(name,args);return this.awaitTool(session,'task',request.id,String(request.id),{kind:'task.request',request_id:String(request.id),operation}).then(value=>this.dynamicToolResponse(value));}
    if(name.startsWith('luoshu_conversation_title')||name.startsWith('luoshu_thread_title')){const update=parseNativeTitleTool(name,args);return this.awaitTool(session,'title',request.id,String(request.id),{kind:name.startsWith('luoshu_conversation')?'conversation.title.request':'thread.title.request',request_id:String(request.id),update} as never).then(value=>this.dynamicToolResponse(value));}
    if(name.startsWith('luoshu_knowledge_')){const operation=parseNativeKnowledgeTool(name,args);return this.awaitTool(session,'knowledge',request.id,String(request.id),{kind:'knowledge.request',request_id:String(request.id),operation} as never).then(value=>this.dynamicToolResponse(value));}
    if(name.startsWith('luoshu_check_'))return this.dynamicToolResponse(parseNativeCheckTool(name,args));
    throw Object.assign(Error('Unsupported Codex server request'),{code:-32601});
  }

  private dynamicToolResponse(value:unknown):{success:true;contentItems:[{type:'inputText';text:string}]} {
    const serialized=typeof value==='string'?value:JSON.stringify(value);
    return {success:true,contentItems:[{type:'inputText',text:serialized??'null'}]};
  }

  private awaitTool(session:Session,kind:PendingTool['kind'],_nativeId:unknown,callId:string,event:EngineEventPayload):Promise<unknown> {
    this.publish(session,event);return new Promise((resolve,reject)=>session.pendingTools.set(callId,{kind,resolve,reject}));
  }

  private nativeNotification(session:Session,method:string,raw:unknown):void {
    if(!session.projection){session.pendingNotifications.push({method,raw});return;}
    for(const event of session.projection.consume(method,raw)){
      if(event.kind==='reply.final')session.replies.push(event);
      if(event.kind==='turn.status'){
        if(event.state==='completed'){session.status='completed';session.result=engineNativeResultSchema.parse({status:'completed',replies:session.replies,reason:null});}
        else if(event.state==='cancelled'){session.status='cancelled';session.result=engineNativeResultSchema.parse({status:'cancelled',replies:session.replies,reason:event.reason});}
        else if(event.state==='failed'||event.state==='unknown'){session.status='failed';session.result=engineNativeResultSchema.parse({status:'failed',replies:session.replies,reason:event.reason??'Codex turn failed'});}
        void this.saveSession(session).catch(()=>undefined);
      }
      this.publish(session,event);
    }
  }

  private publish(session:Session,event:EngineEventPayload):void {
    const native=session.thread&&session.turnId?{native_thread_id:session.thread.id,turn_id:session.turnId,item_id:'item_id' in event&&typeof event.item_id==='string'?event.item_id:null}:null;
    const source={session_id:session.binding.session_id,agent_id:session.binding.agent_id,actor_id:session.binding.actor_id,engine_session_id:session.binding.session_id,run_id:session.currentSubmission?.run_id??session.binding.session_id,submission_id:session.currentSubmission?.submission_id??session.binding.session_id,authorization_revision:session.binding.authorization_revision,device_id:this.options.deviceId,connection_generation:this.generation,native};
    const frame:EngineWireEvent={type:'assistant_engine_event',event_id:randomUUID(),engine_session_id:session.binding.session_id,connection_generation:this.generation,event_sequence:++session.eventSequence,source,event};
    try{this.sender?.(frame);}catch{/* Event delivery is best effort; Engine reconciles terminal state. */}
  }

  private async createWorkspace(runId:string,executionWorkspaceId:string,codebases?:NativeCodebaseSpec[]):Promise<Workspace> {
    const root=join(this.options.stateDir,'assistant-runs',executionWorkspaceId);await mkdir(root,{recursive:true,mode:0o700});
    const workspace:Workspace={runId,root,codebases:new Map(),inputFiles:new Map(),manifest:[],leaseUntil:Date.now()+120_000};
    this.workspaces.set(runId,workspace);if(codebases?.length)await this.populateCodebases(workspace,codebases);return workspace;
  }

  private sessionPath(sessionId:string):string { return join(this.options.stateDir,'assistant-engine',sha256(sessionId).slice(0,48)+'.json'); }
  private async loadSession(sessionId:string):Promise<PersistedSession|undefined> {
    try { const raw=JSON.parse(await readFile(this.sessionPath(sessionId),'utf8')) as PersistedSession; if(!raw||typeof raw!=='object')return undefined; return raw; }
    catch { return undefined; }
  }
  private async saveSession(session:Session):Promise<void> {
    if(!session.workspace||(!session.currentSubmission&&!session.thread))return;
    const path=this.sessionPath(session.binding.session_id);await mkdir(dirname(path),{recursive:true,mode:0o700});
    const value:PersistedSession={binding:session.binding,runId:session.workspace.runId,workspaceRoot:session.workspace.root,codebases:[...session.workspace.codebases.values()],thread:session.thread,turnId:session.turnId};
    await writeFile(path,JSON.stringify(value),'utf8');
  }
  private async restoreWorkspace(saved:PersistedSession,executionWorkspaceId:string):Promise<Workspace|undefined> {
    const expected=resolve(join(this.options.stateDir,'assistant-runs',executionWorkspaceId));
    if(resolve(saved.workspaceRoot)!==expected)return undefined;
    const workspace:Workspace={runId:saved.runId,root:expected,codebases:new Map(),inputFiles:new Map(),manifest:[],leaseUntil:Date.now()+120_000};
    await mkdir(expected,{recursive:true,mode:0o700});
    for(const entry of saved.codebases){
      const spec=nativeCodebaseSpecSchema.parse(entry.spec);const path=resolve(entry.path),checkoutPath=resolve(entry.checkoutPath);
      if(!(path===expected||path.startsWith(expected+sep))||!(checkoutPath===path||checkoutPath.startsWith(path+sep)))throw Error('Persisted assistant workspace escapes its root');
      workspace.codebases.set(spec.id,{spec,path,checkoutPath,baseCommit:entry.baseCommit,branch:entry.branch});
    }
    this.workspaces.set(saved.runId,workspace);return workspace;
  }

  private async prepareWorkspace(runId:string,executionWorkspaceId:string,codebases:NativeCodebaseSpec[],manifest:NativeFileEntry[]):Promise<Workspace> {
    const existing=this.workspaces.get(runId);if(existing&&resolve(existing.root)!==resolve(join(this.options.stateDir,'assistant-runs',executionWorkspaceId)))throw Error('Assistant workspace identity changed');
    const workspace=existing??await this.createWorkspace(runId,executionWorkspaceId,codebases);
    if(workspace.codebases.size&&JSON.stringify([...workspace.codebases.values()].map(item=>item.spec))!==JSON.stringify(codebases))throw Error('Assistant workspace Codebase assignment changed');
    if(!workspace.codebases.size&&codebases.length)await this.populateCodebases(workspace,codebases);
    nativeFileManifestSchema.parse(manifest);workspace.manifest=manifest;workspace.leaseUntil=Date.now()+120_000;return workspace;
  }

  private async populateCodebases(workspace:Workspace,specs:NativeCodebaseSpec[]):Promise<void> {
    for(const spec of specs){
      if(workspace.codebases.has(spec.id))continue;
      const target=spec.access_mode==='read'
        ?join(dirname(workspace.root),`${workspace.runId}-readonly`,'codebases',spec.alias)
        :join(workspace.root,'codebases',spec.alias);
      await mkdir(dirname(target),{recursive:true,mode:0o700});
      if(spec.source.kind==='git')await this.gitClone(spec.source.repository_url,spec.default_branch,target);
      else await this.copyLocal(spec.source.path,target);
      const checkoutPath=resolve(target,spec.root_path);if(!checkoutPath.startsWith(resolve(target)+sep)&&checkoutPath!==resolve(target))throw Error('Codebase root escapes checkout');
      let baseCommit:string;
      try { baseCommit=await this.git(target,['rev-parse','HEAD']); }
      catch { baseCommit=sha256(await this.directoryFingerprint(checkoutPath)).slice(0,40); }
      const branch=spec.access_mode==='write'?`luoshu/feature/device-${spec.id.slice(0,12)}`:null;
      if(branch&&await this.git(target,['rev-parse','--is-inside-work-tree']).then(()=>true,()=>false))await this.git(target,['checkout','-B',branch]);
      workspace.codebases.set(spec.id,{spec,path:target,checkoutPath,baseCommit,branch});
    }
  }

  private async gitClone(source:string,branch:string,target:string):Promise<void> {
    await execFileAsync('git',['clone','--no-hardlinks','--branch',branch,source,target],{timeout:120_000,maxBuffer:64*1024});
  }
  private async copyLocal(source:string,target:string):Promise<void> {
    const real=resolve(source);if((await lstat(real)).isSymbolicLink())throw Error('Local Codebase source must not be a symlink');
    const links=await execFileAsync('find',[real,'-type','l','-print'],{timeout:30_000,maxBuffer:64*1024});if(links.stdout.trim())throw Error('Local Codebase source contains symlinks');
    await cp(real,target,{recursive:true,force:false,errorOnExist:true});
  }
  private async git(cwd:string,args:string[]):Promise<string> {
    const result=await execFileAsync('git',['-C',cwd,...args],{timeout:30_000,maxBuffer:64*1024});return result.stdout.trim();
  }
  private async directoryFingerprint(path:string):Promise<string> {
    const result=await execFileAsync('find',[path,'-type','f','-print0'],{timeout:30_000,maxBuffer:4*1024*1024});return sha256(result.stdout);
  }

  private async buildDelivery(session:Session):Promise<Delivery> {
    const workspace=session.workspace;
    const codebases=await Promise.all([...workspace?.codebases.values()??[]].map(codebase=>this.codebaseReceipt(codebase)));
    const output=await this.collectOutputFiles(workspace?.codebases.values()??[]);
    const sourceSha=sha256(JSON.stringify(output.manifest.map(file=>({file_key:file.file_key,name:file.name,mime_type:file.mime_type,size_bytes:file.size_bytes,sha256:file.sha256}))));
    const value=sealNativeDelivery({engine_session_id:session.binding.session_id,submission_id:session.currentSubmission!.submission_id,run_id:session.currentSubmission!.run_id,delivery_id:randomUUID(),source_sha256:sourceSha,manifest:output.manifest,codebases});
    return {value,files:output.files};
  }
  private async collectOutputFiles(codebases:Iterable<WorkspaceCodebase>):Promise<{manifest:NativeFileEntry[];files:Map<string,Buffer>}> {
    const manifest:NativeFileEntry[]=[];
    const files=new Map<string,Buffer>();let totalBytes=0;
    for(const codebase of codebases){
      if(codebase.spec.access_mode==='read'||manifest.length>=maxDeliveryFiles)continue;
      const paths=await this.changedPaths(codebase.path);
      for(const relativePath of paths){
        if(manifest.length>=maxDeliveryFiles)break;
        const absolute=resolve(codebase.path,relativePath);
        const root=resolve(codebase.checkoutPath);
        if(!(absolute===root||absolute.startsWith(root+sep)))continue;
        const info=await lstat(absolute).catch(()=>undefined);
        if(!info?.isFile()||info.isSymbolicLink())continue;
        const bytes=await readFile(absolute);
        if(bytes.length>NATIVE_FILE_LIMIT||totalBytes+bytes.length>NATIVE_FILE_LIMIT)continue;
        const fileKey=('file_'+manifest.length) as NativeFileEntry['file_key'];
        const safePath=relativePath.replaceAll('/', '__');
        const name=(codebase.spec.alias+'__'+safePath).slice(0,240).replace(/[. ]$/u,'_');
        const entry={file_key:fileKey,name,mime_type:this.mimeType(name),size_bytes:bytes.length,sha256:sha256(bytes)};
        files.set(fileKey,bytes);manifest.push(entry);totalBytes+=bytes.length;
      }
    }
    nativeFileManifestSchema.parse(manifest);
    return {manifest,files};
  }
  private async changedPaths(path:string):Promise<string[]> {
    const [tracked,untracked]=await Promise.all([
      this.git(path,['diff','--name-only','-z','HEAD']).catch(()=>''),
      this.git(path,['ls-files','--others','--exclude-standard','-z']).catch(()=>''),
    ]);
    return [...new Set((tracked+'\0'+untracked).split('\0').map(item=>item.trim()).filter(Boolean))].sort();
  }
  private mimeType(name:string):string {
    const extension=name.toLowerCase().match(/\.([a-z0-9]+)$/u)?.[1];
    return ({json:'application/json',txt:'text/plain',md:'text/markdown',ts:'text/typescript',tsx:'text/typescript',js:'text/javascript',jsx:'text/javascript',html:'text/html',css:'text/css',csv:'text/csv',yaml:'application/yaml',yml:'application/yaml',xml:'application/xml',pdf:'application/pdf',png:'image/png',jpg:'image/jpeg',jpeg:'image/jpeg',gif:'image/gif',webp:'image/webp'} as Record<string,string>)[extension??'']??'application/octet-stream';
  }
  private async codebaseReceipt(codebase:WorkspaceCodebase):Promise<import('../protocol/index.js').NativeCodebaseReceipt> {
    if(codebase.spec.access_mode==='read')return {codebase_id:codebase.spec.id,base_commit:codebase.baseCommit,access_mode:'read',head_commit:null,branch:null,result:'unchanged',changed_paths:[],read_isolation:'enforced'};
    const changed=(await this.changedPaths(codebase.path)).slice(0,500);
    const head=await this.git(codebase.path,['rev-parse','HEAD']).catch(()=>codebase.baseCommit);
    return {codebase_id:codebase.spec.id,base_commit:codebase.baseCommit,access_mode:'write',head_commit:head,branch:codebase.branch,result:changed.length?'changed':'unchanged',changed_paths:changed};
  }

  private async closeClient(session:Session):Promise<void> {
    session.interactions?.close();
    for(const pending of session.pendingTools.values())pending.reject(Error('Assistant engine session closed'));
    session.pendingTools.clear();
    await session.client?.close().catch(()=>undefined);
    session.client=undefined;
  }
}

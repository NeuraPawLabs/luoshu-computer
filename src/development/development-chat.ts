import {realpath} from 'node:fs/promises';
import {arch,platform,userInfo} from 'node:os';
import {join} from 'node:path';
import {chmod,mkdir,writeFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {z} from 'zod';
import {COMPUTER_VERSION} from '../cli/version.js';
import {assertSystemdUserAvailable} from '../engines/native-systemd-supervisor.js';
import type {DevelopmentSession} from '../protocol/development.js';
import {chatAgentSchema,chatInteractionSchema,developmentChatCommand,type ChatAgent,type ChatInteraction,type ChatRespond,type ChatResponse,
  type ChatCommandList,type ChatResult,type ChatStart,type ChatTurn} from '../protocol/development-chat.js';
import {activeTurn,ChatJournal,ChatRequestError,type CapturedChatFile,type WorkspaceRecord} from './chat-journal.js';
import {chatFileCandidates,collectChatFiles,fileDigest} from './chat-files.js';
import {DevelopmentFiles} from './files.js';
import {DevelopmentAgentSessions} from './agent-sessions.js';
import {containsDirectory} from '../shared/local-path.js';
import {DevelopmentWriterConflict,overlapsDirectory} from './workspace-writer.js';
import {resolveDevelopmentAgent} from './sessions.js';
import {runCodexChat} from './chat-codex.js';
import {listOpenCodeCommands,runOpenCodeChat} from './chat-opencode.js';
import {runPiChat} from './chat-pi.js';
import {runClaudeCodeChat} from './chat-claude-code.js';
import {chatText,UnknownChatOutcome,type ChatAgentContext,type ChatNativeAgent} from './chat-native.js';
import {managedDevelopmentEnvironment} from './local-environment.js';
import {DevelopmentTelemetryPlugin} from './telemetry-plugin.js';
import type {ModelProxy} from '../runtime/model-sessions.js';
import {DevelopmentAudit,type AuditScope} from './audit.js';

interface ChatOptions {
  stateDir:string;
  binding:string;
  agentPaths?:Partial<Record<ChatAgent,string>>;
  loadAgentPaths?:()=>Promise<Partial<Record<ChatAgent,string>>>;
  loadEnvironment:(cwd:string)=>Promise<NodeJS.ProcessEnv>;
  assertAuthorized?:()=>void;
  native?:(context:ChatAgentContext)=>ChatNativeAgent;
  maxTurns?:number;
  modelProxy?:(sessionId:string,taskId:string,signal:AbortSignal,agent:ChatAgent)=>Promise<ModelProxy>;
  modelContextWindow?:(modelId:string)=>number|undefined;
  audit?:DevelopmentAudit;
  workspaceControlUrl?:string;
  workspaceControlToken?:string;
}
interface Active {
  turn:ChatTurn;
  controller:AbortController;
  native?:ChatNativeAgent;
  interactions:Map<string,ChatInteraction>;
  done:Promise<void>;
  stop?:Promise<void>;
  responses:Map<string,Promise<void>>;
  attempted:Set<string>;
  pendingInteraction?:string;
  resolved?:(id:string)=>void;
}

const errorText=(error:unknown)=>chatText(error instanceof Error?error.message:String(error),2048);
const nativeAgent=(context:ChatAgentContext)=>context.agent==='codex'?runCodexChat(context):context.agent==='opencode'?runOpenCodeChat(context):context.agent==='pi'?runPiChat(context):runClaudeCodeChat(context);

export class DevelopmentChat {
  private readonly journal:ChatJournal;
  private readonly files=new DevelopmentFiles();
  private readonly active=new Map<string,Active>();
  private readonly threads=new Map<string,Active>();
  private readonly terminalWriters=new Map<DevelopmentSession,string|undefined>();
  private readonly authorizationTimer?:ReturnType<typeof setInterval>;
  private authorizationEpoch=0;
  private closing=false;
  private readonly workspaceCreations=new Map<string,Promise<WorkspaceRecord>>();
  private readonly audit:DevelopmentAudit;
  private readonly ownsAudit:boolean;
  private workspaceControlUrl?:string;
  private workspaceControlToken?:string;
  private workspaceControlRelay?:string;
  constructor(private readonly options:ChatOptions) {
    this.journal=new ChatJournal(options.stateDir,z.uuid().parse(options.binding));
    this.audit=options.audit??new DevelopmentAudit(options.stateDir);
    this.ownsAudit=!options.audit;
    this.workspaceControlUrl=options.workspaceControlUrl;
    this.workspaceControlToken=options.workspaceControlToken;
    void this.installWorkspaceCommand(options.stateDir);
    if (options.assertAuthorized) {
      this.authorizationTimer=setInterval(()=>{
        try { options.assertAuthorized!(); }
        catch { void this.revoke(); }
      },1000);
      this.authorizationTimer.unref();
    }
  }
  async acquireNativeLease(owner:string) {
    if (this.closing) throw new ChatRequestError('The development Worker is shutting down.');
    return this.journal.units.acquire(owner);
  }
  configureWorkspaceControl(url:string,token:string,relay?:string):void { this.workspaceControlUrl=url;this.workspaceControlToken=token;this.workspaceControlRelay=relay; }
  async workspaceControl(command:unknown):Promise<unknown> {
    if(!command||typeof command!=='object'||!['chat_workspace_attach','chat_workspace_members'].includes((command as {action?:unknown}).action as string))
      throw new ChatRequestError('Unsupported workspace control command.');
    return this.handle(command);
  }
  private async installWorkspaceCommand(stateDir:string):Promise<void> {
    const directory=join(stateDir,'native-development','bin'),file=join(directory,'luoshu-workspace');
const script=`#!/bin/sh
set -eu
command="${'${1:-}'}"
shift || true
case "$command" in
  attach) [ "$#" = 1 ] || { echo 'usage: luoshu-workspace attach /absolute/project' >&2; exit 2; }; action=chat_workspace_attach; source_path="$1";;
  members) [ "$#" = 0 ] || { echo 'usage: luoshu-workspace members' >&2; exit 2; }; action=chat_workspace_members;;
  *) echo 'usage: luoshu-workspace attach /absolute/project | members' >&2; exit 2;;
esac
exec ${process.execPath} -e 'const [action,source_path]=process.argv.slice(1);const u=process.env.LUOSHU_WORKSPACE_URL,t=process.env.LUOSHU_WORKSPACE_TOKEN,r=process.env.LUOSHU_WORKSPACE_RELAY,w=process.env.LUOSHU_WORKSPACE_ID;if(!u||!t||!r||!w)throw Error("workspace control is unavailable");fetch(u+"/native/v1/workspace",{method:"POST",headers:{"content-type":"application/json",authorization:"Bearer "+t,"x-luoshu-local-relay":r},body:JSON.stringify({action,workspace_id:w,...(source_path?{source_path}:{})})}).then(async response=>{const text=await response.text();process.stdout.write(text+"\\n");if(!response.ok)process.exitCode=1}).catch(error=>{console.error(error.message);process.exitCode=1})' "$action" "${'${source_path:-}'}"
`;
    await mkdir(directory,{recursive:true,mode:0o700});
    await writeFile(file,script,{mode:0o700});
    await chmod(file,0o700);
  }

  async recoverNativeUnits():Promise<void> {
    await this.journal.units.quiesceAll();
  }

  acquireTerminalWriter(session:DevelopmentSession):()=>void {
    if (this.closing) throw new ChatRequestError('The development Worker is shutting down.');
    const {cwd,agent,engine_session_id:id}=session;
    this.journal.assertWriterAvailable(cwd,agent,id);
    if (id&&this.hasTerminalWriter(agent,id)) {
      throw new DevelopmentWriterConflict('An owner terminal already owns this native session.');
    }
    this.terminalWriters.set(session,id);
    return ()=>{this.terminalWriters.delete(session);};
  }
  private hasTerminalWriter(agent:ChatAgent,nativeSessionId:string):boolean {
    return [...this.terminalWriters].some(([session,initialId])=>
      session.agent===agent&&(initialId===nativeSessionId||session.engine_session_id===nativeSessionId));
  }
  async handle(raw:unknown):Promise<ChatResult> {
    const epoch=this.authorizationEpoch;
    const assertRequest=()=>{
      this.authorize();
      if (epoch!==this.authorizationEpoch) throw new ChatRequestError('The development device binding changed before the request finished.');
    };
    assertRequest();
    const parsed=developmentChatCommand.safeParse(raw);
    if (!parsed.success) throw new ChatRequestError('Invalid development chat command.');
    const command=parsed.data;
    switch (command.action) {
      case 'chat_worker_info': {
        const cwd=userInfo().homedir;
        const environment=await this.environment(cwd).catch(()=>process.env);
        assertRequest();
        const agents=await this.detectAgents(cwd,environment);
        assertRequest();
        return {workspace:{agents,
          platform:{os:platform(),arch:arch(),computer_version:COMPUTER_VERSION}}};
      }
      case 'chat_project_check': {
        const path=await this.directory(command.path);
        const [environment,supervised]=await Promise.all([this.environment(path),
          this.options.native?true:assertSystemdUserAvailable().then(()=>true,()=>false)]);
        assertRequest();
        if (!supervised) return {path,agents:[]};
        const agents=await this.detectAgents(path,environment);
        assertRequest();
        await this.canonicalProject(path);
        assertRequest();
        const repository=await this.files.repository(path,environment).then(async({action:_action,path:_path,...value})=>({...value,...await this.files.repositoryStatus(path,environment)}),()=>undefined);
        return {path,agents,...(repository?{repository}:{})};
      }
      case 'chat_workspace_create': return {workspace:await this.createWorkspace(command.workspace_id,command.source_path)};
      case 'chat_workspace_inspect': return {workspace:await this.inspectWorkspace(command.workspace_id)};
      case 'chat_workspace_remove': await this.removeWorkspace(command.workspace_id); return {removed:true};
      case 'chat_workspace_discard': await this.discardWorkspace(command.workspace_id); return {removed:true};
      case 'chat_workspace_attach': return {workspace:await this.attachWorkspace(command.workspace_id,command.source_path)};
      case 'chat_workspace_members': return {members:await this.workspaceMembers(command.workspace_id)};
      case 'chat_audit_read': return {audit:this.journal.audit(command.scope_id,command.after,command.limit)};
      case 'chat_turn_start': return {turn:await this.start(command,assertRequest)};
      case 'chat_turn_prepare': this.journal.prepare(command); return {prepared:true};
      case 'chat_turn_dispatch': {
        const input=this.journal.prepared(command.turn_id);
        if(input.chat_id!==command.chat_id||input.path!==command.path||input.agent!==command.agent)throw new ChatRequestError('The saved message belongs to another chat.');
        return {turn:await this.start({...input,action:'chat_turn_start',native_session_id:command.native_session_id,model_session_id:command.model_session_id},assertRequest)};
      }
      case 'chat_turn_content': return {items:this.journal.content(command.chat_id,command.turn_ids)};
      case 'chat_turn_output': return this.journal.output(command.turn_id,command.after);
      case 'chat_content_delete': {
        await this.journal.units.quiesce(command.chat_id);
        const thread=this.journal.thread(command.chat_id);
        if (!thread&&command.native_session_ids.length) throw new ChatRequestError('The Worker could not locate the native session binding.');
        if (thread) {
          const baseEnvironment=await this.options.loadEnvironment(thread.path).catch(()=>process.env);
          const sessions=new DevelopmentAgentSessions({cwd:thread.path,environment:await managedDevelopmentEnvironment(this.options.stateDir,baseEnvironment)});
          const nativeIds=new Set(command.native_session_ids);
          if (thread.native_session_id) nativeIds.add(thread.native_session_id);
          for (const nativeId of nativeIds) await sessions.delete(thread.agent,thread.path,nativeId);
        }
        this.journal.deleteContent(command.chat_id);
        return {deleted:true};
      }
      case 'chat_response_prepare': {
        const response={...command,action:'chat_turn_respond' as const};
        const turn=this.require(command.turn_id);
        if(!this.journal.response(response)){
          if(turn.status!=='waiting'||turn.interaction?.id!==command.interaction_id)throw new ChatRequestError('This interaction is no longer awaiting a response.');
          this.validateResponse(turn.interaction,command.response);
        }
        this.journal.prepareResponse(response);
        return {prepared:true};
      }
      case 'chat_response_dispatch': return {turn:await this.respond(this.journal.preparedResponse(command.turn_id,command.request_id),assertRequest)};
      case 'chat_commands': return this.commands(command,assertRequest);
      case 'chat_turn_read': return {turn:this.journal.read(command.turn_id)};
      case 'chat_turn_cancel': return {turn:await this.cancel(command.turn_id)};
      case 'chat_turn_respond': return {turn:await this.respond(command,assertRequest)};
      case 'chat_turn_file': {
        const file=this.journal.file(command.turn_id,command.path);
        if (!file||file.bytes.length!==file.file.size_bytes||fileDigest(file.bytes)!==file.sha256) throw new ChatRequestError('The turn file is unavailable.');
        if (await this.directory(file.project)!==file.project) throw new ChatRequestError('The turn project is unavailable.');
        assertRequest();
        return {file:{...file.file,content_base64:file.bytes.toString('base64')}};
      }
    }
  }
  private async commands(command:ChatCommandList,assertRequest:()=>void):Promise<{commands:Array<{name:string;description:string}>}> {
    const cwd=await this.canonicalProject(command.path);
    assertRequest();
    if(command.agent==='codex'||command.agent==='pi'||command.agent==='claude_code')return {commands:[]};
    const environment=await this.environment(cwd);
    assertRequest();
    const executable=await resolveDevelopmentAgent(command.agent,await this.agentPaths(),cwd,environment);
    const lease=await this.journal.units.acquire(command.chat_id);
    try {
      await this.canonicalProject(cwd);
      assertRequest();
      const commands=await listOpenCodeCommands({cwd,executable,environment,lease});
      await this.canonicalProject(cwd);
      assertRequest();
      return {commands};
    } finally {lease.released();}
  }
  private authorize():void {
    if (this.closing) throw new ChatRequestError('The development Worker is shutting down.');
    try { this.options.assertAuthorized?.(); }
    catch { throw new ChatRequestError('The development device binding is no longer authorized.'); }
  }
  private async directory(path:string):Promise<string> {
    try {
      const [canonical,state] = await Promise.all([this.files.directory(path),realpath(this.options.stateDir)]);
      if (containsDirectory(state,canonical) && !this.journal.isManagedWorkspacePath(canonical)) throw Error('Choose a project directory outside the Worker state.');
      return canonical;
    } catch (error) { throw new ChatRequestError(errorText(error)); }
  }
  private async canonicalProject(path:string):Promise<string> {
    if (await this.directory(path)!==path) throw new ChatRequestError('A canonical project path is required. Check the project again.');
    return path;
  }
  private async environment(path:string):Promise<NodeJS.ProcessEnv> {
    try { return await managedDevelopmentEnvironment(this.options.stateDir,await this.options.loadEnvironment(path)); }
    catch (error) { throw new ChatRequestError(errorText(error)); }
  }
  private async agentPaths() { return this.options.loadAgentPaths?.() ?? this.options.agentPaths ?? {}; }
  private async detectAgents(cwd:string,environment:NodeJS.ProcessEnv):Promise<ChatAgent[]> {
    const paths=await this.agentPaths();
    const agents=await Promise.all(chatAgentSchema.options.map(async agent=>{
      try {
        await resolveDevelopmentAgent(agent,paths,cwd,environment);
        return agent;
      } catch {return undefined;}
    }));
    return agents.filter(agent=>agent!==undefined);
  }
  private async createWorkspace(id:string,sourcePath:string) {
    const existing=this.journal.workspace(id);
    if(existing)return this.inspectWorkspace(id);
    const pending=this.workspaceCreations.get(id);
    if(pending)return pending.then(record=>this.inspectRecord(record));
    const promise=(async()=>{
      const environment=await this.environment(sourcePath);
      const created=await this.files.createWorktree(this.options.stateDir,id,sourcePath,environment);
      const record:WorkspaceRecord={workspace_id:created.workspace_id,mode:'worktree',source_path:created.source_path,workspace_root:created.workspace_root,
        workspace_path:created.workspace_path,repository_path:created.repository_path,merge_target_ref:created.merge_target_ref,base_commit:created.base_commit!,branch:created.branch! ,status:'ready'};
      try { this.journal.saveWorkspace(record); }
      catch (error) { await this.files.removeWorktree(record,environment).catch(()=>undefined); throw error; }
      return record;
    })();
    this.workspaceCreations.set(id,promise);
    try { return await promise.then(record=>this.inspectRecord(record)); }
    finally { if(this.workspaceCreations.get(id)===promise)this.workspaceCreations.delete(id); }
  }
  private async inspectRecord(record:WorkspaceRecord) {
    const environment=await this.environment(record.source_path).catch(()=>process.env);
    const inspection=await this.files.inspectWorktree(record,environment);
    this.journal.saveWorkspace({...record,status:inspection.status});
    return inspection;
  }
  private async inspectWorkspace(id:string) {
    const record=this.journal.workspace(id);
    if(!record)throw new ChatRequestError('Unknown development workspace.');
    const primary=await this.inspectRecord(record),members=await this.workspaceMembers(id);
    if(!members.length)return primary;
    const status:import('../protocol/development-chat.js').WorkspaceInspection['status']=members.some(item=>item.status==='broken')?'broken':members.some(item=>item.status==='needs_review')?'needs_review':members.every(item=>item.status==='merged_pending_cleanup')?'merged_pending_cleanup':'ready';
    return {...primary,status,clean:primary.clean&&members.every(item=>item.clean),merged:primary.merged&&members.every(item=>item.merged),reason:members.find(item=>item.reason)?.reason};
  }
  private async attachWorkspace(id:string,sourcePath:string) {
    const source=await this.files.repository(sourcePath,await this.environment(sourcePath));
    const existing=this.journal.workspaceMember(id,source.repository_path);
    if(existing)return this.inspectMember(existing);
    const memberId=`${id.slice(0,8)}-${createHash('sha256').update(source.repository_path).digest('hex').slice(0,24)}`;
    const environment=await this.environment(sourcePath).catch(()=>process.env);
    const created=await this.files.createWorktree(this.options.stateDir,memberId,sourcePath,environment,{group:id,branch:`luoshu/workspace/${id}/${memberId}`});
    const record:import('./chat-journal.js').WorkspaceMemberRecord={...created,workspace_id:id,member_id:memberId,mode:'worktree',base_commit:created.base_commit!,branch:created.branch!,status:'ready'};
    try { this.journal.saveWorkspaceMember(record); } catch(error) { await this.files.removeWorktree(record,environment).catch(()=>undefined); throw error; }
    return this.inspectMember(record);
  }
  private async inspectMember(record:import('./chat-journal.js').WorkspaceMemberRecord) {
    const inspection=await this.files.inspectWorktree(record,await this.environment(record.source_path).catch(()=>process.env));
    this.journal.saveWorkspaceMember({...record,status:inspection.status});
    return inspection;
  }
  private async workspaceMembers(id:string) {
    const members=this.journal.workspaceMembers(id);
    return Promise.all(members.map(member=>this.inspectMember(member)));
  }
  private async discardWorkspace(id:string):Promise<void> {
    const record=this.journal.workspace(id);
    if(!record)throw new ChatRequestError('Unknown development workspace.');
    const environment=await this.environment(record.source_path).catch(()=>process.env);
    const inspection=await this.files.inspectWorktree(record,environment);
    if(inspection.status!=='merged_pending_cleanup'&&!(inspection.status==='ready'&&inspection.clean&&inspection.head_commit===inspection.base_commit))
      throw new ChatRequestError('Worktree 已有需要保留的修改，无法自动清理。');
    const members=await Promise.all(this.journal.workspaceMembers(id).map(member=>this.inspectMember(member)));
    if(members.some(item=>item.status!=='merged_pending_cleanup'&&!(item.status==='ready'&&item.clean&&item.head_commit===item.base_commit)))
      throw new ChatRequestError('附加仓库 Worktree 已有需要保留的修改，无法自动清理。');
    for(const member of this.journal.workspaceMembers(id))
      await this.files.removeWorktree(member,await this.environment(member.source_path).catch(()=>process.env));
    await this.files.removeWorktree(record,environment);
    this.journal.deleteWorkspaceMembers(id);
    this.journal.deleteWorkspace(id);
  }
  private async removeWorkspace(id:string):Promise<void> {
    const record=this.journal.workspace(id);
    if(!record)throw new ChatRequestError('Unknown development workspace.');
    const environment=await this.environment(record.source_path).catch(()=>process.env);
    const inspection=await this.files.inspectWorktree(record,environment);
    if(inspection.status!=='merged_pending_cleanup')throw new ChatRequestError('Worktree 尚未确认合并，或仍有未提交修改。');
    for(const member of this.journal.workspaceMembers(id)){
      const memberInspection=await this.inspectMember(member);
      if(memberInspection.status!=='merged_pending_cleanup')throw new ChatRequestError('仍有附加仓库尚未确认合并。');
      await this.files.removeWorktree(member,await this.environment(member.source_path).catch(()=>process.env));
    }
    await this.files.removeWorktree(record,environment);
    this.journal.deleteWorkspace(id);
  }
  private async start(command:ChatStart,assertRequest:()=>void):Promise<ChatTurn> {
    const replay=this.journal.replay(command);
    if (replay) return replay;
    const cwd=await this.canonicalProject(command.path);
    assertRequest();
    let savedEnvironment:NodeJS.ProcessEnv|undefined;
    const queuedReplay=this.journal.replay(command);
    if (queuedReplay) return queuedReplay;
    if (this.active.size>=(this.options.maxTurns??16)) throw new ChatRequestError('Development chat capacity is full.');
    const prior=this.threads.get(command.chat_id);
    try { await this.journal.units.quiesce(command.chat_id); }
    catch (error) { throw new ChatRequestError(errorText(error)); }
    let admission:ReturnType<ChatJournal['admit']>;
    try {
      admission=this.journal.admit(command,nativeSessionId=>{
        if ([...this.terminalWriters.keys()].some(session=>overlapsDirectory(cwd,session.cwd))||
          (nativeSessionId&&this.hasTerminalWriter(command.agent,nativeSessionId))) {
          throw new DevelopmentWriterConflict('An owner terminal still owns this project or native session.');
        }
      });
    } catch (error) {
      if (error instanceof DevelopmentWriterConflict) throw new ChatRequestError(error.message);
      throw error;
    }
    if (!admission.created) return admission.turn;
    const active:Active={turn:admission.turn,controller:new AbortController(),interactions:new Map(),responses:new Map(),attempted:new Set(),done:Promise.resolve()};
    this.active.set(command.turn_id,active);
    this.threads.set(command.chat_id,active);
    active.done=Promise.resolve().then(async()=>{
      if (prior) await prior.done;
      await this.execute(active,command,savedEnvironment);
    }).finally(()=>{
      this.active.delete(command.turn_id);
      if (this.threads.get(command.chat_id)===active) this.threads.delete(command.chat_id);
    });
    void active.done.catch(()=>undefined);
    return structuredClone(admission.turn);
  }
  private async execute(active:Active,command:ChatStart,savedEnvironment?:NodeJS.ProcessEnv):Promise<void> {
    const candidates=chatFileCandidates(command.path);
    let outputSequence=0;
    let terminal:Partial<Omit<ChatTurn,'id'>>|undefined;
    let model:ModelProxy|undefined;
    let auditScope:AuditScope|undefined;
    try { auditScope=this.audit.begin(command.chat_id,command.turn_id,{agent:command.agent,cwd:command.path,text:command.text}); } catch { auditScope=undefined; }
    let telemetryPlugin=new DevelopmentTelemetryPlugin();
    const save=(patch:Partial<Omit<ChatTurn,'id'>>,files?:CapturedChatFile[]) => {
      if (!activeTurn(active.turn.status)) return;
      const {interaction:_old,...previous}=active.turn;
      const interaction=active.interactions.values().next().value;
      const next={...previous,...patch};
      if (patch.telemetry&&previous.telemetry) {
        next.telemetry={...previous.telemetry,...patch.telemetry,...(patch.telemetry.context?{context:patch.telemetry.context}: {})};
      }
      if (activeTurn(next.status)) {
        next.status=interaction?'waiting':'running';
        if (interaction) next.interaction=interaction;
      }
      if (next.reply) next.reply=chatText(next.reply,128*1024);
      if (next.progress) next.progress=chatText(next.progress,16*1024);
      if (next.error) next.error=chatText(next.error,2048);
      next.started_at??=active.turn.started_at??Date.now();
      if ((next.reply||next.progress)&&next.first_output_at===undefined) next.first_output_at=Date.now();
      if (next.status&&!activeTurn(next.status)) next.finished_at??=Date.now();
      const timing=telemetryPlugin.snapshot(next.finished_at??Date.now());
      next.telemetry={...timing,...next.telemetry};
      const windowTokens=model&&this.options.modelContextWindow?.(model.modelId);
      if (next.telemetry?.context&&next.telemetry.context.window_tokens==null&&windowTokens)
        next.telemetry={...next.telemetry,context:{...next.telemetry.context,window_tokens:windowTokens}};
      this.journal.save(next,command.chat_id,files);
      active.turn=next;
    };
    const assertCurrent=()=>{
      active.controller.signal.throwIfAborted();
      this.authorize();
    };
    const resolved=(id:string)=>{if (active.interactions.delete(id)) save({});};
    active.resolved=resolved;
    try {
      assertCurrent();
      await this.installWorkspaceCommand(this.options.stateDir);
      const baseEnvironment=savedEnvironment??await this.environment(command.path);
      const environment={...baseEnvironment,
        ...(this.workspaceControlUrl?{LUOSHU_WORKSPACE_URL:this.workspaceControlUrl}:{}),
        ...(this.workspaceControlToken?{LUOSHU_WORKSPACE_TOKEN:this.workspaceControlToken}:{}),
        ...(this.workspaceControlRelay?{LUOSHU_WORKSPACE_RELAY:this.workspaceControlRelay}:{}),
        LUOSHU_WORKSPACE_ID:command.workspace_id??command.chat_id,
        PATH:[join(this.options.stateDir,'native-development','bin'),baseEnvironment.PATH??''].filter(Boolean).join(':')};
      const executable=await resolveDevelopmentAgent(command.agent,await this.agentPaths(),command.path,environment);
      if (await this.directory(command.path)!==command.path) throw Error('The chat project changed during preparation.');
      assertCurrent();
      if(command.model_session_id){
        if(!this.options.modelProxy)throw Error('Temporary model transport is unavailable');
        model=await this.options.modelProxy(command.model_session_id,command.turn_id,active.controller.signal,command.agent);
        assertCurrent();
        telemetryPlugin=new DevelopmentTelemetryPlugin();
      }
      const priorContext=command.native_session_id===null?this.journal.branchContext(command.chat_id,command.turn_id):'';
      const workspaceHint=this.workspaceControlUrl?'\n\nThis native session may attach another Git repository without starting a second Agent session. When the task requires another repository, run `luoshu-workspace attach /absolute/repository/path`, then use the returned Worktree path. Run `luoshu-workspace members` to inspect attached repositories.':'';
      const prompt=(priorContext?`Previous Luoshu development conversation. Use it as context only.\n\n${priorContext}\n\nCurrent request:\n${command.text}`:command.text)+workspaceHint;
      const context:ChatAgentContext={id:command.turn_id,chatId:command.chat_id,cwd:command.path,agent:command.agent,
        prompt,executable,environment,stateDir:join(this.options.stateDir,'native-development',`chat-${this.options.binding}`),
        nativeSessionId:active.turn.native_session_id,inputKind:command.input_kind,signal:active.controller.signal,assertCurrent,...(auditScope?{audit:auditScope,auditRuntime:(runtime:import('./audit-collector.js').AuditCollectorRuntime)=>this.audit.registerRuntime(auditScope!,runtime)}:{}),
        nativeLease:()=>this.journal.units.acquire(command.chat_id),publish:patch=>{
          if (patch.status&&!activeTurn(patch.status)) {terminal=patch;return;}
          save(patch);
        },
        output:(channel,text,continuation=false)=>{
          if(!text)return;
          if(auditScope)this.audit.recordOutput(auditScope,channel,text);
          const redacted=chatText(text,256*1024);
          let part='',partIndex=0;
          const emit=()=>{
            if(!part)return;
            this.journal.appendOutput(command.turn_id,{sequence:++outputSequence,channel,text:part,continuation:continuation||partIndex>0});
            partIndex++;part='';
          };
          for(const character of redacted){
            if(Buffer.byteLength(part+character,'utf8')>32*1024)emit();
            part+=character;
          }
          emit();
        },
        interaction:value=>{
          assertCurrent();
          const parsed=chatInteractionSchema.safeParse(value);
          if (!parsed.success||active.interactions.size>=16) throw Error('The native agent requested unsupported user input.');
          if(auditScope)this.audit.recordInteraction(auditScope,value.kind,value.id);
          active.interactions.set(value.id,parsed.data);save({});
        },
        resolved,artifact:candidates.add,model};
      active.native=(this.options.native??nativeAgent)(context);
      await active.native.run();
      if (active.stop) await active.stop;
      if (terminal) {
        const files=terminal.status==='completed'&&!active.controller.signal.aborted&&await this.directory(command.path).catch(()=>undefined)===command.path?
          await collectChatFiles(command.path,candidates.paths):[];
        if (files.length) {
          try {save({...terminal,files:files.map(file=>file.file)},files);}
          catch {save(terminal);}
        } else save(terminal);
      }
      if (activeTurn(active.turn.status)) {
        if (!active.controller.signal.aborted) throw new UnknownChatOutcome('The native agent exited before reporting the turn outcome.');
        save({status:'cancelled'});
      }
    } catch (error) {
      if (active.stop) {
        try { await active.stop; }
        catch { save({status:'unknown',error:'The native agent exit could not be confirmed.'});return; }
      }
      if (active.controller.signal.aborted) save({status:'cancelled'});
      else save({status:error instanceof UnknownChatOutcome?'unknown':'failed',error:errorText(error)});
    } finally { model?.close(); if(auditScope)await this.audit.finish(auditScope,active.turn.status); }
  }
  private require(id:string):ChatTurn {
    const value=this.journal.read(id);
    if (!value) throw new ChatRequestError('Unknown development chat turn.');
    return value;
  }
  private async cancel(id:string):Promise<ChatTurn> {
    const active=this.active.get(id);
    let turn=this.journal.cancelBeforeStart(id);
    if (activeTurn(turn.status)) {
      if (!active) throw new ChatRequestError('The active turn belongs to another Worker process.');
      await this.stop(active);
      turn=this.require(id);
    } else if (turn.status==='unknown'&&active) {
      await active.done;
      turn=this.require(id);
    }
    if (turn.status!=='unknown') return turn;
    const chat=this.journal.latestUnknownChat(id);
    if (!chat) return this.require(id);
    try { await this.journal.units.quiesce(chat); }
    catch { return this.require(id); }
    return this.journal.confirmUnknownStopped(id);
  }
  private async stop(active:Active):Promise<void> {
    if (!active.stop) {
      active.stop=Promise.race([
        Promise.resolve().then(()=>active.native?.stop()),
        delay(8_000,undefined,{ref:false}).then(()=>{throw new ChatRequestError('The native agent exit could not be confirmed.');}),
      ]);
      active.controller.abort();
    }
    await active.done;
  }
  private async respond(command:ChatRespond,assertRequest:()=>void):Promise<ChatTurn> {
    const turn=this.require(command.turn_id);
    const existing=this.journal.response(command);
    const active=this.active.get(command.turn_id);
    if (existing) {
      const pending=active?.responses.get(command.request_id);
      if (pending) await pending;
      else if (existing!=='applied') throw new ChatRequestError('The native interaction response could not be confirmed.');
      return this.require(turn.id);
    }
    const interaction=turn.interaction;
    if (turn.status!=='waiting'||!interaction||interaction.id!==command.interaction_id||!active?.native||active.pendingInteraction||active.attempted.has(interaction.id)) {
      throw new ChatRequestError('This interaction is no longer awaiting a response.');
    }
    this.validateResponse(interaction,command.response);
    this.journal.beginResponse(command);
    active.attempted.add(interaction.id);
    active.pendingInteraction=interaction.id;
    const effect=command.response.kind==='approval'&&command.response.decision==='cancel'?
      async()=>{await this.cancel(turn.id);}:()=>active.native!.respond(interaction.id,command.response);
    const receipt=Promise.resolve().then(()=>{assertRequest();return effect();}).then(()=>{
      this.journal.finishResponse(command,'applied');
      active.resolved?.(interaction.id);
    },()=>{
      this.journal.finishResponse(command,'unknown');
      throw new ChatRequestError('The native interaction response could not be confirmed.');
    }).finally(()=>{active.responses.delete(command.request_id);active.pendingInteraction=undefined;});
    active.responses.set(command.request_id,receipt);
    await receipt;
    return this.require(turn.id);
  }
  private validateResponse(interaction:ChatInteraction,response:ChatResponse):void {
    if (interaction.kind==='approval'&&response.kind==='approval'&&interaction.decisions.includes(response.decision)) return;
    if (interaction.kind==='input'&&response.kind==='input') {
      const keys=Object.keys(response.answers);
      if (keys.length===interaction.questions.length&&interaction.questions.every(question=>
        Object.hasOwn(response.answers,question.id)&&(question.multiple||response.answers[question.id].length===1)&&
        new Set(response.answers[question.id]).size===response.answers[question.id].length&&
        (!question.options.length||response.answers[question.id].every(value=>question.options.includes(value))))) return;
    }
    throw new ChatRequestError('The response does not match the current native interaction.');
  }
  async revoke():Promise<void> {
    this.authorizationEpoch++;
    await this.cancelAll();
  }
  private async cancelAll():Promise<void> {
    await Promise.allSettled([...this.active.values()].map(active=>this.stop(active)));
  }
  async close():Promise<void> {
    if (this.closing) return;
    this.closing=true;
    clearInterval(this.authorizationTimer);
    const responses=[...this.active.values()].flatMap(active=>[...active.responses.values()]);
    await this.cancelAll();
    await Promise.allSettled([...this.active.values()].map(active=>active.done));
    await Promise.allSettled(responses);
    this.journal.close();
    if(this.ownsAudit)this.audit.close();
  }
}

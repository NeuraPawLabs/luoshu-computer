import {realpath} from 'node:fs/promises';
import {arch,platform,userInfo} from 'node:os';
import {join} from 'node:path';
import {z} from 'zod';
import {COMPUTER_VERSION} from '../cli/version.js';
import {assertSystemdUserAvailable} from '../engines/native-systemd-supervisor.js';
import type {DevelopmentSession} from '../protocol/development.js';
import {chatAgentSchema,chatInteractionSchema,developmentChatCommand,type ChatAgent,type ChatInteraction,type ChatRespond,type ChatResponse,
  type ChatCommandList,type ChatResult,type ChatSavedCatalog,type ChatStart,type ChatTurn} from '../protocol/development-chat.js';
import {DevelopmentAgentSessions,SESSION_LIST_LIMIT} from './agent-sessions.js';
import {activeTurn,ChatJournal,ChatRequestError,type CapturedChatFile} from './chat-journal.js';
import {chatFileCandidates,collectChatFiles,fileDigest} from './chat-files.js';
import {DevelopmentFiles} from './files.js';
import {containsDirectory} from '../shared/local-path.js';
import {DevelopmentWriterConflict,overlapsDirectory} from './workspace-writer.js';
import {resolveDevelopmentAgent} from './sessions.js';
import {runCodexChat} from './chat-codex.js';
import {listOpenCodeCommands,runOpenCodeChat} from './chat-opencode.js';
import {runPiChat} from './chat-pi.js';
import {runClaudeCodeChat} from './chat-claude-code.js';
import {chatText,UnknownChatOutcome,type ChatAgentContext,type ChatNativeAgent} from './chat-native.js';
import type {ModelProxy} from '../runtime/model-sessions.js';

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
  constructor(private readonly options:ChatOptions) {
    this.journal=new ChatJournal(options.stateDir,z.uuid().parse(options.binding));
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
        return {path,agents};
      }
      case 'chat_turn_start': return {turn:await this.start(command,assertRequest)};
      case 'chat_turn_prepare': this.journal.prepare(command); return {prepared:true};
      case 'chat_turn_dispatch': {
        const input=this.journal.prepared(command.turn_id);
        if(input.chat_id!==command.chat_id||input.path!==command.path||input.agent!==command.agent)throw new ChatRequestError('The saved message belongs to another chat.');
        return {turn:await this.start({...input,action:'chat_turn_start',native_session_id:command.native_session_id,model_session_id:command.model_session_id},assertRequest)};
      }
      case 'chat_turn_content': return {items:this.journal.content(command.chat_id,command.turn_ids)};
      case 'chat_turn_output': return this.journal.output(command.turn_id,command.after);
      case 'chat_content_delete': this.journal.deleteContent(command.chat_id);return {deleted:true};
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
      case 'chat_saved_catalog': return this.savedCatalog(assertRequest);
      case 'chat_commands': return this.commands(command,assertRequest);
      case 'chat_saved_history': {
        const path=await this.canonicalProject(command.path);
        assertRequest();
        const environment=await this.environment(path);
        assertRequest();
        const store=new DevelopmentAgentSessions({cwd:path,environment});
        const copies=command.chat_id?this.journal.historyCopies(command.chat_id,command.native_session_id):undefined;
        const {messages,truncated}=await store.savedHistory(command.agent,path,command.native_session_id,copies)
          .catch(()=>{throw new ChatRequestError('The saved session history is unavailable for this directory.');});
        await this.canonicalProject(path);
        assertRequest();
        return {messages,truncated};
      }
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
  private async savedCatalog(assertRequest:()=>void):Promise<ChatSavedCatalog> {
    const cwd=userInfo().homedir;
    const environment=await this.options.loadEnvironment(cwd).catch(()=>undefined);
    assertRequest();
    const store=new DevelopmentAgentSessions({cwd,environment});
    // Leave room for historical entries whose directories were removed or replaced.
    // Include managed native threads too: Engine uses their native thread ID
    // to refresh the persisted Luoshu chat title in place.
    const catalog=await store.catalog(2*SESSION_LIST_LIMIT);
    const directories=[...new Set(catalog.sessions.map(session=>session.cwd))];
    const checked=await Promise.all(directories.map(path=>this.canonicalProject(path).then(()=>path,()=>undefined)));
    assertRequest();
    const available=new Set(checked);
    const managed=this.journal.managedSessions();
    const sessions=catalog.sessions.filter(session=>available.has(session.cwd)&&(!managed.has(session.id)||
      !/^(?:Codex Session$|OpenCode Session$|Luoshu development chat$|New session(?: - |$))/i.test(session.title)));
    return {sessions:sessions.slice(0,SESSION_LIST_LIMIT),truncated:catalog.truncated||sessions.length>SESSION_LIST_LIMIT};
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
      if (containsDirectory(state,canonical)) throw Error('Choose a project directory outside the Worker state.');
      return canonical;
    } catch (error) { throw new ChatRequestError(errorText(error)); }
  }
  private async canonicalProject(path:string):Promise<string> {
    if (await this.directory(path)!==path) throw new ChatRequestError('A canonical project path is required. Check the project again.');
    return path;
  }
  private async environment(path:string):Promise<NodeJS.ProcessEnv> {
    try { return await this.options.loadEnvironment(path); }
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
  private async start(command:ChatStart,assertRequest:()=>void):Promise<ChatTurn> {
    const replay=this.journal.replay(command);
    if (replay) return replay;
    const cwd=await this.canonicalProject(command.path);
    assertRequest();
    let verifiedSessionId:string|undefined,savedEnvironment:NodeJS.ProcessEnv|undefined;
    if (command.native_session_id&&!this.journal.hasThread(command.chat_id)) {
      savedEnvironment=await this.environment(cwd);
      assertRequest();
      const store=new DevelopmentAgentSessions({cwd,environment:savedEnvironment});
      if (!await store.hasSavedSession(command.agent,cwd,command.native_session_id)) {
        throw new ChatRequestError('The saved native session is unavailable for this project and Agent.');
      }
      verifiedSessionId=command.native_session_id;
      await this.canonicalProject(cwd);
      assertRequest();
    }
    const queuedReplay=this.journal.replay(command);
    if (queuedReplay) return queuedReplay;
    if (this.active.size>=(this.options.maxTurns??16)) throw new ChatRequestError('Development chat capacity is full.');
    const prior=this.threads.get(command.chat_id);
    try { await this.journal.units.quiesce(command.chat_id); }
    catch (error) { throw new ChatRequestError(errorText(error)); }
    let admission:ReturnType<ChatJournal['admit']>;
    try {
      admission=this.journal.admit(command,verifiedSessionId,nativeSessionId=>{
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
    const save=(patch:Partial<Omit<ChatTurn,'id'>>,files?:CapturedChatFile[]) => {
      if (!activeTurn(active.turn.status)) return;
      const {interaction:_old,...previous}=active.turn;
      const interaction=active.interactions.values().next().value;
      const next={...previous,...patch};
      if (activeTurn(next.status)) {
        next.status=interaction?'waiting':'running';
        if (interaction) next.interaction=interaction;
      }
      if (next.reply) next.reply=chatText(next.reply,128*1024);
      if (next.progress) next.progress=chatText(next.progress,16*1024);
      if (next.error) next.error=chatText(next.error,2048);
      this.journal.save(next,command.chat_id,files,active.turn.native_session_id);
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
      const environment=savedEnvironment??await this.environment(command.path);
      const executable=await resolveDevelopmentAgent(command.agent,await this.agentPaths(),command.path,environment);
      if (await this.directory(command.path)!==command.path) throw Error('The chat project changed during preparation.');
      assertCurrent();
      if(command.model_session_id){
        if(!this.options.modelProxy)throw Error('Temporary model transport is unavailable');
        model=await this.options.modelProxy(command.model_session_id,command.turn_id,active.controller.signal,command.agent);
        assertCurrent();
      }
      const context:ChatAgentContext={id:command.turn_id,chatId:command.chat_id,cwd:command.path,agent:command.agent,
        prompt:command.text,executable,environment,stateDir:join(this.options.stateDir,'native-development',`chat-${this.options.binding}`),
        nativeSessionId:active.turn.native_session_id,inputKind:command.input_kind,signal:active.controller.signal,assertCurrent,
        nativeLease:()=>this.journal.units.acquire(command.chat_id),publish:patch=>{
          if (patch.status&&!activeTurn(patch.status)) {terminal=patch;return;}
          save(patch);
        },
        output:(channel,text,continuation=false)=>{
          if(!text)return;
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
    } finally { model?.close(); }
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
    await this.journal.units.quiesce(chat);
    return this.journal.confirmUnknownStopped(id);
  }
  private async stop(active:Active):Promise<void> {
    if (!active.stop) {
      active.stop=Promise.resolve().then(()=>active.native?.stop());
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
  }
}

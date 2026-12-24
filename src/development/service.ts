import {userInfo} from 'node:os';
import {DevelopmentEnvironmentError} from './local-environment.js';
import { DevelopmentFiles } from './files.js';
import { DevelopmentSessions,resolveDevelopmentAgent,type DevelopmentOutput,type DevelopmentSessionOptions } from './sessions.js';
import { DevelopmentAgentSessions, SESSION_LIST_LIMIT, type DevelopmentAgentSessionOptions } from './agent-sessions.js';
import { developmentCommandSchema, type DevelopmentResult } from '../protocol/index.js';
import {agentIdSchema,type AgentId} from '../protocol/index.js';
import {DevelopmentNotices} from './session-notices.js';
import type {DevelopmentAudit} from './audit.js';

export interface DevelopmentServiceOptions extends DevelopmentAgentSessionOptions, Pick<DevelopmentSessionOptions,'acquireTerminalWriter'|'loadAgentPaths'> { agentPaths?: Partial<Record<AgentId, string>>; activeCount?: () => number; maxSessions?: number; leaseMs?: number | null; loadEnvironment?: (cwd:string)=>Promise<NodeJS.ProcessEnv>; gitSshCommand?: string; onOutput?: (event: DevelopmentOutput) => void; onNoticesChanged?:()=>void; audit?:DevelopmentAudit; }

export class AgentAccessDenied extends Error {
  constructor(){super('此 Agent 未获设备所有者授权。');}
}

export class DevelopmentService {
  readonly files = new DevelopmentFiles();
  readonly sessions: DevelopmentSessions;
  private readonly notices?:DevelopmentNotices;
  constructor(private readonly options: DevelopmentServiceOptions = {}) {
    this.notices=options.onNoticesChanged&&new DevelopmentNotices(options.onNoticesChanged);
    this.sessions = new DevelopmentSessions({...options, notices:this.notices});
  }
  setOutputSink(sink: (event: DevelopmentOutput) => void): void { this.sessions.setOutputSink(sink); }

  async handle(value: unknown, authorize:()=>void=()=>{}, allowed?:ReadonlySet<AgentId>): Promise<DevelopmentResult> {
    authorize();
    const command = developmentCommandSchema.parse(value);
    const permitted=(agent:AgentId)=>!allowed||allowed.has(agent);
    const requireAgent=(agent:AgentId)=>{if(!permitted(agent))throw new AgentAccessDenied();};
    switch (command.action) {
      case 'list': return this.files.list(command.path);
      case 'repository': {
        const path = await this.files.directory(command.path);
        return this.files.repository(path,await this.environment(path));
      }
      case 'agents': {
        const path=await this.files.directory(command.path).catch(()=>{
          throw new DevelopmentEnvironmentError('无法打开该目录。请检查路径和设备账号的访问权限。');
        });
        const environment=await this.environment(path);
        const paths=await this.options.loadAgentPaths?.()??this.options.agentPaths??{};
        const found=await Promise.all(agentIdSchema.options.filter(permitted).map(async agent=>{
          try {await resolveDevelopmentAgent(agent,paths,path,environment);return agent;}
          catch {return undefined;}
        }));
        const repository=await this.files.repository(path,environment).then(async({action:_action,path:_path,...value})=>({...value,...await this.files.repositoryStatus(path,environment)}),()=>undefined);
        return {action:'agents',path,agents:found.filter(agent=>agent!==undefined),...(repository?{repository}:{})};
      }
      case 'sessions': {
        const path=await this.files.directory(command.path);
        const agentSessions=await this.historyStore(path);
        const result=await agentSessions.listAll(path);
        return {...result,sessions:result.sessions.filter(session=>permitted(session.agent))};
      }
      case 'session_catalog': return this.sessionCatalog(command.recent_paths,permitted);
      case 'active_sessions': return this.sessions.activeSessions();
      case 'notices': return {action:'notices',notices:this.notices?.snapshot().filter(notice=>permitted(notice.agent))??[]};
      case 'history': {
        requireAgent(command.agent);
        const path=await this.files.directory(command.path);
        if (command.process_id) {
          const {store,nativeId}=this.sessions.historySource(command.process_id,path,command.agent);
          return store.history(command.agent,path,nativeId,command.cursor);
        }
        const agentSessions=await this.historyStore(path);
        return agentSessions.history(command.agent,path,command.engine_session_id!,command.cursor);
      }
      case 'preview': return this.files.preview(command.path);
      case 'open': {
        requireAgent(command.agent);
        const cwd=await this.files.directory(command.cwd);
        const environment=await this.environment(cwd);
        return this.sessions.open({...command,cwd},authorize,environment);
      }
      case 'read':
        requireAgent(this.sessions.agentForSession(command.session_id));
        return command.wait_ms
        ? this.sessions.readWhenReady(command.session_id, command.after, command.wait_ms)
        : this.sessions.read(command.session_id, command.after);
      case 'input': requireAgent(this.sessions.agentForSession(command.session_id));return this.sessions.input(command.session_id, command.data);
      case 'resize': requireAgent(this.sessions.agentForSession(command.session_id));return this.sessions.resize(command.session_id, command.cols, command.rows);
      case 'stop': return this.sessions.stop(command.session_id);
      case 'renew': return this.sessions.renew(command.session_ids.filter(id=>{try{return permitted(this.sessions.agentForSession(id));}catch{return false;}}));
    }
  }
  private async sessionCatalog(recentPaths: string[],permitted:(agent:AgentId)=>boolean): Promise<Extract<DevelopmentResult,{action:'session_catalog'}>> {
    const home = userInfo().homedir;
    const shared = this.historyStore(home).catch(() => new DevelopmentAgentSessions(this.options));
    const recent = [...new Set(recentPaths)];
    const [catalog, ...projects] = await Promise.all([
      shared.then(store => store.catalog(2*SESSION_LIST_LIMIT)),
      ...recent.map(path => this.files.directory(path).then(async cwd => (await this.historyStore(cwd)).listAll(cwd)).catch(() => undefined)),
    ]);
    const entries = new Map(catalog.sessions.map(session => [JSON.stringify([session.agent,session.cwd,session.id]),session]));
    for (const project of projects) {
      for (const session of project?.sessions ?? []) entries.set(JSON.stringify([session.agent,session.cwd,session.id]),session);
    }
    const directoryChecks = new Map<string,Promise<boolean>>();
    const candidates = [...entries.values()].filter(session=>permitted(session.agent)).sort((left,right) => right.updated_at - left.updated_at);
    for (const {cwd} of candidates) {
      if (!directoryChecks.has(cwd)) directoryChecks.set(cwd,this.files.directory(cwd).then(path => path === cwd,() => false));
    }
    const allowed = await Promise.all(candidates.map(({cwd}) => directoryChecks.get(cwd)));
    const sessions = candidates.filter((_,index) => allowed[index]);
    return {action:'session_catalog', sessions:sessions.slice(0,SESSION_LIST_LIMIT),
      truncated:catalog.truncated || projects.some(project => project?.truncated) || sessions.length > SESSION_LIST_LIMIT};
  }
  private async environment(cwd:string):Promise<NodeJS.ProcessEnv> {
    return this.options.loadEnvironment?.(cwd) ?? process.env;
  }
  private async historyStore(cwd:string) {
    return new DevelopmentAgentSessions({...this.options,cwd,environment:await this.environment(cwd)});
  }
  active(): number { return this.sessions.active(); }
  occupied(): number { return this.sessions.occupied(); }
  async stopAll(): Promise<void> { await this.sessions.shutdown(); }
}

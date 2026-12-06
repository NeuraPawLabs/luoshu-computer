import type {CodexPermissions} from '../runtime/codex-permissions.js';
import {DevelopmentEnvironmentError} from './local-environment.js';
import { DevelopmentFiles } from './files.js';
import { DevelopmentSessions,resolveDevelopmentAgent,type DevelopmentOutput,type DevelopmentSessionOptions } from './sessions.js';
import { AgentHistory,DevelopmentAgentSessions, SESSION_LIST_LIMIT, type DevelopmentAgentSessionOptions } from './agent-sessions.js';
import { developmentCommandSchema, type DevelopmentCommand, type DevelopmentResult } from '../protocol/index.js';
import {agentIdSchema,type AgentId,type DeviceMutableConfiguration} from '../protocol/index.js';
import { DevelopmentRootPolicy } from './root-policy.js';
import {DevelopmentNotices} from './session-notices.js';

export interface DevelopmentServiceOptions extends DevelopmentAgentSessionOptions, Pick<DevelopmentSessionOptions,'acquireTerminalWriter'> { managedConfig?:boolean; codexPermissions?:CodexPermissions; roots?: string[]; rootPolicy?: DevelopmentRootPolicy; agentPaths?: Partial<Record<AgentId, string>>; activeCount?: () => number; maxSessions?: number; leaseMs?: number | null; loadEnvironment?: (cwd:string)=>Promise<NodeJS.ProcessEnv>; gitSshCommand?: string; onOutput?: (event: DevelopmentOutput) => void; onNoticesChanged?:()=>void; }

export class DevelopmentService {
  private readonly managedConfig:boolean;
  readonly codexPermissions?:CodexPermissions;
  readonly files: DevelopmentFiles;
  readonly sessions: DevelopmentSessions;
  readonly rootPolicy: DevelopmentRootPolicy;
  private readonly notices?:DevelopmentNotices;
  constructor(private readonly options: DevelopmentServiceOptions = {}) {
    this.managedConfig=options.managedConfig??false;
    this.codexPermissions=options.codexPermissions;
    this.rootPolicy = options.rootPolicy ?? new DevelopmentRootPolicy({ roots: options.roots });
    this.files = new DevelopmentFiles({ rootPolicy: this.rootPolicy });
    this.notices=options.onNoticesChanged&&new DevelopmentNotices(options.onNoticesChanged);
    this.sessions = new DevelopmentSessions({...options, codexPermissions:this.codexPermissions, rootPolicy: this.rootPolicy, roots:this.files.roots,notices:this.notices});
  }
  setOutputSink(sink: (event: DevelopmentOutput) => void): void { this.sessions.setOutputSink(sink); }
  applyConfig(config:DeviceMutableConfiguration, revision: string): void {
    const roots=config.development_policy.mode==='home'?null:config.development_policy.mode==='custom'?[...config.development_policy.roots]:[];
    this.rootPolicy.setApplied(roots, revision);
    this.sessions.updateConfig(config.agent_paths, config.capacity, config.codex_sandbox);
  }

  async handle(value: unknown, authorize:()=>void=()=>{}): Promise<DevelopmentResult> {
    authorize();
    const command = developmentCommandSchema.parse(value);
    switch (command.action) {
      case 'codex_settings':
        if(!this.codexPermissions)throw Error('请先更新设备端以支持 Codex 权限配置');
        return {action:'codex_settings',state:await this.codexPermissions.state()};
      case 'roots': return { action: 'roots', roots: this.files.roots };
      case 'roots_state': return { action: 'roots_state', state: this.rootPolicy.state() };
      case 'list': return this.files.list(command.path);
      case 'repository': {
        const path = await this.files.directory(command.path);
        return this.files.repository(path,await this.environment(path));
      }
      case 'agents': {
        const path=await this.files.directory(command.path).catch(()=>{
          throw new DevelopmentEnvironmentError('无法打开该目录。请检查路径和设备允许的开发目录。');
        });
        const environment=await this.environment(path);
        const found=await Promise.all(agentIdSchema.options.map(async agent=>{
          try {await resolveDevelopmentAgent(agent,this.options.agentPaths??{},path,environment);return agent;}
          catch {return undefined;}
        }));
        return {action:'agents',path,agents:found.filter(agent=>agent!==undefined)};
      }
      case 'sessions': {
        const path=await this.files.directory(command.path);
        const agentSessions=await this.historyStore(path);
        return agentSessions.listAll(path);
      }
      case 'session_catalog': return this.sessionCatalog(command.recent_paths);
      case 'active_sessions': return this.sessions.activeSessions();
      case 'notices': return {action:'notices',notices:this.notices?.snapshot()??[]};
      case 'history': {
        const path=await this.files.directory(command.path);
        if (command.process_id) {
          const {store,nativeId}=await this.sessions.historySource(command.process_id,path,command.agent);
          return nativeId?store.history(command.agent,path,nativeId,command.cursor):new AgentHistory().result(undefined,command.cursor);
        }
        const agentSessions=await this.historyStore(path);
        return agentSessions.history(command.agent,path,command.engine_session_id!,command.cursor);
      }
      case 'preview': return this.files.preview(command.path);
      case 'open': {
        const cwd=await this.files.directory(command.cwd);
        const environment=await this.environment(cwd);
        if(command.mode==='resume'&&command.engine_session_id)
          await new DevelopmentAgentSessions({...this.options,environment,cwd}).assertResumable(command.agent,cwd,command.engine_session_id);
        return this.sessions.open({...command,cwd},authorize,environment);
      }
      case 'read': return command.wait_ms
        ? this.sessions.readWhenReady(command.session_id, command.after, command.wait_ms)
        : this.sessions.read(command.session_id, command.after);
      case 'input': return this.sessions.input(command.session_id, command.data);
      case 'resize': return this.sessions.resize(command.session_id, command.cols, command.rows);
      case 'stop': return this.sessions.stop(command.session_id);
      case 'renew': return this.sessions.renew(command.session_ids);
    }
  }
  private async sessionCatalog(recentPaths: string[]): Promise<Extract<DevelopmentResult,{action:'session_catalog'}>> {
    const roots = this.files.roots;
    if (!roots.length) return {action:'session_catalog', sessions:[], truncated:false};
    const home = this.rootPolicy.state().default_root;
    const shared = this.historyStore(home).catch(() => new DevelopmentAgentSessions(this.options));
    const recent = [...new Set(recentPaths)];
    const [catalog, ...projects] = await Promise.all([
      shared.then(store => store.catalog(roots)),
      ...recent.map(path => this.files.directory(path).then(async cwd => (await this.historyStore(cwd)).listAll(cwd)).catch(() => undefined)),
    ]);
    const entries = new Map(catalog.sessions.map(session => [JSON.stringify([session.agent,session.cwd,session.id]),session]));
    for (const project of projects) {
      for (const session of project?.sessions ?? []) entries.set(JSON.stringify([session.agent,session.cwd,session.id]),session);
    }
    const directoryChecks = new Map<string,Promise<boolean>>();
    const candidates = [...entries.values()].sort((left,right) => right.updated_at - left.updated_at);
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

import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { open, readdir, readFile, rm, stat, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import {developmentAgentSessionSummarySchema, type AgentId, type DevelopmentHistory, type DevelopmentHistoryCursor, type DevelopmentHistoryMessage, type DevelopmentResult} from '../protocol/index.js';

export const SESSION_LIST_LIMIT = 100;
const HISTORY_TEXT_LIMIT = 256 * 1024;
const HISTORY_FILE_LIMIT = 8 * 1024 * 1024;
const HISTORY_MESSAGE_LIMIT = 1000;

function parseRecord(value: string): Record<string, any> | undefined {
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : undefined;
  } catch { return undefined; }
}

export class AgentHistory {
  private readonly messages:DevelopmentHistoryMessage[] = [];
  private length = 0;
  truncated = false;
  append(id:string, role:unknown, content:string, time?:number,nativeTurnId?:string):void {
    if (role !== 'user' && role !== 'assistant') return;
    let text = stripVTControlCharacters(content).replace(/\r\n/g,'\n').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '').trim();
    if (!text) return;
    if (text.length>HISTORY_TEXT_LIMIT) {
      const end=HISTORY_TEXT_LIMIT-2;
      text=text.slice(0,/[\uD800-\uDBFF]/.test(text[end-1])?end-1:end)+'\n…';
      this.truncated=true;
    }
    this.messages.push({id,role,text,...(time&&Number.isSafeInteger(time)&&time>0?{timestamp:time}:{}),
      ...(nativeTurnId?{native_turn_id:nativeTurnId}:{})});
    this.length+=text.length;
    while (this.length>HISTORY_TEXT_LIMIT||this.messages.length>HISTORY_MESSAGE_LIMIT) {
      this.length-=this.messages.shift()!.text.length;
      this.truncated=true;
    }
  }
  result(engineSessionId?:string,cursor?:DevelopmentHistoryCursor):DevelopmentHistory {
    const hash=(messages:DevelopmentHistoryMessage[])=>createHash('sha256').update(JSON.stringify(messages)).digest('hex');
    const count=this.messages.length;
    const revision=hash(this.messages);
    const prefix=count?hash(this.messages.slice(0,-1)):revision;
    let from=0;
    if (cursor&&cursor.count<=count) {
      if (cursor.revision===(cursor.count===count?revision:hash(this.messages.slice(0,cursor.count)))) from=cursor.count;
      else if (cursor.count>0&&cursor.prefix===hash(this.messages.slice(0,cursor.count-1))) from=cursor.count-1;
    }
    return {action:'history',...(engineSessionId?{engine_session_id:engineSessionId}:{}),from,revision,prefix,messages:this.messages.slice(from),truncated:this.truncated};
  }
}

export interface DevelopmentAgentSessionOptions {
  environment?: NodeJS.ProcessEnv;
  cwd?: string;
  codexHome?: string;
  opencodeDataDir?: string;
  piSessionDir?: string;
  claudeConfigDir?: string;
}

type AgentSessionSummary = Extract<DevelopmentResult, { action: 'sessions' }>['sessions'][number];
type SessionList = Pick<Extract<DevelopmentResult, { action: 'sessions' }>, 'sessions' | 'truncated'>;
const unavailableSession=()=>new Error('Native Agent session history is unavailable for this directory');
type HistoryCopies=ReadonlyMap<string,{text:string;reply:string}>;
const isHistoryCopy=(copies:HistoryCopies|undefined,id:string|undefined,role:unknown,text:string)=>{
  const copy=id?copies?.get(id):undefined;
  const original=role==='user'?copy?.text:copy?.reply;
  return Boolean(original&&original.trim()===text.trim());
};

function directoryFilter(column: 'cwd' | 'directory', cwd?: string) {
  return cwd === undefined ? {sql: '1', bindings: []} : {sql: `${column} = ?`, bindings: [cwd]};
}

function codexResumableCondition(columns:{name:string}[]):string {
  // Older stores lack source. Plain CLI source strings are not JSON.
  return columns.some(column=>column.name==='source')
    ? "CASE WHEN json_valid(source) THEN json_type(source, '$.subagent') IS NULL ELSE 1 END"
    : '1';
}

const timestamp = (value: unknown): number => {
  const numeric = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(numeric) || numeric < 0) return 0;
  return numeric < 1_000_000_000_000 ? Math.round(numeric * 1000) : Math.round(numeric);
};

const milliseconds = (value: unknown): number => {
  const numeric = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(numeric) && numeric >= 0 ? Math.round(numeric) : 0;
};

const title = (value: unknown, fallback: string): string => {
  const text = typeof value === 'string' ? value.trim() : '';
  return (text || fallback).slice(0, 1000);
};

type PiSessionEntry = Record<string, any>;
type PiSessionInfo = AgentSessionSummary & {file:string;entries?:PiSessionEntry[]};

const piSessionDirectoryName = (cwd:string) => {
  const withoutRoot=cwd.startsWith('/')||cwd.startsWith('\\')?cwd.slice(1):cwd;
  return `--${withoutRoot.replaceAll('/','-').replaceAll('\\','-').replaceAll(':','-')}--`;
};
const claudeProjectDirectoryName = (cwd:string) => cwd.replaceAll('/','-').replaceAll('\\','-').replaceAll(':','-');
const piTime = (value:unknown):number => {
  if (typeof value === 'string') {
    const parsed=Date.parse(value);
    return Number.isFinite(parsed)?parsed:0;
  }
  return milliseconds(value);
};
const piMessageText = (message:PiSessionEntry):string => {
  if (typeof message.content === 'string') return message.content;
  if (!Array.isArray(message.content)) return '';
  return message.content.flatMap((part:PiSessionEntry)=>part?.type==='text'&&typeof part.text==='string'?[part.text]:[]).join('\n');
};
const claudeMessageText = (message:PiSessionEntry):string => {
  if (typeof message.content === 'string') return message.content;
  if (!Array.isArray(message.content)) return '';
  return message.content.flatMap((part:PiSessionEntry)=>part?.type==='text'&&typeof part.text==='string'?[part.text]:[]).join('\n');
};
const claudeVisibleText = (entry:PiSessionEntry,message:PiSessionEntry):string => {
  if (entry.isMeta===true||entry.isSidechain===true) return '';
  const text=claudeMessageText(message);
  return /<(?:command-name|local-command-|system-reminder)/u.test(text)?'':text;
};

export class DevelopmentAgentSessions {
  private readonly codexHome: string;
  private readonly openCodeDb: string;
  private readonly piSessionsDir: string;
  private readonly customPiSessionsDir: boolean;
  private readonly claudeProjectsDir: string;

  constructor(options: DevelopmentAgentSessionOptions = {}) {
    const env=options.environment??process.env;
    const home=env.HOME||homedir();
    const cwd=options.cwd??process.cwd();
    this.codexHome=resolve(cwd,options.codexHome??(env.CODEX_HOME||join(home,'.codex')));
    const openCodeData=options.opencodeDataDir??(env.OPENCODE_DATA_DIR||join(env.XDG_DATA_HOME||join(home,'.local','share'),'opencode'));
    this.openCodeDb=resolve(cwd,options.opencodeDataDir?join(openCodeData,'opencode.db'):env.OPENCODE_DB||join(openCodeData,'opencode.db'));
    const piAgentDir=env.PI_CODING_AGENT_DIR||join(home,'.pi','agent');
    const configuredPiSessions=options.piSessionDir??env.PI_CODING_AGENT_SESSION_DIR;
    this.customPiSessionsDir=configuredPiSessions!==undefined;
    this.piSessionsDir=resolve(cwd,configuredPiSessions??join(piAgentDir,'sessions'));
    const claudeConfigDir=options.claudeConfigDir??env.CLAUDE_CONFIG_DIR??join(home,'.claude');
    this.claudeProjectsDir=resolve(cwd,join(claudeConfigDir,'projects'));
  }

  async list(agent: AgentId, cwd: string): Promise<Extract<DevelopmentResult, { action: 'sessions' }>> {
    const result = agent==='codex' ? await this.listCodex(cwd) : agent==='opencode' ? await this.listOpenCode(cwd) : agent==='pi' ? await this.listPi(cwd) : agent==='claude_code' ? await this.listClaude(cwd) : {sessions:[],truncated:false};
    return {action: 'sessions', path: cwd, ...result};
  }

  async listAll(cwd: string): Promise<Extract<DevelopmentResult, { action: 'sessions' }>> {
    return {action: 'sessions', path: cwd, ...await this.listAgents(cwd)};
  }

  catalog(limit=SESSION_LIST_LIMIT):Promise<SessionList> {
    return this.listAgents(undefined,limit);
  }

  private async listAgents(cwd?:string,limit=SESSION_LIST_LIMIT):Promise<SessionList> {
    const [codex, opencode, pi, claude] = await Promise.all([this.listCodex(cwd,limit), this.listOpenCode(cwd,limit), this.listPi(cwd,limit), this.listClaude(cwd,limit)]);
    const sessions = [...codex.sessions, ...opencode.sessions, ...pi.sessions, ...claude.sessions].sort(sessionOrder);
    return {sessions: sessions.slice(0,limit), truncated:sessions.length>limit||codex.truncated||opencode.truncated||pi.truncated||claude.truncated};
  }

  async history(agent: AgentId, cwd: string, id: string, cursor?:DevelopmentHistoryCursor):Promise<DevelopmentHistory> {
    const history = agent === 'codex' ? await this.codexHistory(cwd, id) : agent === 'opencode' ? this.openCodeHistory(cwd, id) : agent === 'pi' ? await this.piHistory(cwd,id) : agent === 'claude_code' ? await this.claudeHistory(cwd,id) : new AgentHistory();
    return history.result(id,cursor);
  }

  async hasSavedSession(agent:AgentId,cwd:string,id:string):Promise<boolean> {
    if(agent==='pi')return Boolean(await this.piSession(cwd,id));
    if(agent==='claude_code')return Boolean(await this.claudeSession(cwd,id));
    if (agent==='codex') return Boolean(await this.savedCodexSession(cwd,id));
    let db:Database.Database|undefined;
    try {
      db=new Database(this.openCodeDb,{readonly:true,fileMustExist:true,timeout:200});
      return this.hasOpenCodeSession(db,cwd,id);
    } catch {return false;}
    finally {db?.close();}
  }

  async delete(agent:AgentId,cwd:string,id:string):Promise<void> {
    if(agent==='codex') {
      await this.deleteCodex(cwd,id);
      return;
    }
    if(agent==='opencode') {
      this.deleteOpenCode(cwd,id);
      return;
    }
    const session=agent==='pi'?await this.piSession(cwd,id):await this.claudeSession(cwd,id);
    if (!session) return;
    await unlink(session.file).catch(error=>{
      if ((error as NodeJS.ErrnoException).code!=='ENOENT') throw error;
    });
    if (agent==='claude_code') await rm(join(dirname(session.file),id),{recursive:true,force:true});
  }

  async savedHistory(agent:AgentId,cwd:string,id:string,copies?:HistoryCopies):Promise<DevelopmentHistory> {
    if(agent==='pi')return (await this.piHistory(cwd,id,copies)).result(id);
    if(agent==='claude_code')return (await this.claudeHistory(cwd,id,copies)).result(id);
    if (agent==='opencode') return this.openCodeHistory(cwd,id,copies).result(id);
    const session=await this.savedCodexSession(cwd,id);
    if (!session) throw unavailableSession();
    return (await this.readCodexHistory(id,session.rollout_path,copies)).result(id);
  }

  restoreOpenCodeSession(cwd:string,id:string,target:string,projectId:string,permission:string):void {
    const source=new Database(this.openCodeDb,{readonly:true,fileMustExist:true,timeout:200});
    let destination:Database.Database|undefined;
    try {
      const db=destination=new Database(target,{fileMustExist:true,timeout:200});
      db.transaction(()=>{
        if (db.prepare('SELECT 1 FROM session WHERE id=?').get(id)) return;
        source.transaction(()=>{
          const session=source.prepare(`SELECT title,slug,version,time_created,time_updated FROM session
            WHERE id=? AND directory=? AND (time_archived IS NULL OR time_archived=0)`).get(id,cwd) as Record<string,unknown>|undefined;
          if (!session) throw unavailableSession();
          // Keep the original thread and its messages. Use the sandbox's project and approval rules.
          db.prepare(`INSERT INTO session (id,project_id,directory,title,slug,version,permission,time_created,time_updated)
            VALUES (@id,@projectId,@cwd,@title,@slug,@version,@permission,@time_created,@time_updated)`)
            .run({...session,id,projectId,cwd,permission});
          const message=db.prepare(`INSERT INTO message (id,session_id,time_created,time_updated,data)
            VALUES (@id,@session_id,@time_created,@time_updated,@data)`);
          for (const row of source.prepare('SELECT id,session_id,time_created,time_updated,data FROM message WHERE session_id=?').iterate(id)) {
            message.run(row);
          }
          const part=db.prepare(`INSERT INTO part (id,message_id,session_id,time_created,time_updated,data)
            VALUES (@id,@message_id,@session_id,@time_created,@time_updated,@data)`);
          for (const row of source.prepare(`SELECT p.id,p.message_id,p.session_id,p.time_created,p.time_updated,p.data FROM part p
            JOIN message m ON p.message_id=m.id AND p.session_id=m.session_id WHERE p.session_id=?`).iterate(id)) {
            part.run(row);
          }
        })();
      }).immediate();
    } finally {destination?.close();source.close();}
  }

  private async piFilesInDirectory(directory:string):Promise<string[]> {
    try {
      const entries=await readdir(directory);
      return (await Promise.all(entries.filter(name=>name.endsWith('.jsonl')).map(async name=>{
        const file=join(directory,name);
        return (await stat(file).then(value=>value.isFile(),()=>false))?file:undefined;
      }))).filter((file):file is string=>file!==undefined);
    } catch { return []; }
  }

  private async piSessionFiles(cwd?:string):Promise<string[]> {
    if (this.customPiSessionsDir || cwd!==undefined) {
      const directory=cwd===undefined?this.piSessionsDir:join(this.piSessionsDir,piSessionDirectoryName(resolve(cwd)));
      return this.piFilesInDirectory(directory);
    }
    try {
      const entries=await readdir(this.piSessionsDir,{withFileTypes:true});
      const direct=entries.filter(entry=>entry.isFile()&&entry.name.endsWith('.jsonl')).map(entry=>join(this.piSessionsDir,entry.name));
      const directories=entries.filter(entry=>entry.isDirectory()||entry.isSymbolicLink()).map(entry=>join(this.piSessionsDir,entry.name));
      const nested=(await Promise.all(directories.map(directory=>this.piFilesInDirectory(directory)))).flat();
      return [...direct,...nested];
    } catch { return []; }
  }

  private async readPiSession(file:string,includeEntries=false):Promise<PiSessionInfo|undefined> {
    let raw:string;
    try { raw=await readFile(file,'utf8'); } catch { return; }
    let header:PiSessionEntry|undefined;
    let name:string|undefined;
    let firstUser:string|undefined;
    let updated=0;
    const entries:PiSessionEntry[]=[];
    for (const line of raw.split(/\r?\n/u)) {
      const entry=parseRecord(line);
      if (!entry) continue;
      if (!header) {
        if (entry.type!=='session'||typeof entry.id!=='string'||typeof entry.cwd!=='string') return;
        header=entry;
        continue;
      }
      if (includeEntries) entries.push(entry);
      if (entry.type==='session_info') name=typeof entry.name==='string'?entry.name:undefined;
      if (entry.type!=='message'||!entry.message||typeof entry.message!=='object'||Array.isArray(entry.message)) continue;
      const message=entry.message as PiSessionEntry;
      const role=message.role;
      const text=piMessageText(message);
      const at=piTime(message.timestamp??entry.timestamp);
      if ((role==='user'||role==='assistant')&&at>updated) updated=at;
      if (!firstUser&&role==='user'&&text.trim()) firstUser=text;
    }
    if (!header) return;
    const fileTime=await stat(file).then(value=>Math.round(value.mtimeMs),()=>0);
    const created=piTime(header.timestamp)||fileTime;
    const parsed=developmentAgentSessionSummarySchema.safeParse({
      id:header.id,agent:'pi',cwd:header.cwd,title:title(name??firstUser,'Pi Session'),
      created_at:created,updated_at:updated||created||fileTime,
    });
    if (!parsed.success) return;
    return {...parsed.data,file,...(includeEntries?{entries}: {})};
  }

  private async piSession(cwd:string,id:string):Promise<PiSessionInfo|undefined> {
    const expected=resolve(cwd);
    for (const file of await this.piSessionFiles(cwd)) {
      const session=await this.readPiSession(file);
      if (session?.id===id&&resolve(session.cwd)===expected) return session;
    }
  }

  private async piHistory(cwd:string,id:string,copies?:HistoryCopies):Promise<AgentHistory> {
    const session=await this.piSession(cwd,id);
    if (!session) throw unavailableSession();
    const full=await this.readPiSession(session.file,true);
    if (!full?.entries) throw unavailableSession();
    const byId=new Map<string,PiSessionEntry>();
    for (const entry of full.entries) if (typeof entry.id==='string') byId.set(entry.id,entry);
    const leaf=[...full.entries].reverse().find(entry=>typeof entry.id==='string');
    const active:PiSessionEntry[]=[];
    if (leaf) {
      const seen=new Set<string>();
      let current:PiSessionEntry|undefined=leaf;
      while (current&&typeof current.id==='string'&&!seen.has(current.id)) {
        seen.add(current.id);
        active.push(current);
        current=typeof current.parentId==='string'?byId.get(current.parentId):undefined;
      }
      active.reverse();
    } else active.push(...full.entries);
    const history=new AgentHistory();
    for (const [index,entry] of active.entries()) {
      if (entry.type!=='message'||!entry.message||typeof entry.message!=='object'||Array.isArray(entry.message)) continue;
      const message=entry.message as PiSessionEntry;
      const role=message.role;
      const text=piMessageText(message);
      if (role!=='user'&&role!=='assistant'||!text) continue;
      const idValue=typeof entry.id==='string'?entry.id:`pi-${index}`;
      if (isHistoryCopy(copies,typeof entry.id==='string'?entry.id:undefined,role,text)) continue;
      history.append(idValue,role,text,piTime(message.timestamp??entry.timestamp),copies?.has(idValue)?idValue:undefined);
    }
    return history;
  }

  private async listPi(cwd?:string,limit=SESSION_LIST_LIMIT):Promise<SessionList> {
    const expected=cwd===undefined?undefined:resolve(cwd);
    const files=await this.piSessionFiles(cwd);
    const sessions:AgentSessionSummary[]=[];
    const seen=new Set<string>();
    for (const file of files) {
      const session=await this.readPiSession(file);
      if (!session||expected!==undefined&&resolve(session.cwd)!==expected||seen.has(session.id)) continue;
      seen.add(session.id);
      const {file:_,entries:__,...summary}=session;
      sessions.push(summary);
    }
    sessions.sort(sessionOrder);
    return {sessions:sessions.slice(0,limit),truncated:files.length>limit||sessions.length>limit};
  }

  private async claudeFilesInDirectory(directory:string):Promise<string[]> {
    try {
      const entries=await readdir(directory);
      return (await Promise.all(entries.filter(name=>name.endsWith('.jsonl')).map(async name=>{
        const file=join(directory,name);
        return (await stat(file).then(value=>value.isFile(),()=>false))?file:undefined;
      }))).filter((file):file is string=>file!==undefined);
    } catch { return []; }
  }

  private async claudeSessionFiles(cwd?:string):Promise<string[]> {
    if (cwd!==undefined) return this.claudeFilesInDirectory(join(this.claudeProjectsDir,claudeProjectDirectoryName(resolve(cwd))));
    try {
      const entries=await readdir(this.claudeProjectsDir,{withFileTypes:true});
      const direct=entries.filter(entry=>entry.isFile()&&entry.name.endsWith('.jsonl')).map(entry=>join(this.claudeProjectsDir,entry.name));
      const directories=entries.filter(entry=>entry.isDirectory()||entry.isSymbolicLink()).map(entry=>join(this.claudeProjectsDir,entry.name));
      const nested=(await Promise.all(directories.map(directory=>this.claudeFilesInDirectory(directory)))).flat();
      return [...direct,...nested];
    } catch { return []; }
  }

  private async readClaudeSession(file:string,includeEntries=false):Promise<PiSessionInfo|undefined> {
    let raw:string;
    try { raw=await readFile(file,'utf8'); } catch { return; }
    let sessionId:string|undefined;
    let cwd:string|undefined;
    let firstUser:string|undefined;
    let created=0;
    let updated=0;
    const entries:PiSessionEntry[]=[];
    for (const line of raw.split(/\r?\n/u)) {
      const entry=parseRecord(line);
      if (!entry) continue;
      if (includeEntries) entries.push(entry);
      if (!sessionId&&typeof entry.sessionId==='string') sessionId=entry.sessionId;
      if (!cwd&&typeof entry.cwd==='string') cwd=entry.cwd;
      const at=piTime(entry.timestamp);
      if (at>0&&(created===0||at<created)) created=at;
      if (at>updated) updated=at;
      if ((entry.type==='user'||entry.type==='assistant')&&entry.message&&typeof entry.message==='object'&&!Array.isArray(entry.message)) {
        const message=entry.message as PiSessionEntry;
        const text=claudeVisibleText(entry,message);
        if (!firstUser&&entry.type==='user'&&text.trim()) firstUser=text;
      }
    }
    if (!sessionId) sessionId=file.split('/').at(-1)?.replace(/\.jsonl$/u,'');
    if (!sessionId||!cwd) return;
    const fileTime=await stat(file).then(value=>Math.round(value.mtimeMs),()=>0);
    const parsed=developmentAgentSessionSummarySchema.safeParse({
      id:sessionId,agent:'claude_code',cwd,title:title(firstUser,'Claude Code Session'),
      created_at:created||fileTime,updated_at:updated||created||fileTime,
    });
    if (!parsed.success) return;
    return {...parsed.data,file,...(includeEntries?{entries}: {})};
  }

  private async claudeSession(cwd:string,id:string):Promise<PiSessionInfo|undefined> {
    const expected=resolve(cwd);
    for (const file of await this.claudeSessionFiles(cwd)) {
      const session=await this.readClaudeSession(file);
      if (session?.id===id&&resolve(session.cwd)===expected) return session;
    }
  }

  private async claudeHistory(cwd:string,id:string,copies?:HistoryCopies):Promise<AgentHistory> {
    const session=await this.claudeSession(cwd,id);
    if (!session) throw unavailableSession();
    const full=await this.readClaudeSession(session.file,true);
    if (!full?.entries) throw unavailableSession();
    const byId=new Map<string,PiSessionEntry>();
    for (const entry of full.entries) if (typeof entry.uuid==='string'&&!entry.isSidechain) byId.set(entry.uuid,entry);
    const leaf=[...full.entries].reverse().find(entry=>typeof entry.uuid==='string'&&!entry.isSidechain);
    const active:PiSessionEntry[]=[];
    if (leaf) {
      const seen=new Set<string>();
      let current:PiSessionEntry|undefined=leaf;
      while (current&&typeof current.uuid==='string'&&!seen.has(current.uuid)) {
        seen.add(current.uuid);
        active.push(current);
        current=typeof current.parentUuid==='string'?byId.get(current.parentUuid):undefined;
      }
      active.reverse();
    } else active.push(...full.entries);
    const history=new AgentHistory();
    for (const [index,entry] of active.entries()) {
      if ((entry.type!=='user'&&entry.type!=='assistant')||!entry.message||typeof entry.message!=='object'||Array.isArray(entry.message)||entry.isSidechain) continue;
      const message=entry.message as PiSessionEntry;
      const text=claudeVisibleText(entry,message);
      if (!text) continue;
      const idValue=typeof entry.uuid==='string'?entry.uuid:`claude-${index}`;
      if (isHistoryCopy(copies,typeof entry.uuid==='string'?entry.uuid:undefined,message.role,text)) continue;
      history.append(idValue,message.role,text,piTime(entry.timestamp),copies?.has(idValue)?idValue:undefined);
    }
    return history;
  }

  private async listClaude(cwd?:string,limit=SESSION_LIST_LIMIT):Promise<SessionList> {
    const expected=cwd===undefined?undefined:resolve(cwd);
    const files=await this.claudeSessionFiles(cwd);
    const sessions:AgentSessionSummary[]=[];
    const seen=new Set<string>();
    for (const file of files) {
      const session=await this.readClaudeSession(file);
      if (!session||expected!==undefined&&resolve(session.cwd)!==expected||seen.has(session.id)) continue;
      seen.add(session.id);
      const {file:_,entries:__,...summary}=session;
      sessions.push(summary);
    }
    sessions.sort(sessionOrder);
    return {sessions:sessions.slice(0,limit),truncated:files.length>limit||sessions.length>limit};
  }

  private async savedCodexSession(cwd:string,id:string):Promise<{rollout_path?:string}|undefined> {
    for (const file of await this.codexStateFiles()) {
      let db:Database.Database|undefined;
      try {
        db=new Database(file,{readonly:true,fileMustExist:true,timeout:200});
        const columns=db.pragma('table_info(threads)') as {name:string}[];
        const row=db.prepare(`SELECT cwd,archived,rollout_path,${codexResumableCondition(columns)} AS resumable FROM threads WHERE id=?`)
          .get(id) as {cwd:string;archived:number;resumable:number;rollout_path?:string}|undefined;
        // A newer index entry can record a move or archival of the same thread.
        if (row) return row.cwd===cwd&&row.archived===0&&row.resumable===1?row:undefined;
      } catch { /* Older state files may lack the threads table. */ }
      finally {db?.close();}
    }
  }

  async codexSessionForOrigin(cwd:string,originator:string):Promise<string|undefined> {
    for (const file of await this.codexStateFiles()) {
      let db:Database.Database|undefined;
      try {
        db=new Database(file,{readonly:true,fileMustExist:true,timeout:200});
        const row=db.prepare(`SELECT id FROM threads WHERE cwd = ? AND originator = ? AND archived = 0
          AND CASE WHEN json_valid(source) THEN json_type(source, '$.subagent') IS NULL ELSE 1 END
          ORDER BY created_at, id LIMIT 1`).get(cwd,originator) as {id:string}|undefined;
        if (row && /^[a-zA-Z0-9_-]{1,100}$/.test(row.id)) return row.id;
      } catch { /* Earlier native stores may not record their originator. */ }
      finally {db?.close();}
    }
  }

  async assertResumable(agent: AgentId, cwd: string, id: string): Promise<void> {
    if (!await this.hasSavedSession(agent,cwd,id)) throw unavailableSession();
  }

  private async codexHistory(cwd: string, id: string): Promise<AgentHistory> {
    let rollout: string | undefined;
    let known=false;
    for (const file of await this.codexStateFiles()) {
      let db: Database.Database | undefined;
      try {
        db = new Database(file, { readonly: true, fileMustExist: true, timeout:200 });
        const row = db.prepare('SELECT rollout_path FROM threads WHERE id = ? AND cwd = ? AND archived = 0').get(id, cwd) as { rollout_path?: string } | undefined;
        if (row) {known=true;rollout=row.rollout_path;break;}
      } catch {
        // Older state databases may not contain this thread or the rollout column.
      } finally { db?.close(); }
    }
    if (!known) throw unavailableSession();
    return this.readCodexHistory(id,rollout);
  }

  private async readCodexHistory(id:string,rollout?:string,copies?:HistoryCopies):Promise<AgentHistory> {
    const paginated=this.codexPaginatedHistory(id,copies);
    if (paginated) return paginated;
    if (!rollout) return new AgentHistory();
    const handle = await open(rollout, 'r');
    const history = new AgentHistory();
    try {
      const { size } = await handle.stat();
      const start = Math.max(0, size - HISTORY_FILE_LIMIT);
      const bytes = Buffer.alloc(Math.min(size, HISTORY_FILE_LIMIT));
      const { bytesRead } = await handle.read(bytes, 0, bytes.length, start);
      let text = bytes.subarray(0, bytesRead).toString('utf8');
      let offset = start;
      if (start > 0) {
        history.truncated=true;
        const firstLineEnd=bytes.subarray(0,bytesRead).indexOf(10)+1;
        if (!firstLineEnd) return history;
        text=bytes.subarray(firstLineEnd,bytesRead).toString('utf8');
        offset+=firstLineEnd;
      }
      let turnId:string|undefined;
      for (const line of text.split('\n')) {
        const messageId=`rollout-${offset}`;
        offset+=Buffer.byteLength(line)+1;
        const record = parseRecord(line), payload = record?.payload;
        if(record?.type==='turn_context'||record?.type==='event_msg'&&payload?.type==='task_started')turnId=payload?.turn_id;
        if(record?.type==='event_msg'&&payload?.type==='task_complete')turnId=undefined;
        if (record?.type !== 'response_item' || payload?.type !== 'message' || !Array.isArray(payload.content)) continue;
        const content = payload.content.flatMap((part: { type?: string; text?: unknown }) =>
          part && (part.type === 'input_text' || part.type === 'output_text') && typeof part.text === 'string' ? [part.text] : [],
        ).join('\n');
        if(!isHistoryCopy(copies,turnId,payload.role,content))history.append(messageId,payload.role,content,
          typeof record.timestamp==='string'?Date.parse(record.timestamp):undefined,turnId&&copies?.has(turnId)?turnId:undefined);
      }
      return history;
    } finally { await handle.close(); }
  }

  private codexPaginatedHistory(id:string,copies?:HistoryCopies):AgentHistory|undefined {
    const file=join(this.codexHome,'thread_history_1.sqlite');
    if (!existsSync(file)) return;
    const db=new Database(file,{readonly:true,fileMustExist:true,timeout:200});
    try {
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='thread_items'").get()) return;
      const columns=db.pragma('table_info(thread_items)') as {name:string}[];
      const turn=columns.some(column=>column.name==='turn_id')?'turn_id':'NULL AS turn_id';
      const rows=db.prepare(`SELECT item_id, item_type, created_at_ms, item_json, ${turn} FROM thread_items WHERE thread_id=? AND item_type IN ('userMessage','agentMessage') ORDER BY rollout_ordinal DESC LIMIT ?`)
        .all(id,HISTORY_MESSAGE_LIMIT+1) as {item_id:string;item_type:string;created_at_ms:number;item_json:string;turn_id?:string}[];
      if (!rows.length) return;
      const history=new AgentHistory();
      history.truncated=rows.length>HISTORY_MESSAGE_LIMIT;
      for (const row of rows.slice(0,HISTORY_MESSAGE_LIMIT).reverse()) {
        const item=parseRecord(row.item_json);
        const user=row.item_type==='userMessage';
        const text=user && Array.isArray(item?.content) ? item.content.flatMap((part:{type?:string;text?:unknown})=>
          part?.type==='text'&&typeof part.text==='string'?[part.text]:[]).join('\n') : item?.text;
        const role=user?'user':'assistant';
        if (typeof text==='string'&&!isHistoryCopy(copies,row.turn_id,role,text))history.append(row.item_id,role,text,row.created_at_ms,
          row.turn_id&&copies?.has(row.turn_id)?row.turn_id:undefined);
      }
      return history;
    } finally {db.close();}
  }

  private openCodeHistory(cwd: string, id: string,copies?:HistoryCopies): AgentHistory {
    const db = new Database(this.openCodeDb, { readonly: true, fileMustExist: true, timeout:200 });
    try {
      if (!this.hasOpenCodeSession(db,cwd,id)) throw unavailableSession();
      const history = new AgentHistory();
      const messages = db.prepare('SELECT id, time_created, data FROM message WHERE session_id = ? ORDER BY time_created DESC, id DESC LIMIT ?').all(id, HISTORY_MESSAGE_LIMIT + 1) as { id: string; time_created:number; data: string }[];
      history.truncated = messages.length > HISTORY_MESSAGE_LIMIT;
      const parts = db.prepare('SELECT data FROM part WHERE session_id = ? AND message_id = ? ORDER BY time_created, id');
      for (const message of messages.slice(0, HISTORY_MESSAGE_LIMIT).reverse()) {
        const metadata=parseRecord(message.data),role=metadata?.role;
        if (role !== 'user' && role !== 'assistant') continue;
        const content: string[] = [];
        for (const row of parts.iterate(id, message.id) as Iterable<{ data: string }>) {
          const part = parseRecord(row.data);
          if (part?.type === 'text' && typeof part.text === 'string' && !part.ignored && !part.synthetic) content.push(part.text);
        }
        const text=content.join('\n');
        const turnId=role==='user'?message.id:metadata?.parentID;
        if(!isHistoryCopy(copies,turnId,role,text))history.append(message.id,role,text,message.time_created,turnId&&copies?.has(turnId)?turnId:undefined);
      }
      return history;
    } finally { db.close(); }
  }

  private hasOpenCodeSession(db:Database.Database,cwd:string,id:string):boolean {
    return Boolean(db.prepare('SELECT 1 FROM session WHERE id = ? AND directory = ? AND (time_archived IS NULL OR time_archived = 0)').get(id,cwd));
  }

  private deleteOpenCode(cwd:string,id:string):void {
    let db:Database.Database|undefined;
    try {
      db=new Database(this.openCodeDb,{fileMustExist:true,timeout:200});
      if (!this.hasOpenCodeSession(db,cwd,id)) return;
      db.transaction(()=>{
        db!.prepare('DELETE FROM part WHERE session_id=?').run(id);
        db!.prepare('DELETE FROM message WHERE session_id=?').run(id);
        db!.prepare('DELETE FROM session WHERE id=? AND directory=?').run(id,cwd);
      })();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code!=='SQLITE_CANTOPEN') throw error;
    } finally { db?.close(); }
  }

  private async deleteCodex(cwd:string,id:string):Promise<void> {
    const rollouts=new Set<string>();
    let found=false;
    for (const file of await this.codexStateFiles()) {
      let db:Database.Database|undefined;
      try {
        db=new Database(file,{fileMustExist:true,timeout:200});
        const columns=db.pragma('table_info(threads)') as {name:string}[];
        if (!columns.some(column=>column.name==='id')||!columns.some(column=>column.name==='cwd')) continue;
        const rollout=columns.some(column=>column.name==='rollout_path')?'rollout_path':'NULL AS rollout_path';
        const row=db.prepare(`SELECT ${rollout} FROM threads WHERE id=? AND cwd=?`).get(id,cwd) as {rollout_path?:string}|undefined;
        if (row) found=true;
        if (row?.rollout_path) rollouts.add(row.rollout_path);
        db.transaction(()=>{db!.prepare('DELETE FROM threads WHERE id=? AND cwd=?').run(id,cwd);})();
      } finally { db?.close(); }
    }

    const history=join(this.codexHome,'thread_history_1.sqlite');
    let historyDb:Database.Database|undefined;
    try {
      historyDb=new Database(history,{fileMustExist:true,timeout:200});
      if (found&&historyDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='thread_items'").get()) {
        historyDb.transaction(()=>{historyDb!.prepare('DELETE FROM thread_items WHERE thread_id=?').run(id);})();
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code!=='SQLITE_CANTOPEN') throw error;
    } finally { historyDb?.close(); }

    const root=resolve(this.codexHome);
    for (const rollout of rollouts) {
      const path=resolve(this.codexHome,rollout);
      const fromRoot=relative(root,path);
      if (!fromRoot||fromRoot==='..'||fromRoot.startsWith(`..${sep}`)||isAbsolute(fromRoot)) {
        throw Error('Codex session rollout is outside the managed Codex home');
      }
      await unlink(path).catch(error=>{
        if ((error as NodeJS.ErrnoException).code!=='ENOENT') throw error;
      });
    }
  }

  private async listCodex(cwd?:string,limit=SESSION_LIST_LIMIT):Promise<SessionList> {
    const files = await this.codexStateFiles();
    const {sql, bindings} = directoryFilter('cwd', cwd);
    const sessions: AgentSessionSummary[] = [];
    const seen = new Set<string>();
    let truncated = false;
    for (const file of files) {
      let db: Database.Database | undefined;
      try {
        db = new Database(file, { readonly: true, fileMustExist: true, timeout: 200 });
        const columns = db.pragma('table_info(threads)') as { name: string }[];
        const resumable=codexResumableCondition(columns);
        const nativeName = columns.some(column => column.name === 'name') ? 'name' : 'NULL AS name';
        const created = columns.some(column => column.name === 'created_at_ms') ? 'COALESCE(NULLIF(created_at_ms,0),created_at*1000)' : 'created_at';
        const updated = columns.some(column => column.name === 'updated_at_ms') ? 'COALESCE(NULLIF(updated_at_ms,0),updated_at*1000)' : 'updated_at';
        const rows = db.prepare(`SELECT id, cwd, title, ${nativeName}, ${created} AS created, ${updated} AS updated
          FROM threads WHERE ${sql} AND archived = 0 AND ${resumable} ORDER BY updated DESC,created DESC,id LIMIT ?`).all(...bindings,limit+1) as Array<Record<string, unknown>>;
        truncated ||= rows.length>limit;
        for (const row of rows) {
          const parsed = developmentAgentSessionSummarySchema.safeParse({ id:row.id, agent: 'codex', cwd:row.cwd, title: title(row.name ?? row.title, 'Codex Session'),
            created_at:created==='created_at'?timestamp(row.created):milliseconds(row.created), updated_at:updated==='updated_at'?timestamp(row.updated):milliseconds(row.updated) });
          if (!parsed.success || seen.has(parsed.data.id)) continue;
          seen.add(parsed.data.id);
          sessions.push(parsed.data);
        }
      } catch {
        // A missing, locked, or older native database should not make the workspace unusable.
      } finally { db?.close(); }
    }
    sessions.sort(sessionOrder);
    return {sessions:sessions.slice(0,limit),truncated:truncated||sessions.length>limit};
  }

  private async listOpenCode(cwd?:string,limit=SESSION_LIST_LIMIT):Promise<SessionList> {
    let db: Database.Database | undefined;
    try {
      db = new Database(this.openCodeDb, { readonly: true, fileMustExist: true, timeout: 200 });
      const {sql, bindings} = directoryFilter('directory', cwd);
      const rows = db.prepare(`SELECT id, title, time_created, time_updated, directory FROM session WHERE ${sql} AND (time_archived IS NULL OR time_archived = 0) ORDER BY time_updated DESC,time_created DESC,id LIMIT ?`).all(...bindings,limit+1) as Array<Record<string, unknown>>;
      const sessions = rows.flatMap(row => {
        const parsed = developmentAgentSessionSummarySchema.safeParse({ id:row.id, agent: 'opencode', cwd:row.directory, title: title(row.title, 'OpenCode Session'), created_at: milliseconds(row.time_created), updated_at: milliseconds(row.time_updated) });
        return parsed.success ? [parsed.data] : [];
      });
      return {sessions:sessions.slice(0,limit),truncated:rows.length>limit};
    } catch {
      return {sessions: [], truncated: false};
    } finally { db?.close(); }
  }

  private async codexStateFiles(): Promise<string[]> {
    try {
      const entries = await readdir(this.codexHome);
      const candidates = entries.filter(name => /^state(?:_\d+)?\.sqlite$/.test(name)).map(name => join(this.codexHome, name));
      const ranked = await Promise.all(candidates.map(async file => ({ file, modified: await stat(file).then(value => value.mtimeMs).catch(() => 0) })));
      return ranked.sort((left, right) => right.modified - left.modified).map(item => item.file);
    } catch { return []; }
  }
}

function sessionOrder(left: AgentSessionSummary, right: AgentSessionSummary): number {
  return right.updated_at - left.updated_at
    || right.created_at - left.created_at
    || left.agent.localeCompare(right.agent)
    || left.id.localeCompare(right.id);
}

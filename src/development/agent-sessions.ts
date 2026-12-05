import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { open, readdir, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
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
  append(id:string, role:unknown, content:string, time?:number):void {
    if (role !== 'user' && role !== 'assistant') return;
    let text = stripVTControlCharacters(content).replace(/\r\n/g,'\n').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '').trim();
    if (!text) return;
    if (text.length>HISTORY_TEXT_LIMIT) {
      const end=HISTORY_TEXT_LIMIT-2;
      text=text.slice(0,/[\uD800-\uDBFF]/.test(text[end-1])?end-1:end)+'\n…';
      this.truncated=true;
    }
    this.messages.push({id,role,text,...(time&&Number.isSafeInteger(time)&&time>0?{timestamp:time}:{})});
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
}

type AgentSessionSummary = Extract<DevelopmentResult, { action: 'sessions' }>['sessions'][number];
type SessionList = Pick<Extract<DevelopmentResult, { action: 'sessions' }>, 'sessions' | 'truncated'>;
type SessionScope = {cwd: string} | {roots: string[]};
const unavailableSession=()=>new Error('Native Agent session history is unavailable for this directory');

function directoryFilter(column: 'cwd' | 'directory', scope: SessionScope) {
  if ('cwd' in scope) return {sql: `${column} = ?`, bindings: [scope.cwd]};
  if (!scope.roots.length) return {sql: '0', bindings: []};
  const bindings = scope.roots.flatMap(root => {
    const prefix = root === '/' ? root : `${root}/`;
    return [root, prefix, prefix];
  });
  const conditions = scope.roots.map(() => `(${column} = ? OR substr(${column},1,length(?)) = ?)`);
  return {sql: `(${conditions.join(' OR ')})`, bindings};
}

function codexResumableCondition(columns:{name:string}[]):string {
  // Older stores lack source. Plain CLI source strings are not JSON.
  return columns.some(column=>column.name==='source')
    ? "CASE WHEN json_valid(source) THEN json_type(source, '$.subagent') IS NULL ELSE 1 END"
    : '1';
}

function excludeManagedSessions(db:Database.Database,managed?:ReadonlySet<string>):string {
  if (!managed?.size) return '';
  db.function('is_managed_chat',(id:unknown)=>typeof id==='string'&&managed.has(id)?1:0);
  return 'AND NOT is_managed_chat(id)';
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

export class DevelopmentAgentSessions {
  private readonly codexHome: string;
  private readonly openCodeDb: string;

  constructor(options: DevelopmentAgentSessionOptions = {}) {
    const env=options.environment??process.env;
    const home=env.HOME||homedir();
    const cwd=options.cwd??process.cwd();
    this.codexHome=resolve(cwd,options.codexHome??(env.CODEX_HOME||join(home,'.codex')));
    const openCodeData=options.opencodeDataDir??(env.OPENCODE_DATA_DIR||join(env.XDG_DATA_HOME||join(home,'.local','share'),'opencode'));
    this.openCodeDb=resolve(cwd,options.opencodeDataDir?join(openCodeData,'opencode.db'):env.OPENCODE_DB||join(openCodeData,'opencode.db'));
  }

  async list(agent: AgentId, cwd: string): Promise<Extract<DevelopmentResult, { action: 'sessions' }>> {
    const scope = {cwd};
    const result = await (agent === 'codex' ? this.listCodex(scope) : this.listOpenCode(scope));
    return {action: 'sessions', path: cwd, ...result};
  }

  async listAll(cwd: string): Promise<Extract<DevelopmentResult, { action: 'sessions' }>> {
    return {action: 'sessions', path: cwd, ...await this.listAgents({cwd})};
  }

  catalog(roots:string[],managed?:ReadonlySet<string>,limit=SESSION_LIST_LIMIT):Promise<SessionList> {
    return this.listAgents({roots},managed,limit);
  }

  private async listAgents(scope:SessionScope,managed?:ReadonlySet<string>,limit=SESSION_LIST_LIMIT):Promise<SessionList> {
    const [codex, opencode] = await Promise.all([this.listCodex(scope,managed,limit), this.listOpenCode(scope,managed,limit)]);
    const sessions = [...codex.sessions, ...opencode.sessions].sort((left, right) => right.updated_at - left.updated_at);
    return {sessions: sessions.slice(0,limit), truncated:sessions.length>limit||codex.truncated||opencode.truncated};
  }

  async history(agent: AgentId, cwd: string, id: string, cursor?:DevelopmentHistoryCursor):Promise<DevelopmentHistory> {
    const history = agent === 'codex' ? await this.codexHistory(cwd, id) : this.openCodeHistory(cwd, id);
    return history.result(id,cursor);
  }

  async hasSavedSession(agent:AgentId,cwd:string,id:string):Promise<boolean> {
    if (agent==='codex') return Boolean(await this.savedCodexSession(cwd,id));
    let db:Database.Database|undefined;
    try {
      db=new Database(this.openCodeDb,{readonly:true,fileMustExist:true,timeout:200});
      return this.hasOpenCodeSession(db,cwd,id);
    } catch {return false;}
    finally {db?.close();}
  }

  async savedHistory(agent:AgentId,cwd:string,id:string):Promise<DevelopmentHistory> {
    if (agent==='opencode') return this.openCodeHistory(cwd,id).result(id);
    const session=await this.savedCodexSession(cwd,id);
    if (!session) throw unavailableSession();
    return (await this.readCodexHistory(id,session.rollout_path)).result(id);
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
    if (agent !== 'codex') return;
    let source: unknown;
    for (const file of await this.codexStateFiles()) {
      let db: Database.Database | undefined;
      try {
        db = new Database(file, { readonly: true, fileMustExist: true });
        const row = db.prepare('SELECT source FROM threads WHERE id = ? AND cwd = ? AND archived = 0').get(id, cwd) as { source: unknown } | undefined;
        if (row) { source = row.source; break; }
      } catch {
        // Let the native CLI handle sessions without readable source metadata.
      } finally { db?.close(); }
    }
    if (typeof source === 'string' && Object.hasOwn(parseRecord(source) ?? {}, 'subagent'))
      throw new Error('Codex 子代理会话不能独立恢复，请返回会话列表选择主会话继续。');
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

  private async readCodexHistory(id:string,rollout?:string):Promise<AgentHistory> {
    const paginated=this.codexPaginatedHistory(id);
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
      for (const line of text.split('\n')) {
        const messageId=`rollout-${offset}`;
        offset+=Buffer.byteLength(line)+1;
        const record = parseRecord(line), payload = record?.payload;
        if (record?.type !== 'response_item' || payload?.type !== 'message' || !Array.isArray(payload.content)) continue;
        const content = payload.content.flatMap((part: { type?: string; text?: unknown }) =>
          part && (part.type === 'input_text' || part.type === 'output_text') && typeof part.text === 'string' ? [part.text] : [],
        ).join('\n');
        history.append(messageId,payload.role,content,typeof record.timestamp==='string'?Date.parse(record.timestamp):undefined);
      }
      return history;
    } finally { await handle.close(); }
  }

  private codexPaginatedHistory(id:string):AgentHistory|undefined {
    const file=join(this.codexHome,'thread_history_1.sqlite');
    if (!existsSync(file)) return;
    const db=new Database(file,{readonly:true,fileMustExist:true,timeout:200});
    try {
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='thread_items'").get()) return;
      const rows=db.prepare("SELECT item_id, item_type, created_at_ms, item_json FROM thread_items WHERE thread_id=? AND item_type IN ('userMessage','agentMessage') ORDER BY rollout_ordinal DESC LIMIT ?")
        .all(id,HISTORY_MESSAGE_LIMIT+1) as {item_id:string;item_type:string;created_at_ms:number;item_json:string}[];
      if (!rows.length) return;
      const history=new AgentHistory();
      history.truncated=rows.length>HISTORY_MESSAGE_LIMIT;
      for (const row of rows.slice(0,HISTORY_MESSAGE_LIMIT).reverse()) {
        const item=parseRecord(row.item_json);
        const user=row.item_type==='userMessage';
        const text=user && Array.isArray(item?.content) ? item.content.flatMap((part:{type?:string;text?:unknown})=>
          part?.type==='text'&&typeof part.text==='string'?[part.text]:[]).join('\n') : item?.text;
        if (typeof text==='string')history.append(row.item_id,user?'user':'assistant',text,row.created_at_ms);
      }
      return history;
    } finally {db.close();}
  }

  private openCodeHistory(cwd: string, id: string): AgentHistory {
    const db = new Database(this.openCodeDb, { readonly: true, fileMustExist: true, timeout:200 });
    try {
      if (!this.hasOpenCodeSession(db,cwd,id)) throw unavailableSession();
      const history = new AgentHistory();
      const messages = db.prepare('SELECT id, time_created, data FROM message WHERE session_id = ? ORDER BY time_created DESC, id DESC LIMIT ?').all(id, HISTORY_MESSAGE_LIMIT + 1) as { id: string; time_created:number; data: string }[];
      history.truncated = messages.length > HISTORY_MESSAGE_LIMIT;
      const parts = db.prepare('SELECT data FROM part WHERE session_id = ? AND message_id = ? ORDER BY time_created, id');
      for (const message of messages.slice(0, HISTORY_MESSAGE_LIMIT).reverse()) {
        const role = parseRecord(message.data)?.role;
        if (role !== 'user' && role !== 'assistant') continue;
        const content: string[] = [];
        for (const row of parts.iterate(id, message.id) as Iterable<{ data: string }>) {
          const part = parseRecord(row.data);
          if (part?.type === 'text' && typeof part.text === 'string' && !part.ignored && !part.synthetic) content.push(part.text);
        }
        history.append(message.id,role,content.join('\n'),message.time_created);
      }
      return history;
    } finally { db.close(); }
  }

  private hasOpenCodeSession(db:Database.Database,cwd:string,id:string):boolean {
    return Boolean(db.prepare('SELECT 1 FROM session WHERE id = ? AND directory = ? AND (time_archived IS NULL OR time_archived = 0)').get(id,cwd));
  }

  private async listCodex(scope:SessionScope,managed?:ReadonlySet<string>,limit=SESSION_LIST_LIMIT):Promise<SessionList> {
    const files = await this.codexStateFiles();
    const {sql, bindings} = directoryFilter('cwd', scope);
    const sessions: AgentSessionSummary[] = [];
    const seen = new Set<string>();
    let truncated = false;
    for (const file of files) {
      let db: Database.Database | undefined;
      try {
        db = new Database(file, { readonly: true, fileMustExist: true, timeout: 200 });
        const columns = db.pragma('table_info(threads)') as { name: string }[];
        const resumable=codexResumableCondition(columns);
        const unowned=excludeManagedSessions(db,managed);
        const firstMessage = columns.some(column => column.name === 'first_user_message') ? 'first_user_message' : 'NULL AS first_user_message';
        const nativeName = columns.some(column => column.name === 'name') ? 'name' : 'NULL AS name';
        const rows = db.prepare(`SELECT id, cwd, title, ${nativeName}, ${firstMessage}, created_at, updated_at FROM threads WHERE ${sql} AND archived = 0 AND ${resumable} ${unowned} ORDER BY updated_at DESC LIMIT ?`).all(...bindings,limit+1) as Array<Record<string, unknown>>;
        truncated ||= rows.length>limit;
        for (const row of rows) {
          const parsed = developmentAgentSessionSummarySchema.safeParse({ id:row.id, agent: 'codex', cwd:row.cwd, title: title(row.name ?? row.title ?? row.first_user_message, 'Codex Session'), created_at: timestamp(row.created_at), updated_at: timestamp(row.updated_at) });
          if (!parsed.success || seen.has(parsed.data.id)) continue;
          seen.add(parsed.data.id);
          sessions.push(parsed.data);
        }
      } catch {
        // A missing, locked, or older native database should not make the workspace unusable.
      } finally { db?.close(); }
    }
    sessions.sort((left, right) => right.updated_at - left.updated_at);
    return {sessions:sessions.slice(0,limit),truncated:truncated||sessions.length>limit};
  }

  private async listOpenCode(scope:SessionScope,managed?:ReadonlySet<string>,limit=SESSION_LIST_LIMIT):Promise<SessionList> {
    let db: Database.Database | undefined;
    try {
      db = new Database(this.openCodeDb, { readonly: true, fileMustExist: true, timeout: 200 });
      const {sql, bindings} = directoryFilter('directory', scope);
      const unowned=excludeManagedSessions(db,managed);
      const rows = db.prepare(`SELECT id, title, time_created, time_updated, directory FROM session WHERE ${sql} AND (time_archived IS NULL OR time_archived = 0) ${unowned} ORDER BY time_updated DESC LIMIT ?`).all(...bindings,limit+1) as Array<Record<string, unknown>>;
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

import Database from 'better-sqlite3';
import {createHash} from 'node:crypto';
import {chmodSync, mkdirSync, readFileSync} from 'node:fs';
import {join} from 'node:path';
import type {ChatAgent, ChatFile, ChatInput, ChatOutputChunk, ChatRespond, ChatStart, ChatTurn} from '../protocol/development-chat.js';
import type {WorkspaceInspection} from '../protocol/development-chat.js';
import {NativeUnitRegistry} from '../engines/native-unit-registry.js';
import {DevelopmentWriterConflict,overlapsDirectory} from './workspace-writer.js';

interface TurnRow {id:string;chat_id:string;fingerprint:string;owner:string;status:ChatTurn['status'];snapshot:string}
interface ThreadRow {path:string;agent:ChatAgent;native_session_id:string|null}
interface ResponseRow {fingerprint:string;state:'pending'|'applied'|'unknown'}
export interface WorkspaceRecord {
  workspace_id:string; mode:'worktree'; source_path:string; workspace_root:string; workspace_path:string;
  repository_path:string; merge_target_ref:string; base_commit:string; branch:string; status:WorkspaceInspection['status'];
}
export interface WorkspaceMemberRecord extends WorkspaceRecord { workspace_id:string; member_id:string; }
export interface CapturedChatFile {file:ChatFile;bytes:Buffer;sha256:string}

export class ChatRequestError extends Error {}

const digest = (value:unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const activeTurn = (status:ChatTurn['status']) => status==='running'||status==='waiting';
const cancelled=(id:string):ChatTurn=>({id,status:'cancelled',reply:'',progress:''});

function processStart(pid:number):string|undefined {
  try {
    const raw=readFileSync(`/proc/${pid}/stat`,'utf8');
    const fields=raw.slice(raw.lastIndexOf(')')+2).split(' ');
    if (!/^\d+$/u.test(fields[19]??'')) throw Error('Cannot determine chat process identity');
    return ['Z','X'].includes(fields[0])?undefined:fields[19];
  } catch (error) {
    if (['ENOENT','ESRCH'].includes((error as NodeJS.ErrnoException).code??'')) return undefined;
    throw error;
  }
}

export class ChatJournal {
  readonly units:NativeUnitRegistry;
  private readonly db:Database.Database;
  private readonly boot=readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim();
  private readonly owner=JSON.stringify([this.boot,process.pid,processStart(process.pid)]);
  constructor(stateDir:string,binding:string) {
    const dir=join(stateDir,'native-development');
    mkdirSync(dir,{recursive:true,mode:0o700});
    const file=join(dir,`chat-${binding}.db`);
    this.db=new Database(file);
    chmodSync(file,0o600);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('synchronous = FULL');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS chat_threads (
        id TEXT PRIMARY KEY, path TEXT NOT NULL, agent TEXT NOT NULL, native_session_id TEXT UNIQUE
      );
      CREATE TABLE IF NOT EXISTS chat_turns (
        id TEXT PRIMARY KEY, chat_id TEXT NOT NULL REFERENCES chat_threads(id), fingerprint TEXT NOT NULL,
        owner TEXT NOT NULL, status TEXT NOT NULL, snapshot TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS chat_one_active_turn ON chat_turns(chat_id) WHERE status IN ('running','waiting');
      CREATE TABLE IF NOT EXISTS chat_responses (
        turn_id TEXT NOT NULL REFERENCES chat_turns(id), request_id TEXT NOT NULL, fingerprint TEXT NOT NULL,
        state TEXT NOT NULL, PRIMARY KEY(turn_id,request_id)
      );
      CREATE TABLE IF NOT EXISTS chat_cancellations (id TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS chat_files (
        turn_id TEXT NOT NULL REFERENCES chat_turns(id), path TEXT NOT NULL, bytes BLOB NOT NULL, sha256 TEXT NOT NULL,
        PRIMARY KEY(turn_id,path)
      );
      CREATE TABLE IF NOT EXISTS chat_inputs (id TEXT PRIMARY KEY, chat_id TEXT NOT NULL, payload TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS chat_inputs_by_chat ON chat_inputs(chat_id);
      CREATE TABLE IF NOT EXISTS chat_response_inputs (turn_id TEXT, request_id TEXT, payload TEXT NOT NULL, PRIMARY KEY(turn_id,request_id));
      CREATE TABLE IF NOT EXISTS chat_output (
        turn_id TEXT REFERENCES chat_turns(id), sequence INTEGER, chunk TEXT NOT NULL, PRIMARY KEY(turn_id,sequence)
      );
      CREATE TABLE IF NOT EXISTS deleted_chat_content (chat_id TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS development_workspaces (
        workspace_id TEXT PRIMARY KEY, mode TEXT NOT NULL, source_path TEXT NOT NULL, workspace_root TEXT NOT NULL,
        workspace_path TEXT NOT NULL, repository_path TEXT NOT NULL, merge_target_ref TEXT NOT NULL,
        base_commit TEXT NOT NULL, branch TEXT NOT NULL, status TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS development_workspace_members (
        member_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, mode TEXT NOT NULL, source_path TEXT NOT NULL,
        workspace_root TEXT NOT NULL, workspace_path TEXT NOT NULL, repository_path TEXT NOT NULL,
        merge_target_ref TEXT NOT NULL, base_commit TEXT NOT NULL, branch TEXT NOT NULL, status TEXT NOT NULL
      );
    `);
    this.units=new NativeUnitRegistry(this.db);
  }
  private row(id:string):TurnRow|undefined {
    return this.db.prepare('SELECT * FROM chat_turns WHERE id=?').get(id) as TurnRow|undefined;
  }
  private recover(row:TurnRow):ChatTurn {
    const snapshot=JSON.parse(row.snapshot) as ChatTurn;
    if (!activeTurn(snapshot.status)||this.isLiveOwner(row.owner)) return snapshot;
    const {interaction:_interaction,...previous}=snapshot;
    const recovered:ChatTurn={...previous,status:'unknown',error:'The Worker stopped before the native turn outcome could be confirmed.'};
    this.db.prepare('UPDATE chat_turns SET status=?, snapshot=? WHERE id=? AND owner=? AND status IN (\'running\',\'waiting\')')
      .run(recovered.status,JSON.stringify(recovered),row.id,row.owner);
    return recovered;
  }
  private isLiveOwner(owner:string):boolean {
    if (owner===this.owner) return true;
    const [boot,pid,start]=JSON.parse(owner) as [string,number,string];
    return boot===this.boot&&processStart(pid)===start;
  }
  read(id:string):ChatTurn|null {
    const row=this.row(id);
    return row?this.recover(row):this.cancelledBeforeStart(id);
  }
  prepare(input:ChatInput):void {
    const {turn_id,chat_id,path,agent,text,input_kind}=input;
    if(this.db.prepare('SELECT 1 FROM deleted_chat_content WHERE chat_id=?').get(chat_id))throw new ChatRequestError('This development chat was deleted.');
    const payload=JSON.stringify({turn_id,chat_id,path,agent,text,input_kind,workspace_id:(input as ChatInput & {workspace_id?:string}).workspace_id});
    this.db.prepare('INSERT INTO chat_inputs VALUES (?,?,?) ON CONFLICT DO NOTHING').run(turn_id,chat_id,payload);
    if(this.input(turn_id)?.payload!==payload)throw new ChatRequestError('Turn ID is already bound to different input.');
  }
  private input(id:string){
    return this.db.prepare('SELECT chat_id,payload FROM chat_inputs WHERE id=?').get(id) as {chat_id:string;payload:string}|undefined;
  }
  prepared(id:string):ChatInput {
    const input=this.input(id);
    if(!input)throw new ChatRequestError('The development message was not saved on this Worker.');
    return JSON.parse(input.payload) as ChatInput;
  }
  content(chatId:string,ids:string[]){
    return ids.flatMap(id=>{
      const input=this.input(id);
      if(input?.chat_id!==chatId)return [];
      return [{id,text:(JSON.parse(input.payload) as ChatInput).text,turn:this.read(id),
        output_sequence:(this.db.prepare('SELECT max(sequence) AS sequence FROM chat_output WHERE turn_id=?').get(id) as {sequence:number|null}).sequence??0}];
    });
  }
  branchContext(chatId:string,excludeTurnId:string):string {
    const rows=this.db.prepare(`SELECT i.payload,t.snapshot FROM chat_inputs i JOIN chat_turns t ON t.id=i.id
      WHERE i.chat_id=? AND i.id<>? ORDER BY t.rowid DESC LIMIT 24`).all(chatId,excludeTurnId) as {payload:string;snapshot:string}[];
    const entries=rows.reverse().flatMap(row=>{
      const input=JSON.parse(row.payload) as ChatInput;
      const turn=JSON.parse(row.snapshot) as ChatTurn;
      const reply=turn.reply?.trim();
      return [`User: ${input.text}`,...(reply?[`Assistant: ${reply}`]:[])];
    });
    const text=entries.join('\n\n');
    return text.length>24_000?text.slice(-24_000):text;
  }
  appendOutput(id:string,chunk:ChatOutputChunk){
    this.db.prepare('INSERT INTO chat_output VALUES (?,?,?)').run(id,chunk.sequence,JSON.stringify(chunk));
  }
  output(id:string,after:number){
    const rows=this.db.prepare('SELECT chunk FROM chat_output WHERE turn_id=? AND sequence>? ORDER BY sequence LIMIT 13').all(id,after) as {chunk:string}[];
    const chunks=rows.slice(0,12).map(row=>JSON.parse(row.chunk) as ChatOutputChunk);
    return {chunks,next_after:chunks.at(-1)?.sequence??after,more:rows.length>12};
  }
  /** Build the user-facing operation log from the Worker-owned transcript.
   * This is the durable source for development activity. It records the exact
   * command text emitted by the Agent, its output channels and the turn result
   * without requiring a privileged system collector. */
  audit(chatId:string,after=0,limit=200):{events:Array<Record<string,unknown>>;next_after:number;more:boolean} {
    const turns=this.db.prepare(`SELECT t.id,t.rowid,t.snapshot,i.payload
      FROM chat_turns t JOIN chat_inputs i ON i.id=t.id WHERE t.chat_id=? ORDER BY t.rowid`).all(chatId) as Array<{id:string;rowid:number;snapshot:string;payload:string}>;
    const events:Array<Record<string,unknown>>=[];
    const push=(event:Record<string,unknown>)=>events.push({id:events.length+1,scope_id:chatId,sequence:events.length+1,...event});
    for(const row of turns){
      const input=JSON.parse(row.payload) as ChatInput;
      const snapshot=JSON.parse(row.snapshot) as ChatTurn;
      push({turn_id:row.id,at:snapshot.started_at??0,kind:'turn_started',operation:'message',cwd:input.path,payload:{agent:input.agent,text:input.text,...(input.input_kind?{input_kind:input.input_kind}:{})}});
      const chunks=this.db.prepare('SELECT chunk FROM chat_output WHERE turn_id=? ORDER BY sequence').all(row.id) as Array<{chunk:string}>;
      let output:{channel:ChatOutputChunk['channel'];text:string;at:number}|undefined;
      const flushOutput=()=>{
        if(!output)return;
        push({turn_id:row.id,at:output.at,kind:'agent_output',operation:output.channel,text:output.text,bytes:Buffer.byteLength(output.text,'utf8'),payload:{source:'worker_transcript'}});
        output=undefined;
      };
      for(const {chunk} of chunks){
        const value=JSON.parse(chunk) as ChatOutputChunk;
        if(value.channel==='command'){
          flushOutput();
          push({turn_id:row.id,at:snapshot.first_output_at??snapshot.started_at??0,kind:'command_executed',operation:'command',command:value.text.trim(),payload:{source:'worker_transcript'}});
        }else if(output?.channel===value.channel) output.text+=value.text;
        else { flushOutput(); output={channel:value.channel,text:value.text,at:snapshot.first_output_at??snapshot.started_at??0}; }
      }
      flushOutput();
      if(!activeTurn(snapshot.status))push({turn_id:row.id,at:snapshot.finished_at??snapshot.started_at??0,kind:'turn_finished',operation:snapshot.status,payload:{status:snapshot.status,...(snapshot.error?{error:snapshot.error}:{})}});
    }
    const page=events.slice(after,after+limit),more=events.length>after+limit;
    return {events:page,next_after:after+page.length,more};
  }
  deleteContent(chatId:string){
    this.db.transaction(()=>{
      if(this.db.prepare(`SELECT 1 FROM chat_turns WHERE chat_id=? AND status IN ('running','waiting')
        UNION ALL SELECT 1 FROM native_systemd_units WHERE worker_id=? LIMIT 1`).get(chatId,chatId)){
        throw new ChatRequestError('A native execution is still active.');
      }
      this.db.prepare('INSERT INTO deleted_chat_content VALUES (?) ON CONFLICT DO NOTHING').run(chatId);
      for(const table of ['chat_output','chat_files','chat_responses','chat_response_inputs','chat_cancellations'] as const){
        const id=table==='chat_cancellations'?'id':'turn_id';
        this.db.prepare(`DELETE FROM ${table} WHERE ${id} IN (SELECT id FROM chat_inputs WHERE chat_id=? UNION SELECT id FROM chat_turns WHERE chat_id=?)`).run(chatId,chatId);
      }
      this.db.prepare('DELETE FROM chat_turns WHERE chat_id=?').run(chatId);
      this.db.prepare('DELETE FROM chat_inputs WHERE chat_id=?').run(chatId);
    }).immediate();
  }
  thread(chatId:string):ThreadRow|undefined {
    return this.db.prepare('SELECT path,agent,native_session_id FROM chat_threads WHERE id=?').get(chatId) as ThreadRow|undefined;
  }
  prepareResponse(command:ChatRespond){
    const {turn_id,request_id,interaction_id,response}=command;
    const payload=JSON.stringify({action:'chat_turn_respond',turn_id,request_id,interaction_id,response});
    this.db.prepare('INSERT INTO chat_response_inputs VALUES (?,?,?) ON CONFLICT DO NOTHING').run(turn_id,request_id,payload);
    if(this.responseFingerprint(this.preparedResponse(turn_id,request_id))!==this.responseFingerprint(command)){
      throw new ChatRequestError('Response ID is already bound to different input.');
    }
  }
  preparedResponse(id:string,requestId:string):ChatRespond{
    const row=this.db.prepare('SELECT payload FROM chat_response_inputs WHERE turn_id=? AND request_id=?').get(id,requestId) as {payload:string}|undefined;
    if(!row)throw new ChatRequestError('The response was not saved on this Worker.');
    return JSON.parse(row.payload) as ChatRespond;
  }
  replay(command:ChatStart):ChatTurn|null {
    const existing=this.row(command.turn_id);
    if (!existing) return this.cancelledBeforeStart(command.turn_id);
    if (existing.fingerprint!==this.turnFingerprint(command)) throw new ChatRequestError('Turn ID is already bound to different input.');
    return this.recover(existing);
  }
  private cancelledBeforeStart(id:string):ChatTurn|null {
    return this.db.prepare('SELECT 1 FROM chat_cancellations WHERE id=?').get(id)?cancelled(id):null;
  }
  cancelBeforeStart(id:string):ChatTurn {
    return this.db.transaction(()=>{
      const turn=this.read(id);
      if (turn) return turn;
      this.db.prepare('INSERT INTO chat_cancellations VALUES (?)').run(id);
      return cancelled(id);
    }).immediate();
  }
  latestUnknownChat(id:string):string|undefined {
    const row=this.db.prepare(`SELECT target.chat_id FROM chat_turns target
      WHERE target.id=? AND target.status='unknown' AND NOT EXISTS (
        SELECT 1 FROM chat_turns newer WHERE newer.chat_id=target.chat_id AND newer.rowid>target.rowid
      )`).get(id) as {chat_id:string}|undefined;
    return row?.chat_id;
  }
  confirmUnknownStopped(id:string):ChatTurn {
    return this.db.transaction(()=>{
      const turn=this.read(id);
      if (!turn) throw new ChatRequestError('Unknown development chat turn.');
      if (turn.status!=='unknown') return turn;
      const {interaction:_interaction,...previous}=turn;
      const stopped:ChatTurn={...previous,status:'cancelled',error:'The native execution has stopped. Its original outcome could not be confirmed.'};
      this.db.prepare("UPDATE chat_turns SET status='cancelled',snapshot=? WHERE id=? AND status='unknown'")
        .run(JSON.stringify(stopped),id);
      return stopped;
    }).immediate();
  }
  assertWriterAvailable(path:string,agent:ChatAgent,nativeSessionId?:string):void {
    // An unknown turn can still own a native unit. Its lease stays authoritative
    // until native exit is confirmed, even after this daemon has restarted.
    const writers=this.db.prepare(`SELECT r.path,r.agent,r.native_session_id,NULL AS owner FROM native_systemd_units u
      JOIN chat_threads r ON r.id=u.worker_id
      UNION ALL SELECT r.path,r.agent,r.native_session_id,t.owner FROM chat_turns t
      JOIN chat_threads r ON r.id=t.chat_id WHERE t.status IN ('running','waiting')`).all() as Array<ThreadRow&{owner:string|null}>;
    for (const writer of writers) {
      const sameSession=nativeSessionId!==undefined&&writer.agent===agent&&writer.native_session_id===nativeSessionId;
      if ((sameSession||overlapsDirectory(path,writer.path))&&(writer.owner===null||this.isLiveOwner(writer.owner))) {
        throw new DevelopmentWriterConflict('A development chat still owns this project or native session.');
      }
    }
  }
  admit(command:ChatStart,assertTerminalAvailable?:(nativeSessionId?:string)=>void):{turn:ChatTurn;created:boolean} {
    return this.db.transaction(()=>{
      const existing=this.replay(command);
      if (existing) return {turn:existing,created:false};
      const prior=this.db.prepare("SELECT * FROM chat_turns WHERE chat_id=? AND status IN ('running','waiting')").get(command.chat_id) as TurnRow|undefined;
      if (prior&&activeTurn(this.recover(prior).status)) throw new ChatRequestError('This chat already has an active turn.');
      const thread=this.db.prepare('SELECT path,agent,native_session_id FROM chat_threads WHERE id=?').get(command.chat_id) as ThreadRow|undefined;
      if (thread&&(thread.path!==command.path||thread.agent!==command.agent)) throw new ChatRequestError('This chat is bound to another project or Agent.');
      const id=command.native_session_id;
      const attachedId=id===null?undefined:id??thread?.native_session_id??undefined;
      assertTerminalAvailable?.(attachedId);
      this.assertWriterAvailable(command.path,command.agent,attachedId);
      if (!thread) {
        if (id&&this.db.prepare('SELECT 1 FROM chat_threads WHERE native_session_id=?').get(id)) {
          throw new ChatRequestError('The native session already belongs to a development chat.');
        }
        this.db.prepare('INSERT INTO chat_threads VALUES (?,?,?,?)').run(command.chat_id,command.path,command.agent,id===null?null:id??null);
      } else if (id&&thread.native_session_id!==id) {
        const owner=this.db.prepare('SELECT id FROM chat_threads WHERE native_session_id=? AND id<>?').get(id,command.chat_id) as {id:string}|undefined;
        if(owner)throw new ChatRequestError('The native session already belongs to another development chat.');
        this.db.prepare('UPDATE chat_threads SET native_session_id=? WHERE id=?').run(id,command.chat_id);
      }
      this.prepare(command);
      const turn:ChatTurn={id:command.turn_id,status:'running',reply:'',progress:'',started_at:Date.now(),
        ...(attachedId?{native_session_id:attachedId}:{})};
      this.db.prepare('INSERT INTO chat_turns VALUES (?,?,?,?,?,?)')
        .run(turn.id,command.chat_id,this.turnFingerprint(command),this.owner,turn.status,JSON.stringify(turn));
      return {turn,created:true};
    }).immediate();
  }
  private turnFingerprint(command:ChatStart):string {
    return digest([command.chat_id,command.path,command.agent,command.text,command.native_session_id??null,command.input_kind??'message']);
  }
  save(turn:ChatTurn,chatId:string,files?:CapturedChatFile[]):void {
    this.db.transaction(()=>{
      if (turn.native_session_id) this.db.prepare('UPDATE chat_threads SET native_session_id=? WHERE id=?').run(turn.native_session_id,chatId);
      const updated=this.db.prepare('UPDATE chat_turns SET status=?,snapshot=? WHERE id=? AND owner=?')
        .run(turn.status,JSON.stringify(turn),turn.id,this.owner);
      if (updated.changes!==1) throw Error('Chat turn ownership changed during execution');
      if (files?.length) {
        const insert=this.db.prepare('INSERT INTO chat_files VALUES (?,?,?,?)');
        for (const file of files) insert.run(turn.id,file.file.path,file.bytes,file.sha256);
      }
    }).immediate();
  }
  file(id:string,path:string):{project:string;file:ChatFile;bytes:Buffer;sha256:string}|undefined {
    const turn=this.read(id);
    const file=turn?.files?.find(file=>file.path===path);
    if (!file) return undefined;
    const found=this.db.prepare(`SELECT r.path AS project, f.bytes, f.sha256 FROM chat_files f
      JOIN chat_turns t ON t.id=f.turn_id JOIN chat_threads r ON r.id=t.chat_id WHERE f.turn_id=? AND f.path=?`)
      .get(id,path) as {project:string;bytes:Buffer;sha256:string}|undefined;
    return found&&{...found,file};
  }
  response(command:ChatRespond):ResponseRow['state']|undefined {
    const row=this.db.prepare('SELECT fingerprint,state FROM chat_responses WHERE turn_id=? AND request_id=?')
      .get(command.turn_id,command.request_id) as ResponseRow|undefined;
    if (row&&row.fingerprint!==this.responseFingerprint(command)) throw new ChatRequestError('Response ID is already bound to different input.');
    return row?.state;
  }
  beginResponse(command:ChatRespond):void {
    this.db.prepare("INSERT INTO chat_responses VALUES (?,?,?,'pending')")
      .run(command.turn_id,command.request_id,this.responseFingerprint(command));
  }
  finishResponse(command:ChatRespond,state:'applied'|'unknown'):void {
    this.db.prepare('UPDATE chat_responses SET state=? WHERE turn_id=? AND request_id=?').run(state,command.turn_id,command.request_id);
  }
  private responseFingerprint(command:ChatRespond):string {
    const response=command.response.kind==='input'?[command.response.kind,Object.entries(command.response.answers).sort()]:command.response;
    return digest([command.interaction_id,response]);
  }
  close():void { this.db.close(); }

  workspace(id:string):WorkspaceRecord|undefined {
    return this.db.prepare('SELECT workspace_id,mode,source_path,workspace_root,workspace_path,repository_path,merge_target_ref,base_commit,branch,status FROM development_workspaces WHERE workspace_id=?').get(id) as WorkspaceRecord|undefined;
  }
  isManagedWorkspacePath(path:string):boolean {
    const rows=this.db.prepare('SELECT workspace_path,workspace_root FROM development_workspaces').all() as Array<{workspace_path:string;workspace_root:string}>;
    return rows.some(row=>path===row.workspace_path||path.startsWith(`${row.workspace_root}/`));
  }
  saveWorkspace(record:WorkspaceRecord):void {
    this.db.prepare(`INSERT INTO development_workspaces(workspace_id,mode,source_path,workspace_root,workspace_path,repository_path,merge_target_ref,base_commit,branch,status)
      VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(workspace_id) DO UPDATE SET status=excluded.status`).run(record.workspace_id,record.mode,record.source_path,record.workspace_root,record.workspace_path,record.repository_path,record.merge_target_ref,record.base_commit,record.branch,record.status);
  }
  deleteWorkspace(id:string):void { this.db.prepare('DELETE FROM development_workspaces WHERE workspace_id=?').run(id); }
  workspaceMember(workspaceId:string,repositoryPath:string):WorkspaceMemberRecord|undefined {
    return this.db.prepare('SELECT member_id,workspace_id,mode,source_path,workspace_root,workspace_path,repository_path,merge_target_ref,base_commit,branch,status FROM development_workspace_members WHERE workspace_id=? AND repository_path=?').get(workspaceId,repositoryPath) as WorkspaceMemberRecord|undefined;
  }
  workspaceMembers(workspaceId:string):WorkspaceMemberRecord[] {
    return this.db.prepare('SELECT member_id,workspace_id,mode,source_path,workspace_root,workspace_path,repository_path,merge_target_ref,base_commit,branch,status FROM development_workspace_members WHERE workspace_id=? ORDER BY member_id').all(workspaceId) as WorkspaceMemberRecord[];
  }
  saveWorkspaceMember(record:WorkspaceMemberRecord):void {
    this.db.prepare(`INSERT INTO development_workspace_members(member_id,workspace_id,mode,source_path,workspace_root,workspace_path,repository_path,merge_target_ref,base_commit,branch,status)
      VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(member_id) DO UPDATE SET status=excluded.status`).run(record.member_id,record.workspace_id,record.mode,record.source_path,record.workspace_root,record.workspace_path,record.repository_path,record.merge_target_ref,record.base_commit,record.branch,record.status);
  }
  deleteWorkspaceMembers(workspaceId:string):void { this.db.prepare('DELETE FROM development_workspace_members WHERE workspace_id=?').run(workspaceId); }
}

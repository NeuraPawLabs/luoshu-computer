import Database from 'better-sqlite3';
import {createHash} from 'node:crypto';
import {chmodSync, mkdirSync, readFileSync} from 'node:fs';
import {join} from 'node:path';
import type {ChatAgent, ChatFile, ChatRespond, ChatStart, ChatTurn} from '../protocol/development-chat.js';
import {NativeUnitRegistry} from '../engines/native-unit-registry.js';
import {DevelopmentWriterConflict,overlapsDirectory} from './workspace-writer.js';

interface TurnRow {id:string;chat_id:string;fingerprint:string;owner:string;status:ChatTurn['status'];snapshot:string}
interface ThreadRow {path:string;agent:string;native_session_id:string|null}
interface ResponseRow {fingerprint:string;state:'pending'|'applied'|'unknown'}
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
  replay(command:ChatStart):ChatTurn|null {
    const existing=this.row(command.turn_id);
    if (!existing) return this.cancelledBeforeStart(command.turn_id);
    if (existing.fingerprint!==this.turnFingerprint(command)) throw new ChatRequestError('Turn ID is already bound to different input.');
    return this.recover(existing);
  }
  hasThread(id:string):boolean {
    return Boolean(this.db.prepare('SELECT 1 FROM chat_threads WHERE id=?').get(id));
  }
  managedSessions():Set<string> {
    const rows=this.db.prepare('SELECT native_session_id FROM chat_threads WHERE native_session_id IS NOT NULL').all() as {native_session_id:string}[];
    return new Set(rows.map(row=>row.native_session_id));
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
  admit(command:ChatStart,verifiedSessionId?:string,assertTerminalAvailable?:(nativeSessionId?:string)=>void):{turn:ChatTurn;created:boolean} {
    return this.db.transaction(()=>{
      const existing=this.replay(command);
      if (existing) return {turn:existing,created:false};
      const prior=this.db.prepare("SELECT * FROM chat_turns WHERE chat_id=? AND status IN ('running','waiting')").get(command.chat_id) as TurnRow|undefined;
      if (prior&&activeTurn(this.recover(prior).status)) throw new ChatRequestError('This chat already has an active turn.');
      const thread=this.db.prepare('SELECT path,agent,native_session_id FROM chat_threads WHERE id=?').get(command.chat_id) as ThreadRow|undefined;
      if (thread&&(thread.path!==command.path||thread.agent!==command.agent)) throw new ChatRequestError('This chat is bound to another project or Agent.');
      const id=command.native_session_id;
      if (id!==undefined&&(thread?id!==thread.native_session_id:id!==verifiedSessionId)) {
        throw new ChatRequestError('The native session does not belong to this chat.');
      }
      const attachedId=thread?.native_session_id??id;
      assertTerminalAvailable?.(attachedId);
      this.assertWriterAvailable(command.path,command.agent,attachedId);
      if (!thread) {
        if (id&&this.db.prepare('SELECT 1 FROM chat_threads WHERE native_session_id=?').get(id)) {
          throw new ChatRequestError('The native session already belongs to a development chat.');
        }
        this.db.prepare('INSERT INTO chat_threads VALUES (?,?,?,?)').run(command.chat_id,command.path,command.agent,id??null);
      }
      const turn:ChatTurn={id:command.turn_id,status:'running',reply:'',progress:'',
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
      if (turn.native_session_id) {
        const attached=this.db.prepare('UPDATE chat_threads SET native_session_id=? WHERE id=? AND (native_session_id IS NULL OR native_session_id=?)')
          .run(turn.native_session_id,chatId,turn.native_session_id);
        if (attached.changes!==1) throw Error('Native chat session changed during execution');
      }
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
}

import Database from 'better-sqlite3';
import {existsSync} from 'node:fs';
import {mkdir, readFile, readdir, rm} from 'node:fs/promises';
import {mkdirSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {createHash} from 'node:crypto';
import {redact} from '../shared/security.js';

export interface AuditScope {
  scope_id:string;
  turn_id:string;
  trace_dir:string;
}

export interface AuditEvent extends Record<string,unknown> {
  id:number;
  scope_id:string;
  turn_id:string;
  sequence:number;
  at:number;
  kind:string;
  pid:number|null;
  executable:string|null;
  cwd:string|null;
  path:string|null;
  operation:string|null;
  command:string|null;
  exit_code:number|null;
  bytes:number|null;
  payload:Record<string,unknown>;
}

const quoted=(value:string):string[]=>{
  const values:string[]=[];
  for(const match of value.matchAll(/"((?:\\.|[^"\\])*)"/gu)){
    try { values.push(JSON.parse(`"${match[1]}"`) as string); } catch { values.push(match[1]!); }
  }
  return values;
};
const absolute=(value:string|undefined)=>value?.startsWith('/')?value:undefined;
const numberValue=(value:string|undefined)=>value&&/^-?\d+$/u.test(value)?Number(value):undefined;
const timestamp=(value:string|undefined)=>value&&/^\d+(?:\.\d+)?$/u.test(value)?Math.round(Number(value)*1000):Date.now();
const scopeKey=(scope:string,turn:string)=>createHash('sha256').update(`${scope}:${turn}`).digest('hex').slice(0,32);

export function auditEnvironment(environment:NodeJS.ProcessEnv,scope?:AuditScope):NodeJS.ProcessEnv {
  if(!scope)return environment;
  return {...environment,LUOSHU_AUDIT_TRACE_DIR:scope.trace_dir,LUOSHU_AUDIT_SCOPE:scope.scope_id};
}

export function auditedCommand(executable:string,args:string[],scope?:AuditScope):{executable:string;args:string[]} {
  if(!scope||process.platform!=='linux'||!existsSync('/usr/bin/strace'))return {executable,args};
  return {executable:'/usr/bin/strace',args:['-ff','-qq','-ttt','-yy','-s','256','-e','trace=process,file,network','-o',join(scope.trace_dir,'trace'),executable,...args]};
}

export class DevelopmentAudit {
  private readonly db:Database.Database;
  private readonly traceRoot:string;
  private readonly sequences=new Map<string,number>();
  constructor(stateDir:string){
    const root=join(stateDir,'native-development');
    mkdirSync(root,{recursive:true,mode:0o700});
    this.traceRoot=join(root,'audit-traces');
    mkdirSync(this.traceRoot,{recursive:true,mode:0o700});
    this.db=new Database(join(root,'audit.db'));
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('synchronous = FULL');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS audit_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        scope_id TEXT NOT NULL, turn_id TEXT NOT NULL, sequence INTEGER NOT NULL,
        at INTEGER NOT NULL, kind TEXT NOT NULL, pid INTEGER, executable TEXT,
        cwd TEXT, path TEXT, operation TEXT, command TEXT, exit_code INTEGER,
        bytes INTEGER, payload TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS audit_events_scope_sequence ON audit_events(scope_id,turn_id,sequence);
      CREATE INDEX IF NOT EXISTS audit_events_scope_id ON audit_events(scope_id,turn_id,id);
    `);
  }
  begin(scopeId:string,turnId:string,metadata:Record<string,unknown>={}):AuditScope {
    const traceDir=join(this.traceRoot,scopeKey(scopeId,turnId));
    mkdirSync(traceDir,{recursive:true,mode:0o700});
    const scope={scope_id:scopeId,turn_id:turnId,trace_dir:traceDir};
    this.append(scope,'turn_started',{payload:JSON.parse(redact(JSON.stringify(metadata))) as Record<string,unknown>});
    return scope;
  }
  recordCommand(scope:AuditScope,executable:string,args:string[],cwd:string):void {
    const safeArgs=args.map(arg=>redact(arg));
    this.append(scope,'process_started',{executable:redact(executable),cwd,command:[executable,...safeArgs].join(' '),payload:{args:safeArgs}});
  }
  recordExit(scope:AuditScope,exitCode:number|null):void { this.append(scope,'process_exited',{exit_code:exitCode}); }
  recordOutput(scope:AuditScope,channel:string,text:string):void {
    this.append(scope,'agent_output',{operation:channel,bytes:Buffer.byteLength(text,'utf8'),payload:{sha256:createHash('sha256').update(text).digest('hex')}});
  }
  recordInteraction(scope:AuditScope,kind:string,id:string):void { this.append(scope,'agent_interaction',{operation:kind,payload:{id}}); }
  async finish(scope:AuditScope,status:string):Promise<void> {
    try {
      const files=(await readdir(scope.trace_dir)).filter(name=>name.startsWith('trace')).sort();
      for(const file of files) await this.parseTrace(scope,join(scope.trace_dir,file));
      this.append(scope,'turn_finished',{payload:{status}});
      await rm(scope.trace_dir,{recursive:true,force:true});
    } catch { /* Audit must never change the Agent outcome. */ }
  }
  async recover():Promise<void> {
    try {
      const rows=this.db.prepare(`SELECT scope_id,turn_id FROM audit_events GROUP BY scope_id,turn_id
        HAVING SUM(CASE WHEN kind='turn_finished' THEN 1 ELSE 0 END)=0`).all() as Array<{scope_id:string;turn_id:string}>;
      for(const row of rows){
        const scope={scope_id:row.scope_id,turn_id:row.turn_id,trace_dir:join(this.traceRoot,scopeKey(row.scope_id,row.turn_id))};
        if(!existsSync(scope.trace_dir))continue;
        await this.finish(scope,'worker_recovered');
      }
    } catch { /* Recovery is best effort and cannot block Computer startup. */ }
  }
  read(scopeId:string,after=0,limit=200):{events:AuditEvent[];next_after:number;more:boolean} {
    const rows=this.db.prepare(`SELECT id,scope_id,turn_id,sequence,at,kind,pid,executable,cwd,path,operation,command,exit_code,bytes,payload
      FROM audit_events WHERE scope_id=? AND id>? ORDER BY id LIMIT ?`).all(scopeId,after,limit+1) as Array<Record<string,unknown>>;
    const more=rows.length>limit,items=rows.slice(0,limit).map(row=>({...row,id:Number(row.id),sequence:Number(row.sequence),at:Number(row.at),pid:row.pid==null?null:Number(row.pid),exit_code:row.exit_code==null?null:Number(row.exit_code),bytes:row.bytes==null?null:Number(row.bytes),payload:JSON.parse(String(row.payload)) as Record<string,unknown>}));
    return {events:items as AuditEvent[],next_after:items.at(-1)?.id??after,more};
  }
  close():void { this.db.close(); }
  private append(scope:AuditScope,kind:string,fields:{at?:number;pid?:number;executable?:string;cwd?:string;path?:string;operation?:string;command?:string;exit_code?:number|null;bytes?:number|null;payload?:Record<string,unknown>}):void {
    const key=`${scope.scope_id}:${scope.turn_id}`;
    const current=this.sequences.get(key)??Number((this.db.prepare('SELECT COALESCE(MAX(sequence),0) AS sequence FROM audit_events WHERE scope_id=? AND turn_id=?').get(scope.scope_id,scope.turn_id) as {sequence:number}).sequence);
    const sequence=current+1;this.sequences.set(key,sequence);
    this.db.prepare(`INSERT INTO audit_events(scope_id,turn_id,sequence,at,kind,pid,executable,cwd,path,operation,command,exit_code,bytes,payload)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(scope.scope_id,scope.turn_id,sequence,fields.at??Date.now(),kind,fields.pid??null,fields.executable??null,fields.cwd??null,fields.path??null,fields.operation??null,fields.command??null,fields.exit_code??null,fields.bytes??null,JSON.stringify(fields.payload??{}));
  }
  private async parseTrace(scope:AuditScope,file:string):Promise<void> {
    const pid=Number(file.slice(file.lastIndexOf('.')+1));
    const text=await readFile(file,'utf8').catch(()=> '');
    for(const line of text.split(/\r?\n/u)){
      if(!line||line.includes('<unfinished ...>')||line.includes(' <... '))continue;
      const exit=/^\s*\+\+\+ exited with (-?\d+)/u.exec(line);
      if(exit){this.append(scope,'process_exited',{pid:pid||undefined,at:timestamp(undefined),exit_code:Number(exit[1])});continue;}
      const header=/^(?:\d+\s+)?(\d+(?:\.\d+)?)\s+([a-zA-Z_][a-zA-Z0-9_]*)\((.*)\)\s+=\s+([^ ]+)/u.exec(line);
      if(!header)continue;
      const at=timestamp(header[1]),call=header[2]!,args=header[3]!,result=header[4]!,values=quoted(args),raw=redact(line.slice(0,8192));
      if(call==='execve'&&values[0]){this.append(scope,'command_executed',{pid:pid||undefined,at,executable:redact(values[0]),command:values.map(value=>redact(value)).join(' '),payload:{raw}});continue;}
      if(['clone','clone3','fork','vfork'].includes(call)){this.append(scope,'process_created',{pid:pid||undefined,at,operation:call,payload:{result,raw}});continue;}
      const fdPath=/<(\/[^>]+)>/u.exec(args)?.[1];
      if(['open','openat','creat'].includes(call)&&values[0]){
        const path=absolute(values[0]),flags=args;
        this.append(scope,'file_opened',{pid:pid||undefined,at,path,operation:/O_WRONLY|O_RDWR|O_CREAT|O_TRUNC/u.test(flags)?'write':'read',bytes:numberValue(result),payload:{flags,raw}});continue;
      }
      if(['read','pread64','readv'].includes(call)){this.append(scope,'file_read',{pid:pid||undefined,at,path:fdPath,operation:call,bytes:numberValue(result),payload:{raw}});continue;}
      if(['write','pwrite64','writev'].includes(call)){this.append(scope,'file_written',{pid:pid||undefined,at,path:fdPath,operation:call,bytes:numberValue(result),payload:{raw}});continue;}
      if(['unlink','unlinkat','rmdir','mkdir','mkdirat'].includes(call)&&values[0]){this.append(scope,'file_changed',{pid:pid||undefined,at,path:absolute(values[0]),operation:call,payload:{raw}});continue;}
      if(['rename','renameat','renameat2'].includes(call)&&values.length>=2){this.append(scope,'file_changed',{pid:pid||undefined,at,path:absolute(values[1]),operation:call,payload:{from:values[0],raw}});continue;}
      if(['connect','bind','sendto','recvfrom','sendmsg','recvmsg'].includes(call)){this.append(scope,'network',{pid:pid||undefined,at,operation:call,payload:{args:args.slice(0,4096),result,raw}});}
    }
  }
}

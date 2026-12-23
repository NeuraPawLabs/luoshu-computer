import {chmodSync, chownSync, mkdirSync} from 'node:fs';
import {createServer, type Socket} from 'node:net';
import {spawn} from 'node:child_process';
import {dirname} from 'node:path';

type Registration={type:'register';request_id:string;scope_id:string;turn_id:string;cgroup:string;invocation:string};
type Entry={socket:Socket;registration:Registration;process:{kill:(signal?:NodeJS.Signals)=>boolean};buffer:string};

const id=/^[a-zA-Z0-9_-]{1,200}$/u;
const cgroup=/^\/[A-Za-z0-9_.@+:-]+(?:\/[A-Za-z0-9_.@+:-]+)*$/u;
const parse=(value:string):Registration|undefined=>{
 try {
  const parsed=JSON.parse(value) as Partial<Registration>;
  if(parsed.type!=='register'||typeof parsed.request_id!=='string'||typeof parsed.scope_id!=='string'||typeof parsed.turn_id!=='string'||typeof parsed.cgroup!=='string'||typeof parsed.invocation!=='string')return;
  if(!id.test(parsed.request_id)||!id.test(parsed.scope_id)||!id.test(parsed.turn_id)||!cgroup.test(parsed.cgroup)||!/^[a-f0-9]{32}$/u.test(parsed.invocation))return;
  return parsed as Registration;
 } catch { return; }
};
const program=(path:string)=>{
 const target=`/sys/fs/cgroup${path}`;
 return `
tracepoint:syscalls:sys_enter_execve /cgroup == cgroupid("${target}")/ { printf("exec\\t%d\\t%s\\n", pid, str(args->filename)); }
tracepoint:syscalls:sys_enter_openat /cgroup == cgroupid("${target}")/ { printf("open\\t%d\\t%s\\n", pid, str(args->filename)); }
tracepoint:syscalls:sys_enter_unlinkat /cgroup == cgroupid("${target}")/ { printf("unlink\\t%d\\t%s\\n", pid, str(args->pathname)); }
tracepoint:syscalls:sys_enter_renameat2 /cgroup == cgroupid("${target}")/ { printf("rename\\t%d\\t%s\\t%s\\n", pid, str(args->oldname), str(args->newname)); }
tracepoint:sched:sched_process_exit /cgroup == cgroupid("${target}")/ { printf("exit\\t%d\\t%d\\n", pid, args->exit_code); }
`;
};
const send=(socket:Socket,value:unknown)=>{if(!socket.destroyed)socket.write(`${JSON.stringify(value)}\n`);};
const event=(registration:Registration,kind:string,pid:number,values:string[])=>({scope_id:registration.scope_id,turn_id:registration.turn_id,sequence:0,at:Date.now(),kind,pid,executable:null,cwd:null,path:values[0]??null,operation:kind,command:null,exit_code:kind==='process_exited'?Number(values[0]??0):null,bytes:null,payload:{values}});
function start(entry:Omit<Entry,'process'|'buffer'>):Entry|undefined {
 try {
  const child=spawn('bpftrace',['-q','-e',program(entry.registration.cgroup)],{stdio:['ignore','pipe','pipe']});
  const current={...entry,process:child,buffer:''};
  child.stdout.on('data',chunk=>{
   current.buffer+=chunk.toString('utf8');let index=current.buffer.indexOf('\n');
   while(index>=0){const line=current.buffer.slice(0,index).trim();current.buffer=current.buffer.slice(index+1);index=current.buffer.indexOf('\n');if(!line)continue;
    const [kind,pidText,...values]=line.split('\t'),pid=Number(pidText);if(!kind||!Number.isInteger(pid))continue;
    const mapped=kind==='exec'?'command_executed':kind==='open'?'file_opened':kind==='unlink'?'file_changed':kind==='rename'?'file_changed':kind==='exit'?'process_exited':undefined;
    if(mapped)send(current.socket,{type:'kernel_event',event:event(current.registration,mapped,pid,values)});
   }
  });
  child.stderr.resume();
  child.once('error',()=>undefined);
  return current;
 } catch { return undefined; }
}

export async function runAuditCollector(socketPath:string,uid?:number,gid?:number):Promise<void>{
 if(process.getuid?.()!==0)throw Error('The protected audit collector must run as root');
 mkdirSync(dirname(socketPath),{recursive:true,mode:0o700});
 const server=createServer(socket=>{
  let buffer='',entry:Entry|undefined;
  const entries=new Map<string,Entry>();
  socket.on('data',chunk=>{
   buffer+=chunk.toString('utf8');let index=buffer.indexOf('\n');
   while(index>=0){const line=buffer.slice(0,index);buffer=buffer.slice(index+1);index=buffer.indexOf('\n');
    const registration=parse(line);if(!registration)continue;
    entries.get(registration.scope_id)?.process.kill('SIGTERM');
    entry=start({socket,registration});
    if(entry){entries.set(registration.scope_id,entry);send(socket,{type:'registered',request_id:registration.request_id});}
   }
  });
  socket.once('close',()=>{for(const current of entries.values())current.process.kill('SIGTERM');});
  socket.once('error',()=>{for(const current of entries.values())current.process.kill('SIGTERM');});
 });
 await new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen(socketPath,()=>{chmodSync(socketPath,0o660);if(uid!==undefined)chownSync(socketPath,uid,gid??process.getgid?.()??0);resolve();});});
 await new Promise<void>(resolve=>{const stop=()=>{server.close(()=>resolve());};process.once('SIGTERM',stop);process.once('SIGINT',stop);});
}

if(process.argv[1]?.endsWith('audit-collector-daemon.js')){
 const socket=process.argv[2]??process.env.LUOSHU_AUDIT_COLLECTOR_SOCKET,uidArg=process.argv[3]==='--uid'?process.argv[4]:undefined,gidArg=process.argv[5]==='--gid'?process.argv[6]:undefined;
 const uid=uidArg&&/^\d+$/u.test(uidArg)?Number(uidArg):undefined,gid=gidArg&&/^\d+$/u.test(gidArg)?Number(gidArg):undefined;
 if(!socket)process.exitCode=2;else void runAuditCollector(socket,uid,gid).catch(error=>{process.stderr.write(`${error instanceof Error?error.message:String(error)}\n`);process.exitCode=1;});
}

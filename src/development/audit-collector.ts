import {access} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {constants} from 'node:fs';
import {connect,type Socket} from 'node:net';
import {randomUUID} from 'node:crypto';
import type {AuditEvent,AuditScope} from './audit.js';

export type AuditCollectorMode='kernel'|'strace'|'protocol';
export interface AuditCollectorRuntime {invocation:string;cgroup:string}
export interface AuditCollectorCapability {mode:AuditCollectorMode;socket?:string;reason?:string}

const socketPath=()=>process.env.LUOSHU_AUDIT_COLLECTOR_SOCKET;
const hasStrace=()=>process.platform==='linux'&&existsSync('/usr/bin/strace');

export async function detectAuditCollector():Promise<AuditCollectorCapability>{
  const socket=socketPath();
  if(socket){
    try { await access(socket,constants.W_OK);return {mode:'kernel',socket}; }
    catch { return hasStrace()?{mode:'strace',reason:'kernel audit collector socket is unavailable'}:{mode:'protocol',reason:'kernel audit collector and strace are unavailable'}; }
  }
  return hasStrace()?{mode:'strace',reason:'kernel audit collector is not configured'}:{mode:'protocol',reason:'kernel audit collector and strace are unavailable'};
}

/** Best-effort client for the protected system audit collector. The collector
 * owns the event journal. Worker-local audit remains authoritative when the
 * socket is unavailable and is marked as a degraded fallback. */
export class AuditCollectorClient {
  private socket?:Socket;
  private connecting?:Promise<void>;
  private readonly capability:AuditCollectorCapability;
  private sink?:(event:AuditEvent)=>void;
  constructor(capability:AuditCollectorCapability){this.capability=capability;}
  setEventSink(sink:(event:AuditEvent)=>void):void { this.sink=sink; }
  get mode():AuditCollectorMode{return this.capability.mode;}
  async connect():Promise<void>{
    if(this.capability.mode!=='kernel'||!this.capability.socket)return;
    if(this.socket&&!this.socket.destroyed)return;
    if(this.connecting)return this.connecting;
    this.connecting=new Promise<void>((resolve,reject)=>{
      const socket=connect(this.capability.socket!,()=>{this.socket=socket;resolve();});
      socket.on('error',()=>undefined);
      let buffer='';
      socket.on('data',chunk=>{
        buffer+=chunk.toString('utf8');
        let index=buffer.indexOf('\n');
        while(index>=0){
          const line=buffer.slice(0,index);buffer=buffer.slice(index+1);index=buffer.indexOf('\n');
          try {const value=JSON.parse(line) as {type?:unknown;event?:AuditEvent};if(value.type==='kernel_event'&&value.event)this.sink?.(value.event);} catch { /* Ignore malformed collector frames. */ }
        }
      });
      socket.once('error',reject);socket.once('close',()=>{if(this.socket===socket)this.socket=undefined;});
    }).finally(()=>{this.connecting=undefined;});
    await this.connecting;
  }
  async register(scope:AuditScope,runtime:AuditCollectorRuntime):Promise<void>{
    await this.send({type:'register',request_id:randomUUID(),scope_id:scope.scope_id,turn_id:scope.turn_id,cgroup:runtime.cgroup,invocation:runtime.invocation});
  }
  async event(event:AuditEvent):Promise<void>{await this.send({type:'worker_event',event});}
  close():void{this.socket?.end();this.socket=undefined;}
  private async send(value:Record<string,unknown>):Promise<void>{
    if(this.capability.mode!=='kernel')return;
    try {await this.connect();this.socket?.write(`${JSON.stringify(value)}\n`);} catch {this.socket?.destroy();this.socket=undefined;}
  }
}

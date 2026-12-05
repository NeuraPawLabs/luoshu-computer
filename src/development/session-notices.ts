import {randomUUID} from 'node:crypto';
import type {AgentId,DevelopmentNotice} from '../protocol/index.js';

const validId=(value:unknown):value is string=>typeof value==='string'&&/^[a-zA-Z0-9_-]{1,100}$/.test(value);
const record=(value:unknown):Record<string,unknown>=>value&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,unknown>:{};
const rpcId=(value:unknown)=>typeof value==='number'||typeof value==='string'?JSON.stringify(value):undefined;
const completionLifetime=30*60_000;

export class DevelopmentNotices {
  private readonly items=new Map<string,DevelopmentNotice>();
  constructor(private readonly changed:()=>void=()=>{},private readonly now=Date.now){}

  snapshot(){
    const earliest=this.now()-completionLifetime;
    return [...this.items.values()].filter(item=>item.kind==='waiting'||item.at>earliest).reverse();
  }

  track(processId:string,agent:AgentId,initial?:string,onSession?:(id:string)=>void){
    const pending=new Set<string>();
    const completed=new Set<string>();
    let sessionId=initial;
    const publish=(kind:DevelopmentNotice['kind'])=>{
      if(!sessionId)return;
      this.items.delete(processId);
      this.items.set(processId,{id:randomUUID(),process_id:processId,engine_session_id:sessionId,agent,kind,at:this.now()});
      if(this.items.size>100)this.items.delete(this.items.keys().next().value!);
      this.changed();
    };
    const clearWaiting=()=>{
      pending.clear();
      if(this.items.get(processId)?.kind==='waiting'){this.items.delete(processId);this.changed();}
    };
    return {
      get sessionId(){return sessionId;},
      bind:(id:unknown)=>{
        if(!validId(id)||sessionId===id)return;
        clearWaiting();completed.clear();sessionId=id;onSession?.(id);
      },
      wait:(id:string)=>{if(!sessionId||pending.size>=64||pending.has(id))return;pending.add(id);if(pending.size===1)publish('waiting');},
      resolve:(id:string)=>{if(pending.delete(id)&&!pending.size)clearWaiting();},
      finish:(id:string)=>{
        if(completed.has(id)||!sessionId)return;
        completed.add(id);if(completed.size>32)completed.delete(completed.values().next().value!);
        pending.clear();publish('completed');
      },
      close:clearWaiting,
    };
  }
}

type Target=ReturnType<DevelopmentNotices['track']>;
const codexRequests=new Set([
  'item/commandExecution/requestApproval','item/fileChange/requestApproval','item/permissions/requestApproval',
  'item/tool/requestUserInput','mcpServer/elicitation/request',
]);

export class CodexNoticeEvents {
  private readonly selects=new Set<string>();
  constructor(private readonly target:Target){}
  close(){this.target.close();this.selects.clear();}

  fromClient(value:unknown){
    const {id,method,params}=record(value),key=rpcId(id),options=record(params);
    if(options.ephemeral===true||options.attachToSource===true)return;
    if(key&&(method==='thread/start'||method==='thread/resume'||method==='thread/fork')&&this.selects.size<64)this.selects.add(key);
  }

  fromAgent(value:unknown){
    const {id,method,params,result}=record(value),key=rpcId(id);
    if(key&&!method&&this.selects.delete(key)){
      const thread=record(record(result).thread);
      if(thread.ephemeral!==true)this.target.bind(thread.id);
      return;
    }
    const details=record(params);
    if(!this.target.sessionId||details.threadId!==this.target.sessionId)return;
    if(key&&typeof method==='string'&&codexRequests.has(method)){this.target.wait(key);return;}
    if(method==='serverRequest/resolved'){
      const request=rpcId(details.requestId);if(request)this.target.resolve(request);
    }else if(method==='turn/completed'){
      const turn=record(details.turn);
      if(turn.status==='completed'&&validId(turn.id))this.target.finish(turn.id);
      else this.target.close();
    }else if(method==='thread/closed')this.target.close();
  }
}

export class OpenCodeNoticeEvents {
  private busy=false;
  private finished?:string;
  constructor(private readonly target:Target){}

  receive(value:unknown){
    const {type,properties}=record(value),details=record(properties),info=record(details.info);
    if(type==='session.created'&&!this.target.sessionId&&!info.parentID){this.target.bind(info.id);return;}
    if(!this.target.sessionId||(details.sessionID??info.sessionID)!==this.target.sessionId)return;
    if(type==='question.asked'||type==='permission.asked'){
      if(validId(details.id))this.target.wait(`${type.split('.')[0]}:${details.id}`);
    }else if(type==='question.replied'||type==='question.rejected'||type==='permission.replied'){
      if(validId(details.requestID))this.target.resolve(`${type.split('.')[0]}:${details.requestID}`);
    }else if(type==='message.updated'&&this.busy&&info.role==='assistant'){
      if(info.error)this.finished=undefined;
      else if(info.finish==='stop'&&record(info.time).completed&&validId(info.id))this.finished=info.id;
    }else if(type==='session.status'){
      const status=record(details.status).type;
      if(status==='busy')this.busy=true;
      if(status==='idle'){
        if(this.busy&&this.finished)this.target.finish(this.finished);
        else this.target.close();
        this.busy=false;this.finished=undefined;
      }
    }else if(type==='session.error'){
      this.busy=false;this.finished=undefined;this.target.close();
    }
  }
}

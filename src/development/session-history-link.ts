import {randomUUID} from 'node:crypto';
import {watch} from 'node:fs';
import {mkdtemp,open,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {parse,type ParseError} from 'jsonc-parser';
import type {AgentId} from '../protocol/index.js';
import type {DevelopmentAgentSessions} from './agent-sessions.js';

interface HistoryLink {
  environment:NodeJS.ProcessEnv;
  flags?:string[];
  resolve(store:DevelopmentAgentSessions,cwd:string):Promise<string|undefined>;
  dispose?():Promise<void>;
}

const captureOpenCodeSession = `import { appendFileSync, writeFileSync } from 'node:fs';
export const LuoshuSession = async ({ directory }, { destination, events, initial }) => {
 let selected=initial,written=0;
 return ({
  async event({ event }) {
    const { type, properties: value={} }=event;
    const info=value.info;
    if (type==='session.created' && !selected && info && !info.parentID && info.directory===directory && /^[a-zA-Z0-9_-]{1,100}$/.test(info.id??'')) {
      selected=info.id;
      try {writeFileSync(destination,selected,{flag:'wx',mode:0o600});} catch {}
      append(type,{info:{id:selected}});
    }
    if (!events || !selected || (value.sessionID??info?.sessionID)!==selected) return;
    if (type==='session.status' || type==='session.error') append(type,{sessionID:selected,status:{type:value.status?.type}});
    else if (type==='message.updated' && info.role==='assistant' && (info.time?.completed || info.error)) {
      append(type,{info:{sessionID:selected,id:info.id,role:'assistant',finish:info.finish,time:{completed:info.time?.completed},error:Boolean(info.error)}});
    } else if (['permission.asked','permission.replied','question.asked','question.replied','question.rejected'].includes(type)) {
      append(type,{sessionID:selected,id:value.id,requestID:value.requestID});
    }
  },
 });
 function append(type,properties) {
  if (!events) return;
  try {
   const line=JSON.stringify({type,properties})+'\\n';
   if (written>=4*1024*1024) {writeFileSync(events,line);written=0;}
   else appendFileSync(events,line);
   written+=Buffer.byteLength(line);
  } catch {}
 }
};
`;

export async function linkDevelopmentHistory(agent:AgentId,environment:NodeJS.ProcessEnv,notices?:{initial?:string;receive:(event:unknown)=>void}):Promise<HistoryLink|undefined> {
  if (agent==='codex') {
    const originator=`luoshu_dev_${randomUUID().replaceAll('-','')}`;
    return {environment:{...environment,CODEX_INTERNAL_ORIGINATOR_OVERRIDE:originator},flags:['--no-daemon'],
      resolve:(store,cwd)=>store.codexSessionForOrigin(cwd,originator)};
  }
  const errors:ParseError[]=[];
  const config=parse(environment.OPENCODE_CONFIG_CONTENT||'{}',errors,{allowTrailingComma:true});
  if (errors.length || !config || typeof config!=='object' || Array.isArray(config)) return;
  const folder=await mkdtemp(join(tmpdir(),'luoshu-opencode-session-'));
  const module=join(folder,'session.mjs');
  const destination=join(folder,'id');
  const events=notices&&join(folder,'events');
  let watcher:ReturnType<typeof watch>|undefined,offset=0,pending=Promise.resolve();
  let tail=Buffer.alloc(0);
  const drain=()=>pending=pending.then(async()=>{
    if(!events||!notices)return;
    const file=await open(events,'r');
    try{
      const {size}=await file.stat();
      if(size<offset){offset=0;tail=Buffer.alloc(0);}
      if(size===offset)return;
      const start=Math.max(offset,size-64*1024),skipped=start>offset;
      const bytes=Buffer.alloc(size-start);
      const count=(await file.read(bytes,0,bytes.length,start)).bytesRead;
      offset=start+count;
      let data:Buffer=bytes.subarray(0,count);
      if(skipped){tail=Buffer.alloc(0);const boundary=data.indexOf(10);if(boundary<0)return;data=data.subarray(boundary+1);}
      data=Buffer.concat([tail,data]);
      const end=data.lastIndexOf(10)+1;
      tail=Buffer.from(data.subarray(end));
      for(const line of data.subarray(0,end).toString().split('\n'))try{notices.receive(JSON.parse(line));}catch{}
    }finally{await file.close();}
  }).catch(()=>{});
  try {
    await writeFile(module,captureOpenCodeSession,{mode:0o600});
    if(events){await writeFile(events,'',{mode:0o600});watcher=watch(events,()=>void drain());watcher.on('error',()=>watcher?.close());}
  }
  catch (error) {await rm(folder,{recursive:true,force:true});throw error;}
  const plugins=[...(Array.isArray(config.plugin)?config.plugin:[]),[pathToFileURL(module).href,{destination,events,initial:notices?.initial}]];
  let nativeId=notices?.initial;
  const readId=async()=>{
    const id=await readFile(destination,'utf8').catch(()=>undefined);
    if (id&&/^[a-zA-Z0-9_-]{1,100}$/.test(id)) nativeId=id;
    return nativeId;
  };
  return {
    environment:{...environment,OPENCODE_CONFIG_CONTENT:JSON.stringify({...config,plugin:plugins})},
    resolve:()=>nativeId?Promise.resolve(nativeId):readId(),
    async dispose(){watcher?.close();await drain();await readId();await rm(folder,{recursive:true,force:true});},
  };
}

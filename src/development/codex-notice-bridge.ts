import {execFile,spawn} from 'node:child_process';
import {createServer} from 'node:http';
import {mkdtemp,rm,stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {promisify} from 'node:util';
import WebSocket,{WebSocketServer} from 'ws';
import type {RawData} from 'ws';
import type {CodexNoticeEvents} from './session-notices.js';
import {auditedCommand,type AuditScope} from './audit.js';

const exec=promisify(execFile);
const maxFrame=32*1024*1024;
const read=(data:RawData)=>JSON.parse(Array.isArray(data)?Buffer.concat(data).toString():Buffer.from(data as Uint8Array).toString());

export async function openCodexNoticeBridge(executable:string,cwd:string,env:NodeJS.ProcessEnv,config:string[],observe:CodexNoticeEvents,audit?:AuditScope){
  const help=await exec(executable,['--help'],{cwd,env,timeout:2500,maxBuffer:64*1024}).catch(()=>undefined);
  if(!help?.stdout.includes('--remote')||!help.stdout.includes('unix://'))return;
  const directory=await mkdtemp(join(tmpdir(),'luoshu-codex-'));
  const upstream=join(directory,'agent.sock'),frontend=join(directory,'tui.sock');
  const launch=auditedCommand(executable,['app-server','--listen',`unix://${upstream}`,...config],audit);
  const child=spawn(launch.executable,launch.args,{cwd,env,stdio:'ignore'});
  let stopped=false,closed=false;
  child.on('error',()=>{if(child.pid===undefined)stopped=true;});
  child.once('exit',()=>{stopped=true;});
  const exited=new Promise<void>(resolve=>child.once('close',()=>resolve()));
  const server=createServer((_request,response)=>{response.statusCode=404;response.end();});
  const sockets=new WebSocketServer({server,maxPayload:maxFrame,perMessageDeflate:false});
  const dispose=async()=>{
    if(closed)return;
    closed=true;observe.close();
    if(!stopped)child.kill();
    for(const socket of sockets.clients)socket.terminate();
    sockets.close();server.close();
    // The remote TUI can exit while its App Server still owns the native thread.
    const force=setTimeout(()=>{if(!stopped)child.kill('SIGKILL');},2000);
    try {await exited;} finally {clearTimeout(force);}
    await rm(directory,{force:true,recursive:true});
  };
  try{
    const deadline=Date.now()+4000;
    const listening=()=>stat(upstream).then(info=>info.isSocket(),()=>false);
    while(!stopped&&Date.now()<deadline&&!await listening())await delay(35);
    if(stopped||!await listening())throw Error('Codex local app server is unavailable');
    sockets.on('connection',client=>{
      if(sockets.clients.size!==1){client.close(1008);return;}
      const peer=new WebSocket(`ws+unix://${upstream}:/`,{maxPayload:maxFrame,perMessageDeflate:false,handshakeTimeout:2500});
      const waiting:Array<{data:RawData;binary:boolean}>=[];
      const disconnect=()=>{peer.terminate();client.terminate();observe.close();};
      const forward=(target:WebSocket,data:RawData,binary:boolean)=>{
        if(target.readyState!==WebSocket.OPEN)return;
        if(target.bufferedAmount>maxFrame){disconnect();return;}
        target.send(data,{binary},error=>{if(error)disconnect();});
      };
      peer.on('open',()=>{for(const pending of waiting.splice(0))forward(peer,pending.data,pending.binary);});
      client.on('message',(data,binary)=>{
        try{if(!binary)observe.fromClient(read(data));}catch{}
        if(peer.readyState===WebSocket.CONNECTING){
          if(waiting.length>=4||Array.isArray(data)||data.byteLength>64*1024){disconnect();return;}
          waiting.push({data,binary});
        }else forward(peer,data,binary);
      });
      peer.on('message',(data,binary)=>{
        try{if(!binary)observe.fromAgent(read(data));}catch{}
        forward(client,data,binary);
      });
      client.once('close',disconnect);peer.once('close',disconnect);
      client.on('error',disconnect);peer.on('error',disconnect);
    });
    await new Promise<void>((ready,reject)=>{
      server.once('error',reject);server.listen(frontend,()=>{server.off('error',reject);ready();});
    });
    return {flags:['--remote',`unix://${frontend}`],dispose};
  }catch{await dispose();return undefined;}
}

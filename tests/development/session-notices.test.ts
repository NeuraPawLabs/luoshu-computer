import {describe,expect,it} from 'vitest';
import {CodexNoticeEvents,DevelopmentNotices,OpenCodeNoticeEvents} from '../../src/development/session-notices.js';
import {linkDevelopmentHistory} from '../../src/development/session-history-link.js';
import {openCodexNoticeBridge} from '../../src/development/codex-notice-bridge.js';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import WebSocket from 'ws';

describe('device development notifications',()=>{
  it('only treats a successful Codex turn and real local requests as notifications',()=>{
    const notices=new DevelopmentNotices();
    const track=notices.track('pty-codex','codex');
    const codex=new CodexNoticeEvents(track);
    codex.fromClient({id:1,method:'thread/start'});
    codex.fromAgent({id:1,result:{thread:{id:'main'}}});
    codex.fromClient({id:2,method:'thread/start',params:{ephemeral:true}});
    codex.fromAgent({id:2,result:{thread:{id:'title-writer',ephemeral:true}}});
    codex.fromAgent({method:'turn/completed',params:{threadId:'title-writer',turn:{id:'title-turn',status:'completed'}}});
    expect(track.sessionId).toBe('main');
    codex.fromAgent({method:'turn/completed',params:{threadId:'child',turn:{id:'child-turn',status:'completed'}}});
    codex.fromAgent({method:'turn/completed',params:{threadId:'main',turn:{id:'failed',status:'failed'}}});
    expect(notices.snapshot()).toEqual([]);
    codex.fromAgent({id:8,method:'item/tool/requestUserInput',params:{threadId:'main'}});
    codex.fromAgent({id:9,method:'item/commandExecution/requestApproval',params:{threadId:'main'}});
    expect(notices.snapshot()).toMatchObject([{kind:'waiting',agent:'codex',process_id:'pty-codex',engine_session_id:'main'}]);
    codex.fromAgent({method:'serverRequest/resolved',params:{threadId:'main',requestId:8}});
    expect(notices.snapshot()).toHaveLength(1);
    codex.fromAgent({method:'serverRequest/resolved',params:{threadId:'main',requestId:9}});
    expect(notices.snapshot()).toEqual([]);
    const complete={method:'turn/completed',params:{threadId:'main',turn:{id:'done',status:'completed'}}};
    codex.fromAgent(complete);codex.fromAgent(complete);
    track.close();
    expect(notices.snapshot()).toMatchObject([{kind:'completed',engine_session_id:'main'}]);
  });

  it('does not turn a bare OpenCode idle, error or a child event into completion',()=>{
    const notices=new DevelopmentNotices();
    const target=notices.track('pty-opencode','opencode','ses_main');
    const openCode=new OpenCodeNoticeEvents(target);
    const status=(type:string)=>openCode.receive({type:'session.status',properties:{sessionID:'ses_main',status:{type}}});
    status('idle');status('busy');status('idle');status('busy');
    openCode.receive({type:'question.asked',properties:{id:'question',sessionID:'ses_child'}});
    expect(notices.snapshot()).toEqual([]);
    openCode.receive({type:'permission.asked',properties:{id:'permission',sessionID:'ses_main'}});
    expect(notices.snapshot()).toMatchObject([{kind:'waiting',engine_session_id:'ses_main'}]);
    openCode.receive({type:'permission.replied',properties:{requestID:'permission',sessionID:'ses_main'}});
    openCode.receive({type:'message.updated',properties:{info:{sessionID:'ses_main',id:'message',role:'assistant',finish:'stop',time:{completed:1}}}});
    status('idle');status('idle');
    expect(notices.snapshot()).toMatchObject([{kind:'completed',agent:'opencode',engine_session_id:'ses_main'}]);
    status('busy');
    openCode.receive({type:'message.updated',properties:{info:{sessionID:'ses_main',id:'failed',role:'assistant',finish:'stop',time:{completed:2},error:{}}}});
    status('idle');
    expect(notices.snapshot().map(item=>item.kind)).toEqual(['completed']);
  });

  it('carries real OpenCode plugin events to the managed process and never copies request content',async()=>{
    const notices=new DevelopmentNotices();
    const openCode=new OpenCodeNoticeEvents(notices.track('pty-opencode','opencode','ses_main'));
    const received:unknown[]=[];
    const link=await linkDevelopmentHistory('opencode',{}, {initial:'ses_main',receive:event=>{received.push(event);openCode.receive(event);}});
    expect(link).toBeDefined();
    try{
      const [[module,options]]=JSON.parse(link!.environment.OPENCODE_CONFIG_CONTENT!).plugin;
      const plugin=await (await import(module)).LuoshuSession({directory:'/project'},options);
      await plugin.event({event:{type:'question.asked',properties:{sessionID:'ses_child',id:'child',questions:['secret child payload']}}});
      await plugin.event({event:{type:'question.asked',properties:{sessionID:'ses_main',id:'ask',questions:['secret question payload']}}});
      await expect.poll(()=>notices.snapshot().map(item=>item.kind)).toEqual(['waiting']);
      expect(JSON.stringify(received)).not.toContain('secret');
      await plugin.event({event:{type:'question.replied',properties:{sessionID:'ses_main',requestID:'ask',answers:['secret answer']}}});
      await expect.poll(()=>notices.snapshot()).toEqual([]);
    }finally{await link?.dispose?.();}
  });

  it('observes native traffic without weakening or replacing the Codex RPC on a private socket',async()=>{
    const directory=await mkdtemp(join(tmpdir(),'luoshu-bridge-test-'));
    const executable=join(directory,'codex');
    const ws=pathToFileURL(createRequire(import.meta.url).resolve('ws')).href;
    const notices=new DevelopmentNotices();
    const observer=new CodexNoticeEvents(notices.track('pty-codex','codex'));
    await writeFile(executable,`#!${process.execPath}
import {createServer} from 'node:http';
import {symlinkSync} from 'node:fs';
import ws from ${JSON.stringify(ws)};
if(process.argv.includes('--help')){console.log('--remote unix://');process.exit();}
const target=process.argv.find(arg=>arg.startsWith('unix://')).slice(7);
const server=createServer();
const socketServer=new ws.Server({server});
socketServer.on('connection',socket=>socket.on('message',raw=>{
 const {id,method}=JSON.parse(raw.toString());
 if(method==='thread/start')socket.send(JSON.stringify({id,result:{thread:{id:'main'}}}));
 if(method==='turn/start'){
  socket.send(JSON.stringify({id,result:{turn:{id:'turn'}}}));
  socket.send(JSON.stringify({method:'turn/completed',params:{threadId:'main',turn:{id:'turn',status:'completed'}}}));
 }
}));
server.listen(target+'.real',()=>symlinkSync(target+'.real',target));
`,{mode:0o700});
    const bridge=await openCodexNoticeBridge(executable,directory,process.env,[],observer);
    try{
      expect(bridge).toBeDefined();
      const client=new WebSocket(bridge!.flags[1]!.replace(/^unix:\/\//,'ws+unix://')+':/');
      const received:unknown[]=[];
      try{
        client.on('message',raw=>received.push(JSON.parse(raw.toString())));
        await new Promise<void>((ready,reject)=>{client.once('open',ready);client.once('error',reject);});
        client.send(JSON.stringify({id:1,method:'thread/start'}));
        client.send(JSON.stringify({id:2,method:'turn/start'}));
        await expect.poll(()=>received.length).toBe(3);
        expect(received[1]).toEqual({id:2,result:{turn:{id:'turn'}}});
        expect(notices.snapshot()).toMatchObject([{kind:'completed',engine_session_id:'main'}]);
      }finally{client.terminate();}
    }finally{await bridge?.dispose();await rm(directory,{force:true,recursive:true});}
  });
});

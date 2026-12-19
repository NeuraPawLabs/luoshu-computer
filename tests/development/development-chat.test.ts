import {randomUUID} from 'node:crypto';
import {execFile} from 'node:child_process';
import {link,mkdir,mkdtemp,rm,symlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {promisify} from 'node:util';
import {expect, test, vi} from 'vitest';
import Database from 'better-sqlite3';
import {DevelopmentAgentSessions} from '../../src/development/agent-sessions.js';
import {DevelopmentChat} from '../../src/development/development-chat.js';
import type {ChatAgentContext} from '../../src/development/chat-native.js';

async function fixture(options:{assertAuthorized?:()=>void}={}) {
  const root = await mkdtemp(join(tmpdir(), 'development-chat-'));
  const path = join(root, 'project');
  const alternate=join(root,'alternate');
  await Promise.all([mkdir(path),mkdir(alternate)]);
  const codexHome=join(root,'codex-home'),opencodeDataDir=join(root,'opencode-data');
  const binding = randomUUID();
  const contexts: ChatAgentContext[] = [];
  const finish: Array<()=>void> = [];
  const respond = vi.fn(async () => {});
  const stop = vi.fn(async () => {});
  const connect = () => new DevelopmentChat({stateDir:join(root,'state'), binding, agentPaths:{codex:'/usr/bin/true',opencode:'/missing'},
    loadEnvironment:async () => ({PATH:'/usr/bin:/bin',HOME:root,PI_CODING_AGENT_DIR:join(root,'pi-agent'),CODEX_HOME:codexHome,OPENCODE_DATA_DIR:opencodeDataDir}),
    assertAuthorized:options.assertAuthorized,native:context=>{
      contexts.push(context);
      return {run:async()=>{await new Promise<void>(resolve=>{
        finish.push(resolve);
        context.signal.addEventListener('abort',()=>resolve(),{once:true});
      });},respond,stop};
    }});
  const chat = connect();
  const start = {action:'chat_turn_start',turn_id:randomUUID(),chat_id:randomUUID(),path,agent:'codex',text:'Hello'} as const;
  return {root,path,alternate,chat,start,connect,contexts,respond,stop,finish,binding,codexHome,opencodeDataDir};
}

test('stages the message durably without executing it, then dispatches by reference',async()=>{
  const f=await fixture();
  let reopened:DevelopmentChat|undefined;
  try {
    const {action:_,text,...reference}=f.start;
    expect(await f.chat.handle({action:'chat_turn_prepare',...reference,text})).toEqual({prepared:true});
    expect(f.contexts).toHaveLength(0);
    await f.chat.close();
    reopened=f.connect();
    await expect(reopened.handle({action:'chat_turn_prepare',...reference,text:'changed'})).rejects.toThrow('different input');
    await reopened.handle({action:'chat_turn_dispatch',...reference});
    await expect.poll(()=>f.contexts[0]?.prompt).toBe(text);
    f.contexts[0]!.output('stdout','worker-only output');
    expect(await reopened.handle({action:'chat_turn_output',turn_id:reference.turn_id,after:0})).toMatchObject({chunks:[{text:'worker-only output'}]});
    expect(await reopened.handle({action:'chat_turn_content',chat_id:reference.chat_id,turn_ids:[reference.turn_id]})).toMatchObject({items:[{id:reference.turn_id,text,output_sequence:1}]});
    await expect(reopened.handle({action:'chat_content_delete',chat_id:reference.chat_id})).rejects.toThrow('still active');
    f.contexts[0]!.publish({status:'completed',reply:'worker-only reply'});
    f.finish[0]!();
    await expect.poll(()=>reopened!.handle({action:'chat_turn_read',turn_id:reference.turn_id})).toMatchObject({turn:{status:'completed'}});
    expect(await reopened.handle({action:'chat_content_delete',chat_id:reference.chat_id})).toEqual({deleted:true});
    expect(await reopened.handle({action:'chat_turn_content',chat_id:reference.chat_id,turn_ids:[reference.turn_id]})).toEqual({items:[]});
    await expect(reopened.handle({action:'chat_turn_prepare',...reference,text})).rejects.toThrow('deleted');
  } finally {await (reopened??f.chat).close();await rm(f.root,{recursive:true,force:true});}
});

async function nativeSessions(f:Awaited<ReturnType<typeof fixture>>) {
  await Promise.all([mkdir(f.codexHome),mkdir(f.opencodeDataDir)]);
  const rollout=join(f.codexHome,'rollout.jsonl');
  const record=(role:string,text:string)=>JSON.stringify({type:'response_item',timestamp:'2026-01-02T03:04:05.000Z',
    payload:{type:'message',role,content:[{type:role==='assistant'?'output_text':'input_text',text}]}});
  await writeFile(rollout,[record('developer','Internal instructions'),record('user','Earlier question'),record('assistant','Earlier answer')].join('\n'));
  const codex=new Database(join(f.codexHome,'state_1.sqlite'));
  try {
    codex.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, cwd TEXT, title TEXT, created_at INTEGER, updated_at INTEGER, rollout_path TEXT, archived INTEGER, source TEXT)');
    const insert=codex.prepare('INSERT INTO threads VALUES (?,?,?,10,?,?,?,?)');
    insert.run('saved-codex',f.path,'Saved Codex',20,rollout,0,'cli');
    insert.run('child-codex',f.path,'Child Codex',30,rollout,0,'{"subagent":"review"}');
    insert.run('archived-codex',f.path,'Archived Codex',30,rollout,1,'cli');
    insert.run('linked-codex',join(f.root,'link'),'Linked Codex',30,rollout,0,'cli');
    insert.run('outside-codex',`${f.root}-outside`,'Outside Codex',30,rollout,0,'cli');
  } finally {codex.close();}
  await symlink(f.path,join(f.root,'link'));
  const opencode=new Database(join(f.opencodeDataDir,'opencode.db'));
  try {
    opencode.exec(`CREATE TABLE session(id TEXT PRIMARY KEY, directory TEXT, title TEXT, slug TEXT, version TEXT, permission TEXT,
      time_created INTEGER, time_updated INTEGER, time_archived INTEGER);
      CREATE TABLE message(id TEXT, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
      CREATE TABLE part(id TEXT, message_id TEXT, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT)`);
    const insert=opencode.prepare('INSERT INTO session VALUES (?,?,?,\'slug\',\'1.19.4\',\'[{"permission":"*","pattern":"*","action":"allow"}]\',10000,18000,NULL)');
    insert.run('ses_saved',f.path,'Saved OpenCode');
    insert.run('ses_foreign',f.alternate,'Foreign OpenCode');
    const addMessage=opencode.prepare('INSERT INTO message VALUES (?,?,18000,18000,?)');
    addMessage.run('msg_saved','ses_saved','{"role":"assistant"}');
    addMessage.run('msg_foreign','ses_foreign','{"role":"assistant"}');
    const addPart=opencode.prepare('INSERT INTO part VALUES (?,?,?,18000,18000,?)');
    addPart.run('prt_saved','msg_saved','ses_saved','{"type":"text","text":"OpenCode answer"}');
    addPart.run('prt_foreign','msg_foreign','ses_foreign','{"type":"text","text":"Foreign answer"}');
  } finally {opencode.close();}
}

test('lists saved native sessions and reads authorized history without starting an Agent',async()=>{
  const f=await fixture();
  const {chat,path,contexts}=f;
  try {
    await nativeSessions(f);
    expect(await chat.handle({action:'chat_saved_catalog'})).toEqual({sessions:[
      {id:'saved-codex',agent:'codex',cwd:path,title:'Saved Codex',created_at:10000,updated_at:20000},
      {id:'ses_foreign',agent:'opencode',cwd:f.alternate,title:'Foreign OpenCode',created_at:10000,updated_at:18000},
      {id:'ses_saved',agent:'opencode',cwd:path,title:'Saved OpenCode',created_at:10000,updated_at:18000},
    ],truncated:false});
    const codex={action:'chat_saved_history',path,agent:'codex',native_session_id:'saved-codex'};
    expect(await chat.handle(codex)).toEqual({messages:[
      {id:expect.stringMatching(/^rollout-\d+$/),role:'user',text:'Earlier question',timestamp:1767323045000},
      {id:expect.stringMatching(/^rollout-\d+$/),role:'assistant',text:'Earlier answer',timestamp:1767323045000},
    ],truncated:false});
    expect(await chat.handle({...codex,agent:'opencode',native_session_id:'ses_saved'})).toEqual({messages:[
      {id:'msg_saved',role:'assistant',text:'OpenCode answer',timestamp:18000},
    ],truncated:false});
    for (const patch of [{path:f.alternate},{path:`${path}/.`},{path:join(f.root,'link')},{path:`${f.root}-outside`},
      {agent:'opencode'},{native_session_id:'child-codex'},{native_session_id:'archived-codex'}]) {
      await expect(chat.handle({...codex,...patch})).rejects.toThrow();
    }
    expect(contexts).toHaveLength(0);
  } finally {await chat.close();await rm(f.root,{recursive:true,force:true});}
});

test('adopts an indexed native session once across separate journal connections',async()=>{
  const f=await fixture();
  const {chat,start,contexts}=f;
  const other=f.connect();
  try {
    await nativeSessions(f);
    const saved={...start,native_session_id:'saved-codex'};
    for (const patch of [{path:f.alternate},{agent:'opencode'},{native_session_id:'missing'},{native_session_id:'child-codex'}]) {
      await expect(chat.handle({...saved,...patch})).rejects.toThrow(/session/i);
    }
    const competing={...saved,chat_id:randomUUID(),turn_id:randomUUID()};
    const results=await Promise.allSettled([chat.handle(saved),other.handle(competing)]);
    const winners=results.flatMap((result,index)=>result.status==='fulfilled'?[{result,command:[saved,competing][index]}]:[]);
    expect(winners).toHaveLength(1);
    expect(winners[0].result.value).toMatchObject({turn:{native_session_id:'saved-codex'}});
    await expect.poll(()=>contexts.map(context=>context.nativeSessionId)).toEqual(['saved-codex']);
    expect(await chat.handle(winners[0].command)).toEqual(winners[0].result.value);
    await expect(chat.handle({...winners[0].command,native_session_id:'other'})).rejects.toThrow('different input');
    expect(await chat.handle({action:'chat_saved_catalog'})).toMatchObject({sessions:[{id:'saved-codex'},{id:'ses_foreign'},{id:'ses_saved'}]});
  } finally {await Promise.all([chat.close(),other.close()]);await rm(f.root,{recursive:true,force:true});}
});

test('includes managed sessions in the bounded native catalog',async()=>{
  const f=await fixture();
  try {
    await nativeSessions(f);
    await f.chat.handle({...f.start,native_session_id:'saved-codex'});
    const db=new Database(join(f.codexHome,'state_1.sqlite'));
    try {
      db.prepare("UPDATE threads SET updated_at=99999 WHERE id='saved-codex'").run();
      const insert=db.prepare("INSERT INTO threads VALUES (?,?,?,10,?,'missing-rollout.jsonl',0,'cli')");
      for (let index=0;index<99;index++) insert.run(`legacy-${index}`,f.path,`Legacy ${index}`,30+index);
      const catalog=await f.chat.handle({action:'chat_saved_catalog'});
      if (!('sessions' in catalog)) throw Error('Expected a native session catalog');
      expect(catalog.truncated).toBe(true);
      expect(catalog.sessions).toHaveLength(100);
      expect(catalog.sessions[0].id).toBe('saved-codex');
      expect(catalog.sessions[1].id).toBe('legacy-98');
    } finally {db.close();}
  } finally {await f.chat.close();await rm(f.root,{recursive:true,force:true});}
});

test('rechecks authorization after reading the saved transcript',async()=>{
  let release!:()=>void,entered!:()=>void;
  const ready=new Promise<void>(resolve=>{entered=resolve;});
  const wait=new Promise<void>(resolve=>{release=resolve;});
  let authorized=true;
  const f=await fixture({assertAuthorized:()=>{if(!authorized)throw Error('revoked');}});
  const original=DevelopmentAgentSessions.prototype.savedHistory;
  const read=vi.spyOn(DevelopmentAgentSessions.prototype,'savedHistory').mockImplementation(async function(this:DevelopmentAgentSessions,...args){
    const history=await original.apply(this,args);
    entered();
    await wait;
    return history;
  });
  try {
    await nativeSessions(f);
    const request=f.chat.handle({action:'chat_saved_history',path:f.path,agent:'codex',native_session_id:'saved-codex'});
    const rejected=expect(request).rejects.toThrow(/no longer authorized/);
    await Promise.race([ready,rejected]);
    authorized=false;
    release();
    await rejected;
  } finally {release();read.mockRestore();await f.chat.close();await rm(f.root,{recursive:true,force:true});}
});

test('imports only the verified OpenCode conversation into its private database under chat permissions',async()=>{
  const f=await fixture();
  const target=join(f.root,'private-opencode.db');
  const db=new Database(target);
  try {
    await nativeSessions(f);
    db.exec(`CREATE TABLE project (id TEXT PRIMARY KEY); INSERT INTO project VALUES ('scoped-project');
      CREATE TABLE session(id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES project(id), directory TEXT, title TEXT,
        slug TEXT, version TEXT, permission TEXT, time_created INTEGER, time_updated INTEGER);
      CREATE TABLE message(id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES session(id), time_created INTEGER, time_updated INTEGER, data TEXT);
      CREATE TABLE part(id TEXT PRIMARY KEY, message_id TEXT NOT NULL REFERENCES message(id), session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT)`);
    const store=new DevelopmentAgentSessions({opencodeDataDir:f.opencodeDataDir});
    const permission=JSON.stringify([{permission:'*',pattern:'*',action:'ask'}]);
    expect(()=>store.restoreOpenCodeSession(f.path,'ses_foreign',target,'scoped-project',permission)).toThrow(/unavailable/);
    store.restoreOpenCodeSession(f.path,'ses_saved',target,'scoped-project',permission);
    store.restoreOpenCodeSession(f.path,'ses_saved',target,'scoped-project',permission);
    expect(db.prepare('SELECT id,project_id,directory,permission FROM session').all()).toEqual([
      {id:'ses_saved',project_id:'scoped-project',directory:f.path,permission},
    ]);
    expect(db.prepare('SELECT id FROM message').all()).toEqual([{id:'msg_saved'}]);
    expect(db.prepare('SELECT id FROM part').all()).toEqual([{id:'prt_saved'}]);
    const original=new Database(join(f.opencodeDataDir,'opencode.db'),{readonly:true});
    try {expect(original.prepare("SELECT permission FROM session WHERE id='ses_saved'").get()).toEqual({permission:expect.stringContaining('allow')});}
    finally {original.close();}
  } finally {db.close();await f.chat.close();await rm(f.root,{recursive:true,force:true});}
});

test('checks a project by its canonical path and keeps private state out of chat', async () => {
  const {root,path,chat}=await fixture();
  try {
    const link=join(root,'link');
    await symlink(path,link);
    await expect(chat.handle({action:'chat_project_check',path:`${path}/.`})).resolves.toEqual({path,agents:['codex']});
    await expect(chat.handle({action:'chat_project_check',path:link})).resolves.toEqual({path,agents:['codex']});
    await expect(chat.handle({action:'chat_project_check',path:root})).resolves.toMatchObject({path:root});
    await expect(chat.handle({action:'chat_project_check',path:join(root,'state')})).rejects.toThrow(/Worker state/);
  } finally {await chat.close();await rm(root,{recursive:true,force:true});}
});

test('marks an admitted turn unknown after a Worker process exits and never resubmits that ID', async () => {
  const {root,chat,start,contexts,binding}=await fixture();
  try {
    const journal=new URL('../../src/development/chat-journal.ts',import.meta.url).href;
    const script=`import {ChatJournal} from ${JSON.stringify(journal)};
      const journal=new ChatJournal(${JSON.stringify(join(root,'state'))},${JSON.stringify(binding)});
      journal.admit(${JSON.stringify(start)});
      process.exit(0);`;
    await promisify(execFile)(process.execPath,['--import','tsx','--input-type=module','--eval',script]);
    const observed=await chat.handle({action:'chat_turn_read',turn_id:start.turn_id});
    expect(observed).toMatchObject({turn:{status:'unknown'}});
    expect(await chat.handle(start)).toEqual(observed);
    expect(contexts).toHaveLength(0);
  } finally {await chat.close();await rm(root,{recursive:true,force:true});}
});

test('admits an identical turn once and pins resumption to its own thread', async () => {
  const {root,chat,start,connect,contexts,finish}=await fixture();
  let reopened:DevelopmentChat|undefined;
  try {
    const [a,b]=await Promise.all([chat.handle(start),chat.handle(start)]);
    expect(a).toEqual(b);
    await expect.poll(()=>contexts.length).toBe(1);
    await expect(chat.handle({...start,text:'changed'})).rejects.toThrow('different');
    await expect(chat.handle({...start,turn_id:randomUUID()})).rejects.toThrow('already has');
    contexts[0].publish({native_session_id:'native-session',reply:'Hello back',status:'completed'});
    finish[0]();
    await expect.poll(async()=>await chat.handle({action:'chat_turn_read',turn_id:start.turn_id})).toMatchObject({turn:{status:'completed'}});
    await chat.close();
    reopened=connect();
    expect(await reopened.handle(start)).toMatchObject({turn:{status:'completed',reply:'Hello back'}});
    expect(contexts).toHaveLength(1);
    await expect(reopened.handle({...start,turn_id:randomUUID(),native_session_id:'foreign-session'})).rejects.toThrow('session');
    await reopened.handle({...start,turn_id:randomUUID(),native_session_id:'native-session'});
    await expect.poll(()=>contexts[1]?.nativeSessionId).toBe('native-session');
  } finally {await reopened?.close();await chat.close();await rm(root,{recursive:true,force:true});}
});

test('records an early cancellation before a delayed or replayed start', async () => {
  const {root,chat,start,connect,contexts}=await fixture();
  let reopened:DevelopmentChat|undefined;
  try {
    const cancel={action:'chat_turn_cancel',turn_id:start.turn_id};
    expect(await chat.handle(cancel)).toMatchObject({turn:{status:'cancelled'}});
    await chat.close();
    reopened=connect();
    expect(await reopened.handle(start)).toMatchObject({turn:{status:'cancelled'}});
    expect(await reopened.handle(cancel)).toMatchObject({turn:{status:'cancelled'}});
    expect(contexts).toHaveLength(0);
  } finally {await reopened?.close();await chat.close();await rm(root,{recursive:true,force:true});}
});

test('captures exact native-attributed artifact bytes and rejects foreign paths and links', async () => {
  const {root,path,chat,start,connect,contexts,finish}=await fixture();
  let reopened:DevelopmentChat|undefined;
  try {
    await chat.handle(start);
    await expect.poll(()=>contexts.length).toBe(1);
    const deliverable=join(path,'notes.md'),foreign=join(root,'foreign.txt');
    await writeFile(deliverable,'generated notes');
    await writeFile(foreign,'outside project');
    await symlink(foreign,join(path,'symlink.txt'));
    await link(foreign,join(path,'hardlink.txt'));
    for (const candidate of [deliverable,'../foreign.txt','symlink.txt','hardlink.txt',foreign]) contexts[0].artifact(candidate);
    contexts[0].publish({status:'completed'});
    finish[0]();
    const files=[{path:'notes.md',name:'notes.md',size_bytes:15}];
    await expect.poll(async()=>await chat.handle({action:'chat_turn_read',turn_id:start.turn_id})).toMatchObject({turn:{files}});
    await chat.close();
    await writeFile(deliverable,'edited after the native result');
    reopened=connect();
    const read={action:'chat_turn_file',turn_id:start.turn_id,path:'notes.md'};
    expect(await reopened.handle(read)).toEqual({file:{...files[0],content_base64:Buffer.from('generated notes').toString('base64')}});
    await expect(reopened.handle({...read,path:'symlink.txt'})).rejects.toThrow('unavailable');
    await expect(reopened.handle({...read,turn_id:randomUUID()})).rejects.toThrow('unavailable');
    await expect(reopened.handle({...read,path:'../foreign.txt'})).rejects.toThrow('Invalid');
  } finally {await reopened?.close();await chat.close();await rm(root,{recursive:true,force:true});}
});

test('publishes an interaction, consumes a retried response once, and cancels the native turn', async () => {
  const {root,chat,start,contexts,respond,stop}=await fixture();
  try {
    await chat.handle(start);
    await expect.poll(()=>contexts.length).toBe(1);
    const interaction={id:'permit-one',kind:'approval',prompt:'Run tests?',decisions:['allow_once','deny','cancel']} as const;
    contexts[0].interaction({...interaction,decisions:[...interaction.decisions]});
    expect(await chat.handle({action:'chat_turn_read',turn_id:start.turn_id})).toMatchObject({turn:{status:'waiting',interaction}});
    const response={action:'chat_turn_respond',turn_id:start.turn_id,request_id:randomUUID(),interaction_id:interaction.id,
      response:{kind:'approval',decision:'allow_once'}};
    await Promise.all([chat.handle(response),chat.handle(response)]);
    expect(respond).toHaveBeenCalledTimes(1);
    expect(await chat.handle({action:'chat_turn_cancel',turn_id:start.turn_id})).toMatchObject({turn:{status:'cancelled'}});
    expect(stop).toHaveBeenCalledTimes(1);
  } finally {await chat.close();await rm(root,{recursive:true,force:true});}
});

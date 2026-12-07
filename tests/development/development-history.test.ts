import Database from 'better-sqlite3';
import { afterEach, expect, test } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { developmentResultSchema } from '../../src/protocol/index.js';
import { DevelopmentAgentSessions } from '../../src/development/agent-sessions.js';
import { DevelopmentService } from '../../src/development/service.js';

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'luoshu-history-'));
  roots.push(root);
  const codexHome = join(root, '.codex'), opencodeDataDir = join(root, 'opencode');
  await mkdir(codexHome); await mkdir(opencodeDataDir);
  const rollout = join(codexHome, 'rollout.jsonl');
  const db = new Database(join(codexHome, 'state_1.sqlite'));
  db.exec('CREATE TABLE threads (id TEXT, cwd TEXT, rollout_path TEXT, archived INTEGER)');
  db.prepare('INSERT INTO threads VALUES (?, ?, ?, ?)').run('native-1', root, rollout, 0);
  db.close();
  return { root, codexHome, opencodeDataDir, rollout, sessions: new DevelopmentAgentSessions({ codexHome, opencodeDataDir }) };
}
const message = (role: string, text: string) => JSON.stringify({ type: 'response_item', payload: { type: 'message', role, content: [{ type: role === 'assistant' ? 'output_text' : 'input_text', text }] } });

test('reads saved Codex conversation without tools, internal instructions, or duplicate events', async () => {
  const { root, rollout, sessions } = await fixture();
  await writeFile(rollout, [
    message('developer', 'private instructions'), message('user', '之前的请求'),
    JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: '之前的请求' } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'function_call_output', output: 'tool result' } }),
    message('assistant', '之前的回复'), '{unfinished',
  ].join('\n'));
  const result = await sessions.history('codex', root, 'native-1');
  expect(result).toMatchObject({action:'history',engine_session_id:'native-1',from:0,messages:[{role:'user',text:'之前的请求'},{role:'assistant',text:'之前的回复'}],truncated:false});
  expect(developmentResultSchema.safeParse(result).success).toBe(true);
  await expect(sessions.history('codex', '/other', 'native-1')).rejects.toThrow(/session/i);
  await expect(sessions.history('codex', root, 'missing')).rejects.toThrow(/session/i);
});

test('reads paginated Codex messages with roles and returns only the changed suffix', async () => {
  const {root,codexHome,opencodeDataDir}=await fixture();
  const db=new Database(join(codexHome,'thread_history_1.sqlite'));
  db.exec('CREATE TABLE thread_items (thread_id TEXT, item_id TEXT, item_type TEXT, rollout_ordinal INTEGER, created_at_ms INTEGER, item_json TEXT)');
  const item=db.prepare('INSERT INTO thread_items VALUES (?, ?, ?, ?, ?, ?)');
  const service=new DevelopmentService({codexHome,opencodeDataDir});
  const command={action:'history',path:root,agent:'codex',engine_session_id:'native-1'};
  try {
    item.run('native-1','u1','userMessage',1,1000,JSON.stringify({type:'userMessage',content:[{type:'text',text:'示例\n\nCodex\n这里仍是用户正文'}]}));
    item.run('other','private','agentMessage',2,1001,JSON.stringify({type:'agentMessage',text:'另一个会话'}));
    const first=await service.handle(command);
    expect(first).toMatchObject({from:0,messages:[{id:'u1',role:'user',timestamp:1000,text:'示例\n\nCodex\n这里仍是用户正文'}]});
    if(first.action!=='history')throw Error('Expected history');
    item.run('native-1','a1','agentMessage',3,1002,JSON.stringify({type:'agentMessage',text:'|结果|状态|\n|---|---|\n|表格|完成|'}));
    const second=await service.handle({...command,cursor:{count:1,revision:first.revision,prefix:first.prefix}});
    expect(second).toMatchObject({from:1,messages:[{id:'a1',role:'assistant',timestamp:1002,text:expect.stringContaining('|表格|完成|')}]});
    expect(developmentResultSchema.safeParse(second).success).toBe(true);
    if(second.action!=='history')throw Error('Expected history');
    const cursor={count:2,revision:second.revision,prefix:second.prefix};
    await expect(service.handle({...command,cursor})).resolves.toMatchObject({from:2,messages:[]});
    db.prepare('UPDATE thread_items SET item_json=? WHERE thread_id=? AND item_id=?')
      .run(JSON.stringify({type:'agentMessage',text:'更新后的回答'}),'native-1','a1');
    await expect(service.handle({...command,cursor})).resolves.toMatchObject({from:1,messages:[{id:'a1',text:'更新后的回答'}]});
  } finally {db.close();}
});

test('reads OpenCode text parts in conversation order and scopes them to the saved session directory', async () => {
  const { root, opencodeDataDir, sessions } = await fixture();
  const db = new Database(join(opencodeDataDir, 'opencode.db'));
  db.exec('CREATE TABLE session (id TEXT, directory TEXT, time_archived INTEGER); CREATE TABLE message (id TEXT, session_id TEXT, time_created INTEGER, data TEXT); CREATE TABLE part (id TEXT, message_id TEXT, session_id TEXT, time_created INTEGER, data TEXT)');
  db.prepare('INSERT INTO session VALUES (?, ?, NULL)').run('ses-1', root);
  db.prepare('INSERT INTO message VALUES (?, ?, ?, ?)').run('m1', 'ses-1', 1, JSON.stringify({ role: 'user' }));
  db.prepare('INSERT INTO message VALUES (?, ?, ?, ?)').run('m2', 'ses-1', 2, JSON.stringify({ role: 'assistant' }));
  const part = db.prepare('INSERT INTO part VALUES (?, ?, ?, ?, ?)');
  part.run('p2', 'm2', 'ses-1', 2, JSON.stringify({ type: 'text', text: 'OpenCode 回复' }));
  part.run('p1', 'm1', 'ses-1', 1, JSON.stringify({ type: 'text', text: '检查改动' }));
  part.run('p3', 'm2', 'ses-1', 3, JSON.stringify({ type: 'reasoning', text: 'hidden reasoning' }));
  db.close();
  expect(await sessions.history('opencode', root, 'ses-1')).toMatchObject({action:'history',engine_session_id:'ses-1',from:0,messages:[{id:'m1',role:'user',text:'检查改动'},{id:'m2',role:'assistant',text:'OpenCode 回复'}],truncated:false});
  await expect(sessions.history('opencode', '/other', 'ses-1')).rejects.toThrow(/session/i);
});

test('keeps the same text from a separate native turn when hiding mirrored Luoshu messages', async()=>{
  const {root,rollout,sessions}=await fixture();
  const marker=(id:string)=>JSON.stringify({type:'turn_context',payload:{turn_id:id}});
  await writeFile(rollout,[marker('luoshu'),message('user','重复的问题'),message('assistant','处理中'),message('assistant','重复的回复'),
    marker('native'),message('user','重复的问题'),message('assistant','重复的回复')].join('\n'));
  const history=await sessions.savedHistory('codex',root,'native-1',new Map([['luoshu',{text:'重复的问题',reply:'重复的回复'}]]));
  expect(history.messages.map(item=>[item.text,item.native_turn_id])).toEqual([['处理中','luoshu'],['重复的问题',undefined],['重复的回复',undefined]]);
  expect(history.messages.every(item=>Number(item.id.slice('rollout-'.length))>0)).toBe(true);
});

test('bounds history while retaining the latest reply and removing terminal escape controls', async () => {
  const { root, rollout, sessions } = await fixture();
  await writeFile(rollout, [message('user', '早'.repeat(300_000)), message('assistant', '最新回复\x1b[2J\x1b]52;c;clipboard\x07')].join('\n'));
  const result = await sessions.history('codex', root, 'native-1');
  expect(result.truncated).toBe(true);
  const text=result.messages.map(message=>message.text).join('');
  expect(text.length).toBeLessThanOrEqual(256 * 1024);
  expect(text).toContain('最新回复');
  expect(text).not.toContain('\x1b');
  expect(text).not.toContain('clipboard');
  expect(developmentResultSchema.safeParse(result).success).toBe(true);
});

test('history commands verify the saved project without consuming a development slot', async () => {
  const { root, codexHome, opencodeDataDir, rollout } = await fixture();
  await writeFile(rollout, message('assistant', '已保存的回复'));
  const service = new DevelopmentService({ codexHome, opencodeDataDir, maxSessions: 0 });
  await expect(service.handle({ action: 'history', agent: 'codex', path: root, engine_session_id: 'native-1' })).resolves.toMatchObject({messages:[{role:'assistant',text:'已保存的回复'}]});
  expect(service.active()).toBe(0);
  await expect(service.handle({ action: 'history', agent: 'codex', path: codexHome, engine_session_id: 'native-1' })).rejects.toThrow(/session/i);
});

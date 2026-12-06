import { expect, test } from 'vitest';
import * as protocol from '../../src/protocol/index.js';

const open = { action: 'open', session_id: 'session_1', agent: 'codex', cwd: '/tmp/project', mode: 'resume', engine_session_id: 'saved_1', cols: 100, rows: 30 };
const sessions = { action: 'sessions', path: '/tmp/project' };
const activeSessions = { action: 'active_sessions' };

test('exports a strict development command contract with no arbitrary startup fields', () => {
  expect(protocol).toHaveProperty('developmentCommandSchema');
  expect(protocol.developmentCommandSchema.parse(open)).toEqual(open);
  expect(protocol.developmentCommandSchema.safeParse({ ...open, mode: 'new' }).success).toBe(false);
  expect(protocol.developmentCommandSchema.safeParse({ ...open, engine_session_id: undefined }).success).toBe(false);
  for (const forbidden of ['argv', 'env', 'command', 'executable']) {
    expect(protocol.developmentCommandSchema.safeParse({ ...open, [forbidden]: 'sh' }).success).toBe(false);
  }
  expect(protocol.developmentCommandSchema.safeParse({ ...open, cols: 0 }).success).toBe(false);
  expect(protocol.developmentCommandSchema.safeParse({ action: 'read', session_id: 's', after: -1 }).success).toBe(false);
  for(const action of ['git_status','git_diff','git_branch','git_commit','run_check'])expect(protocol.developmentCommandSchema.safeParse({action,path:'/tmp/project'}).success).toBe(false);
});

test('Engine transport rejects native development command and response envelopes', () => {
  const request = { type: 'development_request', request_id: 'r1', command: open };
  expect(protocol.serverMessageSchema.safeParse(request).success).toBe(false);
  const response = { type: 'development_response', request_id: 'r1', result: { action: 'list', path: '/tmp', entries: [], truncated: false } };
  expect(protocol.workerMessageSchema.safeParse(response).success).toBe(false);
  expect(protocol.workerMessageSchema.safeParse({ ...response, error: 'bad' }).success).toBe(false);
  expect(protocol.workerMessageSchema.safeParse({ type: 'development_response', request_id: 'r1', error: 'bad' }).success).toBe(false);
  expect(protocol.workerMessageSchema.safeParse({ ...response, result: { ...response.result, extra: true } }).success).toBe(false);
});

test('validates bounded directory session summaries without output data', () => {
  const summary = { id: 'session_1', agent: 'codex', cwd: '/tmp/project', title: 'Fix the build', created_at: 100, updated_at: 200 };
  const result = { action: 'sessions', path: '/tmp/project', sessions: [summary], truncated: false };
  expect(protocol.developmentCommandSchema.safeParse(sessions).success).toBe(true);
  expect(protocol.developmentResultSchema.safeParse(result).success).toBe(true);
  for (const change of [
    { ...sessions, path: '' },
    { ...sessions, output: 'secret transcript' },
    { ...result, sessions: [{ ...summary, output: 'secret transcript' }] },
    { ...result, sessions: Array.from({ length: 101 }, () => summary) },
    { ...result, sessions: [{ ...summary, created_at: -1 }] },
  ]) expect(protocol.developmentCommandSchema.safeParse(change).success || protocol.developmentResultSchema.safeParse(change).success).toBe(false);
});

test('validates bounded active development sessions without transcript data', () => {
  const summary = { id: 'runtime_1', agent: 'codex', cwd: '/tmp/project', title: 'Fix the build', created_at: 100, updated_at: 200, status: 'running' };
  const result = { action: 'active_sessions', sessions: [summary], truncated: false };
  expect(protocol.developmentCommandSchema.safeParse(activeSessions).success).toBe(true);
  expect(protocol.developmentResultSchema.safeParse(result).success).toBe(true);
  for (const change of [
    { ...activeSessions, output: 'secret transcript' },
    { ...result, sessions: [{ ...summary, output: 'secret transcript' }] },
    { ...result, sessions: Array.from({ length: 101 }, () => summary) },
    { ...result, sessions: [{ ...summary, status: 'saved' }] },
  ]) expect(protocol.developmentCommandSchema.safeParse(change).success || protocol.developmentResultSchema.safeParse(change).success).toBe(false);
});

test('owner-native HTTP history contracts remain valid without Engine envelopes', () => {
  const command = { action: 'history', path: '/tmp/project', agent: 'codex', engine_session_id: 'native-1' };
  const cursor = {revision:'a'.repeat(64),prefix:'b'.repeat(64)};
  const result = { action:'history',engine_session_id:'native-1',from:0,...cursor,messages:[{id:'m1',role:'user',text:'之前的请求'}],truncated:false };
  expect(protocol.developmentCommandSchema.safeParse({action:'history',path:command.path,agent:command.agent,process_id:'terminal',cursor:{...cursor,count:1}}).success).toBe(true);
  expect(protocol.developmentCommandSchema.safeParse(command).success).toBe(true);
  expect(protocol.serverMessageSchema.safeParse({ type: 'development_request', request_id: 'r1', command }).success).toBe(false);
  expect(protocol.developmentResultSchema.safeParse(result).success).toBe(true);
  expect(protocol.workerMessageSchema.safeParse({ type: 'development_response', request_id: 'r1', result }).success).toBe(false);
  for (const invalid of [
    { ...command, path: '' }, { ...command, agent: 'shell' }, { ...command, engine_session_id: '../rollout.jsonl' },
    { ...command, rollout_path: '/tmp/rollout.jsonl' }, { ...command, process_id:'terminal' },
  ]) expect(protocol.developmentCommandSchema.safeParse(invalid).success).toBe(false);
  expect(protocol.developmentResultSchema.safeParse({ ...result, messages:[{id:'m1',role:'user',text:'x'.repeat(256 * 1024 + 1)}] }).success).toBe(false);
});

test('Engine transport rejects native terminal output envelopes', () => {
  const output = { type: 'development_output', session_id: 'session_1', sequence: 1, data: '中文\n', session: { id: 'session_1', agent: 'codex', cwd: '/tmp/project', mode: 'resume', engine_session_id:'saved_1', status: 'running' } };
  expect(protocol.workerMessageSchema.safeParse(output).success).toBe(false);
  expect(protocol.workerMessageSchema.safeParse({ ...output, sequence: 0 }).success).toBe(false);
  expect(protocol.workerMessageSchema.safeParse({ ...output, data: 'x'.repeat(512 * 1024 + 1) }).success).toBe(false);
  expect(protocol.workerMessageSchema.safeParse({ ...output, extra: true }).success).toBe(false);
});

test('v12 rejects the retired independent configuration write paths',()=>{
 for(const command of [{action:'roots'},{action:'roots_state'},{action:'roots_update',roots:[],revision:'11111111-1111-4111-8111-111111111111'}, {action:'codex_settings_update',mode:'danger-full-access',expected_revision:'r'}]) expect(protocol.developmentCommandSchema.safeParse(command).success).toBe(false);
 expect(protocol.serverMessageSchema.safeParse({type:'worker_config_read',request_id:'old'}).success).toBe(false);
});

test('v12 configuration separates desired and actual applied revisions',()=>{
 const config={name:'专用 Codex',capacity:4,agent_paths:{codex:'/opt/codex'},maintenance_roots:[],codex_sandbox:'danger-full-access'};
 const request={type:'device_configuration_request',request_id:'config_1',device_id:'device',connection_generation:2,expected_revision:'original',desired_revision:'next',config};
 expect(protocol.serverMessageSchema.safeParse(request).success).toBe(true);
 const state={desired_revision:'next',applied_revision:'next',desired:config,applied:config,status:'applied',error:null};
 expect(protocol.deviceConfigurationStateSchema.safeParse(state).success).toBe(true);
 for(const change of [{applied_revision:null},{applied:null},{applied_revision:'previous'},{applied:{...config,capacity:1}}])expect(protocol.deviceConfigurationStateSchema.safeParse({...state,...change}).success).toBe(false);
 for(const field of ['owner_id','url','private_key','state_dir','development_roots','development_policy']) expect(protocol.serverMessageSchema.safeParse({...request,config:{...config,[field]:'secret'}}).success).toBe(false);
});

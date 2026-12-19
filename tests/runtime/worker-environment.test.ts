import { mkdtemp, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import {agentEnvironmentPath, buildEnvironmentReport, loadWorkerConfig, resolveAgentPaths} from '../../src/runtime/environment.js';
import {saveWorkerConfig} from '../helpers/worker-config.js';

describe('worker environment and identity', () => {
  test('reports typed software, Agents and services without local authority flags', async () => {
    const report = await buildEnvironmentReport({
      probe: async (tool) => ({ git: 'git version 2.45.1', node: 'v22.4.0', codex: 'codex-cli 0.154.0' })[tool],
    });
    expect(report).toMatchObject({platform:{computer_version:expect.any(String)},protocol_version:15,report_revision:1});expect(report.agents).toEqual(expect.arrayContaining([{id:'codex',version:'0.154.0',detected:true}]));
    expect(report.software).toEqual(expect.arrayContaining([{id:'git',version:'2.45.1',detected:true},{id:'node',version:'22.4.0',detected:true}]));
    expect(JSON.stringify(report)).not.toContain('luoshu.');
  });

  test('does not claim Git or unavailable Agents and keeps unknown capability data out of reports', async () => {
    const report=await buildEnvironmentReport({probe:async tool=>({node:'v22.1.0',opencode:'opencode 1.2.3'} as Record<string,string>)[tool]});
    expect(report.software).toEqual(expect.arrayContaining([{id:'node',version:'22.1.0',detected:true},{id:'opencode',version:'1.2.3',detected:true}]));
    expect(report.agents).toEqual([{id:'codex',version:null,detected:false},{id:'opencode',version:'1.2.3',detected:true},{id:'pi',version:null,detected:false},{id:'claude_code',version:null,detected:false}]);
    expect(report.protocol_version).toBe(15);
  });

  test('reports the v15 direct assistant engine only after the native audit succeeds', async () => {
    const report = await buildEnvironmentReport({
      probe: async tool => ({codex: 'codex-cli 0.160.0'} as Record<string, string>)[tool],
      nativeAudit: async () => 'ready',
    });
    expect(report.assistant_engines).toEqual([{
      agent: 'codex', agent_version: '0.160.0', adapter_version: 1, status: 'ready', reason: null,
      features: ['session_resume','turn_status','turn_interrupt','interaction_response','structured_events','attachments','task_operations','delivery'],
    }]);
  });

  test('persists private identity and policy config with owner-only mode', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'luoshu-worker-'));
    const {identity} = await saveWorkerConfig(dir, { worker_id: 'worker_1', url: 'https://example.test', name: 'desk', capacity: 2 });
    expect((await stat(join(dir, 'config.json'))).mode & 0o777).toBe(0o600);
    expect(identity.publicKey).toContain('PUBLIC KEY');
    expect(await readFile(join(dir, 'config.json'), 'utf8')).toContain('PRIVATE KEY');
  });

  test('resolves detected Agents to absolute executable paths', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'luoshu-agent-paths-'));
    const bin = join(dir, 'bin');
    const { mkdir, writeFile } = await import('node:fs/promises');
    await mkdir(bin);
    for (const agent of ['codex', 'opencode']) await writeFile(join(bin, agent), '#!/bin/sh\nprintf "%s\\n" "1.2.3"\n', { mode: 0o700 });
    await writeFile(join(bin, 'claude'), '#!/bin/sh\necho 2.1.296\n', { mode: 0o700 });
    expect(await resolveAgentPaths({ envPath: bin, home: dir })).toEqual({ codex: join(bin, 'codex'), opencode: join(bin, 'opencode'), claude_code: join(bin, 'claude') });
  });

  test('refreshes configured paths when an installed Agent moved', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'luoshu-agent-refresh-'));
    const bin = join(dir, 'bin');
    const { mkdir, writeFile } = await import('node:fs/promises');
    await mkdir(bin);
    await writeFile(join(bin, 'codex'), '#!/bin/sh\nprintf "%s\\n" "1.2.3"\n', { mode: 0o700 });
    expect(await resolveAgentPaths({ agentPaths: { codex: '/old/node/codex' }, envPath: bin, home: dir, refreshMissing: true })).toEqual({ codex: join(bin, 'codex') });
  });

  test('adds Agent parent directories so script based Agents can find Node', () => {
    expect(agentEnvironmentPath({ codex: '/home/alice/.nvm/versions/node/v24/bin/codex' }, '/usr/bin:/bin')).toBe('/home/alice/.nvm/versions/node/v24/bin:/usr/bin:/bin');
  });
});

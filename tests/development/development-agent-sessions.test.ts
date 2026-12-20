import Database from 'better-sqlite3';
import { expect, test } from 'vitest';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DevelopmentAgentSessions } from '../../src/development/agent-sessions.js';

test('lists Codex sessions for the selected directory from the native state database', async () => {
  const root = await mkdtemp(join(tmpdir(), 'luoshu-codex-sessions-'));
  const codexHome = join(root, '.codex'); await mkdir(codexHome);
  const db = new Database(join(codexHome, 'state_1.sqlite'));
  db.exec('CREATE TABLE threads (id TEXT, cwd TEXT, title TEXT, first_user_message TEXT, created_at INTEGER, updated_at INTEGER, archived INTEGER)');
  db.prepare('INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?)').run('codex-1', '/workspace/project', 'Fix the build', 'Fix the build', 100, 200, 0);
  db.prepare('INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?)').run('codex-other', '/workspace/other', 'Other', 'Other', 300, 400, 0);
  db.prepare('INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?)').run('codex-archived', '/workspace/project', 'Archived', 'Archived', 500, 600, 1);
  db.close();

  const sessions = new DevelopmentAgentSessions({ codexHome });
  await expect(sessions.list('codex', '/workspace/project')).resolves.toMatchObject({
    action: 'sessions',
    path: '/workspace/project',
    sessions: [{ id: 'codex-1', agent: 'codex', cwd: '/workspace/project', title: 'Fix the build', created_at: 100000, updated_at: 200000 }],
    truncated: false,
  });
});

test('lists OpenCode sessions for the selected directory from the native database', async () => {
  const root = await mkdtemp(join(tmpdir(), 'luoshu-opencode-sessions-'));
  const opencodeDataDir = join(root, 'opencode'); await mkdir(opencodeDataDir);
  const db = new Database(join(opencodeDataDir, 'opencode.db'));
  db.exec('CREATE TABLE session (id TEXT, title TEXT, time_created INTEGER, time_updated INTEGER, time_archived INTEGER, directory TEXT)');
  db.prepare('INSERT INTO session VALUES (?, ?, ?, ?, ?, ?)').run('ses_project', 'Review changes', 100000, 200000, null, '/workspace/project');
  db.prepare('INSERT INTO session VALUES (?, ?, ?, ?, ?, ?)').run('ses_archived', 'Archived', 300000, 400000, 1, '/workspace/project');
  db.close();

  const sessions = new DevelopmentAgentSessions({ opencodeDataDir });
  await expect(sessions.list('opencode', '/workspace/project')).resolves.toMatchObject({
    action: 'sessions',
    path: '/workspace/project',
    sessions: [{ id: 'ses_project', agent: 'opencode', cwd: '/workspace/project', title: 'Review changes', created_at: 100000, updated_at: 200000 }],
    truncated: false,
  });
});

test('lists Pi sessions from the project-scoped JSONL store', async () => {
  const root = await mkdtemp(join(tmpdir(), 'luoshu-pi-sessions-'));
  const sessionDir = join(root, '.pi', 'agent', 'sessions', '--workspace-project--');
  await mkdir(sessionDir, { recursive: true });
  await writeFile(join(sessionDir, '2026-01-02T03-04-05-000Z_pi-1.jsonl'), [
    JSON.stringify({ type: 'session', version: 3, id: 'pi-1', timestamp: '2026-01-02T03:04:05.000Z', cwd: '/workspace/project' }),
    JSON.stringify({ type: 'message', id: 'u1', parentId: null, timestamp: '2026-01-02T03:04:06.000Z', message: { role: 'user', content: 'Fix the Pi session' } }),
    JSON.stringify({ type: 'session_info', id: 'i1', parentId: 'u1', timestamp: '2026-01-02T03:04:07.000Z', name: 'Pi repair' }),
  ].join('\n'));

  const sessions = new DevelopmentAgentSessions({ environment: { HOME: root } });
  await expect(sessions.list('pi', '/workspace/project')).resolves.toMatchObject({
    action: 'sessions',
    path: '/workspace/project',
    sessions: [{ id: 'pi-1', agent: 'pi', cwd: '/workspace/project', title: 'Pi repair', created_at: 1767323045000, updated_at: 1767323046000 }],
    truncated: false,
  });
});

test('reads the active Pi branch and validates resumption against its project', async () => {
  const root = await mkdtemp(join(tmpdir(), 'luoshu-pi-history-'));
  const sessionDir = join(root, '.pi', 'agent', 'sessions', '--workspace-project--');
  await mkdir(sessionDir, { recursive: true });
  const file = join(sessionDir, '2026-01-02T03-04-05-000Z_pi-1.jsonl');
  const entry = (id: string, parentId: string | null, role: string, content: string) => JSON.stringify({
    type: 'message', id, parentId, timestamp: '2026-01-02T03:04:06.000Z', message: { role, content },
  });
  await writeFile(file, [
    JSON.stringify({ type: 'session', version: 3, id: 'pi-1', timestamp: '2026-01-02T03:04:05.000Z', cwd: '/workspace/project' }),
    entry('u1', null, 'user', 'first'),
    entry('a1', 'u1', 'assistant', 'first answer'),
    entry('u2', 'u1', 'user', 'active question'),
    entry('a2', 'u2', 'assistant', 'active answer'),
  ].join('\n'));

  const sessions = new DevelopmentAgentSessions({ environment: { HOME: root } });
  await expect(sessions.hasSavedSession('pi', '/workspace/project', 'pi-1')).resolves.toBe(true);
  await expect(sessions.savedHistory('pi', '/workspace/project', 'pi-1')).resolves.toMatchObject({
    engine_session_id: 'pi-1',
    messages: [
      { id: 'u1', role: 'user', text: 'first' },
      { id: 'u2', role: 'user', text: 'active question' },
      { id: 'a2', role: 'assistant', text: 'active answer' },
    ],
  });
  await expect(sessions.hasSavedSession('pi', '/workspace/other', 'pi-1')).resolves.toBe(false);
  await expect(sessions.savedHistory('pi', '/workspace/other', 'pi-1')).rejects.toThrow(/session/i);
});

test('lists Claude Code sessions from the project JSONL store and reads the active branch', async () => {
  const root = await mkdtemp(join(tmpdir(), 'luoshu-claude-history-'));
  const projectDir = join(root, '.claude', 'projects', '-workspace-project');
  await mkdir(projectDir, { recursive: true });
  const sessionId = '11111111-1111-4111-8111-111111111111';
  const entry = (type: string, uuid: string, parentUuid: string | null, content: string | Array<{type:string;text:string}>) => JSON.stringify({
    type, uuid, parentUuid, sessionId, cwd: '/workspace/project', timestamp: '2026-01-02T03:04:06.000Z',
    message: { role: type, content },
  });
  await writeFile(join(projectDir, sessionId + '.jsonl'), [
    JSON.stringify({ type: 'mode', mode: 'normal', sessionId }),
    entry('user', 'u1', null, 'first'),
    entry('assistant', 'a1', 'u1', [{ type: 'text', text: 'first answer' }]),
    entry('user', 'u2', 'u1', 'active question'),
    entry('assistant', 'a2', 'u2', [{ type: 'text', text: 'active answer' }]),
  ].join('\n'));

  const sessions = new DevelopmentAgentSessions({ environment: { HOME: root } });
  await expect(sessions.list('claude_code', '/workspace/project')).resolves.toMatchObject({
    sessions: [{ id: sessionId, agent: 'claude_code', cwd: '/workspace/project', title: 'first' }],
    truncated: false,
  });
  await expect(sessions.hasSavedSession('claude_code', '/workspace/project', sessionId)).resolves.toBe(true);
  await expect(sessions.savedHistory('claude_code', '/workspace/project', sessionId)).resolves.toMatchObject({
    engine_session_id: sessionId,
    messages: [
      { id: 'u1', role: 'user', text: 'first' },
      { id: 'u2', role: 'user', text: 'active question' },
      { id: 'a2', role: 'assistant', text: 'active answer' },
    ],
  });
  await expect(sessions.hasSavedSession('claude_code', '/workspace/other', sessionId)).resolves.toBe(false);
});

test('returns an empty list when an Agent has no native session store', async () => {
  const sessions = new DevelopmentAgentSessions({ codexHome: '/missing/codex', opencodeDataDir: '/missing/opencode' });
  await expect(sessions.list('codex', '/workspace/project')).resolves.toMatchObject({ sessions: [], truncated: false });
  await expect(sessions.list('opencode', '/workspace/project')).resolves.toMatchObject({ sessions: [], truncated: false });
});

test('deletes managed native sessions while keeping sessions from another project', async () => {
  const root = await mkdtemp(join(tmpdir(), 'luoshu-session-delete-'));
  const project = join(root, 'project');
  const other = join(root, 'other');
  const codexHome = join(root, '.codex');
  const opencodeDataDir = join(root, 'opencode');
  const piSessions = join(root, '.pi', 'agent', 'sessions', '--' + project.slice(1).replaceAll('/', '-') + '--');
  const claudeProjects = join(root, '.claude', 'projects', project.replaceAll('/', '-'));
  await mkdir(project, { recursive: true });
  await mkdir(other, { recursive: true });
  await mkdir(codexHome, { recursive: true });
  await mkdir(opencodeDataDir, { recursive: true });
  await mkdir(piSessions, { recursive: true });
  await mkdir(claudeProjects, { recursive: true });

  const rollout = join(codexHome, 'rollout.jsonl');
  const codex = new Database(join(codexHome, 'state_1.sqlite'));
  codex.exec('CREATE TABLE threads (id TEXT, cwd TEXT, rollout_path TEXT, archived INTEGER)');
  codex.prepare('INSERT INTO threads VALUES (?, ?, ?, ?)').run('codex-project', project, rollout, 0);
  codex.prepare('INSERT INTO threads VALUES (?, ?, ?, ?)').run('codex-other', other, join(codexHome, 'other.jsonl'), 0);
  codex.close();
  await writeFile(rollout, 'project rollout');

  const opencode = new Database(join(opencodeDataDir, 'opencode.db'));
  opencode.exec('CREATE TABLE session (id TEXT, title TEXT, time_created INTEGER, time_updated INTEGER, time_archived INTEGER, directory TEXT); CREATE TABLE message (id TEXT, session_id TEXT); CREATE TABLE part (id TEXT, message_id TEXT, session_id TEXT)');
  opencode.prepare('INSERT INTO session VALUES (?, ?, ?, ?, ?, ?)').run('opencode-project', 'Project', 1, 1, null, project);
  opencode.prepare('INSERT INTO session VALUES (?, ?, ?, ?, ?, ?)').run('opencode-other', 'Other', 1, 1, null, other);
  opencode.prepare('INSERT INTO message VALUES (?, ?)').run('message-project', 'opencode-project');
  opencode.prepare('INSERT INTO part VALUES (?, ?, ?)').run('part-project', 'message-project', 'opencode-project');
  opencode.close();

  await writeFile(join(piSessions, '2026-01-01_pi-project.jsonl'), JSON.stringify({ type: 'session', id: 'pi-project', cwd: project }));
  await writeFile(join(claudeProjects, 'claude-project.jsonl'), JSON.stringify({ type: 'session', sessionId: 'claude-project', cwd: project }));

  const sessions = new DevelopmentAgentSessions({ codexHome, opencodeDataDir, environment: { HOME: root } });
  await sessions.delete('codex', project, 'codex-project');
  await sessions.delete('opencode', project, 'opencode-project');
  await sessions.delete('pi', project, 'pi-project');
  await sessions.delete('claude_code', project, 'claude-project');

  await expect(sessions.hasSavedSession('codex', project, 'codex-project')).resolves.toBe(false);
  await expect(sessions.hasSavedSession('codex', other, 'codex-other')).resolves.toBe(true);
  await expect(sessions.hasSavedSession('opencode', project, 'opencode-project')).resolves.toBe(false);
  await expect(sessions.hasSavedSession('opencode', other, 'opencode-other')).resolves.toBe(true);
  await expect(sessions.hasSavedSession('pi', project, 'pi-project')).resolves.toBe(false);
  await expect(sessions.hasSavedSession('claude_code', project, 'claude-project')).resolves.toBe(false);
});

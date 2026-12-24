import { afterEach, expect, test } from 'vitest';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { developmentResultSchema } from '../../src/protocol/index.js';
import { DevelopmentService } from '../../src/development/service.js';

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });

test('inspects a repository and subdirectory for registration without starting a session or changing files', async () => {
  const root = await mkdtemp(join(tmpdir(), 'development-repository-')); roots.push(root);
  const git = (args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  git(['init', '-b', 'dev']);
  await mkdir(join(root, 'src'));
  await writeFile(join(root, 'src', 'app.txt'), 'saved');
  git(['add', '.']); git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', 'initial']);
  const service = new DevelopmentService({maxSessions: 0});
  const result = await service.handle({ action: 'repository', path: join(root, 'src') });
  expect(result).toEqual({ action: 'repository', path: join(root, 'src'), repository_path: root, root_path: 'src', default_branch: 'dev', current_branch: 'dev' });
  expect(developmentResultSchema.safeParse(result).success).toBe(true);
  expect(service.active()).toBe(0);
  expect(git(['status', '--porcelain'])).toBe('');
  git(['switch', '-c', 'feature/reconnect']);
  await expect(service.handle({ action: 'repository', path: root })).resolves.toMatchObject({ default_branch: 'feature/reconnect', current_branch: 'feature/reconnect' });
  git(['checkout', '--detach']);
  const detached = await service.handle({ action: 'repository', path: root });
  expect(detached).toMatchObject({ root_path: '.', default_branch: 'HEAD', current_branch: null });
  expect(developmentResultSchema.safeParse(detached).success).toBe(true);
  await symlink(join(root, 'src'), join(root, 'linked'));
  await expect(service.handle({action:'repository',path:join(root,'linked')})).resolves.toMatchObject({path:join(root,'src'),repository_path:root});
  const agents=await service.handle({action:'agents',path:root});
  expect(agents).toMatchObject({action:'agents',path:root,repository:{repository_path:root,root_path:'.',head_commit:expect.any(String)}});
  expect((agents as {repository?:Record<string,unknown>}).repository).not.toHaveProperty('action');
  expect(developmentResultSchema.safeParse(agents).success).toBe(true);
});

test('rejects ordinary folders and repositories without a commit before registration', async () => {
  const root = await mkdtemp(join(tmpdir(), 'development-no-repository-')); roots.push(root);
  const service = new DevelopmentService();
  await expect(service.handle({ action: 'repository', path: root })).rejects.toThrow(/Git/);
  execFileSync('git', ['init', '-b', 'main'], { cwd: root });
  await expect(service.handle({ action: 'repository', path: root })).rejects.toThrow(/提交/);
});


test('accepts repository details from devices that do not report their current branch', () => {
  const legacy = { action: 'repository', path: '/work', repository_path: '/work', root_path: '.', default_branch: 'HEAD' };
  expect(developmentResultSchema.safeParse(legacy).success).toBe(true);
});

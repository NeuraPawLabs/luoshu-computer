import { expect, test } from 'vitest';
import { mkdtemp, mkdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { DevelopmentFiles } from '../../src/development/files.js';

test('lists directories and previews regular files with the Worker account', async () => {
  const root = await mkdtemp(join(tmpdir(), 'luoshu-development-files-'));
  await mkdir(join(root, 'space dir')); await writeFile(join(root, 'space dir', 'note.txt'), 'hello');
  const files = new DevelopmentFiles();
  await expect(files.list(root)).resolves.toMatchObject({ entries: [{ name: 'space dir', kind: 'directory' }] });
  await expect(files.preview(join(root, 'space dir', 'note.txt'))).resolves.toMatchObject({ text: 'hello', truncated: false });
});

test('directory listing ignores files before its directory limit', async () => {
  const root = await mkdtemp(join(tmpdir(), 'luoshu-development-directories-'));
  await Promise.all(Array.from({length: 510}, (_, index) => writeFile(join(root, `file-${String(index).padStart(3, '0')}.txt`), 'x')));
  await mkdir(join(root, 'project'));
  const files = new DevelopmentFiles();
  await expect(files.list(root)).resolves.toMatchObject({
    entries: [{path: join(root, 'project'), name: 'project', kind: 'directory'}],
    truncated: false,
  });
});

test('directory listing hides dot-prefixed directories', async () => {
  const root = await mkdtemp(join(tmpdir(), 'luoshu-development-hidden-'));
  await mkdir(join(root, '.config'));
  await mkdir(join(root, '.git'));
  await mkdir(join(root, 'project'));
  const files = new DevelopmentFiles();
  await expect(files.list(root)).resolves.toMatchObject({
    entries: [{ path: join(root, 'project'), name: 'project', kind: 'directory' }],
    truncated: false,
  });
});

test('canonicalizes explicit directory aliases and checks file types', async () => {
  const root = await mkdtemp(join(tmpdir(), 'luoshu-development-files-')); const outside = await mkdtemp(join(tmpdir(), 'luoshu-outside-'));
  await writeFile(join(outside, 'secret.txt'), 'secret'); await symlink(outside, join(root, 'linked'));
  const files = new DevelopmentFiles();
  await expect(files.preview(outside)).rejects.toThrow(/regular/);
  await expect(files.list(join(root, 'linked'))).resolves.toMatchObject({path:outside});
});

test('creates, inspects, and removes a managed worktree only after merge', async () => {
  const root = await mkdtemp(join(tmpdir(), 'luoshu-development-worktree-'));
  const state = await mkdtemp(join(tmpdir(), 'luoshu-development-state-'));
  const git = (cwd:string,args:string[]) => execFileSync('git', args, {cwd, encoding:'utf8'}).trim();
  git(root,['init','-b','main']); await writeFile(join(root,'README.md'),'initial\\n'); git(root,['add','.']); git(root,['-c','user.name=Fixture','-c','user.email=fixture@example.test','commit','-m','initial']);
  const files = new DevelopmentFiles();
  const created = await files.createWorktree(state,'workspace-1',root);
  await expect(files.inspectWorktree(created)).resolves.toMatchObject({status:'ready',base_commit:created.base_commit});
  await writeFile(join(created.workspace_path,'README.md'),'changed\\n');
  await expect(files.inspectWorktree(created)).resolves.toMatchObject({status:'needs_review',clean:false});
  git(created.workspace_root,['add','.']); git(created.workspace_root,['-c','user.name=Fixture','-c','user.email=fixture@example.test','commit','-m','change']);
  git(root,['merge','--ff-only',created.branch]);
  await expect(files.inspectWorktree(created)).resolves.toMatchObject({status:'merged_pending_cleanup',merged:true,clean:true});
  await files.removeWorktree(created);
});

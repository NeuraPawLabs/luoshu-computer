import {lstat, open, readdir} from 'node:fs/promises';
import {constants} from 'node:fs';
import {userInfo} from 'node:os';
import {join, relative} from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import type {DevelopmentResult} from '../protocol/index.js';
import {accessibleDirectory, canonicalLocalPath, containsDirectory} from '../shared/local-path.js';

const MAX_PREVIEW_BYTES = 256 * 1024;
const MAX_LIST_ENTRIES = 500;
const execute = promisify(execFile);

export class DevelopmentFiles {
  async list(path = userInfo().homedir): Promise<Extract<DevelopmentResult, {action:'list'}>> {
    const target = await this.directory(path);
    const all = await readdir(target, {withFileTypes: true});
    const directories = all.filter(entry => entry.isDirectory() && !entry.name.startsWith('.'));
    const entries = directories.slice(0, MAX_LIST_ENTRIES).map(entry => ({
      path: join(target, entry.name),
      name: entry.name,
      kind: 'directory' as const,
    }));
    return {action:'list', path:target, entries, truncated:directories.length > MAX_LIST_ENTRIES};
  }

  async preview(path: string): Promise<Extract<DevelopmentResult, {action:'preview'}>> {
    const target = await canonicalLocalPath(path);
    if (!(await lstat(target)).isFile()) throw Error('Development path is not a regular file');
    const handle = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await handle.stat();
      if (!info.isFile()) throw Error('Development path is not a regular file');
      const bytes = Buffer.alloc(MAX_PREVIEW_BYTES + 1);
      const {bytesRead} = await handle.read(bytes, 0, bytes.length, 0);
      return {action:'preview', path:target, text:bytes.subarray(0, Math.min(bytesRead, MAX_PREVIEW_BYTES)).toString('utf8'),
        truncated:info.size > MAX_PREVIEW_BYTES || bytesRead > MAX_PREVIEW_BYTES};
    } finally { await handle.close(); }
  }

  directory(path: string): Promise<string> { return accessibleDirectory(path); }

  async repository(path: string, env=process.env): Promise<Extract<DevelopmentResult, {action:'repository'}>> {
    const target = await this.directory(path);
    const git = async (args: string[]) => (await execute('git', args, {cwd:target, encoding:'utf8', env, timeout:5000, maxBuffer:64 * 1024})).stdout.trim();
    let repository: string;
    try { repository = await git(['rev-parse', '--show-toplevel']); }
    catch { throw Error('当前目录不在 Git 仓库中，请先使用已有 Git 代码目录'); }
    repository = await this.directory(repository);
    if (!containsDirectory(repository,target)) throw Error('Development path is outside its Git working tree');
    try { await git(['rev-parse', '--verify', 'HEAD^{commit}']); }
    catch { throw Error('当前 Git 仓库尚无提交，请先创建首次提交'); }
    const branch = await git(['symbolic-ref', '--quiet', '--short', 'HEAD']).catch((error: unknown) =>
      (error as {code?: unknown})?.code === 1 ? null : undefined);
    return {action:'repository', path:target, repository_path:repository, root_path:relative(repository,target) || '.',
      default_branch:branch ?? 'HEAD', ...(branch !== undefined ? {current_branch:branch} : {})};
  }
}

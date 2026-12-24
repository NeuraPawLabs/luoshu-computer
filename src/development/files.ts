import {lstat, open, readdir, mkdir, rm, writeFile} from 'node:fs/promises';
import {constants} from 'node:fs';
import {userInfo} from 'node:os';
import {dirname, join, relative, resolve} from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import type {DevelopmentResult} from '../protocol/index.js';
import {accessibleDirectory, canonicalLocalPath, containsDirectory} from '../shared/local-path.js';
import type {WorkspaceInspection} from '../protocol/development-chat.js';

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

  async repositoryStatus(path:string,env=process.env):Promise<{clean:boolean;head_commit:string}> {
    const source=await this.repository(path,env);
    const git=async(args:string[]) => (await execute('git',args,{cwd:source.repository_path,encoding:'utf8',env,timeout:5000,maxBuffer:64*1024})).stdout.trim();
    return {clean:(await git(['status','--porcelain','--untracked-files=all']))==='',head_commit:await git(['rev-parse','HEAD'])};
  }

  async createWorktree(stateDir:string, workspaceId:string, sourcePath:string, env=process.env,options:{group?:string;branch?:string}={}):Promise<WorkspaceInspection & {workspace_root:string;repository_path:string;merge_target_ref:string}> {
    const source=await this.repository(sourcePath,env);
    // Keep the checkout beside the source repository. The Worker journal keeps
    // the workspace association, while the Agent's cwd remains recognisable as
    // a project workspace to the user and to repository tooling.
    const parent=resolve(dirname(source.repository_path),'.luoshu-worktrees');
    const workspaceRoot=resolve(parent,options.group?`${options.group}-${workspaceId}`:workspaceId);
    const branch=options.branch??`luoshu/workspace/${workspaceId}`;
    await mkdir(parent,{recursive:true,mode:0o700});
    const existedBefore=Boolean(await lstat(workspaceRoot).catch(()=>undefined));
    let createdByCall=false;
    try {
      await execute('git',['-C',source.repository_path,'worktree','add','-b',branch,workspaceRoot,source.default_branch],{encoding:'utf8',env,timeout:120_000,maxBuffer:64*1024});
      createdByCall=!existedBefore;
    } catch (error) {
      if (!(await lstat(workspaceRoot).catch(()=>undefined))) throw error;
      createdByCall=!existedBefore;
    }
    try {
      const workspacePath=resolve(workspaceRoot,source.root_path);
      const baseCommit=await this.git(workspaceRoot,['rev-parse','HEAD'],env);
      const metadata={workspace_id:workspaceId,source_path:source.path,repository_path:source.repository_path,root_path:source.root_path,workspace_root:workspaceRoot,workspace_path:workspacePath,branch,merge_target_ref:source.default_branch};
      await writeFile(`${workspaceRoot}.json`,JSON.stringify(metadata),'utf8');
      return {workspace_id:workspaceId,mode:'worktree',source_path:source.path,workspace_path:workspacePath,status:'ready',clean:true,merged:false,head_commit:baseCommit,base_commit:baseCommit,branch,workspace_root:workspaceRoot,repository_path:source.repository_path,merge_target_ref:source.default_branch};
    } catch (error) {
      if (createdByCall) await this.discardCreatedWorktree(source.repository_path,workspaceRoot,branch,env);
      throw error;
    }
  }

  async inspectWorktree(record:{workspace_id:string;mode:'worktree';source_path:string;workspace_root:string;workspace_path:string;repository_path:string;merge_target_ref:string;base_commit:string;branch:string} ,env=process.env):Promise<WorkspaceInspection> {
    if (!(await lstat(record.source_path).catch(()=>undefined))) return {workspace_id:record.workspace_id,mode:'worktree',source_path:record.source_path,workspace_path:record.workspace_path,status:'broken',clean:false,merged:false,head_commit:null,base_commit:record.base_commit,branch:record.branch,reason:'源目录不存在。'};
    if (!(await lstat(record.workspace_root).catch(()=>undefined))) return {workspace_id:record.workspace_id,mode:'worktree',source_path:record.source_path,workspace_path:record.workspace_path,status:'broken',clean:false,merged:false,head_commit:null,base_commit:record.base_commit,branch:record.branch,reason:'Worktree 目录不存在。'};
    try {
      const head=await this.git(record.workspace_root,['rev-parse','HEAD'],env);
      const clean=(await this.git(record.workspace_root,['status','--porcelain','--untracked-files=all'],env)).length===0;
      let merged=false;
      try {
        const target=await this.git(record.repository_path,['rev-parse',record.merge_target_ref],env);
        merged=head!==record.base_commit&&await this.isAncestor(record.repository_path,head,target,env);
        if(!merged&&head!==record.base_commit&&record.branch){
          const cherry=await execute('git',['-C',record.repository_path,'cherry',record.merge_target_ref,record.branch],{encoding:'utf8',env,timeout:30_000,maxBuffer:64*1024});
          const lines=cherry.stdout.trim().split(/\r?\n/u).filter(Boolean);
          merged=lines.length===0||lines.every(line=>line.startsWith('-'));
        }
      } catch { merged=false; }
      const status=clean&&merged?'merged_pending_cleanup':clean?'ready':'needs_review';
      return {workspace_id:record.workspace_id,mode:'worktree',source_path:record.source_path,workspace_path:record.workspace_path,status,clean,merged,head_commit:head,base_commit:record.base_commit,branch:record.branch,...(!clean?{reason:'Worktree 仍有未提交修改。'}:{})};
    } catch (error) {
      return {workspace_id:record.workspace_id,mode:'worktree',source_path:record.source_path,workspace_path:record.workspace_path,status:'broken',clean:false,merged:false,head_commit:null,base_commit:record.base_commit,branch:record.branch,reason:error instanceof Error?error.message:'无法检查 Worktree。'};
    }
  }

  async removeWorktree(record:{workspace_id:string;workspace_root:string;repository_path:string;branch:string},env=process.env):Promise<void> {
    await execute('git',['-C',record.repository_path,'worktree','remove',record.workspace_root],{encoding:'utf8',env,timeout:120_000,maxBuffer:64*1024});
    await execute('git',['-C',record.repository_path,'branch','-D',record.branch],{encoding:'utf8',env,timeout:30_000,maxBuffer:64*1024}).catch(()=>undefined);
    await rm(`${record.workspace_root}.json`,{force:true});
  }

  private async discardCreatedWorktree(repositoryPath:string,workspaceRoot:string,branch:string,env:NodeJS.ProcessEnv):Promise<void> {
    await execute('git',['-C',repositoryPath,'worktree','remove','--force',workspaceRoot],{encoding:'utf8',env,timeout:120_000,maxBuffer:64*1024}).catch(()=>undefined);
    await rm(workspaceRoot,{recursive:true,force:true});
    await execute('git',['-C',repositoryPath,'worktree','prune'],{encoding:'utf8',env,timeout:30_000,maxBuffer:64*1024}).catch(()=>undefined);
    await execute('git',['-C',repositoryPath,'branch','-D',branch],{encoding:'utf8',env,timeout:30_000,maxBuffer:64*1024}).catch(()=>undefined);
    await rm(`${workspaceRoot}.json`,{force:true});
  }

  private async git(cwd:string,args:string[],env:NodeJS.ProcessEnv):Promise<string> {
    return (await execute('git',['-C',cwd,...args],{encoding:'utf8',env,timeout:30_000,maxBuffer:64*1024})).stdout.trim();
  }

  private async isAncestor(cwd:string,ancestor:string,descendant:string,env:NodeJS.ProcessEnv):Promise<boolean> {
    try { await execute('git',['-C',cwd,'merge-base','--is-ancestor',ancestor,descendant],{encoding:'utf8',env,timeout:30_000,maxBuffer:64*1024});return true; }
    catch { return false; }
  }
}

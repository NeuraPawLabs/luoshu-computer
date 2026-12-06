import { randomUUID } from 'node:crypto';
import { DevelopmentService } from '../../src/development/service.js';
import { Executor } from '../../src/runtime/executor.js';
import { WorkerState } from '../../src/runtime/state.js';
import type { Assignment } from '../../src/protocol/index.js';
import {execFile} from 'node:child_process';
import {mkdir, mkdtemp, readFile, rm, stat, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {promisify} from 'node:util';
import {afterEach, expect, test} from 'vitest';
import {codebasePreparation,resolveCodebaseAssignments,collectCodebaseResults, prepareCodebaseWorkspace, removeCodebaseWorkspace} from '../../src/runtime/codebase-workspace.js';
import type {CodebaseAssignment} from '../../src/protocol/index.js';

const run = promisify(execFile);
const roots: string[] = [];
afterEach(async()=>{for(const root of roots.splice(0))await removeCodebaseWorkspace(root);});

async function repository(parent:string,name:string,content:string){
  const path=join(parent,name);const {mkdir}=await import('node:fs/promises');await mkdir(path,{recursive:true});
  await run('git',['init','-b','main'],{cwd:path});await run('git',['config','user.email','worker@test'],{cwd:path});await run('git',['config','user.name','Worker Test'],{cwd:path});
  await writeFile(join(path,'index.txt'),content);await run('git',['add','.'],{cwd:path});await run('git',['commit','-m','initial'],{cwd:path});
  return{path,commit:(await run('git',['rev-parse','HEAD'],{cwd:path})).stdout.trim()};
}

test('prepares write targets and technically read-only references at exact commits',async()=>{
  const root=await mkdtemp(join(tmpdir(),'luoshu-codebases-'));roots.push(root);const state=join(root,'state');const {mkdir}=await import('node:fs/promises');await mkdir(state);
  const web=await repository(root,'web','web'),api=await repository(root,'api','api');
  const codebases:CodebaseAssignment[]=[
    {id:'11111111-1111-4111-8111-111111111111',alias:'web',access_mode:'write',source:{kind:'local',path:web.path},root_path:'.',default_branch:'main',base_commit:web.commit,branch:'luoshu/feature/web'},
    {id:'22222222-2222-4222-8222-222222222222',alias:'api',access_mode:'read',source:{kind:'local',path:api.path},root_path:'.',default_branch:'main',base_commit:api.commit,branch:null},
  ];
  const workspace=await prepareCodebaseWorkspace({stateDir:state,workspaceId:'run_1',codebases});
  expect(await readFile(join(workspace.targets,'web','index.txt'),'utf8')).toBe('web');
  expect(await readFile(join(workspace.references,'api','index.txt'),'utf8')).toBe('api');
  expect((await stat(join(workspace.references,'api','index.txt'))).mode&0o222).toBe(0);
  await writeFile(join(workspace.targets,'web','index.txt'),'changed');await run('git',['add','.'],{cwd:join(workspace.targets,'web')});await run('git',['-c','user.name=Worker Test','-c','user.email=worker@test','commit','-m','change'],{cwd:join(workspace.targets,'web')});
  const results=await collectCodebaseResults(workspace,codebases);
  expect(results).toEqual(expect.arrayContaining([
    expect.objectContaining({codebase_id:codebases[0]!.id,access_mode:'write',result:'changed',changed_paths:['index.txt']}),
    expect.objectContaining({codebase_id:codebases[1]!.id,access_mode:'read',result:'unchanged',head_commit:null,read_isolation:'enforced'}),
  ]));
});

test('rejects read entries with a changed commit',async()=>{
  const root=await mkdtemp(join(tmpdir(),'luoshu-codebases-'));roots.push(root);const outside=await mkdtemp(join(tmpdir(),'luoshu-outside-'));roots.push(outside);const {mkdir}=await import('node:fs/promises');const state=join(root,'state');await mkdir(state);const api=await repository(outside,'api','api');
  const codebase:CodebaseAssignment={id:'22222222-2222-4222-8222-222222222222',alias:'api',access_mode:'read',source:{kind:'local',path:api.path},root_path:'.',default_branch:'main',base_commit:api.commit,branch:null};
  await expect(prepareCodebaseWorkspace({stateDir:state,workspaceId:'run_3',codebases:[{...codebase,base_commit:'f'.repeat(40)}]})).rejects.toThrow(/commit|checkout|reference/i);
});

test('keeps a prepared codebase workspace after collection so delivery can retry',async()=>{
 const root=await mkdtemp(join(tmpdir(),'luoshu-codebases-retain-'));roots.push(root);const state=join(root,'state');const {mkdir}=await import('node:fs/promises');await mkdir(state);
 const web=await repository(root,'web-retain','web');
 const codebase:CodebaseAssignment={id:'33333333-3333-4333-8333-333333333333',alias:'web',access_mode:'write',source:{kind:'local',path:web.path},root_path:'.',default_branch:'main',base_commit:web.commit,branch:'luoshu/feature/retain'};
 const workspace=await prepareCodebaseWorkspace({stateDir:state,workspaceId:'run_retain',codebases:[codebase]});
 expect(await stat(workspace.path)).toBeTruthy();
  expect(await readFile(join(workspace.targets,'web','index.txt'),'utf8')).toBe('web');
  await writeFile(join(workspace.targets,'web','index.txt'),'uncommitted work');
  const again=await prepareCodebaseWorkspace({stateDir:state,workspaceId:'run_retain',codebases:[codebase]});
  expect(await readFile(join(again.targets,'web','index.txt'),'utf8')).toBe('uncommitted work');
  await expect(prepareCodebaseWorkspace({stateDir:state,workspaceId:'run_retain',codebases:[{...codebase,base_commit:'f'.repeat(40)}]})).rejects.toThrow(/identity|match/i);
});
test('owned codebase cleanup refuses symlink content without changing its target',async()=>{
 const root=await mkdtemp(join(tmpdir(),'luoshu-codebases-cleanup-'));const state=join(root,'state');const {mkdir,symlink,rm}=await import('node:fs/promises');await mkdir(state);const web=await repository(root,'web-clean','web');
 const codebase:CodebaseAssignment={id:'44444444-4444-4444-8444-444444444444',alias:'web',access_mode:'write',source:{kind:'local',path:web.path},root_path:'.',default_branch:'main',base_commit:web.commit,branch:'luoshu/feature/cleanup'};
 const workspace=await prepareCodebaseWorkspace({stateDir:state,workspaceId:'run_clean',codebases:[codebase]}),outside=join(root,'outside');await writeFile(outside,'keep');await symlink(outside,join(workspace.targets,'web','escape'));
 const {removeCodebaseWorkspace}=await import('../../src/runtime/codebase-workspace.js');await expect(removeCodebaseWorkspace(workspace.path)).rejects.toThrow(/symbolic|owned/i);expect(await readFile(outside,'utf8')).toBe('keep');await rm(root,{recursive:true,force:true});
});

const cleanup: string[] = [];
afterEach(async () => { for (const path of cleanup.splice(0)) await rm(path,{recursive:true,force:true}); });
async function localPreparationFixture(content:string) {
 const root=await mkdtemp(join(tmpdir(),'local-checkout-'));cleanup.push(root);
 const stateDir=join(root,'state');await mkdir(stateDir);
 const {path}=await repository(root,'repo',content);
 return {stateDir,path};
}
test('repository preparation and execution share the same local checkout',async()=>{
 const {stateDir,path}=await localPreparationFixture('repository');
 const prepare=codebasePreparation(stateDir);
 const spec={id:randomUUID(),alias:'repo',access_mode:'write' as const,source:{kind:'local' as const,path},root_path:'.',default_branch:'main',branch:'luoshu/feature/test'};
 const prepared=await prepare.prepare({type:'codebase_prepare_request',request_id:'prepare',run_id:'run',codebases:[spec]});
 const state=new WorkerState(join(stateDir,'worker.db'));
 const assignment:Assignment={attempt_id:'execution',lease_epoch:1,run_id:'run',agent:'codex',instruction:'inspect',input_files:[],timeout_seconds:30,codebases:[{...spec,base_commit:prepared[0].base_commit}]};
 state.recordStart('execution',1,assignment);
 const executor=new Executor({state,stateDir,emit:event=>state.appendEvent(event),agents:{codex:async input=>{
  expect(await readFile(join(input.cwd,'repo','index.txt'),'utf8')).toBe('repository');return{exitCode:0,summary:'done',checks:[],events:[],argv:[]};
 }}});
 try{expect((await executor.runAttempt(assignment,5000)).status).toBe('succeeded');}finally{await executor.delivery.close();state.close();}
});

test('browsing and Codebase preparation can use the same repository',async()=>{
 const {stateDir,path:repo}=await localPreparationFixture('repository');
 const service=new DevelopmentService();await expect(service.handle({action:'repository',path:repo})).resolves.toMatchObject({repository_path:repo});
 const spec={id:randomUUID(),alias:'repo',access_mode:'write' as const,source:{kind:'local' as const,path:repo},root_path:'.',default_branch:'main',branch:'luoshu/feature/test'};
 const assignments=await resolveCodebaseAssignments({codebases:[spec]});
 const workspace=await prepareCodebaseWorkspace({stateDir,workspaceId:'default',codebases:assignments});
 expect(await readFile(join(workspace.targets,'repo','index.txt'),'utf8')).toBe('repository');
});

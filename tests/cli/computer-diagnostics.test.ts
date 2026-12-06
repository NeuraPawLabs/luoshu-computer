import { resolveComputerPaths } from '../../src/cli/paths.js';
import { expect, test } from 'vitest';
import { computerDoctor, computerStatus, uninstallComputer } from '../../src/cli/diagnostics.js';
import { COMPUTER_VERSION } from '../../src/cli/version.js';

test('doctor distinguishes missing service, unreachable Engine, and missing Agents', async () => {
  const checks = await computerDoctor({
    paths: { root: '/tmp/luoshu', state: '/tmp/luoshu/state', versions: '/tmp/luoshu/versions', current: '/tmp/luoshu/current', executable: '/tmp/bin/luoshu-computer', service: '/tmp/service' },
    serviceState: 'missing', fetchImpl: async () => { throw new Error('offline'); }, probe: async () => undefined,
  });
  expect(checks).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: 'service', status: 'error' }),
    expect.objectContaining({ id: 'core', status: 'error' }),
    expect.objectContaining({ id: 'agents', status: 'warn' }),
  ]));
});

test('status reads the product configuration without exposing a private key', async () => {
  const status = await computerStatus({
    paths: { root: '/tmp/luoshu', state: '/tmp/luoshu/state', versions: '/tmp/luoshu/versions', current: '/tmp/luoshu/current', executable: '/tmp/bin/luoshu-computer', service: '/tmp/service' },
    readConfig: async () => ({ worker_id: 'worker_1', url: 'https://luoshu.test', name: 'desk', capacity: 1 }),
    report:{protocol_version:12,report_revision:1,platform:{os:'linux',arch:'x64',computer_version:COMPUTER_VERSION},software:[],agents:[],services:[],git_credentials:[]},
  });
  expect(status).toEqual(expect.objectContaining({ version: COMPUTER_VERSION, worker_id: 'worker_1', server: 'https://luoshu.test', assistant_engines: [] }));
  expect(JSON.stringify(status)).not.toContain('private');
});

test('doctor reports Agents from the current environment report', async () => {
  const checks = await computerDoctor({
    paths: { root: '/tmp/luoshu', state: '/tmp/luoshu/state', versions: '/tmp/luoshu/versions', current: '/tmp/luoshu/current', executable: '/tmp/bin/luoshu-computer', service: '/tmp/service' },
    serviceState: 'running', fetchImpl: async () => new Response('', { status: 200 }),
    report:{protocol_version:12,report_revision:1,platform:{os:'linux',arch:'x64',computer_version:COMPUTER_VERSION},software:[{id:'codex',version:'1.2.3',detected:true}],agents:[{id:'codex',version:'1.2.3',detected:true},{id:'opencode',version:null,detected:false}],services:[],git_credentials:[]},
  });
  expect(checks).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'agents', status: 'ok', message: '至少检测到一个 Agent' })]));
});

const uninstallPaths=[resolveComputerPaths('/home/test'),resolveComputerPaths('/home/test','development')];

test('uninstall skips a missing task unit, removes the development unit, and keeps state unless purged', async () => {
  const removed:string[]=[],commands:string[][]=[];
  const run=async (_program:string,args:string[])=>{
    commands.push(args);
    if(args[1]==='show')return args.at(-1)==='luoshu-computer.service'?'LoadState=not-found\nActiveState=inactive':'LoadState=loaded\nActiveState=active';
    if(args.at(-1)==='luoshu-computer.service')throw Error('Unit file luoshu-computer.service does not exist');
    return '';
  };
  const options={paths:uninstallPaths,run,remove:async(path:string)=>{removed.push(path);}};
  await uninstallComputer(options);
  expect(commands).toContainEqual(['--user','disable','--now','luoshu-computer-development.service']);
  expect(commands).not.toContainEqual(['--user','disable','--now','luoshu-computer.service']);
  expect(removed).toEqual([...uninstallPaths.map(path=>path.service),uninstallPaths[0].executable]);
  await uninstallComputer({...options,purge:true});
  for(const path of uninstallPaths)expect(removed).toContain(path.state);
});

test('uninstall reports real service control errors before removing files',async()=>{
  const removed:string[]=[];
  const run=async(_program:string,args:string[])=>{
    if(args[1]==='show')return 'LoadState=loaded\nActiveState=active';
    throw Error('Access denied');
  };
  await expect(uninstallComputer({paths:uninstallPaths,run,remove:async path=>{removed.push(path);}})).rejects.toThrow('Access denied');
  expect(removed).toEqual([]);
});

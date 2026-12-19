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
    expect.objectContaining({ id: 'config', status: 'error' }),
    expect.objectContaining({ id: 'agents', status: 'warn' }),
  ]));
});

test('status reads the product configuration without exposing a private key', async () => {
  const status = await computerStatus({
    paths: { root: '/tmp/luoshu', state: '/tmp/luoshu/state', versions: '/tmp/luoshu/versions', current: '/tmp/luoshu/current', executable: '/tmp/bin/luoshu-computer', service: '/tmp/service' },
    readConfig: async () => ({ worker_id: 'worker_1', url: 'https://luoshu.test', name: 'desk', capacity: 1 }),
    report:{protocol_version:15,report_revision:1,platform:{os:'linux',arch:'x64',computer_version:COMPUTER_VERSION},software:[],agents:[]},
  });
  expect(status).toEqual(expect.objectContaining({ version: COMPUTER_VERSION, worker_id: 'worker_1', server: 'https://luoshu.test', agents: [] }));
  expect(JSON.stringify(status)).not.toContain('private');
});

test('doctor reports Agents from the current environment report', async () => {
  const checks = await computerDoctor({
    paths: { root: '/tmp/luoshu', state: '/tmp/luoshu/state', versions: '/tmp/luoshu/versions', current: '/tmp/luoshu/current', executable: '/tmp/bin/luoshu-computer', service: '/tmp/service' },
    serviceState: 'running', fetchImpl: async () => new Response('', { status: 200 }),
    report:{protocol_version:15,report_revision:1,platform:{os:'linux',arch:'x64',computer_version:COMPUTER_VERSION},software:[{id:'codex',version:'1.2.3',detected:true}],agents:[{id:'codex',version:'1.2.3',detected:true},{id:'opencode',version:null,detected:false}]},
  });
  expect(checks).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'agents', status: 'ok', message: '至少检测到一个 Agent' })]));
});

const uninstallPaths=resolveComputerPaths('/home/test');

test('uninstall skips a missing Worker unit and removes the complete local installation', async () => {
  const removed:Array<{path:string;recursive?:boolean}>=[],commands:string[][]=[];
  const run=async (_program:string,args:string[])=>{
    commands.push(args);
    if(args[1]==='show')return args.at(-1)==='luoshu-computer.service'?'LoadState=not-found\nActiveState=inactive':'LoadState=loaded\nActiveState=active';
    if(args.at(-1)==='luoshu-computer.service')throw Error('Unit file luoshu-computer.service does not exist');
    return '';
  };
  const options={paths:uninstallPaths,run,remove:async(path:string,recursive?:boolean)=>{removed.push({path,recursive});}};
  await uninstallComputer(options);
  expect(commands).not.toContainEqual(['--user','disable','--now','luoshu-computer.service']);
  expect(removed).toEqual([
    {path:uninstallPaths.service,recursive:undefined},
    {path:uninstallPaths.executable,recursive:undefined},
    {path:uninstallPaths.root,recursive:true},
  ]);
  await uninstallComputer({...options,purge:true});
  expect(removed.filter(entry=>entry.path===uninstallPaths.root&&entry.recursive===true)).toHaveLength(2);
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

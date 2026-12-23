type Enrollment = {server:string;code:string;releaseUrl?:string;releaseKey?:string;replace?:boolean};
export type ComputerCommand =
  | (Enrollment & {command:'setup';name:string})
  | { command: 'update'; dev?: boolean }
  | { command: 'uninstall'; purge?: boolean }
  | { command: 'start' | 'stop' | 'restart' | 'status' | 'doctor' }
  | { command: 'daemon' };

import { resolveComputerPaths } from './paths.js';
import {assertWorkerStateDirectory, setupComputer} from './setup.js';
import {isOwnerDevelopmentCommand, runOwnerDevelopmentCommand} from '../development/owner-cli.js';
import { computerDoctor, computerStatus, uninstallComputer } from './diagnostics.js';
import { runComputerDaemon } from './daemon.js';
import {describeWorker, loadWorkerConfig} from '../runtime/environment.js';
import {tryLockWorkerDaemon} from '../runtime/config-lock.js';
import {fetchComputerRelease} from './releases.js';
import {applyComputerUpdate} from './update.js';
import {execFile} from 'node:child_process';
import {basename} from 'node:path';
import {promisify} from 'node:util';
import {userInfo} from 'node:os';
import {installRootAuditService,rootAuditServiceInstalled} from './audit-service.js';

const exec = promisify(execFile);

function args(argv: string[], allowed: string[]) {
  const output: Record<string, string> = {};
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token?.startsWith('--') || !allowed.includes(token.slice(2)) || Object.hasOwn(output, token.slice(2))) {
      throw new Error(`Unknown or repeated argument ${token ?? ''}`);
    }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`Missing value for ${token}`);
    output[token.slice(2)] = value;
    index += 1;
  }
  return output;
}

export function parseComputerCommand(argv: string[]): ComputerCommand {
  const [command, ...rest] = argv;
  if (command === 'setup') {
    const replaceCount=rest.filter(value=>value==='--replace').length;
    if(replaceCount>1)throw Error('Unknown or repeated argument --replace');
    const replace=replaceCount===1;
    const filtered=rest.filter(value=>value!=='--replace');
    if(filtered.includes('--replace'))throw Error('Unknown or repeated argument --replace');
    const value = args(filtered, ['server', 'code', 'name', 'release-url', 'release-key']);
    if ((value['release-url'] !== undefined) !== (value['release-key'] !== undefined)) throw Error('Computer release URL and key file must be specified together');
    if (value['release-url'] === '' || value['release-key'] === '') throw Error('Computer release URL and key file must not be empty');
    if (!value.server || !value.code || !value.name) throw Error('setup requires --server, --code and --name');
    return {command, server: value.server, code: value.code, name: value.name,...(replace?{replace:true}:{}),
      releaseUrl: value['release-url'], releaseKey: value['release-key']};
  }
  if (command === 'update') {
    if(rest.length===0)return {command};
    if(rest.length===1&&rest[0]==='--dev')return {command,dev:true};
    throw Error('Unknown or repeated update argument');
  }
  if (command === 'uninstall') {
    const {purge}=args(rest,['purge']);
    if(purge!==undefined&&purge!=='true'&&purge!=='false')throw Error('Expected --purge true or false');
    return {command,...(purge==='true'?{purge:true}:{})};
  }
  if (command === 'daemon') {
    if (rest.length) throw Error(`Unknown or repeated argument ${rest[0]}`);
    return {command};
  }
  if (command==='start'||command==='stop'||command==='restart'||command==='status'||command==='doctor') {
    if(rest.length)throw Error(`Unknown argument ${rest[0]}`);
    return {command};
  }
  throw new Error('Commands: setup | start | stop | restart | status | doctor | update | uninstall | daemon | native-revoke | native-unbind');
}

export async function runComputerCli(argv: string[]): Promise<number> {
  if (isOwnerDevelopmentCommand(argv[0])) {
    await runOwnerDevelopmentCommand(argv[0], argv.slice(1));
    return 0;
  }
  const command = parseComputerCommand(argv);
  const paths = resolveComputerPaths();
  const unit = basename(paths.service);
  if (command.command === 'setup') {
    if (command.replace) await exec('systemctl', ['--user', 'stop', unit]);
    console.log(JSON.stringify(await setupComputer({...command, paths})));
    return 0;
  }
  if (command.command === 'daemon') {
    await runComputerDaemon({paths});
    return 0;
  }
  if (command.command === 'uninstall') {
    await uninstallComputer({paths, purge: command.purge, removeAudit:true});
    return 0;
  }
  if (command.command === 'start' || command.command === 'stop' || command.command === 'restart') {
    await exec('systemctl', ['--user', command.command, unit]);
    return 0;
  }
  if (command.command === 'status') {
    const config = await loadWorkerConfig(paths.state);
    const report = await describeWorker(config);
    console.log(JSON.stringify(await computerStatus({ paths, report, readConfig: async () => config })));
    return 0;
  }
  if (command.command === 'doctor') {
    let report;
    try {
      const config = await loadWorkerConfig(paths.state);
      report = await describeWorker(config);
    } catch { /* computerDoctor reports the configuration problem */ }
    const checks = await computerDoctor({ paths, report });
    console.log(JSON.stringify(checks));
    return checks.some(check => check.status === 'error') ? 1 : 0;
  }
  if (command.command === 'update') {
    await assertWorkerStateDirectory(paths.state);
    const unlock = await tryLockWorkerDaemon(paths.state);
    if (!unlock) {
      console.log(JSON.stringify({status: 'deferred', reason: 'worker_busy'}));
      return 0;
    }
    try {
      const config = await loadWorkerConfig(paths.state);
      const {manifest, download} = await fetchComputerRelease(config);
      const result=await applyComputerUpdate({paths, manifest, download, dev: command.dev});
      if(await rootAuditServiceInstalled()){
        const runRoot=async(commandName:string,args:string[])=>new Promise<void>(async(resolve,reject)=>{const {execFile}=await import('node:child_process');execFile('sudo',[commandName,...args],error=>error?reject(error):resolve());});
        await installRootAuditService(paths,userInfo().username,runRoot);
      }
      console.log(JSON.stringify(result));
    } finally { await unlock(); }
    return 0;
  }
  throw new Error(`Computer command ${command.command} is not implemented yet`);
}

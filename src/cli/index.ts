import {codexSandboxModeSchema, type CodexSandboxMode} from '../protocol/index.js';
import {isOwnerDevelopmentCommand, runOwnerDevelopmentCommand} from '../development/owner-cli.js';

type Enrollment = {server:string;code:string;releaseUrl?:string;releaseKey?:string;developmentRoots?:string[]};
export type ComputerCommand =
  | (Enrollment & {command:'setup';name:string})
  | (Enrollment & {command:'connect-tasks';capacity?:number;maintenanceRoot?:string;codexSandbox?:CodexSandboxMode})
  | { command: 'update'; dev?: boolean }
  | { command: 'uninstall'; purge?: boolean }
  | { command: 'start' | 'stop' | 'restart' | 'status' | 'doctor' }
  | { command: 'daemon' }
  | { command: 'development-daemon' };

import { resolveComputerPaths } from './paths.js';
import { connectTaskService } from './setup.js';
import { computerDoctor, computerStatus, uninstallComputer } from './diagnostics.js';
import { runComputerDaemon } from './daemon.js';
import { runDevelopmentDaemon, runDevelopmentLifecycle } from './development-daemon.js';
import { findDevelopmentConfig } from './development-config.js';
import { setupDevelopmentComputer } from './development-setup.js';
import { buildEnvironmentReport, loadWorkerConfig } from '../runtime/environment.js';
import { WorkerState } from '../runtime/state.js';
import {fetchComputerRelease} from './releases.js';
import { applyComputerUpdate } from './update.js';
import {computerUpdateBlockers} from './update-activity.js';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { CodexAppServerPool } from '../engines/codex-pool.js';

const systemd = (action: 'start' | 'stop' | 'restart'): Promise<void> => new Promise((resolve, reject) => {
  execFile('systemctl', ['--user', action, 'luoshu-computer.service'], error => error ? reject(error) : resolve());
});

async function environmentReport(paths:ReturnType<typeof resolveComputerPaths>,config:Awaited<ReturnType<typeof loadWorkerConfig>>){
 const pool=new CodexAppServerPool({stateDir:paths.state,executable:config.agent_paths?.codex});
 try{return await buildEnvironmentReport({name:config.name,capacity:config.capacity,agentPaths:config.agent_paths,nativeAudit:()=>pool.audit(`computer-cli-${config.worker_id}`)});}
 finally{await pool.close().catch(()=>undefined);}
}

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
  if (command === 'setup' || command === 'connect-tasks') {
    const developmentRoots: string[] = [], others: string[] = [];
    for (let i=0;i<rest.length;i+=2) {
      if(rest[i]==='--development-root') {
        const path=rest[i+1];if(!path?.startsWith('/'))throw Error('Development root must be absolute');
        developmentRoots.push(path);
      } else others.push(...rest.slice(i,i+2));
    }
    if(developmentRoots.length>32)throw Error('At most 32 development roots are allowed');
    const common = ['server','code','release-url','release-key'];
    const value = args(others, command==='setup' ? [...common,'name'] : [...common,'capacity','maintenance-root','codex-sandbox']);
    if ((value['release-url'] !== undefined) !== (value['release-key'] !== undefined)) throw new Error('Computer release URL and key file must be specified together');
    if (value['release-url'] === '' || value['release-key'] === '') throw new Error('Computer release URL and key file must not be empty');
    if (!value.server || !value.code) throw new Error(`${command} requires --server and --code`);
    const enrollment={server:value.server,code:value.code,
      ...(value['release-url']?{releaseUrl:value['release-url'],releaseKey:value['release-key']}:{}),
      ...(developmentRoots.length?{developmentRoots}:{})};
    if(command==='setup'){
      if(!value.name)throw Error('setup requires --name');
      return {command,...enrollment,name:value.name};
    }
    if(value['maintenance-root']&&!value['maintenance-root'].startsWith('/'))throw Error('Maintenance root must be absolute');
    const capacity = value.capacity === undefined ? undefined : Number(value.capacity);
    if (capacity !== undefined && (!Number.isInteger(capacity) || capacity < 1 || capacity > 16)) throw new Error('Capacity must be an integer from 1 to 16');
    return {command,...enrollment,...(capacity===undefined?{}:{capacity}),
      ...(value['maintenance-root']?{maintenanceRoot:value['maintenance-root']}:{}),
      ...(value['codex-sandbox']?{codexSandbox:codexSandboxModeSchema.parse(value['codex-sandbox'])}:{})};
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
  if (command === 'daemon' || command === 'development-daemon') {
    if (rest.length) throw Error(`Unknown or repeated argument ${rest[0]}`);
    return {command};
  }
  if (command==='start'||command==='stop'||command==='restart'||command==='status'||command==='doctor') {
    if(rest.length)throw Error(`Unknown argument ${rest[0]}`);
    return {command};
  }
  throw new Error('Commands: setup | connect-tasks | start | stop | restart | status | doctor | update | uninstall | daemon | development-daemon | native-revoke | native-unbind');
}

export async function runComputerCli(argv: string[]): Promise<number> {
  if (isOwnerDevelopmentCommand(argv[0])) {
    runOwnerDevelopmentCommand(argv[0], argv.slice(1));
    return 0;
  }
  const command = parseComputerCommand(argv);
  const paths = resolveComputerPaths();
  const developmentPaths=resolveComputerPaths(undefined,'development');
  if (command.command === 'setup' || command.command === 'connect-tasks') {
    const result=command.command==='setup'
      ? await setupDevelopmentComputer({...command,paths:developmentPaths})
      : await connectTaskService({...command,paths});
    console.log(JSON.stringify(result));
    return 0;
  }
  if (command.command === 'daemon') {
    await runComputerDaemon({paths});
    return 0;
  }
  if (command.command === 'development-daemon') {
    await runDevelopmentDaemon({paths:developmentPaths});
    return 0;
  }
  if (command.command === 'uninstall') {
    await uninstallComputer({ paths:[paths,developmentPaths], purge:command.purge });
    return 0;
  }
  const config=await findDevelopmentConfig(developmentPaths);
  if(config)return runDevelopmentLifecycle(command,developmentPaths,config,undefined,existsSync(paths.service)?paths:undefined);
  if (command.command === 'start' || command.command === 'stop' || command.command === 'restart') {
    await systemd(command.command);
    return 0;
  }
  if (command.command === 'status') {
    const config = await loadWorkerConfig(paths.state);
    const report = await environmentReport(paths,config);
    console.log(JSON.stringify(await computerStatus({ paths, report, readConfig: async () => config })));
    return 0;
  }
  if (command.command === 'doctor') {
    let report;
    try {
      const config = await loadWorkerConfig(paths.state);
      report = await environmentReport(paths,config);
    } catch { /* computerDoctor reports the configuration problem */ }
    const checks = await computerDoctor({ paths, report });
    console.log(JSON.stringify(checks));
    return checks.some(check => check.status === 'error') ? 1 : 0;
  }
  if (command.command === 'update') {
    const config = await loadWorkerConfig(paths.state);
    const {manifest, download} = await fetchComputerRelease(config);
    const state = new WorkerState(`${paths.state}/worker.db`);
    try {
      const result = await applyComputerUpdate({
        paths,
        manifest,
        dev: command.dev,
        download,
        activeAttemptIds: () => computerUpdateBlockers(state.db),
      });
      console.log(JSON.stringify(result));
      return 0;
    } finally {state.close();}
  }
  throw new Error(`Computer command ${command.command} is not implemented yet`);
}

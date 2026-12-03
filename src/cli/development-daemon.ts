import {createPrivateKey} from 'node:crypto';
import {execFile} from 'node:child_process';
import {rm} from 'node:fs/promises';
import {basename} from 'node:path';
import {promisify} from 'node:util';
import {agentEnvironmentPath, loadIdentity, resolveAgentPaths} from '../runtime/environment.js';
import {startOwnerDevelopmentServer} from '../development/owner-server.js';
import {OwnerAccess} from '../development/owner-access.js';
import {startDevelopmentRelay} from '../development/development-relay.js';
import {loadDevelopmentConfig, type DevelopmentConfig} from './development-config.js';
import type {ComputerPaths} from './paths.js';
import {lockAccountExecution} from '../runtime/account-execution-lock.js';
import {applyComputerUpdate, confirmComputerUpdate} from './update.js';
import {fetchComputerRelease} from './releases.js';
import {COMPUTER_VERSION} from './version.js';

const exec = promisify(execFile);
const systemctl = async (args:string[]) => (await exec('systemctl',['--user',...args])).stdout;

export async function runDevelopmentDaemon(options:{paths:ComputerPaths;signal?:AbortSignal;lockAccount?:()=>Promise<()=>Promise<void>>}):Promise<void> {
  const release = await (options.lockAccount ?? (() => lockAccountExecution('native')))();
  const stop = new AbortController();
  const halt = () => stop.abort();
  process.once('SIGINT',halt);
  process.once('SIGTERM',halt);
  const signal = options.signal ? AbortSignal.any([stop.signal,options.signal]) : stop.signal;
  let native:Awaited<ReturnType<typeof startOwnerDevelopmentServer>>|undefined;
  let relay:ReturnType<typeof startDevelopmentRelay>|undefined;
  try {
    if (signal.aborted) return;
    const {paths} = options;
    const config = await loadDevelopmentConfig(paths.state);
    const binding = new OwnerAccess(paths.state);
    try {
      const current=binding.developmentBinding();
      if (!current || current.issuer!==config.issuer || current.subject!==config.owner_id ||
          current.device_id!==config.device_id || current.binding_id!==config.binding_id || current.origin!==config.issuer) {
        throw Error('Native development no longer matches this enrollment');
      }
    } finally { binding.close(); }
    const {privateKey} = await loadIdentity(paths.state);
    const agentPaths=await resolveAgentPaths();
    process.env.PATH=agentEnvironmentPath(agentPaths);
    native=await startOwnerDevelopmentServer({stateDir:paths.state,roots:config.roots,host:'127.0.0.1',port:0,agentPaths});
    if (signal.aborted) return;
    relay=startDevelopmentRelay({issuer:config.issuer,deviceId:config.device_id,bindingId:config.binding_id,
      devicePrivateKey:createPrivateKey(privateKey),listenerUrl:native.url});
    await confirmComputerUpdate(paths);
    await new Promise<void>(resolve => signal.aborted ? resolve() : signal.addEventListener('abort',() => resolve(),{once:true}));
  } finally {
    process.off('SIGINT',halt);
    process.off('SIGTERM',halt);
    relay?.close();
    try { await native?.close(); } finally { await release(); }
  }
}

type LifecycleCommand = {command:'start'|'stop'|'restart'|'status'|'doctor'|'uninstall';purge?:boolean} | {command:'update';dev?:boolean};

export async function runDevelopmentLifecycle(command:LifecycleCommand, paths:ComputerPaths, config:DevelopmentConfig|undefined,
  control:(args:string[])=>Promise<string> = systemctl):Promise<number> {
  const unit = basename(paths.service);
  const {command:action} = command;
  if (action === 'uninstall') {
    await control(['disable','--now',unit]);
    await rm(paths.service,{force:true});
    await control(['daemon-reload']);
    if (command.purge) await rm(paths.state,{recursive:true,force:true});
    return 0;
  }
  if (action === 'start' || action === 'stop' || action === 'restart') {
    await control([action,unit]);
    return 0;
  }
  if (!config) throw Error('Set up the development device before using this command');
  const serviceRunning = async () => (await control(['is-active',unit]).catch(() => '')).trim() === 'active';
  if (action === 'update') {
    // The executable is shared, but native sessions have no task journal. Ask
    // operators to stop their dedicated service before swapping releases.
    if (await serviceRunning()) {
      console.log(JSON.stringify({status:'deferred',reason:'development_service_running'}));
      return 0;
    }
    const release = await lockAccountExecution('native');
    try {
      const {manifest,download}=await fetchComputerRelease({...config,url:config.issuer,worker_id:config.device_id,capacity:1});
      console.log(JSON.stringify(await applyComputerUpdate({paths,manifest,download,dev:command.dev,activeAttemptIds:()=>[]})));
    } finally { await release(); }
    return 0;
  }
  const [active, agents] = await Promise.all([serviceRunning(),resolveAgentPaths()]);
  if (action === 'status') {
    console.log(JSON.stringify({mode:'development',version:COMPUTER_VERSION,service:unit,server:config.issuer,
      worker_id:config.device_id,roots:config.roots,service_status:active?'active':'inactive',agents}));
    return 0;
  }
  const engineReachable = await fetch(`${config.issuer}/api/device-development/key`,{redirect:'error',signal:AbortSignal.timeout(3_000)})
    .then(async response => { await response.body?.cancel(); return response.ok; },() => false);
  const checks = [
    {id:'service',status:active?'ok':'error',message:active?'开发服务正在运行':'开发服务未运行'},
    {id:'engine',status:engineReachable?'ok':'error',message:engineReachable?'洛书开发入口可访问':'无法访问洛书开发入口'},
    {id:'agents',status:Object.keys(agents).length?'ok':'warn',message:Object.keys(agents).length?'至少检测到一个 Agent':'尚未检测到 Codex 或 OpenCode'},
  ];
  console.log(JSON.stringify(checks));
  return checks.some(check => check.status === 'error') ? 1 : 0;
}

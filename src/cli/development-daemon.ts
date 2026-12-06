import {createPrivateKey} from 'node:crypto';
import {execFile} from 'node:child_process';
import {basename,join} from 'node:path';
import {existsSync} from 'node:fs';
import {promisify} from 'node:util';
import Database from 'better-sqlite3';
import {loadIdentity,resolveAgentPaths} from '../runtime/environment.js';
import {agentIdSchema} from '../protocol/index.js';
import {findLocalExecutable,readDevelopmentEnvironment} from '../development/local-environment.js';
import {startOwnerDevelopmentServer} from '../development/owner-server.js';
import {OwnerAccess} from '../development/owner-access.js';
import {startDevelopmentRelay} from '../development/development-relay.js';
import {DevelopmentChat} from '../development/development-chat.js';
import {DevelopmentRootPolicy} from '../development/root-policy.js';
import {loadDevelopmentConfig, type DevelopmentConfig} from './development-config.js';
import type {ComputerPaths} from './paths.js';
import {applyComputerUpdate, confirmComputerUpdate} from './update.js';
import {fetchComputerRelease} from './releases.js';
import {COMPUTER_VERSION} from './version.js';
import {computerDoctor,computerStatus} from './diagnostics.js';
import {computerUpdateBlockers} from './update-activity.js';

const exec = promisify(execFile);
const systemctl = async (args:string[]) => (await exec('systemctl',['--user',...args])).stdout;

export async function runDevelopmentDaemon(options:{paths:ComputerPaths;signal?:AbortSignal}):Promise<void> {
  const stop = new AbortController();
  const halt = () => stop.abort();
  process.once('SIGINT',halt);
  process.once('SIGTERM',halt);
  const signal = options.signal ? AbortSignal.any([stop.signal,options.signal]) : stop.signal;
  let native:Awaited<ReturnType<typeof startOwnerDevelopmentServer>>|undefined;
  let relay:ReturnType<typeof startDevelopmentRelay>|undefined;
  let binding:OwnerAccess|undefined;
  let chat:DevelopmentChat|undefined;
  try {
    if (signal.aborted) return;
    const {paths} = options;
    const config = await loadDevelopmentConfig(paths.state);
    binding=new OwnerAccess(paths.state);
    const assertBinding=()=>{
      const current=binding?.developmentBinding();
      if (!current || current.issuer!==config.issuer || current.subject!==config.owner_id ||
          current.device_id!==config.device_id || current.binding_id!==config.binding_id || current.origin!==config.issuer) {
        throw Error('Native development no longer matches this enrollment');
      }
    };
    assertBinding();
    const {privateKey} = await loadIdentity(paths.state);
    const rootPolicy=new DevelopmentRootPolicy({roots:config.roots});
    const workspaceChat=new DevelopmentChat({stateDir:paths.state,binding:config.binding_id,policy:rootPolicy,
      loadEnvironment:readDevelopmentEnvironment,assertAuthorized:assertBinding,
      publishOutput:batch=>relay?relay.publishOutput(batch):Promise.reject(Error('Development relay is not connected'))});
    chat=workspaceChat;
    native=await startOwnerDevelopmentServer({stateDir:paths.state,rootPolicy,
      acquireTerminalWriter:session=>workspaceChat.acquireTerminalWriter(session),onNoticesChanged:()=>relay?.noticesChanged()});
    if (signal.aborted) return;
    relay=startDevelopmentRelay({issuer:config.issuer,deviceId:config.device_id,bindingId:config.binding_id,
      devicePrivateKey:createPrivateKey(privateKey),listenerUrl:native.url,chat:command=>workspaceChat.handle(command),
      onChatRevoked:()=>{void workspaceChat.revoke();}});
    await confirmComputerUpdate(paths);
    await new Promise<void>(resolve => signal.aborted ? resolve() : signal.addEventListener('abort',() => resolve(),{once:true}));
  } finally {
    process.off('SIGINT',halt);
    process.off('SIGTERM',halt);
    relay?.close();
    try { await Promise.all([chat?.close(),native?.close()]); }
    finally {binding?.close();}
  }
}

type LifecycleCommand = {command:'start'|'stop'|'restart'|'status'|'doctor'} | {command:'update';dev?:boolean};

export async function runDevelopmentLifecycle(command:LifecycleCommand, paths:ComputerPaths, config:DevelopmentConfig,
  control:(args:string[])=>Promise<string> = systemctl, tasks?:ComputerPaths):Promise<number> {
  const unit = basename(paths.service);
  const taskUnit = tasks && basename(tasks.service);
  const {command:action} = command;
  if (action === 'start' || action === 'stop' || action === 'restart') {
    await control(taskUnit?[action,unit,taskUnit]:[action,unit]);
    return 0;
  }
  const serviceRunning = async (name:string) => (await control(['is-active',name]).catch(() => '')).trim() === 'active';
  if (action === 'update') {
    // The executable is shared, but native sessions have no task journal. Ask
    // operators to stop their dedicated service before swapping releases.
    if (await serviceRunning(unit)) {
      console.log(JSON.stringify({status:'deferred',reason:'development_service_running'}));
      return 0;
    }
    const {manifest,download}=await fetchComputerRelease({...config,url:config.issuer,worker_id:config.device_id,capacity:1});
    const journal=tasks&&join(tasks.state,'worker.db');
    const activeAttemptIds=()=>{
      if(!journal||!existsSync(journal))return [];
      const db=new Database(journal,{readonly:true,fileMustExist:true});
      try{return computerUpdateBlockers(db);}finally{db.close();}
    };
    console.log(JSON.stringify(await applyComputerUpdate({paths,manifest,download,dev:command.dev,activeAttemptIds})));
    return 0;
  }
  const directory=config.roots[0];
  const [active, environment]=await Promise.all([serviceRunning(unit),readDevelopmentEnvironment(directory).catch(()=>undefined)]);
  const agents=environment?Object.fromEntries((await Promise.all(agentIdSchema.options.map(async agent=>[agent,await findLocalExecutable(agent,directory,environment)] as const))).filter(([,path])=>path)):{};
  if (action === 'status') {
    const development={mode:'development',version:COMPUTER_VERSION,service:unit,server:config.issuer,
      worker_id:config.device_id,roots:config.roots,service_status:active?'active':'inactive',agents};
    const summary=tasks&&taskUnit?{development,tasks:{...await computerStatus({paths:tasks}),service_status:await serviceRunning(taskUnit)?'active':'inactive'}}:development;
    console.log(JSON.stringify(summary));
    return 0;
  }
  const engineReachable = await fetch(`${config.issuer}/api/device-development/key`,{redirect:'error',signal:AbortSignal.timeout(3_000)})
    .then(async response => { await response.body?.cancel(); return response.ok; },() => false);
  const checks = [
    {id:'service',status:active?'ok':'error',message:active?'开发服务正在运行':'开发服务未运行'},
    {id:'engine',status:engineReachable?'ok':'error',message:engineReachable?'洛书开发入口可访问':'无法访问洛书开发入口'},
    {id:'environment',status:environment?'ok':'error',message:environment?'已加载本机 Shell 环境':'无法加载本机 Shell 环境'},
    {id:'agents',status:Object.keys(agents).length?'ok':'warn',message:Object.keys(agents).length?'至少检测到一个 Agent':'尚未检测到 Codex 或 OpenCode'},
  ];
  const taskChecks=tasks&&taskUnit?await computerDoctor({paths:tasks,serviceState:await serviceRunning(taskUnit)?'running':'missing',probe:async()=>Object.values(await resolveAgentPaths())[0]}):undefined;
  console.log(JSON.stringify(taskChecks?{development:checks,tasks:taskChecks}:checks));
  return [...checks,...(taskChecks??[])].some(check => check.status === 'error') ? 1 : 0;
}

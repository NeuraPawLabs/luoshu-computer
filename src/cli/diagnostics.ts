import { rm } from 'node:fs/promises';
import {loadWorkerConfig} from '../runtime/environment.js';
import {assertWorkerStateDirectory} from './setup.js';
import type { DeviceObservation } from '../protocol/index.js';
import type {ComputerPaths} from './paths.js';
import { COMPUTER_VERSION } from './version.js';
import { execFile } from 'node:child_process';
import {basename} from 'node:path';
import {promisify} from 'node:util';
import {removeRootAuditService} from './audit-service.js';

export interface ComputerStatus { version: string; service: string; server?: string; worker_id?: string; agents: DeviceObservation['agents'] }
export interface DoctorCheck { id: 'config' | 'permissions' | 'service' | 'core' | 'agents'; status: 'ok' | 'warn' | 'error'; message: string }
type Config = { worker_id: string; url: string };

export async function computerStatus(options: { paths: ComputerPaths; readConfig?: () => Promise<Config>; report?: DeviceObservation }): Promise<ComputerStatus> {
  const read = options.readConfig ?? (async () => await loadWorkerConfig(options.paths.state));
  const config = await read();
  return { version: options.report?.platform.computer_version ?? COMPUTER_VERSION, service: basename(options.paths.service), server: config.url, worker_id: config.worker_id, agents: options.report?.agents ?? [] };
}

export async function computerDoctor(options: { paths: ComputerPaths; serviceState?: 'running' | 'missing'; fetchImpl?: typeof fetch; probe?: () => Promise<string | undefined>; report?: DeviceObservation }): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = [];
  let serviceState = options.serviceState;
  if (!serviceState) serviceState = await new Promise<'running' | 'missing'>(resolve => execFile('systemctl', ['--user', 'is-active', basename(options.paths.service)], error => resolve(error ? 'missing' : 'running')));
  checks.push({ id: 'service', status: serviceState === 'missing' ? 'error' : 'ok', message: serviceState === 'missing' ? 'systemd 用户服务未运行' : 'systemd 用户服务正在运行' });
  let server: string | undefined;
  try { server = (await loadWorkerConfig(options.paths.state)).url; } catch { /* config check below reports the missing file */ }
  if (server) {
    try {
      const response = await (options.fetchImpl ?? fetch)(`${server}/readyz`, {redirect: 'error', signal: AbortSignal.timeout(3_000)});
      await response.body?.cancel();
      checks.push({id: 'core', status: response.ok ? 'ok' : 'error', message: response.ok ? 'Engine 可访问' : `Engine 返回 ${response.status}`});
    } catch { checks.push({id: 'core', status: 'error', message: 'Engine 无法访问'}); }
  }
  const detected = options.report ? options.report.agents.some(agent => agent.detected) : await (options.probe ?? (async () => undefined))();
  checks.push({ id: 'agents', status: detected ? 'ok' : 'warn', message: detected ? '至少检测到一个 Agent' : '尚未检测到 Agent' });
  checks.push({ id: 'config', status: server ? 'ok' : 'error', message: server ? '配置可读取' : '设备尚未注册' });
  try {
    await assertWorkerStateDirectory(options.paths.state);
    checks.push({id: 'permissions', status: 'ok', message: '状态目录仅供设备账号访问'});
  } catch { checks.push({id: 'permissions', status: 'error', message: '状态目录缺失或权限不安全'}); }
  return checks;
}

const exec=promisify(execFile);

export async function uninstallComputer(options: {
  paths: ComputerPaths; purge?: boolean;
  removeAudit?:boolean;
  run?: (command:string,args:string[])=>Promise<string>;
  remove?: (path:string,recursive?:boolean)=>Promise<void>;
}): Promise<void> {
  const run=options.run??(async (command,args)=>(await exec(command,args)).stdout);
  const remove=options.remove??((path,recursive=false)=>rm(path,{recursive,force:true}));
  const systemctl=(...args:string[])=>run('systemctl',['--user',...args]);
  const state=(unit:string)=>systemctl('show','--property=LoadState','--property=ActiveState',unit);
  const {paths} = options;
  if(options.removeAudit&&options.run===undefined){
    const runRoot=async(command:string,args:string[])=>{
      const {execFile}=await import('node:child_process');
      await new Promise<void>((resolve,reject)=>execFile('sudo',[command,...args],error=>error?reject(error):resolve()));
    };
    await removeRootAuditService(runRoot);
  }
  const unit = basename(paths.service);
  const current = await state(unit);
  if (!current.includes('LoadState=not-found')) await systemctl('disable', '--now', unit);
  else if (!current.includes('ActiveState=inactive') && !current.includes('ActiveState=failed')) await systemctl('stop', unit);
  await remove(paths.service);
  await systemctl('daemon-reload');
  await remove(paths.executable);
  await remove(paths.root, true);
}

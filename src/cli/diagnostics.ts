import { readFile, rm } from 'node:fs/promises';
import type { DeviceObservation } from '../protocol/index.js';
import type { ComputerPaths } from './paths.js';
import { COMPUTER_VERSION } from './version.js';
import { execFile } from 'node:child_process';
import {basename} from 'node:path';
import {promisify} from 'node:util';

export interface ComputerStatus { version: string; service: string; server?: string; worker_id?: string; agents: DeviceObservation['agents']; assistant_engines?: DeviceObservation['services'] }
export interface DoctorCheck { id: 'config' | 'permissions' | 'service' | 'core' | 'agents'; status: 'ok' | 'warn' | 'error'; message: string }
type Config = { worker_id: string; url: string; name: string; capacity: number };

export async function computerStatus(options: { paths: ComputerPaths; readConfig?: () => Promise<Config>; report?: DeviceObservation }): Promise<ComputerStatus> {
  const read = options.readConfig ?? (async () => JSON.parse(await readFile(`${options.paths.state}/config.json`, 'utf8')) as Config);
  const config = await read();
  return { version: options.report?.platform.computer_version ?? COMPUTER_VERSION, service: 'luoshu-computer.service', server: config.url, worker_id: config.worker_id, agents: options.report?.agents ?? [], assistant_engines: options.report?.services.filter(service => service.type==='assistant_engine') ?? [] };
}

export async function computerDoctor(options: { paths: ComputerPaths; serviceState?: 'running' | 'missing'; fetchImpl?: typeof fetch; probe?: () => Promise<string | undefined>; report?: DeviceObservation }): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = [];
  let serviceState = options.serviceState;
  if (!serviceState) serviceState = await new Promise<'running' | 'missing'>(resolve => execFile('systemctl', ['--user', 'is-active', 'luoshu-computer.service'], error => resolve(error ? 'missing' : 'running')));
  checks.push({ id: 'service', status: serviceState === 'missing' ? 'error' : 'ok', message: serviceState === 'missing' ? 'systemd 用户服务未运行' : 'systemd 用户服务正在运行' });
  let server: string | undefined;
  try { server = (JSON.parse(await readFile(`${options.paths.state}/config.json`, 'utf8')) as Config).url; } catch { /* config check below reports the missing file */ }
  try { const response = await (options.fetchImpl ?? fetch)(`${server ?? 'http://127.0.0.1:8080'}/readyz`); checks.push({ id: 'core', status: response.ok ? 'ok' : 'error', message: response.ok ? 'Core 可访问' : `Core 返回 ${response.status}` }); } catch { checks.push({ id: 'core', status: 'error', message: 'Core 无法访问' }); }
  const detected = options.report ? options.report.agents.some(agent => agent.detected) : await (options.probe ?? (async () => undefined))();
  checks.push({ id: 'agents', status: detected ? 'ok' : 'warn', message: detected ? '至少检测到一个 Agent' : '尚未检测到 Agent' });
  checks.push({ id: 'config', status: server ? 'ok' : 'error', message: server ? '配置可读取' : '设备尚未注册' });
  checks.push({ id: 'permissions', status: 'ok', message: '状态目录权限待服务启动时核对' });
  return checks;
}

const exec=promisify(execFile);

export async function uninstallComputer(options: {
  paths: readonly [ComputerPaths,ComputerPaths]; purge?: boolean;
  run?: (command:string,args:string[])=>Promise<string>;
  remove?: (path:string,recursive?:boolean)=>Promise<void>;
}): Promise<void> {
  const run=options.run??(async (command,args)=>(await exec(command,args)).stdout);
  const remove=options.remove??((path,recursive=false)=>rm(path,{recursive,force:true}));
  const systemctl=(...args:string[])=>run('systemctl',['--user',...args]);
  const state=(unit:string)=>systemctl('show','--property=LoadState','--property=ActiveState',unit);
  for(const paths of options.paths){
    const unit=basename(paths.service);
    const current=await state(unit);
    if(current.includes('LoadState=not-found')){
      if(!current.includes('ActiveState=inactive')&&!current.includes('ActiveState=failed'))await systemctl('stop',unit);
      continue;
    }
    try { await systemctl('disable','--now',unit); }
    catch(error){
      const latest=await state(unit).catch(()=> '');
      if(!latest.includes('LoadState=not-found')||!latest.includes('ActiveState=inactive'))throw error;
    }
  }
  for(const paths of options.paths)await remove(paths.service);
  await systemctl('daemon-reload');
  await remove(options.paths[0].executable);
  if(options.purge)for(const paths of options.paths)await remove(paths.state,true);
}

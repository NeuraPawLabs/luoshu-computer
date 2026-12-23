import {lstat, mkdir, readFile, rm} from 'node:fs/promises';
import {join} from 'node:path';
import {z} from 'zod';
import {OwnerAccess} from '../development/owner-access.js';
import {nativeDevelopmentOriginSchema} from '../protocol/native-development.js';
import {lockWorkerConfig} from '../runtime/config-lock.js';
import {clearEnrollmentIdentity, enrollmentIdentity, loadWorkerConfig, writeWorkerConfig, type WorkerConfig} from '../runtime/environment.js';
import type {ComputerPaths} from './paths.js';
import {validateComputerReleaseSource} from './releases.js';
import {installUserService} from './service.js';
import {installRootAuditService} from './audit-service.js';
import {userInfo} from 'node:os';

export interface SetupOptions {
  server: string;
  code: string;
  name: string;
  releaseUrl?: string;
  releaseKey?: string;
  replace?: boolean;
  paths: ComputerPaths;
  run?: (command: string, args: string[]) => Promise<void> | void;
}

const enrolledDevice = z.object({device_id: z.uuid(), status: z.literal('active'), owner_id: z.string().min(1).max(512)});

async function enroll(options: SetupOptions, url: string, name: string): Promise<WorkerConfig> {
  const release = await computerReleaseSetup(options);
  const access = new OwnerAccess(options.paths.state);
  try {
    const prior = access.binding();
    if (prior && prior.issuer !== url) throw Error('Worker state already contains an owner binding for another server');
    const identity = await enrollmentIdentity(options.paths.state, url);
    const response = await fetch(`${url}/api/devices/join`, {
      method: 'POST', headers: {'content-type': 'application/json'},
      body: JSON.stringify({code: options.code, name, public_key: identity.publicKey}),
      redirect: 'error', signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw Error(`Device registration failed (${response.status})`);
    }
    const {device_id, owner_id} = enrolledDevice.parse(await response.json());
    const {binding_id} = access.bindDevelopment({issuer: url, subject: owner_id}, device_id);
    const config = {...release, worker_id: device_id, owner_id, binding_id, identity, url};
    await writeWorkerConfig(options.paths.state, config);
    return config;
  } finally { access.close(); }
}

export async function setupComputer(options: SetupOptions): Promise<{workerId: string; status: 'active'; service: 'started'}> {
  if (process.getuid?.() === 0) throw Error('Run setup as the owner account without sudo');
  const {origin} = new URL(options.server);
  if (options.server !== origin && options.server !== `${origin}/`) throw Error('Expected the Luoshu server origin');
  const url = nativeDevelopmentOriginSchema.parse(origin);
  const name = z.string().trim().min(1).max(100).parse(options.name);
  const {state} = options.paths;
  await mkdir(state, {recursive: true, mode: 0o700});
  await assertWorkerStateDirectory(state);
  const unlock = await lockWorkerConfig(state);
  let config: WorkerConfig;
  try {
    let previous = await loadWorkerConfig(state).catch(error => {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    });
    if (previous && options.replace) {
      const access = new OwnerAccess(state);
      try { access.unbind(); } finally { access.close(); }
      await clearEnrollmentIdentity(state);
      await rm(join(state, 'config.json'), {force:true});
      previous = undefined;
    }
    if (previous && previous.url !== url) throw Error('Worker already configured for another server');
    if (previous) {
      const access = new OwnerAccess(state);
      try { assertWorkerEnrollment(access, previous); } finally { access.close(); }
    }
    config = previous ?? await enroll(options, url, name);
    await clearEnrollmentIdentity(state);
  } finally { await unlock(); }
  if(options.run===undefined){
    const runRoot=async(command:string,args:string[])=>{
      const {execFile}=await import('node:child_process');
      await new Promise<void>((resolve,reject)=>execFile('sudo',[command,...args],error=>error?reject(error):resolve()));
    };
    await installRootAuditService(options.paths,userInfo().username,runRoot);
  }
  await installUserService(options.paths, options.run);
  return {workerId: config.worker_id, status: 'active', service: 'started'};
}

export async function assertWorkerStateDirectory(state: string): Promise<void> {
  const stateInfo = await lstat(state);
  if (!stateInfo.isDirectory() || stateInfo.uid !== process.getuid?.() || (stateInfo.mode & 0o077)) {
    throw Error('Unsafe Worker state directory');
  }
}

export function assertWorkerEnrollment(access: OwnerAccess, config: WorkerConfig): void {
  const binding = access.developmentBinding();
  if (!binding || binding.issuer !== config.url || binding.origin !== config.url || binding.subject !== config.owner_id ||
    binding.device_id !== config.worker_id || binding.binding_id !== config.binding_id) {
    throw Error('Worker state no longer matches this enrollment');
  }
}

async function computerReleaseSetup(options: Pick<SetupOptions,'releaseUrl'|'releaseKey'|'paths'>) {
  if ((options.releaseUrl !== undefined) !== (options.releaseKey !== undefined)) throw Error('Computer release URL and key file must be specified together');
  let releasePublicKey = options.releaseKey === undefined ? undefined : await readFile(options.releaseKey, 'utf8');
  let releaseRepository: string | undefined;
  if (options.releaseUrl === undefined) {
    try {
      const source = JSON.parse(await readFile(join(options.paths.root, 'release-source.json'), 'utf8'));
      if (!source || typeof source !== 'object' || Array.isArray(source) || Object.keys(source).some(key => !['repository','public_key'].includes(key)) || typeof source.repository !== 'string' || typeof source.public_key !== 'string') throw Error('Invalid local Computer release source');
      releaseRepository = source.repository;
      releasePublicKey = source.public_key;
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  const release = {release_url: options.releaseUrl, release_repository: releaseRepository, release_public_key: releasePublicKey};
  validateComputerReleaseSource(release);
  return release;
}

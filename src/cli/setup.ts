import type {CodexSandboxMode} from '../protocol/index.js';
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import {join} from 'node:path';
import {lockAccountExecution} from '../runtime/account-execution-lock.js';
import { pairWorker } from '../runtime/client.js';
import {validateComputerReleaseSource} from './releases.js';
import type { ComputerPaths } from './paths.js';
import { installUserService, type ServiceFileOps } from './service.js';

export interface SetupResult { workerId: string; status: string; service: 'started' }
export interface SetupOptions {
  server: string; code: string; capacity?: number; releaseUrl?: string; releaseKey?: string; maintenanceRoot?:string; developmentRoots?:string[]; codexSandbox?:CodexSandboxMode; paths: ComputerPaths;
  pair?: typeof pairWorker;
  lockAccount?:()=>Promise<()=>Promise<void>>;
  writeFile?: typeof writeFile; mkdir?: typeof mkdir; chmod?: typeof chmod; rename?: typeof rename;
  run?: (command: string, args: string[]) => Promise<void> | void;
}

function validateServer(server: string): void {
  const url = new URL(server);
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (!loopback && url.protocol !== 'https:') throw new Error('Computer server URL must use HTTPS outside loopback');
}

export async function connectTaskService(options: SetupOptions): Promise<SetupResult> {
  validateServer(options.server);
  const {release_url:releaseUrl, release_repository:releaseRepository, release_public_key:releasePublicKey} = await computerReleaseSetup(options);
  const capacity = options.capacity ?? 1;
  if (!Number.isInteger(capacity) || capacity < 1 || capacity > 16) throw new Error('Capacity must be an integer from 1 to 16');
  const pair = options.pair ?? pairWorker;
  const release = await (options.lockAccount ?? (()=>lockAccountExecution('engine')))();
  const result = await pair({ stateDir: options.paths.state, url: options.server, code: options.code, capacity,
    releaseUrl, releaseRepository, releasePublicKey, codexSandbox:options.codexSandbox, developmentRoots: options.developmentRoots, maintenanceRoots: options.maintenanceRoot ? [options.maintenanceRoot] : [] }).finally(release);
  await (options.mkdir ?? mkdir)(options.paths.state, { recursive: true, mode: 0o700 });
  const io: ServiceFileOps = { writeFile: options.writeFile, mkdir: options.mkdir, chmod: options.chmod, rename: options.rename };
  await installUserService(options.paths, options.run, io);
  return { workerId: result.workerId, status: result.status, service: 'started' };
}

export async function computerReleaseSetup(options:Pick<SetupOptions,'releaseUrl'|'releaseKey'|'paths'>) {
  if ((options.releaseUrl !== undefined) !== (options.releaseKey !== undefined)) throw new Error('Computer release URL and key file must be specified together');
  let releasePublicKey = options.releaseKey === undefined ? undefined : await readFile(options.releaseKey, 'utf8');
  let releaseRepository: string | undefined;
  if (options.releaseUrl === undefined) {
    try {
      const source = JSON.parse(await readFile(join(options.paths.root,'release-source.json'),'utf8'));
      if (!source || typeof source !== 'object' || Array.isArray(source) || Object.keys(source).some(key=>!['repository','public_key'].includes(key)) || typeof source.repository !== 'string' || typeof source.public_key !== 'string') throw Error('Invalid local Computer release source');
      releaseRepository = source.repository; releasePublicKey = source.public_key;
    } catch (error) {if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;}
  }
  validateComputerReleaseSource({release_url: options.releaseUrl, release_repository:releaseRepository, release_public_key: releasePublicKey});
  return {release_url: options.releaseUrl, release_repository:releaseRepository, release_public_key:releasePublicKey};
}

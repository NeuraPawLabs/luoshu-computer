import { createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID } from 'node:crypto';
import { access, open, readdir, writeFile, rm } from 'node:fs/promises';
import { constants, renameSync } from 'node:fs';
import { arch, platform, userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import {z} from 'zod';
import {nativeDevelopmentOriginSchema} from '../protocol/native-development.js';
import {deviceObservationSchema, PROTOCOL_VERSION, type AgentId, type DeviceObservation } from '../protocol/index.js';
import { COMPUTER_VERSION } from '../cli/version.js';
import {readDevelopmentEnvironment} from '../development/local-environment.js';
import {validateComputerReleaseSource} from '../cli/releases.js';
import {assertSystemdUserAvailable} from '../engines/native-systemd-supervisor.js';
import {CodexAppServerClient} from '../engines/codex-rpc.js';
import {requiredDeviceEngineFeatures,type DeviceEngineFeature} from '../protocol/assistant-engine.js';

const execFileAsync = promisify(execFile);
const TOOLS = { git: ['--version'], node: ['--version'], codex: ['--version'], opencode: ['--version'], pi: ['--version'], claude_code: ['--version'] } as const;
const AGENT_COMMANDS: Partial<Record<AgentId,string>> = {claude_code:'claude'};

export interface EnvironmentOptions {
  computerVersion?: string;
  probe?: (tool: keyof typeof TOOLS) => Promise<string | undefined>;
  agentPaths?: Partial<Record<AgentId, string>>;
  nativeAudit?: () => Promise<AssistantAuditStatus>;
}

export type AssistantAuditStatus = 'ready' | 'login_required' | 'permissions_unavailable' | 'protocol_unsupported' | 'supervisor_unavailable';

export async function auditCodexEngine(options: {executable: string; cwd: string; env: NodeJS.ProcessEnv}): Promise<AssistantAuditStatus> {
  try { await assertSystemdUserAvailable(); }
  catch { return 'supervisor_unavailable'; }
  const client = new CodexAppServerClient({executable: options.executable, cwd: options.cwd, env: options.env});
  try {
    await client.runtimeExecutable();
    await client.initialize({clientInfo: {name: 'luoshu-computer', version: COMPUTER_VERSION}, capabilities: {experimentalApi: true}});
    await client.readAccount();
    return 'ready';
  } catch (error) {
    const code = (error as {code?: unknown}).code;
    if (code === 'CODEX_LOGIN_REQUIRED') return 'login_required';
    if (code === 'SUPERVISOR_UNAVAILABLE') return 'supervisor_unavailable';
    if (code === 'CODEX_RPC_PROTOCOL_ERROR' || code === 'CODEX_PROTOCOL_ERROR') return 'protocol_unsupported';
    return 'permissions_unavailable';
  } finally {
    await client.close().catch(() => undefined);
  }
}

const identitySchema = z.strictObject({publicKey: z.string(), privateKey: z.string()}).refine(identity => {
  try {
    const privateKey = createPrivateKey(identity.privateKey);
    return privateKey.asymmetricKeyType === 'ed25519' &&
      createPublicKey(privateKey).export({type: 'spki', format: 'pem'}) === identity.publicKey;
  } catch { return false; }
}, 'Invalid Ed25519 device identity');

const agentPath = z.string().min(1).max(4096).startsWith('/').refine(path => !/[\x00-\x1f\x7f]/.test(path));
const workerConfigSchema = z.object({
  agent_paths: z.strictObject({codex:agentPath.optional(),opencode:agentPath.optional(),pi:agentPath.optional(),claude_code:agentPath.optional()}).optional(),
  model_direct_host: z.union([z.ipv4(),z.ipv6()]).nullable().optional(),
  worker_id: z.uuid(),
  owner_id: z.string().min(1).max(512),
  binding_id: z.uuid(),
  identity: identitySchema,
  url: nativeDevelopmentOriginSchema,
  release_url: z.string().optional(),
  release_repository: z.string().optional(),
  release_public_key: z.string().optional(),
});
export type WorkerConfig = z.infer<typeof workerConfigSchema>;
export type WorkerIdentity = z.infer<typeof identitySchema>;

async function defaultProbe(tool: keyof typeof TOOLS): Promise<string | undefined> {
  const command=AGENT_COMMANDS[tool as AgentId]??tool;
  try { return (await execFileAsync(command, TOOLS[tool], { timeout: 5_000, maxBuffer: 16_384 })).stdout.trim(); }
  catch { return undefined; }
}

async function executable(path: string): Promise<boolean> {
  try { await access(path, constants.X_OK); return true; } catch { return false; }
}

/** Resolve Agent binaries so the systemd service does not depend on an interactive shell PATH. */
export async function resolveAgentPaths(options: { agentPaths?: Partial<Record<AgentId, string>>; envPath?: string; home?: string; refreshMissing?: boolean } = {}): Promise<Partial<Record<AgentId, string>>> {
  const home = options.home ?? process.env.HOME ?? '';
  const directories = (options.envPath ?? process.env.PATH ?? '').split(':').filter(Boolean);
  if (home) {
    directories.push(join(home, '.local', 'bin'), join(home, '.bun', 'bin'), join(home, 'n', 'bin'), join(home, '.opencode', 'bin'));
    try {
      const versions = await readdir(join(home, '.nvm', 'versions', 'node'), { withFileTypes: true });
      for (const version of versions.filter(entry => entry.isDirectory()).sort((a, b) => b.name.localeCompare(a.name))) directories.push(join(home, '.nvm', 'versions', 'node', version.name, 'bin'));
    } catch { /* NVM is optional. */ }
  }
  const result: Partial<Record<AgentId, string>> = {};
  for (const agent of ['codex', 'opencode', 'pi', 'claude_code'] as AgentId[]) {
    const command=AGENT_COMMANDS[agent]??agent;
    const configured = options.agentPaths?.[agent];
    if (configured && !options.refreshMissing || configured && await executable(resolve(configured))) { result[agent] = resolve(configured); continue; }
    for (const directory of directories) {
      const candidate = join(directory, command);
      if (await executable(candidate)) { result[agent] = candidate; break; }
    }
  }
  return result;
}

export function agentEnvironmentPath(agentPaths: Partial<Record<AgentId, string>>, currentPath = process.env.PATH ?? ''): string {
  return [...new Set([...Object.values(agentPaths).filter((value): value is string => Boolean(value)).map(path => dirname(path)), ...currentPath.split(':').filter(Boolean)])].join(':');
}

function version(value: string): string { return value.match(/\d+(?:\.\d+){0,3}/)?.[0] ?? value.slice(0, 120); }

export async function buildEnvironmentReport(options: EnvironmentOptions): Promise<DeviceObservation> {
  const probe = options.probe ?? (async (tool:keyof typeof TOOLS)=>{ const path=options.agentPaths?.[tool as AgentId]; if(!path)return defaultProbe(tool); try{return (await execFileAsync(path,TOOLS[tool],{timeout:5_000,maxBuffer:16_384})).stdout.trim();}catch{return undefined;} });
  const entries = await Promise.all((Object.keys(TOOLS) as (keyof typeof TOOLS)[]).map(async tool => [tool, await probe(tool)] as const));
  const detected: Record<string,string> = {};
  for (const [tool, found] of entries) if (found) detected[tool] = version(found);
  const ids:AgentId[]=['codex','opencode','pi','claude_code'];
  const agents=ids.map(id=>({id,version:detected[id]??null,detected:Boolean(detected[id])}));
  const software=Object.entries(detected).map(([id,ver])=>({id,version:ver,detected:true}));
  const assistant_engines: DeviceObservation['assistant_engines']=detected.codex ? [{
    agent:'codex' as const,
    agent_version:detected.codex,
    adapter_version:null,
    status:'unavailable' as const,
    reason:'adapter_missing' as const,
    features:[] as DeviceEngineFeature[],
  }] : [];
  if (detected.codex && options.nativeAudit) {
    const status=await options.nativeAudit();
    const ready=status==='ready';
    assistant_engines[0]={agent:'codex',agent_version:detected.codex,adapter_version:ready?1:null,status:ready?'ready':'unavailable',reason:ready?null:status,features:ready?[...requiredDeviceEngineFeatures]:[]};
  }
  const report={protocol_version:PROTOCOL_VERSION,report_revision:1,platform:{os:platform(),arch:arch(),computer_version:options.computerVersion??COMPUTER_VERSION},software,agents,assistant_engines};
  return deviceObservationSchema.parse(report);
}

export async function describeWorker(config: WorkerConfig, options: {nativeAudit?: (params: {executable: string; cwd: string; env: NodeJS.ProcessEnv}) => Promise<AssistantAuditStatus>} = {}): Promise<DeviceObservation> {
  const home = userInfo().homedir;
  const environment = await readDevelopmentEnvironment(home).catch(() => process.env);
  const agentPaths = await resolveAgentPaths({agentPaths: config.agent_paths, envPath: environment.PATH});
  const env = {...environment, PATH: agentEnvironmentPath(agentPaths, environment.PATH)};
  return buildEnvironmentReport({nativeAudit: agentPaths.codex && options.nativeAudit ? () => options.nativeAudit!({executable:agentPaths.codex!,cwd:home,env}) : undefined, probe: async tool => {
    try {
      const executable = agentPaths[tool as AgentId] ?? AGENT_COMMANDS[tool as AgentId] ?? tool;
      return (await execFileAsync(executable, TOOLS[tool], {cwd: home, env, timeout: 5_000, maxBuffer: 16_384})).stdout.trim();
    } catch { return undefined; }
  }});
}

export function createIdentity(): WorkerIdentity {
  return generateKeyPairSync('ed25519', {
    publicKeyEncoding: {type: 'spki', format: 'pem'}, privateKeyEncoding: {type: 'pkcs8', format: 'pem'},
  });
}

async function writePrivateJson(path: string, value: unknown, signal?: AbortSignal): Promise<void> {
  const temporary = `${path}.new-${randomUUID()}`;
  try {
    await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, {mode: 0o600, flag: 'wx'});
    signal?.throwIfAborted();
    renameSync(temporary, path);
  } finally { await rm(temporary, {force: true}); }
}

async function readPrivateJson(path: string): Promise<unknown> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o077)) throw Error('Unsafe Worker config file');
    return JSON.parse(await file.readFile('utf8'));
  } finally { await file.close(); }
}

/** Caller holds the configuration lock. Keep a stable key if the join response is lost. */
export async function enrollmentIdentity(stateDir: string, url: string): Promise<WorkerIdentity> {
  const path = join(stateDir, 'enrollment-key.json');
  const pending = await readPrivateJson(path).catch(error => {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  });
  if (pending !== undefined) {
    const saved = z.strictObject({url: nativeDevelopmentOriginSchema, identity: identitySchema}).parse(pending);
    if (saved.url !== url) throw Error('Worker enrollment is already pending for another server');
    return saved.identity;
  }
  const identity = createIdentity();
  await writePrivateJson(path, {url, identity});
  return identity;
}

export async function clearEnrollmentIdentity(stateDir: string): Promise<void> {
  await rm(join(stateDir, 'enrollment-key.json'), {force: true});
}

/** Caller holds the configuration lock. */
export async function writeWorkerConfig(stateDir: string, config: WorkerConfig, signal?: AbortSignal): Promise<void> {
  await writePrivateJson(join(stateDir, 'config.json'), validateWorkerConfig(config), signal);
}

export async function loadWorkerConfig(stateDir: string): Promise<WorkerConfig> {
  return validateWorkerConfig(await readPrivateJson(join(stateDir, 'config.json')));
}

function validateWorkerConfig(value: unknown): WorkerConfig {
  const config = workerConfigSchema.parse(value);
  validateComputerReleaseSource(config);
  return config;
}

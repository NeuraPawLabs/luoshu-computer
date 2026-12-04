import {createPublicKey, randomUUID} from 'node:crypto';
import {createServer} from 'node:http';
import {mkdir, mkdtemp, readFile, rm, stat, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {expect, test} from 'vitest';
import {runDevelopmentLifecycle} from '../../src/cli/development-daemon.js';
import {parseComputerCommand} from '../../src/cli/index.js';
import {resolveComputerPaths} from '../../src/cli/paths.js';
import {setupDevelopmentComputer} from '../../src/cli/development-setup.js';
import {connectTaskService} from '../../src/cli/setup.js';
import {loadWorkerConfig} from '../../src/runtime/environment.js';
import {loadDevelopmentConfig} from '../../src/cli/development-config.js';
import {OwnerAccess} from '../../src/development/owner-access.js';

const args = ['setup', '--server', 'https://console.example.test', '--code', 'one-time-code', '--name', 'Home PC'];

test('setup and task attachment use different commands', () => {
  expect(parseComputerCommand(args)).toMatchObject({command:'setup'});
  expect(parseComputerCommand([...args, '--development-root', '/work'])).toMatchObject({developmentRoots:['/work']});
  expect(() => parseComputerCommand([...args, '--capacity', '4'])).toThrow(/Unknown/);
  expect(() => parseComputerCommand([...args, '--maintenance-root', '/work'])).toThrow(/Unknown/);
  expect(parseComputerCommand(['connect-tasks','--server','https://console.example.test','--code','one-use','--capacity','4'])).toMatchObject({command:'connect-tasks',capacity:4});
});

async function fixture() {
  const home = await mkdtemp(join(tmpdir(), 'computer-development-profile-'));
  const paths = resolveComputerPaths(home, 'development');
  const lockDir = join(home,'.local','state','luoshu-account-execution');
  const deviceId = randomUUID(), ownerId = randomUUID();
  const requests: {url?: string; payload: Record<string, string>}[] = [];
  let dropReply = false;
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const payload = JSON.parse(Buffer.concat(chunks).toString()) as Record<string, string>;
    requests.push({url: request.url, payload});
    if(dropReply){dropReply=false;response.destroy();return;}
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify(request.url==='/api/devices/task-join'
      ? {device_id:deviceId,name:'Home PC'}
      : {device_id:deviceId,status:'active',owner_id:ownerId}));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const issuer = `http://127.0.0.1:${(server.address() as {port: number}).port}`;
  const controls: string[][] = [];
  const options = {paths, home, server: issuer, code: 'local-once', name: ' Home PC ',
    run: async (_program: string, args: string[]) => {controls.push(args);}};
  return {paths, home, issuer, deviceId, ownerId, requests, controls, options, lockDir, dropNextReply:()=>{dropReply=true;},
    close: async () => {
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      await rm(home, {recursive:true, force:true});
    }};
}

test('enrolls and starts the development service with no stored registration code', async () => {
  const f = await fixture();
  try {
    const result = await setupDevelopmentComputer(f.options);
    expect(result).toMatchObject({workerId:f.deviceId, status:'active', service:'started'});
    expect(f.requests).toEqual([{url:'/api/devices/join', payload:{name:'Home PC', code:'local-once', public_key:expect.any(String)}}]);
    expect(createPublicKey(f.requests[0].payload.public_key).asymmetricKeyType).toBe('ed25519');
    const text = await readFile(join(f.paths.state, 'development.json'), 'utf8');
    expect(text).not.toContain('local-once');
    expect((await stat(join(f.paths.state, 'development.json'))).mode & 0o777).toBe(0o600);
    expect((await stat(join(f.paths.state, 'identity.json'))).mode & 0o777).toBe(0o600);
    const config = await loadDevelopmentConfig(f.paths.state);
    expect(config).toMatchObject({device_id:f.deviceId, issuer:f.issuer, roots:[f.home], name:'Home PC'});
    const access = new OwnerAccess(f.paths.state);
    try { expect(access.developmentBinding()).toMatchObject({issuer:f.issuer, origin:f.issuer, subject:f.ownerId, device_id:f.deviceId, binding_id:config.binding_id}); }
    finally { access.close(); }
    expect(f.paths.state).not.toBe(resolveComputerPaths(f.home).state);
    expect(await readFile(f.paths.service,'utf8')).toContain('development-daemon');
    expect(f.controls).toEqual([['--user','daemon-reload'], ['--user','enable','--now', 'luoshu-computer-development.service']]);
  } finally { await f.close(); }
});

test('old task account markers do not block development registration', async () => {
  const f = await fixture();
  try {
    await mkdir(f.lockDir,{recursive:true,mode:0o700});
    await writeFile(join(f.lockDir,'engine-execution'),'old task account');
    await writeFile(join(f.lockDir,'isolated-tasks'),'old team task account');
    await expect(setupDevelopmentComputer(f.options)).resolves.toMatchObject({workerId:f.deviceId});
    expect(f.requests).toHaveLength(1);
  } finally { await f.close(); }
});

test('the same account can configure both services with separate identities',async()=>{
  const f=await fixture();
  try {
    const tasks=resolveComputerPaths(f.home);
    await setupDevelopmentComputer(f.options);
    const task=await connectTaskService({paths:tasks,server:f.issuer,code:'task-once',run:f.options.run});
    expect(task.workerId).toBe(f.deviceId);
    expect((await loadWorkerConfig(tasks.state)).worker_id).toBe(f.deviceId);
    const [developmentRequest,taskRequest]=f.requests;
    expect(taskRequest).toMatchObject({url:'/api/devices/task-join',payload:{code:'task-once'}});
    expect(taskRequest.payload).not.toHaveProperty('isolated');
    expect(taskRequest.payload.public_key).not.toBe(developmentRequest.payload.public_key);
    expect(f.requests).toHaveLength(2);
    const calls:string[][]=[];
    const config=await loadDevelopmentConfig(f.paths.state);
    await runDevelopmentLifecycle({command:'restart'},f.paths,config,async args=>{calls.push(args);return '';},tasks);
    expect(calls).toEqual([['restart','luoshu-computer-development.service','luoshu-computer.service']]);
  } finally {await f.close();}
});

test('after service startup failure, setup retries without consuming a second code', async () => {
  const f = await fixture();
  try {
    const work = join(f.home, 'repos');
    await mkdir(work);
    const options = {...f.options, developmentRoots:[work]};
    await expect(setupDevelopmentComputer({...options, run: () => { throw new Error('systemd unavailable'); }})).rejects.toThrow('systemd unavailable');
    await expect(setupDevelopmentComputer(options)).resolves.toMatchObject({workerId:f.deviceId, service:'started'});
    expect(f.requests).toHaveLength(1);
    expect((await loadDevelopmentConfig(f.paths.state)).roots).toEqual([work]);
  } finally { await f.close(); }
});

test('development installs and uses the same signed launcher and version directory as task mode', async () => {
  const f = await fixture();
  try {
    const installed = resolveComputerPaths(f.home);
    expect(f.paths.root).toBe(installed.root);
    expect(f.paths.executable).toBe(installed.executable);
    expect(f.paths.current).toBe(installed.current);
    expect(f.paths.state).not.toBe(installed.state);
    expect(f.paths.service).not.toBe(installed.service);
  } finally { await f.close(); }
});


test('lost join response preserves the Ed25519 identity used for the retry', async () => {
  const f = await fixture();
  try {
    f.dropNextReply();
    await expect(setupDevelopmentComputer(f.options)).rejects.toThrow();
    await expect(setupDevelopmentComputer(f.options)).resolves.toMatchObject({workerId:f.deviceId});
    expect(f.requests).toHaveLength(2);
    expect(f.requests[0].payload.public_key).toBe(f.requests[1].payload.public_key);
  } finally { await f.close(); }
});

test('development lifecycle addresses its own systemd unit',async()=>{
  const f = await fixture();
  try {
    await setupDevelopmentComputer(f.options);
    const config=await loadDevelopmentConfig(f.paths.state), calls:string[][]=[];
    const control=async(args:string[])=>{calls.push(args);return 'active\n';};
    await runDevelopmentLifecycle({command:'start'},f.paths,config,control);
    await runDevelopmentLifecycle({command:'restart'},f.paths,config,control);
    await runDevelopmentLifecycle({command:'stop'},f.paths,config,control);
    expect(calls).toEqual([
      ['start','luoshu-computer-development.service'],['restart','luoshu-computer-development.service'],
      ['stop','luoshu-computer-development.service'],
    ]);
  } finally { await f.close(); }
});

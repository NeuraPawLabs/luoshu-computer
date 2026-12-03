import {createPublicKey, randomUUID} from 'node:crypto';
import {createServer} from 'node:http';
import {access as checkFile, mkdir, mkdtemp, readFile, rm, stat, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {expect, test} from 'vitest';
import {runDevelopmentLifecycle} from '../../src/cli/development-daemon.js';
import {parseComputerCommand} from '../../src/cli/index.js';
import {resolveComputerPaths} from '../../src/cli/paths.js';
import {setupDevelopmentComputer} from '../../src/cli/development-setup.js';
import {loadDevelopmentConfig} from '../../src/cli/development-config.js';
import {OwnerAccess} from '../../src/development/owner-access.js';
import {lockAccountExecution} from '../../src/runtime/account-execution-lock.js';

const args = ['setup', '--mode', 'development', '--server', 'https://console.example.test', '--code', 'one-time-code', '--name', 'Home PC'];

test('setup accepts the development profile while task mode retains its options', () => {
  expect(parseComputerCommand(args)).toMatchObject({command:'setup', mode:'development'});
  expect(parseComputerCommand([...args, '--development-root', '/work'])).toMatchObject({developmentRoots:['/work']});
  expect(() => parseComputerCommand([...args, '--capacity', '4'])).toThrow(/task|development/);
  expect(() => parseComputerCommand([...args, '--maintenance-root', '/work'])).toThrow(/task|development/);
  expect(parseComputerCommand(args.map(value => value === 'development' ? 'tasks' : value))).toMatchObject({command:'setup', mode:'tasks'});
});

async function fixture() {
  const home = await mkdtemp(join(tmpdir(), 'computer-development-profile-'));
  const paths = resolveComputerPaths(home, 'development');
  const lockDir = join(home, 'account-lock');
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
    response.end(JSON.stringify({device_id: deviceId, status: 'active', owner_id: ownerId}));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const issuer = `http://127.0.0.1:${(server.address() as {port: number}).port}`;
  const controls: string[][] = [];
  const options = {paths, home, server: issuer, code: 'local-once', name: ' Home PC ',
    lockAccount: () => lockAccountExecution('native', lockDir),
    run: async (_program: string, args: string[]) => {
      controls.push(args);
      if (args.includes('enable')) {
        const unlock = await lockAccountExecution('native', lockDir);
        await unlock();
      }
    }};
  return {paths, home, issuer, deviceId, ownerId, requests, controls, options, lockDir, dropNextReply:()=>{dropReply=true;},
    close: async () => {
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      await rm(home, {recursive:true, force:true});
    }};
}

test('enrolls and starts a dedicated development account service with no stored registration code', async () => {
  const f = await fixture();
  try {
    const result = await setupDevelopmentComputer(f.options);
    expect(result).toMatchObject({workerId:f.deviceId, status:'active', service:'started'});
    expect(f.requests).toEqual([{url:'/api/devices/join', payload:{mode:'development', name:'Home PC', code:'local-once', public_key:expect.any(String)}}]);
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

test('does not consume an enrollment code for the account used for Engine tasks', async () => {
  const f = await fixture();
  try {
    const release = await lockAccountExecution('engine', f.lockDir);
    await release();
    await expect(setupDevelopmentComputer(f.options)).rejects.toThrow(/separate OS account/);
    expect(f.requests).toHaveLength(0);
  } finally { await f.close(); }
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

test('development lifecycle addresses only its systemd unit and preserves shared launcher',async()=>{
  const f = await fixture();
  try {
    await setupDevelopmentComputer(f.options);
    const taskPaths=resolveComputerPaths(f.home);
    await mkdir(taskPaths.state,{recursive:true});
    await writeFile(join(taskPaths.state,'task-file'),'task-state');
    await mkdir(join(f.home,'.local','bin'),{recursive:true});
    await writeFile(f.paths.executable,'signed-launcher');
    const config=await loadDevelopmentConfig(f.paths.state), calls:string[][]=[];
    const control=async(args:string[])=>{calls.push(args);return 'active\n';};
    await runDevelopmentLifecycle({command:'start'},f.paths,config,control);
    await runDevelopmentLifecycle({command:'restart'},f.paths,config,control);
    await runDevelopmentLifecycle({command:'stop'},f.paths,config,control);
    await runDevelopmentLifecycle({command:'uninstall',purge:true},f.paths,config,control);
    expect(calls).toEqual([
      ['start','luoshu-computer-development.service'],['restart','luoshu-computer-development.service'],
      ['stop','luoshu-computer-development.service'],['disable','--now','luoshu-computer-development.service'],['daemon-reload'],
    ]);
    expect(await readFile(f.paths.executable,'utf8')).toBe('signed-launcher');
    expect(await readFile(join(taskPaths.state,'task-file'),'utf8')).toBe('task-state');
    await expect(checkFile(f.paths.state)).rejects.toMatchObject({code:'ENOENT'});
  } finally { await f.close(); }
});

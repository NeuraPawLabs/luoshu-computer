import {createPublicKey, randomUUID} from 'node:crypto';
import {createServer} from 'node:http';
import {mkdtemp, readFile, rm, stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {expect, test} from 'vitest';
import {resolveComputerPaths} from '../../src/cli/paths.js';
import {setupComputer} from '../../src/cli/setup.js';
import {loadWorkerConfig} from '../../src/runtime/environment.js';
import {OwnerAccess} from '../../src/development/owner-access.js';

async function fixture() {
  const home = await mkdtemp(join(tmpdir(), 'computer-development-profile-'));
  const paths = resolveComputerPaths(home);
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
    response.end(JSON.stringify({device_id:deviceId,status:'active',owner_id:ownerId}));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const issuer = `http://127.0.0.1:${(server.address() as {port: number}).port}`;
  const controls: string[][] = [];
  const options = {paths, home, server: issuer, code: 'local-once', name: ' Home PC ',
    run: async (_program: string, args: string[]) => {controls.push(args);}};
  return {paths, home, issuer, deviceId, ownerId, requests, controls, options, dropNextReply:()=>{dropReply=true;},
    close: async () => {
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      await rm(home, {recursive:true, force:true});
    }};
}

test('enrolls and starts the Worker with no stored registration code', async () => {
  const f = await fixture();
  try {
    const result = await setupComputer(f.options);
    expect(result).toMatchObject({workerId:f.deviceId, status:'active', service:'started'});
    expect(f.requests).toEqual([{url:'/api/devices/join', payload:{name:'Home PC', code:'local-once', public_key:expect.any(String)}}]);
    expect(createPublicKey(f.requests[0].payload.public_key).asymmetricKeyType).toBe('ed25519');
    const text = await readFile(join(f.paths.state, 'config.json'), 'utf8');
    expect(text).not.toContain('local-once');
    expect((await stat(join(f.paths.state, 'config.json'))).mode & 0o777).toBe(0o600);
    const config = await loadWorkerConfig(f.paths.state);
    expect(config).toMatchObject({worker_id:f.deviceId, url:f.issuer});
    const access = new OwnerAccess(f.paths.state);
    try { expect(access.developmentBinding()).toMatchObject({issuer:f.issuer, origin:f.issuer, subject:f.ownerId, device_id:f.deviceId, binding_id:config.binding_id}); }
    finally { access.close(); }
    expect(await readFile(f.paths.service,'utf8')).toContain(' daemon');
    expect(f.controls).toEqual([['--user','daemon-reload'], ['--user','enable','--now', 'luoshu-computer.service']]);
  } finally { await f.close(); }
});

test('after service startup failure, setup retries without consuming a second code', async () => {
  const f = await fixture();
  try {
    const options = f.options;
    await expect(setupComputer({...options, run: () => { throw new Error('systemd unavailable'); }})).rejects.toThrow('systemd unavailable');
    await expect(setupComputer(options)).resolves.toMatchObject({workerId:f.deviceId, service:'started'});
    expect(f.requests).toHaveLength(1);
  } finally { await f.close(); }
});

test('lost join response preserves the Ed25519 identity used for the retry', async () => {
  const f = await fixture();
  try {
    f.dropNextReply();
    await expect(setupComputer(f.options)).rejects.toThrow();
    await expect(setupComputer(f.options)).resolves.toMatchObject({workerId:f.deviceId});
    expect(f.requests).toHaveLength(2);
    expect(f.requests[0].payload.public_key).toBe(f.requests[1].payload.public_key);
  } finally { await f.close(); }
});

test('replace setup creates a fresh Worker identity and overwrites local registration', async () => {
  const f = await fixture();
  try {
    await setupComputer(f.options);
    const first = JSON.parse(await readFile(join(f.paths.state, 'config.json'), 'utf8')) as {identity:{publicKey:string}};
    await expect(setupComputer({...f.options,replace:true})).resolves.toMatchObject({workerId:f.deviceId});
    const second = JSON.parse(await readFile(join(f.paths.state, 'config.json'), 'utf8')) as {identity:{publicKey:string}};
    expect(f.requests).toHaveLength(2);
    expect(second.identity.publicKey).not.toBe(first.identity.publicKey);
  } finally { await f.close(); }
});

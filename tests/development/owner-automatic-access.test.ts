import {generateKeyPairSync, randomUUID, sign} from 'node:crypto';
import {createServer, type ServerResponse} from 'node:http';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach, expect, test} from 'vitest';
import {OwnerAccess} from '../../src/development/owner-access.js';
import {startOwnerDevelopmentServer} from '../../src/development/owner-server.js';

const alive: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  while (alive.length) await alive.pop()?.();
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'computer-owner-access-'));
  alive.push(() => rm(root, {recursive: true, force: true}));
  const key = generateKeyPairSync('ed25519');
  let releaseKey: ((response: ServerResponse) => void) | undefined;
  let keyRequests = 0;
  let keyAvailable = true;
  const sendKey = (response: ServerResponse) => {
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({public_key: key.publicKey.export({format: 'pem', type: 'spki'})}));
  };
  const engine = createServer((request, response) => {
    expect(request.url).toBe('/api/device-development/key');
    keyRequests++;
    if (!keyAvailable) { response.writeHead(503).end(); return; }
    if (releaseKey) releaseKey(response);
    else sendKey(response);
  });
  await new Promise<void>(resolve => engine.listen(0, '127.0.0.1', resolve));
  const port = (engine.address() as {port: number}).port;
  const issuer = `http://127.0.0.1:${port}`;
  alive.push(() => new Promise<void>((resolve, reject) => engine.close(error => error ? reject(error) : resolve())));
  const codex = join(root, 'codex');
  await writeFile(codex, '#!/bin/sh\ncat\n', {mode: 0o700});
  const access = new OwnerAccess(root);
  alive.push(async () => access.close());
  const native = await startOwnerDevelopmentServer({stateDir: root, roots: [root], port: 0,
    agentPaths: {codex, opencode: join(root, 'missing-opencode')}});
  alive.push(native.close);
  const owner = {issuer, subject: 'device-owner'};
  const deviceId = randomUUID();
  const configure = () => access.bindDevelopment(owner, deviceId, native.url);
  const makeTicket = (binding: ReturnType<typeof configure>, override = {}, privateKey = key.privateKey) => {
    const now = Date.now();
    const payload = Buffer.from(JSON.stringify({iss: issuer, sub: owner.subject, device_id: deviceId,
      binding_id: binding.binding_id, aud: native.url, iat: now, exp: now + 60_000, jti: randomUUID(), ...override})).toString('base64url');
    return `${payload}.${sign(null, Buffer.from(`luoshu:owner-development:v1:${payload}`), privateKey).toString('base64url')}`;
  };
  const nativePost = (path: string, body: unknown, credential?: string, origin: string | null = issuer) => fetch(`${native.url}/native/v1/${path}`, {
    method: 'POST', headers: {'content-type': 'application/json', ...(origin ? {origin} : {}), ...(credential ? {authorization: `Bearer ${credential}`} : {})},
    body: JSON.stringify(body),
  });
  return {root, native, issuer, owner, deviceId, access, configure, makeTicket, nativePost, keyRequests: () => keyRequests, takeIssuerOffline: () => {keyAvailable = false;},
    pauseKey: () => new Promise<() => void>(resolve => {releaseKey = response => resolve(() => sendKey(response));})};
}

test('exchanges a valid owner ticket once and preserves the local Harness generation', async () => {
  const f = await fixture();
  const old = f.access.preparePair(f.owner);
  const binding = f.configure();
  expect(binding).toEqual({issuer: f.issuer, device_id: f.deviceId, origin: f.native.url, binding_id: expect.any(String)});
  expect(f.configure()).toEqual(binding);
  const ticket = f.makeTicket(binding);
  const responses = await Promise.all([f.nativePost('access', {ticket}), f.nativePost('access', {ticket})]);
  expect(responses.map(response => response.status).sort()).toEqual([200, 401]);
  const accepted = responses.find(response => response.ok)!;
  expect(accepted.headers.get('Access-Control-Allow-Origin')).toBe(f.issuer);
  const body = await accepted.json() as {credential: string; credential_id: string; expires_at: number};
  expect(body).toMatchObject({owner: f.owner, generation: old.generation, device_id: f.deviceId,
    agents: [{id:'codex', version:null, detected:true}, {id:'opencode', version:null, detected:false}]});
  expect(await (await f.nativePost('commands', {action: 'roots'}, body.credential)).json()).toEqual({action: 'roots', roots: [f.root]});
  expect(() => f.access.authenticate(body.credential, body.expires_at)).toThrow(/Unauthorized/);
  f.access.revoke(body.credential_id);
  expect((await f.nativePost('commands', {action:'roots'}, body.credential)).status).toBe(401);
  expect((await f.nativePost('access', {ticket})).status).toBe(401);
  expect(f.keyRequests()).toBe(1);
});

test('checks exact issuer, audience, owner, device, binding, time and browser origin before redemption', async () => {
  const f = await fixture();
  const binding = f.configure();
  const preflight = await fetch(`${f.native.url}/native/v1/access`, {method: 'OPTIONS', headers: {
    origin: f.issuer, 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type',
  }});
  expect(preflight.status).toBe(204);
  expect(preflight.headers.get('Access-Control-Allow-Origin')).toBe(f.issuer);
  const now = Date.now();
  for (const claims of [{iss: 'https://another.test'}, {aud: 'https://another.test'}, {sub: 'shared-admin'},
    {device_id: randomUUID()}, {binding_id: randomUUID()}, {iat: now - 60_500, exp: now - 500}, {iat: now, exp: now + 60_001}]) {
    expect((await f.nativePost('access', {ticket: f.makeTicket(binding, claims)})).status).toBe(401);
  }
  const valid = f.makeTicket(binding);
  expect((await f.nativePost('access', {ticket: valid}, undefined, null)).status).toBe(401);
  expect((await f.nativePost('access', {ticket: valid}, undefined, 'https://other.test')).status).toBe(403);
  expect(f.keyRequests()).toBe(0);
  const invalidSignature = f.makeTicket(binding, {}, generateKeyPairSync('ed25519').privateKey);
  expect((await f.nativePost('access', {ticket: invalidSignature})).status).toBe(401);
  expect((await f.nativePost('access', {ticket: valid})).status).toBe(200);
});

test('unbinding and rebinding while a key request is in flight rejects the old ticket', async () => {
  const f = await fixture();
  const binding = f.configure();
  const keyPending = f.pauseKey();
  const redeeming = f.nativePost('access', {ticket: f.makeTicket(binding)});
  const releaseKey = await keyPending;
  try {
    f.access.unbind();
    expect(f.configure().binding_id).not.toBe(binding.binding_id);
  } finally { releaseKey(); }
  expect((await redeeming).status).toBe(401);
});


test('temporary issuer failure does not invalidate an admitted owner session', async () => {
  const f = await fixture();
  const binding = f.configure();
  const paired = f.access.pair(f.access.preparePair(f.owner).proof);
  f.takeIssuerOffline();
  expect((await f.nativePost('access', {ticket: f.makeTicket(binding)})).status).toBe(503);
  expect((await f.nativePost('commands', {action: 'roots'}, paired.credential)).status).toBe(200);
});

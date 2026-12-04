import {generateKeyPairSync, randomBytes, randomUUID, sign, verify, webcrypto} from 'node:crypto';
import {createServer} from 'node:http';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {WebSocketServer, type WebSocket} from 'ws';
import {expect, test} from 'vitest';
import {OwnerAccess} from '../../src/development/owner-access.js';
import {startOwnerDevelopmentServer} from '../../src/development/owner-server.js';
import {startDevelopmentRelay} from '../../src/development/development-relay.js';

const encoder = new TextEncoder(), decoder = new TextDecoder(), {subtle} = webcrypto;
const encode = (input: ArrayBuffer | Uint8Array) => Buffer.from(new Uint8Array(input)).toString('base64url');
const decode = (input: string) => new Uint8Array(Buffer.from(input, 'base64url'));

type Reply = {type: 'response'; envelope: {iv: string; data: string}} | {type: 'error'};

async function browserClient(deviceId: string, remoteKey: string) {
  const device = await subtle.importKey('raw', decode(remoteKey), {name:'ECDH', namedCurve:'P-256'}, false, []);
  return async (path: 'commands'|'access', body: unknown, authorization?: string) => {
    const id = randomUUID(), ephemeral = await subtle.generateKey({name:'ECDH', namedCurve:'P-256'}, true, ['deriveBits']);
    const publicKey = await subtle.exportKey('raw', ephemeral.publicKey);
    const bits = await subtle.deriveBits({name:'ECDH', public:device}, ephemeral.privateKey, 256);
    const material = await subtle.importKey('raw', bits, 'HKDF', false, ['deriveKey']);
    const info = `luoshu:development-relay:v1:${deviceId}:${id}`;
    const key = await subtle.deriveKey({name:'HKDF', hash:'SHA-256', salt:new Uint8Array(), info:encoder.encode(info)}, material, {name:'AES-GCM',length:256}, false, ['encrypt','decrypt']);
    const iv = new Uint8Array(randomBytes(12));
    const request = encoder.encode(JSON.stringify({path,body:JSON.stringify(body),authorization}));
    const data = await subtle.encrypt({name:'AES-GCM', iv, additionalData:encoder.encode(`${info}:request`)}, key, request);
    return {wire:{type:'request', id, envelope:{public_key:encode(publicKey),iv:encode(iv),data:encode(data)}},
      async open(reply: Reply) {
        expect(reply.type).toBe('response');
        if (reply.type !== 'response') throw Error('Expected encrypted response');
        const bytes = await subtle.decrypt({name:'AES-GCM', iv:decode(reply.envelope.iv), additionalData:encoder.encode(`${info}:response`)}, key, decode(reply.envelope.data));
        const {status,body} = JSON.parse(decoder.decode(bytes)) as {status:number;body:string};
        return {status, body:JSON.parse(body)};
      }};
  };
}

test('relays encrypted owner operations and resumes the same running PTY after transport loss', {timeout: 15_000}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'native-development-relay-'));
  const signer = generateKeyPairSync('ed25519'), device = generateKeyPairSync('ed25519');
  const engine = createServer((request, response) => {
    if (request.url !== '/api/device-development/key') { response.writeHead(404).end(); return; }
    response.setHeader('content-type','application/json');
    response.end(JSON.stringify({public_key:signer.publicKey.export({format:'pem',type:'spki'})}));
  });
  const ws = new WebSocketServer({server:engine, path:'/ws/device-development'});
  await new Promise<void>(resolve => engine.listen(0,'127.0.0.1', resolve));
  const issuer = `http://127.0.0.1:${(engine.address() as {port:number}).port}`;
  const deviceId = randomUUID(), subject = 'owner-account';
  const access = new OwnerAccess(root);
  const {binding_id: bindingId} = access.bindDevelopment({issuer,subject},deviceId);
  access.close();
  const program = join(root,'agent');
  await writeFile(program, '#!/bin/sh\nprintf "prepared\\n"\nwhile IFS= read -r line; do printf "received %s\\n" "$line"; done\n', {mode:0o700});
  const native = await startOwnerDevelopmentServer({stateDir:root,roots:[root],agentPaths:{codex:program,opencode:'/missing'},
    shell:'/bin/bash',environment:{HOME:root,PATH:'/usr/bin:/bin'}});
  const authenticated: { socket: WebSocket; public_key: string; signature: string; nonce: string; device_id: string; binding_id: string }[] = [];
  const received = new Map<string,Reply>();
  ws.on('connection', socket => {
    const nonce = randomBytes(32).toString('base64url');
    socket.on('message', data => {
      const message = JSON.parse(data.toString());
      if (message.type === 'auth') {
        authenticated.push({socket,...message,nonce});
        socket.send(JSON.stringify({type:'ready'}));
      } else received.set(message.id,message);
    });
    socket.send(JSON.stringify({type:'challenge',nonce}));
  });
  const relay = startDevelopmentRelay({issuer,deviceId,bindingId,devicePrivateKey:device.privateKey,listenerUrl:native.url,reconnectMinMs:20});
  try {
    await expect.poll(() => authenticated.length).toBe(1);
    const [{public_key: remoteKey, signature, nonce, device_id, binding_id}] = authenticated;
    expect({device_id,binding_id}).toEqual({device_id:deviceId,binding_id:bindingId});
    const signed = `luoshu:development-relay:v1:${nonce}:${deviceId}:${bindingId}:${remoteKey}`;
    expect(verify(null,Buffer.from(signed),device.publicKey,Buffer.from(signature,'base64url'))).toBe(true);
    const browser = await browserClient(deviceId,remoteKey);
    async function send(client: typeof authenticated[number], request: Awaited<ReturnType<typeof browser>>) {
      received.delete(request.wire.id);
      client.socket.send(JSON.stringify(request.wire));
      await expect.poll(() => received.has(request.wire.id)).toBe(true);
      return received.get(request.wire.id)!;
    }
    const now = Date.now();
    const payload = Buffer.from(JSON.stringify({iss:issuer,sub:subject,device_id:deviceId,binding_id:bindingId,aud:issuer,iat:now,exp:now+60_000,jti:randomUUID()})).toString('base64url');
    const ticket = `${payload}.${sign(null,Buffer.from(`luoshu:owner-development:v1:${payload}`),signer.privateKey).toString('base64url')}`;
    const auth = await browser('access',{ticket});
    const authReply = await send(authenticated[0],auth);
    expect(JSON.stringify(auth.wire)).not.toContain(ticket);
    const exchange = await auth.open(authReply);
    expect(exchange.status).toBe(200);
    const bearer = `Bearer ${exchange.body.credential}`;
    expect(JSON.stringify(authReply)).not.toContain(exchange.body.credential);
    const catalog = await browser('commands',{action:'session_catalog',recent_paths:[]},bearer);
    expect(await catalog.open(await send(authenticated[0],catalog))).toMatchObject({status:200,body:{sessions:[],truncated:false}});
    const open = await browser('commands',{action:'open',agent:'codex',session_id:'native-demo',mode:'new',cwd:root,cols:80,rows:24},bearer);
    expect(await open.open(await send(authenticated[0],open))).toMatchObject({status:200,body:{session:{status:'running'}}});
    const input = await browser('commands',{action:'input',session_id:'native-demo',data:'hello relay\n'},bearer);
    expect(await input.open(await send(authenticated[0],input))).toMatchObject({status:200});
    authenticated[0].socket.terminate();
    await expect.poll(() => authenticated.length).toBe(2);
    expect(authenticated[1].public_key).toBe(remoteKey);
    expect(await send(authenticated[1],input)).toMatchObject({type:'error'});
    const malformed = await browser('commands',{action:'roots'},bearer);
    malformed.wire.envelope.iv = randomBytes(12).toString('base64url');
    expect(await send(authenticated[1],malformed)).toMatchObject({type:'error'});
    const attached = await browser('commands',{action:'active_sessions'},bearer);
    expect(await attached.open(await send(authenticated[1],attached))).toMatchObject({status:200,body:{sessions:[{id:'native-demo',status:'running'}]}});
    const read = await browser('commands',{action:'read',session_id:'native-demo',after:0},bearer);
    const output = await read.open(await send(authenticated[1],read));
    expect(JSON.stringify(output.body.chunks)).toContain('received hello relay');
  } finally {
    relay.close();
    await native.close();
    await new Promise<void>(resolve => ws.close(() => resolve()));
    await new Promise<void>(resolve => engine.close(() => resolve()));
    await rm(root,{recursive:true,force:true});
  }
});

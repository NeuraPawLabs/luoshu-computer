import {generateKeyPairSync, randomBytes, randomUUID, sign, webcrypto} from 'node:crypto';
import {createServer} from 'node:http';
import Database from 'better-sqlite3';
import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {expect, test} from 'vitest';
import {OwnerAccess} from '../../src/development/owner-access.js';
import {startOwnerDevelopmentServer} from '../../src/development/owner-server.js';
import {createDevelopmentRelay} from '../../src/development/development-relay.js';
import {ChatRequestError} from '../../src/development/chat-journal.js';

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
  const signer = generateKeyPairSync('ed25519');
  const engine = createServer((request, response) => {
    if (request.url !== '/api/device-development/key') { response.writeHead(404).end(); return; }
    response.setHeader('content-type','application/json');
    response.end(JSON.stringify({public_key:signer.publicKey.export({format:'pem',type:'spki'})}));
  });
  await new Promise<void>(resolve => engine.listen(0,'127.0.0.1', resolve));
  const issuer = `http://127.0.0.1:${(engine.address() as {port:number}).port}`;
  const deviceId = randomUUID(), subject = 'owner-account';
  const access = new OwnerAccess(root);
  const {binding_id: bindingId} = access.bindDevelopment({issuer,subject},deviceId);
  access.close();
  const program = join(root,'agent');
  await writeFile(program, '#!/bin/sh\nprintf "prepared\\n"\nwhile IFS= read -r line; do printf "received %s\\n" "$line"; done\n', {mode:0o700});
  const codexHome=join(root,'codex');await mkdir(codexHome);
  const db=new Database(join(codexHome,'state_1.sqlite'));
  db.exec('CREATE TABLE threads (id TEXT, cwd TEXT, title TEXT, created_at INTEGER, updated_at INTEGER, rollout_path TEXT, archived INTEGER)');
  db.prepare('INSERT INTO threads VALUES (?, ?, ?, 1, 1, NULL, 0)').run('saved-demo',root,'Saved demo');db.close();
  const native = await startOwnerDevelopmentServer({stateDir:root,agentPaths:{codex:program,opencode:'/missing'},
    shell:'/bin/bash',environment:{HOME:root,CODEX_HOME:codexHome,XDG_DATA_HOME:join(root,'data'),PATH:'/usr/bin:/bin'}});
  const received = new Map<string,Reply>();
  const notices: unknown[] = [];
  const relay = createDevelopmentRelay({issuer,deviceId,bindingId,listenerUrl:native.url,chat:async()=>{throw Error('unexpected');}});
  function attach() {
    let ready: Record<string, unknown> | undefined;
    const connection = relay.attach(payload => {
      if (payload.type === 'ready') ready = payload;
      else if (payload.type === 'notice_revision') notices.push(payload);
      else received.set(String(payload.id),payload as Reply);
      return true;
    }, () => {});
    connection.receive({type:'ready'});
    return {connection, ready};
  }
  try {
    let attached = attach();
    const remoteKey = String(attached.ready?.public_key);
    expect(attached.ready).toMatchObject({binding_id:bindingId,features:['native_commands','worker_transcripts']});
    relay.noticesChanged();
    await expect.poll(()=>notices.length).toBe(1);
    expect(notices[0]).toEqual({type:'notice_revision',revision:expect.stringMatching(/^[a-f0-9-]{36}$/)});
    const browser = await browserClient(deviceId,remoteKey);
    async function send(request: Awaited<ReturnType<typeof browser>>) {
      received.delete(request.wire.id);
      attached.connection.receive({...request.wire,allowed_agents:['codex']});
      await expect.poll(() => received.has(request.wire.id)).toBe(true);
      return received.get(request.wire.id)!;
    }
    const now = Date.now();
    const payload = Buffer.from(JSON.stringify({iss:issuer,sub:subject,device_id:deviceId,binding_id:bindingId,aud:issuer,iat:now,exp:now+60_000,jti:randomUUID()})).toString('base64url');
    const ticket = `${payload}.${sign(null,Buffer.from(`luoshu:owner-development:v1:${payload}`),signer.privateKey).toString('base64url')}`;
    const auth = await browser('access',{ticket});
    const authReply = await send(auth);
    expect(JSON.stringify(auth.wire)).not.toContain(ticket);
    const exchange = await auth.open(authReply);
    expect(exchange.status).toBe(200);
    const bearer = `Bearer ${exchange.body.credential}`;
    expect(JSON.stringify(authReply)).not.toContain(exchange.body.credential);
    const catalog = await browser('commands',{action:'session_catalog',recent_paths:[]},bearer);
    expect(await catalog.open(await send(catalog))).toMatchObject({status:200,body:{sessions:[{id:'saved-demo',cwd:root}],truncated:false}});
    const open = await browser('commands',{action:'open',agent:'codex',session_id:'native-demo',mode:'resume',engine_session_id:'saved-demo',cwd:root,cols:80,rows:24},bearer);
    expect(await open.open(await send(open))).toMatchObject({status:200,body:{session:{status:'running'}}});
    const input = await browser('commands',{action:'input',session_id:'native-demo',data:'hello relay\n'},bearer);
    expect(await input.open(await send(input))).toMatchObject({status:200});
    attached.connection.detach();
    attached = attach();
    expect(notices).toEqual([notices[0],notices[0]]);
    expect(attached.ready?.public_key).toBe(remoteKey);
    expect(await send(input)).toMatchObject({type:'error'});
    const malformed = await browser('commands',{action:'list',path:root},bearer);
    malformed.wire.envelope.iv = randomBytes(12).toString('base64url');
    expect(await send(malformed)).toMatchObject({type:'error'});
    const activeSessions = await browser('commands',{action:'active_sessions'},bearer);
    expect(await activeSessions.open(await send(activeSessions))).toMatchObject({status:200,body:{sessions:[{id:'native-demo',status:'running'}]}});
    const read = await browser('commands',{action:'read',session_id:'native-demo',after:0},bearer);
    const output = await read.open(await send(read));
    expect(JSON.stringify(output.body.chunks)).toContain('received hello relay');
  } finally {
    relay.close();
    await native.close();
    await new Promise<void>(resolve => engine.close(() => resolve()));
    await rm(root,{recursive:true,force:true});
  }
});

test('advertises structured chat each time the authenticated channel attaches', async () => {
  const results = new Map<string,unknown>();
  const issuer='http://127.0.0.1:1234';
  const relay=createDevelopmentRelay({issuer,deviceId:randomUUID(),bindingId:randomUUID(),listenerUrl:issuer,
    chat:async command=>{
      if ((command as {action?:string}).action==='chat_project_check') return {path:'/project',agents:['codex']};
      throw new ChatRequestError('Unknown chat command.');
    }});
  const attach=()=>{
    const frames: Record<string,unknown>[]=[];
    const channel=relay.attach(payload=>{frames.push(payload);if(payload.type==='chat_result')results.set(String(payload.id),payload);return true;},()=>{});
    expect(frames).toEqual([expect.objectContaining({type:'ready',features:['native_commands','worker_transcripts']})]);
    channel.receive({type:'ready'});
    return channel;
  };
  const request=async (channel:ReturnType<typeof attach>,action:string)=>{
    const id=randomUUID();
    channel.receive({type:'chat_request',id,command:{action,path:'/project'}});
    await expect.poll(()=>results.has(id)).toBe(true);
    return results.get(id);
  };
  try {
    const first=attach();
    expect(await request(first,'chat_project_check')).toMatchObject({type:'chat_result',result:{path:'/project',agents:['codex']}});
    first.detach();
    expect(await request(attach(),'untyped')).toMatchObject({type:'chat_result',error:'Unknown chat command.'});
  } finally { relay.close(); }
});

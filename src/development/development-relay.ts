import {createCipheriv, createDecipheriv, createECDH, hkdfSync, randomBytes, randomUUID} from 'node:crypto';
import {z} from 'zod';
import {agentIdSchema} from '../protocol/wire-base.js';
import {nativeDevelopmentOriginSchema} from '../protocol/native-development.js';
import {chatOutputBatchSchema,type ChatOutputBatch,type ChatResult} from '../protocol/development-chat.js';
import {ChatRequestError} from './chat-journal.js';

export const MAX_DEVELOPMENT_FRAME_BYTES = 8 * 1024 * 1024;
const MAX_REQUEST_FIELD = 4 * 1024 * 1024;
const MAX_LOCAL_BODY_BYTES = 4 * 1024 * 1024;
const MAX_IN_FLIGHT = 24;
const MAX_RECENT_REQUESTS = 32_768;
const REPLAY_WINDOW_MS = 60 * 60_000;
const tagBytes = 16;
const encoder = new TextEncoder(), decoder = new TextDecoder('utf-8', {fatal:true});
const decode = (value: string) => Buffer.from(value, 'base64url');
const encode = (value: Uint8Array) => Buffer.from(value).toString('base64url');
const token = (length: number) => z.string().length(length).regex(/^[A-Za-z0-9_-]+$/);
const serverMessage = z.discriminatedUnion('type', [
  z.object({type:z.literal('ready')}).strict(),
  z.strictObject({type:z.literal('chat_output_ack'),turn_id:z.uuid(),through:z.number().int().positive()}),
  z.strictObject({type:z.literal('chat_request'),id:z.uuid(),command:z.unknown()}),
  z.object({type:z.literal('request'),id:z.uuid(),allowed_agents:agentIdSchema.array().max(2),envelope:z.object({
    public_key:token(87),iv:token(16),data:z.string().min(22).max(MAX_REQUEST_FIELD).regex(/^[A-Za-z0-9_-]+$/),
  }).strict()}).strict(),
]);
const localRequest = z.object({path:z.enum(['access','commands']),body:z.string().max(1024*1024),
  authorization:z.string().regex(/^Bearer [A-Za-z0-9_-]{43}$/).optional(),}).strict();

type RelayOptions = {
  issuer: string;
  deviceId: string;
  bindingId: string;
  listenerUrl: string;
  relayToken?: string;
  chat: (command: unknown) => Promise<ChatResult>;
};
type SendPayload = (payload: Record<string, unknown>) => boolean;
type Channel = {send: SendPayload; terminate: () => void; ready: boolean};
interface PendingOutput {
  batch: ChatOutputBatch;
  through: number;
  sent?: Channel;
  resolve: (through: number) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

type RelayRequest = Extract<z.infer<typeof serverMessage>,{type:'request'}>;

function decrypt(ecdh: ReturnType<typeof createECDH>, deviceId:string, {id,envelope}:RelayRequest) {
  const publicKey = decode(envelope.public_key);
  if (publicKey.length !== 65 || publicKey[0] !== 4) throw Error('Invalid relay public key');
  const secret = ecdh.computeSecret(publicKey);
  const info = `luoshu:development-relay:v1:${deviceId}:${id}`;
  const key = Buffer.from(hkdfSync('sha256',secret,Buffer.alloc(0),encoder.encode(info),32));
  const ciphertext = decode(envelope.data);
  if (ciphertext.length <= tagBytes || encode(ciphertext) !== envelope.data) throw Error('Invalid relay ciphertext');
  const decipher = createDecipheriv('aes-256-gcm',key,decode(envelope.iv));
  decipher.setAAD(encoder.encode(`${info}:request`));
  decipher.setAuthTag(ciphertext.subarray(-tagBytes));
  const plaintext = Buffer.concat([decipher.update(ciphertext.subarray(0,-tagBytes)),decipher.final()]);
  const request = localRequest.parse(JSON.parse(decoder.decode(plaintext)));
  return {request,key,info};
}

function encrypt(key:Buffer, info:string, value:{status:number;body:string}) {
  const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm',key,iv);
  cipher.setAAD(encoder.encode(`${info}:response`));
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(value),'utf8'),cipher.final(),cipher.getAuthTag()]);
  return {iv:encode(iv),data:encode(encrypted)};
}

async function readLocalResponse(response:Response):Promise<string> {
  if (!response.body) return '';
  const reader=response.body.getReader(), chunks:Buffer[]=[];
  let bytes = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) return decoder.decode(Buffer.concat(chunks,bytes));
      bytes += next.value.byteLength;
      if (bytes > MAX_LOCAL_BODY_BYTES) throw Error('Relay response body is too large');
      chunks.push(Buffer.from(next.value));
    }
  } finally { await reader.cancel().catch(() => undefined); }
}

/** Development channel carried by the authenticated Worker transport. */
export function createDevelopmentRelay(options: RelayOptions) {
  const issuer = nativeDevelopmentOriginSchema.parse(options.issuer);
  const native = nativeDevelopmentOriginSchema.parse(options.listenerUrl);
  if (new URL(native).hostname !== '127.0.0.1') throw Error('Owner development relay requires a private IPv4 loopback listener');
  const deviceId = z.uuid().parse(options.deviceId), bindingId = z.uuid().parse(options.bindingId);
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  const publicKey = encode(ecdh.getPublicKey());
  const recent = new Map<string, number>();
  const outputPending = new Map<string, PendingOutput>();
  let current: Channel | undefined;
  let closed = false, inFlight = 0;
  let noticeRevision: string | undefined;

  const send = (channel: Channel, payload: Record<string, unknown>) =>
    !closed && current === channel && channel.send(payload);
  const sendOutput = (channel: Channel, pending: PendingOutput) => {
    if (channel.ready && send(channel, {type: 'chat_output', ...pending.batch})) pending.sent = channel;
  };
  const publishOutput = (raw: ChatOutputBatch): Promise<number> => {
    const batch = chatOutputBatchSchema.parse(raw);
    if (closed) return Promise.reject(Error('Development output relay is closed'));
    if (outputPending.has(batch.turn_id)) return Promise.reject(Error('Development output already has an unacknowledged batch'));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        outputPending.delete(batch.turn_id);
        if (pending.sent && pending.sent === current) pending.sent.terminate();
        reject(Error('Development output acknowledgement timed out'));
      }, 120_000).unref();
      const pending: PendingOutput = {batch, through: batch.chunks.at(-1)!.sequence, resolve, reject, timer};
      outputPending.set(batch.turn_id, pending);
      if (current) sendOutput(current, pending);
    });
  };
  const advertise = () => {
    if (current?.ready && noticeRevision) send(current, {type: 'notice_revision', revision: noticeRevision});
  };
  const remember = (id: string) => {
    const now = Date.now();
    for (const [oldId, expiry] of recent) {
      if (expiry > now) break;
      recent.delete(oldId);
    }
    if (recent.has(id)) throw Error('Duplicate relay request');
    if (recent.size >= MAX_RECENT_REQUESTS) throw Error('Development relay replay window is full');
    recent.set(id, now + REPLAY_WINDOW_MS);
  };
  const handle = async (channel: Channel, message: RelayRequest) => {
    inFlight++;
    try {
      const {request, key, info} = decrypt(ecdh, deviceId, message);
      remember(message.id);
      const headers = new Headers({'content-type': 'application/json', origin: issuer});
      if(options.relayToken)headers.set('x-luoshu-local-relay',options.relayToken);
      headers.set('x-luoshu-allowed-agents',JSON.stringify(message.allowed_agents));
      if (request.path === 'commands' && request.authorization) headers.set('authorization', request.authorization);
      const response = await fetch(`${native}/native/v1/${request.path}`, {method: 'POST', headers, body: request.body,
        credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(15_000)});
      const body = await readLocalResponse(response);
      send(channel, {type: 'response', id: message.id, envelope: encrypt(key, info, {status: response.status, body})});
    } catch { send(channel, {type: 'error', id: message.id}); }
    finally { inFlight--; }
  };
  const handleChat = async (channel: Channel, message: Extract<z.infer<typeof serverMessage>, {type: 'chat_request'}>) => {
    inFlight++;
    try { send(channel, {type: 'chat_result', id: message.id, result: await options.chat(message.command)}); }
    catch (error) {
      send(channel, {type: 'chat_result', id: message.id, error: error instanceof ChatRequestError ? error.message : 'Development chat command failed.'});
    } finally { inFlight--; }
  };
  const attach = (sendPayload: SendPayload, terminate: () => void) => {
    if (closed || current) throw Error('Development relay is already attached or closed');
    const channel: Channel = {send: sendPayload, terminate, ready: false};
    current = channel;
    send(channel, {type: 'ready', binding_id: bindingId, public_key: publicKey, features: ['native_commands', 'native_output']});
    return {
      receive(payload: Record<string, unknown>) {
        if (closed || current !== channel) return;
        const message = serverMessage.parse(payload);
        if (message.type === 'ready') {
          if (channel.ready) throw Error('Duplicate development readiness');
          channel.ready = true;
          advertise();
          for (const pending of outputPending.values()) sendOutput(channel, pending);
          return;
        }
        if (!channel.ready) throw Error('Development channel is not ready');
        if (message.type === 'request') {
          if (inFlight >= MAX_IN_FLIGHT) send(channel, {type: 'error', id: message.id});
          else void handle(channel, message);
        } else if (message.type === 'chat_request') {
          if (inFlight >= MAX_IN_FLIGHT) send(channel, {type: 'chat_result', id: message.id, error: 'Development relay capacity is full.'});
          else void handleChat(channel, message);
        } else {
          const pending = outputPending.get(message.turn_id);
          if (!pending || pending.sent !== channel || pending.through !== message.through) throw Error('Invalid development output acknowledgement');
          outputPending.delete(message.turn_id);
          clearTimeout(pending.timer);
          pending.resolve(message.through);
        }
      },
      detach() {
        if (current !== channel) return;
        current = undefined;
        for (const pending of outputPending.values()) if (pending.sent === channel) pending.sent = undefined;
      },
    };
  };
  return {
    attach,
    publishOutput,
    noticesChanged() { noticeRevision = randomUUID(); advertise(); },
    close() {
      closed = true;
      current = undefined;
      for (const pending of outputPending.values()) {
        clearTimeout(pending.timer);
        pending.reject(Error('Development relay closed'));
      }
      outputPending.clear();
    },
  };
}

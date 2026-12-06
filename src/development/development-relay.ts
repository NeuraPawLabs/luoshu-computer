import {createCipheriv, createDecipheriv, createECDH, hkdfSync, randomBytes, randomUUID, sign, type KeyObject} from 'node:crypto';
import WebSocket from 'ws';
import {z} from 'zod';
import {nativeDevelopmentOriginSchema} from '../protocol/native-development.js';
import {chatOutputBatchSchema,type ChatOutputBatch,type ChatResult} from '../protocol/development-chat.js';
import {ChatRequestError} from './chat-journal.js';

const MAX_FRAME_BYTES = 8 * 1024 * 1024;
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
  z.object({type:z.literal('challenge'),nonce:token(43)}).strict(),
  z.object({type:z.literal('ready')}).strict(),
  z.object({type:z.literal('notice_ready')}).strict(),
  z.strictObject({type:z.literal('chat_output_ack'),turn_id:z.uuid(),through:z.number().int().positive()}),
  z.strictObject({type:z.literal('chat_request'),id:z.uuid(),command:z.unknown()}),
  z.object({type:z.literal('request'),id:z.uuid(),envelope:z.object({
    public_key:token(87),iv:token(16),data:z.string().min(22).max(MAX_REQUEST_FIELD).regex(/^[A-Za-z0-9_-]+$/),
  }).strict()}).strict(),
]);
const localRequest = z.object({path:z.enum(['access','commands']),body:z.string().max(1024*1024),
  authorization:z.string().regex(/^Bearer [A-Za-z0-9_-]{43}$/).optional(),}).strict();

type RelayOptions = {issuer:string;deviceId:string;bindingId:string;devicePrivateKey:KeyObject;listenerUrl:string;
  reconnectMinMs?:number;reconnectMaxMs?:number;chat?:(command:unknown)=>Promise<ChatResult>;
  publishOutput?:(batch:ChatOutputBatch)=>Promise<number>;onChatRevoked?:()=>void;};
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

export function startDevelopmentRelay(options:RelayOptions):{close():void;noticesChanged():void;publishOutput:(batch:ChatOutputBatch)=>Promise<number>} {
  const issuer = nativeDevelopmentOriginSchema.parse(options.issuer);
  const native = nativeDevelopmentOriginSchema.parse(options.listenerUrl);
  if (new URL(native).hostname !== '127.0.0.1') throw Error('Owner development relay requires a private IPv4 loopback listener');
  const deviceId=z.uuid().parse(options.deviceId),bindingId=z.uuid().parse(options.bindingId);
  if (options.devicePrivateKey.asymmetricKeyType !== 'ed25519') throw Error('Invalid relay device identity');
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  const publicKey = encode(ecdh.getPublicKey());
  const url = `${issuer.replace(/^http/,'ws')}/ws/device-development`;
  const minimum=options.reconnectMinMs??500, maximum=options.reconnectMaxMs??30_000;
  const recent = new Map<string, number>();
  const outputPending=new Map<string,{batch:ChatOutputBatch;through:number;sent?:WebSocket;resolve:(through:number)=>void;reject:(error:Error)=>void;timer:ReturnType<typeof setTimeout>}>();
  let socket:WebSocket|undefined, closed=false, delay=minimum, inFlight=0, pending:ReturnType<typeof setTimeout>|undefined;
  let noticeSocket:WebSocket|undefined,noticeRevision:string|undefined;

  const send = (connection:WebSocket, value:unknown) => {
    if (closed || socket !== connection || connection.readyState !== WebSocket.OPEN) return;
    const encoded = JSON.stringify(value);
    if (Buffer.byteLength(encoded) > MAX_FRAME_BYTES) throw Error('Relay response is too large');
    if (connection.bufferedAmount + Buffer.byteLength(encoded) > 2*MAX_FRAME_BYTES) { connection.terminate(); return; }
    connection.send(encoded, error => { if (error) connection.terminate(); });
  };
  const publishOutput=(raw:ChatOutputBatch):Promise<number>=>{
    const batch=chatOutputBatchSchema.parse(raw);
    if(!options.publishOutput||closed)return Promise.reject(Error('Development output relay is closed'));
    const through=batch.chunks.at(-1)!.sequence;
    if(outputPending.has(batch.turn_id))return Promise.reject(Error('Development output already has an unacknowledged batch'));
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{
        const current=outputPending.get(batch.turn_id);
        if(!current)return;
        outputPending.delete(batch.turn_id);
        const active=current.sent??socket;
        if(active?.readyState===WebSocket.OPEN)active.terminate();
        current.reject(Error('Development output acknowledgement timed out'));
      },120_000).unref();
      const pending={batch,through,sent:undefined as WebSocket|undefined,resolve,reject,timer};
      outputPending.set(batch.turn_id,pending);
      const active=socket;
      if(active?.readyState===WebSocket.OPEN){
        pending.sent=active;
        active.send(JSON.stringify({type:'chat_output',...batch}),error=>{if(error)active.terminate();});
      }
    });
  };
  const advertise=()=>{if(noticeSocket&&noticeRevision)send(noticeSocket,{type:'notice_revision',revision:noticeRevision});};
  const remember = (id:string) => {
    const now = Date.now();
    for (const [oldId, expiry] of recent) {
      if (expiry > now && recent.size < MAX_RECENT_REQUESTS) break;
      recent.delete(oldId);
    }
    if (recent.has(id)) throw Error('Duplicate relay request');
    recent.set(id, now + REPLAY_WINDOW_MS);
  };
  const handle = async (connection:WebSocket, message:RelayRequest) => {
    inFlight++;
    try {
      const {request,key,info} = decrypt(ecdh,deviceId,message);
      remember(message.id);
      const headers=new Headers({'content-type':'application/json',origin:issuer});
      if (request.path === 'commands' && request.authorization) headers.set('authorization',request.authorization);
      const response = await fetch(`${native}/native/v1/${request.path}`, {method:'POST',headers,body:request.body,
        credentials:'omit',redirect:'error',signal:AbortSignal.timeout(15_000)});
      const body = await readLocalResponse(response);
      send(connection,{type:'response',id:message.id,envelope:encrypt(key,info,{status:response.status,body})});
    } catch { send(connection,{type:'error',id:message.id}); }
    finally { inFlight--; }
  };
  const handleChat=async(connection:WebSocket,message:Extract<z.infer<typeof serverMessage>,{type:'chat_request'}>)=>{
    inFlight++;
    try {send(connection,{type:'chat_result',id:message.id,result:await options.chat!(message.command)});}
    catch(error) {
      send(connection,{type:'chat_result',id:message.id,error:error instanceof ChatRequestError?error.message:'Development chat command failed.'});
    } finally {inFlight--;}
  };
  const connect = () => {
    if (closed) return;
    const connection = new WebSocket(url, {maxPayload:MAX_FRAME_BYTES,handshakeTimeout:10_000, perMessageDeflate:false});
    socket=connection;
    let phase:'challenge'|'ready'|'connected'='challenge';
    const handshake = setTimeout(() => connection.terminate(),15_000);
    connection.on('message', (raw,isBinary) => {
      if (closed || socket !== connection || isBinary) return;
      let message: z.infer<typeof serverMessage>;
      try { message=serverMessage.parse(JSON.parse(raw.toString())); }
      catch { return; }
      if (message.type === 'challenge' && phase === 'challenge') {
        const signed=`luoshu:development-relay:v2:${message.nonce}:${deviceId}:${bindingId}:${publicKey}`;
        const signature=sign(null,encoder.encode(signed),options.devicePrivateKey).toString('base64url');
        phase='ready';
        send(connection,{type:'auth',device_id:deviceId,binding_id:bindingId,public_key:publicKey,signature});
      } else if (message.type === 'ready' && phase === 'ready') {
        phase='connected'; delay=minimum; clearTimeout(handshake);
        if(options.chat)send(connection,{type:'chat_ready',features:['native_commands',...(options.publishOutput?['native_output']:[])]});
        for(const pendingOutput of outputPending.values())if(pendingOutput.sent!==connection){pendingOutput.sent=connection;connection.send(JSON.stringify({type:'chat_output',...pendingOutput.batch}),error=>{if(error)connection.terminate();});}
      } else if (message.type === 'notice_ready' && phase === 'connected') {
        noticeSocket=connection;advertise();
      } else if (message.type === 'request' && phase === 'connected') {
        if (inFlight >= MAX_IN_FLIGHT) send(connection,{type:'error',id:message.id});
        else void handle(connection,message);
      } else if(message.type==='chat_request'&&phase==='connected'&&options.chat) {
        if (inFlight>=MAX_IN_FLIGHT) send(connection,{type:'chat_result',id:message.id,error:'Development relay capacity is full.'});
        else void handleChat(connection,message);
      } else if(message.type==='chat_output_ack'&&phase==='connected') {
        const pending=outputPending.get(message.turn_id);
        if(!pending||pending.through!==message.through) {connection.terminate();return;}
        outputPending.delete(message.turn_id);clearTimeout(pending.timer);pending.resolve(message.through);
      }
    });
    connection.on('error', () => undefined);
    connection.once('close', code => {
      clearTimeout(handshake);
      for(const pendingOutput of outputPending.values())if(pendingOutput.sent===connection)pendingOutput.sent=undefined;
      if (socket === connection) socket=undefined;
      if (noticeSocket===connection) noticeSocket=undefined;
      if (closed) return;
      if (code===4003) options.onChatRevoked?.();
      pending=setTimeout(connect,delay);
      delay=Math.min(maximum,delay*2);
    });
  };
  connect();
  return {close(){closed=true;clearTimeout(pending);for(const [turnId,pendingOutput] of outputPending){outputPending.delete(turnId);clearTimeout(pendingOutput.timer);pendingOutput.reject(Error('Development relay closed'));}socket?.terminate();},noticesChanged(){noticeRevision=randomUUID();advertise();},publishOutput};
}

import {createPublicKey,diffieHellman,generateKeyPairSync,hkdfSync,randomBytes,randomUUID} from 'node:crypto';
import {createConnection,isIP,type AddressInfo,type Socket} from 'node:net';
import {connect as connectTLS,createServer as createTLS, type TLSSocket} from 'node:tls';
import type {Duplex} from 'node:stream';
import {createWebSocketStream,WebSocket} from 'ws';
import type {ModelOperation,ModelProtocol} from '../protocol/model-catalog.js';
import type {ModelSessionOpen,ModelSessionPrepare} from '../protocol/model-session.js';
import type {ServerMessage,WorkerMessage} from '../protocol/index.js';
import type {LocalModelRoute} from './model-providers.js';
import {modelClientProxy,modelGateway} from './model-http.js';

const cipher={minVersion:'TLSv1.2',maxVersion:'TLSv1.2',ciphers:'DHE-PSK-AES128-GCM-SHA256'} as const;
type SessionFrame=Extract<ServerMessage,{session_id:string}>;
type WorkerFrame=Extract<WorkerMessage,{session_id:string}>;
type OpenSession={abort:AbortController;task:string;close:()=>void};
type Provider=OpenSession&{grant:ModelSessionPrepare;keyPair:ReturnType<typeof keys>;psk?:Buffer;port?:number;loopback:string};
type Consumer=OpenSession&{grant:ModelSessionOpen;psk:Buffer;ready:boolean;proxyOpen:boolean;useRelay:boolean};
export type ModelProxy={origin:string;token:string;protocol:ModelProtocol;operation:ModelOperation;modelId:string;reasoningEffort?:string;close:()=>void};
interface Options {
 origin:string;
 send:(frame:WorkerFrame)=>void;
 route:(selection:ModelSessionPrepare)=>LocalModelRoute|undefined;
 directHost?:string;
}
function keys(){
 const {privateKey,publicKey}=generateKeyPairSync('x25519');
 return {privateKey,publicKey:publicKey.export({format:'jwk'}).x!};
}
function shared(pair:ReturnType<typeof keys>,peer:string,id:string){
 const publicKey=createPublicKey({key:{kty:'OKP',crv:'X25519',x:peer},format:'jwk'});
 return Buffer.from(hkdfSync('sha256',diffieHellman({privateKey:pair.privateKey,publicKey}),id,'luoshu-model-session-v1',32));
}
function listen(server:ReturnType<typeof createTLS>|ReturnType<typeof modelClientProxy>,host:string,signal:AbortSignal){
 signal.throwIfAborted();
 return new Promise<number>((resolve,reject)=>{
  const failure=(error:Error)=>reject(error);
  server.once('error',failure);
  const stop=()=>{server.close();reject(signal.reason);};
  signal.addEventListener('abort',stop,{once:true});
  server.listen(0,host,()=>{
   server.removeListener('error',failure);
   server.on('error',()=>server.close());
   resolve((server.address() as AddressInfo).port);
  });
 });
}

export class WorkerModelSessions {
 private readonly providers=new Map<string,Provider>();
 private readonly consumers=new Map<string,Consumer>();
 private closed=false;
 constructor(private readonly options:Options) {}

 receive(frame:SessionFrame):void {
  if(this.closed)return;
  const id=frame.session_id;
  try {
   switch(frame.type){
    case 'model_session_prepare': void this.prepare(frame).catch(()=>this.fail(id));break;
    case 'model_session_open': this.join(frame);break;
    case 'model_session_ready': {const session=this.consumers.get(id);if(session)session.ready=true;break;}
    case 'model_session_peer': {
     const session=this.providers.get(id);
     if(!session?.port||session.psk)break;
     session.psk=shared(session.keyPair,frame.peer_key,id);
     this.options.send({type:'model_session_ready',session_id:id});break;
    }
    case 'model_session_relay': void this.attachRelay(id,frame.tunnel_id).catch(()=>undefined);break;
    case 'model_session_close': this.remove(id);break;
   }
  }catch{this.fail(id);}
 }

 private fail(id:string){
  if(this.closed)return;
  // An unknown prepare can fail before the provider state has been reserved.
  this.remove(id);
  this.options.send({type:'model_session_close',session_id:id,reason:'failed'});
 }

 private lifetime(grant:ModelSessionPrepare|ModelSessionOpen){
  const remaining=grant.expires_at-Date.now();
  if(remaining<=0||remaining>61*60_000)throw Error('Invalid temporary model session lifetime');
  const abort=new AbortController();
  const timer=setTimeout(()=>this.remove(grant.session_id),remaining).unref();
  return {task:grant.task_id,abort,close:()=>{clearTimeout(timer);abort.abort();}};
 }

 private async prepare(grant:ModelSessionPrepare){
  const id=grant.session_id;
  if(this.providers.has(id)||this.providers.size>=16)throw Error('Model provider is busy');
  const route=this.options.route(grant);
  if(!route)throw Error('Local model route is unavailable');
  const host=this.options.directHost??'127.0.0.1';
  const session:Provider={...this.lifetime(grant),grant,keyPair:keys(),loopback:host};
  this.providers.set(id,session);
  const gateway=modelGateway(route,grant.operation,grant.client_protocol,session.abort.signal);
  const tls=createTLS({...cipher,dhparam:'auto',handshakeTimeout:4000,pskCallback:(_,identity)=>identity===id?session.psk??null:null},socket=>{
   socket.on('error',()=>socket.destroy());
   gateway.emit('connection',socket);
  });
  tls.maxConnections=16;
  const untrack=new Set<Socket>();
  tls.on('connection',socket=>{
   untrack.add(socket);
   socket.once('close',()=>untrack.delete(socket));
  });
  session.abort.signal.addEventListener('abort',()=>{for(const socket of untrack)socket.destroy();session.psk?.fill(0);},{once:true});
  session.port=await listen(tls,host,session.abort.signal);
  session.abort.signal.throwIfAborted();
  this.options.send({type:'model_session_offer',session_id:id,public_key:session.keyPair.publicKey,
   direct:{port:session.port,hosts:this.options.directHost?[host]:[]}});
 }

 private join(grant:ModelSessionOpen){
  if(this.consumers.has(grant.session_id)||this.consumers.size>=16)throw Error('Model consumer is busy');
  const pair=keys();
  const psk=shared(pair,grant.peer_key,grant.session_id);
  const session:Consumer={...this.lifetime(grant),grant,psk,ready:false,proxyOpen:false,useRelay:!grant.direct.hosts.length};
  this.consumers.set(grant.session_id,session);
  session.abort.signal.addEventListener('abort',()=>psk.fill(0),{once:true});
  this.options.send({type:'model_session_join',session_id:grant.session_id,public_key:pair.publicKey});
 }

 async proxy(id:string,task:string,request:AbortSignal,expectedProtocol?:ModelProtocol,expectedOperation:ModelOperation='chat'):Promise<ModelProxy> {
  const session=this.consumers.get(id);
  if(!session?.ready||session.task!==task||session.proxyOpen||expectedProtocol&&session.grant.client_protocol!==expectedProtocol||session.grant.operation!==expectedOperation)
   throw Error('Temporary model session is unavailable for this turn');
  session.proxyOpen=true;
  const signal=AbortSignal.any([session.abort.signal,request]);
  const token=randomBytes(32).toString('base64url');
  const server=modelClientProxy(session.grant.operation,session.grant.client_protocol,token,abort=>this.connect(session,abort),signal);
  const close=()=>{
   if(!this.consumers.has(id))return;
   this.remove(id);
   this.options.send({type:'model_session_close',session_id:id,reason:'completed'});
  };
  signal.addEventListener('abort',()=>{server.closeAllConnections();close();},{once:true});
  try{
   const port=await listen(server,'127.0.0.1',signal);
   return {origin:`http://127.0.0.1:${port}`,token,protocol:session.grant.client_protocol,operation:session.grant.operation,modelId:session.grant.model_id,...(session.grant.reasoning_effort?{reasoningEffort:session.grant.reasoning_effort}:{}),close};
  }catch(error){close();throw error;}
 }

 private relaySocket(id:string,tunnel:string,ticket:string,signal:AbortSignal):Promise<{socket:WebSocket;stream:Duplex}>{
  signal.throwIfAborted();
  const socket=new WebSocket(`${this.options.origin.replace(/^http/u,'ws')}/ws/worker-model/${id}/${tunnel}`,{
   headers:{authorization:`Bearer ${ticket}`},maxPayload:256*1024,perMessageDeflate:false,handshakeTimeout:5000,
  });
  const stream=createWebSocketStream(socket,{allowHalfOpen:false});
  stream.on('error',()=>socket.terminate());
  const stop=()=>socket.terminate();
  signal.addEventListener('abort',stop,{once:true});
  return new Promise((resolve,reject)=>{
   socket.once('open',()=>resolve({socket,stream}));
   socket.on('error',reject);
   socket.once('close',()=>{signal.removeEventListener('abort',stop);reject(Error('Model relay disconnected'));});
  });
 }

 private async attachRelay(id:string,tunnel:string){
  const session=this.providers.get(id);
  if(!session?.psk||!session.port)return;
  const {socket,stream}=await this.relaySocket(id,tunnel,session.grant.ticket,session.abort.signal);
  if(session.abort.signal.aborted){socket.terminate();return;}
  const local=createConnection({port:session.port,host:session.loopback});
  stream.on('error',()=>local.destroy());local.on('error',()=>stream.destroy());
  stream.once('close',()=>local.destroy());local.once('close',()=>stream.destroy());
  stream.pipe(local);local.pipe(stream);
 }

 private async connect(session:Consumer,signal:AbortSignal):Promise<TLSSocket>{
  const {session_id:id,direct,ticket}=session.grant;
  if(!session.useRelay){
   for(const host of direct.hosts){
    if(!isIP(host))continue;
    try{return await this.secure({host,port:direct.port},id,session.psk,signal,550);}
    catch{signal.throwIfAborted();}
   }
   session.useRelay=true;
  }
  const {socket,stream}=await this.relaySocket(id,randomUUID(),ticket,signal);
  try{return await this.secure({socket:stream},id,session.psk,signal,6500);}
  catch(error){socket.terminate();throw error;}
 }

 private secure(target:{host:string;port:number}|{socket:Duplex},id:string,psk:Buffer,signal:AbortSignal,timeout:number){
  signal.throwIfAborted();
  return new Promise<TLSSocket>((resolve,reject)=>{
   const socket=connectTLS({...cipher,...target,rejectUnauthorized:false,pskCallback:()=>({identity:id,psk})});
   const stop=()=>socket.destroy(Error('Temporary model connection closed'));
   const timer=setTimeout(stop,timeout).unref();
   signal.addEventListener('abort',stop,{once:true});
   socket.once('secureConnect',()=>{clearTimeout(timer);resolve(socket);});
   socket.on('error',reject);
   socket.once('close',()=>{clearTimeout(timer);signal.removeEventListener('abort',stop);reject(Error('Temporary model connection closed'));});
  });
 }

 private remove(id:string){
  const provider=this.providers.get(id),consumer=this.consumers.get(id);
  this.providers.delete(id);this.consumers.delete(id);
  provider?.close();consumer?.close();
 }

 close(){
  this.closed=true;
  for(const id of new Set([...this.providers.keys(),...this.consumers.keys()]))this.remove(id);
 }
}

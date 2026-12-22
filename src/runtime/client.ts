import {createPrivateKey, sign} from 'node:crypto';
import WebSocket, {type RawData} from 'ws';
import {networkInterfaces,userInfo} from 'node:os';
import {MAX_WIRE_BYTES, PROTOCOL_VERSION,  serverMessageSchema,
  type DeviceObservation, type WorkerMessage} from '../protocol/index.js';
import {MAX_DEVELOPMENT_FRAME_BYTES, type createDevelopmentRelay} from '../development/development-relay.js';
import {loadWorkerConfig, type WorkerConfig} from './environment.js';
import {discoverLocalModelProviders,type ModelInventory} from './model-providers.js';
import {readDevelopmentEnvironment} from '../development/local-environment.js';
import {WorkerModelSessions} from './model-sessions.js';
import type {AssistantEngineTransport} from '../engines/assistant-engine-runtime.js';

type DevelopmentRelay = ReturnType<typeof createDevelopmentRelay>;
interface WorkerClientOptions {
  stateDir: string;
  config: WorkerConfig;
  development: DevelopmentRelay;
  describe: (config: WorkerConfig) => Promise<DeviceObservation>;
  assertAuthorized: () => void;
  onReady: () => void;
  onRevoked: () => void;
  assistantEngine?: AssistantEngineTransport;
}
interface Link {
  socket: WebSocket;
  abort: AbortController;
  generation?: number;
  welcomed: boolean;
  ready: boolean;
  report: DeviceObservation;
  development?: ReturnType<DevelopmentRelay['attach']>;
  heartbeat?: ReturnType<typeof setInterval>;
  catalogTimer?: ReturnType<typeof setInterval>;
  catalogRefresh?: Promise<void>;
  catalogRevision?: number;
  models?: ModelInventory;
  modelSessions?: WorkerModelSessions;
}

export class WorkerClient {
  private readonly stop = new AbortController();
  private readonly key;
  private link?: Link;
  private reconnect?: ReturnType<typeof setTimeout>;
  private nextDelay = 500;
  private hasWelcomed = false;

  constructor(private readonly options: WorkerClientOptions) {
    this.key = createPrivateKey(options.config.identity.privateKey);
    options.assistantEngine?.setSender(event => this.sendAssistantEvent(event));
  }

  start(): void { void this.connect(); }

  modelProxy(id:string,task:string,signal:AbortSignal,agent:import('../protocol/index.js').AgentId) {
    const sessions=this.link?.modelSessions;
    if(!sessions)throw Error('Temporary model transport is unavailable');
    return sessions.proxy(id,task,signal,agent==='codex'?'openai_responses':agent==='claude_code'?'anthropic_messages':agent==='pi'?undefined:'openai_chat_completions');
  }

  modelContextWindow(modelId:string):number|undefined {
    return this.link?.models?.models.find(model=>model.model_id===modelId)?.limits.context_tokens;
  }

  close(): void {
    this.stop.abort();
    clearTimeout(this.reconnect);
    this.link?.abort.abort();
    this.link?.socket.terminate();
    void this.options.assistantEngine?.disconnect();
  }

  private scheduleReconnect(): void {
    if (this.stop.signal.aborted || this.reconnect) return;
    this.reconnect = setTimeout(() => { this.reconnect = undefined; void this.connect(); }, this.nextDelay);
    this.nextDelay = Math.min(this.nextDelay * 2, 30_000);
  }

  private async connect(): Promise<void> {
    if (this.stop.signal.aborted || this.link) return;
    let report: DeviceObservation;
    try {
      this.options.assertAuthorized();
      report = await this.options.describe(await loadWorkerConfig(this.options.stateDir));
      if (this.stop.signal.aborted) return;
      this.options.assertAuthorized();
    } catch { this.scheduleReconnect(); return; }
    const socket = new WebSocket(`${this.options.config.url.replace(/^http/, 'ws')}/ws/worker`, {
      maxPayload: MAX_WIRE_BYTES, handshakeTimeout: 10_000, perMessageDeflate: false,
    });
    const link: Link = {socket, report, abort: new AbortController(), welcomed: false, ready: false};
    this.link = link;
    const handshake = setTimeout(() => socket.terminate(), 15_000).unref();
    socket.on('error', () => socket.terminate());
    socket.on('message', (raw, binary) => {
      if (!this.isCurrent(link)) return;
      void (async()=>{
        this.options.assertAuthorized();
        await this.receive(link, raw, binary);
        if (link.ready) clearTimeout(handshake);
      })().catch(()=>{
        link.abort.abort('invalid-protocol-frame');
        socket.close(1008, `Invalid Worker protocol v${PROTOCOL_VERSION} message`);
      });
    });
    socket.once('close', code => {
      clearTimeout(handshake);
      clearInterval(link.heartbeat);
      clearInterval(link.catalogTimer);
      link.abort.abort('connection-lost');
      this.options.assistantEngine?.clearConnection();
      link.modelSessions?.close();
      link.models=undefined;
      link.development?.detach();
      if (this.link !== link) return;
      this.link = undefined;
      if (code === 4003 && this.hasWelcomed) this.options.onRevoked();
      this.scheduleReconnect();
    });
  }

  private isCurrent(link: Link): boolean {
    return this.link === link && !this.stop.signal.aborted && !link.abort.signal.aborted && link.socket.readyState === WebSocket.OPEN;
  }

  private send(link: Link, message: WorkerMessage): boolean {
    if (!this.isCurrent(link)) return false;
    try { this.options.assertAuthorized(); }
    catch { link.abort.abort(); link.socket.terminate(); return false; }
    const data = JSON.stringify(message), size = Buffer.byteLength(data);
    const limit = message.type === 'development' ? MAX_DEVELOPMENT_FRAME_BYTES : MAX_WIRE_BYTES;
    if (size > limit) throw Error('Worker message exceeds wire limit');
    if (link.socket.bufferedAmount + size > Math.min(2 * limit, MAX_WIRE_BYTES)) {
      link.socket.terminate();
      return false;
    }
    link.socket.send(data, error => { if (error) link.socket.terminate(); });
    return true;
  }

  private async receive(link: Link, raw: RawData, binary: boolean): Promise<void> {
    if (binary) throw Error('Expected a JSON Worker frame');
    const data = raw.toString();
    const message = serverMessageSchema.parse(JSON.parse(data));
    const deviceId = this.options.config.worker_id;
    if (message.type === 'challenge' && link.generation === undefined) {
      link.generation = message.connection_generation;
      this.options.assistantEngine?.setConnectionGeneration(link.generation);
      const payload = `luoshu:device:v${PROTOCOL_VERSION}:${message.nonce}:${deviceId}:${link.generation}`;
      const signature = sign(null, Buffer.from(payload), this.key).toString('base64url');
      this.send(link, {type: 'auth', device_id: deviceId, connection_generation: link.generation, signature, report: link.report});
      return;
    }
    if (message.type === 'welcome' && !link.welcomed && link.generation === message.connection_generation && message.device_id === deviceId) {
      link.welcomed = this.hasWelcomed = true;
      const configuredHost=this.options.config.model_direct_host;
      const directHost=configuredHost===undefined?Object.values(networkInterfaces()).flat().find(address=>address?.family==='IPv4'&&!address.internal)?.address:configuredHost??undefined;
      link.modelSessions=new WorkerModelSessions({origin:this.options.config.url,directHost,
        route:selection=>link.models?.route(selection),send:frame=>{this.send(link,frame);}});
      link.development = this.options.development.attach(payload => this.send(link, {type: 'development', payload}), () => link.socket.terminate());
      const heartbeat = () => this.send(link, {type: 'heartbeat'});
      heartbeat();
      link.heartbeat = setInterval(heartbeat, message.heartbeat_ms).unref();
      this.refreshModels(link);
      link.catalogTimer = setInterval(() => this.refreshModels(link), 60_000).unref();
      return;
    }
    if (!link.welcomed) throw Error('Worker must authenticate first');
    if(message.type==='assistant_engine_request'){
      const runtime=this.options.assistantEngine;
      if(!runtime)throw Error('Assistant engine is unavailable');
      try {
        const response=await runtime.handle(message.request);
        this.send(link,{type:'assistant_engine_response',response});
      } catch(error) {
        this.send(link,{type:'assistant_engine_error',request_id:message.request.request_id,code:'ENGINE_REQUEST_FAILED',message:String(error instanceof Error?error.message:error).slice(0,2000),retryable:false});
      }
      return;
    }
    if('session_id' in message){link.modelSessions!.receive(message);return;}
    if (message.type === 'development') {
      if (Buffer.byteLength(data) > MAX_DEVELOPMENT_FRAME_BYTES) throw Error('Development frame exceeds wire limit');
      link.development!.receive(message.payload);
      if (!link.ready && message.payload.type === 'ready') {
        link.ready = true;
        this.nextDelay = 500;
        this.options.onReady();
      }
      return;
    }
    throw Error('Unexpected Worker frame');
  }

  private sendAssistantEvent(event:import('../protocol/index.js').EngineWireEvent):void {
    const link=this.link;if(!link||!link.welcomed)return;
    this.send(link,event);
  }

  private refreshModels(link:Link){
    if(link.catalogRefresh || !this.isCurrent(link))return;
    link.catalogRefresh=(async()=>{
      let inventory:ModelInventory|undefined;
      try {
        const environment={...(await readDevelopmentEnvironment(userInfo().homedir).catch(()=>process.env)),
          ...Object.fromEntries(['HOME','USERPROFILE','CODEX_HOME','PI_CODING_AGENT_DIR','CLAUDE_CONFIG_DIR','OPENCODE_CONFIG_DIR','XDG_CONFIG_HOME','XDG_CACHE_HOME','XDG_DATA_HOME','OPENAI_BASE_URL','OPENAI_API_KEY','ANTHROPIC_BASE_URL','ANTHROPIC_API_KEY','ANTHROPIC_AUTH_TOKEN']
            .filter(key=>process.env[key]!==undefined).map(key=>[key,process.env[key]!]))};
        inventory=await discoverLocalModelProviders(environment,link.abort.signal);
      } catch {if(link.abort.signal.aborted)return;}
      if(!this.isCurrent(link))return;
      link.models=inventory;
      link.catalogRevision=(link.catalogRevision??0)+1;
      this.send(link,{type:'model_catalog',device_id:this.options.config.worker_id,connection_generation:link.generation!,revision:link.catalogRevision,models:inventory?.models??[]});
    })().catch(()=>link.socket.terminate()).finally(()=>{
      link.catalogRefresh=undefined;
    });
  }
}

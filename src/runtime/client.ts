import {createPrivateKey, sign} from 'node:crypto';
import WebSocket, {type RawData} from 'ws';
import {networkInterfaces} from 'node:os';
import {MAX_WIRE_BYTES, PROTOCOL_VERSION,  serverMessageSchema,
  type DeviceObservation, type ModelSourceConfig, type ModelSourceCredentials, type WorkerMessage} from '../protocol/index.js';
import {MAX_DEVELOPMENT_FRAME_BYTES, type createDevelopmentRelay} from '../development/development-relay.js';
import {loadWorkerConfig, type WorkerConfig} from './environment.js';
import {discoverModelProviders,type ModelInventory} from './model-providers.js';
import {WorkerModelSessions} from './model-sessions.js';

type DevelopmentRelay = ReturnType<typeof createDevelopmentRelay>;
interface WorkerClientOptions {
  stateDir: string;
  config: WorkerConfig;
  development: DevelopmentRelay;
  describe: (config: WorkerConfig) => Promise<DeviceObservation>;
  assertAuthorized: () => void;
  onReady: () => void;
  onRevoked: () => void;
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
  sources: Map<string, {config: ModelSourceConfig; api_key?: string; ready?: boolean}>;
  catalogRequested?: boolean;
  sourceRevision?: number;
  catalogPending?: boolean;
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
  }

  start(): void { void this.connect(); }

  modelProxy(id:string,task:string,signal:AbortSignal,agent:import('../protocol/index.js').AgentId) {
    const sessions=this.link?.modelSessions;
    if(!sessions)throw Error('Temporary model transport is unavailable');
    return sessions.proxy(id,task,signal,agent==='codex'?'openai_responses':agent==='claude_code'?'anthropic_messages':agent==='pi'?undefined:'openai_chat_completions');
  }

  close(): void {
    this.stop.abort();
    clearTimeout(this.reconnect);
    this.link?.abort.abort();
    this.link?.socket.terminate();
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
    const link: Link = {socket, report, abort: new AbortController(), welcomed: false, ready: false, sources: new Map()};
    this.link = link;
    const handshake = setTimeout(() => socket.terminate(), 15_000).unref();
    socket.on('error', () => socket.terminate());
    socket.on('message', (raw, binary) => {
      if (!this.isCurrent(link)) return;
      try {
        this.options.assertAuthorized();
        this.receive(link, raw, binary);
        if (link.ready) clearTimeout(handshake);
      } catch {
        link.abort.abort('invalid-protocol-frame');
        socket.close(1008, `Invalid Worker protocol v${PROTOCOL_VERSION} message`);
      }
    });
    socket.once('close', code => {
      clearTimeout(handshake);
      clearInterval(link.heartbeat);
      clearInterval(link.catalogTimer);
      link.abort.abort('connection-lost');
      link.modelSessions?.close();
      link.sources.clear();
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

  private receive(link: Link, raw: RawData, binary: boolean): void {
    if (binary) throw Error('Expected a JSON Worker frame');
    const data = raw.toString();
    const message = serverMessageSchema.parse(JSON.parse(data));
    const deviceId = this.options.config.worker_id;
    if (message.type === 'challenge' && link.generation === undefined) {
      link.generation = message.connection_generation;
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
      return;
    }
    if (!link.welcomed) throw Error('Worker must authenticate first');
    if(message.type==='model_catalog_request'){
      link.catalogRequested = true;
      this.refreshModels(link);
      link.catalogTimer??=setInterval(()=>this.refreshModels(link),60_000).unref();
      return;
    }
    if(message.type==='model_source_config'){
      this.sourceConfig(link, message);
      return;
    }
    if(message.type==='model_source_credentials'){
      this.sourceCredentials(link, message);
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

  private refreshModels(link:Link){
    if(!link.catalogRequested || !this.isCurrent(link))return;
    if(link.catalogRefresh){link.catalogPending=true;return;}
    const sourceRevision=link.sourceRevision;
    link.catalogRefresh=(async()=>{
      let inventory:ModelInventory|undefined;
      try {
        const sources=[...link.sources.values()]
          .filter(source=>source.ready && source.config.base_url && source.config.protocols.length)
          .map(source=>({source_id:source.config.source_id,source_revision:source.config.revision,base_url:source.config.base_url!.replace(/\/+$/u,''),protocols:source.config.protocols,...(source.api_key?{api_key:source.api_key}: {})}));
        inventory=await discoverModelProviders(sources,link.abort.signal);
      } catch {if(link.abort.signal.aborted)return;}
      if(sourceRevision!==link.sourceRevision)return;
      link.models=inventory;
      link.catalogRevision=(link.catalogRevision??0)+1;
      this.send(link,{type:'model_catalog',device_id:this.options.config.worker_id,connection_generation:link.generation!,revision:link.catalogRevision,models:inventory?.models??[]});
    })().catch(()=>link.socket.terminate()).finally(()=>{
      link.catalogRefresh=undefined;
      if(link.catalogPending){link.catalogPending=false;this.refreshModels(link);}
    });
  }

  private sourceConfig(link:Link, config:ModelSourceConfig):void {
    const prior=link.sources.get(config.source_id);
    if(prior && prior.config.revision>config.revision)return;
    link.catalogRequested=true;
    link.catalogTimer??=setInterval(()=>this.refreshModels(link),60_000).unref();
    link.sourceRevision=(link.sourceRevision??0)+1;
    link.models=undefined;
    if(config.base_url===null || config.protocols.length===0 || config.source_token===null){
      link.sources.set(config.source_id,{config,ready:false});
      this.refreshModels(link);
      return;
    }
    link.sources.set(config.source_id,{config,ready:false});
    if(config.expires_at<=Date.now()){this.refreshModels(link);return;}
    this.refreshModels(link);
    this.send(link,{type:'model_source_credentials_request',source_id:config.source_id,revision:config.revision,source_token:config.source_token});
  }

  private sourceCredentials(link:Link, credentials:ModelSourceCredentials):void {
    const source=link.sources.get(credentials.source_id);
    if(!source || source.config.revision!==credentials.revision || source.config.source_token===null || source.config.expires_at<=Date.now())return;
    source.api_key=credentials.api_key??undefined;
    source.ready=true;
    link.sourceRevision=(link.sourceRevision??0)+1;
    this.refreshModels(link);
  }
}

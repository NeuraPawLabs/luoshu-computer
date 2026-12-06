import {createPrivateKey, sign} from 'node:crypto';
import WebSocket, {type RawData} from 'ws';
import {MAX_WIRE_BYTES, PROTOCOL_VERSION,  serverMessageSchema,
  type DeviceObservation, type WorkerMessage} from '../protocol/index.js';
import {MAX_DEVELOPMENT_FRAME_BYTES, type createDevelopmentRelay} from '../development/development-relay.js';
import {loadWorkerConfig, type WorkerConfig} from './environment.js';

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
    const link: Link = {socket, report, abort: new AbortController(), welcomed: false, ready: false};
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
      link.abort.abort('connection-lost');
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
      link.development = this.options.development.attach(payload => this.send(link, {type: 'development', payload}), () => link.socket.terminate());
      const heartbeat = () => this.send(link, {type: 'heartbeat'});
      heartbeat();
      link.heartbeat = setInterval(heartbeat, message.heartbeat_ms).unref();
      return;
    }
    if (!link.welcomed) throw Error('Worker must authenticate first');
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
}

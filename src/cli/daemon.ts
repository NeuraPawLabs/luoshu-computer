import {randomBytes} from 'node:crypto';
import {auditCodexEngine, describeWorker, loadWorkerConfig} from '../runtime/environment.js';
import {WorkerClient} from '../runtime/client.js';
import {tryLockWorkerDaemon} from '../runtime/config-lock.js';
import {DevelopmentChat} from '../development/development-chat.js';
import {createDevelopmentRelay} from '../development/development-relay.js';
import {managedDevelopmentEnvironment,readDevelopmentEnvironment} from '../development/local-environment.js';
import {OwnerAccess} from '../development/owner-access.js';
import {startOwnerDevelopmentServer} from '../development/owner-server.js';
import type {ComputerPaths} from './paths.js';
import {assertWorkerEnrollment, assertWorkerStateDirectory} from './setup.js';
import {confirmComputerUpdate} from './update.js';
import {AssistantEngineRuntime} from '../engines/assistant-engine-runtime.js';
import {DevelopmentAudit} from '../development/audit.js';
import {AuditCollectorClient,detectAuditCollector} from '../development/audit-collector.js';

export async function runComputerDaemon({paths, signal}: {paths: ComputerPaths; signal?: AbortSignal}): Promise<void> {
  if (process.getuid?.() === 0) throw Error('Run Computer as the owner account without sudo');
  await assertWorkerStateDirectory(paths.state);
  const unlock = await tryLockWorkerDaemon(paths.state);
  if (!unlock) throw Error('Computer is already running or updating');
  const stop = new AbortController();
  const halt = () => stop.abort();
  const shutdown = signal ? AbortSignal.any([stop.signal, signal]) : stop.signal;
  process.once('SIGINT', halt);
  process.once('SIGTERM', halt);
  let access: OwnerAccess | undefined;
  let native: Awaited<ReturnType<typeof startOwnerDevelopmentServer>> | undefined;
  let confirmation: Promise<void> | undefined;
  let relay: ReturnType<typeof createDevelopmentRelay> | undefined;
  let chat: DevelopmentChat | undefined;
  let client: WorkerClient | undefined;
  let assistant: AssistantEngineRuntime | undefined;
  let enrollmentTimer: ReturnType<typeof setInterval> | undefined;
  let audit: DevelopmentAudit | undefined;
  let collector: AuditCollectorClient | undefined;
  try {
    if (shutdown.aborted) return;
    const config = await loadWorkerConfig(paths.state);
    const enrollment = new OwnerAccess(paths.state);
    access = enrollment;
    const assertAuthorized = () => assertWorkerEnrollment(enrollment, config);
    assertAuthorized();
    enrollmentTimer = setInterval(() => {
      try { assertAuthorized(); } catch { halt(); }
    }, 1000).unref();
    const loadAgentPaths = async () => {
      const config = await loadWorkerConfig(paths.state);
      assertAuthorized();
      return config.agent_paths ?? {};
    };
    const capability=await detectAuditCollector();
    collector=new AuditCollectorClient(capability);
    audit = new DevelopmentAudit(paths.state,capability,collector);
    await audit.recover();
    const workspaceToken=randomBytes(32).toString('base64url');
    const workspace = new DevelopmentChat({
      stateDir: paths.state, binding: config.binding_id, loadEnvironment: readDevelopmentEnvironment, loadAgentPaths, assertAuthorized, audit,
      modelProxy: (id,task,signal,agent) => client!.modelProxy(id,task,signal,agent),
      modelContextWindow: modelId => client?.modelContextWindow(modelId),
    });
    chat = workspace;
    await workspace.recoverNativeUnits();
    assistant = new AssistantEngineRuntime({
      stateDir: paths.state,
      deviceId: config.worker_id,
      loadAgentPaths,
      assertAuthorized,
      nativeLease: owner => workspace.acquireNativeLease(owner),
    });
    const relayToken=randomBytes(32).toString('base64url');
    native = await startOwnerDevelopmentServer({
      stateDir: paths.state, loadAgentPaths, relayToken,workspaceToken,workspace:command=>workspace.workspaceControl(command),
      audit,
      loadEnvironment: async cwd=>managedDevelopmentEnvironment(paths.state,await readDevelopmentEnvironment(cwd)),
      acquireTerminalWriter: session => workspace.acquireTerminalWriter(session),
      onNoticesChanged: () => relay?.noticesChanged(),
    });
    workspace.configureWorkspaceControl(native.url,workspaceToken,relayToken);
    if (shutdown.aborted) return;
    relay = createDevelopmentRelay({issuer: config.url, deviceId: config.worker_id, bindingId: config.binding_id,
      listenerUrl: native.url, relayToken, chat: command => workspace.handle(command)});
    client = new WorkerClient({
      stateDir: paths.state, config, assertAuthorized, development: relay,
      assistantEngine: assistant,
      describe: current => describeWorker(current, {nativeAudit: auditCodexEngine}),
      onReady: () => { confirmation ??= confirmComputerUpdate(paths).catch(error => { console.error('Could not confirm Computer update:', error.message); }); },
      onRevoked: halt,
    });
    client.start();
    await new Promise<void>(resolve => shutdown.aborted ? resolve() : shutdown.addEventListener('abort', () => resolve(), {once: true}));
  } finally {
    clearInterval(enrollmentTimer);
    process.off('SIGINT', halt);
    process.off('SIGTERM', halt);
    relay?.close();
    try {
      const results = await Promise.allSettled([client?.close(), chat?.close(), native?.close(), confirmation]);
      for (const result of results) if (result.status === 'rejected') throw result.reason;
    } finally { try { collector?.close(); } finally { try { audit?.close(); } finally { try { access?.close(); } finally { await unlock(); } } } }
  }
}

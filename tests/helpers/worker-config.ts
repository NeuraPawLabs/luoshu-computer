import {randomUUID} from 'node:crypto';
import {createIdentity, writeWorkerConfig, type WorkerConfig} from '../../src/runtime/environment.js';

export function workerConfig(input: Omit<WorkerConfig, 'worker_id' | 'owner_id' | 'binding_id' | 'identity'> & Partial<Pick<WorkerConfig, 'worker_id' | 'owner_id' | 'binding_id' | 'identity'>>): WorkerConfig {
  const {worker_id, ...rest} = input;
  return {owner_id: 'fixture-owner', binding_id: randomUUID(), identity: createIdentity(), ...rest,
    worker_id: worker_id && /^[a-f0-9-]{36}$/i.test(worker_id) ? worker_id : randomUUID()};
}

export async function saveWorkerConfig(stateDir: string, input: Parameters<typeof workerConfig>[0]): Promise<WorkerConfig> {
  const config = workerConfig(input);
  await writeWorkerConfig(stateDir, config);
  return config;
}

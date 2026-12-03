import {constants} from 'node:fs';
import {open} from 'node:fs/promises';
import {join} from 'node:path';
import {nativeDevelopmentDescriptorSchema, type NativeDevelopmentReport} from '../protocol/native-development.js';
import type {WorkerConfig} from './environment.js';

const DESCRIPTOR_LIMIT = 4096;

/** Read metadata only. The task Worker has no access to the native account or its credentials. */
export async function readNativeDevelopmentReport(stateDir: string, config: WorkerConfig): Promise<NativeDevelopmentReport | undefined> {
  try {
    const handle = await open(join(stateDir, 'native-development.json'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > DESCRIPTOR_LIMIT) return;
      const buffer = Buffer.alloc(DESCRIPTOR_LIMIT + 1);
      const {bytesRead} = await handle.read(buffer);
      if (bytesRead > DESCRIPTOR_LIMIT) return;
      const descriptor = nativeDevelopmentDescriptorSchema.parse(JSON.parse(buffer.toString('utf8', 0, bytesRead)));
      if (descriptor.device_id === config.worker_id && descriptor.issuer === new URL(config.url).origin) {
        return {origin: descriptor.origin, binding_id: descriptor.binding_id};
      }
    } finally {
      await handle.close();
    }
  } catch { /* An absent or invalid descriptor leaves native development unadvertised. */ }
}

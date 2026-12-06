import {join, resolve} from 'node:path';
import {rm} from 'node:fs/promises';
import {assertWorkerStateDirectory} from '../cli/setup.js';
import {lockWorkerConfig} from '../runtime/config-lock.js';
import {OwnerAccess} from './owner-access.js';

type Command = 'native-revoke' | 'native-unbind';

export function isOwnerDevelopmentCommand(value?: string): value is Command {
  return value === 'native-revoke' || value === 'native-unbind';
}

export async function runOwnerDevelopmentCommand(command: Command, args: string[]): Promise<void> {
  const allowed = command === 'native-revoke' ? ['--state', '--credential-id'] : ['--state'];
  const options = new Map<string, string>();
  for (let index = 0; index < args.length; index += 2) {
    const option = args[index], value = args[index + 1];
    if (!allowed.includes(option) || options.has(option)) throw Error(`Unknown or repeated argument ${option}`);
    if (!value || value.startsWith('--')) throw Error(`Missing value for ${option}`);
    options.set(option, value);
  }
  const state = options.get('--state');
  if (!state) throw Error(`${command} requires --state`);
  const credentialId = options.get('--credential-id');
  if (command === 'native-revoke' && !credentialId) throw Error('native-revoke requires --credential-id');
  const stateDir = resolve(state);
  await assertWorkerStateDirectory(stateDir);
  const unlock = await lockWorkerConfig(stateDir);
  try {
    const access = new OwnerAccess(stateDir);
    try {
      if (credentialId) {
        access.revoke(credentialId);
        console.log(JSON.stringify({revoked: true}));
      } else {
        access.unbind();
        await rm(join(stateDir, 'config.json'), {force: true});
        console.log(JSON.stringify({unbound: true}));
      }
    } finally { access.close(); }
  } finally { await unlock(); }
}

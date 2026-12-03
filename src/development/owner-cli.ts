import {readFile} from 'node:fs/promises';
import {isAbsolute, resolve} from 'node:path';
import {lockAccountExecution} from '../runtime/account-execution-lock.js';
import {OwnerAccess} from './owner-access.js';
import {startOwnerDevelopmentServer} from './owner-server.js';

const commands = ['native-bind', 'native-pair', 'native-run', 'native-revoke', 'native-unbind'] as const;
type Command = typeof commands[number];

export function isOwnerDevelopmentCommand(value?: string): value is Command {
  return commands.some(command => command === value);
}

const optionsByCommand = {
  'native-bind': ['state', 'issuer', 'subject', 'device-id', 'endpoint'],
  'native-pair': ['state', 'issuer', 'subject'],
  'native-revoke': ['state', 'credential-id'],
  'native-unbind': ['state'],
  'native-run': ['state', 'host', 'port', 'codex-path', 'opencode-path', 'tls-cert', 'tls-key', 'root', 'origin'],
} satisfies Record<Command, string[]>;

function parseOptions(command: Command, args: string[]) {
  const options: Record<string, string | undefined> = {};
  const roots: string[] = [], origins: string[] = [];
  for (let index = 0; index < args.length; index += 2) {
    const token = args[index];
    const key = token.slice(2);
    if (!token.startsWith('--') || !optionsByCommand[command].includes(key) || Object.hasOwn(options, key)) {
      throw new Error(`Unknown or repeated argument ${token}`);
    }
    const value = args[index + 1];
    if (!value || value.startsWith('--')) throw new Error(`Missing value for ${token}`);
    if (key === 'root') roots.push(value);
    else if (key === 'origin') origins.push(value);
    else options[key] = value;
  }
  return {options, roots, origins};
}

export async function runOwnerDevelopmentCommand(command: Command, args: string[]): Promise<void> {
  const {options, roots, origins} = parseOptions(command, args);
  if (!options.state) throw new Error(`${command} requires --state`);
  const stateDir = resolve(options.state);
  if (command === 'native-run') {
    if (!roots.length) throw new Error('native-run requires at least one device-local --root');
    const certPath = options['tls-cert'], keyPath = options['tls-key'];
    if (Boolean(certPath) !== Boolean(keyPath)) throw new Error('TLS certificate and key must be specified together');
    const port = Number(options.port ?? '47831');
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid native listener port');
    const release = await lockAccountExecution('native');
    try {
      const tls = certPath && keyPath ? {cert: await readFile(certPath), key: await readFile(keyPath)} : undefined;
      const server = await startOwnerDevelopmentServer({stateDir, roots, origins, host: options.host, port, tls,
        agentPaths: {codex: options['codex-path'], opencode: options['opencode-path']}});
      console.log(JSON.stringify({url: server.url, protocol: 'owner-native-v1'}));
      await new Promise<void>((resolve, reject) => {
        let closing = false;
        const close = () => {
          if (closing) return;
          closing = true;
          process.off('SIGINT', close);
          process.off('SIGTERM', close);
          void server.close().then(resolve, reject);
        };
        process.on('SIGINT', close);
        process.on('SIGTERM', close);
      });
    } finally { await release(); }
    return;
  }
  if (command === 'native-bind' && !isAbsolute(options.state)) throw new Error('native-bind requires an absolute --state path');
  const access = new OwnerAccess(stateDir);
  try {
    if (command === 'native-pair' || command === 'native-bind') {
      if (!options.issuer || !options.subject) throw new Error(`${command} requires --issuer and stable --subject`);
      const owner = {issuer: options.issuer, subject: options.subject};
      if (command === 'native-bind') {
        if (!options['device-id'] || !options.endpoint) throw new Error('native-bind requires --device-id and --endpoint');
        console.log(JSON.stringify(access.bindDevelopment(owner, options['device-id'], options.endpoint)));
      } else console.log(JSON.stringify(access.preparePair(owner)));
    } else if (command === 'native-revoke') {
      if (!options['credential-id']) throw new Error('native-revoke requires --credential-id');
      access.revoke(options['credential-id']);
      console.log(JSON.stringify({revoked: true}));
    } else {
      access.unbind();
      console.log(JSON.stringify({unbound: true}));
    }
  } finally { access.close(); }
}

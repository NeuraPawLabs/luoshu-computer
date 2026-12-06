import {spawn} from 'node:child_process';
import {mkdir,open} from 'node:fs/promises';
import {join} from 'node:path';

// Linux flock releases the lock when either process exits, including crashes.
// Keep the read/validate/write transaction inside this lease in every editor.
export async function lockWorkerConfig(stateDir: string): Promise<() => Promise<void>> {
  await mkdir(stateDir, {recursive: true, mode: 0o700});
  const release = await lock(join(stateDir, 'config.lock'), ['--timeout', '5', '--conflict-exit-code', '73']);
  if (!release) throw Error('设备配置正被其他进程修改，请稍后重试');
  return release;
}

async function lock(path: string, args: string[]): Promise<(() => Promise<void>) | undefined> {
  const file = await open(path, 'a', 0o600);
  await file.close();
  return new Promise((resolve, reject) => {
    const child = spawn('flock', ['--exclusive', ...args, path, process.execPath, '-e',
      "process.stdout.write('locked');process.stdin.resume();"], {stdio: ['pipe', 'pipe', 'ignore']});
    let locked = false;
    const closed = new Promise<void>(done => child.once('close', code => {
      done();
      if (locked) return;
      if (code === 73) resolve(undefined);
      else reject(Error('Could not acquire Computer lock'));
    }));
    child.once('error', reject);
    child.stdin.on('error', () => {});
    child.stdout.once('data', () => {
      locked = true;
      resolve(async () => { child.stdin.end(); await closed; });
    });
  });
}

/** An update and a Computer daemon must not use the installation at the same time. */
export function tryLockWorkerDaemon(stateDir: string): Promise<(() => Promise<void>) | undefined> {
  return lock(join(stateDir, 'daemon.lock'), ['--nonblock', '--conflict-exit-code', '73']);
}

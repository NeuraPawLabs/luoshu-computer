import { homedir } from 'node:os';
import { join } from 'node:path';

export type ComputerMode = 'tasks' | 'development';

export interface ComputerPaths {
  mode?: ComputerMode;
  root: string;
  state: string;
  versions: string;
  current: string;
  executable: string;
  service: string;
}

export function resolveComputerPaths(home = homedir(), mode: ComputerMode = 'tasks'): ComputerPaths {
  const root = join(home, '.local', 'share', 'luoshu-computer');
  return {
    ...(mode==='development'?{mode}:{}),
    root,
    state: join(root, mode==='development'?'development-state':'state'),
    versions: join(root, 'versions'),
    current: join(root, 'current'),
    executable: join(home, '.local', 'bin', 'luoshu-computer'),
    service: join(home, '.config', 'systemd', 'user', mode === 'development' ? 'luoshu-computer-development.service' : 'luoshu-computer.service'),
  };
}

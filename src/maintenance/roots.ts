import {resolve} from 'node:path';
import {accessibleDirectory} from '../shared/local-path.js';

export async function validateMaintenanceRoots(roots:string[]):Promise<string[]> {
  if (roots.length > 32) throw Error('At most 32 maintenance roots are allowed');
  const canonical = await Promise.all(roots.map(async path => {
    const directory = await accessibleDirectory(path);
    if (directory !== resolve(path)) throw Error('Symbolic links are not allowed in maintenance roots');
    return directory;
  }));
  return [...new Set(canonical)];
}

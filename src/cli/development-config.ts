import {mkdir, readFile, rename, rm, writeFile} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {z} from 'zod';
import {nativeDevelopmentOriginSchema} from '../protocol/native-development.js';
import type {ComputerPaths} from './paths.js';

const configSchema = z.object({
  device_id: z.uuid(),
  issuer: nativeDevelopmentOriginSchema,
  owner_id: z.string().min(1).max(512),
  binding_id: z.uuid(),
  name: z.string().trim().min(1).max(100),
  roots: z.array(z.string().min(1).max(4096).startsWith('/')).min(1).max(32),
  release_url: z.string().optional(),
  release_repository: z.string().optional(),
  release_public_key: z.string().optional(),
}).strict();
export type DevelopmentConfig = z.infer<typeof configSchema>;

export async function loadDevelopmentConfig(stateDir:string):Promise<DevelopmentConfig> {
  return configSchema.parse(JSON.parse(await readFile(join(stateDir,'development.json'),'utf8')));
}

export async function findDevelopmentConfig(paths:ComputerPaths):Promise<DevelopmentConfig|undefined> {
  try { return await loadDevelopmentConfig(paths.state); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
}

export async function saveDevelopmentConfig(stateDir:string, config:DevelopmentConfig):Promise<void> {
  const value = configSchema.parse(config);
  await mkdir(stateDir,{recursive:true,mode:0o700});
  const path=join(stateDir,'development.json'), temporary=`${path}.new-${randomUUID()}`;
  try {
    await writeFile(temporary,`${JSON.stringify(value,null,2)}\n`,{mode:0o600,flag:'wx'});
    await rename(temporary,path);
  } finally { await rm(temporary,{force:true}); }
}

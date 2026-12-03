import {userInfo} from 'node:os';
import {lstat, mkdir} from 'node:fs/promises';
import {z} from 'zod';
import type {ComputerPaths} from './paths.js';
import {createIdentity} from '../runtime/environment.js';
import {nativeDevelopmentOriginSchema} from '../protocol/native-development.js';
import {OwnerAccess} from '../development/owner-access.js';
import {validateDevelopmentRoots} from '../development/root-policy.js';
import {lockAccountExecution} from '../runtime/account-execution-lock.js';
import {findDevelopmentConfig, saveDevelopmentConfig, type DevelopmentConfig} from './development-config.js';
import {installUserService} from './service.js';
import {computerReleaseSetup} from './setup.js';

export interface DevelopmentSetupOptions {
  paths:ComputerPaths; home?:string; server:string; code:string; name:string; developmentRoots?:string[];
  releaseUrl?:string; releaseKey?:string; lockAccount?:()=>Promise<()=>Promise<void>>;
  run?:(program:string,args:string[])=>Promise<void>|void;
}

const enrolledDevice = z.object({device_id:z.uuid(),status:z.literal('active'),owner_id:z.string().min(1).max(512)});

function enrollmentOrigin(server:string):string {
  const {origin} = new URL(server);
  if (server !== origin && server !== `${origin}/`) throw Error('Expected the Luoshu server origin');
  return nativeDevelopmentOriginSchema.parse(origin);
}

async function enroll(options:DevelopmentSetupOptions, issuer:string, name:string, roots:string[]):Promise<DevelopmentConfig> {
  const releaseSource = await computerReleaseSetup(options);
  const {state} = options.paths;
  await mkdir(state,{recursive:true,mode:0o700});
  const stateInfo = await lstat(state);
  if (!stateInfo.isDirectory() || stateInfo.uid !== process.getuid?.() || (stateInfo.mode & 0o077)) {
    throw Error('Unsafe native development state directory');
  }
  const access = new OwnerAccess(state);
  try {
    if (access.binding()?.issuer && access.binding()?.issuer !== issuer) throw Error('Development already bound to another server');
    const identity = await createIdentity(state);
    const response = await fetch(`${issuer}/api/devices/join`,{
      method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify({code:options.code,name,public_key:identity.publicKey,mode:'development'}),
      redirect:'error',signal:AbortSignal.timeout(15_000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw Error(`Development registration failed (${response.status})`);
    }
    const result = enrolledDevice.parse(await response.json());
    const {binding_id} = access.bindDevelopment({issuer,subject:result.owner_id},result.device_id,issuer);
    const config = {...result,...releaseSource,issuer,name,roots,binding_id};
    const {status:_status,...saved} = config;
    await saveDevelopmentConfig(state,saved);
    return saved;
  } finally { access.close(); }
}

export async function setupDevelopmentComputer(options:DevelopmentSetupOptions):Promise<{workerId:string;status:'active';service:'started'}> {
  if (process.getuid?.() === 0) throw Error('Run development setup as the owner account without sudo');
  const issuer = enrollmentOrigin(options.server);
  const name=options.name.trim();
  if (!name || name.length > 100) throw Error('Device name must contain 1 to 100 characters');
  const roots=validateDevelopmentRoots(options.developmentRoots ?? [options.home ?? userInfo().homedir]);
  if (!roots.length) throw Error('Select at least one development directory');
  const release = await (options.lockAccount ?? (() => lockAccountExecution('native')))();
  let config:DevelopmentConfig;
  try {
    const previous = await findDevelopmentConfig(options.paths);
    if (previous && previous.issuer !== issuer) throw Error('Development already configured for another server');
    config = previous ?? await enroll(options,issuer,name,roots);
  } finally { await release(); }
  await installUserService(options.paths,options.run);
  return {workerId:config.device_id,status:'active',service:'started'};
}

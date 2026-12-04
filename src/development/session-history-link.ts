import {randomUUID} from 'node:crypto';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {parse,type ParseError} from 'jsonc-parser';
import type {AgentId} from '../protocol/index.js';
import type {DevelopmentAgentSessions} from './agent-sessions.js';

interface HistoryLink {
  environment:NodeJS.ProcessEnv;
  flags?:string[];
  resolve(store:DevelopmentAgentSessions,cwd:string):Promise<string|undefined>;
  dispose?():Promise<void>;
}

const captureOpenCodeSession = `import { writeFile } from 'node:fs/promises';
export const LuoshuSession = async ({ directory }, { destination }) => ({
  async event({ event }) {
    if (event.type !== 'session.created') return;
    const session = event.properties?.info;
    if (!session || session.parentID || session.directory !== directory || typeof session.id !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(session.id)) return;
    await writeFile(destination, session.id, { flag: 'wx', mode: 0o600 }).catch(() => {});
  },
});
`;

export async function linkDevelopmentHistory(agent:AgentId,environment:NodeJS.ProcessEnv):Promise<HistoryLink|undefined> {
  if (agent==='codex') {
    const originator=`luoshu_dev_${randomUUID().replaceAll('-','')}`;
    return {environment:{...environment,CODEX_INTERNAL_ORIGINATOR_OVERRIDE:originator},flags:['--no-daemon'],
      resolve:(store,cwd)=>store.codexSessionForOrigin(cwd,originator)};
  }
  const errors:ParseError[]=[];
  const config=parse(environment.OPENCODE_CONFIG_CONTENT||'{}',errors,{allowTrailingComma:true});
  if (errors.length || !config || typeof config!=='object' || Array.isArray(config)) return;
  const folder=await mkdtemp(join(tmpdir(),'luoshu-opencode-session-'));
  const module=join(folder,'session.mjs');
  const destination=join(folder,'id');
  try {await writeFile(module,captureOpenCodeSession,{mode:0o600});}
  catch (error) {await rm(folder,{recursive:true,force:true});throw error;}
  const plugins=[...(Array.isArray(config.plugin)?config.plugin:[]),[pathToFileURL(module).href,{destination}]];
  let nativeId:string|undefined;
  const readId=async()=>{
    const id=await readFile(destination,'utf8').catch(()=>undefined);
    if (id&&/^[a-zA-Z0-9_-]{1,100}$/.test(id)) nativeId=id;
    return nativeId;
  };
  return {
    environment:{...environment,OPENCODE_CONFIG_CONTENT:JSON.stringify({...config,plugin:plugins})},
    resolve:()=>nativeId?Promise.resolve(nativeId):readId(),
    async dispose(){await readId();await rm(folder,{recursive:true,force:true});},
  };
}

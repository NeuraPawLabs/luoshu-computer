import {isAbsolute} from 'node:path';
import {fileURLToPath} from 'node:url';
import {z} from 'zod';

const value=z.string().refine(s=>!s.includes('\0'),'NUL is forbidden');
const path=value.refine(isAbsolute,'An absolute path is required');
export const nativeLaunchSchema=z.object({executable:path,args:z.array(value),cwd:path,env:z.record(z.string(),value),unitName:z.string().regex(/^luoshu-codex-[a-z0-9-]{1,90}$/u),ownerToken:z.string().uuid(),agent:z.enum(['codex','opencode','pi','claude_code']).optional()}).strict();
export type NativeLaunch=z.infer<typeof nativeLaunchSchema>;

/** No app/service tokens, loader injection, inherited Node flags or manager
 * environment. The Codex model key is allowed only for a temporary model session. */
export function nativeTargetEnvironment(env:NodeJS.ProcessEnv={},agent?:NativeLaunch['agent']):Record<string,string>{
 const result:Record<string,string>={};
 for(const [key,value] of Object.entries(env)){
  const shared=/^(?:HOME|PATH|CODEX_HOME|TMPDIR|LANG|LANGUAGE|LC_[A-Z0-9_]+|XDG_CONFIG_HOME|XDG_CACHE_HOME|XDG_DATA_HOME|LUOSHU_AUDIT_TRACE_DIR|LUOSHU_AUDIT_SCOPE|LUOSHU_AUDIT_MODE|LUOSHU_WORKSPACE_ID|LUOSHU_WORKSPACE_URL|LUOSHU_WORKSPACE_TOKEN|LUOSHU_WORKSPACE_RELAY)$/u.test(key);
  const agentEnv=(agent==='codex'&&key==='LUOSHU_WORKER_MODEL_KEY') ||
    (agent==='opencode'&&/^(?:OPENCODE_SERVER_(?:USERNAME|PASSWORD)|OPENCODE_DISABLE_(?:AUTOUPDATE|DEFAULT_PLUGINS|PROJECT_CONFIG|EXTERNAL_SKILLS|LSP_DOWNLOAD|CLAUDE_CODE)|OPENCODE_ENABLE_QUESTION_TOOL|(?:ANTHROPIC|OPENAI|GOOGLE|GEMINI|AZURE_OPENAI|GOOGLE_GENERATIVE_AI|GROQ|DEEPSEEK|OPENROUTER|MISTRAL|XAI|OPENCODE)_API_KEY)$/u.test(key)) ||
    (agent==='pi'&&/^(?:PI_|ANTHROPIC|OPENAI|GOOGLE|GEMINI|OPENROUTER|DEEPSEEK)_API_KEY$/u.test(key)) ||
    (agent==='claude_code'&&/^(?:ANTHROPIC_API_KEY|ANTHROPIC_BASE_URL|CLAUDE_CODE_.*)$/u.test(key));
  if(!shared&&!agentEnv)continue;
  if(value!==undefined&&!/[\u0000\r\n]/u.test(value))result[key]=value;
 }
 return result;
}
export function nativeControlEnvironment(env:NodeJS.ProcessEnv):NodeJS.ProcessEnv{
 const result:NodeJS.ProcessEnv={};
 for(const key of ['PATH','HOME','XDG_RUNTIME_DIR','DBUS_SESSION_BUS_ADDRESS'])if(env[key]!==undefined)result[key]=env[key];
 return result;
}
export function nativeModuleArguments(name:'native-systemd-supervisor'|'native-systemd-target'):string[]{
 const source=import.meta.url.endsWith('.ts');
 return[...(source?['--import',import.meta.resolve('tsx')]:[]),fileURLToPath(new URL(`./${name}.${source?'ts':'js'}`,import.meta.url))];
}

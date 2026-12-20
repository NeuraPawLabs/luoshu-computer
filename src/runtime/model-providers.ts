import {createHash} from 'node:crypto';
import {readFile,readdir} from 'node:fs/promises';
import {homedir} from 'node:os';
import {dirname,isAbsolute,join,resolve} from 'node:path';
import {parse as parseJsonc} from 'jsonc-parser';
import {deduplicateModelDescriptors,modelDescriptorSchema,type ModelDescriptor,type ModelModality,type ModelOperation,type ModelProtocol} from '../protocol/model-catalog.js';

export type LocalModelRoute={base_url:string;api_key?:string;upstream_model_id:string};
type Selection=Pick<ModelDescriptor,'model_id'|'canonical_id'|'revision'|'deployment_fingerprint'>&{operation:ModelOperation;client_protocol:ModelProtocol};

type NativeModel={
 model_id:string;
 base_url:string;
 api_key?:string;
 protocol:ModelProtocol;
 protocols?:ModelProtocol[];
 operations?:ModelOperation[];
 input_modalities?:ModelModality[];
 output_modalities?:ModelModality[];
 context_tokens?:number;
 max_output_tokens?:number;
 vision?:boolean;
 reasoning?:boolean;
 structured_output?:boolean;
 tool_use?:boolean;
 reasoning_efforts?:string[];
 default_protocols?:ModelProtocol[];
};

type TomlTable=Record<string,string>;
type TomlDocument={top:TomlTable;tables:Map<string,TomlTable>};

export function providerHeaders(protocol:ModelProtocol,apiKey?:string):Record<string,string>{
 if(protocol==='anthropic_messages')return {'anthropic-version':'2023-06-01',...(apiKey?{'x-api-key':apiKey}:{})};
 return apiKey?{authorization:`Bearer ${apiKey}`} : {};
}

function validBaseURL(value:string|undefined):string|undefined {
 if(!value)return undefined;
 try {
  const url=new URL(value);
  if(!['http:','https:'].includes(url.protocol)||url.username||url.href.includes('@')||url.search||url.hash)return undefined;
  url.pathname=url.pathname.replace(/\/+$/u,'')||'/v1';
  return url.toString().replace(/\/$/u,'');
 } catch { return undefined; }
}

function secret(value:unknown,environment:NodeJS.ProcessEnv):string|undefined {
 if(typeof value!=='string'||!value.trim())return undefined;
 const trimmed=value.trim();
 const match=trimmed.match(/^\$\{([^}]+)\}$|^\$([A-Z_][A-Z0-9_]*)$/u);
 if(match)return environment[match[1]??match[2]]||undefined;
 return trimmed;
}

function text(value:unknown):string|undefined {
 return typeof value==='string'&&value.trim()?value.trim():undefined;
}

function number(value:unknown,fallback:number):number {
 return typeof value==='number'&&Number.isFinite(value)&&value>0?Math.floor(value):fallback;
}

async function credentialFromFile(path:string,environment:NodeJS.ProcessEnv):Promise<string|undefined> {
 const value=await readJson(path);
 if(!value||typeof value!=='object')return undefined;
 const candidates:unknown[]=[];
 const visit=(current:any,depth:number)=>{
  if(!current||typeof current!=='object'||depth>3)return;
  for(const key of ['OPENAI_API_KEY','api_key','apiKey','access_token','accessToken','token','key'])if(key in current)candidates.push(current[key]);
  for(const [key,nested] of Object.entries(current))if(/^(tokens?|providers?|accounts?)$/u.test(key))visit(nested,depth+1);
 };
 visit(value,0);
 for(const candidate of candidates){const key=secret(candidate,environment);if(key)return key;}
 return undefined;
}

async function credentialForProvider(path:string,provider:string,environment:NodeJS.ProcessEnv):Promise<string|undefined> {
 const value=await readJson(path);
 if(!value||typeof value!=='object')return undefined;
 const entry=value[provider];
 if(entry&&typeof entry==='object'){
  for(const key of ['key','apiKey','api_key','access_token','accessToken','token']){
   const secretValue=secret(entry[key],environment);
   if(secretValue)return secretValue;
  }
 }
 return credentialFromFile(path,environment);
}

function protocol(value:unknown,providerName=''):ModelProtocol|undefined {
 const api=text(value)?.toLowerCase();
 if(api==='anthropic-messages'||api==='anthropic_messages'||api==='anthropic')return 'anthropic_messages';
 if(api==='openai-responses'||api==='openai_responses'||api==='responses')return 'openai_responses';
 if(api==='openai-completions'||api==='openai_chat_completions'||api==='openai-chat-completions'||api==='chat'||api==='completions')return 'openai_chat_completions';
 const name=providerName.toLowerCase();
 if(name.includes('anthropic')||name.includes('@ai-sdk/anthropic'))return 'anthropic_messages';
 if(name.includes('openai-compatible')||name.includes('@ai-sdk/openai'))return 'openai_chat_completions';
 if(name.includes('claude'))return 'anthropic_messages';
 if(name.includes('response')||name.includes('codex'))return 'openai_responses';
 if(name.includes('openai')||name.includes('azure')||name.includes('openrouter')||name.includes('compatible'))return 'openai_chat_completions';
 return undefined;
}

function modelId(value:unknown):string|undefined {
 const id=text(value);
 return id&&modelDescriptorSchema.shape.model_id.safeParse(id).success?id:undefined;
}

function syntheticRoutingModel(id:string):boolean {
 return id.startsWith('auto/')||id.startsWith('group/auto-');
}

function inputHasImage(value:unknown):boolean {
 return Array.isArray(value)&&value.some(item=>typeof item==='string'&&/(image|vision)/iu.test(item));
}

function modalities(value:unknown):ModelModality[] {
 if(!Array.isArray(value))return [];
 return [...new Set(value.map(item=>typeof item==='string'?item.toLowerCase():''))].filter((item):item is ModelModality=>['text','image','audio','video','pdf','embedding'].includes(item));
}

function reasoningEfforts(value:unknown):string[] {
 const allowed=new Set(['none','minimal','low','medium','high','xhigh','max']);
 const normalize=(item:unknown)=>{
  const raw=typeof item==='string'?item:item&&typeof item==='object'&&typeof (item as {effort?:unknown}).effort==='string'?(item as {effort:string}).effort:'';
  return raw==='off'?'none':allowed.has(raw)?raw:'';
 };
 if(Array.isArray(value))return [...new Set(value.map(normalize).filter(Boolean))].slice(0,7);
 if(value&&typeof value==='object')return [...new Set(Object.keys(value).map(normalize).filter(Boolean))].slice(0,7);
 return [];
}

function operationsFor(protocol:ModelProtocol):ModelOperation[] {
 return protocol==='openai_images'?['image_generation']:protocol==='openai_embeddings'?['embedding']:protocol==='openai_audio_speech'?['speech']:protocol==='openai_audio_transcriptions'?['transcription']:protocol==='openai_videos'?['video_generation']:protocol==='typesafe_system_one'?['classifier']:['chat'];
}

function nativeModel(value:Partial<NativeModel>):NativeModel|undefined {
 const id=modelId(value.model_id);
 const base=validBaseURL(value.base_url);
 if(!id||!base||!value.protocol)return undefined;
 return {...value,model_id:id,base_url:base,protocol:value.protocol};
}

function descriptorFingerprint(model:NativeModel):string {
 return `sha256:${createHash('sha256').update(JSON.stringify([model.base_url,model.model_id])).digest('hex')}`;
}

function inventoryFromNative(models:readonly NativeModel[]):ModelInventory {
 const reports:ModelDescriptor[]=[];
 const routes=new Map<string,LocalModelRoute>();
 const merged=new Map<string,NativeModel>();
 for(const model of models){
  const key=`${model.base_url}\u0000${model.model_id}`;
  const prior=merged.get(key);
  if(!prior){
   merged.set(key,{...model});
   continue;
  }
  prior.protocols=[...new Set([...(prior.protocols??[prior.protocol]),model.protocol])];
  prior.operations=[...new Set([...(prior.operations??operationsFor(prior.protocol)),...(model.operations??operationsFor(model.protocol))])];
  prior.input_modalities=[...new Set([...(prior.input_modalities??[]),...(model.input_modalities??[])])];
  prior.output_modalities=[...new Set([...(prior.output_modalities??[]),...(model.output_modalities??[])])];
  if(model.context_tokens!==undefined)prior.context_tokens=Math.max(prior.context_tokens??0,model.context_tokens);
  if(model.max_output_tokens!==undefined)prior.max_output_tokens=Math.max(prior.max_output_tokens??0,model.max_output_tokens);
  prior.vision=prior.vision||model.vision;
  prior.reasoning=prior.reasoning||model.reasoning;
  prior.reasoning_efforts=[...new Set([...(prior.reasoning_efforts??[]),...(model.reasoning_efforts??[])])];
  prior.structured_output=prior.structured_output||model.structured_output;
  prior.tool_use=prior.tool_use!==false||model.tool_use!==false;
  if(!prior.api_key&&model.api_key)prior.api_key=model.api_key;
 }
 for(const model of merged.values()){
  const deployment_fingerprint=descriptorFingerprint(model);
  const protocols=model.protocols??[model.protocol];
  reports.push({
   model_id:model.model_id,canonical_id:model.model_id,revision:'native',deployment_fingerprint,aliases:[],operations:model.operations??operationsFor(model.protocol),input_modalities:model.input_modalities??['text'],output_modalities:model.output_modalities??['text'],protocols,
   capabilities:{tool_use:model.tool_use??true,streaming:true,vision:model.vision??false,structured_output:model.structured_output??false,reasoning:model.reasoning??false},
   ...(model.reasoning_efforts?.length?{reasoning_efforts:[...model.reasoning_efforts]}:{}),
   ...(model.default_protocols?.length?{default_protocols:[...model.default_protocols]}:{}),
   limits:{context_tokens:number(model.context_tokens,8192),max_output_tokens:number(model.max_output_tokens,2048)},status:'ready',
  });
  for(const protocol of protocols){
   const supported=operationsFor(protocol).filter(operation=>model.operations?.includes(operation));
   for(const operation of supported){
    const routeKey=`${deployment_fingerprint}:${operation}:${protocol}`;
    if(!routes.has(routeKey))routes.set(routeKey,{base_url:model.base_url,api_key:model.api_key,upstream_model_id:model.model_id});
   }
  }
 }
 const catalog=deduplicateModelDescriptors(reports).slice(0,256);
 return {models:catalog,route:(selected:Selection)=>{
  const found=catalog.find(model=>model.model_id===selected.model_id&&model.canonical_id===selected.canonical_id&&model.revision===selected.revision&&model.deployment_fingerprint===selected.deployment_fingerprint);
  return found&&found.operations.includes(selected.operation)&&found.protocols.includes(selected.client_protocol)
   ?routes.get(`${found.deployment_fingerprint}:${selected.operation}:${selected.client_protocol}`):undefined;
 }};
}

function homeOf(environment:NodeJS.ProcessEnv):string {
 const value=environment.HOME||environment.USERPROFILE;
 return value&&isAbsolute(value)?value:homedir();
}

function configuredDirectory(value:string|undefined,home:string,defaultPath:string):string {
 if(!value)return join(home,defaultPath);
 const expanded=value==='~'?home:value.startsWith('~/')?join(home,value.slice(2)):value;
 return isAbsolute(expanded)?resolve(expanded):join(home,defaultPath);
}

function stripTomlComment(value:string):string {
 let quoted=false;
 for(let index=0;index<value.length;index++){
  const char=value[index];
  if(char==='"'&&value[index-1]!=='\\')quoted=!quoted;
  if(char==='#'&&!quoted)return value.slice(0,index).trim();
 }
 return value.trim();
}

function tomlValue(value:string):string {
 const trimmed=stripTomlComment(value);
 if(trimmed.startsWith('"')&&trimmed.endsWith('"')){
  try{return String(JSON.parse(trimmed));}catch{return trimmed.slice(1,-1);}
 }
 if(trimmed.startsWith("'")&&trimmed.endsWith("'"))return trimmed.slice(1,-1);
 return trimmed;
}

function parseToml(raw:string):TomlDocument {
 const top:TomlTable={};
 const tables=new Map<string,TomlTable>();
 let current=top;
 for(const line of raw.split(/\r?\n/u)){
  const trimmed=line.trim();
  if(!trimmed||trimmed.startsWith('#'))continue;
  const section=trimmed.match(/^\[\s*([^\]]+)\s*\]$/u);
  if(section){
   const name=section[1]!.trim().replace(/^"|"$/gu,'');
   current=tables.get(name)??{};
   tables.set(name,current);
   continue;
  }
  const match=trimmed.match(/^([A-Za-z0-9_.-]+)\s*=\s*(.*)$/u);
  if(match)current[match[1]!.trim()]=tomlValue(match[2]!);
 }
 return {top,tables};
}

async function readText(path:string):Promise<string|undefined> {
 try{return await readFile(path,'utf8');}catch{return undefined;}
}

async function readJson(path:string):Promise<any|undefined> {
 const raw=await readText(path);
 if(raw===undefined)return undefined;
 try{return parseJsonc(raw,undefined,{allowTrailingComma:true,disallowComments:false});}catch{return undefined;}
}

function resolveConfigPath(value:string|undefined,baseDir:string,home:string):string|undefined {
 if(!value)return undefined;
 const expanded=value.startsWith('~/')?join(home,value.slice(2)):value;
 return isAbsolute(expanded)?expanded:resolve(baseDir,expanded);
}

function catalogEntries(value:any):any[] {
 if(Array.isArray(value))return value;
 if(value&&Array.isArray(value.models))return value.models;
 if(value?.catalog?.config&&Array.isArray(value.catalog.config.models))return value.catalog.config.models;
 return [];
}

async function discoverCodex(environment:NodeJS.ProcessEnv):Promise<NativeModel[]> {
 const home=homeOf(environment);
 const codexHome=configuredDirectory(environment.CODEX_HOME,home,'.codex');
 const configPath=join(codexHome,'config.toml');
 const configRaw=await readText(configPath);
 const config=parseToml(configRaw??'');
 const profileName=config.top.profile;
 if(profileName){
  const profileRaw=await readText(join(codexHome,`${profileName}.config.toml`));
  if(profileRaw){
   const profile=parseToml(profileRaw);
   Object.assign(config.top,profile.top);
   for(const [name,table] of profile.tables)config.tables.set(name,{...(config.tables.get(name)??{}),...table});
  }
 }
 const providerName=config.top.model_provider||'openai';
 const provider=config.tables.get(`model_providers.${providerName}`)||config.tables.get(`model_providers."${providerName}"`)||{};
 const wire=protocol(provider.wire_api||config.top.wire_api,providerName)||'openai_responses';
 const base=validBaseURL(provider.base_url||config.top.openai_base_url||environment.OPENAI_BASE_URL||'https://api.openai.com/v1');
 if(!base)return [];
 const apiKey=secret(provider.experimental_bearer_token||provider.api_key||provider.apiKey||environment.OPENAI_API_KEY,environment)
  ??await credentialFromFile(join(codexHome,'auth.json'),environment);
 const entries:any[]=[];
 const catalogPath=resolveConfigPath(provider.model_catalog_json||config.top.model_catalog_json,dirname(configPath),home);
 if(catalogPath){
  const catalog=await readJson(catalogPath);
  entries.push(...catalogEntries(catalog));
 }
 if(!entries.length){
  const cache=await readJson(join(codexHome,'models_cache.json'));
  entries.push(...catalogEntries(cache));
 }
 const out:NativeModel[]=[];
 const seen=new Set<string>();
 const add=(entry:any)=>{
  const id=modelId(entry?.slug??entry?.id);
  if(!id||syntheticRoutingModel(id)||seen.has(id))return;
  seen.add(id);
  const entryProtocol=protocol(entry?.wire_api??entry?.api,providerName)||wire;
  out.push(nativeModel({model_id:id,base_url:base!,api_key:apiKey,protocol:entryProtocol,default_protocols:config.top.model===id?[entryProtocol]:undefined,
   context_tokens:number(entry?.context_window??entry?.contextWindow,8192),max_output_tokens:number(entry?.max_output_tokens??entry?.maxTokens,2048),
   input_modalities:modalities(entry?.input_modalities??entry?.input),output_modalities:['text'],operations:['chat'],
   vision:inputHasImage(entry?.input_modalities??entry?.input),reasoning:Boolean(entry?.reasoning)||Array.isArray(entry?.supported_reasoning_levels)&&entry.supported_reasoning_levels.length>0,
   reasoning_efforts:reasoningEfforts(entry?.supported_reasoning_levels),
   structured_output:Boolean(entry?.structured_output),tool_use:entry?.capabilities?.tools?.supported!==false})!);
 };
 for(const entry of entries)add(entry);
 add({id:config.top.model});
 return out.filter(Boolean);
}

async function discoverPi(environment:NodeJS.ProcessEnv):Promise<NativeModel[]> {
 const home=homeOf(environment);
 const dir=configuredDirectory(environment.PI_CODING_AGENT_DIR,home,'.pi/agent');
 const data=await readJson(join(dir,'models.json'));
 const providers=data?.providers;
 const out:NativeModel[]=[];
 if(providers&&typeof providers==='object'&&!Array.isArray(providers))for(const [providerName,value] of Object.entries(providers as Record<string,any>)){
  if(!value||typeof value!=='object')continue;
  const providerApi=protocol(value.api,providerName);
  const providerBase=validBaseURL(value.baseUrl??value.base_url)||validBaseURL(providerName==='anthropic'?'https://api.anthropic.com/v1':providerName==='openai'?'https://api.openai.com/v1':undefined);
  const providerKey=secret(value.apiKey??value.api_key??environment[`${providerName.toUpperCase()}_API_KEY`],environment)
   ??await credentialForProvider(join(dir,'auth.json'),providerName,environment);
  if(!providerBase||!Array.isArray(value.models))continue;
  for(const entry of value.models){
   const api=protocol(entry?.api,providerName)||providerApi;
   if(!api)continue;
   const base=validBaseURL(entry?.baseUrl??entry?.base_url)||providerBase;
   const id=modelId(entry?.id);
   if(!id||syntheticRoutingModel(id)||!base)continue;
   out.push(nativeModel({model_id:id,base_url:base,api_key:providerKey,protocol:api,operations:['chat'],input_modalities:modalities(entry?.input),output_modalities:['text'],context_tokens:number(entry?.contextWindow,8192),max_output_tokens:number(entry?.maxTokens,2048),vision:inputHasImage(entry?.input),reasoning:Boolean(entry?.reasoning)||Boolean(entry?.thinkingLevelMap),reasoning_efforts:reasoningEfforts(entry?.thinkingLevelMap),structured_output:entry?.compat?.supportsStrictMode===true,tool_use:true})!);
  }
 }
 const extension=await readText(join(dir,'extensions','magpie.ts'));
 const marker=extension?.match(/const MAGPIE\s*=\s*(\{[\s\S]*?\});/u);
 if(marker){
  try {
   const injected=JSON.parse(marker[1]!);
   const base=validBaseURL(injected.baseUrl);
   if(base&&Array.isArray(injected.images))for(const image of injected.images){
    const id=modelId(image?.id);
    if(!id||syntheticRoutingModel(id))continue;
    out.push(nativeModel({model_id:id,base_url:base,api_key:secret(injected.apiKey,environment),protocol:'openai_images',operations:['image_generation'],input_modalities:modalities(image?.input),output_modalities:['image'],context_tokens:1,max_output_tokens:1,vision:inputHasImage(image?.input),tool_use:false})!);
   }
   if(base&&Array.isArray(injected.classifiers))for(const classifier of injected.classifiers){
    const id=modelId(classifier?.id);
    if(!id||syntheticRoutingModel(id))continue;
    out.push(nativeModel({model_id:id,base_url:base,api_key:secret(injected.apiKey,environment),protocol:'typesafe_system_one',operations:['classifier'],input_modalities:modalities(classifier?.input),output_modalities:['text'],context_tokens:64000,max_output_tokens:4096,vision:inputHasImage(classifier?.input),tool_use:false})!);
   }
  } catch { /* Ignore malformed extensions. */ }
 }
 return out;
}

async function discoverOpenCode(environment:NodeJS.ProcessEnv):Promise<NativeModel[]> {
 const home=homeOf(environment);
 const configDir=environment.OPENCODE_CONFIG_DIR
  ?configuredDirectory(environment.OPENCODE_CONFIG_DIR,home,'.config/opencode')
  :environment.XDG_CONFIG_HOME&&isAbsolute(environment.XDG_CONFIG_HOME)
   ?join(environment.XDG_CONFIG_HOME,'opencode')
   :join(home,'.config','opencode');
 let data:any;
 for(const file of ['opencode.json','opencode.jsonc']){
  data=await readJson(join(configDir,file));
  if(data!==undefined)break;
 }
 const providers=data?.provider??data?.providers;
 if(!providers||typeof providers!=='object'||Array.isArray(providers))return [];
 const cachePath=environment.XDG_CACHE_HOME&&isAbsolute(environment.XDG_CACHE_HOME)
  ?join(environment.XDG_CACHE_HOME,'opencode','models.json')
  :join(home,'.cache','opencode','models.json');
 const cache=await readJson(cachePath);
 const out:NativeModel[]=[];
 for(const [providerName,value] of Object.entries(providers as Record<string,any>)){
  if(!value||typeof value!=='object')continue;
  const options=value.options??value.settings??{};
  const cachedProvider=cache?.[providerName]&&typeof cache[providerName]==='object'?cache[providerName]:{};
  const providerBase=validBaseURL(options.baseURL??options.baseUrl??value.baseURL??value.baseUrl??cachedProvider.api);
  const providerKey=secret(options.apiKey??options.api_key??value.apiKey,environment)
   ??await credentialForProvider(join(environment.XDG_DATA_HOME&&isAbsolute(environment.XDG_DATA_HOME)?environment.XDG_DATA_HOME:join(home,'.local','share'),'opencode','auth.json'),providerName,environment);
  const models=value.models;
  if(!models||typeof models!=='object'||Array.isArray(models))continue;
  for(const [id,entry] of Object.entries(models as Record<string,any>)){
   const model=entry&&typeof entry==='object'?entry:{};
   const api=protocol(model.api??model.protocol??value.api??value.protocol,cachedProvider.npm??value.npm??providerName);
   const base=validBaseURL(model.baseURL??model.baseUrl??options.baseURL??options.baseUrl??providerBase);
   if(!api||syntheticRoutingModel(id)||!base)continue;
   out.push(nativeModel({model_id:id,base_url:base,api_key:providerKey,protocol:api,operations:['chat'],input_modalities:modalities(model.modalities?.input),output_modalities:modalities(model.modalities?.output??['text']),context_tokens:number(model.limit?.context??model.contextWindow,8192),max_output_tokens:number(model.limit?.output??model.maxTokens,2048),vision:inputHasImage(model.modalities?.input),reasoning:Boolean(model.reasoning)||Boolean(model.variants&&Object.keys(model.variants).length),structured_output:model.capabilities?.structuredOutput===true,tool_use:model.capabilities?.tool_call!==false})!);
  }
 }
 const selected=text(data?.model);
 if(selected){
  const slash=selected.indexOf('/');
  if(slash>0){
   const providerName=selected.slice(0,slash),id=selected.slice(slash+1);
   const value=providers[providerName];
   if(value&&typeof value==='object'){
    const options=value.options??value.settings??{},cachedProvider=cache?.[providerName]&&typeof cache[providerName]==='object'?cache[providerName]:{};
    const base=validBaseURL(options.baseURL??options.baseUrl??value.baseURL??value.baseUrl??cachedProvider.api);
    const api=protocol(value.api??value.protocol,cachedProvider.npm??value.npm??providerName)||'openai_chat_completions';
    const metadata=cachedProvider.models?.[id]??{};
    if(base&&api&&!syntheticRoutingModel(id)&&!out.some(model=>model.model_id===id&&model.base_url===base))out.push(nativeModel({model_id:id,base_url:base,api_key:secret(options.apiKey??options.api_key??value.apiKey,environment),protocol:api,operations:['chat'],input_modalities:modalities(metadata.modalities?.input),output_modalities:modalities(metadata.modalities?.output??['text']),context_tokens:number(metadata.limit?.context,8192),max_output_tokens:number(metadata.limit?.output,2048),vision:inputHasImage(metadata.modalities?.input),reasoning:Boolean(metadata.reasoning),tool_use:metadata.tool_call!==false})!);
   }
  }
 }
 return out;
}

function claudeModelID(value:unknown):string|undefined {
 const id=modelId(value);
 if(!id)return undefined;
 const withoutWindow=id.replace(/\[[^\]]+\]$/u,'');
 return withoutWindow;
}

async function discoverClaude(environment:NodeJS.ProcessEnv):Promise<NativeModel[]> {
 const home=homeOf(environment);
 const dir=configuredDirectory(environment.CLAUDE_CONFIG_DIR,home,'.claude');
 const settings=await readJson(join(dir,'settings.json'));
 const envSettings=settings?.env&&typeof settings.env==='object'?settings.env:{};
 const base=validBaseURL(environment.ANTHROPIC_BASE_URL||envSettings.ANTHROPIC_BASE_URL||'https://api.anthropic.com/v1');
 if(!base)return [];
 const apiKey=secret(environment.ANTHROPIC_API_KEY||environment.ANTHROPIC_AUTH_TOKEN||envSettings.ANTHROPIC_API_KEY||envSettings.ANTHROPIC_AUTH_TOKEN,environment);
 const found=new Map<string,NativeModel>();
 const add=(value:unknown,metadata:any={})=>{
  const id=claudeModelID(value);
  if(!id||syntheticRoutingModel(id))return;
  const existing=found.get(id);
  const model=nativeModel({model_id:id,base_url:base,api_key:apiKey,protocol:'anthropic_messages',operations:['chat'],input_modalities:metadata.runtime?.capabilities?.includes('mm_images')?['text','image']:['text'],output_modalities:['text'],context_tokens:number(metadata.runtime?.max_input_tokens??metadata.context_tokens,8192),max_output_tokens:number(metadata.runtime?.max_output_tokens??metadata.max_output_tokens,2048),vision:Array.isArray(metadata.runtime?.capabilities)&&metadata.runtime.capabilities.includes('mm_images'),reasoning:Array.isArray(metadata.runtime?.effort_levels)&&metadata.runtime.effort_levels.length>0,reasoning_efforts:reasoningEfforts(metadata.runtime?.effort_levels),tool_use:true});
  if(model&&!existing)found.set(id,model);
 };
 for(const [key,value] of Object.entries(environment))if(/^(ANTHROPIC_MODEL|ANTHROPIC_DEFAULT_.*_MODEL|ANTHROPIC_SMALL_FAST_MODEL|CLAUDE_CODE_SUBAGENT_MODEL|CLAUDE_CODE_AUTO_MODE_MODEL)$/u.test(key))add(value);
 for(const [key,value] of Object.entries(envSettings as Record<string,any>))if(/^(ANTHROPIC_MODEL|ANTHROPIC_DEFAULT_.*_MODEL|ANTHROPIC_SMALL_FAST_MODEL|CLAUDE_CODE_SUBAGENT_MODEL|CLAUDE_CODE_AUTO_MODE_MODEL)$/u.test(key))add(value);
 add(settings?.model);
 const options=settings?.modelPicker?.options;
 if(Array.isArray(options))for(const option of options)add(option?.model??option?.value,{name:option?.label});
 const state=await readJson(join(environment.CLAUDE_CONFIG_DIR&&isAbsolute(environment.CLAUDE_CONFIG_DIR)?environment.CLAUDE_CONFIG_DIR:home,'.claude.json'));
 const cached=state?.additionalModelOptionsCache;
 if(Array.isArray(cached))for(const option of cached)add(option?.value??option?.model,{name:option?.label});
 const access=state?.modelAccessCache;
 if(Array.isArray(access))for(const option of access)if(option?.entitled!==false)add(option?.apiName);
 const catalogDir=join(dir,'cache','model-catalog');
 try {
  for(const entry of await readdir(catalogDir,{withFileTypes:true}))if(entry.isFile()&&entry.name.endsWith('.json')){
   const catalog=await readJson(join(catalogDir,entry.name));
   for(const model of catalogEntries(catalog))add(model?.id,model);
  }
 } catch { /* Claude Code may have no cached catalog yet. */ }
 return [...found.values()];
}

export interface ModelInventory {
 models:ModelDescriptor[];
 route:(selected:Selection)=>LocalModelRoute|undefined;
}

async function discoverNativeModels(environment:NodeJS.ProcessEnv):Promise<NativeModel[]> {
 const [codex,pi,claude,opencode]=await Promise.all([discoverCodex(environment),discoverPi(environment),discoverClaude(environment),discoverOpenCode(environment)]);
 return [...codex,...pi,...claude,...opencode].filter(Boolean);
}

export async function discoverLocalModelProviders(environment:NodeJS.ProcessEnv,signal:AbortSignal):Promise<ModelInventory> {
 signal.throwIfAborted();
 const models=await discoverNativeModels(environment);
 signal.throwIfAborted();
 return inventoryFromNative(models);
}

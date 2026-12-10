import {createHash} from 'node:crypto';
import {z} from 'zod';
import {deduplicateModelDescriptors, modelDescriptorSchema, type ModelDescriptor, type ModelProtocol} from '../protocol/model-catalog.js';

type LocalModelSource={base_url:string;protocols:readonly ModelProtocol[];api_key?:string};
export type LocalModelRoute={base_url:string;api_key?:string;upstream_model_id:string};
type Selection=Pick<ModelDescriptor,'model_id'|'deployment_fingerprint'>&{client_protocol:ModelProtocol};

export function providerHeaders(protocol:ModelProtocol,apiKey?:string): Record<string,string> {
 if(protocol==='anthropic_messages')return {'anthropic-version':'2023-06-01',...(apiKey?{'x-api-key':apiKey}:{})};
 return apiKey?{authorization:`Bearer ${apiKey}`}:{};
}

const listingSchema=z.object({data:z.array(z.object({id:z.string()})).max(4096)});

async function discover(source:LocalModelSource,signal:AbortSignal):Promise<string[]> {
 try {
  const response=await fetch(`${source.base_url}/models`,{headers:providerHeaders(source.protocols[0]!,source.api_key),
   redirect:'error',signal:AbortSignal.any([signal,AbortSignal.timeout(3000)])});
  if(!response.ok||!response.body){await response.body?.cancel();return [];}
  let size=0;
  const data:Buffer[]=[];
  for await(const bytes of response.body as unknown as AsyncIterable<Uint8Array>){
   size+=bytes.length;
   if(size>1024*1024)throw Error('Model listing is too large');
   data.push(Buffer.from(bytes));
  }
  const {data:entries}=listingSchema.parse(JSON.parse(Buffer.concat(data).toString()));
  const listed=new Set(entries.map(entry=>entry.id).filter(id=>modelDescriptorSchema.shape.model_id.safeParse(id).success));
  return [...listed].slice(0,256);
 } catch {
  signal.throwIfAborted();
  return [];
 }
}

function localModelSources(environment:NodeJS.ProcessEnv):LocalModelSource[] {
 const openAIProtocols=['openai_chat_completions','openai_responses'] as const;
 const configured=environment.LUOSHU_OPENAI_PROTOCOLS?.split(',').map(value=>value.trim())??[...openAIProtocols];
 const candidates=[
  {url:environment.OPENAI_BASE_URL,api_key:environment.OPENAI_API_KEY,protocols:openAIProtocols.filter(value=>configured.includes(value))},
  {url:environment.ANTHROPIC_BASE_URL,api_key:environment.ANTHROPIC_API_KEY,protocols:['anthropic_messages'] as const},
 ];
 const sources:LocalModelSource[]=[];
 for(const {url,api_key,protocols} of candidates){
  if(!url||!protocols.length)continue;
  const parsed=URL.parse(url);
  if(!parsed||!['http:','https:'].includes(parsed.protocol)||url.includes('@')||parsed.search||parsed.hash)continue;
  const base_url=parsed.origin+(parsed.pathname.replace(/\/+$/u,'')||'/v1');
  sources.push({base_url,protocols,api_key});
 }
 return sources;
}

export async function discoverLocalModelProviders(environment:NodeJS.ProcessEnv,signal:AbortSignal) {
 const sources=localModelSources(environment);
 const discoveries=await Promise.all(sources.map(async source=>({source,ids:await discover(source,signal)})));
 const reports:ModelDescriptor[]=[];
 const routes=new Map<string,LocalModelRoute>();
 for(const {source,ids} of discoveries)for(const model_id of ids){
  const deployment_fingerprint=`sha256:${createHash('sha256').update(JSON.stringify([source.base_url,model_id])).digest('hex')}`;
  reports.push({
   model_id,canonical_id:model_id,revision:'local',deployment_fingerprint,aliases:[],protocols:[...source.protocols],
   capabilities:{tool_use:false,streaming:true,vision:false,structured_output:false,reasoning:false},
   limits:{context_tokens:8192,max_output_tokens:2048},status:'ready',
  });
  for(const protocol of source.protocols){
   routes.set(`${deployment_fingerprint}:${protocol}`,{base_url:source.base_url,api_key:source.api_key,upstream_model_id:model_id});
  }
 }
 const models=deduplicateModelDescriptors(reports).slice(0,256);
 return {models,route:(selected:Selection)=>{
  const model=models.find(model=>model.model_id===selected.model_id&&model.deployment_fingerprint===selected.deployment_fingerprint);
  return model&&routes.get(`${model.deployment_fingerprint}:${selected.client_protocol}`);
 }};
}
export type ModelInventory=Awaited<ReturnType<typeof discoverLocalModelProviders>>;

/** Runtime-only probe helper used by transport tests and diagnostics. */
export async function discoverModelProviders(sources:readonly LocalModelSource[],signal:AbortSignal):Promise<ModelInventory>{
 const discoveries=await Promise.all(sources.map(async source=>({source,ids:await discover(source,signal)})));
 const reports:ModelDescriptor[]=[];
 const routes=new Map<string,LocalModelRoute>();
 for(const {source,ids} of discoveries)for(const model_id of ids){
  const deployment_fingerprint=`sha256:${createHash('sha256').update(JSON.stringify([source.base_url,model_id])).digest('hex')}`;
  reports.push({model_id,canonical_id:model_id,revision:'local',deployment_fingerprint,aliases:[],protocols:[...source.protocols],capabilities:{tool_use:false,streaming:true,vision:false,structured_output:false,reasoning:false},limits:{context_tokens:8192,max_output_tokens:2048},status:'ready'});
  for(const protocol of source.protocols)routes.set(`${deployment_fingerprint}:${protocol}`,{base_url:source.base_url,api_key:source.api_key,upstream_model_id:model_id});
 }
 const models=deduplicateModelDescriptors(reports).slice(0,256);
 return {models,route:selected=>{const model=models.find(item=>item.model_id===selected.model_id&&item.deployment_fingerprint===selected.deployment_fingerprint);return model&&routes.get(`${model.deployment_fingerprint}:${selected.client_protocol}`);}};
}

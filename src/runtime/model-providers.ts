import {createHash} from 'node:crypto';
import {z} from 'zod';
import {deduplicateModelDescriptors, modelDescriptorSchema, type ModelDescriptor, type ModelProtocol} from '../protocol/model-catalog.js';

export type ModelSource={source_id:string;source_revision?:number;base_url:string;protocols:ModelProtocol[];api_key?:string};
type LocalModel={model_id:string};
export type LocalModelRoute={base_url:string;api_key?:string;upstream_model_id:string};
type Selection=Pick<ModelDescriptor,'model_id'|'deployment_fingerprint'>&{client_protocol:ModelProtocol};

export function providerHeaders(protocol:ModelProtocol,apiKey?:string): Record<string,string> {
 if(protocol==='anthropic_messages')return {'anthropic-version':'2023-06-01',...(apiKey?{'x-api-key':apiKey}:{})};
 return apiKey?{authorization:`Bearer ${apiKey}`}:{ };
}

async function discover(source:ModelSource,signal:AbortSignal):Promise<Array<{model:LocalModel;ready:boolean}>> {
 const listed=new Set<string>();
 let healthy=false;
 try {
  const response=await fetch(`${source.base_url.replace(/\/+$/u,'')}/models`,{headers:providerHeaders(source.protocols[0]!,source.api_key),
   redirect:'error',signal:AbortSignal.any([signal,AbortSignal.timeout(3000)])});
  if(!response.ok||!response.body){await response.body?.cancel();throw Error('Model listing is unavailable');}
  let size=0;
  const data:Buffer[]=[];
  for await(const bytes of response.body as unknown as AsyncIterable<Uint8Array>){
   size+=bytes.length;if(size>1024*1024)throw Error('Model listing is too large');
   data.push(Buffer.from(bytes));
  }
  const report=z.object({data:z.array(z.object({id:modelDescriptorSchema.shape.model_id})).max(4096)}).parse(JSON.parse(Buffer.concat(data).toString()));
  for(const entry of report.data)listed.add(entry.id);
  healthy=true;
 } catch { signal.throwIfAborted(); }
 return [...listed].slice(0,256).map(model_id=>({model:{model_id},ready:healthy}));
}

export async function discoverModelProviders(sources:readonly ModelSource[],signal:AbortSignal) {
 const discoveries=await Promise.all(sources.map(async source=>({source,entries:await discover(source,signal)})));
 const reports:ModelDescriptor[]=[];
 const routes=new Map<string,LocalModelRoute>();
 const key=(fingerprint:string,protocol:ModelProtocol)=>JSON.stringify([fingerprint,protocol]);
 for(const {source,entries} of discoveries)for(const {model,ready} of entries){
  const {model_id}=model, canonical_id=model_id, revision='local';
  const deployment_fingerprint=`sha256:${createHash('sha256').update(JSON.stringify([source.base_url,model_id,canonical_id,revision])).digest('hex')}`;
  const report=modelDescriptorSchema.parse({source_id:source.source_id,source_revision:source.source_revision??1,model_id,canonical_id,revision,deployment_fingerprint,
   aliases:[],protocols:[...new Set(source.protocols)],
   capabilities:{tool_use:false,streaming:true,vision:false,structured_output:false,reasoning:false},
   limits:{context_tokens:8192,max_output_tokens:2048},status:ready?'ready':'offline'});
  reports.push(report);
  if(ready)for(const protocol of report.protocols){
   const id=key(deployment_fingerprint,protocol);
   if(!routes.has(id))routes.set(id,{base_url:source.base_url,api_key:source.api_key,upstream_model_id:model_id});
  }
 }
 const models=deduplicateModelDescriptors(reports).slice(0,256);
 return {models,route:(selected:Selection)=>{
  const model=models.find(model=>model.model_id===selected.model_id&&model.deployment_fingerprint===selected.deployment_fingerprint);
  return model&&routes.get(key(model.deployment_fingerprint, selected.client_protocol));
 }};
}
export type ModelInventory=Awaited<ReturnType<typeof discoverModelProviders>>;

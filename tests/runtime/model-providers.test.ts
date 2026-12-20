import {mkdir,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {expect,test} from 'vitest';
import {discoverLocalModelProviders} from '../../src/runtime/model-providers.js';

async function fixture(){
 const home=join(tmpdir(),`luoshu-native-models-${randomUUID()}`);
 await mkdir(join(home,'.pi','agent'),{recursive:true});
 await mkdir(join(home,'.codex'),{recursive:true});
 await mkdir(join(home,'.claude'),{recursive:true});
 await writeFile(join(home,'.pi','agent','models.json'),JSON.stringify({providers:{local:{api:'openai-completions',baseUrl:'http://127.0.0.1:9000/v1',apiKey:'private-pi-key',models:[{id:'qwen-local',name:'Qwen Local',contextWindow:32768,maxTokens:4096,reasoning:true}]}}}));
 await writeFile(join(home,'.codex','config.toml'),'model_provider = "local"\nmodel = "llama-local"\n[model_providers.local]\nbase_url = "http://127.0.0.1:9000/v1"\nwire_api = "responses"\n');
 await writeFile(join(home,'.codex','models_cache.json'),JSON.stringify({models:[{slug:'llama-local',display_name:'Llama Local',context_window:16384,supported_reasoning_levels:[{effort:'medium'}]},{slug:'qwen-local',display_name:'Qwen Local Responses',context_window:16384,max_context_window:65536,supported_reasoning_levels:[{effort:'high'}]},{slug:'auto/synthetic-route',display_name:'Synthetic route',context_window:999999}]}));
 await writeFile(join(home,'.codex','auth.json'),JSON.stringify({OPENAI_API_KEY:'private-codex-key'}));
 await writeFile(join(home,'.claude','settings.json'),JSON.stringify({model:'claude-local',env:{ANTHROPIC_BASE_URL:'http://127.0.0.1:9200/v1',ANTHROPIC_API_KEY:'private-claude-key'}}));
 return home;
}

test('discovers native Codex and Pi catalogs without exposing credentials',async()=>{
 const home=await fixture();
 try{
  const inventory=await discoverLocalModelProviders({HOME:home,USERPROFILE:home},new AbortController().signal);
  expect(inventory.models.map(model=>model.model_id)).toEqual(expect.arrayContaining(['llama-local','qwen-local']));
  expect(inventory.models.some(model=>model.model_id==='auto/synthetic-route')).toBe(false);
  expect(inventory.models.every(model=>!model.model_id.startsWith('auto/')&&!model.model_id.startsWith('group/auto-'))).toBe(true);
  expect(JSON.stringify(inventory.models)).not.toContain('private-pi-key');
  expect(JSON.stringify(inventory.models)).not.toContain('private-codex-key');
  const pi=inventory.models.find(model=>model.model_id==='qwen-local')!;
  expect(inventory.models.find(model=>model.model_id==='llama-local')?.reasoning_efforts).toEqual(['medium']);
  expect(inventory.models.find(model=>model.model_id==='qwen-local')?.reasoning_efforts).toEqual(['high']);
  expect(pi.protocols).toEqual(['openai_responses','openai_chat_completions']);
  expect(pi.limits.context_tokens).toBe(32768);
  expect(pi.limits.max_output_tokens).toBe(4096);
  expect(inventory.route({...pi,operation:'chat',client_protocol:'openai_chat_completions'})?.base_url).toBe('http://127.0.0.1:9000/v1');
  expect(inventory.route({...pi,canonical_id:'wrong',operation:'chat',client_protocol:'openai_chat_completions'})).toBeUndefined();
  expect(inventory.route({...pi,revision:'wrong',operation:'chat',client_protocol:'openai_chat_completions'})).toBeUndefined();
 } finally {await rm(home,{recursive:true,force:true});}
});

test('returns an empty inventory when no native client catalogs exist',async()=>{
 const home=join(tmpdir(),`luoshu-native-empty-${randomUUID()}`);
 await mkdir(home,{recursive:true});
 try{expect((await discoverLocalModelProviders({HOME:home,USERPROFILE:home},new AbortController().signal)).models).toEqual([]);}
 finally{await rm(home,{recursive:true,force:true});}
});

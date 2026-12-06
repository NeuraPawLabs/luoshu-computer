import { expect, test } from 'vitest';
import vectors from './fixtures/device-observation.json' with { type: 'json' };
import { deviceObservationSchema, interactionViewSchema, PROTOCOL_VERSION } from '../../src/protocol/index.js';

test('v15 observation rejects control fields and obsolete support flags', () => {
  const observation = vectors[0];
  expect(PROTOCOL_VERSION).toBe(15);
  expect(deviceObservationSchema.safeParse(observation).success).toBe(true);
  for (const extra of [{development:true},{approved_agents:['codex']},{name:'rewrite'}, {tools:{'luoshu.worker_config':'1'}}]) {
    expect(deviceObservationSchema.safeParse({...observation,...extra}).success).toBe(false);
  }
  expect(deviceObservationSchema.safeParse({...observation,protocol_version:9}).success).toBe(false);
});

test('the shared vectors have identical strict parsing semantics', () => {
  expect(vectors.map(value => deviceObservationSchema.safeParse(value).success)).toEqual([true,true,false,false,false]);
});

test('observations reject duplicate Agent ids', () => {
  const base = vectors[1] as any;
  expect(deviceObservationSchema.safeParse({...base,agents:[{id:'codex',version:null,detected:true},{id:'codex',version:'1',detected:true}]}).success).toBe(false);
});

test('interaction views use the business session identity', () => {
  const view = {id:'i1',request_id:'r1',source:'native',kind:'approval',status:'waiting',actions:[],prompt:{title:'Approve',summary:'Approve this action'},session_id:'s1',run_id:'run1',task_id:null,blocking:true,version:1,expires_at:null,created_at:0,updated_at:0};
  expect(interactionViewSchema.safeParse(view).success).toBe(true);
  expect(interactionViewSchema.safeParse({...view,conversation_id:'s1'}).success).toBe(false);
  expect(interactionViewSchema.safeParse({...view,session_id:undefined}).success).toBe(false);
});

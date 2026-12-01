import {expect, test} from 'vitest';
import {engineTaskOperationSchema} from '../../src/protocol/assistant-engine-tasks.js';

test('create represents explicit business intent, not a Worker call', () => {
  expect(engineTaskOperationSchema.parse({action: 'create', title: '调查公开资料', goal: '整理结论与来源'})).toEqual({
    action: 'create', title: '调查公开资料', goal: '整理结论与来源',
  });
});

test('create can classify Agent work and declare its acceptance evidence', () => {
  expect(engineTaskOperationSchema.parse({
    action: 'create', title: '审查权限', goal: '检查越权边界', task_kind: 'review',
    acceptance_criteria: [{statement: '越权测试通过', verification_kind: 'check', command: 'npm run test:permissions'}],
  })).toMatchObject({task_kind: 'review', acceptance_criteria: [{verification_kind: 'check',command:'npm run test:permissions'}]});
  expect(engineTaskOperationSchema.safeParse({action: 'create', title: 'x', goal: 'y', task_kind: 'unknown'}).success).toBe(false);
});

test('existing task mutations always include an expected revision', () => {
  expect(engineTaskOperationSchema.safeParse({action: 'attach', task_id: 'task_1', expected_revision: 3}).success).toBe(true);
  expect(engineTaskOperationSchema.safeParse({action: 'attach', task_id: 'task_1'}).success).toBe(false);
  expect(engineTaskOperationSchema.safeParse({action: 'revise', task_id: 'task_1', expected_revision: 3, instruction: '追加来源日期'}).success).toBe(true);
});

test('a live connection probe cannot accept a different operation by omitting the operation ID',()=>{
 const task={action:'create',title:'验证目录',goal:'验证目录的查询接口',task_kind:'integration'};
 const criterion={statement:'查询接口返回成功',verification_kind:'connection_probe',connection_id:null};
 expect(engineTaskOperationSchema.safeParse({...task,acceptance_criteria:[criterion]}).success).toBe(false);
 expect(engineTaskOperationSchema.safeParse({...task,acceptance_criteria:[{...criterion,operation_id:'list_items'}]}).success).toBe(true);
});

test.each([
  {action: 'create', title: 'x', goal: 'y', actor_id: 'another-user'},
  {action: 'create', title: 'x', goal: 'y', run_id: 'another-run'},
  {action: 'shell', command: 'pwd'},
  {action: 'create', title: 'x', goal: 'y', url: 'https://example.test'},
  {action: 'report', task_id: 'task_1', expected_revision: 1, status: 'accepted', summary: 'done'},
])('rejects authority, execution and acceptance injection %#', value => {
  expect(engineTaskOperationSchema.safeParse(value).success).toBe(false);
});

test('an agent can report delivery without accepting the Task for the user', () => {
  expect(engineTaskOperationSchema.parse({
    action: 'report', task_id: 'task_1', expected_revision: 3,
    status: 'delivered', summary: '结果已就绪',
  }).action).toBe('report');
});

test('connection configuration criteria require a target and checkable requirements rather than a creation tool',()=>{
 const task={action:'create',title:'补齐连接',goal:'补齐既有服务的上传与查询',task_kind:'integration'};
 const criterion={statement:'连接支持附件提交',verification_kind:'connection_configuration',connection_id:'cc77a7ed-baad-43c2-b5ba-e7713c38349a',
  connection_requirements:{operations:[{id:'submit',method:'POST',file_input:{mode:'signed_put'},job:{kind:'submit'},parameters:[{name:'files',from:'body',type:'array'}]}]}};
 const accepts=(value:object)=>engineTaskOperationSchema.safeParse({...task,acceptance_criteria:[value]}).success;
 expect(accepts(criterion)).toBe(true);
 expect(accepts({...criterion,connection_id:null})).toBe(false);
 expect(accepts({...criterion,connection_requirements:{operations:[]}})).toBe(false);
 expect(accepts({...criterion,capability_id:'engine:http-connection-create'})).toBe(false);
 expect(accepts({...criterion,verification_kind:'content',connection_id:null})).toBe(false);
 expect(accepts({...criterion,connection_requirements:{operations:[{id:'submit',file_input:{mode:'unknown'}}]}})).toBe(false);
});

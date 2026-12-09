import {expect,test} from 'vitest';
import {agentIdSchema,agentReportSchema,deviceObservationSchema} from '../../src/protocol/index.js';

test('accepts Pi and Claude Code as first-class Worker agents',()=>{
 expect(agentIdSchema.parse('pi')).toBe('pi');
 expect(agentIdSchema.parse('claude_code')).toBe('claude_code');
 expect(agentReportSchema.parse({id:'pi',version:'1.5.1',detected:true})).toMatchObject({id:'pi'});
 expect(deviceObservationSchema.parse({protocol_version:15,report_revision:1,platform:{os:'linux',arch:'x64',computer_version:'test'},software:[],agents:[{id:'pi',version:'1.5.1',detected:true},{id:'claude_code',version:'2.1.322',detected:true}]}).agents).toHaveLength(2);
});

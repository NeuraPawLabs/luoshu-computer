import {z} from 'zod';
import {idSchema} from './wire-base.js';

const target = {task_id: idSchema, expected_revision: z.number().int().positive()};
const taskKind = z.enum(['analysis', 'design', 'implementation', 'migration', 'test', 'review', 'integration', 'release', 'documentation']);
const operationId=z.string().regex(/^[a-z][a-z0-9_]{0,31}$/u);
const distinct=(items:readonly string[])=>new Set(items).size===items.length;
const configuredParameter=z.object({name:z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,63}$/u),from:z.enum(['path','query','body']).nullish(),
 type:z.enum(['string','integer','number','boolean','array','object']).nullish(),required:z.boolean().nullish()}).strict();
const valuePath=z.string().max(240).regex(/^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+){0,11}$/u);
const configuredSuccess=z.union([z.literal('configured'),z.object({http_status:z.literal(true)}).strict(),
 z.object({field:valuePath,equals:z.union([z.string().max(512),z.number(),z.boolean(),z.null()])}).strict()]);
const signedLink={path:valuePath.nullish(),origin:z.string().max(240).refine(value=>{
 const url=URL.parse(value);return url?.protocol==='https:'&&url.origin===value;
},'Use an exact HTTPS origin').nullish()};
// The task tool ships these branches as anyOf for strict Responses parameters.
const configuredFileInput=z.union([
 z.object({mode:z.literal('raw')}).strict(),z.object({mode:z.literal('multipart'),field:z.string().max(64).nullish()}).strict(),
 z.object({mode:z.literal('signed_put'),...signedLink,name_parameter:valuePath.nullish()}).strict(),
]);
const configuredFileOutput=z.union([
 z.object({mode:z.literal('response'),filename:z.string().max(240).nullish()}).strict(),
 z.object({mode:z.literal('signed_get'),...signedLink,filename:z.string().max(240).nullish()}).strict(),
]);
const states=z.array(z.string().min(1).max(80)).min(1).max(12).refine(distinct,'Duplicate job state requirements').nullish();
const configuredJob=z.union([
 z.object({kind:z.literal('submit'),reference_path:valuePath.nullish(),status_operation:operationId.nullish(),status_parameter:z.string().max(64).nullish()}).strict(),
 z.object({kind:z.literal('status'),path:valuePath.nullish(),pending:states,completed:states,failed:states}).strict(),
]);
const configuredOperation=z.object({id:operationId,method:z.enum(['GET','HEAD','POST','PUT','PATCH','DELETE']).nullish(),
 path:z.string().min(1).max(500).regex(/^\/(?!\/)[A-Za-z0-9._~{}\/-]*$/u).nullish(),
 parameters:z.array(configuredParameter).max(24).refine(items=>distinct(items.map(item=>item.name)),'Duplicate parameter requirements').nullish(),
 success:configuredSuccess.nullish(),file_input:configuredFileInput.nullish(),file_output:configuredFileOutput.nullish(),job:configuredJob.nullish(),
}).strict();
const connectionRequirements=z.object({operations:z.array(configuredOperation).min(1).max(24).refine(items=>distinct(items.map(item=>item.id)),'Duplicate operation requirements'),
 authentication_ready:z.literal(true).nullish(),}).strict();
export const workCriterionSchema = z.object({statement: z.string().trim().min(1).max(1000),
  verification_kind: z.enum(['content', 'artifact', 'codebase', 'receipt', 'check', 'connection_configuration', 'connection_probe']),
  capability_id: z.string().trim().min(1).max(240).nullish(),
  connection_id: z.string().uuid().nullish(),
  operation_id: operationId.nullish(),
  connection_requirements:connectionRequirements.nullish(),
  command: z.string().trim().min(1).max(4000).nullish(),
  artifact_mime_type: z.string().trim().max(100).regex(/^[a-z0-9][a-z0-9.+_-]*\/[a-z0-9][a-z0-9.+_-]*$/iu).nullish(),
}).strict().superRefine((criterion,context)=>{
 if(criterion.artifact_mime_type&&criterion.verification_kind!=='artifact')context.addIssue({code:'custom',path:['artifact_mime_type'],message:'File format requires an artifact criterion'});
 if(Boolean(criterion.command)!==(criterion.verification_kind==='check'))context.addIssue({code:'custom',path:['command'],message:'A check requires its exact command; other criteria must not specify one'});
 if(Boolean(criterion.capability_id)!==(criterion.verification_kind==='receipt'))context.addIssue({code:'custom',path:['capability_id'],message:'A receipt requires the exact capability ID; other criteria must not specify one'});
 if(criterion.verification_kind!=='connection_probe'&&criterion.verification_kind!=='connection_configuration'&&criterion.connection_id)context.addIssue({code:'custom',path:['connection_id'],message:'A connection ID requires a configuration check or live probe'});
 if(criterion.verification_kind!=='connection_probe'&&criterion.operation_id)context.addIssue({code:'custom',path:['operation_id'],message:'An operation ID is only used for a live probe; use connection_requirements for configuration checks'});
 if(criterion.verification_kind==='connection_configuration'&&!criterion.connection_id)context.addIssue({code:'custom',path:['connection_id'],message:'A configuration check requires the exact target connection ID'});
 if(Boolean(criterion.connection_requirements)!==(criterion.verification_kind==='connection_configuration'))context.addIssue({code:'custom',path:['connection_requirements'],message:'A configuration check requires structured requirements; other criteria must not specify them'});
 if(criterion.verification_kind==='connection_probe'&&!criterion.operation_id)context.addIssue({code:'custom',path:['operation_id'],message:'A live probe requires the exact operation ID'});
});
export type WorkCriterion=z.infer<typeof workCriterionSchema>;
const acceptanceCriteria = z.array(workCriterionSchema).max(64);
export const engineTaskOperationSchema = z.discriminatedUnion('action', [
  z.object({action: z.literal('create'), title: z.string().trim().min(1).max(120),
    goal: z.string().trim().min(1).max(16000), task_kind: taskKind.optional(), acceptance_criteria: acceptanceCriteria.optional()}).strict(),
  z.object({action: z.literal('attach'), ...target}).strict(),
  z.object({action: z.literal('revise'), ...target,
    instruction: z.string().trim().min(1).max(16000), goal: z.string().trim().min(1).max(16000).nullish(),
    acceptance_criteria: acceptanceCriteria.nullish()}).strict(),
  z.object({action: z.literal('report'), ...target,
    status: z.enum(['in_progress', 'blocked', 'delivered']), summary: z.string()}).strict(),
]);
export type EngineTaskOperation = z.infer<typeof engineTaskOperationSchema>;
export const engineTaskResultSchema=z.discriminatedUnion('success',[
 z.object({success:z.literal(true),receipt:z.object({task_id:idSchema,task_revision:z.number().int().positive(),action:z.enum(['create','attach','revise','report']),reported_status:z.enum(['in_progress','blocked','delivered']).nullable()}).strict()}).strict(),
 z.object({success:z.literal(false),error:z.string().min(1)}).strict(),
]);
export type EngineTaskResult=z.infer<typeof engineTaskResultSchema>;

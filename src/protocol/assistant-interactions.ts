import {z} from 'zod';

export const interactionActionSchema = z.enum(['submit','approve','deny','cancel','reconcile','retry','accept','request_changes','configure']);
export const interactionSourceSchema = z.enum(['engine','native','system']);
export const interactionKindSchema = z.enum(['input','approval','confirmation','recovery','review','selection','connection_credentials']);
export const interactionStatusSchema = z.enum(['waiting','responding','submitted','resolved','rejected','cancelled','expired','unknown']);

export const interactionResourceOptionSchema = z.object({
  id: z.string().trim().min(1).max(500),
  label: z.string().trim().min(1).max(500),
  description: z.string().max(2000).optional(),
}).strict();

/** Fields accepted from an engine. Resource options are always resolved by Engine. */
export const interactionQuestionSchema = z.object({
  id: z.string().trim().min(1).max(200),
  header: z.string().trim().max(200).optional(),
  type: z.enum(['text','textarea','number','single_select','multi_select','resource_select']).default('text'),
  text: z.string().trim().min(1).max(4000),
  options: z.array(z.string().trim().min(1).max(500)).max(32),
  option_descriptions: z.array(z.string().max(2000)).max(32).optional(),
  resource_kind: z.string().trim().min(1).max(100).optional(),
  multiple: z.boolean().optional(),
  required: z.boolean().optional(),
  resource_options: z.array(interactionResourceOptionSchema).max(200).optional(),
  allow_other: z.boolean().optional(),
}).strict().superRefine((value, context) => {
  if (value.option_descriptions && value.option_descriptions.length > value.options.length) {
    context.addIssue({code:'custom', path:['option_descriptions'], message:'Option descriptions must match offered options'});
  }
  if (new Set(value.options).size !== value.options.length) {
    context.addIssue({code:'custom', path:['options'], message:'Duplicate options are not allowed'});
  }
  if (value.type === 'resource_select') {
    if (!value.resource_kind) context.addIssue({code:'custom', path:['resource_kind'], message:'Resource selections require resource_kind'});
    if (value.options.length) context.addIssue({code:'custom', path:['options'], message:'Resource options are resolved by the server'});
    if (value.option_descriptions?.length) context.addIssue({code:'custom', path:['option_descriptions'], message:'Resource options are resolved by the server'});
  }
  if (['text','textarea','number'].includes(value.type) && value.options.length) {
    context.addIssue({code:'custom', path:['options'], message:'Free-form questions cannot offer selection options'});
  }
  if (value.allow_other && !['single_select','multi_select','resource_select'].includes(value.type)) context.addIssue({code:'custom', path:['allow_other'], message:'Other values require a selection question'});
  if (value.type === 'single_select' && value.multiple) context.addIssue({code:'custom', path:['multiple'], message:'Single selections cannot be multiple'});
  if (value.type === 'multi_select' && value.multiple === false) context.addIssue({code:'custom', path:['multiple'], message:'Multi selections must allow multiple values'});
});

export const interactionDescriptorSchema = z.object({
  kind: interactionKindSchema,
  title: z.string().trim().min(1).max(200).optional(),
  description: z.string().trim().max(4000).optional(),
  questions: z.array(interactionQuestionSchema).max(32),
  summary: z.string().trim().max(4000).optional(),
  decisions: z.array(interactionActionSchema).max(6).optional(),
  payload: z.unknown().optional(),
  expires_at: z.number().int().nonnegative().nullable().optional(),
}).strict().superRefine((value, context) => {
  if (value.kind === 'input' && value.questions.length === 0) {
    context.addIssue({code:'custom', path:['questions'], message:'Input interactions require at least one question'});
  }
  if (new Set(value.questions.map(question => question.id)).size !== value.questions.length) {
    context.addIssue({code:'custom', path:['questions'], message:'Question IDs must be unique'});
  }
});

export const interactionPromptSchema = z.object({
  title: z.string().trim().min(1).max(200),
  description: z.string().trim().max(4000).optional(),
  questions: z.array(interactionQuestionSchema).max(32).optional(),
  summary: z.string().trim().max(4000).optional(),
  decisions: z.array(interactionActionSchema).max(6).optional(),
  payload: z.unknown().optional(),
}).strict().superRefine((value, context) => {
  if (!value.questions?.length && !value.description && !value.summary && !value.decisions?.length) context.addIssue({code:'custom',message:'Interaction prompt must contain content'});
});

export const interactionActionRequestSchema = z.object({
  action: interactionActionSchema,
  payload: z.unknown().optional(),
  client_request_id: z.string().trim().min(1).max(200),
  expected_version: z.number().int().positive(),
}).strict();

export const interactionResponseSchema = z.object({
  action: interactionActionSchema,
  payload: z.unknown().optional(),
  actor_id: z.string().min(1),
  client_request_id: z.string().min(1),
  delivery_status: z.string().min(1),
}).strict();

export const interactionViewSchema = z.object({
  id: z.string().min(1), request_id: z.string().min(1), source: interactionSourceSchema,
  kind: interactionKindSchema, status: interactionStatusSchema, actions: z.array(interactionActionSchema),
  prompt: interactionPromptSchema, payload: z.unknown().optional(), session_id: z.string().min(1),
  run_id: z.string().min(1), task_id: z.string().nullable(), blocking: z.boolean(), version: z.number().int().positive(),
  expires_at: z.number().int().nonnegative().nullable(), response: interactionResponseSchema.optional(),
  created_at: z.number().int().nonnegative(), updated_at: z.number().int().nonnegative(),
}).strict();

export type InteractionResponse = z.infer<typeof interactionResponseSchema>;
export type InteractionView = z.infer<typeof interactionViewSchema>;
export type InteractionAction = z.infer<typeof interactionActionSchema>;
export type InteractionSource = z.infer<typeof interactionSourceSchema>;
export type InteractionKind = z.infer<typeof interactionKindSchema>;
export type InteractionStatus = z.infer<typeof interactionStatusSchema>;
export type InteractionQuestion = z.infer<typeof interactionQuestionSchema>;
export type InteractionPrompt = z.infer<typeof interactionPromptSchema>;
export type InteractionDescriptor = z.infer<typeof interactionDescriptorSchema>;
export type InteractionActionRequest = z.infer<typeof interactionActionRequestSchema>;
export type InteractionResourceOption = z.infer<typeof interactionResourceOptionSchema>;

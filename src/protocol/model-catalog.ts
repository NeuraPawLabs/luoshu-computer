import { z } from 'zod';
import { idSchema, positive } from './wire-base.js';

export const modelProtocolSchema = z.enum([
  'anthropic_messages',
  'openai_chat_completions',
  'openai_responses',
  'openai_images',
  'openai_embeddings',
  'openai_audio_speech',
  'openai_audio_transcriptions',
  'openai_videos',
  'typesafe_system_one',
]);
export type ModelProtocol = z.infer<typeof modelProtocolSchema>;

export const modelOperationSchema = z.enum([
  'chat',
  'image_generation',
  'video_generation',
  'embedding',
  'rerank',
  'speech',
  'transcription',
  'classifier',
]);
export type ModelOperation = z.infer<typeof modelOperationSchema>;

export const modelModalitySchema = z.enum(['text', 'image', 'audio', 'video', 'pdf', 'embedding']);
export type ModelModality = z.infer<typeof modelModalitySchema>;

const modelIdentifier = z.string().min(1).max(300).refine(value => value === value.trim() && !value.includes('\u0000'));
const deploymentFingerprint = z.string().regex(/^sha256:[a-f0-9]{64}$/u);

const modelCapabilitiesSchema = z.object({
  tool_use: z.boolean(),
  streaming: z.boolean(),
  vision: z.boolean(),
  structured_output: z.boolean(),
  reasoning: z.boolean(),
}).strict();

const modelLimitsSchema = z.object({
  context_tokens: z.number().int().positive(),
  max_output_tokens: z.number().int().positive(),
}).strict();

export const modelDescriptorSchema = z.object({
  model_id: modelIdentifier,
  canonical_id: modelIdentifier,
  revision: modelIdentifier,
  deployment_fingerprint: deploymentFingerprint,
  aliases: z.array(modelIdentifier).max(64),
  operations: z.array(modelOperationSchema).min(1).max(8),
  input_modalities: z.array(modelModalitySchema).max(8),
  output_modalities: z.array(modelModalitySchema).max(8),
  protocols: z.array(modelProtocolSchema).min(1).max(8),
  default_protocols: z.array(modelProtocolSchema).max(8).optional(),
  capabilities: modelCapabilitiesSchema,
  reasoning_efforts: z.array(modelIdentifier).max(7).optional(),
  limits: modelLimitsSchema,
  status: z.enum(['ready', 'degraded', 'offline']),
}).strict().superRefine((value, context) => {
  if (new Set(value.aliases).size !== value.aliases.length) {
    context.addIssue({ code: 'custom', path: ['aliases'], message: 'Duplicate model aliases' });
  }
  if (new Set(value.protocols).size !== value.protocols.length) {
    context.addIssue({ code: 'custom', path: ['protocols'], message: 'Duplicate model protocols' });
  }
  if (value.default_protocols && new Set(value.default_protocols).size !== value.default_protocols.length) {
    context.addIssue({ code: 'custom', path: ['default_protocols'], message: 'Duplicate default protocols' });
  }
  if (new Set(value.operations).size !== value.operations.length) {
    context.addIssue({ code: 'custom', path: ['operations'], message: 'Duplicate model operations' });
  }
  if (value.reasoning_efforts && new Set(value.reasoning_efforts).size !== value.reasoning_efforts.length) {
    context.addIssue({ code: 'custom', path: ['reasoning_efforts'], message: 'Duplicate reasoning efforts' });
  }
  if (new Set(value.input_modalities).size !== value.input_modalities.length) {
    context.addIssue({ code: 'custom', path: ['input_modalities'], message: 'Duplicate input modalities' });
  }
  if (new Set(value.output_modalities).size !== value.output_modalities.length) {
    context.addIssue({ code: 'custom', path: ['output_modalities'], message: 'Duplicate output modalities' });
  }
});
export type ModelDescriptor = z.infer<typeof modelDescriptorSchema>;

export const workerModelCatalogSchema = z.object({
  type: z.literal('model_catalog'),
  device_id: idSchema,
  connection_generation: positive,
  revision: positive,
  models: z.array(modelDescriptorSchema).max(256),
}).strict().superRefine((value, context) => {
  const keys = value.models.map(modelDeploymentKey);
  if (new Set(keys).size !== keys.length) {
    context.addIssue({ code: 'custom', path: ['models'], message: 'Duplicate model deployments' });
  }
});
export type WorkerModelCatalog = z.infer<typeof workerModelCatalogSchema>;

export function modelDeploymentKey(model: Pick<ModelDescriptor, 'canonical_id' | 'revision' | 'deployment_fingerprint'>): string {
  return [model.canonical_id, model.revision, model.deployment_fingerprint].join('\u0000');
}

function mergeUnique(values: string[]): string[] {
  return [...new Set(values)].sort();
}

export function deduplicateModelDescriptors(models: readonly ModelDescriptor[]): ModelDescriptor[] {
  const merged = new Map<string, ModelDescriptor>();
  for (const model of models) {
    const key = modelDeploymentKey(model);
    const prior = merged.get(key);
    if (!prior) {
      merged.set(key, { ...model, aliases: [...model.aliases], protocols: [...model.protocols] });
      continue;
    }
    merged.set(key, {
      ...prior,
      aliases: mergeUnique([...prior.aliases, ...model.aliases]),
      operations: [...new Set([...prior.operations, ...model.operations])] as ModelOperation[],
      input_modalities: [...new Set([...prior.input_modalities, ...model.input_modalities])] as ModelModality[],
      output_modalities: [...new Set([...prior.output_modalities, ...model.output_modalities])] as ModelModality[],
      protocols: mergeUnique([...prior.protocols, ...model.protocols]) as ModelProtocol[],
      default_protocols: mergeUnique([...(prior.default_protocols ?? []), ...(model.default_protocols ?? [])]) as ModelProtocol[],
      capabilities: {
        tool_use: prior.capabilities.tool_use || model.capabilities.tool_use,
        streaming: prior.capabilities.streaming || model.capabilities.streaming,
        vision: prior.capabilities.vision || model.capabilities.vision,
        structured_output: prior.capabilities.structured_output || model.capabilities.structured_output,
        reasoning: prior.capabilities.reasoning || model.capabilities.reasoning,
      },
      reasoning_efforts: mergeUnique([...(prior.reasoning_efforts ?? []), ...(model.reasoning_efforts ?? [])]),
      limits: {
        context_tokens: Math.max(prior.limits.context_tokens, model.limits.context_tokens),
        max_output_tokens: Math.max(prior.limits.max_output_tokens, model.limits.max_output_tokens),
      },
      status: prior.status === 'ready' || model.status === 'ready' ? 'ready' : prior.status === 'degraded' || model.status === 'degraded' ? 'degraded' : 'offline',
    });
  }
  return [...merged.values()];
}

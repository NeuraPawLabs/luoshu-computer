import { z } from 'zod';
import { idSchema, positive } from './wire-base.js';

export const modelProtocolSchema = z.enum([
  'anthropic_messages',
  'openai_chat_completions',
  'openai_responses',
]);
export type ModelProtocol = z.infer<typeof modelProtocolSchema>;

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
  protocols: z.array(modelProtocolSchema).min(1).max(3),
  capabilities: modelCapabilitiesSchema,
  limits: modelLimitsSchema,
  status: z.enum(['ready', 'degraded', 'offline']),
}).strict().superRefine((value, context) => {
  if (new Set(value.aliases).size !== value.aliases.length) {
    context.addIssue({ code: 'custom', path: ['aliases'], message: 'Duplicate model aliases' });
  }
  if (new Set(value.protocols).size !== value.protocols.length) {
    context.addIssue({ code: 'custom', path: ['protocols'], message: 'Duplicate model protocols' });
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
      protocols: mergeUnique([...prior.protocols, ...model.protocols]) as ModelProtocol[],
      capabilities: {
        tool_use: prior.capabilities.tool_use || model.capabilities.tool_use,
        streaming: prior.capabilities.streaming || model.capabilities.streaming,
        vision: prior.capabilities.vision || model.capabilities.vision,
        structured_output: prior.capabilities.structured_output || model.capabilities.structured_output,
        reasoning: prior.capabilities.reasoning || model.capabilities.reasoning,
      },
      limits: {
        context_tokens: Math.min(prior.limits.context_tokens, model.limits.context_tokens),
        max_output_tokens: Math.min(prior.limits.max_output_tokens, model.limits.max_output_tokens),
      },
      status: prior.status === 'ready' || model.status === 'ready' ? 'ready' : prior.status === 'degraded' || model.status === 'degraded' ? 'degraded' : 'offline',
    });
  }
  return [...merged.values()];
}

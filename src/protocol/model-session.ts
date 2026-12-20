import { z } from 'zod';
import { idSchema, positive } from './wire-base.js';
import { modelOperationSchema, modelProtocolSchema } from './model-catalog.js';

const fingerprint = z.string().regex(/^sha256:[a-f0-9]{64}$/u);
const key = z.string().regex(/^[A-Za-z0-9_-]{43}$/u);
const ip = z.union([z.ipv4(), z.ipv6()]);
const session = {session_id: idSchema};
const route = {
  model_id: z.string().min(1).max(300),
  canonical_id: z.string().min(1).max(300),
  revision: z.string().min(1).max(300),
  deployment_fingerprint: fingerprint,
  operation: modelOperationSchema,
  client_protocol: modelProtocolSchema,
  reasoning_effort: z.string().min(1).max(32).optional(),
};
export const workerModelSelectionSchema = z.strictObject({worker_id: idSchema, ...route});
export type WorkerModelSelection = z.infer<typeof workerModelSelectionSchema>;

const direct = z.strictObject({port: z.number().int().min(1).max(65535), hosts: z.array(ip).max(8)});
const grant = {...session, ...route, task_id: idSchema, expires_at: positive, ticket: key};
export const modelSessionPrepareSchema = z.strictObject({type: z.literal('model_session_prepare'), ...grant});
export const modelSessionOpenSchema = z.strictObject({
  type: z.literal('model_session_open'), ...grant, role: z.literal('consumer'), peer_key: key, direct,
});
export type ModelSessionPrepare = z.infer<typeof modelSessionPrepareSchema>;
export type ModelSessionOpen = z.infer<typeof modelSessionOpenSchema>;
export const modelSessionOfferSchema = z.strictObject({type: z.literal('model_session_offer'), ...session, public_key: key, direct});
export const modelSessionJoinSchema = z.strictObject({type: z.literal('model_session_join'), ...session, public_key: key});
export const modelSessionPeerSchema = z.strictObject({type: z.literal('model_session_peer'), ...session, peer_key: key});
export const modelSessionReadySchema = z.strictObject({type: z.literal('model_session_ready'), ...session});
export const modelSessionRelaySchema = z.strictObject({type: z.literal('model_session_relay'), ...session, tunnel_id: idSchema});
export const modelSessionCloseSchema = z.strictObject({
  type: z.literal('model_session_close'), ...session, reason: z.enum(['completed', 'cancelled', 'expired', 'failed']),
});

import { z } from 'zod';
export * from './computer-release.js';
export * from './assistant-engine.js';
export * from './assistant-engine-session.js';
export * from './assistant-engine-events.js';
export * from './assistant-engine-tasks.js';
export * from './assistant-engine-titles.js';
export * from './project-knowledge.js';
export * from './assistant-engine-native-tools.js';
export * from './assistant-engine-files.js';
export * from './assistant-engine-files-hash.js';
export * from './assistant-engine-evidence.js';
export * from './assistant-engine-checks.js';
export * from './assistant-engine-codebases.js';
export * from './assistant-engine-wire.js';
export * from './git.js';

import {idSchema,text,positive,PROTOCOL_VERSION} from './wire-base.js';
import {deviceObservationSchema} from './device.js';
import {workerModelCatalogSchema} from './model-catalog.js';
import {modelSessionPrepareSchema, modelSessionOpenSchema, modelSessionOfferSchema, modelSessionJoinSchema, modelSessionPeerSchema, modelSessionReadySchema, modelSessionRelaySchema, modelSessionCloseSchema} from './model-session.js';
import {engineWireRequestMessageSchema,engineWireResponseMessageSchema,engineWireErrorMessageSchema,engineWireEventSchema} from './assistant-engine-wire.js';
export * from './model-catalog.js';
export * from './model-session.js';
export * from './wire-base.js';
export * from './task-files.js';
export * from './execution.js';
export const workerDevelopmentMessageSchema = z.strictObject({type: z.literal('development'), payload: z.record(z.string(), z.unknown())});
export const workerMessageSchema = z.union([
  z.strictObject({type: z.literal('auth'), device_id: idSchema, signature: text(300), connection_generation: positive, report: deviceObservationSchema}),
  z.strictObject({type: z.literal('report'), device_id: idSchema, connection_generation: positive, report: deviceObservationSchema}),
  z.strictObject({type: z.literal('heartbeat')}),
  workerModelCatalogSchema,
  modelSessionOfferSchema,
  modelSessionJoinSchema,
  modelSessionReadySchema,
  modelSessionCloseSchema,
  engineWireResponseMessageSchema,
  engineWireErrorMessageSchema,
  engineWireEventSchema,
  workerDevelopmentMessageSchema,
]);
export type WorkerMessage = z.infer<typeof workerMessageSchema>;

export const serverMessageSchema = z.discriminatedUnion('type', [
  z.strictObject({type: z.literal('challenge'), nonce: text(300), connection_generation: positive, protocol_version: z.literal(PROTOCOL_VERSION)}),
  z.strictObject({type: z.literal('welcome'), device_id: idSchema, connection_generation: positive, heartbeat_ms: positive}),
  z.strictObject({type: z.literal('error'), message: text(2000)}),
  modelSessionPrepareSchema,
  modelSessionOpenSchema,
  modelSessionPeerSchema,
  modelSessionReadySchema,
  modelSessionRelaySchema,
  modelSessionCloseSchema,
  engineWireRequestMessageSchema,
  workerDevelopmentMessageSchema,
]);
export type ServerMessage = z.infer<typeof serverMessageSchema>;



export * from './development.js';
export * from './device.js';
export * from './assistant-interactions.js';
export * from './run-status.js';

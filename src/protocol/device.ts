import { z } from 'zod';
import { agentIdSchema, PROTOCOL_VERSION } from './wire-base.js';
import { deviceEngineReportSchema } from './assistant-engine.js';

const nonEmpty = z.string().trim().min(1);

export const deviceAgentReportSchema = z.object({
  id: agentIdSchema,
  version: z.string().max(120).nullable(),
  detected: z.boolean(),
}).strict();
export type DeviceAgentReport = z.infer<typeof deviceAgentReportSchema>;

const softwareReportSchema = z.object({ id: nonEmpty.max(100), version: z.string().max(120).nullable(), detected: z.boolean() }).strict();
export const deviceObservationSchema = z.object({
  protocol_version: z.literal(PROTOCOL_VERSION),
  report_revision: z.number().int().positive(),
  platform: z.object({ os: nonEmpty.max(50), arch: nonEmpty.max(50), computer_version: nonEmpty.max(120) }).strict(),
  software: z.array(softwareReportSchema).max(100),
  agents: z.array(deviceAgentReportSchema).max(4),
  assistant_engines: z.array(deviceEngineReportSchema).max(4).default([]),
}).strict().superRefine((value, ctx) => {
  if (new Set(value.agents.map(a => a.id)).size !== value.agents.length) ctx.addIssue({ code: 'custom', path: ['agents'], message: 'Duplicate agents' });
  if (new Set(value.software.map(s => s.id)).size !== value.software.length) ctx.addIssue({ code: 'custom', path: ['software'], message: 'Duplicate software' });
  if (new Set(value.assistant_engines.map(engine => engine.agent)).size !== value.assistant_engines.length) ctx.addIssue({ code: 'custom', path: ['assistant_engines'], message: 'Duplicate assistant engines' });
});
export type DeviceObservation = z.infer<typeof deviceObservationSchema>;

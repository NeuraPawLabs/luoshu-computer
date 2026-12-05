import { z } from 'zod';
const idSchema = z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/);
const agentIdSchema = z.enum(['codex', 'opencode']);

const pathValue = z.string().min(1).max(4096);
const dimensions = z.number().int().min(1).max(1000);
const sessionId = idSchema;
export const developmentRootsSchema = z.array(z.string().min(1).max(4096).startsWith('/').refine(value => !/[\x00-\x1f\x7f]/.test(value))).max(32).nullable();
export const developmentRootStateSchema = z.object({ roots: z.array(pathValue).max(32), configured_roots: developmentRootsSchema,
  revision: z.string().max(100), default_root: pathValue }).strict();
export const developmentRootBlockerSchema = z.object({ id: z.string().min(1).max(200), kind: z.enum(['session','task','preparation']), path: pathValue, stoppable: z.boolean() }).strict();
export type DevelopmentRootState = z.infer<typeof developmentRootStateSchema>;
export type DevelopmentRootBlocker = z.infer<typeof developmentRootBlockerSchema>;
export const codexSandboxModeSchema = z.enum(['workspace-write', 'danger-full-access']);
export type CodexSandboxMode = z.infer<typeof codexSandboxModeSchema>;
export const codexSettingsStateSchema = z.object({mode:codexSandboxModeSchema, revision:z.string().max(100)}).strict();
export type CodexSettingsState = z.infer<typeof codexSettingsStateSchema>;

export const developmentSessionSchema = z.object({
  id: sessionId,
  agent: agentIdSchema,
  cwd: pathValue,
  mode: z.enum(['new', 'resume']),
  status: z.enum(['running', 'exited']),
  engine_session_id: sessionId.optional(),
  exit_code: z.number().int().optional(),
  reason: z.string().max(2000).optional(),
}).strict();
export type DevelopmentSession = z.infer<typeof developmentSessionSchema>;

const timestamp = z.number().int().min(0);
const historyRevision = z.string().regex(/^[a-f0-9]{64}$/);
const historyCount = z.number().int().min(0).max(1000);
const historyCursor = z.object({count:historyCount, revision:historyRevision, prefix:historyRevision}).strict();
export type DevelopmentHistoryCursor = z.infer<typeof historyCursor>;
const developmentHistoryMessage = z.object({
  id:z.string().min(1).max(200), role:z.enum(['user','assistant']), text:z.string().max(256 * 1024), timestamp:timestamp.optional(),
}).strict();
export type DevelopmentHistoryMessage = z.infer<typeof developmentHistoryMessage>;
export const developmentAgentSessionSummarySchema = z.object({
  id: sessionId,
  agent: agentIdSchema,
  cwd: pathValue,
  title: z.string().min(1).max(1000),
  created_at: timestamp,
  updated_at: timestamp,
}).strict();
export type DevelopmentAgentSessionSummary = z.infer<typeof developmentAgentSessionSummarySchema>;
export const developmentActiveSessionSchema = developmentAgentSessionSummarySchema.extend({ status: z.literal('running'), engine_session_id: sessionId.optional() }).strict();
export type DevelopmentActiveSession = z.infer<typeof developmentActiveSessionSchema>;
export const developmentNoticeSchema = z.object({
  id:z.uuid(), agent:agentIdSchema, process_id:sessionId, engine_session_id:sessionId,
  kind:z.enum(['completed','waiting']), at:timestamp,
}).strict();
export type DevelopmentNotice = z.infer<typeof developmentNoticeSchema>;

const openCommandSchema = z.object({
  action: z.literal('open'), session_id: sessionId, agent: agentIdSchema,
  engine_session_id: sessionId.optional(), cwd: pathValue, mode: z.enum(['new', 'resume']), cols: dimensions, rows: dimensions,
}).strict().superRefine((value, context) => {
  if (value.mode === 'resume' && !value.engine_session_id) context.addIssue({ code: 'custom', path: ['engine_session_id'], message: 'A native Agent session is required to resume' });
});

export const developmentCommandSchema = z.discriminatedUnion('action', [
  z.object({action:z.literal('codex_settings')}).strict(),
  z.object({ action: z.literal('roots') }).strict(),
  z.object({ action: z.literal('roots_state') }).strict(),
  z.object({ action: z.literal('list'), path: pathValue }).strict(),
  z.object({ action: z.literal('repository'), path: pathValue }).strict(),
  z.object({ action: z.literal('agents'), path: pathValue }).strict(),
  z.object({ action: z.literal('sessions'), path: pathValue }).strict(),
  z.object({ action: z.literal('session_catalog'), recent_paths: z.array(pathValue).max(8) }).strict(),
  z.object({ action: z.literal('history'), path: pathValue, agent: agentIdSchema, engine_session_id: sessionId.optional(), process_id:sessionId.optional(), cursor:historyCursor.optional() }).strict().refine(
    value=>Boolean(value.engine_session_id)!==Boolean(value.process_id), {message:'Select exactly one saved session or terminal process'},
  ),
  z.object({ action: z.literal('active_sessions') }).strict(),
  z.object({ action: z.literal('notices') }).strict(),
  z.object({ action: z.literal('preview'), path: pathValue }).strict(),
  openCommandSchema,
  z.object({ action: z.literal('read'), session_id: sessionId, after: z.number().int().min(0), wait_ms: z.number().int().min(1).max(2000).optional() }).strict(),
  z.object({ action: z.literal('input'), session_id: sessionId, data: z.string().max(256 * 1024) }).strict(),
  z.object({ action: z.literal('resize'), session_id: sessionId, cols: dimensions, rows: dimensions }).strict(),
  z.object({ action: z.literal('stop'), session_id: sessionId }).strict(),
  z.object({ action: z.literal('renew'), session_ids: z.array(sessionId).max(16) }).strict(),
]);
export type DevelopmentCommand = z.infer<typeof developmentCommandSchema>;

export const developmentResultSchema = z.discriminatedUnion('action', [
  z.object({action:z.literal('codex_settings'),state:codexSettingsStateSchema}).strict(),
  z.object({ action: z.literal('roots'), roots: z.array(pathValue).max(32) }).strict(),
  z.object({ action: z.literal('roots_state'), state: developmentRootStateSchema }).strict(),
  z.object({
    action: z.literal('repository'), path: pathValue, repository_path: pathValue,
    root_path: z.string().min(1).max(500), default_branch: z.string().min(1).max(200),
    current_branch: z.string().min(1).max(200).nullable().optional(),
  }).strict(),
  z.object({ action: z.literal('list'), path: pathValue, entries: z.array(z.object({ path: pathValue, name: z.string().min(1).max(255), kind: z.enum(['directory', 'file']) }).strict()).max(500), truncated: z.boolean() }).strict(),
  z.object({ action: z.literal('agents'), path: pathValue, agents: z.array(agentIdSchema).max(2) }).strict(),
  z.object({ action: z.literal('sessions'), path: pathValue, sessions: z.array(developmentAgentSessionSummarySchema).max(100), truncated: z.boolean() }).strict(),
  z.object({ action: z.literal('session_catalog'), sessions: z.array(developmentAgentSessionSummarySchema).max(100), truncated: z.boolean() }).strict(),
  z.object({ action: z.literal('history'), engine_session_id:sessionId.optional(), from:historyCount,
    revision:historyRevision, prefix:historyRevision, messages:z.array(developmentHistoryMessage).max(1000), truncated:z.boolean(),
  }).strict(),
  z.object({ action: z.literal('active_sessions'), sessions: z.array(developmentActiveSessionSchema).max(100), truncated: z.boolean() }).strict(),
  z.object({ action: z.literal('notices'), notices: z.array(developmentNoticeSchema).max(100) }).strict(),
  z.object({ action: z.literal('preview'), path: pathValue, text: z.string().max(256 * 1024), truncated: z.boolean() }).strict(),
  z.object({ action: z.literal('open'), session: developmentSessionSchema }).strict(),
  z.object({ action: z.literal('read'), session: developmentSessionSchema, chunks: z.array(z.object({ sequence: z.number().int().positive(), data: z.string() }).strict()).max(2048), next_sequence: z.number().int().positive(), truncated: z.boolean() }).strict(),
  z.object({ action: z.literal('input'), session: developmentSessionSchema }).strict(),
  z.object({ action: z.literal('resize'), session: developmentSessionSchema }).strict(),
  z.object({ action: z.literal('stop'), session: developmentSessionSchema }).strict(),
  z.object({ action: z.literal('renew'), session_ids: z.array(sessionId).max(16) }).strict(),
]);
export type DevelopmentResult = z.infer<typeof developmentResultSchema>;

export type DevelopmentHistory = Extract<DevelopmentResult,{action:'history'}>;

import {z} from 'zod';

/** Canonical lifecycle of a Run. Human interaction is represented by an Interaction. */
export const runStatusSchema = z.enum([
  'queued',
  'running',
  'completed',
  'cancelled',
  'blocked',
  'failed',
  'unknown',
]);
export type RunStatus = z.infer<typeof runStatusSchema>;

export const activeRunStatuses = ['queued', 'running'] as const satisfies readonly RunStatus[];
export const settledRunStatuses = ['completed', 'cancelled'] as const satisfies readonly RunStatus[];
export const attentionRunStatuses = ['blocked', 'failed', 'unknown'] as const satisfies readonly RunStatus[];
export const terminalRunStatuses = ['completed', 'cancelled', 'blocked', 'failed'] as const satisfies readonly RunStatus[];

export const runStatusLabels: Record<RunStatus, string> = {
  queued: '等待开始',
  running: '正在处理',
  completed: '已完成',
  cancelled: '已停止',
  blocked: '暂时受阻',
  failed: '未能完成',
  unknown: '状态待核对',
};

export type AttentionScope = 'conversation' | 'work';
export type AttentionAction =
  | 'submit_input' | 'cancel_input' | 'select_resource' | 'approve' | 'reject' | 'configure_connection'
  | 'accept_delivery' | 'request_changes' | 'retry' | 'reconcile'
  | 'acknowledge' | 'none';
export interface RunAttention {
  can_acknowledge: boolean;
  version: string;
  task_id: string | null;
  task_status: string | null;
  latest_run_id: string | null;
  actionable: boolean;
  scope: AttentionScope;
  action: AttentionAction;
  reason: string;
  interaction_id: string | null;
  request_id: string | null;
  interaction_kind: string | null;
  /** All currently actionable canonical requests on this Run, ordered newest first. */
  pending_interaction_ids?: string[];
  pending_interaction_count?: number;
  unknown: boolean;
}

/** User-facing action labels shared by all Console entry points. */
export const attentionActionLabels: Record<AttentionAction, string> = {
  submit_input: '补充信息', cancel_input: '取消补充请求', select_resource: '选择资源',configure_connection:'补录连接凭据',
  approve: '确认操作', reject: '拒绝操作', accept_delivery: '验收成果', request_changes: '提出修改',
  retry: '重试未完成阶段', reconcile: '核对执行状态', acknowledge: '移出待处理', none: '查看执行',
};

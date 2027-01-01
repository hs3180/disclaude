import { getChannelApiClient } from './channel-api-utils.js';

/** The service's view of one standalone subtask (Issue #5549). `running` means the native turn has not settled yet. */
export type AgentTaskView = {
  id: string;
  state: 'running' | 'settled';
  outcome?: string;
  truncated?: boolean;
  text?: string;
  error?: string;
  stopped?: boolean;
}

/**
 * Start a standalone subtask under the chat's active verified human turn.
 *
 * The caller supplies only the chat selector plus the task itself. The actor,
 * source message and thread the task runs as are read by the service from its
 * own record of that turn, so no identity flag exists here (Issue #5549).
 * `operationId` is the retry key: the service folds it into its operation
 * identity, so a repeated call with the same key does not start a second run.
 * Acceptance is not completion — read `agent_task_result` for the outcome.
 */
export async function agent_task_start(params: {
  chatId: string;
  task: string;
  workingDirectory: string;
  operationId: string;
}): Promise<{ success: boolean; task: AgentTaskView; message: string }> {
  const result = await getChannelApiClient().requestChannel('agentTaskStart', params);
  if (typeof result.id !== 'string' || !result.id) {
    // The service answered but named no task; never claim one was started.
    throw new Error('AGENT_TASK_NO_ID: 服务已应答但未返回任务 id,子任务未确认启动,可用同一 --operation-id 重试');
  }
  const task = taskView(result);
  return { success: true, task, message: `Agent task ${task.id} accepted (${task.state})` };
}

/**
 * Read a task's current state. With `wait` (seconds, clamped by the service to
 * at most one hour) the request is held until the native turn settles or the
 * wait elapses; the REST timeout is set to outlast the clamped wait.
 */
export async function agent_task_result(params: { chatId: string; id: string; wait?: number }): Promise<{ success: boolean; task: AgentTaskView; message: string }> {
  const wait = params.wait === undefined ? undefined : Math.max(0, Math.min(params.wait, 3600));
  const result = await getChannelApiClient().requestChannel('agentTaskResult',
    wait === undefined ? { chatId: params.chatId, id: params.id } : { chatId: params.chatId, id: params.id, wait },
    // The service clamps wait the same way; the transport must outlive it.
    { timeoutMs: ((wait ?? 0) + 15) * 1000 });
  if (typeof result.id !== 'string' || !result.id) {
    throw new Error('AGENT_TASK_NO_ID: 服务已应答但未返回任务 id,结果不可用');
  }
  const task = taskView(result);
  return { success: true, task, message: task.state === 'running' ? `Agent task ${task.id} still running` : `Agent task ${task.id} settled: ${task.outcome ?? 'unknown'}` };
}

/** Stop only the named task; the caller's other tasks keep running. */
export async function agent_task_stop(params: { chatId: string; id: string }): Promise<{ success: boolean; task: AgentTaskView; message: string }> {
  const result = await getChannelApiClient().requestChannel('agentTaskStop', params);
  if (typeof result.id !== 'string' || !result.id) {
    throw new Error('AGENT_TASK_NO_ID: 服务已应答但未返回任务 id,停止结果不可用');
  }
  const task = taskView(result);
  return { success: true, task, message: task.stopped ? `Agent task ${task.id} stop requested` : `Agent task ${task.id} was not running` };
}

function taskView(result: Record<string, unknown>): AgentTaskView {
  const task: AgentTaskView = { id: result.id as string, state: result.state === 'settled' ? 'settled' : 'running' };
  if (typeof result.outcome === 'string') {task.outcome = result.outcome;}
  if (typeof result.truncated === 'boolean') {task.truncated = result.truncated;}
  if (typeof result.text === 'string') {task.text = result.text;}
  if (typeof result.error === 'string') {task.error = result.error;}
  if (typeof result.stopped === 'boolean') {task.stopped = result.stopped;}
  return task;
}

import { realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import type { ProjectManager } from '@disclaude/core';
import type { BackgroundAgentTaskHandle, BackgroundAgentTaskRequest } from './background-agent-tasks.js';
import type { AgentTaskResult } from './agent-task-runner.js';
import { readActiveVerifiedTurn } from './verified-turn.js';

export type AgentTaskEntryErrorCode =
  | 'invalid-request' | 'no-verified-turn' | 'project-unavailable' | 'directory-unavailable'
  | 'directory-outside-project' | 'rejected' | 'not-found' | 'closing';

/** Carries a stable code so the REST/CLI surfaces can answer 400/403/404/503
 * without parsing message text. Messages name no path outside the request. */
export class AgentTaskEntryError extends Error {
  constructor(readonly code: AgentTaskEntryErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options); this.name = 'AgentTaskEntryError';
  }
}

/** The body a caller sends. `chatId` only selects which chat's active verified
 * turn the task runs under; every identity field comes from the service's
 * own record, so none is accepted here (Issue #5549). */
export interface AgentTaskEntryRequest {
  chatId: string;
  task: string;
  /** Relative to the chat's Project directory. Never a shared-workspace fallback. */
  workingDirectory: string;
  operationId: string;
}
const REQUEST_KEYS: ReadonlySet<string> = new Set(['chatId', 'task', 'workingDirectory', 'operationId']);

export type AgentTaskEntryHandle = Pick<BackgroundAgentTaskHandle, 'id' | 'native' | 'stop'>;
export interface AgentTaskEntryOptions {
  /** Default: BackgroundAgentTasks. It owns authorization, Project rechecks, result records and parent wakeup. */
  owner: Pick<BackgroundAgentTasksLike, 'start'>;
  projectManager: Pick<ProjectManager, 'resolveCwd' | 'getWorkspaceDir'>;
}
type BackgroundAgentTasksLike = { start(operationId: string, request: BackgroundAgentTaskRequest): Promise<AgentTaskEntryHandle> };

export type AgentTaskEntryAccepted = { id: string; state: 'running' };
export type AgentTaskEntryResult =
  | { id: string; state: 'running' }
  | { id: string; state: 'settled'; outcome: AgentTaskResult['outcome']; truncated: boolean; text: string; error?: string };
export type AgentTaskEntryStopResult = { id: string; stopped: boolean };

type Managed = { chatId: string; handle: AgentTaskEntryHandle; native: Promise<AgentTaskResult>; settled?: AgentTaskResult };
// Settled results stay readable by a later CLI call; running tasks are never evicted.
const MAX_SETTLED_RESULTS = 200;

const requiredText = (value: unknown, max: number): value is string =>
  typeof value === 'string' && !!value.trim() && value.length <= max;

function parseRequest(body: unknown): AgentTaskEntryRequest {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new AgentTaskEntryError('invalid-request', 'Agent task request must be an object');
  }
  const extra = Object.keys(body).filter(key => !REQUEST_KEYS.has(key));
  if (extra.length) {
    throw new AgentTaskEntryError('invalid-request', `Agent task request must not carry ${extra.join(', ')}: identity is supplied by the service`);
  }
  const request = body as Record<string, unknown>;
  if (!requiredText(request.chatId, 512)) { throw new AgentTaskEntryError('invalid-request', 'chatId is required'); }
  if (!requiredText(request.task, 64_000)) { throw new AgentTaskEntryError('invalid-request', 'task is required'); }
  if (!requiredText(request.workingDirectory, 4096) || isAbsolute(request.workingDirectory)) {
    throw new AgentTaskEntryError('invalid-request', 'workingDirectory must be a path relative to the Project directory');
  }
  if (typeof request.operationId !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(request.operationId)) {
    throw new AgentTaskEntryError('invalid-request', 'operationId must match [a-zA-Z0-9][a-zA-Z0-9_-]{0,127}');
  }
  return { chatId: request.chatId, task: request.task, workingDirectory: request.workingDirectory, operationId: request.operationId };
}

/** The chat's Project scope. A bound-but-missing directory is refused; an unbound
 * chat runs, as its main agent does, in the workspace — never as a fallback for
 * a directory the request itself could not resolve. */
function projectRootOf(projectManager: AgentTaskEntryOptions['projectManager'], chatId: string): string {
  const resolution = projectManager.resolveCwd(chatId);
  if (resolution.reason === 'bound-missing') {
    throw new AgentTaskEntryError('project-unavailable', 'The chat Project directory is unavailable; agent tasks do not fall back to the shared workspace');
  }
  const root = resolution.reason === 'bound' ? resolution.effectiveCwd : projectManager.getWorkspaceDir();
  if (!root) { throw new AgentTaskEntryError('project-unavailable', 'The chat has no usable Project directory'); }
  return realpathSync(root);
}

/** The runner reports failure through its result; a rejected native promise is
 * still a settled task, never one that stays "running" or vanishes. */
function failureOf(id: string, error: unknown): AgentTaskResult {
  return { id, outcome: 'failed', text: '', truncated: false,
    error: (error instanceof Error ? error.message : 'Agent task failed without an error message').slice(0, 2000) };
}

/** Real paths on both sides, so a symlink that leaves the Project is an escape
 * rather than a directory that merely looks nested. */
function resolveDirectory(projectRoot: string, workingDirectory: string): string {
  let directory: string;
  try {
    directory = realpathSync(resolve(projectRoot, workingDirectory));
    if (!statSync(directory).isDirectory()) { throw new Error('not a directory'); }
  } catch {
    throw new AgentTaskEntryError('directory-unavailable', 'Agent task working directory does not exist in the Project');
  }
  const path = relative(projectRoot, directory);
  if (path === '..' || path.startsWith(`..${sep}`) || isAbsolute(path)) {
    throw new AgentTaskEntryError('directory-outside-project', 'Agent task working directory is outside the Project');
  }
  return directory;
}

/** Authenticated entry for explicit independent subtasks when no Goal loop or
 * board is enabled (Issue #5549). The CLI carries only a chat selector: the
 * actor, source message and topic of the task are read from the verified human
 * turn that chat is serving, so a REST push or a model-written identity cannot
 * start one. Execution, authorization and shutdown belong to the owner. */
export class AgentTaskEntry {
  private readonly tasks = new Map<string, Managed>();
  private closing = false;
  private closeFlight?: Promise<void>;
  constructor(private readonly options: AgentTaskEntryOptions) {}

  /** Accepts the task; "running" until its native turn and background work settle. */
  async start(body: unknown): Promise<AgentTaskEntryAccepted> {
    if (this.closing) { throw new AgentTaskEntryError('closing', 'Agent task entry is closing'); }
    const request = parseRequest(body);
    const facts = readActiveVerifiedTurn(request.chatId);
    if (!facts) {
      throw new AgentTaskEntryError('no-verified-turn', 'The chat is not serving a verified human turn; agent tasks start only from one');
    }
    const projectRoot = projectRootOf(this.options.projectManager, request.chatId);
    const workingDirectory = resolveDirectory(projectRoot, request.workingDirectory);
    let handle: AgentTaskEntryHandle;
    try {
      handle = await this.options.owner.start(request.operationId, {
        task: request.task, workingDirectory, projectRoot, chatId: facts.chatId,
        senderOpenId: facts.actorId, sourceMessageId: facts.sourceMessageId,
        ...(facts.threadRootId ? { threadRootId: facts.threadRootId } : {}),
      });
    } catch (error) {
      throw new AgentTaskEntryError('rejected', error instanceof Error ? error.message : 'Agent task was rejected', { cause: error });
    }
    if (this.closing) { handle.stop(); }
    const managed: Managed = { chatId: request.chatId, handle, native: handle.native };
    this.tasks.set(handle.id, managed);
    void handle.native.then(result => {
      managed.settled = result;
      for (const [id, entry] of this.tasks) {
        if (this.tasks.size <= MAX_SETTLED_RESULTS) { break; }
        if (entry.settled && id !== handle.id) { this.tasks.delete(id); }
      }
    }, error => { managed.settled = failureOf(handle.id, error); });
    return { id: handle.id, state: 'running' };
  }

  private lookup(id: string, chatId: string): Managed {
    const managed = this.tasks.get(id);
    // Another chat's task answers as unknown, exactly like a task that never existed.
    if (!managed || managed.chatId !== chatId) { throw new AgentTaskEntryError('not-found', 'No such agent task for this chat'); }
    return managed;
  }

  /** `wait` bounds how long a running task is awaited; it never turns acceptance into completion. */
  async result(id: string, chatId: string, options: { wait?: number } = {}): Promise<AgentTaskEntryResult> {
    const managed = this.lookup(id, chatId);
    if (managed.settled) { return { ...managed.settled, state: 'settled' }; }
    const wait = Math.max(0, Math.min(options.wait ?? 0, 3600));
    // Even without a wait, an already-settled native promise answers first: the
    // timer only fires after the microtask queue drains.
    const settled = await Promise.race([
      managed.native.then(result => result, error => failureOf(id, error)),
      new Promise<undefined>(resolve => { setTimeout(() => resolve(undefined), wait * 1000); }),
    ]);
    return settled ? { ...settled, state: 'settled' } : { id, state: 'running' };
  }

  /** Stops only the named task; the caller's other tasks keep running. */
  stop(id: string, chatId: string): AgentTaskEntryStopResult {
    const managed = this.lookup(id, chatId);
    if (managed.settled) { return { id, stopped: false }; }
    managed.handle.stop();
    return { id, stopped: true };
  }

  /** Refuses new tasks and settles owned handles; the owner's own close still runs. */
  close(): Promise<void> {
    this.closing = true;
    this.closeFlight ??= (async () => {
      const running = [...this.tasks.values()].filter(entry => !entry.settled);
      for (const entry of running) { entry.handle.stop(); }
      await Promise.allSettled(running.map(entry => entry.native));
    })();
    return this.closeFlight;
  }
}

/**
 * Scheduler - Executes scheduled tasks using cron.
 *
 * Uses node-cron to schedule task execution.
 * Integrates with ScheduleManager for task management.
 *
 * Issue #3582: Routes tasks through InputMessageRouter as SystemMessage.
 * Tasks are delivered to existing persistent agents via AgentPool.
 *
 * Features:
 * - Dynamic task scheduling
 * - Automatic reload of tasks on schedule changes
 *
 * @module @disclaude/core/scheduling
 */

import { CronJob } from 'cron';
import { createLogger } from '../utils/logger.js';
import { CooldownManager } from './cooldown-manager.js';
import type { ScheduleManager } from './schedule-manager.js';
import { DEFAULT_TIMEZONE, type ScheduledTask } from './scheduled-task.js';
import type { TaskFailureStore } from './task-failure-store.js';
import {
  FixedTextDeliveryStore,
  formatFixedTextOccurrence,
  type FixedTextDeliveryState,
  type ReservationResult,
  type SettledDeliveryState,
} from './fixed-text-delivery-store.js';
import type { OccurrenceStore } from './occurrence-store.js';
import {
  classifyOccurrence,
  enumerateOccurrences,
  reconcileStartup,
  type LifecycleEvidence,
  type OccurrenceDelivery,
  type OccurrenceRecord,
} from './schedule-occurrence.js';
import { MessageRoutingError, type MessageRouter as InputMessageRouter } from '../messaging/message-router.js';
import { TurnSupersededError } from '../messaging/turn-superseded-error.js';
import type { SystemMessage } from '../types/message.js';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { withoutChannelCredentials } from '../config/channel-credentials.js';
import { isSyntheticMessageId } from '../utils/message-id.js';

const logger = createLogger('Scheduler');

/** Routing adds context while retaining the original turn outcome. */
function routingCause(error: unknown): unknown {
  let current = error;
  const seen = new Set<unknown>([current]);
  for (let depth = 0; depth < 8 && current instanceof MessageRoutingError; depth++) {
    const {cause} = current;
    if (cause === undefined || seen.has(cause)) { break; }
    seen.add(cause);
    current = cause;
  }
  return current;
}

function turnCorrelation(error: unknown): { runId?: string; traceId?: string; sourceMessageId?: string } {
  if (!(error instanceof Error)) { return {}; }
  const context = error as Error & { runId?: unknown; traceId?: unknown; sourceMessageId?: unknown };
  return {
    ...(typeof context.runId === 'string' ? { runId: context.runId } : {}),
    ...(typeof context.traceId === 'string' ? { traceId: context.traceId } : {}),
    ...(typeof context.sourceMessageId === 'string' ? { sourceMessageId: context.sourceMessageId } : {}),
  };
}

/**
 * Format timeout duration for display.
 * Shows seconds when under 1 minute, otherwise shows minutes.
 */
function formatTimeout(ms: number): string {
  const minutes = Math.round(ms / 60000);
  if (minutes < 1) {
    return `${Math.round(ms / 1000)}秒`;
  }
  return `${minutes}分钟`;
}

/**
 * Default timeout bounding how long executeTask waits for the agent TURN to
 * finish (Issue #3894 introduced it; #4648 widened it from routing to the
 * whole turn via waitForCompletion).
 *
 * Issue #4649 (review ②): 5 minutes was calibrated for the OLD semantics
 * (bounding the route/queue call, which completes in well under a second);
 * applied to whole turns it falsely failed every legitimately long task.
 * Tasks expected to take longer than 2 hours can declare their wait duration
 * via `timeoutMs` in SCHEDULE.md. Provider errors count toward the #4648
 * consecutive-failure alert independently of this wait timeout.
 *
 * When this timeout fires the agent is NOT cancelled (the abandoned await
 * never could), so the outcome is unknown rather than failed — see the
 * TaskTimeoutError branch in executeTask's catch.
 */
const DEFAULT_TASK_TIMEOUT_MS = 2 * 60 * 60 * 1000;

/**
 * Issue #4648: alert threshold — a scheduled task failing this many times in
 * a row emits an error-level structured log carrying
 * `scheduleConsecutiveFailures`, so chronic silent failures (the 38-day
 * #4626/#4648 incident) become detectable via log search instead of
 * surfacing as an endless stream of identical single-run failures.
 */
const CONSECUTIVE_FAILURE_ALERT_THRESHOLD = 3;

/**
 * Error thrown when a scheduled task execution times out.
 *
 * Issue #3894: Used to distinguish timeout errors from other failures,
 * allowing specific error notification to the user.
 */
export class TaskTimeoutError extends Error {
  /** Task ID that timed out */
  readonly taskId: string;
  /** Timeout duration in milliseconds */
  readonly timeoutMs: number;

  constructor(taskId: string, timeoutMs: number) {
    super(`Scheduled task "${taskId}" timed out after ${formatTimeout(timeoutMs)}`);
    this.name = 'TaskTimeoutError';
    this.taskId = taskId;
    this.timeoutMs = timeoutMs;
  }
}

/**
 * Minimal job interface the Scheduler relies on.
 *
 * Issue #4218 (fix A): dependency-inject the job so unit tests can use a
 * deterministic driver that never schedules a real OS timer (the root cause
 * of the scheduler-test flakes — `addTask` created a CronJob with
 * `start: true`, leaking real `setTimeout`s across tests). `CronJob` satisfies
 * this interface, so production behavior is unchanged when no factory is
 * injected.
 */
export interface SchedulerJob {
  /**
   * Manually fire the job's onTick (used by tests to drive execution).
   * `void | Promise<void>` because `CronJob.fireOnTick()` resolves a
   * `Promise<void>` while test fakes return `void`; callers never await it.
   */
  fireOnTick(): void | Promise<void>;
  /** Stop the job and cancel any scheduled execution. */
  stop(): void;
}

/**
 * Factory that creates a {@link SchedulerJob} for a task.
 *
 * Issue #4218 (fix A): when provided via {@link SchedulerOptions.jobFactory},
 * the Scheduler uses this instead of constructing a real `CronJob`, letting
 * tests inject a fake job with no wall-clock side effects. Production code
 * leaves this unset and gets a real, auto-started `CronJob`.
 *
 * The signature intentionally mirrors only what the Scheduler supplies — it
 * omits `CronJob`'s `onComplete`/`start` args because a test factory must NOT
 * auto-start a real timer (the whole point of the DI). Production never sets
 * `jobFactory`, so the real `CronJob(task.cron, onTick, null, true, timezone)`
 * path is unaffected.
 */
export type SchedulerJobFactory = (
  cron: string,
  /** Real onTick is `() => this.executeTask(task)` (async → Promise<void>); fakes may return void. */
  onTick: () => void | Promise<void>,
  timezone: string,
) => SchedulerJob;

/**
 * Active cron job entry.
 */
interface ActiveJob {
  taskId: string;
  job: SchedulerJob;
  task: ScheduledTask;
}

/**
 * Callbacks for sending messages.
 * Simplified interface for dependency injection.
 */
export interface SchedulerCallbacks {
  /** Send a text message to a chat */
  sendMessage: (chatId: string, message: string) => Promise<string | void>;
  /**
   * @deprecated Compatibility hook only; scheduled executions no longer reset
   * the user's persistent agent. Fresh sessions are owned by the pool handler.
   */
  resetAgent?: (chatId: string, skipContext?: boolean) => void;
  /**
   * Report whether the agent for a chat is currently processing a message
   * (busy). When wired, a task whose target chat is busy is skipped this tick
   * instead of being dispatched into an in-flight conversation. Optional; when
   * absent, behavior is unchanged.
   */
  isChatBusy?: (chatId: string) => boolean;
}

/** Result returned by a directly executed schedule command. */
export interface CommandExecutionResult {
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
}

/** Injectable command runner; the default runner is used in production. */
export type CommandRunner = (command: string, options: {
  timeoutMs: number;
  env: NodeJS.ProcessEnv;
  signal: AbortSignal;
}) => Promise<CommandExecutionResult>;

const COMMAND_DIAGNOSTIC_LIMIT_BYTES = 64 * 1024;
const COMMAND_KILL_GRACE_MS = 1000;

export class CommandCancelledError extends Error {
  constructor() {
    super('Scheduled command cancelled');
    this.name = 'CommandCancelledError';
  }
}

export class CommandTimeoutError extends Error {
  constructor(readonly timeoutMs: number) {
    super(`Scheduled command timed out after ${formatTimeout(timeoutMs)}`);
    this.name = 'CommandTimeoutError';
  }
}

function appendDiagnostic(current: Buffer, chunk: Buffer): { value: Buffer; truncated: boolean } {
  const remaining = COMMAND_DIAGNOSTIC_LIMIT_BYTES - current.length;
  if (remaining <= 0) { return { value: current, truncated: true }; }
  return {
    value: Buffer.concat([current, chunk.subarray(0, remaining)]),
    truncated: chunk.length > remaining,
  };
}

/** Real POSIX runner used by production and process-lifecycle tests. */
export const defaultCommandRunner: CommandRunner = (command, options) => {
  // A pre-cancelled schedule must not spawn: even a short-lived shell could
  // perform a side effect before an abort listener gets its first turn.
  if (options.signal.aborted) { return Promise.reject(new CommandCancelledError()); }

  return new Promise((resolve, reject) => {
  const child = spawn('/bin/sh', ['-c', command], {
    detached: process.platform !== 'win32',
    env: withoutChannelCredentials(options.env),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout: Buffer = Buffer.alloc(0);
  let stderr: Buffer = Buffer.alloc(0);
  let stdoutTruncated = false;
  let stderrTruncated = false;
  let settled = false;
  let termination: 'cancelled' | 'timeout' | undefined;
  let terminationTimer: ReturnType<typeof setTimeout> | undefined;

  const terminate = (signal: NodeJS.Signals): void => {
    if (!child.pid) { return; }
    try {
      if (process.platform === 'win32') {
        if (child.exitCode === null && child.signalCode === null) { child.kill(signal); }
      }
      else { process.kill(-child.pid, signal); }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
        logger.warn({ err: error, pid: child.pid }, 'Failed to terminate scheduled command process group');
      }
    }
  };

  const result = (): CommandExecutionResult => ({
    stdout: stdout.toString('utf8'),
    stderr: stderr.toString('utf8'),
    stdoutTruncated,
    stderrTruncated,
  });
  const groupIsAlive = (): boolean => {
    if (!child.pid) { return false; }
    if (process.platform === 'win32') {
      return child.exitCode === null && child.signalCode === null;
    }
    try {
      process.kill(-child.pid, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code !== 'ESRCH';
    }
  };
  const cleanup = (): void => {
    clearTimeout(timeout);
    if (terminationTimer) { clearTimeout(terminationTimer); }
    options.signal.removeEventListener('abort', onAbort);
  };
  const settleTermination = (): void => {
    if (settled || !termination) { return; }
    settled = true;
    cleanup();
    const error = termination === 'cancelled'
      ? new CommandCancelledError()
      : new CommandTimeoutError(options.timeoutMs);
    reject(Object.assign(error, result()));
  };
  const awaitKilledGroup = (deadline: number): void => {
    if (!groupIsAlive() || Date.now() >= deadline) {
      if (groupIsAlive()) {
        logger.error({ pid: child.pid }, 'Scheduled command process group remained after SIGKILL');
      }
      settleTermination();
      return;
    }
    terminationTimer = setTimeout(() => awaitKilledGroup(deadline), 10);
  };
  const beginTermination = (kind: 'cancelled' | 'timeout'): void => {
    if (termination || settled) { return; }
    termination = kind;
    clearTimeout(timeout);
    terminate('SIGTERM');
    if (!groupIsAlive()) {
      settleTermination();
      return;
    }
    // This timer intentionally remains referenced: cancellation completion
    // means cleanup finished, not merely that the shell's close event fired.
    terminationTimer = setTimeout(() => {
      terminate('SIGKILL');
      awaitKilledGroup(Date.now() + 250);
    }, COMMAND_KILL_GRACE_MS);
  };

  const timeout = setTimeout(() => beginTermination('timeout'), options.timeoutMs);
  timeout.unref();
  const onAbort = (): void => beginTermination('cancelled');
  options.signal.addEventListener('abort', onAbort, { once: true });

  child.stdout.on('data', (chunk: Buffer) => {
    const next = appendDiagnostic(stdout, chunk);
    stdout = next.value;
    stdoutTruncated ||= next.truncated;
  });
  child.stderr.on('data', (chunk: Buffer) => {
    const next = appendDiagnostic(stderr, chunk);
    stderr = next.value;
    stderrTruncated ||= next.truncated;
  });
  child.once('error', (error) => {
    if (settled) { return; }
    settled = true;
    cleanup();
    reject(error);
  });
  child.once('close', (code, signal) => {
    if (settled) { return; }
    if (termination) {
      if (!groupIsAlive()) { settleTermination(); }
      return;
    }
    settled = true;
    cleanup();
    const diagnostics = result();
    if (code !== 0) {
      reject(Object.assign(new Error(`Scheduled command exited with code ${code ?? 'unknown'}${signal ? ` (${signal})` : ''}`), diagnostics));
    } else {
      resolve(diagnostics);
    }
  });
  });
};

/**
 * Scheduler options.
 *
 * Issue #3582: Uses InputMessageRouter for task execution.
 * Issue #869: Added cooldownManager for cooldown period support.
 */
export interface SchedulerOptions {
  /** ScheduleManager instance for task CRUD */
  scheduleManager: ScheduleManager;
  /** Callbacks for sending messages */
  callbacks: SchedulerCallbacks;
  /** CooldownManager for cooldown period management */
  cooldownManager?: CooldownManager;
  /**
   * File-backed store for consecutive-failure streaks (Issue #4648 residual ⑥).
   * When wired, streaks survive restarts (crash-loop alerting becomes possible);
   * when absent, the Scheduler falls back to its in-memory map (previous
   * behavior — streaks zero on restart).
   */
  failureStore?: TaskFailureStore;
  /**
   * Issue #5777: file-backed occurrence reservations for the fixed-text
   * outbound lane. When wired, at-most-once delivery of one occurrence
   * survives restarts and a delivery interrupted by a crash is never resent;
   * when absent, the Scheduler keeps reservations in memory only (they are
   * lost on restart, like any cron state).
   */
  deliveryStore?: FixedTextDeliveryStore;
  /**
   * Issue #5777: how long the fixed-text outbound lane waits for the
   * transport to answer before it stops waiting (default
   * {@link DEFAULT_OUTBOUND_DELIVERY_TIMEOUT_MS}). When the wait expires the
   * occurrence is recorded `uncertain` — the body may or may not have been
   * delivered — and is never resent; the lane is released so a hung transport
   * cannot block later occurrences of the same task until a restart.
   */
  outboundDeliveryTimeoutMs?: number;
  /**
   * Input MessageRouter for routing scheduled tasks as SystemMessage.
   * Issue #3582: Routes through existing agents via AgentPool.
   */
  inputMessageRouter?: InputMessageRouter;
  /**
   * Optional job factory for dependency injection (Issue #4218, fix A).
   * When set, the Scheduler uses it to create each task's job instead of a
   * real `CronJob`, so tests can drive execution deterministically without
   * scheduling real OS timers. Production leaves this unset.
   */
  jobFactory?: SchedulerJobFactory;
  /** Direct runner for command schedules; defaults to /bin/sh -c. */
  commandRunner?: CommandRunner;
  /**
   * Issue #5763: occurrence ledger. When wired, {@link Scheduler.start} records
   * this lifetime's start and reconciles occurrences the previous lifetime may
   * have straddled (provable-missed vs unknown), and {@link Scheduler.stop}
   * persists the clean-stop instant that makes a later reconciliation provable.
   * Optional; absent = previous behavior (no ledger, no reconciliation).
   */
  occurrenceStore?: OccurrenceStore;
}

/**
 * Issue #5777: ceiling for the in-memory occurrence reservations used when no
 * FixedTextDeliveryStore is injected. The oldest entry is dropped beyond it,
 * so a long-lived process never grows the fallback map without bound.
 */
const OUTBOUND_DELIVERY_MEMORY_LIMIT = 4096;

/**
 * Issue #5777: default bound on the fixed-text outbound lane's wait for the
 * transport. A message-delivery request normally answers within seconds; a
 * minute leaves slow-but-live transports room while keeping a hung one from
 * pinning the task's lane indefinitely (the abandoned request is not cancelled
 * and its late answer is only logged — see executeFixedTextDelivery).
 */
const DEFAULT_OUTBOUND_DELIVERY_TIMEOUT_MS = 60 * 1000;

/**
 * Issue #5763 × #5777: the terminal ledger facts of one fixed-text tick — what
 * `executeTask` writes to the occurrence ledger once the dedicated outbound
 * lane settles. Status and delivery use the same vocabulary as prompt and
 * command ticks, so restart reconciliation reads one ledger for every lane.
 * `undefined` means the lane learned nothing new about the occurrence (a
 * duplicate tick, or a reservation another process left in flight): the
 * ledger's prior record stands and is never downgraded.
 */
type FixedTextTickOutcome = Pick<OccurrenceRecord, 'status' | 'delivery'> & { evidence: string };

/**
 * Issue #5777: result of the lane's bounded wait on the transport promise.
 * `timed-out` means the lane stopped waiting — NOT that the transport failed.
 */
type OutboundTransportOutcome =
  | { kind: 'resolved'; messageId: string | void }
  | { kind: 'timed-out'; timeoutMs: number };

/**
 * Scheduler - Manages cron-based task execution.
 *
 * Issue #3582: Routes tasks through InputMessageRouter to existing agents.
 *
 * Usage:
 * ```typescript
 * const scheduler = new Scheduler({
 *   scheduleManager,
 *   callbacks,
 *   inputMessageRouter,
 * });
 *
 * // Start scheduler (loads and schedules all enabled tasks)
 * await scheduler.start();
 *
 * // Stop scheduler
 * await scheduler.stop();
 * ```
 */
export class Scheduler {
  /** Pending agent turns remain owned after their caller stops waiting. */
  private readonly pendingAgentTurns = new Map<string, string>();
  private scheduleManager: ScheduleManager;
  private callbacks: SchedulerCallbacks;
  private cooldownManager?: CooldownManager;
  private inputMessageRouter?: InputMessageRouter;
  /** Issue #4218 (fix A): injectable job factory; undefined → real CronJob. */
  private jobFactory?: SchedulerJobFactory;
  private commandRunner: CommandRunner;
  /** Every admitted command owns its cancellation controller. */
  private activeCommandControllers = new Map<string, Set<AbortController>>();
  /** Stop barrier captured before preflight awaits; explicit later executions remain supported. */
  private commandStopGeneration = 0;
  private activeJobs: Map<string, ActiveJob> = new Map();
  private running = false;
  /** Admitted executions keyed by task ID, with their chat ownership. */
  private activeExecutions = new Map<string, string>();
  /**
   * Issue #5777: in-flight fixed-text deliveries keyed by task ID, with their
   * chat. This is the bounded dedicated outbound lane: one delivery per task,
   * never registered in `activeExecutions` / `pendingAgentTurns`, so the
   * same-task / same-chat ownership and the isChatBusy gate of prompt and
   * command schedules stay untouched (and vice versa).
   */
  private readonly activeOutboundDeliveries = new Map<string, string>();
  /**
   * Issue #5777: occurrence reservations (fixed-text lane) keyed by
   * occurrence key. Only the FALLBACK used when no
   * {@link FixedTextDeliveryStore} is injected; bounded by pruning the oldest
   * entries once {@link OUTBOUND_DELIVERY_MEMORY_LIMIT} is exceeded.
   */
  private readonly outboundDeliveryStates = new Map<string, FixedTextDeliveryState>();
  private readonly deliveryStore?: FixedTextDeliveryStore;
  /** Issue #5777: bounded wait for one fixed-text transport call. */
  private readonly outboundDeliveryTimeoutMs: number;
  /**
   * Resolves when all running tasks have completed.
   * Created lazily when the first task starts; resolved and cleared when
   * activeExecutions drains to zero. Used by stop() for graceful shutdown
   * without polling.
   *
   * Issue #3415.
   */
  private _drainPromise: Promise<void> | null = null;
  private _drainResolve: (() => void) | null = null;

  /**
   * Issue #4648: per-task consecutive-failure counter. Incremented in the
   * executeTask catch, deleted on success (a healthy run resets the streak).
   * Entries for deleted tasks are left to be GC'd with the instance — the
   * map is bounded by the number of distinct task ids over a process
   * lifetime, which is small.
   *
   * Issue #4648 residual ⑥: this map is only the FALLBACK used when no
   * {@link TaskFailureStore} is injected; with a store wired, all streak
   * reads/writes go through it so the count survives restarts.
   */
  private readonly consecutiveTaskFailures = new Map<string, number>();
  /** Issue #4648 residual ⑥: optional file-backed streak store. */
  private readonly failureStore?: TaskFailureStore;
  /** Deduplicates repeated config alerts until a valid task load or removal. */
  private readonly reportedScheduleConfigFailures = new Map<string, string>();
  /** Issue #5763: optional file-backed occurrence ledger. */
  private readonly occurrenceStore?: OccurrenceStore;
  /**
   * Issue #5763: ledger writes are serialized. `OccurrenceStore.put` persists
   * one temp path per task, so overlapping puts for the same task would race
   * on it; chaining them keeps `executing` → terminal-state order intact too.
   */
  private occurrenceWriteChain: Promise<void> = Promise.resolve();

  constructor(options: SchedulerOptions) {
    this.scheduleManager = options.scheduleManager;
    this.callbacks = options.callbacks;
    this.cooldownManager = options.cooldownManager;
    this.inputMessageRouter = options.inputMessageRouter;
    this.jobFactory = options.jobFactory;
    this.failureStore = options.failureStore;
    this.deliveryStore = options.deliveryStore;
    this.outboundDeliveryTimeoutMs = options.outboundDeliveryTimeoutMs ?? DEFAULT_OUTBOUND_DELIVERY_TIMEOUT_MS;
    this.commandRunner = options.commandRunner ?? defaultCommandRunner;
    this.occurrenceStore = options.occurrenceStore;
    logger.info('Scheduler created');
  }

  /**
   * Start the scheduler.
   * Loads all enabled tasks and schedules them.
   *
   * Issue #5763: the start instant is captured BEFORE the first CronJob exists
   * (addTask computes the next fire from "now"), then the lifecycle gap left by
   * the previous lifetime is reconciled — see {@link reconcileOccurrences}.
   */
  async start(): Promise<void> {
    if (this.running) {
      logger.warn('Scheduler already running');
      return;
    }

    this.running = true;
    const startedAt = new Date().toISOString();

    // Load and schedule all enabled tasks
    const tasks = await this.scheduleManager.listEnabled();
    for (const task of tasks) {
      await this.addTask(task);
    }

    await this.reconcileOccurrences(startedAt, tasks);

    logger.info({ taskCount: this.activeJobs.size }, 'Scheduler started');
  }

  /**
   * Issue #5763: startup reconciliation against the occurrence ledger.
   *
   * Evidence is deliberately conservative: the previous stop counts only when
   * it is not older than the previous start — a lifecycle that ended without a
   * clean stop (crash, kill, power) leaves a stale `stoppedAt` behind, and
   * using it would mark occurrences that ran during that lifetime as missed.
   * Every gap is logged; nothing is re-executed or re-notified.
   * Ledger failures never block startup.
   */
  private async reconcileOccurrences(startedAt: string, tasks: ScheduledTask[]): Promise<void> {
    const store = this.occurrenceStore;
    if (!store) { return; }
    try {
      const evidence: LifecycleEvidence = {
        startedAt,
        ...this.stopEvidenceFrom(await store.getLifecycle()),
      };
      const result = reconcileStartup({ tasks, evidence, records: await store.all() });
      if (result.additions.length > 0 || result.interrupted.length > 0) {
        await store.putAll([...result.additions, ...result.interrupted]);
      }
      await store.recordStarted(startedAt);
      for (const gap of result.gaps) {
        logger.warn({ taskId: gap.taskId, code: gap.code, detail: gap.detail }, 'Schedule occurrence reconciliation: evidence gap');
      }
      if (result.additions.length > 0 || result.interrupted.length > 0) {
        logger.warn(
          {
            missed: result.additions.map((r) => ({ taskId: r.taskId, scheduledFor: r.scheduledFor, scheduledForLocal: r.scheduledForLocal })),
            interrupted: result.interrupted.map((r) => ({ taskId: r.taskId, scheduledFor: r.scheduledFor })),
          },
          'Schedule occurrences straddled a service restart: registered (missed/unknown, nothing re-executed)',
        );
      }
    } catch (error) {
      logger.error({ err: error }, 'Schedule occurrence reconciliation failed (scheduler continues)');
    }
  }

  /**
   * Issue #5763: the persisted `stoppedAt` counts as stop evidence only when
   * it is not older than the persisted `startedAt` — a lifetime that ended
   * without a clean stop leaves a stale stop behind, and using it would mark
   * occurrences that actually ran as missed.
   */
  private stopEvidenceFrom(lifecycle: { stoppedAt?: string; startedAt?: string }): Pick<LifecycleEvidence, 'previousStoppedAt'> {
    const { stoppedAt } = lifecycle;
    const stopIsCurrent = stoppedAt !== undefined
      && (lifecycle.startedAt === undefined || Date.parse(stoppedAt) >= Date.parse(lifecycle.startedAt));
    return stopIsCurrent ? { previousStoppedAt: stoppedAt } : {};
  }

  /**
   * Issue #5763: read-only lookup of ONE occurrence by task ID and original
   * scheduled instant. `scheduledFor` may carry an offset (`…+08:00`) — it is
   * normalized to the UTC instant the ledger keys on. Returns the stored
   * record when there is one, otherwise the honest derived classification
   * (`pending` before the instant, `missed` only when both lifecycle
   * boundaries bracket it, `unknown` otherwise); `undefined` when no ledger
   * is wired or this lifetime recorded no start. Nothing is written or
   * re-executed.
   */
  async getOccurrence(taskId: string, scheduledFor: string): Promise<OccurrenceRecord | undefined> {
    const store = this.occurrenceStore;
    if (!store) { return undefined; }
    const lifecycle = await store.getLifecycle();
    if (lifecycle.startedAt === undefined) { return undefined; }
    const instant = new Date(scheduledFor);
    const normalized = Number.isNaN(instant.getTime()) ? scheduledFor : instant.toISOString();
    const task = await this.scheduleManager.get(taskId).catch(() => undefined);
    return classifyOccurrence({
      taskId,
      scheduledFor: normalized,
      ...(task ? { task } : {}),
      records: await store.all(),
      evidence: { startedAt: lifecycle.startedAt, ...this.stopEvidenceFrom(lifecycle) },
    });
  }

  /**
   * Issue #5763: persist the clean-stop instant — the only stop evidence a
   * later start can rely on. Best-effort: on failure the store logs it and the
   * next start reports `no-stop-evidence` instead of guessing.
   */
  private async recordOccurrenceStop(): Promise<void> {
    const store = this.occurrenceStore;
    if (!store) { return; }
    try {
      await store.recordStopped(new Date().toISOString());
    } catch (error) {
      logger.error({ err: error }, 'Failed to record scheduler stop (next start will have no stop evidence)');
    }
  }

  /**
   * Issue #5763: how far back a tick may be attributed to a cron fire instant.
   * CronJob fires within milliseconds of the instant; the window only tolerates
   * event-loop lag and clock granularity.
   */
  private static readonly TICK_ATTRIBUTION_WINDOW_MS = 90_000;

  /**
   * Issue #5763: the fire instant a tick belongs to — the latest cron instant
   * in `(now - 90s, now]` under the task's own timezone (same arithmetic as
   * the production CronJob, see `enumerateOccurrences`). When no instant
   * matches (manually fired job, clock jump, definition changed since the job
   * was registered) the tick cannot be attributed to any instant and is kept
   * under an `unknown` identity keyed by the observed instant instead — never
   * silently dropped, never folded into a neighbouring occurrence.
   */
  private resolveTickInstant(task: ScheduledTask, now: Date): Pick<OccurrenceRecord, 'scheduledFor' | 'scheduledForLocal' | 'timezone'> {
    const timezone = task.timezone || DEFAULT_TIMEZONE;
    const enumerated = enumerateOccurrences(
      { cron: task.cron, timezone },
      new Date(now.getTime() - Scheduler.TICK_ATTRIBUTION_WINDOW_MS),
      now,
    );
    const last = enumerated.occurrences[enumerated.occurrences.length - 1];
    if (enumerated.error || !last) {
      const observed = now.toISOString();
      return { scheduledFor: observed, scheduledForLocal: 'unknown', timezone };
    }
    return { scheduledFor: last.scheduledFor, scheduledForLocal: last.scheduledForLocal, timezone };
  }

  /**
   * Issue #5763: best-effort ledger write for one occurrence of `task`.
   *
   * Never throws and never delays the caller: the store write runs on the
   * serialized chain and every failure is logged there. The ledger must not
   * change `executeTask`'s return value or exception path (#4648 residual ⑧).
   */
  private recordOccurrence(
    task: ScheduledTask,
    tick: Pick<OccurrenceRecord, 'scheduledFor' | 'scheduledForLocal' | 'timezone'> | undefined,
    status: OccurrenceRecord['status'],
    evidence: string,
    delivery: OccurrenceDelivery = 'not-applicable',
  ): void {
    const store = this.occurrenceStore;
    if (!store || !tick) { return; }
    const record: OccurrenceRecord = {
      taskId: task.id,
      scheduledFor: tick.scheduledFor,
      scheduledForLocal: tick.scheduledForLocal,
      timezone: tick.timezone,
      cron: task.cron,
      status,
      delivery,
      evidence,
      observedAt: new Date().toISOString(),
    };
    this.occurrenceWriteChain = this.occurrenceWriteChain
      .then(() => store.put(record))
      .then(() => undefined, (error: unknown) => {
        logger.error({ err: error, taskId: task.id, scheduledFor: tick.scheduledFor }, 'Occurrence ledger write failed (execution continues)');
      });
  }

  /** Issue #5763: resolve the fire instant for a tick observed now. */
  private tickInstant(task: ScheduledTask): Pick<OccurrenceRecord, 'scheduledFor' | 'scheduledForLocal' | 'timezone'> {
    try {
      return this.resolveTickInstant(task, new Date());
    } catch (error) {
      logger.warn({ err: error, taskId: task.id }, 'Could not resolve tick fire instant; recording under unknown identity');
      const observed = new Date().toISOString();
      return { scheduledFor: observed, scheduledForLocal: 'unknown', timezone: task.timezone || DEFAULT_TIMEZONE };
    }
  }

  /**
   * Graceful shutdown timeout for waiting on running tasks.
   * After this period, running tasks are abandoned.
   *
   * Issue #3415: Ensures test processes exit cleanly by waiting
   * for in-flight task executions to complete.
   */
  private static readonly GRACEFUL_SHUTDOWN_TIMEOUT_MS = 5000;

  /**
   * Stop the scheduler.
   * Stops all active cron jobs and waits for running tasks to complete.
   *
   * Issue #3415: Made async to allow graceful shutdown of in-flight
   * task executions. Previously fire-and-forget, which caused test
   * processes to be killed (SIGKILL) before cron cleanup could finish.
   *
   * @param timeoutMs - Optional timeout in ms to wait for running tasks
   *   (default: 5000ms). Set to 0 to skip waiting.
   */
  async stop(timeoutMs?: number): Promise<void> {
    const wasRunning = this.running;
    this.running = false;
    this.commandStopGeneration++;

    // Stop all cron timers first (prevents new executions)
    for (const [taskId, entry] of this.activeJobs) {
      entry.job.stop();
      logger.debug({ taskId }, 'Stopped cron job');
    }

    this.activeJobs.clear();

    // Issue #5763: the cron jobs are gone from this instant on — record it as
    // the clean stop a later start reconciles against (only if we ran at all).
    if (wasRunning) {
      await this.recordOccurrenceStop();
    }

    // Command schedules own subprocesses, unlike agent turns. Cancel them
    // before waiting for drain so shutdown cannot abandon process groups.
    for (const controllers of this.activeCommandControllers.values()) {
      for (const controller of controllers) {
        controller.abort();
      }
    }

    // Wait for currently running tasks to complete (graceful shutdown).
    // Issue #3415: Uses a drain promise instead of polling.
    const waitTimeout = timeoutMs ?? Scheduler.GRACEFUL_SHUTDOWN_TIMEOUT_MS;
    if (this._drainPromise && waitTimeout > 0) {
      logger.info(
        { taskIds: Array.from(this.activeExecutions.keys()), timeoutMs: waitTimeout },
        'Waiting for running tasks to complete...'
      );

      const timeoutPromise = new Promise<void>((resolve) => {
        setTimeout(() => {
          if (this.activeExecutions.size > 0) {
            logger.warn(
              { taskIds: Array.from(this.activeExecutions.keys()) },
              'Graceful shutdown timed out, abandoning running tasks'
            );
          }
          resolve();
        }, waitTimeout);
      });

      await Promise.race([this._drainPromise, timeoutPromise]);
    }

    logger.info('Scheduler stopped');
  }

  /**
   * Add a task to the scheduler.
   * Creates a cron job for the task.
   *
   * @param task - Task to add
   */
  addTask(task: ScheduledTask): void {
    // Remove existing job if any
    this.stopTask(task.id);

    if (!task.enabled) {
      this.reportedScheduleConfigFailures.delete(task.id);
      logger.debug({ taskId: task.id }, 'Task is disabled, not scheduling');
      return;
    }

    try {
      const timezone = task.timezone || DEFAULT_TIMEZONE;
      // Issue #5777: cron 3.5.0 invokes onTick as `callback(context, onComplete)`
      // without a fire date, so executeTask stamps the occurrence with the wall
      // clock at tick time (minute granularity, schedule timezone).
      const onTick = () => this.executeTask(task);
      // Issue #4218 (fix A): use the injected job factory when provided so tests
      // can run deterministically (no real OS timer). Default = real CronJob,
      // auto-started (production behavior unchanged).
      const job: SchedulerJob = this.jobFactory
        ? this.jobFactory(task.cron, onTick, timezone)
        : new CronJob(task.cron, onTick, null, true, timezone);

      this.activeJobs.set(task.id, { taskId: task.id, job, task });
      this.reportedScheduleConfigFailures.delete(task.id);
      logger.info({ taskId: task.id, cron: task.cron, name: task.name, timezone }, 'Scheduled task');
    } catch (error) {
      const code = 'invalid-cron-or-timezone';
      logger.error(
        { taskId: task.id, code, errorName: error instanceof Error ? error.name : 'UnknownError' },
        'Failed to register scheduled task; check cron expression and timezone'
      );
      this.reportScheduleConfigFailure(
        task,
        code,
        'cron 表达式或 timezone 无效，或定时任务注册失败；请检查 SCHEDULE.md 中的 cron 和 timezone。',
      );
    }
  }

  private reportScheduleConfigFailure(task: ScheduledTask, code: string, message: string): void {
    if (this.reportedScheduleConfigFailures.get(task.id) === code) { return; }
    this.reportedScheduleConfigFailures.set(task.id, code);
    void this.callbacks.sendMessage(task.chatId, `⚠️ 定时任务 ${task.id} 配置错误：${message}`)
      .catch(() => {
        logger.warn({ taskId: task.id, code }, 'Failed to deliver schedule registration diagnostic');
      });
  }

  /**
   * Issue #5656: send a purely informational scheduled-task notification
   * (⏰ start notices, cooldown-skip notices, …) best-effort.
   *
   * These notifications used to be awaited inside executeTask's main try, so
   * a transient channel failure — e.g. a Feishu 500 that recovers 0.56s
   * later — was indistinguishable from a task failure in the catch: the task
   * never routed, the run was recorded via recordTaskFailure, and the false
   * streak crept toward the #4648 chronic-failure alert. The principle from
   * the issue: 「宁可丢通知，不可丢任务」 — losing the notice must never lose
   * the run.
   *
   * Deliberately NO retry/backoff (see #507): message-class POSTs are not
   * retried elsewhere either, because a retry after a slow success would
   * double-deliver. One attempt, warn on failure, return undefined so the
   * caller can fall back (e.g. no reply root).
   */
  private async sendInformationalNotification(
    task: ScheduledTask,
    message: string,
    /**
     * Issue #5763: reports whether the channel accepted the notice. Only the
     * caller's ledger `delivery` field depends on it — never the task's
     * execution path, which stays best-effort (#5656).
     */
    onDelivery?: (delivered: boolean) => void,
  ): Promise<string | undefined> {
    try {
      const messageId = await this.callbacks.sendMessage(task.chatId, message);
      onDelivery?.(true);
      return typeof messageId === 'string' ? messageId : undefined;
    } catch (error) {
      logger.warn(
        { err: error, taskId: task.id, name: task.name, chatId: task.chatId },
        'Failed to send informational notification for scheduled task (best-effort — task execution continues)'
      );
      onDelivery?.(false);
      return undefined;
    }
  }

  /**
   * Resolve the drain promise if no tasks are running.
   * Extracted to avoid duplication between stale-job cleanup and finally block.
   */
  private resolveDrainIfNeeded(): void {
    if (this.activeExecutions.size === 0 && this.activeOutboundDeliveries.size === 0 && this._drainResolve) {
      this._drainResolve();
      this._drainPromise = null;
      this._drainResolve = null;
    }
  }

  /**
   * Clean up task tracking state after a task finishes or is aborted.
   */
  private cleanupTaskTracking(task: ScheduledTask): void {
    if ((this.activeCommandControllers.get(task.id)?.size ?? 0) > 0) {
      return;
    }
    this.activeExecutions.delete(task.id);
  }

  /**
   * Remove a task from the scheduler.
   *
   * @param taskId - Task ID to remove
   */
  private stopTask(taskId: string): void {
    const entry = this.activeJobs.get(taskId);
    if (entry) {
      entry.job.stop();
      this.activeJobs.delete(taskId);
      logger.info({ taskId }, 'Removed scheduled task');
    }
  }

  removeTask(taskId: string): void {
    this.stopTask(taskId);
    this.reportedScheduleConfigFailures.delete(taskId);
  }

  /**
   * Build wrapped prompt with anti-recursion instructions.
   * Provides defense-in-depth against infinite recursion.
   *
   * @param task - Task being executed
   * @returns Wrapped prompt with explicit anti-recursion instructions
   */
  private buildScheduledTaskPrompt(task: ScheduledTask): string {
    return `⚠️ **Scheduled Task Execution Context**

You are executing a scheduled task named "${task.name}".

**IMPORTANT RULES:**
1. Do NOT create new scheduled tasks
2. Do NOT modify existing scheduled tasks
3. Focus on completing the task described below
4. If you need to run something periodically, report this need to the user instead

Scheduled task creation is blocked during scheduled task execution to prevent infinite recursion.

---

**Task Prompt:**
${task.prompt ?? ''}`;
  }

  /**
   * Issue #4648 residual ⑥: break a task's failure streak on success.
   * Routes through the injected TaskFailureStore when present (also clears
   * the persisted file), otherwise the in-memory fallback map.
   */
  private async clearFailureStreak(taskId: string): Promise<void> {
    if (this.failureStore) {
      await this.failureStore.recordSuccess(taskId);
      return;
    }
    this.consecutiveTaskFailures.delete(taskId);
  }

  /**
   * Issue #4648 residual ⑥: count a failure and return the new streak length.
   * The store path restores any streak persisted by previous process
   * lifetimes before incrementing (lazy init on first use).
   *
   * (Non-async on purpose: the in-memory fallback branch is synchronous, and
   * an `async` keyword there trips require-await.)
   */
  private recordTaskFailure(taskId: string): Promise<number> {
    if (this.failureStore) {
      return this.failureStore.recordFailure(taskId);
    }
    const streak = (this.consecutiveTaskFailures.get(taskId) ?? 0) + 1;
    this.consecutiveTaskFailures.set(taskId, streak);
    return Promise.resolve(streak);
  }

  /**
   * Issue #5777: deliver a fixed-text schedule through the dedicated outbound
   * lane and report an explicit outcome.
   *
   * A fixed-text schedule declares an already-authorized recipient and a fixed
   * body. It is sent by requesting message delivery directly — no agent turn,
   * shell, tool or model prompt — so it never interrupts or interleaves with
   * an in-flight conversation and is NOT subject to the isChatBusy gate or the
   * scheduled same-chat ownership. The lane is bounded: one in-flight delivery
   * per task; a duplicate tick is reported, never queued into a second send.
   *
   * Outcomes are always logged, never folded into success:
   * - `unattempted`: admission failed (lane busy, schedule gone, disabled,
   *   definition changed, or stop requested before the transport call). No
   *   body was tried.
   * - `accepted`: the transport resolved. Interface acceptance only — not
   *   proof of delivery or of the recipient having read it.
   * - `rejected`: the transport threw. No retry here (#507): a blind retry
   *   after a slow success would double-deliver.
   * - `uncertain`: the lane stopped waiting for the transport (bounded by
   *   `outboundDeliveryTimeoutMs`) without an answer. Never resent; a late
   *   answer is only logged.
   *
   * Issue #5777 ⑤: an outcome that leaves the reminder undelivered or unknown
   * (`rejected`, `uncertain`, or a reservation that could not be persisted)
   * additionally raises one independent failure alert on the original
   * occurrence key — a notice about the reminder, never the reminder itself
   * and never a resend. Pre-transport skips that follow the user's intent
   * (disabled, removed, definition changed, cancelled by stop) only log.
   */
  private async executeFixedTextDelivery(task: ScheduledTask, scheduledFor: Date): Promise<FixedTextTickOutcome | undefined> {
    // Issue #5763: every exit names its ledger facts; `unattempted` covers each
    // pre-transport admission failure with its own reason as evidence.
    const unattempted = (reason: string): FixedTextTickOutcome => ({
      status: 'skipped', evidence: `fixed-text-${reason}`, delivery: 'not-applicable',
    });
    if (this.activeOutboundDeliveries.has(task.id)) {
      logger.info(
        { taskId: task.id, name: task.name, outcome: 'unattempted', reason: 'delivery-in-progress' },
        'Fixed-text delivery skipped - previous delivery still in progress'
      );
      return unattempted('delivery-in-progress');
    }
    this.activeOutboundDeliveries.set(task.id, task.chatId);
    const deliveryGeneration = this.commandStopGeneration;
    if (!this._drainPromise) {
      this._drainPromise = new Promise<void>((resolve) => {
        this._drainResolve = resolve;
      });
    }
    // Issue #5777: one occurrence = the task ID + the normalized scheduled
    // minute (wall clock in the schedule's timezone, with its UTC offset).
    const occurrenceKey = formatFixedTextOccurrence(task.id, scheduledFor, task.timezone || DEFAULT_TIMEZONE);
    try {
      // Pre-transport admission: the schedule must still exist, be enabled and
      // carry the same definition (recipient + body) as the registered job.
      let current: ScheduledTask | undefined;
      try {
        current = await this.scheduleManager.get(task.id);
      } catch (error) {
        logger.error(
          { err: error, taskId: task.id, name: task.name, outcome: 'unattempted', reason: 'schedule-read-failed' },
          'Fixed-text delivery skipped - failed to re-read the schedule'
        );
        return unattempted('schedule-read-failed');
      }
      if (!current) {
        logger.info(
          { taskId: task.id, name: task.name, outcome: 'unattempted', reason: 'schedule-removed' },
          'Task file no longer exists, removing stale cron job'
        );
        this.removeTask(task.id);
        return unattempted('schedule-removed');
      }
      const skipped = (reason: string): FixedTextTickOutcome => {
        logger.info(
          { taskId: task.id, name: task.name, occurrenceKey, outcome: 'unattempted', reason },
          'Fixed-text delivery skipped before the transport call'
        );
        return unattempted(reason);
      };
      if (!current.enabled) { return skipped('schedule-disabled'); }
      if (current.text !== task.text || current.chatId !== task.chatId) { return skipped('definition-changed'); }
      if (!current.chatId || !current.text) { return skipped('definition-invalid'); }
      if (deliveryGeneration !== this.commandStopGeneration) { return skipped('cancelled-before-send'); }

      // Issue #5777: reserve the occurrence right before the transport call.
      // An occurrence is attempted at most once: a duplicate tick, a hot
      // reload or a restart finds the record and leaves the body unattempted.
      const reservation = await this.reserveOutboundOccurrence(task.id, occurrenceKey);
      if (reservation.kind === 'persist-failed') {
        logger.warn(
          { taskId: task.id, name: task.name, occurrenceKey, outcome: 'unattempted', reason: 'reservation-persist-failed' },
          'Fixed-text delivery skipped - the occurrence reservation could not be persisted'
        );
        await this.alertFixedTextOutcome(task, current.chatId, occurrenceKey, 'unattempted', '发生记录写入失败，正文未尝试');
        return unattempted('reservation-persist-failed');
      }
      if (reservation.kind !== 'reserved') {
        logger.info(
          {
            taskId: task.id,
            name: task.name,
            occurrenceKey,
            outcome: reservation.kind === 'already-settled' ? reservation.state : 'unattempted',
            reason: reservation.kind === 'already-settled' ? 'occurrence-already-recorded' : 'occurrence-in-progress',
          },
          'Fixed-text delivery not attempted - the occurrence is in progress or already recorded'
        );
        // Issue #5763: nothing new about this occurrence — keep its prior record.
        return undefined;
      }
      // stop() may have been requested while the reservation was being written.
      if (deliveryGeneration !== this.commandStopGeneration) {
        await this.settleOutboundOccurrence(task.id, occurrenceKey, 'unattempted', { reason: 'cancelled-before-send' });
        return skipped('cancelled-before-send');
      }

      try {
        const transport = this.callbacks.sendMessage(current.chatId, current.text);
        const outcome = await this.awaitOutboundTransport(transport, this.outboundDeliveryTimeoutMs);
        if (outcome.kind === 'timed-out') {
          // The request is still live somewhere downstream: the body may have
          // been delivered. Record the uncertainty, never resend, and release
          // the lane so later occurrences are not pinned by a hung transport.
          await this.settleOutboundOccurrence(task.id, occurrenceKey, 'uncertain', {
            reason: 'transport-timeout',
          });
          logger.warn(
            {
              taskId: task.id,
              name: task.name,
              chatId: current.chatId,
              occurrenceKey,
              timeoutMs: outcome.timeoutMs,
              outcome: 'uncertain',
              reason: 'transport-timeout',
            },
            'Fixed-text delivery wait timed out - outcome unknown, the occurrence is never resent'
          );
          await this.alertFixedTextOutcome(
            task,
            current.chatId,
            occurrenceKey,
            'uncertain',
            `等待 ${outcome.timeoutMs}ms 后未收到传输应答，投递结果未知`,
          );
          this.observeLateOutboundAnswer(task, occurrenceKey, transport);
          return { status: 'unknown', evidence: 'fixed-text-transport-timeout', delivery: 'unknown' };
        }
        const { messageId } = outcome;
        const transportMessageId = typeof messageId === 'string' ? messageId : undefined;
        logger.info(
          {
            taskId: task.id,
            name: task.name,
            chatId: current.chatId,
            messageId: transportMessageId,
            occurrenceKey,
            outcome: 'accepted',
          },
          'Fixed-text delivery accepted by the transport'
        );
        // Bookkeeping after the outcome is recorded: a streak-store failure
        // must not turn an accepted delivery into a counted rejection.
        await this.settleOutboundOccurrence(task.id, occurrenceKey, 'accepted', { messageId: transportMessageId });
        await this.settleFailureStreak(task.id, true);
        return { status: 'completed', evidence: 'fixed-text-accepted', delivery: 'sent' };
      } catch (error) {
        const reason = error instanceof Error ? error.name : 'UnknownError';
        await this.settleOutboundOccurrence(task.id, occurrenceKey, 'rejected', { reason });
        const streak = await this.settleFailureStreak(task.id, false);
        logger.warn(
          { err: error, taskId: task.id, name: task.name, chatId: current.chatId, occurrenceKey, streak, outcome: 'rejected' },
          'Fixed-text delivery rejected by the transport'
        );
        await this.alertFixedTextOutcome(task, current.chatId, occurrenceKey, 'rejected', `传输拒绝(${reason})`);
        // Issue #5763: the rejection's ledger facts are returned after the
        // operator alert; a throwing alert is caught by executeTask's finally.
        return { status: 'failed', evidence: `fixed-text-rejected:${reason}`, delivery: 'failed' };
      }
    } finally {
      this.activeOutboundDeliveries.delete(task.id);
      this.resolveDrainIfNeeded();
    }
  }

  /**
   * Issue #5777: reserve one fixed-text occurrence (at most once per
   * occurrence). Routes through the injected FixedTextDeliveryStore when
   * present (restart-surviving, crash-safe), otherwise the in-memory fallback.
   * Never throws: any store failure is reported as "not granted".
   */
  private async reserveOutboundOccurrence(taskId: string, occurrenceKey: string): Promise<ReservationResult> {
    if (this.deliveryStore) {
      try {
        return await this.deliveryStore.reserve(taskId, occurrenceKey);
      } catch (error) {
        logger.warn({ err: error, taskId, occurrenceKey }, 'Fixed-text occurrence reservation failed');
        return { kind: 'persist-failed' };
      }
    }
    const existing = this.outboundDeliveryStates.get(occurrenceKey);
    if (existing) {
      return existing === 'reserved' ? { kind: 'in-progress' } : { kind: 'already-settled', state: existing };
    }
    this.outboundDeliveryStates.set(occurrenceKey, 'reserved');
    if (this.outboundDeliveryStates.size > OUTBOUND_DELIVERY_MEMORY_LIMIT) {
      const oldest = this.outboundDeliveryStates.keys().next().value;
      if (oldest !== undefined) { this.outboundDeliveryStates.delete(oldest); }
    }
    return { kind: 'reserved' };
  }

  /**
   * Issue #5777: record the final state of a reserved occurrence. Never
   * throws: the transport outcome is already logged, and a record-store
   * failure must not surface as an unhandled rejection from the cron tick.
   * (A final state that never reaches disk leaves the record `reserved`, which
   * the next start settles as `uncertain` — still never resent.)
   */
  private async settleOutboundOccurrence(
    taskId: string,
    occurrenceKey: string,
    state: SettledDeliveryState,
    detail: { messageId?: string; reason?: string } = {},
  ): Promise<void> {
    try {
      if (this.deliveryStore) {
        await this.deliveryStore.settle(taskId, occurrenceKey, state, detail);
        return;
      }
      this.outboundDeliveryStates.set(occurrenceKey, state);
    } catch (error) {
      logger.warn({ err: error, taskId, occurrenceKey }, 'Failed to record the fixed-text delivery outcome');
    }
  }

  /**
   * Issue #5777: bound how long the lane waits for one transport call. The
   * request itself is NOT cancelled when the bound is reached — only the wait
   * ends; the caller records `uncertain`. A transport rejection propagates
   * unchanged (the caller's catch records `rejected`).
   */
  private async awaitOutboundTransport(
    transport: Promise<string | void>,
    timeoutMs: number,
  ): Promise<OutboundTransportOutcome> {
    const TIMED_OUT = Symbol('outbound-transport-timeout');
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<typeof TIMED_OUT>((resolve) => {
      timer = setTimeout(() => resolve(TIMED_OUT), timeoutMs);
    });
    try {
      const result = await Promise.race([transport, timeout]);
      return result === TIMED_OUT
        ? { kind: 'timed-out', timeoutMs }
        : { kind: 'resolved', messageId: result };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Issue #5777: once the lane has stopped waiting, a late answer from the
   * transport is only logged. The occurrence is already recorded `uncertain`
   * and is neither resent nor re-settled; nothing here throws or escapes.
   */
  private observeLateOutboundAnswer(
    task: ScheduledTask,
    occurrenceKey: string,
    transport: Promise<string | void>,
  ): void {
    void transport.then(
      (messageId) => {
        logger.info(
          {
            taskId: task.id,
            name: task.name,
            occurrenceKey,
            messageId: typeof messageId === 'string' ? messageId : undefined,
            outcome: 'accepted-late',
            reason: 'answered-after-timeout',
          },
          'Fixed-text transport answered after the lane stopped waiting - the recorded state stays uncertain',
        );
      },
      (error: unknown) => {
        logger.warn(
          {
            err: error,
            taskId: task.id,
            name: task.name,
            occurrenceKey,
            outcome: 'rejected-late',
            reason: 'answered-after-timeout',
          },
          'Fixed-text transport failed after the lane stopped waiting - the recorded state stays uncertain',
        );
      },
    );
  }

  /**
   * Issue #5777 ⑤: the independent failure alert for one fixed-text
   * occurrence, kept on the original occurrence key so it can be matched
   * with the delivery record. It goes to the schedule's own chat as a notice
   * ABOUT the reminder — never the reminder body, never a resend — and is
   * best-effort: the occurrence is already recorded, so a failing or hung
   * alert transport is logged (bounded by `outboundDeliveryTimeoutMs`) and
   * never disturbs the record or rejects past the cron tick. This is a
   * different layer from #5756 (channel refusal diagnostics) and #5775
   * (REST startup readiness).
   */
  private async alertFixedTextOutcome(
    task: ScheduledTask,
    chatId: string,
    occurrenceKey: string,
    outcome: 'rejected' | 'uncertain' | 'unattempted',
    detail: string,
  ): Promise<void> {
    const icon = outcome === 'rejected' ? '❌' : '⚠️';
    const message = `${icon} 定时提醒「${task.name}」未送达：原定发生 ${occurrenceKey}，${detail}。该次提醒不会自动重发。`;
    try {
      const transport = this.callbacks.sendMessage(chatId, message);
      const answer = await this.awaitOutboundTransport(transport, this.outboundDeliveryTimeoutMs);
      logger.info(
        {
          taskId: task.id,
          name: task.name,
          chatId,
          occurrenceKey,
          outcome,
          alert: answer.kind === 'timed-out' ? 'unconfirmed' : 'accepted',
        },
        'Fixed-text failure alert raised on the occurrence key',
      );
    } catch (error) {
      logger.warn(
        { err: error, taskId: task.id, name: task.name, chatId, occurrenceKey, outcome },
        'Failed to raise the fixed-text failure alert for the occurrence',
      );
    }
  }

  /**
   * Issue #5777: failure-streak bookkeeping for the outbound lane. Never
   * throws: the transport outcome is already recorded, and a store failure
   * must not surface as an unhandled rejection from the cron tick.
   */
  private async settleFailureStreak(taskId: string, delivered: boolean): Promise<number | undefined> {
    try {
      if (!delivered) { return await this.recordTaskFailure(taskId); }
      await this.clearFailureStreak(taskId);
    } catch (error) {
      logger.warn({ err: error, taskId }, 'Failed to update the task failure streak');
    }
    return undefined;
  }

  /**
   * Execute a scheduled task.
   * Called by cron job when the schedule triggers.
   *
   * Issue #3582: Routes task through InputMessageRouter to existing agents.
   * Issue #869: Added cooldown period check before execution.
   * Issue #3894: Added timeout protection for route execution.
   *
   * @param task - Task to execute
   * @param tickedAt - Wall clock when the cron job fired (cron passes no fire
   *   date). Identifies the occurrence of a fixed-text delivery (Issue #5777).
   */
  private async executeTask(task: ScheduledTask, tickedAt: Date = new Date()): Promise<void> {
    // Issue #5763: the fire instant this tick belongs to, resolved once before
    // the first await so every skip / terminal record shares one identity.
    const tick = this.occurrenceStore ? this.tickInstant(task) : undefined;
    // Issue #5763: the ledger's `delivery` is independent of the execution
    // status — it records whether the channel accepted the notices the
    // scheduler itself sent for this occurrence (⏰ start, ⏱️ timeout, ❌
    // failure). The agent's reply body is not delivered here (#5756).
    let delivery: OccurrenceDelivery = 'not-applicable';
    const trackDelivery = (delivered: boolean): void => { delivery = delivered ? 'sent' : 'failed'; };

    // Issue #869: Check cooldown period first
    if (task.cooldownPeriod && this.cooldownManager) {
      const isInCooldown = await this.cooldownManager.isInCooldown(task.id, task.cooldownPeriod);
      if (isInCooldown) {
        const status = await this.cooldownManager.getCooldownStatus(task.id, task.cooldownPeriod);
        const remainingMinutes = Math.ceil(status.remainingMs / 60000);

        logger.info(
          { taskId: task.id, name: task.name, remainingMinutes },
          'Task skipped - in cooldown period'
        );

        // Send cooldown notification (Issue #5656: informational — a channel
        // failure here must not reject executeTask past the cron onTick).
        await this.sendInformationalNotification(
          task,
          `⏰ 定时任务「${task.name}」冷静期中，跳过执行\n` +
          `   上次执行: ${status.lastExecutionTime?.toLocaleString('zh-CN')}\n` +
          `   冷静期结束: ${status.cooldownEndsAt?.toLocaleString('zh-CN')}\n` +
          `   剩余时间: ${remainingMinutes} 分钟`,
          trackDelivery,
        );
        this.recordOccurrence(task, tick, 'skipped', 'skipped-in-cooldown-period', delivery);
        return;
      }
    }

    // Issue #5777: a fixed-text schedule is delivered through the dedicated
    // outbound lane. It creates no agent turn, so the same-chat ownership and
    // the isChatBusy gate below (which protect in-flight conversations) do not
    // apply to it; prompt/command schedules keep the unchanged admission rules.
    if (task.text !== undefined) {
      // Issue #5763: the lane settles under the same fire-instant identity
      // (`tick`) as every other tick of this task, so restart reconciliation
      // never reads a delivered fixed-text occurrence back as missed/unknown.
      // Written in `finally`: the ledger must not change the exception path,
      // and a lane that throws still leaves an honest `failed` record.
      let outcome: FixedTextTickOutcome | undefined = { status: 'failed', evidence: 'fixed-text-lane-threw', delivery: 'not-applicable' };
      try {
        outcome = await this.executeFixedTextDelivery(task, tickedAt);
      } finally {
        if (outcome) { this.recordOccurrence(task, tick, outcome.status, outcome.evidence, outcome.delivery); }
      }
      return;
    }

    // Every schedule uses the same policy: one execution per task and chat.
    // A timed-out caller does not release ownership of a still-pending turn.
    if (this.activeExecutions.has(task.id) || this.pendingAgentTurns.has(task.id)) {
      logger.info(
        { taskId: task.id, name: task.name },
        'Task skipped - previous execution still running'
      );
      this.recordOccurrence(task, tick, 'skipped', 'skipped-previous-execution-still-running');
      return;
    }

    if (task.chatId && ([...this.activeExecutions.values()].includes(task.chatId) || [...this.pendingAgentTurns.values()].includes(task.chatId))) {
      logger.info(
        { taskId: task.id, name: task.name, chatId: task.chatId },
        'Task skipped - another scheduled execution is active for this chatId'
      );
      this.recordOccurrence(task, tick, 'skipped', 'skipped-another-execution-active-for-chat');
      return;
    }

    // A scheduled task should not be dispatched into a chat whose agent is
    // currently processing a message — that would interrupt / interleave with
    // the in-flight conversation. `isChatBusy` reflects the real
    // `isProcessingMessage` signal (non-sticky since #3985), so this gate skips
    // only this tick and lets the next cron tick retry after the chat is idle.
    // When no `isChatBusy` callback is wired, behavior is unchanged.
    if (task.chatId && this.callbacks.isChatBusy?.(task.chatId)) {
      logger.info(
        { taskId: task.id, name: task.name, chatId: task.chatId },
        'Task skipped - chat is busy (agent is processing a message)'
      );
      this.recordOccurrence(task, tick, 'skipped', 'skipped-chat-busy');
      return;
    }

    logger.info({ taskId: task.id, name: task.name }, 'Executing scheduled task');

    // Mark task as running
    this.activeExecutions.set(task.id, task.chatId);
    // Issue #5763: admitted for execution — the ledger now holds this
    // occurrence as `executing`; a terminal record below (or the next start's
    // reconciliation, if this lifetime ends first) resolves it.
    this.recordOccurrence(task, tick, 'executing', 'tick-admitted');
    const commandExecutionGeneration = this.commandStopGeneration;
    // Create drain promise if this is the first running task
    if (!this._drainPromise) {
      this._drainPromise = new Promise<void>((resolve) => {
        this._drainResolve = resolve;
      });
    }

    // Issue #3929: Verify the schedule file still exists before executing.
    // Ownership is registered before this await, so duplicate ticks cannot
    // both pass admission. fs.watch may miss deletion events on Linux and
    // the periodic fullRescan may not have run yet.
    try {
      const currentTask = await this.scheduleManager.get(task.id);
      if (!currentTask) {
        logger.info(
          { taskId: task.id, name: task.name },
          'Task file no longer exists, removing stale cron job'
        );
        this.recordOccurrence(task, tick, 'skipped', 'skipped-schedule-file-removed-before-execution');
        this.cleanupTaskTracking(task);
        this.removeTask(task.id);
        this.resolveDrainIfNeeded();
        return;
      }
    } catch (error) {
      logger.error(
        { err: error, taskId: task.id },
        'Failed to verify schedule file existence, skipping execution'
      );
      this.recordOccurrence(task, tick, 'unknown', 'schedule-file-verification-failed');
      this.cleanupTaskTracking(task);
      this.removeTask(task.id);
      this.resolveDrainIfNeeded();
      return;
    }

    // Issue #4648: elapsed-time anchor for the truthful completion/failure
    // logs below (previously "completed" was logged at routing time, ~0.3s
    // BEFORE the agent even produced its first token).
    const taskStartedAt = Date.now();
    let sourceMessageId: string | undefined;

    try {
      if ((!task.prompt && !task.command) || (task.prompt && task.command)) {
        throw new Error('Schedule task must define exactly one of prompt or command');
      }

      if (task.command) {
        const controller = new AbortController();
        const controllers = this.activeCommandControllers.get(task.id) ?? new Set<AbortController>();
        controllers.add(controller);
        this.activeCommandControllers.set(task.id, controllers);
        try {
          if (commandExecutionGeneration !== this.commandStopGeneration) {
            throw new CommandCancelledError();
          }
          // Issue #5656: informational start notice — best-effort, the
          // command must still execute if the channel is briefly down.
          await this.sendInformationalNotification(task, `⏰ 定时任务「${task.name}」开始执行命令...`, trackDelivery);
          if (controller.signal.aborted || commandExecutionGeneration !== this.commandStopGeneration) {
            throw new CommandCancelledError();
          }
          logger.debug({ taskId: task.id, chatId: task.chatId }, 'Executing scheduled task command');
          const result: CommandExecutionResult = await this.commandRunner(task.command, {
            timeoutMs: task.timeoutMs ?? DEFAULT_TASK_TIMEOUT_MS,
            env: {
            ...process.env,
            DISCLAUDE_SCHEDULE_ID: task.id,
            DISCLAUDE_SCHEDULE_NAME: task.name,
            DISCLAUDE_CHAT_ID: task.chatId,
            },
            signal: controller.signal,
          });
          await this.clearFailureStreak(task.id);
          logger.info({
            taskId: task.id,
            name: task.name,
            chatId: task.chatId,
            elapsedMs: Date.now() - taskStartedAt,
            stdout: result.stdout,
            stderr: result.stderr,
            stdoutTruncated: result.stdoutTruncated,
            stderrTruncated: result.stderrTruncated,
          }, 'Scheduled command completed');
          this.recordOccurrence(task, tick, 'completed', 'command-exit-0', delivery);
          return;
        } finally {
          controllers.delete(controller);
          if (controllers.size === 0) {
            this.activeCommandControllers.delete(task.id);
          }
        }
      }

      // Build wrapped prompt with anti-recursion instructions
      const wrappedPrompt = this.buildScheduledTaskPrompt(task);

      // Issue #3582: Route through InputMessageRouter
      if (!this.inputMessageRouter || !task.chatId || !task.prompt) {
        logger.warn(
          { taskId: task.id, hasRouter: !!this.inputMessageRouter, hasChatId: !!task.chatId },
          'Cannot execute scheduled task: InputMessageRouter not configured or task has no chatId'
        );
        // Issue #5656: informational misconfiguration notice. The neutral
        // skip decision is already made; a channel failure while reporting
        // it must not turn this into a counted task failure in the catch.
        await this.sendInformationalNotification(
          task,
          `⚠️ 定时任务「${task.name}」无法执行: InputMessageRouter 未配置或任务缺少 chatId`,
          trackDelivery,
        );
        this.recordOccurrence(task, tick, 'skipped', 'skipped-router-or-chatid-missing', delivery);
        return;
      }

      const freshSession = task.freshSession ?? (task.clearContext === false ? false : true);
      const skipHistory = task.skipHistory ?? task.clearContext === true;
      if (!freshSession && (skipHistory || task.model || task.harness)) {
        throw new Error('History/model/harness overrides require freshSession:true');
      }
      if ((!freshSession && skipHistory) || (task.clearContext === true && (!freshSession || !skipHistory))) {
        throw new Error('Conflicting schedule context options: skipHistory/clearContext:true require freshSession:true');
      }

      // Send start notification. Issue #5656: this is purely informational
      // and MUST be best-effort — previously a transient channel failure
      // (e.g. a Feishu 500 for one request) fell into the main catch below:
      // the task never routed, the whole run was lost, and it was counted as
      // a consecutive failure toward the chronic alert. No retry (#507):
      // fail once, warn, keep routing without a reply root.
      const startMessageId = await this.sendInformationalNotification(
        task,
        `⏰ 定时任务「${task.name}」开始执行...`,
        trackDelivery,
      );

      {
        const systemMessage: SystemMessage = {
          id: `sched-${task.id}-${randomUUID()}`,
          replyRootId: startMessageId && !isSyntheticMessageId(startMessageId) ? startMessageId : null,
          source: 'system',
          payload: wrappedPrompt,
          chatId: task.chatId,
          trigger: 'scheduled',
          taskName: task.name,
          ...(freshSession ? { agentSession: { id: `execution:${randomUUID()}`, skipHistory, model: task.model, harness: task.harness, releaseAfterTurn: true } } : {}),
          data: {
            taskId: task.id,
            createdBy: task.createdBy,
            model: task.model,
            harness: task.harness,
          },
          createdAt: new Date().toISOString(),
          // Issue #4648: await the agent turn's REAL outcome. The
          // waitForCompletion plumbing (#4063, built for the Loop Runner)
          // makes route() resolve only after the ChatAgent's per-turn
          // promise settles — and reject when the turn dies (startup
          // failure, iterator error). Without it, route() resolved the
          // moment processMessage QUEUED the prompt, so "completed" was
          // logged before the agent did any work and a session that died
          // 9s later was indistinguishable from a healthy run for 38 days.
          // The #3894 timeout above still bounds this wait. Issue #4649
          // (review ②): a timeout is a NEUTRAL outcome (the turn is not
          // cancelled and may still finish — see the TaskTimeoutError
          // branch in the catch); long-running tasks should set timeoutMs.
          waitForCompletion: true,
        };
        sourceMessageId = systemMessage.id;

        logger.debug({ taskId: task.id, chatId: task.chatId }, 'Routing scheduled task via InputMessageRouter');

        // Issue #3894: Timeout protection for InputMessageRouter route.
        // Bounds the caller's wait while retaining pending-turn ownership.
        const timeoutMs = task.timeoutMs ?? DEFAULT_TASK_TIMEOUT_MS;
        let timeoutId: ReturnType<typeof setTimeout> | undefined;
        const timeoutPromise = new Promise<never>((_, reject) => {
          timeoutId = setTimeout(() => reject(new TaskTimeoutError(task.id, timeoutMs)), timeoutMs);
        });
        try {
          const turn = this.inputMessageRouter.route(systemMessage);
          this.pendingAgentTurns.set(task.id, task.chatId);
          // Observe both outcomes without creating an unhandled rejection.
          void turn.then(
            () => { this.pendingAgentTurns.delete(task.id); },
            () => { this.pendingAgentTurns.delete(task.id); },
          );
          await Promise.race([
            turn,
            timeoutPromise,
          ]);
        } finally {
          if (timeoutId !== undefined) {
            clearTimeout(timeoutId);
          }
        }

        // Issue #4648: this log is now written only after the agent turn
        // actually finished (see waitForCompletion above) — the task's real
        // end state, not its routing ack. Issue #4648 residual ⑥: a healthy
        // run breaks the streak via the store/file path when wired.
        await this.clearFailureStreak(task.id);
        logger.info(
          {
            taskId: task.id,
            name: task.name,
            chatId: task.chatId,
            elapsedMs: Date.now() - taskStartedAt,
          },
          'Scheduled task completed (agent turn finished)'
        );
        // Issue #5763: execution outcome only — the delivery of the agent's
        // reply is a separate concern (#5756) and is not recorded here.
        this.recordOccurrence(task, tick, 'completed', 'agent-turn-finished', delivery);
      }

    } catch (error) {
      const cause = routingCause(error);
      const outerMessage = error instanceof Error ? error.message : String(error);
      const causeMessage = cause instanceof Error ? cause.message : String(cause);
      const errorMessage = cause !== error && causeMessage !== outerMessage
        ? `${outerMessage}\n原因: ${causeMessage}` : outerMessage;
      const outcomeContext = {
        taskId: task.id,
        name: task.name,
        chatId: task.chatId,
        elapsedMs: Date.now() - taskStartedAt,
        sourceMessageId,
        ...turnCorrelation(cause),
      };

      if (cause instanceof TurnSupersededError) {
        // Issue #4649 (review ①): a newer message (typically a user reply
        // landing mid-turn in the same chat) superseded this turn's
        // completion promise. That is normal concurrency in an active chat,
        // not a task failure — the chat is demonstrably alive and the newer
        // message's turn runs in this turn's place:
        // - no ❌ notification (previously every interjection in a group
        //   chat spammed one, plus a false consecutive-failure count),
        // - streak deliberately untouched: a superseded run is neither
        //   evidence of health (resetting would mask real failures) nor of
        //   breakage,
        // - session cleanup belongs to the handler after its turn settles;
        //   never reset a user's agent in response to this wait outcome.
        //
        // Issue #4649 (review ③) note: with per-message turn completions an
        // ordinary interjection no longer produces this error at all (each
        // awaiter now gets its own turn's real outcome — see
        // ChatAgent.createTurnCompletion). The remaining producer is the
        // same-messageId re-push guard (empty-turn replay), which is exactly
        // the neutral shape this branch describes.
        logger.info(
          outcomeContext,
          'Scheduled task turn superseded by a newer message (neutral — not counted as failure)',
        );
        this.recordOccurrence(task, tick, 'unknown', 'turn-superseded-by-newer-message', delivery);
        return;
      }

      if (cause instanceof CommandCancelledError) {
        logger.info(outcomeContext, 'Scheduled command cancelled during scheduler shutdown (neutral)');
        this.recordOccurrence(task, tick, 'skipped', 'cancelled-during-scheduler-shutdown', delivery);
        return;
      }

      if (cause instanceof TaskTimeoutError) {
        // Issue #4649 (review ②): this timeout bounds the WAIT — the agent
        // is not cancelled (#4648 wording), so the outcome is UNKNOWN: the
        // turn may still complete successfully after the bound. Counting it
        // as failure made every legitimately-long task a guaranteed ❌ and,
        // past the alert threshold, a false chronic-failure alarm. So:
        // - streak untouched (a slow task must neither mask real failures
        //   nor fake them); actual provider errors remain countable,
        // - the handler retains its session until the actual turn settles;
        //   this wait timeout must not dispose a turn that may still run,
        // - the notification keeps the honest wording and teaches the knob.
        logger.warn(
          { ...outcomeContext, timeoutMs: cause.timeoutMs },
          'Scheduled task timed out waiting for the agent turn (turn not cancelled, outcome unknown — not counted as failure)',
        );
        // Issue #4648 residual ⑧: channel I/O inside a catch must not throw —
        // a Feishu send failing here would replace the handled timeout and
        // reject executeTask past the fire-and-forget cron onTick (unhandled
        // rejection). The notification is best-effort.
        // Issue #5763: the wait timed out, so the outcome is `unknown` (the
        // turn may still finish); whether the ⏱️ notice reached the channel is
        // recorded separately as `delivery`.
        try {
          await this.callbacks.sendMessage(
            task.chatId,
            `⏱️ 定时任务「${task.name}」执行超时 (${formatTimeout(cause.timeoutMs)})，已停止等待` +
              '（agent 轮次可能仍在后台继续）。若该任务确需更长运行时间，请在 SCHEDULE.md 设置 timeoutMs。',
          );
          trackDelivery(true);
        } catch (notifyErr) {
          trackDelivery(false);
          logger.warn(
            { err: notifyErr, taskId: task.id, chatId: task.chatId },
            'Failed to send timeout notification for scheduled task',
          );
        }
        this.recordOccurrence(task, tick, 'unknown', 'wait-timeout-turn-not-cancelled', delivery);
        return;
      }

      // Issue #4648: track consecutive failures per task. With
      // waitForCompletion the turn's real outcome now lands here — including
      // the "Iterator error"-class deaths that previously surfaced as an
      // instant "completed" — so a failing streak is finally countable.
      // Issue #4648 residual ⑥: via the injected store the streak also
      // survives restarts, so a crash loop still crosses the threshold.
      const consecutiveFailures = await this.recordTaskFailure(task.id);
      const failureContext = {
        ...outcomeContext,
        consecutiveFailures,
      };
      logger.error(
        { err: error, providerCause: causeMessage, ...failureContext },
        'Scheduled task failed (agent turn ended with an error)'
      );
      if (consecutiveFailures >= CONSECUTIVE_FAILURE_ALERT_THRESHOLD) {
        // Issue #4648: dedicated alertable marker — a task failing this many
        // runs in a row is chronic (bad chatId, broken prompt environment,
        // persistent upstream errors) and deserves to stand out in log
        // search beyond the per-run failure stream.
        logger.error(
          { ...failureContext, scheduleConsecutiveFailures: consecutiveFailures },
          `Scheduled task has failed ${consecutiveFailures} consecutive runs — ` +
            'check its chatId / agent health (Issue #4648 alert)'
        );
      }

      // The handler owns isolated-agent cleanup. Never reset the user's live
      // chat here, including when a scheduled turn fails before startup.

      // Timeout notifications are handled in the TaskTimeoutError branch
      // above (Issue #4649 review ②: timeout is an unknown outcome, not a
      // failure); only real turn errors reach this ❌.
      //
      // Issue #4648 residual ⑧: channel I/O inside a catch must not throw —
      // a Feishu send failing here (WS reconnect window, bad chatId) would
      // replace the already-handled failure and reject executeTask past the
      // fire-and-forget cron onTick, i.e. an unhandled rejection. The
      // failure itself is fully logged above; the notification is
      // best-effort.
      //
      // Issue #5763: execution outcome (`failed`) and whether the ❌ notice
      // reached the channel (`delivery`) are recorded as separate facts.
      try {
        await this.callbacks.sendMessage(
          task.chatId,
          `❌ 定时任务「${task.name}」执行失败: ${errorMessage}${
            outcomeContext.sourceMessageId ? `\n请求: ${outcomeContext.sourceMessageId}` : ''
            }${outcomeContext.runId ? `\nrunId: ${outcomeContext.runId}` : ''
            }${outcomeContext.traceId ? `\ntraceId: ${outcomeContext.traceId}` : ''}`
        );
        trackDelivery(true);
      } catch (notifyErr) {
        trackDelivery(false);
        logger.warn(
          { err: notifyErr, taskId: task.id, chatId: task.chatId },
          'Failed to send failure notification for scheduled task',
        );
      }
      this.recordOccurrence(task, tick, 'failed', 'agent-turn-ended-with-error', delivery);
    } finally {
      // Always remove from running tasks
      this.cleanupTaskTracking(task);

      // Resolve drain promise when all tasks have completed
      this.resolveDrainIfNeeded();

      // Issue #869: Record execution for cooldown period
      if (task.cooldownPeriod && this.cooldownManager) {
        await this.cooldownManager.recordExecution(task.id, task.cooldownPeriod);
        logger.debug({ taskId: task.id, cooldownPeriod: task.cooldownPeriod }, 'Recorded task execution for cooldown');
      }
    }
  }

  /**
   * Get all active jobs.
   */
  getActiveJobs(): ActiveJob[] {
    return Array.from(this.activeJobs.values());
  }

  /**
   * Check if scheduler is running.
   */
  isRunning(): boolean {
    return this.running;
  }

  /**
   * Check if a task is currently being executed.
   *
   * @param taskId - Task ID to check
   * @returns true if the task is currently running
   */
  isTaskRunning(taskId: string): boolean {
    return this.activeExecutions.has(taskId);
  }

  /**
   * Check if any scheduled task is currently being executed.
   * Used to prevent recursive schedule creation.
   *
   * @returns true if any scheduled task is currently running
   */
  isAnyTaskRunning(): boolean {
    return this.activeExecutions.size > 0;
  }

  /**
   * Get the IDs of all currently running tasks.
   *
   * @returns Array of running task IDs
   */
  getRunningTaskIds(): string[] {
    return Array.from(this.activeExecutions.keys());
  }

  /**
   * Get cooldown status for a task.
   *
   * @param taskId - Task ID to check
   * @param cooldownPeriod - Cooldown period in milliseconds
   * @returns Cooldown status or null if not applicable
   */
  async getCooldownStatus(taskId: string, cooldownPeriod?: number): Promise<{
    isInCooldown: boolean;
    lastExecutionTime: Date | null;
    cooldownEndsAt: Date | null;
    remainingMs: number;
  } | null> {
    if (!this.cooldownManager) { return null; }
    return await this.cooldownManager.getCooldownStatus(taskId, cooldownPeriod);
  }

  /**
   * Clear cooldown for a task (for debugging).
   *
   * @param taskId - Task ID to clear cooldown for
   * @returns true if cooldown was cleared, false otherwise
   */
  async clearCooldown(taskId: string): Promise<boolean> {
    if (!this.cooldownManager) { return false; }
    return await this.cooldownManager.clearCooldown(taskId);
  }

}

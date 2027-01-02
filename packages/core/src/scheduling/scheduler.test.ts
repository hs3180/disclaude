/**
 * Tests for Scheduler.
 *
 * Verifies cron-based task execution via InputMessageRouter,
 * cooldown handling, concurrency policy, and lifecycle management.
 *
 * Issue #1617: Phase 2 - scheduling module test coverage.
 * Issue #3901: All tests use InputMessageRouter.
 */

import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from 'vitest';
import { CronJob } from 'cron';
import * as fsPromises from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import {
  Scheduler,
  CommandCancelledError,
  TaskTimeoutError,
  defaultCommandRunner,
  type SchedulerCallbacks,
  type CommandRunner,
} from './scheduler.js';
import { TurnSupersededError } from '../messaging/turn-superseded-error.js';
import { TaskFailureStore } from './task-failure-store.js';
import { FixedTextDeliveryStore } from './fixed-text-delivery-store.js';
import { OccurrenceStore } from './occurrence-store.js';
import { classifyOccurrence } from './schedule-occurrence.js';
import type { ScheduleManager } from './schedule-manager.js';
import type { ScheduledTask } from './scheduled-task.js';
import type { CooldownManager } from './cooldown-manager.js';
import { MessageRouter, MessageRoutingError } from '../messaging/message-router.js';
import type { SystemMessage } from '../types/message.js';

/**
 * Create a mock InputMessageRouter for use in Scheduler tests.
 * Uses `as unknown as MessageRouter` because MessageRouter is a concrete class
 * with private fields (handler, log) that cannot be satisfied by a plain object.
 */
function createMockRouter() {
  return {
    route: vi.fn().mockResolvedValue(undefined),
  } as unknown as MessageRouter;
}

/** Type for accessing mock route call assertions (MessageRouter cast loses mock type info) */
type MockRouter = { route: Mock<(message: SystemMessage) => Promise<void>> };

function createTask(overrides: Partial<ScheduledTask> = {}): ScheduledTask {
  return {
    id: 'task-1',
    name: 'Test Task',
    cron: '* * * * *', // every minute
    prompt: 'Run tests',
    chatId: 'oc_test',
    enabled: true,
    createdAt: '2026-01-01T00:00:00Z',
    ...overrides,
  };
}

/**
 * Issue #4218 part 2: job factory for deterministic tests. Creates a real
 * CronJob with `start: false` — cron expressions are still validated (the
 * constructor throws on invalid), but NO real OS timer is scheduled, so no
 * `setTimeout` leaks across tests. Tests drive execution manually via
 * `job.fireOnTick()` (as they already do). Production is unaffected (no
 * factory = real, auto-started CronJob).
 */
const testJobFactory = (
  cron: string,
  onTick: () => void,
  timezone: string,
) => new CronJob(cron, onTick, null, false, timezone);

/**
 * Issue #4394 (part 3): deterministic event-loop drain, replacing fixed
 * `await new Promise(r => setTimeout(r, N))` wall-clock waits.
 *
 * Why this is safe for the "tick should have been SKIPPED" assertions below:
 * `executeTask` makes every skip decision (task-already-running,
 * same-chatId ownership, isChatBusy) SYNCHRONOUSLY, before its first `await`
 * (`scheduleManager.get`, whose mock resolves on the microtask queue), and the
 * route mock also resolves on the microtask queue. A few `setImmediate`
 * (macrotask) boundaries therefore let all pending microtasks settle —
 * including any `route` call from a tick that was NOT skipped. So after this
 * resolves, a regression that routes a meant-to-be-skipped tick is already
 * observable (the assertion fails), with no fixed ms wait and no load sensitivity.
 * For assertions that expect a route to LAND, prefer `vi.waitFor` instead.
 */
const flushPending = async (rounds = 4) => {
  for (let i = 0; i < rounds; i++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
};

/**
 * Issue #4648 residual ⑧ / #5656: executeTask runs fire-and-forget from the
 * cron onTick, so any rejection escaping it becomes an unhandledRejection.
 * Assert a run completes without surfacing one.
 */
async function expectNoUnhandledRejection(run: () => Promise<void>): Promise<void> {
  const unhandled: unknown[] = [];
  const onUnhandled = (err: unknown) => unhandled.push(err);
  process.on('unhandledRejection', onUnhandled);
  try {
    await run();
    // Give an escaped rejection a few macrotask turns to surface.
    await flushPending(6);
    expect(unhandled).toEqual([]);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
}

describe('Scheduler', () => {
  let mockScheduleManager: ScheduleManager;
  let mockCallbacks: SchedulerCallbacks;
  let mockRouter: MessageRouter;
  /** Typed view of mockRouter for assertion access (mock.calls etc.) */
  let mockRouterAsMock: MockRouter;
  let scheduler: Scheduler;

  beforeEach(() => {
    mockScheduleManager = {
      listEnabled: vi.fn().mockResolvedValue([]),
      listAll: vi.fn().mockResolvedValue([]),
      // Issue #3929: Default get() returns a dummy task so stale-file detection
      // does not skip execution in existing tests. Override per-test when needed.
      get: vi.fn().mockResolvedValue(createTask()),
      listByChatId: vi.fn().mockResolvedValue([]),
      getFileScanner: vi.fn(),
    } as unknown as ScheduleManager;

    mockCallbacks = {
      sendMessage: vi.fn().mockResolvedValue(undefined),
      resetAgent: vi.fn(),
    };

    mockRouter = createMockRouter();
    mockRouterAsMock = mockRouter as unknown as MockRouter;

    scheduler = new Scheduler({
      scheduleManager: mockScheduleManager,
      callbacks: mockCallbacks,
      inputMessageRouter: mockRouter,
      jobFactory: testJobFactory,
    });
  });

  // Issue #4394 (part 2): "有 start 必有 stop" — several tests below call
  // `scheduler.start()` but not every path stops before the test ends. Stop()
  // is idempotent (the "stop without starting" test above resolves undefined),
  // so a defensive afterEach teardown guarantees no started scheduler leaks
  // across tests even when a test forgets to stop. testJobFactory (#4218)
  // already avoids real CronJob timers, but this closes the hygiene gap for any
  // future start()-side-effect (watchers, drains) without changing behavior.
  //
  // stop(0) skips the graceful drain deliberately: three tests below leave an
  // intentionally never-completing task (`new Promise(() => {})`) on this shared
  // scheduler, and the default 5000ms drain would block the full timeout on each
  // during cleanup (~15s added, 18s vs 3s for the file). Drain semantics are
  // already asserted by those tests' own explicit `stop()` calls, so cleanup
  // only needs to stop timers + clear state — keeping it instant.
  afterEach(async () => {
    await scheduler.stop(0).catch(() => {
      /* defensive teardown — never fail a test from cleanup */
    });
  });

  describe('constructor', () => {
    it('should create scheduler with required options', () => {
      expect(scheduler).toBeInstanceOf(Scheduler);
      expect(scheduler.isRunning()).toBe(false);
    });

    it('should accept optional cooldownManager', () => {
      const mockCooldownManager = {
        isInCooldown: vi.fn().mockResolvedValue(false),
        recordExecution: vi.fn().mockResolvedValue(undefined),
        getCooldownStatus: vi.fn().mockResolvedValue(null),
        clearCooldown: vi.fn().mockResolvedValue(true),
      } as unknown as CooldownManager;

      const s = new Scheduler({
        scheduleManager: mockScheduleManager,
        callbacks: mockCallbacks,
        cooldownManager: mockCooldownManager,
        inputMessageRouter: mockRouter,
        jobFactory: testJobFactory,
      });

      expect(s).toBeInstanceOf(Scheduler);
    });
  });

  describe('direct command execution (Issue #4798)', () => {
    it('passes the live managed channel endpoint to a real child process on every tick', async () => {
      const outputDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'scheduler-managed-env-'));
      const output = path.join(outputDir, 'child.json');
      const scheduler = new Scheduler({
        scheduleManager: mockScheduleManager, callbacks: mockCallbacks,
        inputMessageRouter: mockRouter, commandRunner: defaultCommandRunner, jobFactory: testJobFactory,
      });
      const task = createTask({ id: 'managed-env', prompt: undefined, command: `node -e "require('fs').writeFileSync('${output}', JSON.stringify({url:process.env.DISCLAUDE_API_BASE_URL,token:process.env.DISCLAUDE_API_TOKEN||null}))"` });
      const previousUrl = process.env.DISCLAUDE_API_BASE_URL;
      const previousToken = process.env.DISCLAUDE_API_TOKEN;
      try {
        process.env.DISCLAUDE_API_BASE_URL = 'http://127.0.0.1:43123';
        process.env.DISCLAUDE_API_TOKEN = 'managed-token';
        scheduler.addTask(task);
        void scheduler.getActiveJobs()[0].job.fireOnTick();
        await vi.waitFor(async () => expect(JSON.parse(await fsPromises.readFile(output, 'utf8'))).toEqual({ url: 'http://127.0.0.1:43123', token: 'managed-token' }));
        process.env.DISCLAUDE_API_BASE_URL = 'http://127.0.0.1:43124';
        delete process.env.DISCLAUDE_API_TOKEN;
        void scheduler.getActiveJobs()[0].job.fireOnTick();
        await vi.waitFor(async () => expect(JSON.parse(await fsPromises.readFile(output, 'utf8'))).toEqual({ url: 'http://127.0.0.1:43124', token: null }));
      } finally {
        await scheduler.stop(0);
        if (previousUrl === undefined) { delete process.env.DISCLAUDE_API_BASE_URL; } else { process.env.DISCLAUDE_API_BASE_URL = previousUrl; }
        if (previousToken === undefined) { delete process.env.DISCLAUDE_API_TOKEN; } else { process.env.DISCLAUDE_API_TOKEN = previousToken; }
        await fsPromises.rm(outputDir, { recursive: true, force: true });
      }
    });

    it('reads current environment per tick, overrides task identity, and leaves the parent unchanged', async () => {
      const commandRunner = vi.fn<CommandRunner>().mockResolvedValue({
        stdout: '', stderr: '', stdoutTruncated: false, stderrTruncated: false,
      });
      const commandScheduler = new Scheduler({
        scheduleManager: mockScheduleManager, callbacks: mockCallbacks,
        inputMessageRouter: mockRouter, commandRunner, jobFactory: testJobFactory,
      });
      const task = createTask({ id: 'env-boundary', name: 'name with spaces; $HOME', prompt: undefined, command: 'echo ok' });
      const keys = ['DISCLAUDE_API_BASE_URL', 'DISCLAUDE_API_TOKEN', 'DISCLAUDE_SCHEDULE_ID', 'DISCLAUDE_SCHEDULE_NAME', 'DISCLAUDE_CHAT_ID'];
      const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
      try {
        for (const key of keys) { process.env[key] = 'stale-parent'; }
        process.env.DISCLAUDE_API_BASE_URL = 'http://127.0.0.1:43123';
        process.env.DISCLAUDE_API_TOKEN = 'test-token with spaces=$value';
        commandScheduler.addTask(task);
        void commandScheduler.getActiveJobs()[0].job.fireOnTick();
        await vi.waitFor(() => expect(commandRunner).toHaveBeenCalledTimes(1));
        await vi.waitFor(() => expect(commandScheduler.isTaskRunning(task.id)).toBe(false));
        const first = commandRunner.mock.calls[0][1].env;
        expect(first).toMatchObject({
          DISCLAUDE_API_BASE_URL: 'http://127.0.0.1:43123',
          DISCLAUDE_API_TOKEN: 'test-token with spaces=$value',
          DISCLAUDE_SCHEDULE_ID: task.id, DISCLAUDE_SCHEDULE_NAME: task.name, DISCLAUDE_CHAT_ID: task.chatId,
          PATH: process.env.PATH,
        });
        expect(process.env.DISCLAUDE_CHAT_ID).toBe('stale-parent');
        expect(process.env.DISCLAUDE_SCHEDULE_ID).toBe('stale-parent');
        process.env.DISCLAUDE_API_BASE_URL = 'http://127.0.0.1:43124';
        delete process.env.DISCLAUDE_API_TOKEN;
        void commandScheduler.getActiveJobs()[0].job.fireOnTick();
        await vi.waitFor(() => expect(commandRunner).toHaveBeenCalledTimes(2));
        const second = commandRunner.mock.calls[1][1].env;
        expect(second.DISCLAUDE_API_BASE_URL).toBe('http://127.0.0.1:43124');
        expect(second).not.toHaveProperty('DISCLAUDE_API_TOKEN');
        expect(first.DISCLAUDE_API_BASE_URL).toBe('http://127.0.0.1:43123');
        expect(first.DISCLAUDE_API_TOKEN).toBe('test-token with spaces=$value');
        expect(mockRouterAsMock.route).not.toHaveBeenCalled();
      } finally {
        await commandScheduler.stop(0);
        for (const [key, value] of Object.entries(previous)) {
          if (value === undefined) { delete process.env[key]; } else { process.env[key] = value; }
        }
      }
    });

    it('should execute a command without routing through the agent', async () => {
      const commandRunner = vi.fn<CommandRunner>().mockResolvedValue({
        stdout: 'ok\n',
        stderr: '',
        stdoutTruncated: false,
        stderrTruncated: false,
      });
      const commandScheduler = new Scheduler({
        scheduleManager: mockScheduleManager,
        callbacks: mockCallbacks,
        inputMessageRouter: mockRouter,
        commandRunner,
        jobFactory: testJobFactory,
      });
      const task = createTask({ id: 'command-1', prompt: undefined, command: 'echo ok' });
      commandScheduler.addTask(task);

      void commandScheduler.getActiveJobs()[0].job.fireOnTick();
      await vi.waitFor(() => expect(commandRunner).toHaveBeenCalledTimes(1));

      expect(commandRunner).toHaveBeenCalledWith('echo ok', expect.objectContaining({
        timeoutMs: expect.any(Number),
        signal: expect.any(AbortSignal),
        env: expect.objectContaining({
          DISCLAUDE_SCHEDULE_ID: 'command-1',
          DISCLAUDE_CHAT_ID: 'oc_test',
        }),
      }));
      expect(mockRouterAsMock.route).not.toHaveBeenCalled();
      await commandScheduler.stop(0);
    });

    it('should report a command failure and clean up running state', async () => {
      const commandRunner = vi.fn<CommandRunner>().mockRejectedValue(new Error('exit 2'));
      const commandScheduler = new Scheduler({
        scheduleManager: mockScheduleManager,
        callbacks: mockCallbacks,
        commandRunner,
        jobFactory: testJobFactory,
      });
      commandScheduler.addTask(createTask({ id: 'command-fail', prompt: undefined, command: 'exit 2' }));

      void commandScheduler.getActiveJobs()[0].job.fireOnTick();
      await vi.waitFor(() => expect(commandRunner).toHaveBeenCalledTimes(1));
      await vi.waitFor(() => expect(commandScheduler.isTaskRunning('command-fail')).toBe(false));
      expect(mockCallbacks.sendMessage).toHaveBeenCalledWith('oc_test', expect.stringContaining('执行失败'));
      await commandScheduler.stop(0);
    });

    it('should cancel an active command during scheduler shutdown without reporting failure', async () => {
      const commandRunner = vi.fn<CommandRunner>((_command, options) => new Promise((_resolve, reject) => {
        options.signal.addEventListener('abort', () => reject(new CommandCancelledError()), { once: true });
      }));
      const commandScheduler = new Scheduler({
        scheduleManager: mockScheduleManager,
        callbacks: mockCallbacks,
        commandRunner,
        jobFactory: testJobFactory,
      });
      commandScheduler.addTask(createTask({ id: 'command-cancel', prompt: undefined, command: 'sleep 30' }));

      void commandScheduler.getActiveJobs()[0].job.fireOnTick();
      await vi.waitFor(() => expect(commandRunner).toHaveBeenCalledOnce());
      await commandScheduler.stop();

      expect(commandRunner.mock.calls[0][1].signal.aborted).toBe(true);
      expect(commandScheduler.isTaskRunning('command-cancel')).toBe(false);
      expect(mockCallbacks.sendMessage).not.toHaveBeenCalledWith(
        'oc_test',
        expect.stringContaining('执行失败'),
      );
    });

    it('does not spawn when stopped while the start notification is pending', async () => {
      let releaseNotification!: () => void;
      const notification = new Promise<void>((resolve) => { releaseNotification = resolve; });
      const callbacks = { ...mockCallbacks, sendMessage: vi.fn().mockReturnValue(notification) };
      const commandRunner = vi.fn<CommandRunner>();
      const commandScheduler = new Scheduler({
        scheduleManager: mockScheduleManager,
        callbacks,
        commandRunner,
        jobFactory: testJobFactory,
      });
      commandScheduler.addTask(createTask({ id: 'command-pre-spawn-stop', prompt: undefined, command: 'echo no' }));

      void commandScheduler.getActiveJobs()[0].job.fireOnTick();
      await vi.waitFor(() => expect(callbacks.sendMessage).toHaveBeenCalledOnce());
      await commandScheduler.stop(0);
      releaseNotification();
      await vi.waitFor(() => expect(commandScheduler.isTaskRunning('command-pre-spawn-stop')).toBe(false));

      expect(commandRunner).not.toHaveBeenCalled();
      expect(callbacks.sendMessage).not.toHaveBeenCalledWith(
        'oc_test',
        expect.stringContaining('执行失败'),
      );
    });

    it('cancels admitted commands in different chats and skips a duplicate tick', async () => {
      const commandRunner = vi.fn<CommandRunner>((_command, options) => new Promise((_resolve, reject) => {
        options.signal.addEventListener('abort', () => reject(new CommandCancelledError()), { once: true });
      }));
      const commandScheduler = new Scheduler({
        scheduleManager: mockScheduleManager,
        callbacks: mockCallbacks,
        commandRunner,
        jobFactory: testJobFactory,
      });
      commandScheduler.addTask(createTask({
        id: 'command-concurrent-stop',
        prompt: undefined,
        command: 'sleep 30',
      }));
      commandScheduler.addTask(createTask({
        id: 'command-other-chat',
        chatId: 'oc_other',
        prompt: undefined,
        command: 'sleep 30',
      }));

      const jobs = commandScheduler.getActiveJobs();
      void jobs[0].job.fireOnTick();
      void jobs[0].job.fireOnTick();
      void jobs[1].job.fireOnTick();
      await vi.waitFor(() => expect(commandRunner).toHaveBeenCalledTimes(2));
      const signals = commandRunner.mock.calls.map((call) => call[1].signal);
      await commandScheduler.stop();

      expect(signals).toHaveLength(2);
      expect(signals.every((signal) => signal.aborted)).toBe(true);
      expect(commandScheduler.isTaskRunning('command-concurrent-stop')).toBe(false);
      expect(commandScheduler.isTaskRunning('command-other-chat')).toBe(false);
    });
  });

  describe('start / stop', () => {
    it('should start scheduler and load enabled tasks', async () => {
      const task = createTask();
      vi.mocked(mockScheduleManager.listEnabled).mockResolvedValue([task]);

      await scheduler.start();

      expect(scheduler.isRunning()).toBe(true);
      expect(mockScheduleManager.listEnabled).toHaveBeenCalledTimes(1);
      expect(scheduler.getActiveJobs()).toHaveLength(1);
    });

    it('should not start if already running', async () => {
      const task = createTask();
      vi.mocked(mockScheduleManager.listEnabled).mockResolvedValue([task]);

      await scheduler.start();
      await scheduler.start(); // second start

      expect(mockScheduleManager.listEnabled).toHaveBeenCalledTimes(1);
    });

    it('should stop scheduler and clear all jobs', async () => {
      const task = createTask();
      vi.mocked(mockScheduleManager.listEnabled).mockResolvedValue([task]);

      await scheduler.start();
      expect(scheduler.getActiveJobs()).toHaveLength(1);

      await scheduler.stop();

      expect(scheduler.isRunning()).toBe(false);
      expect(scheduler.getActiveJobs()).toHaveLength(0);
    });

    it('should handle stop when not running', async () => {
      await expect(scheduler.stop()).resolves.toBeUndefined();
    });

    it('should not schedule disabled tasks on start', async () => {
      const disabledTask = createTask({ enabled: false });
      vi.mocked(mockScheduleManager.listEnabled).mockResolvedValue([disabledTask]);

      await scheduler.start();

      expect(scheduler.getActiveJobs()).toHaveLength(0);
    });

    it('should handle invalid cron expressions gracefully on start', async () => {
      const badTask = createTask({ cron: 'invalid-cron' });
      vi.mocked(mockScheduleManager.listEnabled).mockResolvedValue([badTask]);

      // Should not throw
      await scheduler.start();

      // The task should not be scheduled (CronJob would throw)
      expect(scheduler.getActiveJobs()).toHaveLength(0);
    });

    it('should wait for running tasks to complete on stop (Issue #3415)', async () => {
      const task = createTask({ id: 'graceful-stop-1' });
      scheduler.addTask(task);

      // Start a task execution the test resolves on demand. Issue #4394
      // (part 25): this used to be a real 200ms wall-clock setTimeout, making
      // the drain wait load-sensitive on a busy CI host. A deferred promise
      // keeps exactly the semantics the test asserts — task still running
      // while stop() pends, stop() resolves once the task completes — with
      // the test controlling the completion instant and zero real timers.
      let finishExecution!: () => void;
      mockRouterAsMock.route.mockImplementationOnce(
        () => new Promise<void>(resolve => { finishExecution = resolve; }),
      );

      // Fire the cron job to start execution
      const jobs = scheduler.getActiveJobs();
      void jobs[0].job.fireOnTick();

      // Wait for execution to start. Waiting on the route CALL (not just
      // isTaskRunning) is what synchronizes `finishExecution` being assigned:
      // executeTask marks the task running before its first await, then only
      // reaches route() after the get/sendMessage microtasks settle.
      await vi.waitFor(() => {
        expect(scheduler.isTaskRunning('graceful-stop-1')).toBe(true);
        expect(mockRouterAsMock.route).toHaveBeenCalledTimes(1);
      }, { timeout: 1000 });

      // Stop should wait for the running task to complete
      const stopPromise = scheduler.stop(2000);

      // Task should still be tracked as running immediately after stop() call
      expect(scheduler.isRunning()).toBe(false);
      expect(scheduler.getActiveJobs()).toHaveLength(0);

      // Let the in-flight execution complete; stop() should then resolve
      // without hitting its 2000ms grace timeout.
      finishExecution();
      await stopPromise;

      // Running task should be cleared after completion
      expect(scheduler.isTaskRunning('graceful-stop-1')).toBe(false);
    });

    it('should timeout waiting for running tasks if they exceed shutdown timeout (Issue #3415)', async () => {
      const task = createTask({ id: 'timeout-stop-1' });
      scheduler.addTask(task);

      // Start a task that never completes
      mockRouterAsMock.route.mockReturnValueOnce(new Promise(() => {}));

      const jobs = scheduler.getActiveJobs();
      void jobs[0].job.fireOnTick();

      await vi.waitFor(() => {
        expect(scheduler.isTaskRunning('timeout-stop-1')).toBe(true);
      }, { timeout: 1000 });

      // Stop with a very short timeout (50ms)
      const start = Date.now();
      await scheduler.stop(50);
      const elapsed = Date.now() - start;

      // Should have waited approximately 50ms before giving up
      expect(elapsed).toBeGreaterThanOrEqual(40);
      expect(elapsed).toBeLessThan(500); // generous upper bound
    });

    it('should skip waiting when no tasks are running (Issue #3415)', async () => {
      const task = createTask({ id: 'quick-stop-1' });
      scheduler.addTask(task);

      // No task is running, stop should complete immediately
      const start = Date.now();
      await scheduler.stop();
      const elapsed = Date.now() - start;

      expect(elapsed).toBeLessThan(100); // should be near-instant
      expect(scheduler.isRunning()).toBe(false);
    });

    it('should skip waiting when timeout is 0 (Issue #3415)', async () => {
      const task = createTask({ id: 'instant-stop-1' });
      scheduler.addTask(task);

      // Start a task that never completes
      mockRouterAsMock.route.mockReturnValueOnce(new Promise(() => {}));
      const jobs = scheduler.getActiveJobs();
      void jobs[0].job.fireOnTick();

      await vi.waitFor(() => {
        expect(scheduler.isTaskRunning('instant-stop-1')).toBe(true);
      }, { timeout: 1000 });

      // Stop with timeout 0 — should skip waiting
      const start = Date.now();
      await scheduler.stop(0);
      const elapsed = Date.now() - start;

      expect(elapsed).toBeLessThan(50); // should be near-instant
    });
  });

  describe('addTask / removeTask', () => {
    it('should add an enabled task and create a cron job', () => {
      const task = createTask();
      scheduler.addTask(task);

      expect(scheduler.getActiveJobs()).toHaveLength(1);
      expect(scheduler.getActiveJobs()[0].taskId).toBe('task-1');
    });

    it('should not add a disabled task', () => {
      const task = createTask({ enabled: false });
      scheduler.addTask(task);

      expect(scheduler.getActiveJobs()).toHaveLength(0);
    });

    it('should replace existing task when adding with same ID', () => {
      const task1 = createTask({ id: 'task-1', cron: '* * * * *' });
      const task2 = createTask({ id: 'task-1', cron: '0 * * * *' });

      scheduler.addTask(task1);
      scheduler.addTask(task2);

      expect(scheduler.getActiveJobs()).toHaveLength(1);
    });

    it('should remove an existing task', () => {
      const task = createTask();
      scheduler.addTask(task);
      expect(scheduler.getActiveJobs()).toHaveLength(1);

      scheduler.removeTask('task-1');

      expect(scheduler.getActiveJobs()).toHaveLength(0);
    });

    it('should handle removing non-existent task gracefully', () => {
      expect(() => scheduler.removeTask('nonexistent')).not.toThrow();
    });

    it('should handle invalid cron expression gracefully', () => {
      const task = createTask({ cron: 'bad cron' });

      expect(() => scheduler.addTask(task)).not.toThrow();
      expect(scheduler.getActiveJobs()).toHaveLength(0);
    });

    it('reports an invalid cron once until the task loads with valid configuration', () => {
      const badTask = createTask({ cron: 'private-invalid-cron' });
      scheduler.addTask(badTask);
      scheduler.addTask(badTask);

      expect(mockCallbacks.sendMessage).toHaveBeenCalledTimes(1);
      expect(mockCallbacks.sendMessage).toHaveBeenCalledWith(
        badTask.chatId,
        expect.stringContaining('请检查 SCHEDULE.md'),
      );
      expect(JSON.stringify(vi.mocked(mockCallbacks.sendMessage).mock.calls)).not.toContain('private-invalid-cron');

      scheduler.addTask(createTask({ id: badTask.id, cron: '* * * * *' }));
      scheduler.addTask(badTask);

      expect(mockCallbacks.sendMessage).toHaveBeenCalledTimes(2);
    });
  });

  describe('running task tracking', () => {
    it('should report no running tasks initially', () => {
      expect(scheduler.isAnyTaskRunning()).toBe(false);
      expect(scheduler.isTaskRunning('task-1')).toBe(false);
      expect(scheduler.getRunningTaskIds()).toEqual([]);
    });
  });

  describe('cooldown status', () => {
    it('should return null when no cooldown manager', async () => {
      const status = await scheduler.getCooldownStatus('task-1', 60000);
      expect(status).toBeNull();
    });

    it('should return false when clearing cooldown without manager', async () => {
      const result = await scheduler.clearCooldown('task-1');
      expect(result).toBe(false);
    });

    it('should delegate to cooldown manager when available', async () => {
      const mockCooldownManager = {
        isInCooldown: vi.fn().mockResolvedValue(false),
        recordExecution: vi.fn().mockResolvedValue(undefined),
        getCooldownStatus: vi.fn().mockResolvedValue({
          isInCooldown: false,
          lastExecutionTime: new Date(),
          cooldownEndsAt: null,
          remainingMs: 0,
        }),
        clearCooldown: vi.fn().mockResolvedValue(true),
      } as unknown as CooldownManager;

      const s = new Scheduler({
        scheduleManager: mockScheduleManager,
        callbacks: mockCallbacks,
        cooldownManager: mockCooldownManager,
        inputMessageRouter: mockRouter,
        jobFactory: testJobFactory,
      });

      const status = await s.getCooldownStatus('task-1', 60000);
      expect(status).toBeDefined();
      expect(status!.isInCooldown).toBe(false);
      expect(mockCooldownManager.getCooldownStatus).toHaveBeenCalledWith('task-1', 60000);

      const cleared = await s.clearCooldown('task-1');
      expect(cleared).toBe(true);
      expect(mockCooldownManager.clearCooldown).toHaveBeenCalledWith('task-1');
    });
  });

  describe('getActiveJobs', () => {
    it('should return empty array when no jobs are active', () => {
      expect(scheduler.getActiveJobs()).toEqual([]);
    });

    it('should return active jobs with task data', () => {
      const task = createTask({ id: 't1', name: 'Job 1' });
      scheduler.addTask(task);

      const jobs = scheduler.getActiveJobs();
      expect(jobs).toHaveLength(1);
      expect(jobs[0].taskId).toBe('t1');
      expect(jobs[0].task.name).toBe('Job 1');
      expect(jobs[0].job).toBeDefined();
    });
  });

  describe('jobFactory (Issue #4218: DI for deterministic tests)', () => {
    it('uses the injected factory instead of a real CronJob (no OS timer)', async () => {
      const created: Array<{ cron: string; onTick: () => void | Promise<void>; timezone: string }> = [];
      const stop = vi.fn();
      const fireOnTick = vi.fn();
      const jobFactory = (
        cron: string,
        onTick: () => void | Promise<void>,
        timezone: string,
      ) => {
        created.push({ cron, onTick, timezone });
        return { fireOnTick, stop };
      };

      const s = new Scheduler({
        scheduleManager: mockScheduleManager,
        callbacks: mockCallbacks,
        inputMessageRouter: mockRouter,
        jobFactory,
      });

      const task = createTask({ id: 'di-1', cron: '*/5 * * * *', timezone: 'Asia/Shanghai' });
      s.addTask(task);

      // Factory invoked once with the task's cron + timezone; the fake job is stored.
      expect(created).toHaveLength(1);
      expect(created[0].cron).toBe('*/5 * * * *');
      expect(created[0].timezone).toBe('Asia/Shanghai');
      const jobs = s.getActiveJobs();
      expect(jobs).toHaveLength(1);
      expect(jobs[0].job.fireOnTick).toBe(fireOnTick);

      // Driving onTick manually executes the task (routes via InputMessageRouter)
      // without any real wall-clock timer needing to advance. Awaited because the
      // real onTick is async (`() => this.executeTask(task)` → Promise<void>).
      await created[0].onTick();
      await vi.waitFor(() => expect(mockRouterAsMock.route).toHaveBeenCalledTimes(1));

      // removeTask tears the fake job down via stop().
      s.removeTask('di-1');
      expect(stop).toHaveBeenCalledTimes(1);
      expect(s.getActiveJobs()).toHaveLength(0);
    });
  });

  describe('executeTask (via cron job trigger)', () => {
    it('surfaces the original provider cause and correlation through the real message router', async () => {
      const providerError = Object.assign(new Error('codex app-server: thread/read control probe timed out'), {
        name: 'ProviderStallError', runId: 'actual-run', traceId: 'actual-trace',
      });
      let source: string | undefined;
      const handler = {
        handleUserMessage: vi.fn().mockResolvedValue(undefined),
        handleSystemMessage: vi.fn((_chatId: string, _payload: string, messageId: string) => {
          source = messageId;
          return Promise.reject(Object.assign(providerError, { sourceMessageId: messageId }));
        }),
      };
      const actualRouter = new MessageRouter({ handler });
      const actualScheduler = new Scheduler({
        scheduleManager: mockScheduleManager, callbacks: mockCallbacks,
        inputMessageRouter: actualRouter, jobFactory: testJobFactory,
      });
      const task = createTask({ id: 'provider-stall', name: 'Owned provider failure' });
      try {
        actualScheduler.addTask(task);
        fireJob(actualScheduler.getActiveJobs());
        await vi.waitFor(() => expect(mockCallbacks.sendMessage).toHaveBeenCalledWith(task.chatId,
          expect.stringContaining('thread/read control probe timed out')));
        const failures = vi.mocked(mockCallbacks.sendMessage).mock.calls.filter(([, text]) => text.startsWith('❌'));
        expect(failures).toHaveLength(1);
        for (const value of [task.name, source, 'actual-run', 'actual-trace']) {
          expect(failures[0]?.[1]).toContain(value);
        }
        expect(handler.handleSystemMessage).toHaveBeenCalledOnce();
        expect(mockCallbacks.resetAgent).not.toHaveBeenCalled();
      } finally { await actualScheduler.stop(); }
    });

    it('keeps a routed supersession neutral instead of announcing a provider failure', async () => {
      mockRouterAsMock.route.mockRejectedValueOnce(new MessageRoutingError('routing wrapper', new TurnSupersededError()));
      scheduler.addTask(createTask());
      fireJob(scheduler.getActiveJobs());
      await flushPending();
      expect(vi.mocked(mockCallbacks.sendMessage).mock.calls.some(([, text]) => text.startsWith('❌'))).toBe(false);
    });

    /** Helper: fire a cron job trigger (sync, use vi.waitFor for assertions) */
    function fireJob(jobs: ReturnType<typeof scheduler.getActiveJobs>) {
      void jobs[0].job.fireOnTick();
    }

    /** Helper: extract the first SystemMessage from mock route calls */
    function getRoutedMessage(): SystemMessage {
      const [[msg]] = mockRouterAsMock.route.mock.calls as unknown as [[SystemMessage]];
      return msg;
    }

    it('should route task through InputMessageRouter and send start message', async () => {
      const task = createTask({ id: 'exec-1' });
      scheduler.addTask(task);

      const jobs = scheduler.getActiveJobs();
      expect(jobs).toHaveLength(1);

      fireJob(jobs);
      await vi.waitFor(() => {
        expect(mockRouterAsMock.route).toHaveBeenCalledTimes(1);
      }, { timeout: 2000 });

      expect(mockCallbacks.sendMessage).toHaveBeenCalledWith(
        'oc_test',
        expect.stringContaining('开始执行'),
      );

      const routedMessage = getRoutedMessage();
      expect(routedMessage.chatId).toBe('oc_test');
      expect(routedMessage.payload).toContain('Run tests');
      expect(routedMessage.source).toBe('system');
      expect(routedMessage.trigger).toBe('scheduled');
      expect(routedMessage.replyRootId).toBeNull();
    });

    it.each(['om_actual_start', 'sched-invalid-start'])('uses only a platform notification as the reply root (%s)', async messageId => {
      vi.mocked(mockCallbacks.sendMessage).mockResolvedValueOnce(messageId);
      const task = createTask({ id: 'reply-root' });
      scheduler.addTask(task);
      fireJob(scheduler.getActiveJobs());
      await vi.waitFor(() => expect(mockRouterAsMock.route).toHaveBeenCalledOnce());
      const message = getRoutedMessage();
      expect(message.id).toMatch(/^sched-/);
      expect(message.replyRootId).toBe(messageId.startsWith('sched-') ? null : messageId);
    });

    it('maps clearContext to an isolated blank session without resetting the user (#4812)', async () => {
      const task = createTask({ id: 'clear-ctx-1', clearContext: true });
      scheduler.addTask(task);
      const jobs = scheduler.getActiveJobs();

      fireJob(jobs);
      await vi.waitFor(() => {
        expect(mockRouterAsMock.route).toHaveBeenCalledTimes(1);
      }, { timeout: 2000 });

      expect(mockCallbacks.resetAgent).not.toHaveBeenCalled();
      expect(getRoutedMessage().agentSession).toMatchObject({ releaseAfterTurn: true, skipHistory: true });
    });

    it('should NOT call resetAgent when clearContext is unset (#4206)', async () => {
      const task = createTask({ id: 'no-clear-ctx' });
      scheduler.addTask(task);
      const jobs = scheduler.getActiveJobs();

      fireJob(jobs);
      await vi.waitFor(() => {
        expect(mockRouterAsMock.route).toHaveBeenCalledTimes(1);
      }, { timeout: 2000 });

      expect(mockCallbacks.resetAgent).not.toHaveBeenCalled();
      expect(getRoutedMessage().agentSession).toMatchObject({ releaseAfterTurn: true, skipHistory: false });
    });

    it.each(['completed', 'failed'])('retains task/chat ownership after wait timeout until the pending turn is %s', async (outcome) => {
      const task = createTask({ id: 'isolated-timeout', timeoutMs: 20 });
      let finish!: () => void;
      mockRouterAsMock.route.mockReturnValueOnce(new Promise<void>((resolve, reject) => {
        finish = () => outcome === 'completed' ? resolve() : reject(new Error('late native failure'));
      }));
      scheduler.addTask(task);
      scheduler.addTask(createTask({ id: 'same-chat-later' }));
      const jobs = scheduler.getActiveJobs();
      void jobs[0].job.fireOnTick();
      await vi.waitFor(() => expect(mockRouterAsMock.route).toHaveBeenCalledTimes(1));
      await vi.waitFor(() => expect(scheduler.isTaskRunning(task.id)).toBe(false));
      void jobs[0].job.fireOnTick();
      void jobs[1].job.fireOnTick();
      await flushPending();
      expect(mockRouterAsMock.route).toHaveBeenCalledTimes(1);
      finish();
      await flushPending();
      void jobs[1].job.fireOnTick();
      await vi.waitFor(() => expect(mockRouterAsMock.route).toHaveBeenCalledTimes(2));
      expect(mockCallbacks.resetAgent).not.toHaveBeenCalled();
    });

    it('does not alter user-session history when an isolated clearContext task fails (#4812)', async () => {
      const task = createTask({ id: 'clear-ctx-fail', clearContext: true });
      scheduler.addTask(task);
      const jobs = scheduler.getActiveJobs();

      // Route rejects → the task fails and lands in the catch path.
      mockRouterAsMock.route.mockRejectedValueOnce(new Error('route boom'));

      fireJob(jobs);
      await vi.waitFor(() => {
        expect(mockCallbacks.sendMessage).toHaveBeenCalledWith(
          'oc_test',
          expect.stringContaining('执行失败'),
        );
      }, { timeout: 2000 });

      expect(mockCallbacks.resetAgent).not.toHaveBeenCalled();
    });

    it('should NOT clear context when clearContext task fails but clearContext was unset (#4206 nit)', async () => {
      const task = createTask({ id: 'no-clear-fail' }); // clearContext unset
      scheduler.addTask(task);
      const jobs = scheduler.getActiveJobs();

      mockRouterAsMock.route.mockRejectedValueOnce(new Error('route boom'));

      fireJob(jobs);
      await vi.waitFor(() => {
        expect(mockCallbacks.sendMessage).toHaveBeenCalledWith(
          'oc_test',
          expect.stringContaining('执行失败'),
        );
      }, { timeout: 2000 });

      // No clearContext → no resetAgent at all (neither before route nor in catch).
      expect(mockCallbacks.resetAgent).not.toHaveBeenCalled();
    });

    it('should construct SystemMessage with an explicit model', async () => {
      const task = createTask({
        id: 'exec-2',
        createdBy: 'user-123',
        model: 'claude-sonnet-4',
      });
      scheduler.addTask(task);

      const jobs = scheduler.getActiveJobs();
      fireJob(jobs);
      await vi.waitFor(() => {
        expect(mockRouterAsMock.route).toHaveBeenCalledTimes(1);
      }, { timeout: 2000 });

      const routedMessage = getRoutedMessage();
      expect(routedMessage.data!.taskId).toBe('exec-2');
      expect(routedMessage.data!.createdBy).toBe('user-123');
      expect(routedMessage.data!.model).toBe('claude-sonnet-4');
      expect(routedMessage).not.toHaveProperty('modelTier');
      expect(routedMessage.agentSession?.model).toBe('claude-sonnet-4');
    });

    it('should propagate the named runtime into the isolated execution (Issue #5731)', async () => {
      const task = createTask({
        id: 'harness-exec',
        harness: 'research',
        model: 'gpt-6-luna',
      });
      scheduler.addTask(task);
      fireJob(scheduler.getActiveJobs());

      await vi.waitFor(() => {
        expect(mockRouterAsMock.route).toHaveBeenCalledTimes(1);
      }, { timeout: 2000 });

      const routedMessage = getRoutedMessage();
      expect(routedMessage.agentSession).toMatchObject({
        harness: 'research',
        model: 'gpt-6-luna',
        releaseAfterTurn: true,
      });
      expect(routedMessage.agentSession?.id).toMatch(/^execution:/);
      expect(routedMessage.data).toMatchObject({ taskId: 'harness-exec', harness: 'research' });
    });

    it('should reject a harness override that would reuse the live chat session', async () => {
      const task = createTask({ id: 'harness-live', harness: 'research', freshSession: false });
      scheduler.addTask(task);
      fireJob(scheduler.getActiveJobs());

      await vi.waitFor(() => {
        expect(mockCallbacks.sendMessage).toHaveBeenCalledWith(
          'oc_test',
          expect.stringContaining('History/model/harness overrides require freshSession:true'),
        );
      }, { timeout: 2000 });

      expect(mockRouterAsMock.route).not.toHaveBeenCalled();
      expect(mockCallbacks.resetAgent).not.toHaveBeenCalled();
    });

    it('uses a hot-reloaded harness on the next tick without replaying the old task', async () => {
      scheduler.addTask(createTask({ id: 'hot-harness', harness: 'claude-runtime' }));
      scheduler.addTask(createTask({ id: 'hot-harness', harness: 'codex-runtime' }));
      const jobs = scheduler.getActiveJobs();
      expect(jobs).toHaveLength(1);

      fireJob(jobs);
      await vi.waitFor(() => {
        expect(mockRouterAsMock.route).toHaveBeenCalledTimes(1);
      }, { timeout: 2000 });
      await flushPending();

      expect(getRoutedMessage().agentSession?.harness).toBe('codex-runtime');
      expect(mockRouterAsMock.route).toHaveBeenCalledTimes(1);
    });

    it('should send error message when router fails', async () => {
      mockRouterAsMock.route.mockRejectedValueOnce(new Error('Router crashed'));

      const task = createTask({ id: 'exec-3' });
      scheduler.addTask(task);

      const jobs = scheduler.getActiveJobs();
      fireJob(jobs);
      await vi.waitFor(() => {
        expect(mockCallbacks.sendMessage).toHaveBeenCalledWith(
          'oc_test',
          expect.stringContaining('执行失败'),
        );
      }, { timeout: 2000 });
    });

    it('should wrap prompt with anti-recursion instructions', async () => {
      const task = createTask({ id: 'exec-4', name: 'My Task', prompt: 'Do something' });
      scheduler.addTask(task);

      const jobs = scheduler.getActiveJobs();
      fireJob(jobs);
      await vi.waitFor(() => {
        expect(mockRouterAsMock.route).toHaveBeenCalledTimes(1);
      }, { timeout: 2000 });

      const routedMessage = getRoutedMessage();
      expect(routedMessage.payload).toContain('Scheduled Task Execution Context');
      expect(routedMessage.payload).toContain('My Task');
      expect(routedMessage.payload).toContain('Do NOT create new scheduled tasks');
      expect(routedMessage.payload).toContain('Do something');
    });

    it('should handle non-Error exceptions from router', async () => {
      mockRouterAsMock.route.mockRejectedValueOnce('string error');

      const task = createTask({ id: 'exec-5' });
      scheduler.addTask(task);

      const jobs = scheduler.getActiveJobs();
      fireJob(jobs);
      await vi.waitFor(() => {
        expect(mockCallbacks.sendMessage).toHaveBeenCalledWith(
          'oc_test',
          expect.stringContaining('string error'),
        );
      }, { timeout: 2000 });
    });

    it('should clear running state even when router fails', async () => {
      mockRouterAsMock.route.mockRejectedValueOnce(new Error('failure'));

      const task = createTask({ id: 'fail-clear' });
      scheduler.addTask(task);

      const jobs = scheduler.getActiveJobs();
      fireJob(jobs);
      await vi.waitFor(() => {
        expect(scheduler.isTaskRunning('fail-clear')).toBe(false);
      }, { timeout: 2000 });
    });

    it('should timeout when route() hangs beyond timeoutMs (Issue #3894)', async () => {
      // Create a route() that never resolves
      mockRouterAsMock.route.mockReturnValueOnce(new Promise(() => {}));

      // Use a very short timeout for testing (50ms)
      const task = createTask({ id: 'timeout-1', timeoutMs: 50 });
      scheduler.addTask(task);

      const jobs = scheduler.getActiveJobs();
      fireJob(jobs);

      await vi.waitFor(() => {
        expect(mockCallbacks.sendMessage).toHaveBeenCalledWith(
          'oc_test',
          expect.stringContaining('执行超时'),
        );
      }, { timeout: 3000 });
    });

    it('should clear running state after timeout', async () => {
      mockRouterAsMock.route.mockReturnValueOnce(new Promise(() => {}));

      const task = createTask({ id: 'timeout-cleanup', timeoutMs: 50 });
      scheduler.addTask(task);

      const jobs = scheduler.getActiveJobs();
      fireJob(jobs);

      await vi.waitFor(() => {
        expect(scheduler.isTaskRunning('timeout-cleanup')).toBe(false);
      }, { timeout: 3000 });
    });

    it('should send explicit notification when no inputMessageRouter configured', async () => {
      const noRouterScheduler = new Scheduler({
        scheduleManager: mockScheduleManager,
        callbacks: mockCallbacks,
        jobFactory: testJobFactory,
      });

      const task = createTask({ id: 'no-router' });
      noRouterScheduler.addTask(task);

      const jobs = noRouterScheduler.getActiveJobs();
      fireJob(jobs);

      await vi.waitFor(() => {
        expect(mockCallbacks.sendMessage).toHaveBeenCalledWith(
          'oc_test',
          expect.stringContaining('无法执行'),
        );
      }, { timeout: 2000 });

      // Should NOT send start notification when router is missing
      const calls = vi.mocked(mockCallbacks.sendMessage).mock.calls; // eslint-disable-line prefer-destructuring
      const startCall = calls.find(c => c[1].includes('开始执行'));
      expect(startCall).toBeUndefined();
    });

    describe('Issue #4648: completion status hooks the turn\'s real outcome', () => {
      /** Helper: fire the job and wait until its ❌ failure notification landed. */
      async function fireAndExpectFailure() {
        fireJob(scheduler.getActiveJobs());
        await vi.waitFor(() => {
          expect(mockCallbacks.sendMessage).toHaveBeenCalledWith(
            'oc_test',
            expect.stringContaining('执行失败'),
          );
        }, { timeout: 2000 });
      }

      it('routes the scheduled SystemMessage with waitForCompletion: true', async () => {
        // The core fix: without this flag route() resolved the moment
        // processMessage QUEUED the prompt, so "completed" was logged before
        // the agent did any work (see the 38-day #4626 incident).
        const task = createTask({ id: 'wait-1' });
        scheduler.addTask(task);

        fireJob(scheduler.getActiveJobs());
        await vi.waitFor(() => {
          expect(mockRouterAsMock.route).toHaveBeenCalledTimes(1);
        }, { timeout: 2000 });

        expect(getRoutedMessage().waitForCompletion).toBe(true);
      });

      it('counts consecutive failures per task and resets the streak on success', async () => {
        const task = createTask({ id: 'streak-1' });
        scheduler.addTask(task);
        const counters = (scheduler as unknown as {
          consecutiveTaskFailures: Map<string, number>;
        }).consecutiveTaskFailures;

        // Persistent rejection as the mock default; the success run below
        // overrides it once.
        mockRouterAsMock.route.mockRejectedValue(new Error('turn died'));

        await fireAndExpectFailure();
        expect(counters.get('streak-1')).toBe(1);
        // Reset the call count so the next failure notification is
        // distinguishable (waitFor on the count, not just any-call).
        vi.mocked(mockCallbacks.sendMessage).mockClear();

        await fireAndExpectFailure();
        expect(counters.get('streak-1')).toBe(2);
        vi.mocked(mockCallbacks.sendMessage).mockClear();

        // Third failure crosses the alert threshold (CONSECUTIVE_FAILURE_
        // ALERT_THRESHOLD = 3) — asserted via the counter the threshold
        // reads from.
        await fireAndExpectFailure();
        expect(counters.get('streak-1')).toBe(3);
        vi.mocked(mockCallbacks.sendMessage).mockClear();

        // A healthy run wipes the streak entirely (map delete, not 0), so a
        // later failure starts counting from 1 again.
        mockRouterAsMock.route.mockResolvedValueOnce(undefined);
        fireJob(scheduler.getActiveJobs());
        await vi.waitFor(() => {
          expect(scheduler.isTaskRunning('streak-1')).toBe(false);
        }, { timeout: 2000 });
        expect(counters.has('streak-1')).toBe(false);
      });

      it('timeout notification is honest about the turn still running in the background', async () => {
        // With waitForCompletion the timeout now bounds the agent TURN, not
        // just routing — and the abandoned await does not cancel the agent.
        // The old wording claimed 已自动终止 (terminated), which was never
        // true and matters more now.
        mockRouterAsMock.route.mockReturnValueOnce(new Promise(() => {}));

        const task = createTask({ id: 'timeout-wording', timeoutMs: 50 });
        scheduler.addTask(task);

        fireJob(scheduler.getActiveJobs());

        await vi.waitFor(() => {
          expect(mockCallbacks.sendMessage).toHaveBeenCalledWith(
            'oc_test',
            expect.stringContaining('可能仍在后台继续'),
          );
        }, { timeout: 3000 });
      });
    });

    describe('Issue #4649 (review ①②): superseded turns and timeouts are neutral, not failures', () => {
      /** Typed view of the scheduler's private streak map (same trick as the #4648 tests above). */
      function streakMap(): Map<string, number> {
        return (scheduler as unknown as {
          consecutiveTaskFailures: Map<string, number>;
        }).consecutiveTaskFailures;
      }

      it('superseded turn: no ❌ notification and streak untouched (①)', async () => {
        // The interjection shape: a user message lands in the chat while the
        // scheduled turn is still running, so the turn promise rejects with
        // TurnSupersededError. That is alive-chat concurrency — treating it
        // as failure spammed ❌ into every busy group chat.
        const task = createTask({ id: 'superseded-1' });
        scheduler.addTask(task);

        mockRouterAsMock.route.mockRejectedValueOnce(new TurnSupersededError());
        fireJob(scheduler.getActiveJobs());
        await vi.waitFor(() => {
          expect(scheduler.isTaskRunning('superseded-1')).toBe(false);
        }, { timeout: 2000 });

        // Only the ⏰ start notification may exist — never a failure notice.
        for (const call of vi.mocked(mockCallbacks.sendMessage).mock.calls) {
          expect(String(call[1])).not.toContain('执行失败');
        }
        expect(streakMap().has('superseded-1')).toBe(false);

        // The superseded run neither incremented nor reset the streak: the
        // next REAL failure counts as 1.
        mockRouterAsMock.route.mockRejectedValueOnce(new Error('turn died'));
        vi.mocked(mockCallbacks.sendMessage).mockClear();
        fireJob(scheduler.getActiveJobs());
        await vi.waitFor(() => {
          expect(mockCallbacks.sendMessage).toHaveBeenCalledWith(
            'oc_test',
            expect.stringContaining('执行失败'),
          );
        }, { timeout: 2000 });
        expect(streakMap().get('superseded-1')).toBe(1);
      });

      it('superseded run does not reset an existing failure streak (①)', async () => {
        // Neutral ≠ reset: two real failures, one superseded run, then a
        // real failure → the streak reflects the three REAL failures, so a
        // supersession cannot mask chronic breakage.
        const task = createTask({ id: 'streak-neutral' });
        scheduler.addTask(task);
        mockRouterAsMock.route.mockRejectedValue(new Error('turn died'));

        fireJob(scheduler.getActiveJobs());
        await vi.waitFor(() => expect(streakMap().get('streak-neutral')).toBe(1), { timeout: 2000 });
        fireJob(scheduler.getActiveJobs());
        await vi.waitFor(() => expect(streakMap().get('streak-neutral')).toBe(2), { timeout: 2000 });

        mockRouterAsMock.route.mockRejectedValueOnce(new TurnSupersededError());
        fireJob(scheduler.getActiveJobs());
        await vi.waitFor(() => {
          expect(scheduler.isTaskRunning('streak-neutral')).toBe(false);
        }, { timeout: 2000 });
        expect(streakMap().get('streak-neutral')).toBe(2);

        fireJob(scheduler.getActiveJobs());
        await vi.waitFor(() => expect(streakMap().get('streak-neutral')).toBe(3), { timeout: 2000 });
      });

      it('timeout: outcome unknown — not counted toward the streak, notification teaches timeoutMs (②)', async () => {
        // The timeout bounds the WAIT; the turn is not cancelled and may
        // still finish. Counting it as failure made every legitimately-long
        // task a guaranteed ❌ and eventually a false chronic-failure alert.
        const task = createTask({ id: 'timeout-neutral', timeoutMs: 50 });
        scheduler.addTask(task);

        let finish!: () => void;
        mockRouterAsMock.route.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }));
        fireJob(scheduler.getActiveJobs());
        await vi.waitFor(() => {
          expect(mockCallbacks.sendMessage).toHaveBeenCalledWith(
            'oc_test',
            expect.stringContaining('已停止等待'),
          );
        }, { timeout: 3000 });
        expect(mockCallbacks.sendMessage).toHaveBeenCalledWith(
          'oc_test',
          expect.stringContaining('timeoutMs'),
        );
        expect(streakMap().has('timeout-neutral')).toBe(false);
        // A later tick is admitted only after the original turn actually ends.
        finish();
        await flushPending();

        // …and the timeout didn't mask real failures either: the next real
        // error counts as 1, not 2.
        mockRouterAsMock.route.mockRejectedValueOnce(new Error('turn died'));
        vi.mocked(mockCallbacks.sendMessage).mockClear();
        fireJob(scheduler.getActiveJobs());
        await vi.waitFor(() => {
          expect(mockCallbacks.sendMessage).toHaveBeenCalledWith(
            'oc_test',
            expect.stringContaining('执行失败'),
          );
        }, { timeout: 2000 });
        expect(streakMap().get('timeout-neutral')).toBe(1);
      });

      it('default timeout bounds the wait at 2 hours without cancelling the turn', async () => {
        vi.useFakeTimers();
        try {
          const task = createTask({ id: 'timeout-default-2h' }); // no timeoutMs
          scheduler.addTask(task);
          mockRouterAsMock.route.mockReturnValueOnce(new Promise(() => {}));

          fireJob(scheduler.getActiveJobs());
          await vi.advanceTimersByTimeAsync(2 * 60 * 60 * 1000 - 1);
          expect(scheduler.isTaskRunning('timeout-default-2h')).toBe(true);

          await vi.advanceTimersByTimeAsync(1);
          // (No flushPending() here: it parks on setImmediate, which fake
          // timers freeze — advanceTimersByTimeAsync already drains the
          // microtask chain the catch path needs.)
          expect(scheduler.isTaskRunning('timeout-default-2h')).toBe(false);
          expect(mockCallbacks.sendMessage).toHaveBeenCalledWith(
            'oc_test',
            expect.stringContaining('120分钟'), // formatTimeout(2h) renders in minutes
          );
          expect(streakMap().has('timeout-default-2h')).toBe(false);
        } finally {
          vi.useRealTimers();
        }
      });
    });

    describe('Issue #4649 (review ④): clearContext cleanup never disposes a possibly-live turn', () => {
      // The catch's contextCleared cleanup calls resetAgent(chatId, false),
      // which disposes the agent and aborts any running turn. The two
      // "the turn may still be running" outcomes — superseded and timeout —
      // must skip it; only genuinely-dead-session errors reach the cleanup.
      it('superseded outcome skips the contextCleared cleanup', async () => {
        const task = createTask({ id: 'clear-skip-superseded', clearContext: true });
        scheduler.addTask(task);

        mockRouterAsMock.route.mockRejectedValueOnce(new TurnSupersededError());
        fireJob(scheduler.getActiveJobs());
        await vi.waitFor(() => {
          expect(scheduler.isTaskRunning('clear-skip-superseded')).toBe(false);
        }, { timeout: 2000 });

        expect(mockCallbacks.resetAgent).not.toHaveBeenCalled();
      });

      it('timeout outcome skips the contextCleared cleanup', async () => {
        const task = createTask({ id: 'clear-skip-timeout', clearContext: true, timeoutMs: 50 });
        scheduler.addTask(task);

        mockRouterAsMock.route.mockReturnValueOnce(new Promise(() => {})); // turn never settles
        fireJob(scheduler.getActiveJobs());
        await vi.waitFor(() => {
          expect(scheduler.isTaskRunning('clear-skip-timeout')).toBe(false);
        }, { timeout: 3000 });

        expect(mockCallbacks.resetAgent).not.toHaveBeenCalled();
        expect(mockCallbacks.resetAgent).not.toHaveBeenCalledWith('oc_test', false);
      });
    });

    describe('Issue #4648 residual ⑥: failure streaks survive restarts via TaskFailureStore', () => {
      let tempDir: string;

      beforeEach(async () => {
        tempDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'scheduler-streak-test-'));
      });

      afterEach(async () => {
        await fsPromises.rm(tempDir, { recursive: true, force: true }).catch(() => {
          /* teardown must never fail a test */
        });
      });

      /**
       * Build a Scheduler with a file-backed store over `tempDir`.
       * Returns both so tests can assert via the store's async API.
       */
      function makeSchedulerWithStore() {
        const store = new TaskFailureStore({ dir: tempDir });
        const sched = new Scheduler({
          scheduleManager: mockScheduleManager,
          callbacks: mockCallbacks,
          inputMessageRouter: mockRouter,
          jobFactory: testJobFactory,
          failureStore: store,
        });
        return { store, sched };
      }

      it('a restarted process keeps counting — crash-loop alert threshold is reachable', async () => {
        // The pre-⑥ defect: the streak lived in a Map, so every restart
        // zeroed it. A task failing on every tick under frequent
        // restarts/redeploys NEVER reached threshold 3 — the #4648 alert
        // was structurally unable to fire for exactly the (crash-loop)
        // scenario it was built for.
        const { store, sched } = makeSchedulerWithStore();
        try {
          sched.addTask(createTask({ id: 'persist-1' }));
          mockRouterAsMock.route.mockRejectedValue(new Error('turn died'));

          fireJob(sched.getActiveJobs());
          await vi.waitFor(() => expect(store.getStreak('persist-1')).resolves.toBe(1), { timeout: 2000 });
          fireJob(sched.getActiveJobs());
          await vi.waitFor(() => expect(store.getStreak('persist-1')).resolves.toBe(2), { timeout: 2000 });

          // The streak is genuinely on disk (not instance cache):
          await expect(
            fsPromises.readFile(path.join(tempDir, 'persist-1.json'), 'utf-8'),
          ).resolves.toContain('"consecutiveFailures": 2');
        } finally {
          await sched.stop(0).catch(() => {});
        }

        // "Restart": a NEW store instance re-reads disk; the new Scheduler
        // has no in-memory state. The third failure must cross threshold 3.
        const restarted = makeSchedulerWithStore();
        try {
          restarted.sched.addTask(createTask({ id: 'persist-1' }));
          fireJob(restarted.sched.getActiveJobs());
          await vi.waitFor(
            () => expect(restarted.store.getStreak('persist-1')).resolves.toBe(3),
            { timeout: 2000 },
          );
        } finally {
          await restarted.sched.stop(0).catch(() => {});
        }
      });

      it('a healthy run on the restarted process clears the persisted streak', async () => {
        const { store, sched } = makeSchedulerWithStore();
        try {
          sched.addTask(createTask({ id: 'persist-2' }));
          mockRouterAsMock.route.mockRejectedValue(new Error('turn died'));

          fireJob(sched.getActiveJobs());
          await vi.waitFor(() => expect(store.getStreak('persist-2')).resolves.toBe(1), { timeout: 2000 });
        } finally {
          await sched.stop(0).catch(() => {});
        }

        const restarted = makeSchedulerWithStore();
        try {
          restarted.sched.addTask(createTask({ id: 'persist-2' }));
          mockRouterAsMock.route.mockResolvedValueOnce(undefined); // healthy run
          fireJob(restarted.sched.getActiveJobs());
          await vi.waitFor(() => expect(restarted.store.getStreak('persist-2')).resolves.toBe(0), { timeout: 2000 });
          await expect(
            fsPromises.readFile(path.join(tempDir, 'persist-2.json'), 'utf-8'),
          ).rejects.toMatchObject({ code: 'ENOENT' });
        } finally {
          await restarted.sched.stop(0).catch(() => {});
        }
      });

      it('without a store wired the in-memory fallback still works (back-compat)', async () => {
        // Embedders (and the pre-⑥ tests above) that pass no failureStore
        // keep the exact old behavior: Map-based counting in this process.
        const task = createTask({ id: 'fallback-1' });
        scheduler.addTask(task);
        mockRouterAsMock.route.mockRejectedValue(new Error('turn died'));

        fireJob(scheduler.getActiveJobs());
        await vi.waitFor(() => {
          expect(
            (scheduler as unknown as { consecutiveTaskFailures: Map<string, number> })
              .consecutiveTaskFailures.get('fallback-1'),
          ).toBe(1);
        }, { timeout: 2000 });
      });
    });

    describe('Issue #4648 residual ⑧: channel I/O inside the catch must not escape', () => {
      /**
       * The hazard: executeTask runs as a fire-and-forget cron onTick, so a
       * throw from the catch's sendMessage (channel down, WS reconnect
       * window) becomes an unhandledRejection — potentially crashing the
       * process over a NOTIFICATION, after the failure was already handled
       * and logged. These tests capture process-level unhandled rejections
       * to pin the containment (helper hoisted to module scope for #5656).
       */
      /** Replace the shared sendMessage mock: succeed except for `marker`. */
      function rejectSendOn(marker: string): void {
        mockCallbacks.sendMessage = vi.fn((_chatId: string, text: string) =>
          String(text).includes(marker)
            ? Promise.reject(new Error('channel down'))
            : Promise.resolve(undefined),
        );
      }

      it('❌ failure notification failing does not reject executeTask past onTick', async () => {
        rejectSendOn('执行失败');
        const task = createTask({ id: 'notify-fail-1' });
        scheduler.addTask(task);
        mockRouterAsMock.route.mockRejectedValue(new Error('turn died'));

        await expectNoUnhandledRejection(async () => {
          fireJob(scheduler.getActiveJobs());
          // The catch still finished its full duty: tracking cleaned up…
          await vi.waitFor(() => {
            expect(scheduler.isTaskRunning('notify-fail-1')).toBe(false);
          }, { timeout: 2000 });
          // …and the failure was still counted (streak bookkeeping happens
          // before the best-effort notification).
          expect(
            (scheduler as unknown as { consecutiveTaskFailures: Map<string, number> })
              .consecutiveTaskFailures.get('notify-fail-1'),
          ).toBe(1);
        });
      });

      it('timeout notification failing does not reject executeTask past onTick', async () => {
        rejectSendOn('执行超时');
        const task = createTask({ id: 'notify-fail-2', timeoutMs: 50 });
        scheduler.addTask(task);
        mockRouterAsMock.route.mockReturnValueOnce(new Promise(() => {})); // turn never settles

        await expectNoUnhandledRejection(async () => {
          fireJob(scheduler.getActiveJobs());
          await vi.waitFor(() => {
            expect(scheduler.isTaskRunning('notify-fail-2')).toBe(false);
          }, { timeout: 3000 });
          // Timeout stays neutral: no streak entry even with channel down.
          expect(
            (scheduler as unknown as { consecutiveTaskFailures: Map<string, number> })
              .consecutiveTaskFailures.has('notify-fail-2'),
          ).toBe(false);
        });
      });
    });

    describe('Issue #5656: informational notifications are best-effort, never task failures', () => {
      /**
       * The incident: a transient Feishu 500 rejected the ⏰ start
       * notification (the endpoint recovered 0.56s later). The awaited send
       * lived in executeTask's main try, so the catch treated it as the task
       * itself failing: the prompt never routed, the agent never started,
       * and the run was counted toward the chronic-failure alert. Fix:
       * informational notices go through sendInformationalNotification —
       * one attempt, warn on failure, execution continues. No retry (#507:
       * a retry after a slow success would double-deliver).
       */

      it('⏰ start notification failing still routes the task — no ❌, no streak', async () => {
        vi.mocked(mockCallbacks.sendMessage).mockRejectedValueOnce(new Error('feishu transient 500'));
        scheduler.addTask(createTask({ id: 'start-notify-fail' }));

        await expectNoUnhandledRejection(async () => {
          fireJob(scheduler.getActiveJobs());
          await vi.waitFor(() => expect(mockRouterAsMock.route).toHaveBeenCalledOnce(), { timeout: 2000 });

          // The run was healthy: no failure streak entry…
          expect(
            (scheduler as unknown as { consecutiveTaskFailures: Map<string, number> })
              .consecutiveTaskFailures.has('start-notify-fail'),
          ).toBe(false);
          // …no ❌ failure notice (the task did NOT fail)…
          expect(
            vi.mocked(mockCallbacks.sendMessage).mock.calls.some(([, text]) => text.startsWith('❌')),
          ).toBe(false);
          // …and the message routed without a reply root.
          expect(getRoutedMessage().replyRootId).toBeNull();
        });
      });

      it('command start notification failing still executes the command', async () => {
        const commandRunner = vi.fn<CommandRunner>().mockResolvedValue({
          stdout: 'ok', stderr: '', stdoutTruncated: false, stderrTruncated: false,
        });
        const commandScheduler = new Scheduler({
          scheduleManager: mockScheduleManager, callbacks: mockCallbacks,
          inputMessageRouter: mockRouter, commandRunner, jobFactory: testJobFactory,
        });
        vi.mocked(mockCallbacks.sendMessage).mockRejectedValueOnce(new Error('channel down'));
        const task = createTask({ id: 'cmd-start-notify-fail', prompt: undefined, command: 'echo ok' });

        await expectNoUnhandledRejection(async () => {
          commandScheduler.addTask(task);
          fireJob(commandScheduler.getActiveJobs());
          await vi.waitFor(() => expect(commandRunner).toHaveBeenCalledOnce(), { timeout: 2000 });
          // Command succeeded: not counted as a failure despite the lost notice.
          expect(
            (commandScheduler as unknown as { consecutiveTaskFailures: Map<string, number> })
              .consecutiveTaskFailures.has('cmd-start-notify-fail'),
          ).toBe(false);
          expect(
            vi.mocked(mockCallbacks.sendMessage).mock.calls.some(([, text]) => text.startsWith('❌')),
          ).toBe(false);
        });
      });

      it('a real task-body failure still counts even when the start notice was lost', async () => {
        vi.mocked(mockCallbacks.sendMessage).mockImplementation((_chatId: string, text: string) =>
          String(text).includes('开始执行')
            ? Promise.reject(new Error('channel down'))
            : Promise.resolve(undefined),
        );
        mockRouterAsMock.route.mockRejectedValue(new Error('turn died'));
        scheduler.addTask(createTask({ id: 'start-lost-body-died' }));

        fireJob(scheduler.getActiveJobs());
        await vi.waitFor(() => {
          expect(
            (scheduler as unknown as { consecutiveTaskFailures: Map<string, number> })
              .consecutiveTaskFailures.get('start-lost-body-died'),
          ).toBe(1);
        }, { timeout: 2000 });
        // The ❌ notice for the REAL failure still goes out.
        expect(
          vi.mocked(mockCallbacks.sendMessage).mock.calls.some(([, text]) => text.startsWith('❌')),
        ).toBe(true);
      });
    });
  });

  describe('executeTask with cooldown', () => {
    it('should skip task in cooldown period', async () => {
      const mockCooldownManager = {
        isInCooldown: vi.fn().mockResolvedValue(true),
        recordExecution: vi.fn().mockResolvedValue(undefined),
        getCooldownStatus: vi.fn().mockResolvedValue({
          isInCooldown: true,
          lastExecutionTime: new Date('2026-01-01T12:00:00'),
          cooldownEndsAt: new Date('2026-01-01T13:00:00'),
          remainingMs: 3600000,
        }),
        clearCooldown: vi.fn().mockResolvedValue(true),
      } as unknown as CooldownManager;

      const cooldownScheduler = new Scheduler({
        scheduleManager: mockScheduleManager,
        callbacks: mockCallbacks,
        cooldownManager: mockCooldownManager,
        inputMessageRouter: mockRouter,
        jobFactory: testJobFactory,
      });

      const task = createTask({ id: 'cooldown-1', cooldownPeriod: 3600000 });
      cooldownScheduler.addTask(task);

      const jobs = cooldownScheduler.getActiveJobs();
      void jobs[0].job.fireOnTick();
      await vi.waitFor(() => {
        expect(mockCallbacks.sendMessage).toHaveBeenCalledWith(
          'oc_test',
          expect.stringContaining('冷静期'),
        );
      }, { timeout: 2000 });

      // Router should NOT be called when in cooldown
      expect(mockRouterAsMock.route).not.toHaveBeenCalled();
    });

    it('cooldown-skip notification failing does not reject executeTask (#5656)', async () => {
      const mockCooldownManager = {
        isInCooldown: vi.fn().mockResolvedValue(true),
        recordExecution: vi.fn().mockResolvedValue(undefined),
        getCooldownStatus: vi.fn().mockResolvedValue({
          isInCooldown: true,
          lastExecutionTime: new Date('2026-01-01T12:00:00'),
          cooldownEndsAt: new Date('2026-01-01T13:00:00'),
          remainingMs: 3600000,
        }),
        clearCooldown: vi.fn().mockResolvedValue(true),
      } as unknown as CooldownManager;

      vi.mocked(mockCallbacks.sendMessage).mockRejectedValueOnce(new Error('channel down'));
      const cooldownScheduler = new Scheduler({
        scheduleManager: mockScheduleManager,
        callbacks: mockCallbacks,
        cooldownManager: mockCooldownManager,
        inputMessageRouter: mockRouter,
        jobFactory: testJobFactory,
      });

      const task = createTask({ id: 'cooldown-notify-fail', cooldownPeriod: 3600000 });
      cooldownScheduler.addTask(task);

      await expectNoUnhandledRejection(async () => {
        void cooldownScheduler.getActiveJobs()[0].job.fireOnTick();
        // The skip notice was attempted (and lost)…
        await vi.waitFor(() => {
          expect(mockCallbacks.sendMessage).toHaveBeenCalledWith('oc_test', expect.stringContaining('冷静期'));
        }, { timeout: 2000 });
      });
      // …and the skip decision itself stands.
      expect(mockRouterAsMock.route).not.toHaveBeenCalled();
    });

    it('should record execution after task completes with cooldown', async () => {
      const mockCooldownManager = {
        isInCooldown: vi.fn().mockResolvedValue(false),
        recordExecution: vi.fn().mockResolvedValue(undefined),
        getCooldownStatus: vi.fn().mockResolvedValue(null),
        clearCooldown: vi.fn().mockResolvedValue(true),
      } as unknown as CooldownManager;

      const cooldownScheduler = new Scheduler({
        scheduleManager: mockScheduleManager,
        callbacks: mockCallbacks,
        cooldownManager: mockCooldownManager,
        inputMessageRouter: mockRouter,
        jobFactory: testJobFactory,
      });

      const task = createTask({ id: 'cooldown-2', cooldownPeriod: 60000 });
      cooldownScheduler.addTask(task);

      const jobs = cooldownScheduler.getActiveJobs();
      void jobs[0].job.fireOnTick();
      await vi.waitFor(() => {
        expect(mockCooldownManager.recordExecution).toHaveBeenCalledWith('cooldown-2', 60000);
      }, { timeout: 2000 });
    });

    it('should record execution even when task fails with cooldown', async () => {
      const mockCooldownManager = {
        isInCooldown: vi.fn().mockResolvedValue(false),
        recordExecution: vi.fn().mockResolvedValue(undefined),
        getCooldownStatus: vi.fn().mockResolvedValue(null),
        clearCooldown: vi.fn().mockResolvedValue(true),
      } as unknown as CooldownManager;

      mockRouterAsMock.route.mockRejectedValueOnce(new Error('task failed'));

      const cooldownScheduler = new Scheduler({
        scheduleManager: mockScheduleManager,
        callbacks: mockCallbacks,
        cooldownManager: mockCooldownManager,
        inputMessageRouter: mockRouter,
        jobFactory: testJobFactory,
      });

      const task = createTask({ id: 'cooldown-3', cooldownPeriod: 30000 });
      cooldownScheduler.addTask(task);

      const jobs = cooldownScheduler.getActiveJobs();
      void jobs[0].job.fireOnTick();
      await vi.waitFor(() => {
        expect(mockCooldownManager.recordExecution).toHaveBeenCalledWith('cooldown-3', 30000);
      }, { timeout: 2000 });
    });

    it('should not check cooldown when cooldownPeriod is not set', async () => {
      const mockCooldownManager = {
        isInCooldown: vi.fn().mockResolvedValue(false),
        recordExecution: vi.fn().mockResolvedValue(undefined),
        getCooldownStatus: vi.fn().mockResolvedValue(null),
        clearCooldown: vi.fn().mockResolvedValue(true),
      } as unknown as CooldownManager;

      const cooldownScheduler = new Scheduler({
        scheduleManager: mockScheduleManager,
        callbacks: mockCallbacks,
        cooldownManager: mockCooldownManager,
        inputMessageRouter: mockRouter,
        jobFactory: testJobFactory,
      });

      // Task without cooldownPeriod
      const task = createTask({ id: 'no-cd' });
      cooldownScheduler.addTask(task);

      const jobs = cooldownScheduler.getActiveJobs();
      void jobs[0].job.fireOnTick();
      await vi.waitFor(() => {
        expect(mockRouterAsMock.route).toHaveBeenCalledTimes(1);
      }, { timeout: 2000 });

      // isInCooldown should not be called when no cooldownPeriod
      expect(mockCooldownManager.isInCooldown).not.toHaveBeenCalled();
    });
  });

  describe('multiple tasks', () => {
    it('should schedule and track multiple tasks', () => {
      const task1 = createTask({ id: 'multi-1', cron: '* * * * *' });
      const task2 = createTask({ id: 'multi-2', cron: '0 * * * *' });
      const task3 = createTask({ id: 'multi-3', cron: '*/5 * * * *' });

      scheduler.addTask(task1);
      scheduler.addTask(task2);
      scheduler.addTask(task3);

      expect(scheduler.getActiveJobs()).toHaveLength(3);
    });

    it('should remove individual tasks without affecting others', () => {
      const task1 = createTask({ id: 'rm-1' });
      const task2 = createTask({ id: 'rm-2' });
      const task3 = createTask({ id: 'rm-3' });

      scheduler.addTask(task1);
      scheduler.addTask(task2);
      scheduler.addTask(task3);

      scheduler.removeTask('rm-2');

      expect(scheduler.getActiveJobs()).toHaveLength(2);
      expect(scheduler.getActiveJobs().map(j => j.taskId)).not.toContain('rm-2');
    });
  });

  describe('executeTask concurrency policy', () => {
    it('uses one non-overlap policy without a concurrency option', async () => {
      let finish!: () => void;
      mockRouterAsMock.route.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }));
      scheduler.addTask(createTask({ id: 'single-policy' }));
      const [{ job }] = scheduler.getActiveJobs();
      try {
        void job.fireOnTick();
        await vi.waitFor(() => expect(mockRouterAsMock.route).toHaveBeenCalledTimes(1));
        void job.fireOnTick();
        await flushPending();
        expect(mockRouterAsMock.route).toHaveBeenCalledTimes(1);
      } finally {
        finish();
        await flushPending();
      }
      void job.fireOnTick();
      await vi.waitFor(() => expect(mockRouterAsMock.route).toHaveBeenCalledTimes(2));
    });

    it('skips another scheduled task for the same chat without a concurrency option', async () => {
      let finish!: () => void;
      mockRouterAsMock.route.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }));
      scheduler.addTask(createTask({ id: 'first-shared-chat' }));
      scheduler.addTask(createTask({ id: 'second-shared-chat' }));
      const jobs = scheduler.getActiveJobs();
      try {
        void jobs[0].job.fireOnTick();
        await vi.waitFor(() => expect(mockRouterAsMock.route).toHaveBeenCalledTimes(1));
        void jobs[1].job.fireOnTick();
        await flushPending();
        expect(mockRouterAsMock.route).toHaveBeenCalledTimes(1);
        expect(scheduler.getRunningTaskIds()).toEqual(['first-shared-chat']);
      } finally {
        finish();
        await flushPending();
      }
    });

  });

  describe('executeTask busy-chat gate (Issue #4199)', () => {
    it('should skip a scheduled task when its chat is busy', async () => {
      mockRouterAsMock.route.mockResolvedValue(undefined);
      const busyScheduler = new Scheduler({
        scheduleManager: mockScheduleManager,
        callbacks: { ...mockCallbacks, isChatBusy: (chatId: string) => chatId === 'oc_busy' },
        inputMessageRouter: mockRouter,
        jobFactory: testJobFactory,
      });
      busyScheduler.addTask(createTask({ id: 'user-busy', chatId: 'oc_busy' }));

      void busyScheduler.getActiveJobs()[0].job.fireOnTick();
      // Deterministic drain instead of a fixed 100ms wait (Issue #4394 part 3):
      // the busy-skip is decided synchronously, so a would-be route would have
      // fired by here if the gate had failed.
      await flushPending();

      // Skipped this tick because the chat is busy
      expect(mockRouterAsMock.route).not.toHaveBeenCalled();
    });

    it('should execute a scheduled task when its chat is not busy', async () => {
      mockRouterAsMock.route.mockResolvedValueOnce(undefined);
      const busyScheduler = new Scheduler({
        scheduleManager: mockScheduleManager,
        callbacks: { ...mockCallbacks, isChatBusy: (chatId: string) => chatId === 'oc_busy' },
        inputMessageRouter: mockRouter,
        jobFactory: testJobFactory,
      });
      busyScheduler.addTask(createTask({ id: 'user-idle', chatId: 'oc_other' }));

      void busyScheduler.getActiveJobs()[0].job.fireOnTick();
      await vi.waitFor(() => {
        expect(mockRouterAsMock.route).toHaveBeenCalledTimes(1);
      }, { timeout: 2000 });
    });

    it('should skip a scheduled task and retry after the chat becomes idle when its chat is busy', async () => {
      mockRouterAsMock.route.mockResolvedValueOnce(undefined);
      let busy = true;
      const busyScheduler = new Scheduler({
        scheduleManager: mockScheduleManager,
        callbacks: { ...mockCallbacks, isChatBusy: () => busy },
        inputMessageRouter: mockRouter,
        jobFactory: testJobFactory,
      });
      busyScheduler.addTask(createTask({ id: 'retry-on-idle', chatId: 'oc_busy' }));

      void busyScheduler.getActiveJobs()[0].job.fireOnTick();
      await flushPending();
      expect(mockRouterAsMock.route).not.toHaveBeenCalled();

      // The skipped tick does not consume the task; the next tick can run once
      // the target chat is idle.
      busy = false;
      void busyScheduler.getActiveJobs()[0].job.fireOnTick();
      await vi.waitFor(() => {
        expect(mockRouterAsMock.route).toHaveBeenCalledTimes(1);
      }, { timeout: 2000 });
    });

    it('should not gate when no isChatBusy callback is wired (unchanged behavior)', async () => {
      mockRouterAsMock.route.mockResolvedValueOnce(undefined);
      // beforeEach `scheduler` uses mockCallbacks (no isChatBusy)
      scheduler.addTask(createTask({ id: 'no-busy-callback', chatId: 'oc_test' }));

      void scheduler.getActiveJobs()[0].job.fireOnTick();
      await vi.waitFor(() => {
        expect(mockRouterAsMock.route).toHaveBeenCalledTimes(1);
      }, { timeout: 2000 });
    });
  });

  describe('executeTask fixed-text outbound lane (Issue #5777)', () => {
    const fixedTextTask = (overrides: Partial<ScheduledTask> = {}): ScheduledTask => ({
      id: 'fixed-1',
      name: 'Fixed reminder',
      cron: '* * * * *',
      chatId: 'oc_busy',
      text: 'Standup in 10 minutes',
      enabled: true,
      createdAt: '2026-01-01T00:00:00Z',
      ...overrides,
    });

    function createLaneScheduler(callbacks: SchedulerCallbacks): Scheduler {
      return new Scheduler({
        scheduleManager: mockScheduleManager,
        callbacks,
        inputMessageRouter: mockRouter,
        jobFactory: testJobFactory,
      });
    }

    it('should deliver the fixed text once while the chat is busy, without routing or consulting the busy gate', async () => {
      const task = fixedTextTask();
      vi.mocked(mockScheduleManager.get).mockResolvedValue(task);
      const isChatBusy = vi.fn(() => true);
      const sendMessage = vi.fn().mockResolvedValue('om_fixed_1');
      const laneScheduler = createLaneScheduler({ sendMessage, isChatBusy });
      laneScheduler.addTask(task);

      void laneScheduler.getActiveJobs()[0].job.fireOnTick();
      await vi.waitFor(() => {
        expect(sendMessage).toHaveBeenCalledTimes(1);
      }, { timeout: 2000 });
      await flushPending();

      expect(sendMessage).toHaveBeenCalledWith('oc_busy', 'Standup in 10 minutes');
      expect(isChatBusy).not.toHaveBeenCalled();
      expect(mockRouterAsMock.route).not.toHaveBeenCalled();
      expect(laneScheduler.isTaskRunning('fixed-1')).toBe(false);
    });

    it('should not block a prompt schedule of the same chat while a fixed-text delivery is in flight', async () => {
      let release!: (messageId: string) => void;
      const fixed = fixedTextTask();
      // Only the fixed body hangs; the prompt task's start notice resolves.
      const sendMessage = vi.fn().mockImplementation(
        (_chatId: string, message: string) => (message === fixed.text
          ? new Promise<string | void>((resolve) => { release = resolve; })
          : Promise.resolve(undefined)),
      );
      const isChatBusy = vi.fn(() => false);
      const laneScheduler = createLaneScheduler({ sendMessage, isChatBusy });
      const promptTask = createTask({ id: 'prompt-1', chatId: 'oc_busy' });
      vi.mocked(mockScheduleManager.get).mockImplementation(
        (id: string) => Promise.resolve(id === fixed.id ? fixed : promptTask),
      );
      laneScheduler.addTask(fixed);
      laneScheduler.addTask(promptTask);

      void laneScheduler.getActiveJobs()[0].job.fireOnTick();
      await vi.waitFor(() => {
        expect(sendMessage).toHaveBeenCalledTimes(1);
      }, { timeout: 2000 });
      // The in-flight delivery owns neither the chat nor the prompt task.
      void laneScheduler.getActiveJobs()[1].job.fireOnTick();
      await vi.waitFor(() => {
        expect(mockRouterAsMock.route).toHaveBeenCalledTimes(1);
      }, { timeout: 2000 });

      release('om_fixed_1');
      await flushPending();
      // The prompt task's own start notice uses sendMessage too; the fixed
      // body itself went out exactly once.
      expect(sendMessage.mock.calls.filter(([, message]) => message === fixed.text)).toHaveLength(1);
    });

    it('should report a duplicate tick instead of queueing a second send while a delivery is in flight', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-12-04T22:40:00Z'));
      try {
        let release!: (messageId: string) => void;
        const sendMessage = vi.fn().mockImplementation(
          () => new Promise<string | void>((resolve) => { release = resolve; }),
        );
        const task = fixedTextTask();
        vi.mocked(mockScheduleManager.get).mockResolvedValue(task);
        const laneScheduler = createLaneScheduler({ sendMessage });
        laneScheduler.addTask(task);

        void laneScheduler.getActiveJobs()[0].job.fireOnTick();
        await vi.waitFor(() => {
          expect(sendMessage).toHaveBeenCalledTimes(1);
        }, { timeout: 2000 });
        void laneScheduler.getActiveJobs()[0].job.fireOnTick();
        await flushPending();
        expect(sendMessage).toHaveBeenCalledTimes(1);

        release('om_fixed_1');
        await flushPending();
        // The lane is free again and a new minute is a new occurrence, so a
        // later tick delivers once more.
        vi.setSystemTime(new Date('2026-12-04T22:41:00Z'));
        void laneScheduler.getActiveJobs()[0].job.fireOnTick();
        await vi.waitFor(() => {
          expect(sendMessage).toHaveBeenCalledTimes(2);
        }, { timeout: 2000 });
      } finally {
        vi.useRealTimers();
      }
    });

    it('should deliver one occurrence once, even when the tick repeats within the scheduled minute', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-12-04T22:40:20Z'));
      try {
        const task = fixedTextTask({ timezone: 'UTC' });
        vi.mocked(mockScheduleManager.get).mockResolvedValue(task);
        const sendMessage = vi.fn().mockResolvedValue(undefined);
        const laneScheduler = createLaneScheduler({ sendMessage });
        laneScheduler.addTask(task);

        void laneScheduler.getActiveJobs()[0].job.fireOnTick();
        await flushPending(8);
        expect(sendMessage).toHaveBeenCalledTimes(1);

        // Same occurrence (22:40 UTC): a repeated tick must not send again,
        // even though the lane is free again.
        vi.setSystemTime(new Date('2026-12-04T22:40:50Z'));
        void laneScheduler.getActiveJobs()[0].job.fireOnTick();
        await flushPending(8);
        expect(sendMessage).toHaveBeenCalledTimes(1);

        // The next minute is a new, independent occurrence.
        vi.setSystemTime(new Date('2026-12-04T22:41:00Z'));
        void laneScheduler.getActiveJobs()[0].job.fireOnTick();
        await vi.waitFor(() => {
          expect(sendMessage).toHaveBeenCalledTimes(2);
        }, { timeout: 2000 });
      } finally {
        vi.useRealTimers();
      }
    });

    it('should persist the reservation and record the transport outcome of the occurrence', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-12-04T22:40:00Z'));
      try {
        const task = fixedTextTask({ timezone: 'UTC' });
        vi.mocked(mockScheduleManager.get).mockResolvedValue(task);
        const sendMessage = vi.fn().mockResolvedValue('om_fixed_1');
        const deliveryStore = {
          reserve: vi.fn().mockResolvedValue({ kind: 'reserved' }),
          settle: vi.fn().mockResolvedValue(undefined),
        } as unknown as FixedTextDeliveryStore;
        const laneScheduler = new Scheduler({
          scheduleManager: mockScheduleManager,
          callbacks: { sendMessage },
          inputMessageRouter: mockRouter,
          jobFactory: testJobFactory,
          deliveryStore,
        });
        laneScheduler.addTask(task);

        void laneScheduler.getActiveJobs()[0].job.fireOnTick();
        await vi.waitFor(() => {
          expect(sendMessage).toHaveBeenCalledTimes(1);
        }, { timeout: 2000 });
        await flushPending(8);
        expect(deliveryStore.reserve).toHaveBeenCalledWith('fixed-1', 'fixed-1@2026-12-04T22:40+00:00');
        expect(deliveryStore.settle).toHaveBeenCalledWith('fixed-1', 'fixed-1@2026-12-04T22:40+00:00', 'accepted', { messageId: 'om_fixed_1' });

        // A rejected transport settles the next occurrence as rejected, once.
        sendMessage.mockRejectedValueOnce(new Error('feishu 500'));
        vi.setSystemTime(new Date('2026-12-04T22:41:00Z'));
        await expectNoUnhandledRejection(async () => {
          void laneScheduler.getActiveJobs()[0].job.fireOnTick();
          await flushPending(8);
        });
        // Body, then the independent failure alert on the rejected occurrence's key.
        await vi.waitFor(() => {
          expect(sendMessage).toHaveBeenCalledTimes(3);
        }, { timeout: 2000 });
        expect(sendMessage.mock.calls[2][1]).toContain('fixed-1@2026-12-04T22:41+00:00');
        expect(deliveryStore.settle).toHaveBeenLastCalledWith('fixed-1', 'fixed-1@2026-12-04T22:41+00:00', 'rejected', { reason: 'Error' });
      } finally {
        vi.useRealTimers();
      }
    });

    it('should stop waiting on a hung transport, record uncertain, release the lane and never resend the occurrence', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-12-04T22:40:00Z'));
      try {
        const task = fixedTextTask({ timezone: 'UTC' });
        vi.mocked(mockScheduleManager.get).mockResolvedValue(task);
        // The first call hangs until the test releases it; later calls answer.
        let releaseFirst!: (messageId: string | void) => void;
        let calls = 0;
        const sendMessage = vi.fn().mockImplementation(
          () => (++calls === 1
            ? new Promise<string | void>((resolve) => { releaseFirst = resolve; })
            : Promise.resolve('om_fixed_2')),
        );
        const deliveryStore = {
          reserve: vi.fn().mockResolvedValue({ kind: 'reserved' }),
          settle: vi.fn().mockResolvedValue(undefined),
        } as unknown as FixedTextDeliveryStore;
        const laneScheduler = new Scheduler({
          scheduleManager: mockScheduleManager,
          callbacks: { sendMessage },
          inputMessageRouter: mockRouter,
          jobFactory: testJobFactory,
          deliveryStore,
          outboundDeliveryTimeoutMs: 200,
        });
        laneScheduler.addTask(task);

        void laneScheduler.getActiveJobs()[0].job.fireOnTick();
        await vi.waitFor(() => {
          expect(deliveryStore.settle).toHaveBeenCalledWith(
            'fixed-1', 'fixed-1@2026-12-04T22:40+00:00', 'uncertain', { reason: 'transport-timeout' },
          );
        }, { timeout: 2000 });
        // The independent failure alert follows on the original occurrence
        // key (Issue #5777 ⑤) — a notice, distinct from the reminder body.
        await vi.waitFor(() => {
          expect(sendMessage).toHaveBeenCalledTimes(2);
        }, { timeout: 2000 });
        expect(sendMessage.mock.calls[1][0]).toBe('oc_busy');
        expect(sendMessage.mock.calls[1][1]).toContain('fixed-1@2026-12-04T22:40+00:00');
        expect(sendMessage.mock.calls[1][1]).toContain('不会自动重发');
        expect(sendMessage.mock.calls[1][1]).not.toBe(task.text);
        await flushPending(8);

        // The lane is free again: the next minute is a new, independent occurrence.
        vi.setSystemTime(new Date('2026-12-04T22:41:00Z'));
        void laneScheduler.getActiveJobs()[0].job.fireOnTick();
        await vi.waitFor(() => {
          expect(sendMessage).toHaveBeenCalledTimes(3);
        }, { timeout: 2000 });
        await flushPending(8);
        expect(deliveryStore.settle).toHaveBeenLastCalledWith(
          'fixed-1', 'fixed-1@2026-12-04T22:41+00:00', 'accepted', { messageId: 'om_fixed_2' },
        );

        // A late answer for the timed-out occurrence only logs: the record
        // stays `uncertain` (one settle per key) and nothing is resent.
        releaseFirst('om_late_1');
        await flushPending(8);
        expect(sendMessage).toHaveBeenCalledTimes(3);
        const settledKeys = vi.mocked(deliveryStore.settle).mock.calls.map(([, key]) => key);
        expect(settledKeys.filter((key) => key === 'fixed-1@2026-12-04T22:40+00:00')).toHaveLength(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('should raise one independent failure alert on the occurrence key for an uncertain delivery, never a resend of the body', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-12-04T22:40:00Z'));
      try {
        const task = fixedTextTask({ timezone: 'UTC' });
        vi.mocked(mockScheduleManager.get).mockResolvedValue(task);
        // The body hangs forever; the alert answers at once.
        const sendMessage = vi.fn().mockImplementation(
          (_chatId: string, message: string) => (message === task.text
            ? new Promise<string | void>(() => {})
            : Promise.resolve('om_alert_1')),
        );
        const deliveryStore = {
          reserve: vi.fn().mockResolvedValue({ kind: 'reserved' }),
          settle: vi.fn().mockResolvedValue(undefined),
        } as unknown as FixedTextDeliveryStore;
        const laneScheduler = new Scheduler({
          scheduleManager: mockScheduleManager,
          callbacks: { sendMessage },
          inputMessageRouter: mockRouter,
          jobFactory: testJobFactory,
          deliveryStore,
          outboundDeliveryTimeoutMs: 200,
        });
        laneScheduler.addTask(task);

        await expectNoUnhandledRejection(async () => {
          void laneScheduler.getActiveJobs()[0].job.fireOnTick();
          await flushPending(8);
        });
        await vi.waitFor(() => {
          expect(sendMessage).toHaveBeenCalledTimes(2);
        }, { timeout: 2000 });
        await flushPending(8);

        const bodyCalls = sendMessage.mock.calls.filter(([, message]) => message === task.text);
        const alertCalls = sendMessage.mock.calls.filter(([, message]) => message !== task.text);
        expect(bodyCalls).toHaveLength(1);
        expect(alertCalls).toHaveLength(1);
        const [[alertChat, alertText]] = alertCalls;
        expect(alertChat).toBe('oc_busy');
        expect(alertText).toContain('⚠️ 定时提醒「Fixed reminder」未送达');
        expect(alertText).toContain('原定发生 fixed-1@2026-12-04T22:40+00:00');
        expect(alertText).toContain('投递结果未知');
        expect(alertText).toContain('该次提醒不会自动重发');
        // The record is the outcome, not the alert: one settle, `uncertain`.
        expect(deliveryStore.settle).toHaveBeenCalledTimes(1);
        expect(deliveryStore.settle).toHaveBeenCalledWith(
          'fixed-1', 'fixed-1@2026-12-04T22:40+00:00', 'uncertain', { reason: 'transport-timeout' },
        );
        expect(laneScheduler.isTaskRunning('fixed-1')).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });

    it('should surface no unhandled rejection when the timed-out transport fails late', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-12-04T22:40:00Z'));
      try {
        const task = fixedTextTask({ timezone: 'UTC' });
        vi.mocked(mockScheduleManager.get).mockResolvedValue(task);
        let rejectTransport!: (error: Error) => void;
        // Only the body hangs; the failure alert (Issue #5777 ⑤) answers at once.
        const sendMessage = vi.fn().mockImplementation(
          (_chatId: string, message: string) => (message === task.text
            ? new Promise<string | void>((_resolve, reject) => { rejectTransport = reject; })
            : Promise.resolve('om_alert_1')),
        );
        const deliveryStore = {
          reserve: vi.fn().mockResolvedValue({ kind: 'reserved' }),
          settle: vi.fn().mockResolvedValue(undefined),
        } as unknown as FixedTextDeliveryStore;
        const laneScheduler = new Scheduler({
          scheduleManager: mockScheduleManager,
          callbacks: { sendMessage },
          inputMessageRouter: mockRouter,
          jobFactory: testJobFactory,
          deliveryStore,
          outboundDeliveryTimeoutMs: 200,
        });
        laneScheduler.addTask(task);

        await expectNoUnhandledRejection(async () => {
          void laneScheduler.getActiveJobs()[0].job.fireOnTick();
          await vi.waitFor(() => {
            expect(deliveryStore.settle).toHaveBeenCalledTimes(1);
          }, { timeout: 2000 });
          rejectTransport(new Error('transport died after the wait ended'));
          await flushPending(8);
        });
        expect(deliveryStore.settle).toHaveBeenLastCalledWith(
          'fixed-1', 'fixed-1@2026-12-04T22:40+00:00', 'uncertain', { reason: 'transport-timeout' },
        );
        // The failure alert is the second send; the late rejection adds none.
        expect(sendMessage).toHaveBeenCalledTimes(2);
        expect(sendMessage.mock.calls[1][1]).toContain('fixed-1@2026-12-04T22:40+00:00');
      } finally {
        vi.useRealTimers();
      }
    });

    it('should leave the body unattempted when the occurrence reservation cannot be persisted', async () => {
      const task = fixedTextTask();
      vi.mocked(mockScheduleManager.get).mockResolvedValue(task);
      const sendMessage = vi.fn().mockResolvedValue(undefined);
      const deliveryStore = {
        reserve: vi.fn().mockResolvedValue({ kind: 'persist-failed' }),
        settle: vi.fn().mockResolvedValue(undefined),
      } as unknown as FixedTextDeliveryStore;
      const laneScheduler = new Scheduler({
        scheduleManager: mockScheduleManager,
        callbacks: { sendMessage },
        inputMessageRouter: mockRouter,
        jobFactory: testJobFactory,
        deliveryStore,
      });
      laneScheduler.addTask(task);

      await expectNoUnhandledRejection(async () => {
        void laneScheduler.getActiveJobs()[0].job.fireOnTick();
        await flushPending(8);
      });
      // No body attempt — the only send is the independent failure alert on
      // the occurrence key (Issue #5777 ⑤).
      expect(sendMessage).toHaveBeenCalledTimes(1);
      expect(sendMessage.mock.calls[0][0]).toBe('oc_busy');
      expect(sendMessage.mock.calls[0][1]).not.toBe(task.text);
      expect(sendMessage.mock.calls[0][1]).toMatch(/fixed-1@\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/);
      expect(sendMessage.mock.calls[0][1]).toContain('不会自动重发');
      // Nothing was attempted, so there is no outcome to record.
      expect(deliveryStore.settle).not.toHaveBeenCalled();
      expect(laneScheduler.isTaskRunning('fixed-1')).toBe(false);
    });

    it('should never resend an occurrence that a previous process already attempted', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-12-04T22:40:00Z'));
      const dir = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'fixed-text-lane-'));
      try {
        const sendMessage = vi.fn().mockResolvedValue(undefined);
        const recordFile = path.join(dir, 'fixed-1.json');
        const settledStateOnDisk = async (occurrenceKey: string): Promise<string | undefined> => {
          const parsed = JSON.parse(await fsPromises.readFile(recordFile, 'utf-8')) as {
            deliveries: { occurrenceKey: string; state: string }[];
          };
          return parsed.deliveries.find((record) => record.occurrenceKey === occurrenceKey)?.state;
        };
        // The previous process died while sending this occurrence: its
        // reservation is still `reserved` on disk.
        const previous = new FixedTextDeliveryStore({ dir });
        await previous.reserve('fixed-1', 'fixed-1@2026-12-04T22:40+00:00');

        const createPersistedScheduler = (): Scheduler => new Scheduler({
          scheduleManager: mockScheduleManager,
          callbacks: { sendMessage },
          inputMessageRouter: mockRouter,
          jobFactory: testJobFactory,
          deliveryStore: new FixedTextDeliveryStore({ dir }),
        });
        vi.mocked(mockScheduleManager.get).mockResolvedValue(fixedTextTask({ timezone: 'UTC' }));
        const laneScheduler = createPersistedScheduler();
        laneScheduler.addTask(fixedTextTask({ timezone: 'UTC' }));

        // Same occurrence: settled as uncertain by this start, never resent.
        // (The store does real file I/O; wait for the recovery to land on disk.)
        void laneScheduler.getActiveJobs()[0].job.fireOnTick();
        await vi.waitFor(() => expect(settledStateOnDisk('fixed-1@2026-12-04T22:40+00:00')).resolves.toBe('uncertain'), { timeout: 2000 });
        await flushPending();
        expect(sendMessage).not.toHaveBeenCalled();

        // The next minute is a new occurrence and is delivered once; its
        // outcome is persisted before the lane is released.
        vi.setSystemTime(new Date('2026-12-04T22:41:00Z'));
        void laneScheduler.getActiveJobs()[0].job.fireOnTick();
        await vi.waitFor(() => {
          expect(sendMessage).toHaveBeenCalledTimes(1);
        }, { timeout: 2000 });
        await vi.waitFor(() => expect(settledStateOnDisk('fixed-1@2026-12-04T22:41+00:00')).resolves.toBe('accepted'), { timeout: 2000 });

        // A restart (same records, same minute) does not deliver it again.
        // Negative check behind real file I/O: give the skipped delivery time
        // to reach its decision before asserting that nothing was sent.
        const restarted = createPersistedScheduler();
        restarted.addTask(fixedTextTask({ timezone: 'UTC' }));
        void restarted.getActiveJobs()[0].job.fireOnTick();
        await new Promise<void>((resolve) => { setTimeout(resolve, 150); });
        await flushPending();
        expect(sendMessage).toHaveBeenCalledTimes(1);
        const records = await new FixedTextDeliveryStore({ dir }).list('fixed-1');
        expect(records.map((record) => [record.occurrenceKey, record.state])).toEqual([
          ['fixed-1@2026-12-04T22:41+00:00', 'accepted'],
          ['fixed-1@2026-12-04T22:40+00:00', 'uncertain'],
        ]);
      } finally {
        vi.useRealTimers();
        await fsPromises.rm(dir, { recursive: true, force: true });
      }
    });

    it.each([
      ['definition changed', { text: 'Changed body' }],
      ['recipient changed', { chatId: 'oc_other' }],
      ['schedule disabled', { enabled: false }],
    ])('should leave the body unattempted when %s before the transport call', async (_case, overrides) => {
      vi.mocked(mockScheduleManager.get).mockResolvedValue(fixedTextTask(overrides));
      const sendMessage = vi.fn().mockResolvedValue(undefined);
      const laneScheduler = createLaneScheduler({ sendMessage });
      laneScheduler.addTask(fixedTextTask());

      void laneScheduler.getActiveJobs()[0].job.fireOnTick();
      await flushPending(8);

      expect(sendMessage).not.toHaveBeenCalled();
      expect(mockRouterAsMock.route).not.toHaveBeenCalled();
      expect(laneScheduler.isTaskRunning('fixed-1')).toBe(false);
    });

    it('should remove the stale cron job without a body attempt when the schedule file is gone', async () => {
      vi.mocked(mockScheduleManager.get).mockResolvedValue(undefined);
      const sendMessage = vi.fn().mockResolvedValue(undefined);
      const laneScheduler = createLaneScheduler({ sendMessage });
      laneScheduler.addTask(fixedTextTask());

      void laneScheduler.getActiveJobs()[0].job.fireOnTick();
      await vi.waitFor(() => {
        expect(laneScheduler.getActiveJobs()).toHaveLength(0);
      }, { timeout: 2000 });
      expect(sendMessage).not.toHaveBeenCalled();
    });

    it('should record a rejected transport outcome without retrying or an unhandled rejection', async () => {
      const task = fixedTextTask();
      vi.mocked(mockScheduleManager.get).mockResolvedValue(task);
      const sendMessage = vi.fn().mockRejectedValue(new Error('feishu 500'));
      const failureStore = {
        recordFailure: vi.fn().mockResolvedValue(1),
        recordSuccess: vi.fn().mockResolvedValue(undefined),
        getStreak: vi.fn().mockResolvedValue(0),
      } as unknown as TaskFailureStore;
      const laneScheduler = new Scheduler({
        scheduleManager: mockScheduleManager,
        callbacks: { sendMessage },
        inputMessageRouter: mockRouter,
        jobFactory: testJobFactory,
        failureStore,
      });
      laneScheduler.addTask(task);

      await expectNoUnhandledRejection(async () => {
        void laneScheduler.getActiveJobs()[0].job.fireOnTick();
        await flushPending(8);
      });

      // Body, then the independent failure alert on the occurrence key
      // (Issue #5777 ⑤); the rejecting transport refuses the alert too —
      // logged, never surfaced, the record stays `rejected`.
      expect(sendMessage).toHaveBeenCalledTimes(2);
      expect(sendMessage.mock.calls[1][0]).toBe('oc_busy');
      expect(sendMessage.mock.calls[1][1]).toContain('定时提醒「Fixed reminder」未送达');
      expect(sendMessage.mock.calls[1][1]).toMatch(/fixed-1@\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/);
      expect(sendMessage.mock.calls[1][1]).toContain('传输拒绝(Error)');
      expect(failureStore.recordFailure).toHaveBeenCalledWith('fixed-1');
      expect(failureStore.recordSuccess).not.toHaveBeenCalled();
    });

    it('should keep the transport outcome when the failure-streak store itself fails', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-12-04T22:40:00Z'));
      try {
        const task = fixedTextTask({ timezone: 'UTC' });
        vi.mocked(mockScheduleManager.get).mockResolvedValue(task);
        const sendMessage = vi.fn().mockResolvedValue(undefined);
        const failureStore = {
          recordFailure: vi.fn().mockRejectedValue(new Error('EIO')),
          recordSuccess: vi.fn().mockRejectedValue(new Error('EIO')),
          getStreak: vi.fn().mockResolvedValue(0),
        } as unknown as TaskFailureStore;
        const laneScheduler = new Scheduler({
          scheduleManager: mockScheduleManager,
          callbacks: { sendMessage },
          inputMessageRouter: mockRouter,
          jobFactory: testJobFactory,
          failureStore,
        });
        laneScheduler.addTask(task);

        // 1) accepted: the streak store failing must not count a rejection.
        await expectNoUnhandledRejection(async () => {
          void laneScheduler.getActiveJobs()[0].job.fireOnTick();
          await flushPending(8);
        });
        expect(sendMessage).toHaveBeenCalledTimes(1);
        expect(failureStore.recordSuccess).toHaveBeenCalledTimes(1);
        expect(failureStore.recordFailure).not.toHaveBeenCalled();

        // 2) rejected (next occurrence): a failing store must not surface an
        // unhandled rejection.
        sendMessage.mockRejectedValueOnce(new Error('feishu 500'));
        vi.setSystemTime(new Date('2026-12-04T22:41:00Z'));
        await expectNoUnhandledRejection(async () => {
          void laneScheduler.getActiveJobs()[0].job.fireOnTick();
          await flushPending(8);
        });
        // Body, then the independent failure alert on the rejected occurrence's key.
        await vi.waitFor(() => {
          expect(sendMessage).toHaveBeenCalledTimes(3);
        }, { timeout: 2000 });
        expect(sendMessage.mock.calls[2][1]).toContain('fixed-1@2026-12-04T22:41+00:00');
        expect(failureStore.recordFailure).toHaveBeenCalledTimes(1);
        expect(laneScheduler.isTaskRunning('fixed-1')).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('executeTask stale job detection (Issue #3929)', () => {
    it('should remove cron job and skip execution when schedule file is deleted', async () => {
      // scheduleManager.get() returns undefined = file no longer exists
      vi.mocked(mockScheduleManager.get).mockResolvedValue(undefined);

      const task = createTask({ id: 'stale-1' });
      scheduler.addTask(task);
      expect(scheduler.getActiveJobs()).toHaveLength(1);

      const jobs = scheduler.getActiveJobs();
      void jobs[0].job.fireOnTick();

      // Wait for the stale detection to run
      await vi.waitFor(() => {
        expect(scheduler.getActiveJobs()).toHaveLength(0);
      }, { timeout: 2000 });

      // Router should NOT have been called
      expect(mockRouterAsMock.route).not.toHaveBeenCalled();
      // Task should not be in running state
      expect(scheduler.isTaskRunning('stale-1')).toBe(false);
    });

    it('should execute normally when schedule file still exists', async () => {
      // scheduleManager.get() returns the task = file still exists
      const task = createTask({ id: 'fresh-1' });
      vi.mocked(mockScheduleManager.get).mockResolvedValue(task);

      scheduler.addTask(task);

      const jobs = scheduler.getActiveJobs();
      void jobs[0].job.fireOnTick();

      await vi.waitFor(() => {
        expect(mockRouterAsMock.route).toHaveBeenCalledTimes(1);
      }, { timeout: 2000 });

      // Job should still be active
      expect(scheduler.getActiveJobs()).toHaveLength(1);
    });

    it('should remove cron job and clean up when scheduleManager.get() throws', async () => {
      // scheduleManager.get() throws (e.g., disk I/O error)
      vi.mocked(mockScheduleManager.get).mockRejectedValue(new Error('EIO: i/o error'));

      const task = createTask({ id: 'error-1' });
      scheduler.addTask(task);
      expect(scheduler.getActiveJobs()).toHaveLength(1);

      const jobs = scheduler.getActiveJobs();
      void jobs[0].job.fireOnTick();

      // Wait for the error handling to complete
      await vi.waitFor(() => {
        expect(scheduler.getActiveJobs()).toHaveLength(0);
      }, { timeout: 2000 });

      // Router should NOT have been called
      expect(mockRouterAsMock.route).not.toHaveBeenCalled();
      // Task should not be in running state
      expect(scheduler.isTaskRunning('error-1')).toBe(false);
    });
  });

  describe('executeTask timeout protection (Issue #3894)', () => {
    it('should timeout when InputMessageRouter.route hangs beyond default timeout', async () => {
      // Route never resolves
      mockRouterAsMock.route.mockReturnValueOnce(new Promise(() => {}));

      const task = createTask({ id: 'timeout-1', timeoutMs: 100 });
      scheduler.addTask(task);

      const jobs = scheduler.getActiveJobs();
      void jobs[0].job.fireOnTick();

      await vi.waitFor(() => {
        expect(mockCallbacks.sendMessage).toHaveBeenCalledWith(
          'oc_test',
          expect.stringContaining('执行超时'),
        );
      }, { timeout: 3000 });

      // Task should be cleared from running state after timeout
      expect(scheduler.isTaskRunning('timeout-1')).toBe(false);
    });

    it('should use default timeout when task has no timeoutMs', async () => {
      mockRouterAsMock.route.mockResolvedValueOnce(undefined);

      const task = createTask({ id: 'timeout-default' });
      scheduler.addTask(task);

      const jobs = scheduler.getActiveJobs();
      void jobs[0].job.fireOnTick();

      // Should complete normally (route resolves before 5-minute default)
      await vi.waitFor(() => {
        expect(mockRouterAsMock.route).toHaveBeenCalledTimes(1);
      }, { timeout: 2000 });
    });

    it('should clear running state after timeout', async () => {
      mockRouterAsMock.route.mockReturnValueOnce(new Promise(() => {}));

      const task = createTask({ id: 'timeout-cleanup', timeoutMs: 50 });
      scheduler.addTask(task);

      const jobs = scheduler.getActiveJobs();
      void jobs[0].job.fireOnTick();

      // Wait for timeout to occur and running state to clear
      await vi.waitFor(() => {
        expect(scheduler.isTaskRunning('timeout-cleanup')).toBe(false);
      }, { timeout: 2000 });
    });

    it('retains live-session turn ownership after wait timeout until its actual completion', async () => {
      let finish!: () => void;
      mockRouterAsMock.route.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }));
      // Second call succeeds
      mockRouterAsMock.route.mockResolvedValueOnce(undefined);

      const task = createTask({ id: 'timeout-retry', timeoutMs: 50, freshSession: false });
      scheduler.addTask(task);

      const jobs = scheduler.getActiveJobs();

      // First trigger — will timeout
      void jobs[0].job.fireOnTick();
      await vi.waitFor(() => expect(mockRouterAsMock.route).toHaveBeenCalledTimes(1));
      await vi.waitFor(() => {
        expect(scheduler.isTaskRunning('timeout-retry')).toBe(false);
      }, { timeout: 2000 });

      // Timeout ended the caller's wait, while the original turn still owns the task.
      void jobs[0].job.fireOnTick();
      await flushPending();
      expect(mockRouterAsMock.route).toHaveBeenCalledTimes(1);
      expect(mockRouterAsMock.route.mock.calls[0][0].agentSession).toBeUndefined();
      finish();
      await flushPending();
      void jobs[0].job.fireOnTick();
      await vi.waitFor(() => {
        expect(mockRouterAsMock.route).toHaveBeenCalledTimes(2);
      }, { timeout: 2000 });
    });

    it('should send specific timeout message with duration', async () => {
      mockRouterAsMock.route.mockReturnValueOnce(new Promise(() => {}));

      const task = createTask({ id: 'timeout-msg', name: 'Report Gen', timeoutMs: 100 });
      scheduler.addTask(task);

      const jobs = scheduler.getActiveJobs();
      void jobs[0].job.fireOnTick();

      // Wait for the timeout notification specifically
      await vi.waitFor(() => {
        const {calls} = vi.mocked(mockCallbacks.sendMessage).mock;
        const timeoutCall = calls.find(c => c[1].includes('执行超时'));
        expect(timeoutCall).toBeDefined();
      }, { timeout: 3000 });

      const {calls} = vi.mocked(mockCallbacks.sendMessage).mock;
      const timeoutCall = calls.find(c => c[1].includes('执行超时'));
      expect(timeoutCall![1]).toContain('Report Gen');
    });

    it('should record cooldown even after timeout', async () => {
      const mockCooldownManager = {
        isInCooldown: vi.fn().mockResolvedValue(false),
        recordExecution: vi.fn().mockResolvedValue(undefined),
        getCooldownStatus: vi.fn().mockResolvedValue(null),
        clearCooldown: vi.fn().mockResolvedValue(true),
      } as unknown as CooldownManager;

      mockRouterAsMock.route.mockReturnValueOnce(new Promise(() => {}));

      const cooldownScheduler = new Scheduler({
        scheduleManager: mockScheduleManager,
        callbacks: mockCallbacks,
        cooldownManager: mockCooldownManager,
        inputMessageRouter: mockRouter,
        jobFactory: testJobFactory,
      });

      const task = createTask({ id: 'timeout-cd', timeoutMs: 50, cooldownPeriod: 60000 });
      cooldownScheduler.addTask(task);

      const jobs = cooldownScheduler.getActiveJobs();
      void jobs[0].job.fireOnTick();

      await vi.waitFor(() => {
        expect(mockCooldownManager.recordExecution).toHaveBeenCalledWith('timeout-cd', 60000);
      }, { timeout: 2000 });
    });
  });

  describe('TaskTimeoutError', () => {
    it('should have correct properties', () => {
      const err = new TaskTimeoutError('my-task', 300000);
      expect(err.name).toBe('TaskTimeoutError');
      expect(err.taskId).toBe('my-task');
      expect(err.timeoutMs).toBe(300000);
      expect(err.message).toContain('my-task');
      expect(err.message).toContain('5');
      expect(err).toBeInstanceOf(Error);
    });
  });

  describe('executeTask agent busy check (Issue #3931, #4102)', () => {
    it('skips a scheduled task when another scheduled execution owns the same chat', async () => {
      const concurrentScheduler = new Scheduler({
        scheduleManager: mockScheduleManager,
        callbacks: mockCallbacks,
        inputMessageRouter: mockRouter,
        jobFactory: testJobFactory,
      });

      // Use a task that hangs on route to keep it "running"
      const hangingRoute: Promise<void> = new Promise(() => {}); // never resolves
      mockRouterAsMock.route.mockReturnValueOnce(hangingRoute);

      const task1 = createTask({ id: 'block-running' });
      const task2 = createTask({ id: 'block-skip' });
      concurrentScheduler.addTask(task1);
      concurrentScheduler.addTask(task2);

      // Fire task1 first
      const jobs = concurrentScheduler.getActiveJobs();
      void jobs[0].job.fireOnTick();

      // Wait for task1 to start running
      await vi.waitFor(() => {
        expect(concurrentScheduler.isTaskRunning('block-running')).toBe(true);
      }, { timeout: 2000 });

      // Fire task2 while task1 owns the same chat.
      void jobs[1].job.fireOnTick();

      // Deterministic drain instead of a fixed 200ms wait (Issue #4394 part 3):
      // the same-chat admission decision is synchronous in executeTask.
      await flushPending();

      // Task2 should not have been routed
      expect(mockRouterAsMock.route).toHaveBeenCalledTimes(1);
      expect(concurrentScheduler.isTaskRunning('block-skip')).toBe(false);
    });

    it('executes when no other scheduled execution owns the chat', async () => {
      const task = createTask({ id: 'idle-1' });
      scheduler.addTask(task);

      const jobs = scheduler.getActiveJobs();
      void jobs[0].job.fireOnTick();

      await vi.waitFor(() => {
        expect(mockRouterAsMock.route).toHaveBeenCalledTimes(1);
      }, { timeout: 2000 });
    });

    it('allows tasks for different chats to run concurrently', async () => {
      const concurrentScheduler = new Scheduler({
        scheduleManager: mockScheduleManager,
        callbacks: mockCallbacks,
        inputMessageRouter: mockRouter,
        jobFactory: testJobFactory,
      });

      // Keep the first chat's task running.
      const hangingRoute: Promise<void> = new Promise(() => {}); // never resolves
      mockRouterAsMock.route.mockReturnValueOnce(hangingRoute);

      const firstChatTask = createTask({ id: 'block-1' });
      const otherChatTask = createTask({ id: 'other-chat-1', chatId: 'oc_other' });
      concurrentScheduler.addTask(firstChatTask);
      concurrentScheduler.addTask(otherChatTask);

      const jobs = concurrentScheduler.getActiveJobs();
      // Fire the first chat's task.
      void jobs[0].job.fireOnTick();

      await vi.waitFor(() => {
        expect(concurrentScheduler.isTaskRunning('block-1')).toBe(true);
      }, { timeout: 2000 });

      // The second chat can execute independently.
      void jobs[1].job.fireOnTick();

      await vi.waitFor(() => {
        expect(mockRouterAsMock.route).toHaveBeenCalledTimes(2);
      }, { timeout: 2000 });
    });
  });

  // Issue #5763: lifecycle hooks for the occurrence ledger. Only `Date` is
  // faked (no timer faking): start()/stop() capture instants via `new Date()`,
  // while the real scheduler/store mechanics stay untouched.
  describe('occurrence ledger lifecycle (Issue #5763)', () => {
    const daily = createTask({ id: 'morning-report', cron: '0 8 * * *', timezone: 'Asia/Shanghai' });
    const at8 = '2026-11-25T00:00:00.000Z'; // 08:00 Asia/Shanghai
    let dir: string;
    let store: OccurrenceStore;

    beforeEach(async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      dir = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'sched-occ-'));
      store = new OccurrenceStore({ dir });
      mockScheduleManager.listEnabled = vi.fn().mockResolvedValue([daily]) as ScheduleManager['listEnabled'];
    });
    afterEach(async () => {
      await scheduler.stop(0).catch(() => {});
      vi.useRealTimers();
      await fsPromises.rm(dir, { recursive: true, force: true });
    });

    const withStore = (occurrenceStore: OccurrenceStore) => new Scheduler({
      scheduleManager: mockScheduleManager, callbacks: mockCallbacks, inputMessageRouter: mockRouter,
      jobFactory: testJobFactory, occurrenceStore,
    });

    it('clean stop before the instant, restore after it: the straddled occurrence is registered missed once', async () => {
      vi.setSystemTime(new Date('2026-11-24T23:01:00Z'));
      const before = withStore(store);
      await before.start();
      await before.stop(0);
      expect((await store.getLifecycle()).stoppedAt).toBe('2026-11-24T23:01:00.000Z');

      vi.setSystemTime(new Date('2026-11-25T00:24:00Z'));
      const after = withStore(store);
      await after.start();
      expect(await store.get('morning-report', at8)).toMatchObject({ status: 'missed', delivery: 'not-applicable' });

      // Consecutive restart: same single record, start instant moves forward, nothing re-executed.
      vi.setSystemTime(new Date('2026-11-25T00:30:00Z'));
      const again = withStore(store);
      await again.start();
      expect([...(await store.all()).keys()].filter((k) => k === `morning-report@${at8}`)).toHaveLength(1);
      expect((await store.getLifecycle()).startedAt).toBe('2026-11-25T00:30:00.000Z');
      expect(mockRouterAsMock.route).not.toHaveBeenCalled();
    });

    it('no clean stop (crash): nothing is registered as missed or failed; the evidence gap stays explicit', async () => {
      vi.setSystemTime(new Date('2026-11-25T00:24:00Z'));
      await withStore(store).start();
      expect(await store.get('morning-report', at8)).toBeUndefined();
      expect(await store.getLifecycle()).toEqual({ startedAt: '2026-11-25T00:24:00.000Z' });
    });

    it('a stale stop older than the previous start is not stop evidence after an unclean end', async () => {
      await fsPromises.writeFile(
        path.join(dir, 'lifecycle.json'),
        JSON.stringify({ startedAt: '2026-11-24T22:00:00Z', stoppedAt: '2026-11-24T01:00:00Z' }),
        'utf-8',
      );
      const restartedStore = new OccurrenceStore({ dir });
      vi.setSystemTime(new Date('2026-11-25T00:24:00Z'));
      await withStore(restartedStore).start();
      expect(await restartedStore.get('morning-report', at8)).toBeUndefined();
    });

    it('an unwritable ledger never blocks start or stop', async () => {
      await fsPromises.writeFile(path.join(dir, 'blocked'), 'not a dir', 'utf-8');
      const blocked = new OccurrenceStore({ dir: path.join(dir, 'blocked') });
      vi.setSystemTime(new Date('2026-11-25T00:24:00Z'));
      const s = withStore(blocked);
      await s.start();
      expect(s.isRunning()).toBe(true);
      await s.stop(0);
      expect(blocked.degraded).toBe(true);
    });
  });

  describe('occurrence ledger tick path (Issue #5763)', () => {
    const firedAt = new Date('2026-11-25T00:00:00Z'); // a `* * * * *` fire instant in every zone
    const scheduledFor = '2026-11-25T00:00:00.000Z';
    const ledgerTask = () => createTask({ id: 'tick-ledger', name: 'Ledger Task', timezone: 'Asia/Shanghai' });
    let dir: string;
    let store: OccurrenceStore;

    beforeEach(async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(firedAt);
      dir = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'sched-occ-tick-'));
      store = new OccurrenceStore({ dir });
      mockScheduleManager.get = vi.fn().mockResolvedValue(ledgerTask()) as ScheduleManager['get'];
    });
    afterEach(async () => {
      await scheduler.stop(0).catch(() => {});
      vi.useRealTimers();
      await fsPromises.rm(dir, { recursive: true, force: true });
    });

    const withLedger = (task = ledgerTask()) => {
      const s = new Scheduler({
        scheduleManager: mockScheduleManager, callbacks: mockCallbacks, inputMessageRouter: mockRouter,
        jobFactory: testJobFactory, occurrenceStore: store,
      });
      s.addTask(task);
      return s;
    };
    const fire = (s: Scheduler) => { void s.getActiveJobs()[0].job.fireOnTick(); };
    const recorded = () => store.get('tick-ledger', scheduledFor);

    it('a fired tick is recorded executing at its fire instant, then completed when the turn ends', async () => {
      let release!: () => void;
      mockRouterAsMock.route.mockImplementationOnce(() => new Promise<void>((resolve) => { release = resolve; }));
      const s = withLedger();
      fire(s);
      await vi.waitFor(() => expect(recorded()).resolves.toMatchObject({
        status: 'executing', evidence: 'tick-admitted', delivery: 'not-applicable',
        scheduledFor, timezone: 'Asia/Shanghai', cron: '* * * * *',
      }));
      release();
      await vi.waitFor(() => expect(recorded()).resolves.toMatchObject({
        status: 'completed', evidence: 'agent-turn-finished', delivery: 'sent',
      }));
      expect([...(await store.all()).keys()]).toEqual([`tick-ledger@${scheduledFor}`]);
    });

    it('a tick that never fired stays unknown inside the current lifetime — not failed, not missed', async () => {
      vi.setSystemTime(new Date('2026-11-24T23:59:00Z'));
      const s = withLedger();
      await s.start();
      vi.setSystemTime(new Date('2026-11-25T00:05:00Z'));
      // The job for 00:00 existed and the scheduler was alive: the tick is simply absent.
      expect(await recorded()).toBeUndefined();
      const classified = classifyOccurrence({
        taskId: 'tick-ledger', scheduledFor, task: ledgerTask(), records: await store.all(),
        evidence: { startedAt: '2026-11-24T23:59:00.000Z' }, now: new Date(),
      });
      expect(classified).toMatchObject({ status: 'unknown', delivery: 'not-applicable', evidence: 'no-record-for-instant-inside-current-lifetime' });
    });

    it('a rejected channel notice does not turn a successful run into a failure: completed + delivery failed', async () => {
      vi.mocked(mockCallbacks.sendMessage).mockRejectedValueOnce(new Error('feishu 500'));
      const s = withLedger();
      fire(s);
      await vi.waitFor(() => expect(recorded()).resolves.toMatchObject({ status: 'completed', delivery: 'failed' }));
      expect(mockRouterAsMock.route).toHaveBeenCalledOnce();
      expect(vi.mocked(mockCallbacks.sendMessage).mock.calls.some(([, text]) => text.startsWith('❌'))).toBe(false);
    });

    it('a failed turn is failed regardless of whether the ❌ notice reached the channel', async () => {
      mockRouterAsMock.route.mockRejectedValueOnce(new Error('route boom'));
      const delivered = withLedger();
      fire(delivered);
      await vi.waitFor(() => expect(recorded()).resolves.toMatchObject({ status: 'failed', delivery: 'sent', evidence: 'agent-turn-ended-with-error' }));
    });

    it('a failed turn whose ❌ notice is rejected keeps both facts: failed + delivery failed', async () => {
      mockRouterAsMock.route.mockRejectedValueOnce(new Error('route boom'));
      vi.mocked(mockCallbacks.sendMessage).mockRejectedValue(new Error('channel down'));
      const s = withLedger();
      fire(s);
      await vi.waitFor(() => expect(recorded()).resolves.toMatchObject({ status: 'failed', delivery: 'failed' }));
    });

    it('a wait timeout is unknown (not failed) and records the ⏱️ notice delivery', async () => {
      mockRouterAsMock.route.mockImplementationOnce(() => new Promise<void>(() => {}));
      const s = withLedger({ ...ledgerTask(), timeoutMs: 30 });
      fire(s);
      await vi.waitFor(() => expect(recorded()).resolves.toMatchObject({ status: 'unknown', delivery: 'sent', evidence: 'wait-timeout-turn-not-cancelled' }), { timeout: 3000 });
    });

    it('a skipped tick (busy chat) is an explicit skipped record', async () => {
      mockCallbacks.isChatBusy = () => true;
      const s = withLedger();
      fire(s);
      await vi.waitFor(() => expect(recorded()).resolves.toMatchObject({ status: 'skipped', delivery: 'not-applicable', evidence: 'skipped-chat-busy' }));
      expect(mockRouterAsMock.route).not.toHaveBeenCalled();
    });

    it('a tick away from any fire instant is kept under an unknown identity instead of being dropped', async () => {
      vi.setSystemTime(new Date('2026-11-25T00:24:00Z')); // 08:24 Asia/Shanghai — no `0 8 * * *` instant in the window
      const daily = createTask({ id: 'tick-ledger', cron: '0 8 * * *', timezone: 'Asia/Shanghai' });
      const s = withLedger(daily);
      fire(s);
      await vi.waitFor(() => expect(store.all()).resolves.toHaveProperty('size', 1));
      const [record] = [...(await store.all()).values()];
      expect(record).toMatchObject({ status: 'completed', scheduledFor: '2026-11-25T00:24:00.000Z', scheduledForLocal: 'unknown', timezone: 'Asia/Shanghai' });
    });

    describe('fixed-text outbound lane (Issue #5777 integration, rework 1)', () => {
      const fixedLedgerTask = (): ScheduledTask => ({ ...ledgerTask(), chatId: 'oc_ledger', text: 'Standup in 10 minutes' });
      const wireFixed = (task = fixedLedgerTask()) => {
        vi.mocked(mockScheduleManager.get).mockResolvedValue(task);
        return withLedger(task);
      };

      it('a delivered fixed-text tick is completed + delivery sent under the same fire instant as prompt ticks', async () => {
        mockCallbacks.isChatBusy = () => true; // the lane ignores the gate; the ledger still records the tick
        const s = wireFixed();
        fire(s);
        await vi.waitFor(() => expect(recorded()).resolves.toMatchObject({
          status: 'completed', evidence: 'fixed-text-accepted', delivery: 'sent',
          taskId: 'tick-ledger', scheduledFor, timezone: 'Asia/Shanghai', cron: '* * * * *',
        }));
        expect(mockRouterAsMock.route).not.toHaveBeenCalled();
        expect([...(await store.all()).keys()]).toEqual([`tick-ledger@${scheduledFor}`]);
      });

      it('a rejected fixed-text transport is failed + delivery failed, naming the transport error', async () => {
        vi.mocked(mockCallbacks.sendMessage).mockRejectedValueOnce(new TypeError('feishu down'));
        const s = wireFixed();
        fire(s);
        await vi.waitFor(() => expect(recorded()).resolves.toMatchObject({
          status: 'failed', evidence: 'fixed-text-rejected:TypeError', delivery: 'failed',
        }));
      });

      it('a hung fixed-text transport is unknown + delivery unknown — not failed, never resent', async () => {
        vi.mocked(mockCallbacks.sendMessage).mockImplementationOnce(() => new Promise<string | void>(() => {}));
        vi.mocked(mockScheduleManager.get).mockResolvedValue(fixedLedgerTask());
        const s = new Scheduler({
          scheduleManager: mockScheduleManager, callbacks: mockCallbacks, inputMessageRouter: mockRouter,
          jobFactory: testJobFactory, occurrenceStore: store, outboundDeliveryTimeoutMs: 100,
        });
        s.addTask(fixedLedgerTask());
        fire(s);
        await vi.waitFor(() => expect(recorded()).resolves.toMatchObject({
          status: 'unknown', evidence: 'fixed-text-transport-timeout', delivery: 'unknown',
        }), { timeout: 3000 });
        expect(vi.mocked(mockCallbacks.sendMessage).mock.calls.filter(([, text]) => text === 'Standup in 10 minutes')).toHaveLength(1);
      });

      it('a tick whose schedule was disabled before the lane ran is skipped with the lane reason, body unattempted', async () => {
        const s = wireFixed(); // the job was registered while enabled…
        vi.mocked(mockScheduleManager.get).mockResolvedValue({ ...fixedLedgerTask(), enabled: false }); // …the lane re-reads it disabled
        fire(s);
        await vi.waitFor(() => expect(recorded()).resolves.toMatchObject({
          status: 'skipped', evidence: 'fixed-text-schedule-disabled', delivery: 'not-applicable',
        }));
        expect(mockCallbacks.sendMessage).not.toHaveBeenCalled();
      });

      it('a duplicate tick of a delivered occurrence does not downgrade its completed record', async () => {
        const s = wireFixed();
        fire(s);
        await vi.waitFor(() => expect(recorded()).resolves.toMatchObject({ status: 'completed', evidence: 'fixed-text-accepted' }));
        fire(s); // same fire instant: the lane finds the occurrence already settled
        await flushPending();
        expect(await recorded()).toMatchObject({ status: 'completed', evidence: 'fixed-text-accepted', delivery: 'sent' });
        expect(vi.mocked(mockCallbacks.sendMessage).mock.calls.filter(([, text]) => text === 'Standup in 10 minutes')).toHaveLength(1);
      });
    });

    it('getOccurrence answers by task ID and an offset-carrying instant; without a ledger it is undefined', async () => {
      const s = withLedger();
      await s.start(); // records this lifetime's startedAt — the classification bracket
      fire(s);
      await vi.waitFor(() => expect(recorded()).resolves.toMatchObject({ status: 'completed' }));
      // 08:00 Asia/Shanghai is the same instant as 00:00Z — the lookup accepts both spellings.
      await expect(s.getOccurrence('tick-ledger', '2026-11-25T08:00:00+08:00')).resolves.toMatchObject({
        taskId: 'tick-ledger', scheduledFor, status: 'completed', scheduledForLocal: '2026-11-25T08:00:00.000+08:00',
      });
      // Not yet due → pending; not recorded with no provable bracket → unknown, never a fabricated result.
      await expect(s.getOccurrence('tick-ledger', '2026-11-25T00:01:00Z')).resolves.toMatchObject({ status: 'pending', evidence: 'not-yet-due' });
      await expect(s.getOccurrence('tick-ledger', '2026-11-24T23:59:00Z')).resolves.toMatchObject({ status: 'unknown', evidence: 'no-record-and-no-clean-stop-boundary' });
      expect(await scheduler.getOccurrence('tick-ledger', scheduledFor)).toBeUndefined();
    });
  });
});

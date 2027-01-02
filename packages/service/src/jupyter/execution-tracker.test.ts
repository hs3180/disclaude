import { describe, expect, it, vi } from 'vitest';
import { executionTerminalStates, trackExecution, type ExecutionProgress } from './execution-tracker.js';

const run = { notebookId: 'owned', runId: 'run-1' };

function status(state: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { runId: 'run-1', state, source: 'live', stdout: { text: '', totalBytes: 0, nextCursor: 'c' }, ...extra };
}

describe('trackExecution (#5750)', () => {
  it('reports one progress record per poll and ends on the terminal state', async () => {
    const observe = vi
      .fn()
      .mockResolvedValueOnce(status('running', { stdout: { text: 'a', totalBytes: 1, nextCursor: 'c1' } }))
      .mockResolvedValueOnce(
        status('running', { stdout: { text: 'bc', totalBytes: 3, nextCursor: 'c3' } })
      )
      .mockResolvedValueOnce(status('completed', { result: { executionCount: 7 } }));
    const seen: ExecutionProgress[] = [];
    const result = (await trackExecution(run, {
      timeoutSeconds: 5,
      intervalSeconds: 0.001,
      signal: new AbortController().signal,
      observe,
      onProgress: (progress) => seen.push(progress),
    })) as { wait: { state: string }; polls: number; result: { executionCount: number }; progress: ExecutionProgress[] };
    expect(seen.map((progress) => [progress.poll, progress.state, progress.stdoutBytes, progress.stdoutTotalBytes])).toEqual([
      [1, 'running', 1, 1],
      [2, 'running', 2, 3],
      [3, 'completed', 0, 0],
    ]);
    // Each poll passes back the previous stdout cursor: duplicate-free stdout.
    expect(observe.mock.calls.map((call) => call[0].stdoutCursor)).toEqual([undefined, 'c1', 'c3']);
    expect(result.wait.state).toBe('completed');
    expect(result.polls).toBe(3);
    expect(result.result.executionCount).toBe(7);
    expect(result.progress).toHaveLength(3);
  });

  it('stops on a failed run and keeps the failure in the final observation', async () => {
    const result = (await trackExecution(run, {
      timeoutSeconds: 5,
      intervalSeconds: 0.001,
      signal: new AbortController().signal,
      observe: () => Promise.resolve(status('failed', { error: { ename: 'ZeroDivisionError' } })),
    })) as { wait: { state: string }; polls: number; error: { ename: string } };
    expect(result.wait.state).toBe('failed');
    expect(result.polls).toBe(1);
    expect(result.error.ename).toBe('ZeroDivisionError');
    expect(executionTerminalStates.has('failed')).toBe(true);
  });

  it('times out without cancelling the run and reports the still-running state', async () => {
    const observe = vi.fn(() => Promise.resolve(status('running')));
    const result = (await trackExecution(run, {
      timeoutSeconds: 0.02,
      intervalSeconds: 0.005,
      signal: new AbortController().signal,
      observe,
    })) as { state: string; wait: { state: string; runPreserved: boolean }; polls: number };
    expect(result.wait.state).toBe('timeout');
    expect(result.wait.runPreserved).toBe(true);
    expect(result.state).toBe('running');
    expect(result.polls).toBeGreaterThanOrEqual(2);
    expect(observe).toHaveBeenCalledTimes(result.polls);
  });

  it('ends on abort while waiting instead of polling again', async () => {
    const controller = new AbortController();
    const observe = vi.fn(() => Promise.resolve(status('running')));
    const waiting = trackExecution(run, {
      timeoutSeconds: 5,
      intervalSeconds: 0.01,
      signal: controller.signal,
      observe,
    });
    setTimeout(() => controller.abort(), 5);
    await expect(waiting).rejects.toThrow();
    expect(observe).toHaveBeenCalledTimes(1);
  });

  it('keeps only the latest progress samples in the result', async () => {
    const result = (await trackExecution(run, {
      timeoutSeconds: 2,
      intervalSeconds: 0.001,
      signal: new AbortController().signal,
      observe: () => Promise.resolve(status('running')),
    })) as { polls: number; progress: ExecutionProgress[]; progressTruncated?: boolean };
    expect(result.polls).toBeGreaterThan(20);
    expect(result.progress).toHaveLength(20);
    expect(result.progressTruncated).toBe(true);
  });

  it('refuses to track without the original notebookId and runId', async () => {
    await expect(
      trackExecution({ notebookId: 'owned', runId: '' }, {
        timeoutSeconds: 1,
        intervalSeconds: 1,
        signal: new AbortController().signal,
        observe: () => Promise.resolve(status('running')),
      })
    ).rejects.toThrow('notebookId and runId');
  });
});

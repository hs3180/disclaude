/**
 * Wait for and track one kernel execution (its original runId) to a terminal
 * state, reporting progress per poll.
 *
 * `status --wait` returns only the final observation. This tracker calls the
 * same status observation on an interval and emits one progress record per
 * poll — run state, the kernel's execution_count once committed, stdout bytes
 * delivered since the previous poll — so a CLI caller can follow a long
 * running cell instead of re-issuing status. Each poll passes back the stdout
 * cursor of the previous one, keeping the duplicate-free, gap-free stdout
 * contract of `notebook_status`. Sleeping happens in the caller's context,
 * outside any Project CLI lock; a timeout or abort ends only this wait and
 * never cancels the kernel run.
 */
export const executionTerminalStates = new Set(['completed', 'failed', 'cancelled', 'rejected']);

/** Progress facts of one poll; also the shape of each stderr progress line. */
export interface ExecutionProgress {
  /** 1-based poll index of this observation. */
  poll: number;
  /** Run state as observed: queued/running/completed/failed/… */
  state: string;
  /** live = remote lookup answered; local-journal = last confirmed facts. */
  source: 'live' | 'local-journal';
  /** Kernel execution_count, once the run committed it. */
  executionCount?: number;
  /** stdout bytes this poll delivered (delta scope). */
  stdoutBytes: number;
  /** Total stdout bytes the run has produced so far. */
  stdoutTotalBytes: number;
  elapsedMs: number;
}

export interface TrackExecutionOptions {
  /** Seconds before the wait gives up; the kernel run is preserved. */
  timeoutSeconds: number;
  /** Seconds between polls. */
  intervalSeconds: number;
  signal: AbortSignal;
  /** One status observation; the caller wraps it in the Project CLI lock. */
  observe: (input: { notebookId: string; runId: string; stdoutCursor?: string }) => Promise<unknown>;
  /** Called per poll, before the terminal/timeout decision. */
  onProgress?: (progress: ExecutionProgress) => void;
}

/** Progress samples kept in the final result; the full stream goes to onProgress. */
const progressKeep = 20;

export async function trackExecution(
  input: { notebookId: string; runId: string },
  options: TrackExecutionOptions
): Promise<Record<string, unknown>> {
  const { notebookId, runId } = input;
  if (!notebookId || !runId) {
    throw new Error('Tracking needs the original notebookId and runId');
  }
  const started = Date.now();
  const deadline = started + options.timeoutSeconds * 1000;
  const samples: ExecutionProgress[] = [];
  let stdoutCursor: string | undefined;
  for (let poll = 1; ; poll++) {
    options.signal.throwIfAborted();
    const last = (await options.observe({
      notebookId,
      runId,
      ...(stdoutCursor ? { stdoutCursor } : {}),
    })) as Record<string, unknown>;
    const stdout = last.stdout as { nextCursor?: unknown; text?: unknown; totalBytes?: unknown } | undefined;
    if (typeof stdout?.nextCursor === 'string') {
      stdoutCursor = stdout.nextCursor;
    }
    // notebook_status exposes the kernel's execution_count under result once
    // the run committed it; a running cell has no result yet.
    const executionCount = (last.result as { executionCount?: unknown } | undefined)?.executionCount;
    const sample: ExecutionProgress = {
      poll,
      state: String(last.state),
      source: last.source === 'live' ? 'live' : 'local-journal',
      ...(typeof executionCount === 'number' ? { executionCount } : {}),
      stdoutBytes: typeof stdout?.text === 'string' ? Buffer.byteLength(stdout.text) : 0,
      stdoutTotalBytes: typeof stdout?.totalBytes === 'number' ? stdout.totalBytes : 0,
      elapsedMs: Date.now() - started,
    };
    samples.push(sample);
    options.onProgress?.(sample);
    const progress = samples.slice(-progressKeep);
    if (executionTerminalStates.has(sample.state)) {
      return {
        ...last,
        wait: { state: sample.state, waitedMs: Date.now() - started, timeoutSeconds: options.timeoutSeconds },
        polls: poll,
        progress,
        ...(samples.length > progressKeep ? { progressTruncated: true } : {}),
      };
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return {
        ...last,
        wait: {
          state: 'timeout',
          waitedMs: Date.now() - started,
          timeoutSeconds: options.timeoutSeconds,
          runPreserved: true,
          hint: 'Only this CLI wait timed out; the kernel execution was not stopped or cancelled. Re-run wait-execution, or status, for the same runId and stdout.nextCursor.',
        },
        polls: poll,
        progress,
        ...(samples.length > progressKeep ? { progressTruncated: true } : {}),
      };
    }
    await new Promise((resolve) => setTimeout(resolve, Math.min(options.intervalSeconds * 1000, remaining)));
  }
}

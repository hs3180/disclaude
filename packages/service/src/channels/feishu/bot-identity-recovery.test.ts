/**
 * Tests for the bounded bot-identity recovery loop (Issue #5794).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  recoverBotIdentity,
  BOT_IDENTITY_RECOVERY_DELAYS_MS,
  type BotIdentityRecoveryOptions,
} from './bot-identity-recovery.js';

function deferredAttempt(outcomes: boolean[]): BotIdentityRecoveryOptions['attempt'] {
  let calls = 0;
  return vi.fn((): Promise<boolean> => {
    const outcome = outcomes[Math.min(calls, outcomes.length - 1)];
    calls += 1;
    return Promise.resolve(outcome);
  });
}

/** Sleep that honours vitest fake timers so backoff can be advanced deterministically. */
const fakeSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe('recoverBotIdentity (Issue #5794)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('recovers on the immediate first probe without sleeping', async () => {
    const attempt = deferredAttempt([true]);
    const sleep = vi.fn(fakeSleep);
    const result = await recoverBotIdentity({ attempt, isStopped: () => false, sleep });
    expect(result).toBe('recovered');
    expect(attempt).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('backs off through the delay list and recovers on a later probe', async () => {
    const attempt = deferredAttempt([false, false, true]);
    const sleep = vi.fn(fakeSleep);
    const pending = recoverBotIdentity({ attempt, isStopped: () => false, sleep, delaysMs: [1_000, 2_000] });
    await vi.advanceTimersByTimeAsync(0);
    expect(attempt).toHaveBeenCalledTimes(1);
    // After the first delay the second probe fails and the 2 s backoff is scheduled.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(attempt).toHaveBeenCalledTimes(2);
    expect(sleep.mock.calls.map((call) => call[0])).toEqual([1_000, 2_000]);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await pending).toBe('recovered');
    expect(attempt).toHaveBeenCalledTimes(3);
    expect(sleep.mock.calls.map((call) => call[0])).toEqual([1_000, 2_000]);
  });

  it('gives up honestly as exhausted once the delay budget is spent', async () => {
    const attempt = deferredAttempt([false]);
    const pending = recoverBotIdentity({ attempt, isStopped: () => false, sleep: fakeSleep, delaysMs: [10, 20] });
    await vi.runAllTimersAsync();
    expect(await pending).toBe('exhausted');
    expect(attempt).toHaveBeenCalledTimes(3);
  });

  it('stops without further probes once the channel reports stopped during a delay', async () => {
    let stopped = false;
    const attempt = deferredAttempt([false]);
    const pending = recoverBotIdentity({
      attempt,
      isStopped: () => stopped,
      sleep: fakeSleep,
      delaysMs: [10, 20, 30],
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(attempt).toHaveBeenCalledTimes(1);
    stopped = true;
    await vi.runAllTimersAsync();
    expect(await pending).toBe('stopped');
    expect(attempt).toHaveBeenCalledTimes(1);
  });

  it('does nothing when the channel is already stopped', async () => {
    const attempt = deferredAttempt([true]);
    const result = await recoverBotIdentity({ attempt, isStopped: () => true, sleep: fakeSleep });
    expect(result).toBe('stopped');
    expect(attempt).not.toHaveBeenCalled();
  });

  it('uses a bounded, strictly growing default backoff', () => {
    expect(BOT_IDENTITY_RECOVERY_DELAYS_MS.length).toBeGreaterThan(0);
    expect(BOT_IDENTITY_RECOVERY_DELAYS_MS.length).toBeLessThanOrEqual(6);
    for (let i = 1; i < BOT_IDENTITY_RECOVERY_DELAYS_MS.length; i += 1) {
      expect(BOT_IDENTITY_RECOVERY_DELAYS_MS[i]).toBeGreaterThan(BOT_IDENTITY_RECOVERY_DELAYS_MS[i - 1]);
    }
  });
});

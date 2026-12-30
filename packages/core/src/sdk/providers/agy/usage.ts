/**
 * agy cumulative usage accounting (Issue #5807, stage 3).
 *
 * The conversation store exposes token counts as cumulative counters: one
 * `gen_metadata` row per model call (or a usage field on each finished step),
 * so reading the store again yields the total since the conversation began,
 * not just the latest turn. A turn's usage is therefore the difference
 * between the current total and the total observed at the previous turn
 * (including turns from before a service restart, whose baseline is seeded
 * from the persisted conversation record). If the counters go backwards the
 * store was replaced/replayed, and the whole current total counts as the
 * delta.
 */

import type { ModelCallUsage, UsageCounts, UsageCursor } from './live.js';

export interface UsageTotals {
  calls: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
}

export const ZERO_TOTALS: UsageTotals = {
  calls: 0,
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  reasoning: 0,
};

/** Fold a set of model-call records into cumulative totals. */
export function totalsOf(calls: ModelCallUsage[]): UsageTotals {
  const totals = { ...ZERO_TOTALS };
  for (const call of calls) {
    totals.calls += 1;
    totals.input += call.input;
    totals.output += call.output;
    totals.cacheRead += call.read;
    totals.cacheWrite += call.write;
    totals.reasoning += call.thinking;
  }
  return totals;
}

export interface UsageDelta extends UsageTotals {
  /** True when the counters reset (went backwards) and the delta is the whole total. */
  reset: boolean;
  /** Prompt tokens attributable to the new calls (uncached + cache read + cache write). */
  promptTokens: number;
  /** Completion tokens attributable to the new calls. */
  completionTokens: number;
  totalTokens: number;
}

const nonNegative = (value: number): number =>
  Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;

/** Delta between two cumulative totals; a backwards counter counts as a reset. */
export function diffUsage(previous: UsageTotals, current: UsageTotals): UsageDelta {
  const next: UsageTotals = {
    calls: nonNegative(current.calls),
    input: nonNegative(current.input),
    output: nonNegative(current.output),
    cacheRead: nonNegative(current.cacheRead),
    cacheWrite: nonNegative(current.cacheWrite),
    reasoning: nonNegative(current.reasoning),
  };
  const prev: UsageTotals = {
    calls: nonNegative(previous.calls),
    input: nonNegative(previous.input),
    output: nonNegative(previous.output),
    cacheRead: nonNegative(previous.cacheRead),
    cacheWrite: nonNegative(previous.cacheWrite),
    reasoning: nonNegative(previous.reasoning),
  };
  const reset =
    next.calls < prev.calls ||
    next.input < prev.input ||
    next.output < prev.output ||
    next.cacheRead < prev.cacheRead ||
    next.cacheWrite < prev.cacheWrite ||
    next.reasoning < prev.reasoning;
  const base = reset ? ZERO_TOTALS : prev;
  const delta: UsageTotals = {
    calls: next.calls - base.calls,
    input: next.input - base.input,
    output: next.output - base.output,
    cacheRead: next.cacheRead - base.cacheRead,
    cacheWrite: next.cacheWrite - base.cacheWrite,
    reasoning: next.reasoning - base.reasoning,
  };
  const promptTokens = delta.input + delta.cacheRead + delta.cacheWrite;
  const completionTokens = delta.output;
  return {
    ...delta,
    reset,
    promptTokens,
    completionTokens,
    totalTokens: promptTokens + completionTokens,
  };
}

/**
 * Per-key cumulative usage tracker: remembers the last observed totals for
 * each conversation/session so each turn reports only what it added.
 */
export class CumulativeUsageTracker {
  private readonly baselines = new Map<string, UsageTotals>();

  constructor(private readonly maxKeys = 128) {}

  /** Compute the delta for `key` against its previous baseline and store `current`. */
  diff(key: string, current: UsageTotals): UsageDelta {
    const previous = this.baselines.get(key) ?? ZERO_TOTALS;
    const delta = diffUsage(previous, current);
    this.baselines.delete(key);
    this.baselines.set(key, { ...current });
    while (this.baselines.size > this.maxKeys) {
      const oldest = this.baselines.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      this.baselines.delete(oldest);
    }
    return delta;
  }

  /** Last observed totals for a key, if any. */
  baseline(key: string): UsageTotals | null {
    const value = this.baselines.get(key);
    return value ? { ...value } : null;
  }

  /** Seed a baseline (e.g. restored from a persisted conversation record). */
  seed(key: string, totals: UsageTotals): void {
    this.baselines.delete(key);
    this.baselines.set(key, {
      calls: nonNegative(totals.calls),
      input: nonNegative(totals.input),
      output: nonNegative(totals.output),
      cacheRead: nonNegative(totals.cacheRead),
      cacheWrite: nonNegative(totals.cacheWrite),
      reasoning: nonNegative(totals.reasoning),
    });
  }

  reset(key: string): void {
    this.baselines.delete(key);
  }

  clear(): void {
    this.baselines.clear();
  }
}

/** Convert an OpenAI-style summary from live.ts into cumulative totals. */
export function totalsFromCounts(counts: UsageCounts, calls = 1): UsageTotals {
  return {
    calls,
    input: Math.max(0, counts.prompt_tokens - counts.prompt_tokens_details.cached_tokens),
    output: counts.completion_tokens,
    cacheRead: counts.prompt_tokens_details.cached_tokens,
    cacheWrite: 0,
    reasoning: counts.completion_tokens_details.reasoning_tokens,
  };
}

/** Metadata fields for a provider result message. */
export function usageMetadata(delta: UsageDelta): {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
} {
  return {
    inputTokens: delta.promptTokens,
    outputTokens: delta.completionTokens,
    cacheReadTokens: delta.cacheRead,
    cacheCreationTokens: delta.cacheWrite,
  };
}

/** Aggregate calls read from the live store past `cursor`. */
export function usageFromCalls(
  calls: ModelCallUsage[],
  cursor: UsageCursor | null
): { delta: UsageDelta; totals: UsageTotals; cursor: UsageCursor | null } {
  const totals = totalsOf(calls);
  const delta = diffUsage(ZERO_TOTALS, totals);
  return { delta, totals, cursor };
}

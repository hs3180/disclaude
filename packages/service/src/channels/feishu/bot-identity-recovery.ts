/**
 * Bounded bot-identity recovery for the Feishu channel (Issue #5794).
 *
 * `bot/v3/info` is fetched once during `doStart`. When launchd autostart
 * outruns the network stack (ENOTFOUND, see dns-readiness.ts) that single
 * lookup fails and the channel keeps running without its own identity: the
 * WebSocket still connects once DNS recovers, but every group @mention keeps
 * being filtered by the mention detector's heuristics until the process is
 * restarted.
 *
 * `recoverBotIdentity` re-runs the lookup once the connection is usable: the
 * first probe is immediate, transient failures back off through a bounded
 * delay list, and the loop exits as soon as the channel reports it no longer
 * wants retries. It is a plain async function so callers coalesce concurrent
 * triggers by keeping the returned promise.
 *
 * @module channels/feishu/bot-identity-recovery
 */

import { setTimeout as sleepTimer } from 'node:timers/promises';

/** Delay before each retry after the immediate first probe; the length is the retry budget. */
export const BOT_IDENTITY_RECOVERY_DELAYS_MS: readonly number[] = [1_000, 2_000, 4_000, 8_000, 16_000];

export type BotIdentityRecoveryResult = 'recovered' | 'exhausted' | 'stopped';

export interface BotIdentityRecoveryOptions {
  /** Runs one lookup; resolves true once an identity is available. */
  attempt: () => Promise<boolean>;
  /** True once the channel no longer wants retries; checked before and after every delay. */
  isStopped: () => boolean;
  /** Backoff before each retry; defaults to `BOT_IDENTITY_RECOVERY_DELAYS_MS`. */
  delaysMs?: readonly number[];
  /** Injectable sleep for tests; the default is unref'd so a pending retry never holds the process open. */
  sleep?: (ms: number) => Promise<void>;
}

function defaultSleep(ms: number): Promise<void> {
  return sleepTimer(ms, undefined, { ref: false });
}

/**
 * Probe once immediately, then retry through the backoff list until an
 * identity arrives, the budget is spent (`exhausted`) or the channel stops
 * (`stopped`). Never throws for a failed probe — `attempt` reports success.
 */
export async function recoverBotIdentity(
  options: BotIdentityRecoveryOptions
): Promise<BotIdentityRecoveryResult> {
  const delays = options.delaysMs ?? BOT_IDENTITY_RECOVERY_DELAYS_MS;
  const sleep = options.sleep ?? defaultSleep;
  if (options.isStopped()) { return 'stopped'; }
  if (await options.attempt()) { return 'recovered'; }
  for (const delay of delays) {
    if (options.isStopped()) { return 'stopped'; }
    await sleep(delay);
    if (options.isStopped()) { return 'stopped'; }
    if (await options.attempt()) { return 'recovered'; }
  }
  return 'exhausted';
}

/**
 * Issue #5775: a normal inbound that arrives before the internal HTTP API is
 * listening must not create an SDK query with an incomplete environment.
 *
 * The startup order itself lives in cli-main.ts `main()`: REST listen +
 * publishChannelApiEnvironment() → assertChannelApiEnvironmentPublished() →
 * channels → deferred scheduler. This file pins that lifecycle constraint at
 * its two seams with controlled environment doubles — no network, no model,
 * no real credential:
 *   1. the guard that gates channel start, and
 *   2. the real environment snapshot an SDK query takes (buildSdkEnv) across
 *      publish, the same query's later explicit delivery, a later new query
 *      and a restart with a fresh token.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { normalizeChannelApiBaseUrl } from '../../core/src/channel-api/client.js';
import { buildSdkEnv } from '../../core/src/utils/sdk.js';
import { assertChannelApiEnvironmentPublished, publishChannelApiEnvironment } from './cli-main.js';

const KEYS = ['DISCLAUDE_API_BASE_URL', 'DISCLAUDE_API_TOKEN'] as const;
type Key = (typeof KEYS)[number];
const saved: Partial<Record<Key, string | undefined>> = {};

beforeEach(() => {
  for (const key of KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
});

afterEach(() => {
  for (const key of KEYS) {
    if (saved[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = saved[key];
    }
  }
});

/** The env snapshot an SDK query freezes at creation (BaseAgent.createSdkOptions). */
function snapshot(): Record<string, string | undefined> {
  return buildSdkEnv('test-api-key');
}

/** What the session's explicit delivery does first: validate the REST address before any request. */
function deliveryAddress(queryEnv: Record<string, string | undefined>): string {
  return normalizeChannelApiBaseUrl(queryEnv.DISCLAUDE_API_BASE_URL ?? '');
}

describe('startup readiness guard before channel start (#5775)', () => {
  it('refuses to start channels before this service published its REST address', () => {
    expect(() => assertChannelApiEnvironmentPublished('tok-a')).toThrow(/#5775/);
  });

  it('accepts channel start once the bound address and matching token are published', () => {
    publishChannelApiEnvironment('http://127.0.0.1:43101', 'tok-a');
    expect(() => assertChannelApiEnvironmentPublished('tok-a')).not.toThrow();
  });

  it('refuses a credential left by a parent process or an earlier publish', () => {
    // A disclaude started from inside a managed agent inherits both fields;
    // they belong to the parent service, not to this one.
    process.env.DISCLAUDE_API_BASE_URL = 'http://127.0.0.1:1';
    process.env.DISCLAUDE_API_TOKEN = 'parent-token';
    expect(() => assertChannelApiEnvironmentPublished('tok-a')).toThrow(/does not match/);

    // No token configured means no token published.
    publishChannelApiEnvironment('http://127.0.0.1:43101', undefined);
    expect(() => assertChannelApiEnvironmentPublished(undefined)).not.toThrow();
    process.env.DISCLAUDE_API_TOKEN = 'leftover-token';
    expect(() => assertChannelApiEnvironmentPublished(undefined)).toThrow(/does not match/);
  });

  it('never puts the address or the token into the error', () => {
    process.env.DISCLAUDE_API_BASE_URL = 'http://127.0.0.1:49999';
    process.env.DISCLAUDE_API_TOKEN = 'secret-token-value';
    let message = '';
    try {
      assertChannelApiEnvironmentPublished('expected-token-value');
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain('#5775');
    expect(message).not.toMatch(/49999|secret-token-value|expected-token-value/);
  });
});

describe('SDK env snapshot across the startup window (#5775)', () => {
  it('an early query keeps its incomplete snapshot for its whole lifetime; later queries see this service', () => {
    // Inbound before the REST listener: the query freezes an env without both fields.
    const earlyQuery = snapshot();
    expect(earlyQuery.DISCLAUDE_API_BASE_URL).toBeUndefined();
    expect(earlyQuery.DISCLAUDE_API_TOKEN).toBeUndefined();
    expect(() => deliveryAddress(earlyQuery)).toThrow(/REST address is required/);

    publishChannelApiEnvironment('http://127.0.0.1:43102', 'tok-first');

    // Same query, later explicit delivery: still the early snapshot — fails before any request.
    expect(earlyQuery.DISCLAUDE_API_BASE_URL).toBeUndefined();
    expect(() => deliveryAddress(earlyQuery)).toThrow(/REST address is required/);

    // A query created after publish carries exactly this service's context.
    const laterQuery = snapshot();
    expect(deliveryAddress(laterQuery)).toBe('http://127.0.0.1:43102');
    expect(laterQuery.DISCLAUDE_API_TOKEN).toBe('tok-first');
  });

  it('a restart with a fresh token never leaks through the previous snapshot', () => {
    publishChannelApiEnvironment('http://127.0.0.1:43102', 'tok-first');
    const previousProcessQuery = snapshot();

    publishChannelApiEnvironment('http://127.0.0.1:43103', 'tok-second');
    const restartedQuery = snapshot();

    expect(previousProcessQuery.DISCLAUDE_API_TOKEN).toBe('tok-first');
    expect(deliveryAddress(restartedQuery)).toBe('http://127.0.0.1:43103');
    expect(restartedQuery.DISCLAUDE_API_TOKEN).toBe('tok-second');
    // The new service's guard accepts its own publish and would refuse the old one.
    expect(() => assertChannelApiEnvironmentPublished('tok-second')).not.toThrow();
    expect(() => assertChannelApiEnvironmentPublished('tok-first')).toThrow(/does not match/);
  });

  it('the guard passes exactly when a query created now can deliver with this service', () => {
    const token = 'tok-current';
    const cases: Array<NodeJS.ProcessEnv> = [
      {},
      { DISCLAUDE_API_BASE_URL: 'http://127.0.0.1:43104' },
      { DISCLAUDE_API_BASE_URL: 'http://127.0.0.1:43104', DISCLAUDE_API_TOKEN: 'tok-stale' },
      { DISCLAUDE_API_BASE_URL: 'http://127.0.0.1:43104', DISCLAUDE_API_TOKEN: token },
    ];
    const verdicts = cases.map((env) => {
      let address: string | undefined;
      try {
        address = deliveryAddress(env);
      } catch {
        address = undefined;
      }
      const snapshotDelivers = address !== undefined && env.DISCLAUDE_API_TOKEN === token;
      let accepted: boolean;
      try {
        assertChannelApiEnvironmentPublished(token, env);
        accepted = true;
      } catch {
        accepted = false;
      }
      return { snapshotDelivers, accepted };
    });
    expect(verdicts.map((v) => v.snapshotDelivers)).toEqual([false, false, false, true]);
    expect(verdicts.map((v) => v.accepted)).toEqual(verdicts.map((v) => v.snapshotDelivers));
  });
});

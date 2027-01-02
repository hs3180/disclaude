/**
 * Issue #5775, acceptance ② and ④: the startup order of cli-main.ts `main()`
 * runs through `runStartupSequence()`, so it is driven here with controlled
 * startup and transport stand-ins — no channel, no model, no real credential:
 *
 *   - a stand-in channel that receives a first inbound, a steer on the same
 *     query and a later new query, each freezing the real SDK env snapshot
 *     (`buildSdkEnv`, what `BaseAgent.createSdkOptions()` hands the query);
 *   - a stand-in channel CLI (child process) doing what the explicit delivery
 *     path does first — resolve the REST address — then POST to a local
 *     transport stand-in which answers with an explicit mock receipt;
 *   - the in-process reply double (`channel.sendMessage`), which is what auto
 *     replies use and which never reads the published environment.
 *
 * The two delivery paths are asserted separately: one succeeding never stands
 * for the other.
 */

import { spawn } from 'node:child_process';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { normalizeChannelApiBaseUrl } from '../../core/src/channel-api/client.js';
import { buildSdkEnv } from '../../core/src/utils/sdk.js';
import {
  assertChannelApiEnvironmentPublished,
  publishChannelApiEnvironment,
  runStartupSequence,
} from './cli-main.js';

type QueryEnv = Record<string, string | undefined>;
const KEYS = ['DISCLAUDE_API_BASE_URL', 'DISCLAUDE_API_TOKEN'] as const;
type Key = (typeof KEYS)[number];

const saved: Partial<Record<Key, string | undefined>> = {};
const transports: Array<() => Promise<void>> = [];

beforeEach(() => {
  for (const key of KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
});

afterEach(async () => {
  for (const key of KEYS) {
    if (saved[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = saved[key];
    }
  }
  await Promise.all(transports.splice(0).map((close) => close()));
});

/** The env snapshot an SDK query freezes at creation (BaseAgent.createSdkOptions). */
function snapshot(): QueryEnv {
  return buildSdkEnv('test-api-key');
}

/** What the session's explicit delivery does first: validate the REST address before any request. */
function deliveryAddress(queryEnv: QueryEnv): string {
  return normalizeChannelApiBaseUrl(queryEnv.DISCLAUDE_API_BASE_URL ?? '');
}

interface Transport {
  readonly url: string;
  /** `authorization` of every request that reached the stand-in, in order. */
  readonly requests: Array<string | undefined>;
  close(): Promise<void>;
}

/** Local stand-in for the service's REST side of an explicit delivery: 200 + mock receipt, or 401. */
async function listenTransport(expectedToken: string): Promise<Transport> {
  const token = expectedToken;
  let receipts = 0;
  const requests: Array<string | undefined> = [];
  const server = http.createServer((req, res) => {
    requests.push(req.headers.authorization);
    req.resume();
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }
    receipts += 1;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, receipt: `mock-receipt-${receipts}` }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const close = (): Promise<void> => new Promise((resolve) => server.close(() => resolve()));
  transports.push(close);
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests, close };
}

/** Stand-in for the channel CLI an agent session spawns with its query's env; prints only status and receipt. */
const STAND_IN_CLI = `
const base = process.env.DISCLAUDE_API_BASE_URL;
const token = process.env.DISCLAUDE_API_TOKEN;
if (!base) { console.log('REST address is required'); process.exit(2); }
if (!token) { console.log('REST authorization is required'); process.exit(3); }
const req = require('node:http').request(base + '/mock-delivery', {
  method: 'POST',
  headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
}, (res) => {
  let body = '';
  res.setEncoding('utf8');
  res.on('data', (chunk) => (body += chunk));
  res.on('end', () => {
    console.log(res.statusCode + ' ' + body);
    process.exit(res.statusCode === 200 ? 0 : 4);
  });
});
req.on('error', (error) => { console.log('transport unavailable: ' + error.code); process.exit(5); });
req.end(JSON.stringify({ text: 'explicit delivery' }));
`;

/** The explicit delivery path: a channel CLI child process seeing exactly the query's two fields. */
function explicitDelivery(queryEnv: QueryEnv): Promise<{ code: number; stdout: string }> {
  const env: NodeJS.ProcessEnv = {};
  for (const key of KEYS) {
    if (queryEnv[key] !== undefined) {
      env[key] = queryEnv[key];
    }
  }
  // Asynchronous on purpose: the transport stand-in answers from this process,
  // and a synchronous spawn would block its event loop for as long as the child waits.
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', STAND_IN_CLI], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk;
    });
    const timer = setTimeout(() => child.kill('SIGKILL'), 10_000);
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, stdout: stdout.trim() });
    });
  });
}

interface StandInChannel {
  /** Every query this channel started, in order (first inbound, steer targets the same object). */
  readonly queries: QueryEnv[];
  /** Auto replies sent in-process. */
  readonly replies: string[];
  /** Inbound arrives on a running channel: a query is created and freezes the env now. */
  inbound(kind: 'first' | 'new', events: string[]): QueryEnv;
  /** Auto reply path: the service's own channel object; never reads the published env. */
  sendMessage(text: string): Promise<{ messageId: string }>;
}

function standInChannel(): StandInChannel {
  const queries: QueryEnv[] = [];
  const replies: string[] = [];
  return {
    queries,
    replies,
    inbound(kind, events) {
      const queryEnv = snapshot();
      queries.push(queryEnv);
      events.push(`inbound:${kind}`);
      return queryEnv;
    },
    sendMessage(text) {
      replies.push(text);
      return Promise.resolve({ messageId: `auto-${replies.length}` });
    },
  };
}

/** `main()`'s publish step against a stand-in transport. */
function publishStep(transport: Transport, token: string, events?: string[]): () => Promise<void> {
  return () => {
    publishChannelApiEnvironment(transport.url, token);
    events?.push('publish');
    return Promise.resolve();
  };
}

/** `main()`'s guard: this service's own context must be what was published. */
function assertStep(token: string, events?: string[]): () => void {
  return () => {
    assertChannelApiEnvironmentPublished(token);
    events?.push('assert');
  };
}

/** `main()`'s channel step: inbound starts queries once the channel is up. */
function channelStep(channel: StandInChannel, kinds: Array<'first' | 'new'>, events?: string[]): () => Promise<void> {
  return () => {
    events?.push('channels');
    for (const kind of kinds) {
      channel.inbound(kind, events ?? []);
    }
    return Promise.resolve();
  };
}

/** A phase stand-in that records `event` and does nothing else. */
function recordStep(events: string[], event: string): () => Promise<void> {
  return () => {
    events.push(event);
    return Promise.resolve();
  };
}

describe('startup sequence with controlled stand-ins (#5775)', () => {
  it('publishes before channels accept the first inbound; the scheduler is enabled last (#4870)', async () => {
    const transport = await listenTransport('tok-a');
    const events: string[] = [];
    const channel = standInChannel();

    await runStartupSequence({
      publishRest: publishStep(transport, 'tok-a', events),
      assertPublished: assertStep('tok-a', events),
      startChannels: () => {
        events.push('channels');
        // The first inbound creates its query now and can already deliver.
        expect(deliveryAddress(channel.inbound('first', events))).toBe(transport.url);
        return Promise.resolve();
      },
      startScheduler: recordStep(events, 'scheduler'),
    });

    expect(events).toEqual(['publish', 'assert', 'channels', 'inbound:first', 'scheduler']);
    const [firstQuery] = channel.queries;
    expect(firstQuery.DISCLAUDE_API_TOKEN).toBe('tok-a');
  });

  it('the first inbound query delivers through the explicit CLI path and gets a mock receipt', async () => {
    const transport = await listenTransport('tok-a');
    const events: string[] = [];
    const channel = standInChannel();

    await runStartupSequence({
      publishRest: publishStep(transport, 'tok-a'),
      assertPublished: assertStep('tok-a'),
      startChannels: channelStep(channel, ['first', 'new']),
      startScheduler: recordStep(events, 'scheduler'),
    });
    expect(events).toEqual(['scheduler']);
    const [first, later] = channel.queries;

    // Same query, later steer: the same frozen env, a second explicit delivery.
    await expect(explicitDelivery(first)).resolves.toEqual({ code: 0, stdout: '200 {"ok":true,"receipt":"mock-receipt-1"}' });
    await expect(explicitDelivery(first)).resolves.toEqual({ code: 0, stdout: '200 {"ok":true,"receipt":"mock-receipt-2"}' });
    // A later new query carries the same service context.
    await expect(explicitDelivery(later)).resolves.toEqual({ code: 0, stdout: '200 {"ok":true,"receipt":"mock-receipt-3"}' });
    expect(transport.requests).toEqual(['Bearer tok-a', 'Bearer tok-a', 'Bearer tok-a']);
  });

  it('auto replies go out without the published env while the explicit CLI path fails before any request', async () => {
    const transport = await listenTransport('tok-a');
    const events: string[] = [];
    const channel = standInChannel();

    // Before publish: the in-process reply double still answers — which is why
    // the breakage is silent — while a query created now cannot deliver explicitly.
    const early = channel.inbound('first', events);
    await expect(channel.sendMessage('auto progress')).resolves.toEqual({ messageId: 'auto-1' });
    expect(() => deliveryAddress(early)).toThrow(/REST address is required/);
    await expect(explicitDelivery(early)).resolves.toEqual({ code: 2, stdout: 'REST address is required' });
    expect(transport.requests).toEqual([]);

    // After publish the same query is still stuck; only a new query delivers.
    publishChannelApiEnvironment(transport.url, 'tok-a');
    await expect(explicitDelivery(early)).resolves.toEqual({ code: 2, stdout: 'REST address is required' });
    await expect(explicitDelivery(channel.inbound('new', events))).resolves.toEqual({
      code: 0,
      stdout: '200 {"ok":true,"receipt":"mock-receipt-1"}',
    });
    expect(channel.replies).toEqual(['auto progress']);
  });

  it('stop → restart with a fresh token: the previous query is refused explicitly, a new query is served', async () => {
    const transport = await listenTransport('tok-first');
    const events: string[] = [];
    const channel = standInChannel();

    await runStartupSequence({
      publishRest: publishStep(transport, 'tok-first', events),
      assertPublished: assertStep('tok-first'),
      startChannels: channelStep(channel, ['first'], events),
      startScheduler: recordStep(events, 'scheduler'),
    });
    const [previousQuery] = channel.queries;

    // Stop: nothing answers on the old address any more — an explicit failure, not a receipt.
    await transport.close();
    await expect(explicitDelivery(previousQuery)).resolves.toEqual({ code: 5, stdout: 'transport unavailable: ECONNREFUSED' });

    // Restart: a fresh process environment, a fresh credential on a fresh port.
    const restarted = await listenTransport('tok-second');
    for (const key of KEYS) {
      delete process.env[key];
    }
    await runStartupSequence({
      publishRest: publishStep(restarted, 'tok-second', events),
      assertPublished: () => {
        assertStep('tok-second', events)();
        expect(() => assertChannelApiEnvironmentPublished('tok-first')).toThrow(/does not match/);
      },
      startChannels: channelStep(channel, ['new'], events),
      startScheduler: recordStep(events, 'scheduler'),
    });
    expect(events).toEqual([
      'publish',
      'channels',
      'inbound:first',
      'scheduler',
      'publish',
      'assert',
      'channels',
      'inbound:new',
      'scheduler',
    ]);

    // The previous query's authorization is never reused: pointed at the new
    // service it is refused; only a query of the restarted service is served.
    const stale = { ...previousQuery, DISCLAUDE_API_BASE_URL: restarted.url };
    await expect(explicitDelivery(stale)).resolves.toEqual({ code: 4, stdout: '401 {"error":"unauthorized"}' });
    const [restartedQuery] = channel.queries.slice(1);
    await expect(explicitDelivery(restartedQuery)).resolves.toEqual({ code: 0, stdout: '200 {"ok":true,"receipt":"mock-receipt-1"}' });
    expect(restarted.requests).toEqual(['Bearer tok-first', 'Bearer tok-second']);
  });

  it('fails loudly before any channel or scheduler starts when the address was never published', async () => {
    const events: string[] = [];
    await expect(
      runStartupSequence({
        publishRest: recordStep(events, 'publish-attempted'),
        assertPublished: assertStep('tok-a'),
        startChannels: recordStep(events, 'channels'),
        startScheduler: recordStep(events, 'scheduler'),
      })
    ).rejects.toThrow(/#5775/);
    // No half-ready service accepted work: nothing is dropped silently or started twice.
    expect(events).toEqual(['publish-attempted']);
  });

  it('the stand-in CLI output carries the receipt, not the address or the token', async () => {
    const transport = await listenTransport('tok-secret-value');
    publishChannelApiEnvironment(transport.url, 'tok-secret-value');
    const result = await explicitDelivery(snapshot());
    expect(result.code).toBe(0);
    expect(result.stdout).toBe('200 {"ok":true,"receipt":"mock-receipt-1"}');
    expect(result.stdout).not.toContain('tok-secret-value');
    expect(result.stdout).not.toContain(transport.url);
  });
});

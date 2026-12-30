/**
 * agy headless stream-json transport + AgyAgentProvider integration tests
 * (Issue #5807). A fake `agy` executable emits mock NDJSON
 * (init → step_update* → result) and non-SUCCESS statuses; the TUI driver is
 * injected as a seam for provider-level continuation/tool/usage tests.
 */

import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { AgentMessage, AgentQueryOptions, UserInput } from '../../types.js';
import {
  AgyHeadlessSession,
  AgyHeadlessTransportError,
  agyHeadlessArgs,
  headlessFailure,
  parseHeadlessLine,
  usageTotalsFromHeadless,
} from './transport-headless.js';
import { AGY_DEFAULT_SPARE_COUNT, AgyAgentProvider } from './provider.js';
import { transcriptPath } from './transcript.js';
import {
  conversationDb,
  conversationStoreExists,
  conversationWorkspace,
  lastStep,
} from './live.js';
import { canSeedConversation, workspaceUri } from './seed.js';

const dirs: string[] = [];
const cleanup = (): void => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
};
afterEach(cleanup);

const FAKE_AGY = String.raw`#!/usr/bin/env node
const fs = require('fs');
const args = process.argv.slice(2);
if (args[0] === 'models') {
  if (process.env.FAKE_AGY_MODELS_FAIL === '1') {
    process.stderr.write('models unavailable\n');
    process.exit(1);
  }
  process.stdout.write('gemini-3-pro\n  gemini-3-flash (current)\n');
  process.exit(0);
}
if (args[0] === 'usage') {
  process.stdout.write(JSON.stringify({ windows: [{ name: '5h', used: 10, limit: 100, resetsAt: '2026-12-31T00:00:00Z' }] }) + '\n');
  process.exit(0);
}
if (!args.includes('--input-format')) {
  process.stderr.write('unexpected args: ' + args.join(' ') + '\n');
  process.exit(2);
}
const record = (o) => process.stdout.write(JSON.stringify(o) + '\n');
let buf = '';
let turns = 0;
const conv = process.env.FAKE_AGY_CONV || 'conv-headless';
if (process.env.FAKE_AGY_CONV && process.env.HOME) {
  const path = require('path');
  const base = path.join(process.env.HOME, '.gemini', 'antigravity-cli');
  const db = path.join(base, 'conversations', conv + '.db');
  fs.mkdirSync(path.dirname(db), { recursive: true });
  if (!fs.existsSync(db)) fs.writeFileSync(db, '');
  const transcript = path.join(base, 'brain', conv, '.system_generated', 'logs', 'transcript_full.jsonl');
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  if (!fs.existsSync(transcript)) fs.writeFileSync(transcript, '');
}
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!line.trim()) continue;
    let prompt = '';
    try { prompt = JSON.parse(line).message.content || ''; } catch { continue; }
    turns += 1;
    if (process.env.FAKE_AGY_ARGV) {
      fs.appendFileSync(process.env.FAKE_AGY_ARGV, JSON.stringify(args) + '\n');
    }
    if (prompt.includes('HANG')) continue;
    if (prompt.includes('QUOTA')) {
      record({ event: 'result', result: { conversation_id: conv, status: 'ERROR', error: 'RESOURCE_EXHAUSTED (code 429): quota will reset after 1h2m0s' } });
      continue;
    }
    if (prompt.includes('CANCELED')) {
      record({ event: 'result', result: { conversation_id: conv, status: 'CANCELED' } });
      continue;
    }
    if (prompt.includes('FAIL')) {
      record({ event: 'result', result: { conversation_id: conv, status: 'ERROR', error: 'boom' } });
      continue;
    }
    record({ event: 'init', conversation_id: conv, init: { cwd: process.cwd() } });
    record({ event: 'step_update', step_update: { conversation_id: conv, step_index: 0, state: 'ACTIVE', step_type: 'text', text_delta: 'Hello ' } });
    record({ event: 'step_update', step_update: { conversation_id: conv, step_index: 0, state: 'DONE', step_type: 'text', text_delta: 'world' } });
    record({ event: 'step_update', step_update: { conversation_id: conv, step_index: 1, state: 'DONE', step_type: 'tool', tool_name: 'mcp_tools_send_card', tool_info: { parameters: { title: 'T' }, output: 'sent' } } });
    record({ event: 'result', result: { conversation_id: conv, status: 'SUCCESS', response: 'Hello world: ' + prompt, duration_seconds: 0.2, num_turns: 2 * turns, usage: { input_tokens: 100 * turns, output_tokens: 20 * turns, thinking_tokens: turns, cache_read_tokens: 5 * turns, total_tokens: 125 * turns } } });
  }
});
`;

interface Fixture {
  root: string;
  home: string;
  binary: string;
}

function fixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'disclaude-agy-h-'));
  dirs.push(root);
  const home = join(root, 'home');
  mkdirSync(join(home, '.gemini', 'antigravity-cli'), { recursive: true });
  writeFileSync(
    join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
    'token-placeholder'
  );
  const binary = join(root, 'agy');
  writeFileSync(binary, FAKE_AGY, { mode: 0o755 });
  chmodSync(binary, 0o755);
  return { root, home, binary };
}

type TestQueryOptions = Omit<AgentQueryOptions, 'settingSources'> & { settingSources?: string[] };

async function runStream(
  provider: AgyAgentProvider,
  inputs: UserInput[],
  options: TestQueryOptions
): Promise<AgentMessage[]> {
  const iterator = (async function* () {
    for (const input of inputs) {
      yield input;
    }
  })();
  const { iterator: stream } = provider.queryStream(iterator, {
    settingSources: [],
    ...options,
  } as AgentQueryOptions);
  const messages: AgentMessage[] = [];
  for await (const message of stream) {
    messages.push(message);
  }
  return messages;
}

const user = (content: string, extra: Partial<UserInput> = {}): UserInput => ({
  role: 'user',
  content,
  ...extra,
});

describe('headless transport primitives', () => {
  it('builds argv and parses NDJSON lines', () => {
    expect(
      agyHeadlessArgs({
        model: 'gemini-3-pro',
        conversationId: 'c1',
        mode: 'auto',
        skipPermissions: true,
        printTimeoutSeconds: 120,
      })
    ).toEqual([
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--model',
      'gemini-3-pro',
      '--conversation',
      'c1',
      '--mode',
      'auto',
      '--dangerously-skip-permissions',
      '--print-timeout',
      '120s',
    ]);
    expect(parseHeadlessLine('')).toBeNull();
    expect(parseHeadlessLine('not json')).toBeNull();
    expect(parseHeadlessLine('[1]')).toBeNull();
    expect(parseHeadlessLine('{"event":"result","result":{"status":"SUCCESS"}}')).toMatchObject({
      event: 'result',
    });
  });

  it('maps non-SUCCESS statuses and 429 recovery details', () => {
    expect(headlessFailure({ status: 'SUCCESS' })).toMatchObject({ status: 200, kind: 'ok' });
    expect(headlessFailure({ status: 'CANCELED' })).toMatchObject({
      status: 499,
      kind: 'interrupted',
    });
    expect(headlessFailure({ status: 'INTERRUPTED' })).toMatchObject({ kind: 'interrupted' });
    const quota = headlessFailure(
      { status: 'ERROR', error: 'QUOTA_EXHAUSTED: limit reached. Resets in 2h7m3.5s' },
      { now: Date.UTC(2026, 11, 20, 12, 0, 0) }
    );
    expect(quota).toMatchObject({ status: 429, kind: 'rate_limit_error' });
    expect(quota.retryAfterSeconds).toBe(2 * 3600 + 7 * 60 + 4);
    expect(quota.message).toContain('resets at');
    expect(headlessFailure({ status: 'ERROR', error: 'invalid model selection' })).toMatchObject({
      status: 400,
      noRetry: true,
    });
    expect(headlessFailure({ status: 'ERROR', error: 'authentication required' })).toMatchObject({
      status: 401,
      kind: 'authentication_error',
    });
    expect(headlessFailure({ status: 'ERROR', error: 'timed out after 120s' })).toMatchObject({
      status: 504,
      kind: 'timeout_error',
    });
    expect(headlessFailure({ status: 'INVALID', error: 'bad state' })).toMatchObject({
      status: 500,
    });
    expect(headlessFailure({ status: 'WAITING' })).toMatchObject({ status: 500 });
    expect(headlessFailure({ status: 'ERROR', error: 'x' }, { exitCode: 503 })).toMatchObject({
      status: 503,
    });
    expect(headlessFailure({ status: 'ERROR', error: 'x' })).toMatchObject({ status: 502 });
    expect(
      usageTotalsFromHeadless(
        { input_tokens: 10, output_tokens: 4, thinking_tokens: 2, cache_read_tokens: 3 },
        2
      )
    ).toEqual({ calls: 2, input: 10, output: 4, cacheRead: 3, cacheWrite: 0, reasoning: 2 });
  });

  it('drives init → step_update* → result over a real child process', async () => {
    const { binary } = fixture();
    const session = new AgyHeadlessSession({
      binary,
      cwd: process.cwd(),
      env: { ...process.env, FAKE_AGY_CONV: 'conv-mock' },
      timeoutMs: 10_000,
    });
    const events: string[] = [];
    const deltas: string[] = [];
    const steps: number[] = [];
    try {
      const result = await session.sendTurn('hello', {
        onInit: (init, id) => events.push(`init:${id}:${Boolean(init.cwd)}`),
        onTextDelta: (text) => deltas.push(text),
        onStep: (step) => steps.push(step.step_index ?? -1),
      });
      expect(result).toMatchObject({
        status: 'SUCCESS',
        ok: true,
        conversationId: 'conv-mock',
        response: 'Hello world: hello',
        numTurns: 2,
      });
      expect(events).toEqual(['init:conv-mock:true']);
      expect(deltas).toEqual(['Hello ', 'world']);
      expect(steps).toEqual([1]);
      expect(session.sessionId).toBe('conv-mock');

      const canceled = await session.sendTurn('CANCELED please');
      expect(canceled).toMatchObject({ status: 'CANCELED', ok: false });
      const failed = await session.sendTurn('QUOTA');
      expect(failed).toMatchObject({ status: 'ERROR', ok: false });
      expect(failed.error).toContain('RESOURCE_EXHAUSTED');
    } finally {
      await session.close();
    }
  });

  it('reports timeout and cancel as transport errors', async () => {
    const { binary } = fixture();
    const session = new AgyHeadlessSession({
      binary,
      cwd: process.cwd(),
      env: { ...process.env },
      timeoutMs: 300,
    });
    try {
      const timeoutError = await session.sendTurn('HANG').catch((error) => error);
      expect(timeoutError).toBeInstanceOf(AgyHeadlessTransportError);
      expect(timeoutError).toMatchObject({ kind: 'timeout' });
    } finally {
      await session.close();
    }
    const second = new AgyHeadlessSession({
      binary,
      cwd: process.cwd(),
      env: { ...process.env },
      timeoutMs: 10_000,
    });
    try {
      const pending = second.sendTurn('HANG');
      setTimeout(() => second.cancel(), 50);
      const cancelError = await pending.catch((error) => error);
      expect(cancelError).toBeInstanceOf(AgyHeadlessTransportError);
      expect(cancelError).toMatchObject({ kind: 'canceled' });
    } finally {
      await second.close();
    }
  });
});

describe('AgyAgentProvider', () => {
  it('reports info/availability and validates config', () => {
    const { binary, home } = fixture();
    const env = { PATH: '/nonexistent' };
    const provider = new AgyAgentProvider({ binary, home, env });
    expect(provider.getInfo()).toMatchObject({ name: 'agy', available: true });
    expect(provider.validateConfig()).toBe(true);

    const noLogin = new AgyAgentProvider({
      binary,
      home: join(home, 'empty'),
      env,
    });
    expect(noLogin.getInfo().available).toBe(false);
    expect(noLogin.getInfo().unavailableReason).toContain('login agy');

    const noBinary = new AgyAgentProvider({ binary: '/does/not/exist/agy', home, env });
    expect(noBinary.getInfo().available).toBe(false);
    expect(noBinary.getInfo().unavailableReason).toContain('not found');
    expect(noBinary.validateConfig()).toBe(false);

    const explicitTuiNoPty = new AgyAgentProvider({
      binary,
      home,
      env,
      transport: 'tui',
      ptyAvailable: () => false,
    });
    expect(explicitTuiNoPty.getInfo().unavailableReason).toContain('pty');

    provider.dispose();
    expect(provider.getInfo().available).toBe(false);
    expect(provider.validateConfig()).toBe(false);
  });

  it('streams headless NDJSON: commentary, tool events, final text, usage delta', async () => {
    const { binary, home, root } = fixture();
    const argvLog = join(root, 'argv.jsonl');
    const env = {
      ...process.env,
      PATH: process.env.PATH ?? '',
      FAKE_AGY_CONV: 'conv-prov',
      FAKE_AGY_ARGV: argvLog,
    };
    const provider = new AgyAgentProvider({
      binary,
      home,
      env,
      transport: 'headless',
      mode: 'auto',
    });
    try {
      const messages = await runStream(provider, [user('hello')], {
        cwd: root,
        model: 'gemini-3-pro',
        permissionMode: 'bypassPermissions',
        sessionKey: 'chat-headless',
      });
      const types = messages.map(
        (m) => `${m.type}:${m.metadata?.phase ?? m.metadata?.toolName ?? ''}`
      );
      expect(types).toEqual([
        'text:commentary',
        'tool_use:send_card',
        'tool_result:send_card',
        'text:final_answer',
        'result:',
      ]);
      const toolUse = messages.find((m) => m.type === 'tool_use');
      expect(toolUse?.metadata).toMatchObject({
        toolName: 'send_card',
        toolInput: { title: 'T' },
      });
      expect(
        messages
          .filter((m) => m.metadata?.phase === 'commentary')
          .map((m) => m.content)
          .join('')
      ).toBe('Hello world');
      expect(messages.find((m) => m.type === 'tool_result')?.content).toBe('sent');
      expect(messages.find((m) => m.metadata?.phase === 'final_answer')?.content).toBe(
        'Hello world: hello'
      );
      const result = messages[messages.length - 1];
      expect(result.metadata).toMatchObject({
        sessionId: 'conv-prov',
        numTurns: 2,
        inputTokens: 105,
        outputTokens: 20,
        cacheReadTokens: 5,
        stopReason: 'end_turn',
      });
      expect(existsSync(argvLog)).toBe(true);
      const argv = JSON.parse(readFileSync(argvLog, 'utf8').trim().split('\n')[0]) as string[];
      expect(argv).toContain('--input-format');
      expect(argv).toContain('--mode');
      expect(argv).toContain('auto');
      expect(argv).toContain('--dangerously-skip-permissions');
      expect(argv).not.toContain('--conversation');
    } finally {
      provider.dispose();
    }
  });

  it('reuses the headless process and diffs cumulative usage across turns', async () => {
    const { binary, home, root } = fixture();
    const argvLog = join(root, 'argv.jsonl');
    const env = {
      ...process.env,
      PATH: process.env.PATH ?? '',
      FAKE_AGY_CONV: 'conv-cont',
      FAKE_AGY_ARGV: argvLog,
    };
    const provider = new AgyAgentProvider({ binary, home, env, transport: 'headless' });
    try {
      const messages = await runStream(provider, [user('first'), user('second')], {
        cwd: root,
        sessionKey: 'cont',
      });
      const results = messages.filter((m) => m.type === 'result');
      expect(results).toHaveLength(2);
      expect(results[0].metadata).toMatchObject({
        sessionId: 'conv-cont',
        numTurns: 2,
        inputTokens: 105,
        outputTokens: 20,
      });
      // Session process is reused: the second result's cumulative counters
      // (200/40/10/2 over 2 calls) are diffed against the previous totals.
      expect(results[1].metadata).toMatchObject({
        sessionId: 'conv-cont',
        numTurns: 2,
        inputTokens: 105,
        outputTokens: 20,
      });
      const lines = readFileSync(argvLog, 'utf8').trim().split('\n');
      expect(lines).toHaveLength(2);
      expect(JSON.parse(lines[0])).not.toContain('--conversation');
      expect(JSON.parse(lines[1])).not.toContain('--conversation');
    } finally {
      provider.dispose();
    }
  });

  it('maps non-SUCCESS headless statuses to failure/interrupted result metadata', async () => {
    const { binary, home, root } = fixture();
    const env = { ...process.env, PATH: process.env.PATH ?? '' };
    const provider = new AgyAgentProvider({ binary, home, env, transport: 'headless' });
    try {
      const quota = await runStream(provider, [user('QUOTA')], { cwd: root, sessionKey: 'q' });
      const quotaResult = quota[quota.length - 1];
      expect(quotaResult.metadata?.terminatedReason).toBe('turn_failed');
      expect(quotaResult.metadata?.terminationDetail).toContain('RESOURCE_EXHAUSTED');
      expect(quotaResult.metadata?.terminationDetail).toContain('resets at');

      const canceled = await runStream(provider, [user('CANCELED')], {
        cwd: root,
        sessionKey: 'c',
      });
      expect(canceled[canceled.length - 1].metadata?.terminatedReason).toBe('interrupted');

      const failed = await runStream(provider, [user('FAIL')], { cwd: root, sessionKey: 'f' });
      expect(failed[failed.length - 1].metadata).toMatchObject({
        terminatedReason: 'turn_failed',
      });
      expect(failed[failed.length - 1].metadata?.terminationDetail).toContain('boom');
    } finally {
      provider.dispose();
    }
  });

  it('validates the requested model against `agy models` before launch', async () => {
    const { binary, home, root } = fixture();
    const env = { ...process.env, PATH: process.env.PATH ?? '' };
    let modelProbes = 0;
    const provider = new AgyAgentProvider({
      binary,
      home,
      env,
      transport: 'headless',
      runner: {
        run: (_command, args) => {
          if (args[0] === 'models') {
            modelProbes += 1;
          }
          return Promise.resolve({ code: 0, stdout: 'gemini-3-pro\ngemini-3-flash\n', stderr: '' });
        },
      },
    });
    try {
      const invalid = await runStream(provider, [user('hi')], {
        cwd: root,
        model: 'no-such-model',
        sessionKey: 'm1',
      });
      expect(invalid).toHaveLength(1);
      expect(invalid[0].metadata).toMatchObject({ terminatedReason: 'turn_failed' });
      expect(invalid[0].metadata?.terminationDetail).toContain('not available');
      expect(invalid[0].metadata?.terminationDetail).toContain('gemini-3-pro');
      expect(modelProbes).toBe(1);

      const valid = await runStream(provider, [user('hi')], {
        cwd: root,
        model: 'GEMINI-3-PRO',
        sessionKey: 'm2',
      });
      expect(modelProbes).toBe(1);
      expect(valid[valid.length - 1].metadata).toMatchObject({
        stopReason: 'end_turn',
      });
      expect(valid.some((m) => m.metadata?.phase === 'final_answer')).toBe(true);
    } finally {
      provider.dispose();
    }
  });

  it('maps TUI seam events, usage deltas and continuation', async () => {
    const { binary, home, root } = fixture();
    const env = { ...process.env, PATH: process.env.PATH ?? '' };
    const calls: Array<Record<string, unknown>> = [];
    const provider = new AgyAgentProvider({
      binary,
      home,
      env,
      transport: 'tui',
      ptyAvailable: () => true,
      spareCount: 0,
      runTuiTurn: (options) => {
        calls.push(options as unknown as Record<string, unknown>);
        const cid = `conv-tui-${calls.length}`;
        const dir = join(home, '.gemini', 'antigravity-cli', 'conversations');
        mkdirSync(dir, { recursive: true });
        writeFileSync(conversationDb(home, cid)!, 'store');
        const transcriptFile = transcriptPath(home, cid);
        mkdirSync(join(transcriptFile, '..'), { recursive: true });
        writeFileSync(
          transcriptFile,
          `${JSON.stringify({
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            content: `reply ${calls.length}`,
            tool_calls: [],
          })}\n`
        );
        options.onEvent?.({
          type: 'partial',
          text: 'thinking…',
          thinking: '',
        });
        options.onEvent?.({
          type: 'tool_use',
          id: 't1',
          name: 'mcp_tools_send_card',
          input: { title: 'Card' },
        });
        options.onEvent?.({
          type: 'tool_result',
          id: 't1',
          name: 'mcp_tools_send_card',
          output: { ok: true },
        });
        options.onEvent?.({ type: 'status', message: 'retrying' });
        return Promise.resolve({
          outcome: 'success',
          text: `reply ${calls.length}`,
          conversationId: cid,
          lastStep: 0,
          transcriptLines: 1,
          usageTotals: {
            calls: calls.length,
            input: 100 * calls.length,
            output: 10 * calls.length,
            cacheRead: 0,
            cacheWrite: 0,
            reasoning: 0,
          },
          durationMs: 5,
        });
      },
    });
    try {
      const messages = await runStream(provider, [user('first'), user('second')], {
        cwd: root,
        sessionKey: 'chat-tui',
      });
      expect(calls).toHaveLength(2);
      expect(calls[0].conversationId).toBeUndefined();
      expect(calls[1].conversationId).toBe('conv-tui-1');
      expect(calls[1].replayHistory).toBeUndefined();
      expect(calls[1].continuationContext).toBeUndefined();
      expect(calls[0].mode).toBe('auto');
      expect(calls[0].approvalPolicy).toBe('ask');

      const toolUse = messages.find((m) => m.type === 'tool_use');
      expect(toolUse?.metadata).toMatchObject({
        toolName: 'send_card',
        toolInput: { title: 'Card' },
      });
      const commentary = messages.filter(
        (m) => m.type === 'text' && m.metadata?.phase === 'commentary'
      );
      expect(commentary.map((m) => m.content)).toEqual(['thinking…', 'thinking…']);
      expect(messages.find((m) => m.type === 'status')?.content).toBe('retrying');
      expect(
        messages
          .filter((m) => m.type === 'text' && m.metadata?.phase === 'final_answer')
          .map((m) => m.content)
      ).toEqual(['reply 1', 'reply 2']);
      const results = messages.filter((m) => m.type === 'result');
      expect(results[0].metadata).toMatchObject({
        inputTokens: 100,
        outputTokens: 10,
        numTurns: 1,
        sessionId: 'conv-tui-1',
      });
      // Second turn reports only the cumulative delta.
      expect(results[1].metadata).toMatchObject({
        inputTokens: 100,
        outputTokens: 10,
        numTurns: 1,
        sessionId: 'conv-tui-2',
      });

      // Early cancel before iteration yields nothing.
      const hangingInput = (async function* () {
        await new Promise(() => {});
      })();
      const { handle, iterator } = provider.queryStream(hangingInput, {
        settingSources: [],
        cwd: root,
        sessionKey: 'cancel',
      });
      handle.cancel();
      const out: AgentMessage[] = [];
      for await (const message of iterator) {
        out.push(message);
      }
      expect(out).toEqual([]);
    } finally {
      provider.dispose();
    }
  });

  it('sends a plain answer once: streamed reply text is not also commentary', async () => {
    const { binary, home, root } = fixture();
    const env = { ...process.env, PATH: process.env.PATH ?? '' };
    const provider = new AgyAgentProvider({
      binary,
      home,
      env,
      transport: 'tui',
      ptyAvailable: () => true,
      spareCount: 0,
      runTuiTurn: (options) => {
        const cid = 'conv-plain';
        const dir = join(home, '.gemini', 'antigravity-cli', 'conversations');
        mkdirSync(dir, { recursive: true });
        writeFileSync(conversationDb(home, cid)!, 'store');
        const transcriptFile = transcriptPath(home, cid);
        mkdirSync(join(transcriptFile, '..'), { recursive: true });
        writeFileSync(
          transcriptFile,
          `${JSON.stringify({
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            content: 'hi there',
            tool_calls: [],
          })}\n`
        );
        options.onEvent?.({ type: 'partial', text: 'hi', thinking: '' });
        options.onEvent?.({ type: 'partial', text: 'hi there', thinking: '' });
        return Promise.resolve({
          outcome: 'success',
          text: 'hi there',
          conversationId: cid,
          lastStep: 0,
          transcriptLines: 1,
          durationMs: 5,
        });
      },
    });
    try {
      const messages = await runStream(provider, [user('ping')], {
        cwd: root,
        sessionKey: 'chat-plain',
      });
      const texts = messages
        .filter((m) => m.type === 'text')
        .map((m) => `${m.metadata?.phase}:${m.content}`);
      expect(texts).toEqual(['final_answer:hi there']);
    } finally {
      provider.dispose();
    }
  });

  it('never emits internal thinking as commentary and deduplicates cumulative narration across tools', async () => {
    const { binary, home, root } = fixture();
    const env = { ...process.env, PATH: process.env.PATH ?? '' };
    const provider = new AgyAgentProvider({
      binary,
      home,
      env,
      transport: 'tui',
      ptyAvailable: () => true,
      spareCount: 0,
      runTuiTurn: (options) => {
        const cid = 'conv-quiet-thinking';
        const dir = join(home, '.gemini', 'antigravity-cli', 'conversations');
        mkdirSync(dir, { recursive: true });
        writeFileSync(conversationDb(home, cid)!, 'store');
        const transcriptFile = transcriptPath(home, cid);
        mkdirSync(join(transcriptFile, '..'), { recursive: true });
        writeFileSync(
          transcriptFile,
          `${JSON.stringify({
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            content: 'all done',
            tool_calls: [],
          })}\n`
        );
        // Heavy internal thinking before any text or tool call must stay private.
        options.onEvent?.({
          type: 'partial',
          text: '',
          thinking: 'internal thought 1 '.repeat(30),
        });
        options.onEvent?.({
          type: 'partial',
          text: 'Checking logs',
          thinking: `${'internal thought 1 '.repeat(30)}more thinking`,
        });
        options.onEvent?.({ type: 'tool_use', id: 't1', name: 'read_file', input: { path: 'a' } });
        options.onEvent?.({ type: 'tool_result', id: 't1', name: 'read_file', output: 'ok' });
        // liveReply returns cumulative text + growing thinking: prior narration must not repeat.
        options.onEvent?.({
          type: 'partial',
          text: 'Checking logs',
          thinking: `${'internal thought 1 '.repeat(30)}${'still thinking '.repeat(30)}`,
        });
        options.onEvent?.({ type: 'tool_use', id: 't2', name: 'read_file', input: { path: 'b' } });
        options.onEvent?.({ type: 'tool_result', id: 't2', name: 'read_file', output: 'ok' });
        // New narration appended to cumulative text emits only the new delta once.
        options.onEvent?.({
          type: 'partial',
          text: 'Checking logs\n\nRunning tests',
          thinking: 'final thought '.repeat(30),
        });
        options.onEvent?.({
          type: 'tool_use',
          id: 't3',
          name: 'run_command',
          input: { cmd: 'test' },
        });
        options.onEvent?.({ type: 'tool_result', id: 't3', name: 'run_command', output: 'pass' });
        options.onEvent?.({
          type: 'partial',
          text: 'Checking logs\n\nRunning tests\n\nall done',
          thinking: 'wrapped up',
        });
        return Promise.resolve({
          outcome: 'success',
          text: 'all done',
          conversationId: cid,
          lastStep: 3,
          transcriptLines: 1,
          durationMs: 5,
        });
      },
    });
    try {
      const messages = await runStream(provider, [user('check it')], {
        cwd: root,
        sessionKey: 'chat-quiet',
      });
      const texts = messages
        .filter((m) => m.type === 'text')
        .map((m) => `${m.metadata?.phase}:${m.content}`);
      expect(texts).toEqual([
        'commentary:Checking logs',
        'commentary:Running tests',
        'final_answer:all done',
      ]);
    } finally {
      provider.dispose();
    }
  });

  it("seeds an oversized replay into agy's conversation store when seedOversizedReplay is enabled", async () => {
    if (!canSeedConversation()) {
      return;
    }
    const { binary, home, root } = fixture();
    const env = { ...process.env, PATH: process.env.PATH ?? '' };
    const calls: Array<Record<string, unknown>> = [];
    const provider = new AgyAgentProvider({
      binary,
      home,
      env,
      transport: 'tui',
      ptyAvailable: () => true,
      spareCount: 0,
      seedOversizedReplay: true,
      runTuiTurn: (options) => {
        calls.push(options as unknown as Record<string, unknown>);
        const cid = String(options.conversationId);
        if (calls.length === 1) {
          // The seeded conversation has no transcript yet; agy writes one.
          const file = transcriptPath(home, cid);
          mkdirSync(join(file, '..'), { recursive: true });
          writeFileSync(
            file,
            `${JSON.stringify({
              type: 'PLANNER_RESPONSE',
              status: 'DONE',
              content: 'seeded ok',
              tool_calls: [],
            })}\n`
          );
        }
        const n = calls.length;
        return Promise.resolve({
          outcome: 'success',
          text: n === 1 ? 'seeded ok' : 'follow-up ok',
          conversationId: cid,
          lastStep: n,
          transcriptLines: n,
          durationMs: 1,
        });
      },
    });
    try {
      const big = 'Earlier conversation line.\n'.repeat(8_000); // ~208 KB > 180 KB budget
      const messages = await runStream(
        provider,
        [user('newest question', { continuationContext: big }), user('follow-up')],
        { cwd: root, sessionKey: 'seed' }
      );
      expect(calls).toHaveLength(2);
      const seedId = String(calls[0].conversationId);
      expect(seedId).toBeTruthy();
      // Seeded conversation written into agy's SQLite store; context was not typed.
      expect(conversationStoreExists(home, seedId)).toBe(true);
      expect(conversationWorkspace(home, seedId)).toBe(workspaceUri(root));
      expect(lastStep(home, seedId)).toBeGreaterThanOrEqual(0);
      expect(calls[0].continuationContext).toBeUndefined();
      expect(calls[0].replayHistory).toBeUndefined();
      expect((calls[0].prompt as UserInput).content).toBe('newest question');
      const status = messages.find((m) => m.type === 'status');
      expect(status?.metadata?.transientStatus).toBe(true);
      expect(status?.content).toContain(seedId);
      expect(status?.content).toContain('仅发送最新消息');
      // The next turn resumes the seeded conversation (as with --conversation).
      expect(calls[1].conversationId).toBe(seedId);
      expect(calls[1].continuationContext).toBeUndefined();
      expect(calls[1].replayHistory).toBeUndefined();
      expect(
        messages.filter((m) => m.metadata?.phase === 'final_answer').map((m) => m.content)
      ).toEqual(['seeded ok', 'follow-up ok']);
      const results = messages.filter((m) => m.type === 'result');
      expect(results[0].metadata).toMatchObject({ sessionId: seedId, stopReason: 'end_turn' });
      expect(results[1].metadata).toMatchObject({ sessionId: seedId, stopReason: 'end_turn' });
    } finally {
      provider.dispose();
    }
  });

  it('defaults to spareCount 0 and does not seed agy SQLite for oversized replays unless opted in', async () => {
    expect(AGY_DEFAULT_SPARE_COUNT).toBe(0);
    const { binary, home, root } = fixture();
    const calls: Array<Record<string, unknown>> = [];
    const provider = new AgyAgentProvider({
      binary,
      home,
      env: { ...process.env, PATH: process.env.PATH ?? '' },
      transport: 'tui',
      ptyAvailable: () => true,
      runTuiTurn: (options) => {
        calls.push(options as unknown as Record<string, unknown>);
        return Promise.resolve({
          outcome: 'success',
          text: 'should not run',
          conversationId: 'conv-never',
          lastStep: 0,
          transcriptLines: 1,
          durationMs: 1,
        });
      },
    });
    try {
      const big = 'Earlier conversation line.\n'.repeat(8_000); // ~208 KB > 180 KB budget
      const messages = await runStream(
        provider,
        [user('newest question', { continuationContext: big })],
        { cwd: root, sessionKey: 'no-seed-by-default' }
      );
      expect(calls).toEqual([]);
      const result = messages.find((m) => m.type === 'result');
      expect(result?.metadata?.terminatedReason).toBe('turn_failed');
      expect(String(result?.metadata?.terminationDetail)).toContain('192000');
      expect(messages.some((m) => m.type === 'status')).toBe(false);
    } finally {
      provider.dispose();
    }
  });

  it('rejects prompts above the 192 KB agy limit as a 413 failure', async () => {
    const { binary, home, root } = fixture();
    const calls: Array<Record<string, unknown>> = [];
    const provider = new AgyAgentProvider({
      binary,
      home,
      env: { ...process.env, PATH: process.env.PATH ?? '' },
      transport: 'tui',
      ptyAvailable: () => true,
      spareCount: 0,
      runTuiTurn: (options) => {
        calls.push(options as unknown as Record<string, unknown>);
        return Promise.resolve({
          outcome: 'success',
          text: 'should not run',
          conversationId: 'conv-never',
          lastStep: 0,
          transcriptLines: 1,
          durationMs: 1,
        });
      },
    });
    try {
      const huge = 'x'.repeat(200_000);
      const messages = await runStream(provider, [user(huge)], {
        cwd: root,
        sessionKey: 'too-large',
      });
      expect(calls).toEqual([]);
      const result = messages.find((m) => m.type === 'result');
      expect(result?.metadata?.terminatedReason).toBe('turn_failed');
      const detail = String(result?.metadata?.terminationDetail);
      expect(detail).toContain('192000');
      expect(detail).toContain('shorten');
      expect(messages.some((m) => m.type === 'text' || m.type === 'status')).toBe(false);
    } finally {
      provider.dispose();
    }
  });

  it('replays history when the conversation disappears and on workspace/model mismatch', async () => {
    const { binary, home, root } = fixture();
    const env = { ...process.env, PATH: process.env.PATH ?? '' };
    const calls: Array<Record<string, unknown>> = [];
    const provider = new AgyAgentProvider({
      binary,
      home,
      env,
      transport: 'tui',
      ptyAvailable: () => true,
      spareCount: 0,
      runTuiTurn: (options) => {
        calls.push(options as unknown as Record<string, unknown>);
        const n = calls.length;
        if (n === 1) {
          // Simulate agy losing the first conversation's store before turn 2.
          const db = conversationDb(home, 'conv-r-1');
          if (db) {
            rmSync(db, { force: true });
          }
        }
        return Promise.resolve({
          outcome: 'success',
          text: `answer-${n}`,
          conversationId: `conv-r-${n}`,
          lastStep: 0,
          transcriptLines: 1,
          durationMs: 1,
        });
      },
    });
    try {
      const messages = await runStream(
        provider,
        [user('one', { continuationContext: 'CTX' }), user('two', { continuationContext: 'CTX2' })],
        { cwd: root, sessionKey: 's', model: 'gemini-3-pro' }
      );
      expect(calls).toHaveLength(2);
      expect(calls[0].continuationContext).toBe('CTX');
      expect(calls[0].replayHistory).toBeUndefined();
      expect(calls[1].continuationContext).toBe('CTX2');
      expect(calls[1].conversationId).toBeUndefined();
      expect(String(calls[1].replayHistory)).toContain('User: one');
      expect(String(calls[1].replayHistory)).toContain('Assistant: answer-1');
      expect(
        messages.filter((m) => m.metadata?.phase === 'final_answer').map((m) => m.content)
      ).toEqual(['answer-1', 'answer-2']);

      // A new stream in a different cwd replays from the persisted record.
      await runStream(provider, [user('three', { continuationContext: 'CTX3' })], {
        cwd: join(root, 'other'),
        sessionKey: 's',
        model: 'gemini-3-pro',
      });
      expect(calls[2].continuationContext).toBe('CTX3');
      expect(calls[2].conversationId).toBeUndefined();
      expect(calls[2].replayHistory).toBeUndefined();

      // A model change also replays instead of resuming the old conversation.
      await runStream(provider, [user('four')], {
        cwd: join(root, 'other'),
        sessionKey: 's',
        model: 'gemini-3-flash',
      });
      expect(calls[3].conversationId).toBeUndefined();
    } finally {
      provider.dispose();
    }
  });

  it('rejects unknown permissionMode and forbidden tool options fail closed', () => {
    const { binary, home } = fixture();
    const provider = new AgyAgentProvider({
      binary,
      home,
      env: { PATH: '/nonexistent' },
      transport: 'headless',
    });
    expect(() =>
      provider.queryStream((async function* () {})(), {
        settingSources: [],
        permissionMode: 'weird' as never,
      })
    ).toThrow(/permissionMode/);
    expect(() =>
      provider.queryStream(
        (async function* () {})() as never,
        { settingSources: [], allowedTools: ['x'] } as never
      )
    ).toThrow();
    provider.dispose();
  });
});

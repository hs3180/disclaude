import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { HELP, run } from './cli.js';

/** Run the CLI with stdout captured, returning the emitted lines and exit code. */
async function capture(argv: string[]): Promise<{ code: number; writes: string[] }> {
  const writes: string[] = [];
  const original = process.stdout.write;
  process.stdout.write = ((chunk: string | Uint8Array) => { writes.push(String(chunk)); return true; }) as typeof process.stdout.write;
  try {
    return { code: await run(argv), writes };
  } finally {
    process.stdout.write = original;
  }
}

describe('@disclaude/channel-cli', () => {
  it.each(['send_text', 'send_interactive'])('rejects synthetic reply IDs before any %s request', async command => {
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    try {
      const flags = command === 'send_text' ? ['--text', 'probe'] : ['--question', 'probe', '--options', '[{"text":"ok","value":"ok"}]'];
      const { code, writes } = await capture([command, '--chat', 'oc_0123456789012345678901234567890123', '--base-url', 'http://127.0.0.1:19200', '--parent', 'sched-owned-task', ...flags]);
      expect(code).toBe(1);
      expect(JSON.parse(writes[0]).error).toContain('Internal tracking IDs');
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {fetchMock.mockRestore();}
  });

  it('does not label an upstream rejection as a network outage', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(url => Promise.resolve(String(url).endsWith('/api/ping') ? new Response(JSON.stringify({ ok: true, pong: true })) : new Response(JSON.stringify({ ok: false, message: 'upstream HTTP 400: 99991663 chat id is invalid' }), { status: 400 })));
    try {
      const { code, writes } = await capture(['send_text', '--chat', 'oc_0123456789012345678901234567890123', '--text', 'probe', '--base-url', 'http://127.0.0.1:19200']);
      expect(code).toBe(1);
      const result = JSON.parse(writes[0]);
      expect(result.error).toContain('99991663 chat id is invalid');
      expect(result.hint).toBeUndefined();
    } finally {fetchMock.mockRestore();}
  });

  // #5616: a WeChat delivery failure arrives as a REST body whose safe
  // structured fields must surface in the CLI JSON as `diagnostic` instead of
  // forcing operators to grep the host logs for two embedded diagnostic IDs.
  const wechatFailure = (diagnostics: Record<string, unknown>) => new Response(JSON.stringify({
    ok: false, diagnosticId: '3f9e2c81-7b44-4d1e-9a2c-6b1d5f0e8a77',
    message: 'Channel request failed: WeChat message NOT sent: the server rejected delivery (diagnostic ID 3f9e2c81-7b44-4d1e-9a2c-6b1d5f0e8a77)',
    diagnostics,
  }), { status: 500 });

  it.each([
    ['delivery-rejected', {
      channel: 'wechat', errorKind: 'delivery-rejected', sessionState: 'unverified',
      endpoint: '/ilink/bot/sendmessage', httpStatus: 200, ret: -2, errmsg: 'prepare failed', channelDiagnosticId: 'ab12cd34',
    }],
    ['login-expired', {
      channel: 'wechat', errorKind: 'login-expired', sessionState: 'login-expired',
      httpStatus: 401, ret: -14, channelDiagnosticId: 'ff001122',
    }],
    ['delivery-outcome-unknown', { channel: 'wechat', errorKind: 'delivery-outcome-unknown', sessionState: 'unverified' }],
  ])('surfaces structured WeChat diagnostics for %s', async (errorKind, diagnostics) => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(url => Promise.resolve(String(url).endsWith('/api/ping') ? new Response(JSON.stringify({ ok: true, pong: true })) : wechatFailure(diagnostics)));
    try {
      const { code, writes } = await capture(['send_text', '--chat', 'oc_0123456789012345678901234567890123', '--text', 'probe', '--base-url', 'http://127.0.0.1:19200']);
      expect(code).toBe(1);
      const result = JSON.parse(writes[0]);
      expect(result.ok).toBe(false);
      // Both diagnostic layers: host REST + channel API client.
      expect(result.diagnostic.diagnosticId).toBe('3f9e2c81-7b44-4d1e-9a2c-6b1d5f0e8a77');
      expect(result.diagnostic.diagnostics).toEqual(diagnostics);
      expect(result.diagnostic.diagnostics.errorKind).toBe(errorKind);
    } finally {fetchMock.mockRestore();}
  });

  it('keeps the success path free of diagnostics', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(url => Promise.resolve(String(url).endsWith('/api/ping') ? new Response(JSON.stringify({ ok: true, pong: true })) : new Response(JSON.stringify({ ok: true, success: true, messageId: 'om_1' }))));
    try {
      const { code, writes } = await capture(['send_text', '--chat', 'oc_0123456789012345678901234567890123', '--text', 'probe', '--base-url', 'http://127.0.0.1:19200']);
      expect(code).toBe(0);
      const result = JSON.parse(writes[0]);
      expect(result.ok).toBe(true);
      expect(result.diagnostic).toBeUndefined();
    } finally {fetchMock.mockRestore();}
  });
  // Issue #5782: `send_text` must separate "proven not sent" (safe to retry)
  // from "sent but no verifiable receipt" (verify before retrying) through a
  // machine-readable `deliveryStatus`, without changing ok / exit code /
  // error / diagnostic contracts — and never resend on its own.
  const DELIVERY_CHAT = 'oc_0123456789012345678901234567890123';
  /** Answers /api/ping with a live service and /api/send-message with `respond`. */
  function mockDelivery(respond: () => Response | Promise<Response>): { sendRequests: () => number; fetchMock: ReturnType<typeof vi.spyOn> } {
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    let sendRequests = 0;
    fetchMock.mockImplementation(url => {
      if (String(url).endsWith('/api/send-message')) {
        sendRequests += 1;
        return Promise.resolve().then(respond);
      }
      return Promise.resolve(new Response(JSON.stringify({ ok: true, pong: true })));
    });
    return { sendRequests: () => sendRequests, fetchMock };
  }
  async function runSend(): Promise<{ code: number; writes: string[]; result: Record<string, unknown> }> {
    const { code, writes } = await capture(['send_text', '--chat', DELIVERY_CHAT, '--text', 'probe', '--base-url', 'http://127.0.0.1:19200']);
    return { code, writes, result: JSON.parse(writes[0]) as Record<string, unknown> };
  }

  it.each([
    ['with a message id', JSON.stringify({ ok: true, success: true, messageId: 'om_1' })],
    ['without a message id', JSON.stringify({ ok: true, success: true })],
  ])('reports an accepted send as sent (%s)', async (_shape, body) => {
    const { sendRequests, fetchMock } = mockDelivery(() => new Response(body));
    try {
      const { code, writes, result } = await runSend();

      expect(code).toBe(0);
      expect(writes).toHaveLength(1);
      expect(result).toMatchObject({ ok: true, command: 'send_text', deliveryStatus: 'sent' });
      expect(result.diagnostic).toBeUndefined();
      expect(sendRequests()).toBe(1);
    } finally {fetchMock.mockRestore();}
  });

  it('reports a route failure as not_sent and keeps its diagnostic id', async () => {
    const { sendRequests, fetchMock } = mockDelivery(() => new Response(JSON.stringify({
      ok: false, message: 'No registered channel owns this chat', diagnosticId: 'diag-route',
    }), { status: 500 }));
    try {
      const { code, writes, result } = await runSend();

      expect(code).toBe(1);
      expect(writes).toHaveLength(1);
      expect(result).toMatchObject({ ok: false, command: 'send_text', deliveryStatus: 'not_sent', diagnostic: { diagnosticId: 'diag-route' } });
      expect(sendRequests()).toBe(1);
    } finally {fetchMock.mockRestore();}
  });

  it('reports an explicit platform rejection as not_sent with its structured diagnostics', async () => {
    const { sendRequests, fetchMock } = mockDelivery(() => wechatFailure({
      channel: 'wechat', errorKind: 'delivery-rejected', endpoint: '/ilink/bot/sendmessage', httpStatus: 200, ret: -2, errmsg: 'the server rejected delivery',
    }));
    try {
      const { code, writes, result } = await runSend();

      expect(code).toBe(1);
      expect(writes).toHaveLength(1);
      expect(result).toMatchObject({ ok: false, command: 'send_text', deliveryStatus: 'not_sent' });
      expect(result.diagnostic).toMatchObject({ diagnostics: { errorKind: 'delivery-rejected' } });
      expect(sendRequests()).toBe(1);
    } finally {fetchMock.mockRestore();}
  });

  it('reports an accepted send whose receipt is unparseable as unknown and does not resend', async () => {
    const { sendRequests, fetchMock } = mockDelivery(() => new Response('not-json', { status: 200, headers: { 'content-type': 'application/json' } }));
    try {
      const { code, writes, result } = await runSend();

      expect(code).toBe(1);
      expect(writes).toHaveLength(1);
      expect(result).toMatchObject({
        ok: false,
        command: 'send_text',
        deliveryStatus: 'unknown',
        error: 'CHANNEL_API_REQUEST_FAILED: REST sendMessage (invalid JSON response, status 200)',
      });
      expect(String(result.hint)).toMatch(/Delivery status unknown/);
      expect(String(result.hint)).toMatch(/before retrying/);
      expect(result.diagnostic).toBeUndefined();
      // No request body or real identifiers in the diagnostics.
      expect(writes[0]).not.toContain('probe');
      expect(writes[0]).not.toContain(DELIVERY_CHAT);
      expect(sendRequests()).toBe(1);
    } finally {fetchMock.mockRestore();}
  });

  it.each([
    ['connection reset', Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }) })],
    ['timeout', Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' })],
  ])('reports a %s after the request was sent as unknown and does not resend', async (_kind, failure) => {
    const { sendRequests, fetchMock } = mockDelivery(() => Promise.reject(failure));
    try {
      const { code, writes, result } = await runSend();

      expect(code).toBe(1);
      expect(writes).toHaveLength(1);
      expect(result).toMatchObject({ ok: false, command: 'send_text', deliveryStatus: 'unknown' });
      expect(String(result.error)).toMatch(/^CHANNEL_API_(?:NOT_AVAILABLE|TIMEOUT): REST sendMessage \(/);
      expect(String(result.hint)).toMatch(/Delivery status unknown/);
      expect(sendRequests()).toBe(1);
    } finally {fetchMock.mockRestore();}
  });

  it('reports a refused connection as not_sent', async () => {
    const urls: string[] = [];
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(url => {
      urls.push(String(url));
      return Promise.reject(Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) }));
    });
    try {
      const { code, writes, result } = await runSend();

      expect(code).toBe(1);
      expect(writes).toHaveLength(1);
      expect(result).toMatchObject({ ok: false, deliveryStatus: 'not_sent', error: 'REST API service unavailable. Please ensure disclaude service is running.' });
      expect(urls.some(url => url.endsWith('/api/send-message'))).toBe(false);
    } finally {fetchMock.mockRestore();}
  });

  // Issue #5772: a finished delivery that ends on a decision between mutually
  // exclusive next steps ships as ONE candidate card — one button per option,
  // the recommendation primary, every button mapped to its full instruction,
  // bound to the origin message and idempotent on it — through the real CLI →
  // REST path, so the click resumes this conversation and a retry sends no
  // duplicate card (the service-side dedupe is covered in
  // service.send-interactive.test.ts).
  it('delivers a multi-option next-step candidate card with one button per option (#5772)', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation((url, init) => {
      if (String(url).endsWith('/api/ping')) { return Promise.resolve(new Response(JSON.stringify({ ok: true, pong: true }))); }
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return Promise.resolve(new Response(JSON.stringify({ ok: true, success: true, messageId: 'om_card_1' })));
    });
    try {
      const chatId = 'oc_0123456789012345678901234567890123';
      const options = [
        { text: '补依赖退役步骤（推荐）', value: 'retirement', type: 'primary' },
        { text: '先跑一遍验收流程', value: 'acceptance' },
        { text: '暂停，等我反馈', value: 'hold' },
      ];
      const actionPrompts = {
        retirement: '把依赖退役步骤补进当前验收流程并更新文档。',
        acceptance: '按当前验收流程完整跑一遍并汇报结果。',
        hold: '暂停后续工作，等待我的反馈。',
      };
      const { code, writes } = await capture([
        'send_interactive', '--chat', chatId, '--base-url', 'http://127.0.0.1:19200',
        '--question', '交付完成。下一步选一个（建议 A）', '--options', JSON.stringify(options), '--action-prompts', JSON.stringify(actionPrompts),
        '--parent', 'om_origin', '--thread-root', 'om_origin', '--idempotency-key', 'next-step:om_origin',
      ]);
      expect(code).toBe(0);
      expect(JSON.parse(writes[0])).toMatchObject({ ok: true, command: 'send_interactive' });
      expect(bodies).toHaveLength(1);
      expect(bodies[0]).toMatchObject({ chatId, options, actionPrompts, threadId: 'om_origin', threadRootId: 'om_origin', idempotencyKey: 'next-step:om_origin' });
    } finally {fetchMock.mockRestore();}
  });
  it('exposes the packaged command surface in help', () => {
    expect(HELP).toContain('send_interactive');
    expect(HELP).toContain('disclaude channel');
    for (const flag of ['--question-file', '--options', '--action-prompts', '--thread-root', '--idempotency-key', '--workflow-file']) {
      expect(HELP).toContain(flag);
    }
    expect(HELP).toContain('Private values enter only through that card');
  });

  it('advertises `push`, not the internal push_to_agent spelling', () => {
    expect(HELP).toContain('push ');
    expect(HELP).not.toContain('push_to_agent');
  });

  it('documents exactly one invocation form', () => {
    // The `disclaude-channel` bin was removed so `disclaude channel` is the only
    // entry point; help must not resurrect the second spelling.
    expect(HELP).not.toContain('disclaude-channel');
  });

  it('keeps argument failures to one JSON result', async () => {
    const { code, writes } = await capture(['send_text']);
    expect(code).toBe(1);
    expect(writes).toHaveLength(1);
    expect(JSON.parse(writes[0])).toMatchObject({ ok: false, command: 'send_text' });
  });

  it('requires an explicit REST address for a standalone invocation', async () => {
    const previous = process.env.DISCLAUDE_API_BASE_URL;
    delete process.env.DISCLAUDE_API_BASE_URL;
    try {
      const { code, writes } = await capture([
        'send_text', '--chat', 'oc_0123456789012345678901234567890123', '--text', 'hello',
      ]);
      expect(code).toBe(1);
      expect(JSON.parse(writes[0])).toMatchObject({
        ok: false,
        error: expect.stringContaining('--base-url'),
      });
    } finally {
      if (previous === undefined) { delete process.env.DISCLAUDE_API_BASE_URL; }
      else { process.env.DISCLAUDE_API_BASE_URL = previous; }
    }
  });

  it('rejects invalid REST addresses before loading channel tools', async () => {
    const { code, writes } = await capture([
      'send_text', '--chat', 'oc_0123456789012345678901234567890123', '--text', 'hello',
      '--base-url', 'localhost:19200/api',
    ]);
    expect(code).toBe(1);
    expect(JSON.parse(writes[0]).error).toContain('absolute http(s) URL');
  });

  it('routes `push` to push_to_agent and reports the canonical name', async () => {
    // Missing --message fails before any network call, which is enough to prove
    // the alias resolved: an unrouted command would fail on chat validation with
    // a different error, and `command` pins the JSON contract callers parse.
    const { code, writes } = await capture(['push', '--chat', 'oc_0123456789012345678901234567890123', '--base-url', 'http://127.0.0.1:19200']);
    expect(code).toBe(1);
    expect(writes).toHaveLength(1);
    expect(JSON.parse(writes[0])).toMatchObject({ ok: false, command: 'push_to_agent', error: 'Missing message content' });
  });

  it('still accepts the canonical push_to_agent spelling', async () => {
    const { code, writes } = await capture(['push_to_agent', '--chat', 'oc_0123456789012345678901234567890123', '--base-url', 'http://127.0.0.1:19200']);
    expect(code).toBe(1);
    expect(JSON.parse(writes[0])).toMatchObject({ ok: false, command: 'push_to_agent' });
  });

  it('reports the spelling the caller typed for unknown commands', async () => {
    const writes: string[] = [];
    const errs: string[] = [];
    const originalOut = process.stdout.write;
    const originalErr = process.stderr.write;
    process.stdout.write = ((chunk: string | Uint8Array) => { writes.push(String(chunk)); return true; }) as typeof process.stdout.write;
    process.stderr.write = ((chunk: string | Uint8Array) => { errs.push(String(chunk)); return true; }) as typeof process.stderr.write;
    try {
      expect(await run(['pushx'])).toBe(1);
    } finally {
      process.stdout.write = originalOut;
      process.stderr.write = originalErr;
    }
    // Not normalised to push_to_agent — the user typed `pushx`.
    expect(errs.join('')).toContain('Unknown command: pushx');
  });

  // Issue #4788, second root cause: unknown flags used to be stored and to eat
  // the following argv entry, so the run failed later on the argument that got
  // swallowed rather than on the flag that was wrong.
  describe('unknown flag rejection', () => {
    const CHAT = 'oc_0123456789012345678901234567890123';

    it('names the bad flag instead of failing on the argument it swallowed', async () => {
      const { code, writes } = await capture([
        'send_interactive', '--chat', CHAT,
        '--payload', '{"content":{}}',
        '--question', 'q',
        '--options', '[{"text":"a","value":"a"}]',
      ]);
      expect(code).toBe(1);
      expect(writes).toHaveLength(1);
      const result = JSON.parse(writes[0]);
      expect(result).toMatchObject({ ok: false, command: 'send_interactive', error: 'Unknown option: --payload' });
      // The old behaviour: --payload consumed its value and the run continued to
      // die on the input it no longer had.
      expect(result.error).not.toContain('Missing question content');
      expect(result.hint).toContain('--question');
    });

    it('rejects a flag that belongs to a different command', async () => {
      // --text is real, just not for send_file; a per-command whitelist catches
      // this where a global flag list would not.
      const { writes } = await capture(['send_file', '--chat', CHAT, '--file', './a.txt', '--text', 'hi']);
      expect(JSON.parse(writes[0])).toMatchObject({ ok: false, command: 'send_file', error: 'Unknown option: --text' });
    });

    it('lists every unknown flag, pluralised', async () => {
      const { writes } = await capture(['send_text', '--chat', CHAT, '--text', 'hi', '--foo', '1', '--bar', '2']);
      expect(JSON.parse(writes[0]).error).toBe('Unknown options: --foo, --bar');
    });

    it('reports a misspelled --chat as the unknown flag, not as a missing one', async () => {
      const { writes } = await capture(['send_text', '--caht', CHAT, '--text', 'hi']);
      const result = JSON.parse(writes[0]);
      expect(result.error).toBe('Unknown option: --caht');
      expect(result.error).not.toContain('Missing required option');
    });

    it('accepts every flag the command actually reads', async () => {
      // Nothing here is rejected, so the run gets past parsing and fails on the
      // unreachable REST endpoint instead — proving the whitelist is not too tight.
      const { writes } = await capture([
        'send_interactive', '--chat', CHAT, '--parent', 'om_x', '--base-url', 'http://127.0.0.1:1',
        '--thread-root', 'om_topic_root',
        '--idempotency-key', 'codex-followup:om_x',
        '--api-token', 't', '--question', 'q', '--options', '[{"text":"a","value":"a"}]',
        '--action-prompts', '{"a":"p"}', '--title', 'T', '--context', 'C',
      ]);
      expect(JSON.parse(writes[0]).error).not.toContain('Unknown option');
    });

    it('requires action prompts when an idempotency key is requested', async () => {
      const { writes } = await capture([
        'send_interactive', '--chat', CHAT, '--question', 'q', '--options', '[{"text":"a","value":"a"}]',
        '--idempotency-key', 'codex-followup:om_x',
      ]);
      expect(JSON.parse(writes[0]).error).toContain('--action-prompts');
    });

    it.each(['send_text', 'send_file', 'send_card', 'push', 'push_to_agent', 'send_interactive', 'request_private_input', 'task_question_ask'])('short-circuits %s help before chat, unknown-flag and runtime validation', async command => {
      const fetch = vi.spyOn(globalThis, 'fetch');
      try {
        const { code, writes } = await capture([command, '--unknown', '--help']);
        expect(code).toBe(0);
        expect(writes.join('')).toContain(`Usage: disclaude channel ${command === 'push_to_agent' ? 'push' : command}`);
        expect(writes.join('')).toContain('--dry-run');
        expect(fetch).not.toHaveBeenCalled();
      } finally { fetch.mockRestore(); }
    });

    it('whitelists exactly the flags send_interactive reads', async () => {
      // Guards both directions without a docs file: a flag callers rely on that
      // the whitelist omits is a hard rejection, not a silent no-op, and the
      // whitelist cannot grow silently either. The CLI restates its accepted
      // set in the failure hint, so pin that list exactly.
      const { writes } = await capture(['send_interactive', '--chat', CHAT, '--not-a-flag', 'x']);
      const result = JSON.parse(writes[0]);
      expect(result.error).toBe('Unknown option: --not-a-flag');
      const accepted = [...String(result.hint ?? '').matchAll(/--([a-z][a-z0-9-]*)/g)].map(
        (m) => m[1]
      );
      expect(accepted).toEqual([
        'action-prompts',
        'action-prompts-file',
        'api-token',
        'base-url',
        'chat',
        'context',
        'dry-run',
        'idempotency-key',
        'options',
        'options-file',
        'parent',
        'question',
        'question-file',
        'thread-root',
        'title',
      ]);
    });
  });
});

describe('local channel input preview', () => {
  const chat = 'oc_0123456789012345678901234567890123';
  const base = ['send_interactive', '--dry-run', '--chat', chat, '--question', '继续？'];
  it('previews decoded single-escape JSON without REST configuration, network or credential disclosure', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected fixture network'));
    try {
      const { code, writes } = await capture([...base, '--api-token', 'owned-preview-only-token',
        '--options', String.raw`[{"text":"\u4fee\u6b63","value":"fix"}]`, '--action-prompts', '{"fix":"按选择修正"}']);
      expect(code).toBe(0);
      const result = JSON.parse(writes[0]);
      expect(result).toMatchObject({ dryRun: true, payload: { options: [{ text: '修正', value: 'fix' }] },
        decodedPreview: { options: [{ text: '修正' }], actionPrompts: { fix: { text: '按选择修正' } } } });
      expect(writes.join('')).not.toContain('owned-preview-only-token');
      expect(fetch).not.toHaveBeenCalled();
    } finally { fetch.mockRestore(); }
  });
  it('reads raw UTF-8 options and prompts from files, preserving topic and idempotency routing', async () => {
    const root = mkdtempSync(join(tmpdir(), 'channel-json-input-'));
    const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected fixture network'));
    try {
      const options = join(root, 'options.json'); const prompts = join(root, 'prompts.json');
      writeFileSync(options, `\uFEFF${JSON.stringify([{ text: '修正两处（报告+表格）', value: 'fix', type: 'primary' }])}`);
      writeFileSync(prompts, JSON.stringify({ fix: '用户选择修正两处，请继续原任务' }));
      const { code, writes } = await capture([...base, '--options-file', options, '--action-prompts-file', prompts,
        '--parent', 'om_source', '--thread-root', 'om_topic', '--idempotency-key', 'followup:om_source']);
      expect(code).toBe(0);
      expect(JSON.parse(writes[0]).payload).toMatchObject({ parentMessageId: 'om_source', threadRootId: 'om_topic',
        idempotencyKey: 'followup:om_source', options: [{ text: '修正两处（报告+表格）' }],
        actionPrompts: { fix: '用户选择修正两处，请继续原任务' } });
      expect(fetch).not.toHaveBeenCalled();
    } finally { fetch.mockRestore(); rmSync(root, { recursive: true }); }
  });
  it.each(['options', 'action-prompts'])('rejects dense double-escaped Unicode in %s before delivery', async field => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected fixture network'));
    try {
      const escaped = String.raw`\u4fee\u6b63\u4e24\u5904`;
      const flags = field === 'options'
        ? ['--options', JSON.stringify([{ text: escaped, value: 'fix' }])]
        : ['--options', '[{"text":"修正","value":"fix"}]', '--action-prompts', JSON.stringify({ fix: escaped })];
      const { code, writes } = await capture([...base, ...flags]);
      expect(code).toBe(1);
      expect(JSON.parse(writes[0]).error).toContain('likely double-escaped JSON');
      expect(fetch).not.toHaveBeenCalled();
    } finally { fetch.mockRestore(); }
  });
  it.each([
    ['--options', '[', 'Invalid --options JSON'],
    ['--options', '[{"text":"A","value":"a"}]', '--idempotency-key', 'owned', 'requires --action-prompts'],
    ['--options', '[{"text":"A","value":"a"}]', '--action-prompts', '{}', 'map every option value'],
    ['--options', '[{"text":"A","value":"a"}]', '--options-file', '/owned/missing', 'Use only one'],
    ['--options-file', '-', '--action-prompts-file', '-', 'stdin can supply only one'],
  ])('validates dry-run without probing or sending (%s)', async (...row) => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected fixture network'));
    try {
      const expected = row.at(-1)!;
      const { code, writes } = await capture([...base, ...row.slice(0, -1)]);
      expect(code).toBe(1);
      expect(JSON.parse(writes[0]).error).toContain(expected);
      expect(fetch).not.toHaveBeenCalled();
      if (expected.startsWith('Invalid')) { expect(JSON.parse(writes[0]).error).toContain('UTF-8 bytes'); }
    } finally { fetch.mockRestore(); }
  });
  it('preserves a literal Unicode example when it is a small part of readable text', async () => {
    const { code, writes } = await capture([...base, '--options', JSON.stringify([
      { text: String.raw`Show the literal escape \u4f60 in the explanation`, value: 'explain' },
    ])]);
    expect(code).toBe(0);
    expect(JSON.parse(writes[0]).decodedPreview.options[0].text).toContain(String.raw`\u4f60`);
  });
  it('never consumes --dry-run as a missing value for the preceding option', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected fixture network'));
    try {
      const { code, writes } = await capture(['send_text', '--text', '--dry-run', '--chat', chat]);
      expect(code).toBe(1);
      expect(JSON.parse(writes[0]).error).toBe('Missing value for --text');
      expect(fetch).not.toHaveBeenCalled();
    } finally { fetch.mockRestore(); }
  });
  it.each([
    ['send_text', '--text', 'owned text'], ['push', '--message', 'owned instruction'],
    ['request_private_input', '--actor', 'ou_owned', '--source', 'om_owned', '--workflow', '{"command":"owned","title":"Owned","description":"Owned metadata"}'],
    ['task_question_ask', '--actor', 'ou_owned', '--source', 'om_owned', '--project-root', '/tmp/owned', '--question', 'owned question'],
  ])('does not execute a dry-run %s', async (...flags) => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected fixture network'));
    try {
      const { code, writes } = await capture([...flags, '--chat', chat, '--dry-run']);
      expect(code).toBe(0);
      expect(JSON.parse(writes[0])).toMatchObject({ dryRun: true });
      expect(fetch).not.toHaveBeenCalled();
    } finally { fetch.mockRestore(); }
  });
});

/**
 * Tests for the `--backfill` half of the history query (Issue #5771): parsing
 * lark-cli's message listing, converting listed messages into the query shape
 * and merging them with the locally logged days. The lark-cli runner is always
 * a fake — these tests never spawn a process.
 */

import { describe, it, expect, vi } from 'vitest';

vi.mock('@disclaude/core', () => ({
  Config: { FEISHU_APP_ID: undefined },
}));

import {
  createLarkCliBackfillSource,
  mergeBackfilledDays,
  parseLarkMessagePage,
  toHistoryMessage,
  type HistoryBackfillSource,
  type LarkCliRunner,
  type LarkMessageItem,
} from './history-backfill.js';
import type { HistoryDay } from './history-query.js';

function item(overrides: Partial<LarkMessageItem> & Pick<LarkMessageItem, 'message_id' | 'msg_type' | 'create_time'>): LarkMessageItem {
  return {
    sender: { id: 'ou_1', sender_type: 'user' },
    body: { content: '{"text":"hi"}' },
    ...overrides,
  };
}

const window = { startTime: Date.UTC(2026, 11, 3), endTime: Date.UTC(2026, 11, 3, 12) };

describe('parseLarkMessagePage', () => {
  it('reads the API envelope and keeps paging fields', () => {
    const page = parseLarkMessagePage(JSON.stringify({
      code: 0, msg: 'ok', data: { items: [item({ message_id: 'om_1', msg_type: 'text', create_time: String(Date.UTC(2026, 11, 3, 1)) })], has_more: true, page_token: 'pt-2' },
    }));
    expect(page.items.map(entry => entry.message_id)).toEqual(['om_1']);
    expect(page.hasMore).toBe(true);
    expect(page.pageToken).toBe('pt-2');
  });

  it('accepts a bare data payload and defaults paging fields', () => {
    const page = parseLarkMessagePage(JSON.stringify({ items: [], has_more: false }));
    expect(page).toEqual({ items: [], hasMore: false });
  });

  it('rejects non-JSON output and API error codes', () => {
    expect(() => parseLarkMessagePage('up to date')).toThrow(/non-JSON/);
    expect(() => parseLarkMessagePage('[]')).toThrow(/non-JSON/);
    expect(() => parseLarkMessagePage(JSON.stringify({ code: 99991663, msg: 'permission denied' }))).toThrow(/code 99991663 permission denied/);
  });
});

describe('createLarkCliBackfillSource', () => {
  it('refuses to run without lark-cli --as bot credentials', async () => {
    const run = vi.fn<LarkCliRunner>();
    const source = createLarkCliBackfillSource({ env: {}, run });
    await expect(source.listMessages('oc_1', window)).rejects.toThrow(/requires lark-cli --as bot credentials/);
    expect(run).not.toHaveBeenCalled();
  });

  it('pages through GET /open-apis/im/v1/messages newest-first inside the window', async () => {
    const calls: Array<{ args: string[]; env: NodeJS.ProcessEnv }> = [];
    const run: LarkCliRunner = (args, options) => {
      calls.push({ args, env: options.env });
      return Promise.resolve({
        stdout: JSON.stringify(calls.length === 1
          ? { code: 0, data: { items: [item({ message_id: 'om_1', msg_type: 'text', create_time: String(Date.UTC(2026, 11, 3, 2)) })], has_more: true, page_token: 'pt-2' } }
          : { code: 0, data: { items: [item({ message_id: 'om_0', msg_type: 'text', create_time: String(Date.UTC(2026, 11, 3, 1)) })], has_more: false } }),
        stderr: '',
      });
    };
    const source = createLarkCliBackfillSource({
      env: { LARKSUITE_CLI_APP_ID: 'cli_app', LARKSUITE_CLI_TENANT_ACCESS_TOKEN: 't' },
      run,
    });
    const items = await source.listMessages('oc_1', window);
    expect(items.map(entry => entry.message_id)).toEqual(['om_1', 'om_0']);
    expect(calls).toHaveLength(2);
    const [first, second] = calls;
    expect(first.args.slice(0, 4)).toEqual(['api', 'GET', '/open-apis/im/v1/messages', '--params']);
    expect(first.args.slice(-2)).toEqual(['--as', 'bot']);
    const firstParams = JSON.parse(first.args[4]) as Record<string, unknown>;
    expect(firstParams).toEqual({
      container_id_type: 'chat', container_id: 'oc_1', sort_type: 'ByCreateTimeDesc',
      start_time: window.startTime, end_time: window.endTime, page_size: 50,
    });
    expect(JSON.parse(second.args[4])).toMatchObject({ page_token: 'pt-2' });
    expect(first.env.LARKSUITE_CLI_APP_ID).toBe('cli_app');
    expect(first.env.LARKSUITE_CLI_TENANT_ACCESS_TOKEN).toBe('t');
    expect(first.env.LARKSUITE_CLI_NO_UPDATE_NOTIFIER).toBe('1');
  });

  it('surfaces lark-cli failures instead of returning an empty list', async () => {
    const source = createLarkCliBackfillSource({
      env: { LARKSUITE_CLI_TENANT_ACCESS_TOKEN: 't' },
      run: () => Promise.resolve({ stdout: '', stderr: 'Error: app not installed' }),
    });
    await expect(source.listMessages('oc_1', window)).rejects.toThrow(/messages list failed: Error: app not installed/);
  });
});

describe('toHistoryMessage', () => {
  it('maps text, attachments, cards and system messages into the query shape', () => {
    const text = toHistoryMessage(item({ message_id: 'om_t', msg_type: 'text', create_time: String(Date.UTC(2026, 11, 3, 1)) }));
    expect(text).toEqual({ direction: 'incoming', timestamp: '2026-12-03T01:00:00.000Z', messageId: 'om_t', content: 'hi', messageType: 'text', backfilled: true });

    const file = toHistoryMessage(item({
      message_id: 'om_f', msg_type: 'file', create_time: String(Date.UTC(2026, 11, 3, 2)),
      body: { content: JSON.stringify({ file_key: 'file_v3_abc', file_name: 'REQUIREMENTS.md' }) },
    }));
    expect(file).toEqual({
      direction: 'incoming', timestamp: '2026-12-03T02:00:00.000Z', messageId: 'om_f',
      content: '[file received] name=<REQUIREMENTS.md> key=<file_v3_abc>', messageType: 'file', backfilled: true,
      attachments: [{ type: 'file', fileKey: 'file_v3_abc', fileName: 'REQUIREMENTS.md' }],
    });

    const image = toHistoryMessage(item({
      message_id: 'om_i', msg_type: 'image', create_time: String(Date.UTC(2026, 11, 3, 2)),
      body: { content: JSON.stringify({ image_key: 'img_v3_x' }) },
    }));
    expect(image.attachments).toEqual([{ type: 'image', fileKey: 'img_v3_x', fileName: 'image_img_v3_x' }]);
    expect(image.content).toBe('[image received] name=<image_img_v3_x> key=<img_v3_x>');

    const outgoing = toHistoryMessage(item({ message_id: 'om_o', msg_type: 'text', create_time: String(Date.UTC(2026, 11, 3, 2)), sender: { id: 'cli_app', sender_type: 'app' } }));
    expect(outgoing.direction).toBe('outgoing');

    const card = toHistoryMessage(item({ message_id: 'om_c', msg_type: 'interactive', create_time: String(Date.UTC(2026, 11, 3, 2)), body: { content: '{"config":{}}' } }));
    expect(card.content).toBe('[Interactive Card]');
    expect(card.messageType).toBe('interactive');
    expect(card.attachments).toBeUndefined();

    const system = toHistoryMessage(item({ message_id: 'om_s', msg_type: 'system', create_time: String(Date.UTC(2026, 11, 3, 2)), body: { content: '{"template":"bot_added_group","user_id":"ou_1"}' } }));
    expect(system.content).toBe('{"template":"bot_added_group","user_id":"ou_1"}');
    expect(system.messageType).toBe('system');
  });

  it('flattens rich-text posts and keeps attachments without a key parseable', () => {
    const post = toHistoryMessage(item({
      message_id: 'om_p', msg_type: 'post', create_time: String(Date.UTC(2026, 11, 3, 2)),
      body: { content: JSON.stringify({ title: '需求', content: [[{ tag: 'text', text: '见附件 ' }, { tag: 'at', user_id: 'ou_9' }, { tag: 'hr' }], [{ tag: 'file', file_key: 'file_v3_1', file_name: 'a.csv' }]] }) },
    }));
    expect(post.content).toBe('需求\n见附件 @ou_9\n---\n[file received] name=<a.csv> key=<file_v3_1>');

    const noKey = toHistoryMessage(item({ message_id: 'om_n', msg_type: 'file', create_time: String(Date.UTC(2026, 11, 3, 2)), body: { content: 'not json' } }));
    expect(noKey.content).toBe('[file received] name=<file_unknown> key=<>');
    expect(noKey.attachments).toEqual([{ type: 'file', fileName: 'file_unknown' }]);
  });
});

describe('mergeBackfilledDays', () => {
  const localDay = (date: string, ids: string[]): HistoryDay => ({
    date,
    path: `/ws/chat/${date}/oc_1.md`,
    messages: ids.map((id, index) => ({ direction: 'incoming' as const, timestamp: `${date}T09:00:0${index}.000Z`, messageId: id, content: id })),
  });

  it('drops known, deleted and out-of-window messages and appends the rest in time order', () => {
    const merged = mergeBackfilledDays(
      [localDay('2026-12-03', ['om_local'])],
      [
        item({ message_id: 'om_pre', msg_type: 'text', create_time: String(Date.UTC(2026, 11, 3, 1)) }),
        item({ message_id: 'om_local', msg_type: 'text', create_time: String(Date.UTC(2026, 11, 3, 9)) }),
        item({ message_id: 'om_gone', msg_type: 'text', create_time: String(Date.UTC(2026, 11, 3, 10)), deleted: true }),
        item({ message_id: 'om_pre_pre', msg_type: 'text', create_time: String(Date.UTC(2026, 11, 2, 23)) }),
        item({ message_id: 'om_late', msg_type: 'text', create_time: String(Date.UTC(2026, 11, 3, 13)) }),
        item({ message_id: 'om_dup', msg_type: 'text', create_time: String(Date.UTC(2026, 11, 3, 11)) }),
        item({ message_id: 'om_dup', msg_type: 'text', create_time: String(Date.UTC(2026, 11, 3, 11)) }),
      ],
      window
    );
    expect(merged).toHaveLength(1);
    expect(merged[0].path).toBe('/ws/chat/2026-12-03/oc_1.md');
    expect(merged[0].messages.map(message => message.messageId)).toEqual(['om_pre', 'om_local', 'om_dup']);
    expect(merged[0].messages[0].backfilled).toBe(true);
    expect(merged[0].messages[1].backfilled).toBeUndefined();
  });

  it('creates newest-first days with an empty path when nothing was logged locally', () => {
    const merged = mergeBackfilledDays(
      [localDay('2026-12-02', ['om_old'])],
      [item({ message_id: 'om_a', msg_type: 'text', create_time: String(Date.UTC(2026, 11, 3, 2)) })],
      window
    );
    expect(merged.map(day => [day.date, day.path])).toEqual([['2026-12-03', ''], ['2026-12-02', '/ws/chat/2026-12-02/oc_1.md']]);
  });
});

describe('HistoryBackfillSource contract', () => {
  it('is satisfied by a plain object with listMessages', async () => {
    const source: HistoryBackfillSource = { listMessages: chatId => Promise.resolve([item({ message_id: chatId, msg_type: 'text', create_time: '0' })]) };
    const items = await source.listMessages('oc_x', window);
    expect(items[0].message_id).toBe('oc_x');
  });
});

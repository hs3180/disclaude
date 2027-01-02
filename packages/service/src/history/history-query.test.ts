/**
 * Tests for the structured chat history query (Issue #5603).
 *
 * Covers the storage contract shared with MessageLogger: per-day files under
 * `<workspace>/chat/<YYYY-MM-DD>/<chatId>.md`, entry framing, newest-first day
 * ordering, the historyDays default, cross-day limit truncation and the
 * empty-but-not-error case for unknown chats.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';

const { mockState } = vi.hoisted(() => ({
  mockState: {
    workspaceDir: '/tmp/history-query-test',
    sessionConfig: { historyDays: 7, maxContextLength: 10000 },
  },
}));

vi.mock('@disclaude/core', async () => {
  const actual = await vi.importActual<typeof import('@disclaude/core')>('@disclaude/core');
  return {
    ...actual,
    Config: {
      getWorkspaceDir: () => mockState.workspaceDir,
      getSessionRestoreConfig: () => mockState.sessionConfig,
    },
    MESSAGE_LOGGING: { LOGS_DIR: 'chat' },
  };
});

import { queryChatHistory } from './history-query.js';

async function writeDay(date: string, chatId: string, entries: Array<{ dir: 'in' | 'out'; id: string; text: string }>): Promise<void> {
  const dayDir = path.join(mockState.workspaceDir, 'chat', date);
  await fs.mkdir(dayDir, { recursive: true });
  const body = entries.map(entry =>
    `${entry.dir === 'in' ? '👤' : '🤖'} [2026-10-${date.slice(-2)}T09:00:00.000Z] (${entry.id})\n${entry.text}\n\n---\n\n`
  ).join('');
  await fs.writeFile(path.join(dayDir, `${chatId}.md`), body);
}

describe('queryChatHistory', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'history-query-test-'));
    mockState.workspaceDir = tmpDir;
    mockState.sessionConfig = { historyDays: 7, maxContextLength: 10000 };
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('resolves an unknown chat to an empty result instead of failing', async () => {
    const result = await queryChatHistory({ chatId: 'no-such-chat' });
    expect(result).toMatchObject({ chatId: 'no-such-chat', days: [], totalMessages: 0, truncatedByLimit: false });
  });

  it('parses entries with direction, timestamp, id and content', async () => {
    await writeDay('2026-10-01', 'c1', [
      { dir: 'in', id: 'm1', text: '你好' },
      { dir: 'out', id: 'm2', text: '收到\n第二行' },
    ]);
    const result = await queryChatHistory({ chatId: 'c1' });
    expect(result.days).toHaveLength(1);
    const [day] = result.days;
    expect(day.date).toBe('2026-10-01');
    expect(day.path).toBe(path.join(tmpDir, 'chat', '2026-10-01', 'c1.md'));
    expect(day.messages).toEqual([
      { direction: 'incoming', timestamp: '2026-10-01T09:00:00.000Z', messageId: 'm1', content: '你好' },
      { direction: 'outgoing', timestamp: '2026-10-01T09:00:00.000Z', messageId: 'm2', content: '收到\n第二行' },
    ]);
    expect(result.totalMessages).toBe(2);
  });

  // Issue #5771: non-text entries are logged as a `[<type> received]` placeholder.
  // `name=`/`key=` are new; the pre-#5771 form (path only, or nothing when the
  // download failed) must keep parsing, and plain text must gain no keys.
  it('exposes messageType and attachments for logged non-text entries in old and new forms (#5771)', async () => {
    const timestamp = '2026-10-01T09:00:00.000Z';
    await writeDay('2026-10-01', 'c1', [
      { dir: 'in', id: 'm1', text: '[file received] name=<my brief v2.pdf> key=<file_v3_abc> → /ws/downloads/my brief v2.pdf' },
      { dir: 'in', id: 'm2', text: '[image received] → /ws/downloads/image_img_v3_x.png' },
      { dir: 'in', id: 'm3', text: '[file received] name=<brief.pdf> key=<file_v3_def>' },
      { dir: 'in', id: 'm4', text: '[audio received]' },
      { dir: 'in', id: 'm5', text: '[Interactive Card] 请选择' },
      { dir: 'in', id: 'm6', text: '普通文本\n[not a placeholder] key=<x>' },
      { dir: 'in', id: 'm8', text: '[分享的群名片: oc_x]' },
      { dir: 'out', id: 'm7', text: '收到' },
    ]);
    const result = await queryChatHistory({ chatId: 'c1' });
    expect(result.days[0].messages).toEqual([
      { direction: 'incoming', timestamp, messageId: 'm1', content: '[file received] name=<my brief v2.pdf> key=<file_v3_abc> → /ws/downloads/my brief v2.pdf',
        messageType: 'file', attachments: [{ type: 'file', fileKey: 'file_v3_abc', fileName: 'my brief v2.pdf', localPath: '/ws/downloads/my brief v2.pdf' }] },
      { direction: 'incoming', timestamp, messageId: 'm2', content: '[image received] → /ws/downloads/image_img_v3_x.png',
        messageType: 'image', attachments: [{ type: 'image', localPath: '/ws/downloads/image_img_v3_x.png' }] },
      { direction: 'incoming', timestamp, messageId: 'm3', content: '[file received] name=<brief.pdf> key=<file_v3_def>',
        messageType: 'file', attachments: [{ type: 'file', fileKey: 'file_v3_def', fileName: 'brief.pdf' }] },
      { direction: 'incoming', timestamp, messageId: 'm4', content: '[audio received]', messageType: 'audio', attachments: [{ type: 'audio' }] },
      { direction: 'incoming', timestamp, messageId: 'm5', content: '[Interactive Card] 请选择', messageType: 'interactive' },
      { direction: 'incoming', timestamp, messageId: 'm6', content: '普通文本\n[not a placeholder] key=<x>' },
      { direction: 'incoming', timestamp, messageId: 'm8', content: '[分享的群名片: oc_x]', messageType: 'share_chat' },
      { direction: 'outgoing', timestamp, messageId: 'm7', content: '收到' },
    ]);
    // Plain text entries carry exactly the pre-#5771 keys, so JSON output is unchanged for them.
    expect(Object.keys(result.days[0].messages[5])).toEqual(['direction', 'timestamp', 'messageId', 'content']);
    expect(result.totalMessages).toBe(8);
  });

  it('orders days newest-first and caps lookback at the days option', async () => {
    for (const date of ['2026-10-01', '2026-10-02', '2026-10-03']) {
      await writeDay(date, 'c2', [{ dir: 'in', id: `id-${date}`, text: date }]);
    }
    const result = await queryChatHistory({ chatId: 'c2', days: 2 });
    const dates = result.days.map(day => day.date);
    expect(dates).toEqual(['2026-10-03', '2026-10-02']);
  });

  it('defaults lookback to sessionRestore.historyDays', async () => {
    for (const date of ['2026-10-01', '2026-10-02', '2026-10-03']) {
      await writeDay(date, 'c3', [{ dir: 'in', id: `id-${date}`, text: date }]);
    }
    mockState.sessionConfig = { historyDays: 1, maxContextLength: 10000 };
    const result = await queryChatHistory({ chatId: 'c3' });
    expect(result.days.map(day => day.date)).toEqual(['2026-10-03']);
  });

  it('keeps the newest N messages across days under limit and marks truncation', async () => {
    await writeDay('2026-10-01', 'c4', [
      { dir: 'in', id: 'a1', text: 'old-1' },
      { dir: 'in', id: 'a2', text: 'old-2' },
    ]);
    await writeDay('2026-10-02', 'c4', [
      { dir: 'in', id: 'b1', text: 'new-1' },
      { dir: 'in', id: 'b2', text: 'new-2' },
      { dir: 'in', id: 'b3', text: 'new-3' },
    ]);
    const result = await queryChatHistory({ chatId: 'c4', limit: 4 });
    expect(result.truncatedByLimit).toBe(true);
    expect(result.totalMessages).toBe(4);
    // Newest day survives in full; the older day contributes its newest tail.
    expect(result.days[0].messages.map(message => message.messageId)).toEqual(['b1', 'b2', 'b3']);
    expect(result.days[1].messages.map(message => message.messageId)).toEqual(['a2']);
  });

  it('does not mark truncation when everything fits under limit', async () => {
    await writeDay('2026-10-01', 'c5', [{ dir: 'in', id: 'x1', text: 'only' }]);
    const result = await queryChatHistory({ chatId: 'c5', limit: 10 });
    expect(result.truncatedByLimit).toBe(false);
    expect(result.totalMessages).toBe(1);
  });

  it('rejects an empty chatId', async () => {
    await expect(queryChatHistory({ chatId: '  ' })).rejects.toThrow('chatId');
  });
});

// Issue #5771: `--backfill` merges channel-listed messages that are missing
// locally (sent before the bot joined / while the service was down). The
// source is injected; without the option the result shape is byte-identical.
describe('queryChatHistory backfill (#5771)', () => {
  let tmpDir: string;

  beforeEach(async () => {
    vi.useFakeTimers({ now: new Date('2026-12-03T12:00:00.000Z') });
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'history-backfill-test-'));
    mockState.workspaceDir = tmpDir;
    mockState.sessionConfig = { historyDays: 7, maxContextLength: 10000 };
  });

  afterEach(async () => {
    vi.useRealTimers();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  const listed = [
    { message_id: 'om_pre', msg_type: 'text', create_time: String(Date.UTC(2026, 11, 3, 1)), sender: { id: 'ou_1', sender_type: 'user' }, body: { content: JSON.stringify({ text: '启动说明' }) } },
    { message_id: 'om_file', msg_type: 'file', create_time: String(Date.UTC(2026, 11, 3, 2)), sender: { id: 'ou_1', sender_type: 'user' }, body: { content: JSON.stringify({ file_key: 'file_v3_00181_abc', file_name: 'REQUIREMENTS.md' }) } },
    { message_id: 'om_welcome', msg_type: 'text', create_time: String(Date.UTC(2026, 11, 3, 11)), sender: { id: 'cli_app', sender_type: 'app' }, body: { content: JSON.stringify({ text: '欢迎' }) } },
    { message_id: 'om_sys', msg_type: 'system', create_time: String(Date.UTC(2026, 11, 3, 12)), body: { content: JSON.stringify({ template: 'bot_added_group', user_id: 'ou_1' }) } },
  ];

  it('returns the pre-join text and file with their fileKey and marks them backfilled', async () => {
    await fs.mkdir(path.join(tmpDir, 'chat', '2026-12-03'), { recursive: true });
    await fs.writeFile(
      path.join(tmpDir, 'chat', '2026-12-03', 'oc_new.md'),
      '🤖 [2026-12-03T11:00:00.000Z] (om_welcome)\n欢迎\n\n---\n\n'
    );
    const window = { startTime: Date.UTC(2026, 11, 3), endTime: Date.UTC(2026, 11, 3, 12) };
    const source = { listMessages: vi.fn((chatId: string) => {
      expect(chatId).toBe('oc_new');
      return Promise.resolve(listed);
    }) };
    const result = await queryChatHistory({ chatId: 'oc_new', days: 1, backfill: source });
    expect(source.listMessages).toHaveBeenCalledWith('oc_new', window);
    expect(result.days).toHaveLength(1);
    expect(result.backfilledMessages).toBe(3);
    expect(result.totalMessages).toBe(4);
    expect(result.truncatedByLimit).toBe(false);
    const [day] = result.days;
    expect(day.path).toBe(path.join(tmpDir, 'chat', '2026-12-03', 'oc_new.md'));
    expect(day.messages.map(message => [message.messageId, message.direction, message.backfilled ?? false])).toEqual([
      ['om_pre', 'incoming', true],
      ['om_file', 'incoming', true],
      ['om_welcome', 'outgoing', false],
      ['om_sys', 'incoming', true],
    ]);
    const [, file] = day.messages;
    expect(file).toMatchObject({
      messageType: 'file',
      timestamp: '2026-12-03T02:00:00.000Z',
      content: '[file received] name=<REQUIREMENTS.md> key=<file_v3_00181_abc>',
      attachments: [{ type: 'file', fileKey: 'file_v3_00181_abc', fileName: 'REQUIREMENTS.md' }],
    });
    expect(file.attachments?.[0]).not.toHaveProperty('localPath');
    expect(day.messages[0].content).toBe('启动说明');
    expect(day.messages[3].messageType).toBe('system');
    // Local files are never written by a backfill query.
    expect(await fs.readdir(path.join(tmpDir, 'chat'))).toEqual(['2026-12-03']);
  });

  it('reports a day with an empty path when the chat has no local history at all', async () => {
    const result = await queryChatHistory({ chatId: 'oc_new', days: 1, backfill: { listMessages: () => Promise.resolve(listed) } });
    expect(result.days.map(day => [day.date, day.path])).toEqual([['2026-12-03', '']]);
    expect(result.backfilledMessages).toBe(4);
    expect(result.totalMessages).toBe(4);
  });

  it('applies --limit after the merge', async () => {
    const result = await queryChatHistory({ chatId: 'oc_new', days: 1, limit: 2, backfill: { listMessages: () => Promise.resolve(listed) } });
    expect(result.days[0].messages.map(message => message.messageId)).toEqual(['om_welcome', 'om_sys']);
    expect(result.truncatedByLimit).toBe(true);
    expect(result.backfilledMessages).toBe(4);
  });

  it('leaves the result shape untouched without backfill and never calls the source by default', async () => {
    await writeDay('2026-12-03', 'oc_new', [{ dir: 'in', id: 'om_local', text: '本地' }]);
    const result = await queryChatHistory({ chatId: 'oc_new', days: 1 });
    expect(Object.keys(result)).toEqual(['chatId', 'days', 'totalMessages', 'truncatedByLimit']);
    expect(result.totalMessages).toBe(1);
    expect(result.days[0].messages[0]).not.toHaveProperty('backfilled');
  });

  it('propagates a source failure instead of silently returning local-only history', async () => {
    await expect(queryChatHistory({
      chatId: 'oc_new',
      days: 1,
      backfill: { listMessages: () => Promise.reject(new Error('lark-cli down')) },
    })).rejects.toThrow('lark-cli down');
  });
});

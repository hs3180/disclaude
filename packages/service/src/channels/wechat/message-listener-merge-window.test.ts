/**
 * #5804: an attachment notification and the same peer's text sent right after (or before)
 * it reach the session as one turn in arrival order; a closed window, a failed download,
 * a disabled window and stop() all keep the pre-#5804 behaviour. An attachment that ends up
 * alone asks the model for a neutral description and the attachment's purpose instead of
 * another answer to the earlier question (suggestion 3, #5181).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IncomingMessage } from '@disclaude/core';
import { WeChatMessageListener, type WeChatListenerOptions, type MessageProcessor, type WeChatListenerState } from './message-listener.js';
import { WeChatStateStore } from './state-store.js';
import { WeChatMediaError } from './media-error.js';
import type { WeChatApiClient } from './api-client.js';
import type { WeChatUpdate } from './types.js';

const logger = vi.hoisted(() => ({ warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() }));
vi.mock('@disclaude/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@disclaude/core')>()),
  createLogger: () => logger,
}));
const owned: WeChatMessageListener[] = [], dirs: string[] = [];
afterEach(async () => {
  for (const l of owned.splice(0)) { await l.stop(); }
  for (const d of dirs.splice(0)) { await fs.rm(d, { recursive: true, force: true }); }
  vi.restoreAllMocks();
});

const image: WeChatUpdate = { message_id: 'image', from_user_id: 'peer', context_token: 'ctx-image',
  item_list: [{ type: 2, image_item: { media: { encrypt_query_param: 'private-ref', aes_key: 'private-key' } } }] };
const text: WeChatUpdate = { message_id: 'text', from_user_id: 'peer', context_token: 'ctx-text',
  item_list: [{ type: 1, text_item: { text: '这张图里的报错怎么处理' } }] };
const laterText: WeChatUpdate = { message_id: 'text-2', from_user_id: 'peer', context_token: 'ctx-text-2',
  item_list: [{ type: 1, text_item: { text: '把这张图的报错修掉' } }] };
/** The generic notice of a ready attachment turn (#5754/#5181/#5804), spelled out as the contract. */
const ATTACHMENT_NOTICE = '[Attachments from an earlier message are now available. Later user instructions take precedence; '
  + 'do not restart or repeat already completed work. If no new instruction accompanies this message, do not apply an earlier '
  + 'question or task to the attachment: state briefly and neutrally what the attachment is, then wait for the user to say what '
  + 'they want done with it.]';

/** A download that never finishes on its own; rejects with the abort signal like a real fetch. */
const hangingDownload = (): NonNullable<WeChatListenerOptions['resolveAttachment']> =>
  (_item, signal) => new Promise((_resolve, reject) => {
    const abort = () => reject(new DOMException('aborted', 'AbortError'));
    if (signal?.aborted) { abort(); return; }
    signal?.addEventListener('abort', abort, { once: true });
  });

/** Real listener wiring with a controllable poll feed: `push` hands the next batch to the loop, in order. */
async function fixture(resolve: NonNullable<WeChatListenerOptions['resolveAttachment']>, mergeWindowMs: number) {
  // restoreAllMocks keeps vi.fn() history: observe only this test's listener logs.
  logger.info.mockClear(); logger.error.mockClear();
  const dir = await fs.mkdtemp(join(tmpdir(), 'wechat-merge-window-'));
  dirs.push(dir);
  const path = join(dir, 'shot.png'); await fs.writeFile(path, 'fixture');
  const store = new WeChatStateStore(dir);
  const queued: WeChatUpdate[][] = [];
  let wake: ((batch: WeChatUpdate[]) => void) | undefined;
  let cursor = 'before';
  let snapshot: WeChatListenerState | undefined;
  const client = {
    setUpdatesCursor: (value: string) => { cursor = value; }, getUpdatesCursor: () => cursor,
    acknowledgeUpdates: () => { cursor = 'after'; },
    getUpdates: vi.fn().mockImplementation(({ signal }: { signal: AbortSignal }) => {
      const batch = queued.shift();
      if (batch) { return Promise.resolve(batch); }
      return new Promise<WeChatUpdate[]>((resolvePoll, reject) => {
        const abort = () => { wake = undefined; reject(new DOMException('aborted', 'AbortError')); };
        if (signal.aborted) { abort(); return; }
        signal.addEventListener('abort', abort, { once: true });
        wake = (next) => { signal.removeEventListener('abort', abort); resolvePoll(next); };
      });
    }),
  };
  const processor = vi.fn().mockResolvedValue(undefined);
  const listener = new WeChatMessageListener(client as unknown as WeChatApiClient, processor as MessageProcessor, {
    checkpoint: async value => { await store.saveSession({ ...value, botId: 'bot', contexts: {} }); snapshot = value; },
    resolveAttachment: resolve, mergeWindowMs,
  });
  owned.push(listener);
  const push = (batch: WeChatUpdate[]) => { if (wake) { const hand = wake; wake = undefined; hand(batch); } else { queued.push(batch); } };
  return { store, listener, processor, push, path, snapshot: () => snapshot };
}

const turns = (processor: { mock: { calls: ReadonlyArray<readonly unknown[]> } }) => processor.mock.calls.map(call => call[0] as IncomingMessage);

describe('attachment/text merge window (#5804)', () => {
  it('image first, text 12s later: the text joins the held attachment as one turn in arrival order; both ids confirmed', async () => {
    const f = await fixture(() => Promise.resolve({ fileName: 'shot.png', filePath: join(tmpdir(), 'shot.png') }), 12_000);
    f.push([image]); f.listener.start();
    await vi.waitFor(() => expect(logger.info).toHaveBeenCalledWith(expect.objectContaining({ msgId: 'image', mergeWindowMs: 12_000 }),
      'WeChat attachment turn held for merge window'));
    expect(f.processor).not.toHaveBeenCalled();
    f.push([text]);
    await vi.waitFor(() => expect(f.processor).toHaveBeenCalledOnce());
    const [turn] = turns(f.processor);
    expect(turn).toMatchObject({ messageId: 'image', chatId: 'peer', messageType: 'image',
      metadata: { attachmentRecovery: expect.objectContaining({ state: 'completed', originalMessageId: 'image' }) } });
    expect(turn.attachments).toEqual([expect.objectContaining({ fileName: 'shot.png' })]);
    expect(turn.content).toMatch(/^\[Attachments from an earlier message are now available\.[^\n]*\]\n\n\[Image received\]\n\n这张图里的报错怎么处理$/);
    expect(turn.content).not.toContain('系统注记');
    await vi.waitFor(() => expect(f.snapshot()?.seenMessageIds).toEqual(expect.arrayContaining(['image', 'text'])));
    await f.listener.stop();
    expect((await f.store.loadSession('bot')).mediaInbox).toBeUndefined();
  });

  it('image first, no text inside the window: the notification is delivered unchanged when the window closes', async () => {
    const f = await fixture(() => Promise.resolve({ fileName: 'shot.png', filePath: join(tmpdir(), 'shot.png') }), 40);
    f.push([image]); f.listener.start();
    await vi.waitFor(() => expect(f.processor).toHaveBeenCalledOnce());
    const [turn] = turns(f.processor);
    expect(turn.messageId).toBe('image');
    expect(turn.content).toBe(`${ATTACHMENT_NOTICE}\n\n[Image received]`);
    // Text after the window is a plain turn, exactly as before.
    f.push([text]);
    await vi.waitFor(() => expect(f.processor).toHaveBeenCalledTimes(2));
    expect(turns(f.processor)[1]).toMatchObject({ messageId: 'text', content: '这张图里的报错怎么处理' });
  });

  it('attachment alone after an answered question (#5804 suggestion 3): the turn asks for a neutral description and the attachment\'s purpose, not another answer to that question; the attachment is delivered once', async () => {
    const f = await fixture(() => Promise.resolve({ fileName: 'shot.png', filePath: join(tmpdir(), 'shot.png') }), 40);
    // Turn 1: the user's question about the first screenshot, answered in its own turn as before.
    f.push([text]); f.listener.start();
    await vi.waitFor(() => expect(f.processor).toHaveBeenCalledOnce());
    expect(turns(f.processor)[0]).toMatchObject({ messageId: 'text', content: '这张图里的报错怎么处理' });
    // Turn 2: a new screenshot alone, no text inside the window → the model input names no earlier
    // question and tells the model to describe the attachment neutrally and wait (synthetic stand-in
    // for "the output does not answer Q1 again"; the real-model check is the maintainer's device).
    f.push([image]);
    await vi.waitFor(() => expect(f.processor).toHaveBeenCalledTimes(2));
    const [, alone] = turns(f.processor);
    expect(alone).toMatchObject({ messageId: 'image', chatId: 'peer', messageType: 'image',
      metadata: { attachmentRecovery: expect.objectContaining({ state: 'completed', originalMessageId: 'image' }) } });
    expect(alone.content).toBe(`${ATTACHMENT_NOTICE}\n\n[Image received]`);
    expect(alone.content).toContain('If no new instruction accompanies this message, do not apply an earlier question or task to the attachment');
    expect(alone.content).toContain('state briefly and neutrally what the attachment is, then wait for the user to say what they want done with it.');
    expect(alone.content).not.toContain('这张图里的报错怎么处理');
    // Not dropped (the attachment rides along) and not re-sent (exactly one turn for the image).
    expect(alone.attachments).toEqual([expect.objectContaining({ fileName: 'shot.png' })]);
    expect(f.processor.mock.calls.filter(call => (call[0] as IncomingMessage).messageId === 'image')).toHaveLength(1);
    // Turn 3: text that arrives after the window is a plain turn, as before — it carries the
    // instruction the model was told to wait for.
    f.push([laterText]);
    await vi.waitFor(() => expect(f.processor).toHaveBeenCalledTimes(3));
    expect(turns(f.processor)[2]).toMatchObject({ messageId: 'text-2', content: '把这张图的报错修掉' });
    expect(turns(f.processor)[2].content).not.toContain('Attachments from an earlier message');
    await vi.waitFor(() => expect(f.snapshot()?.seenMessageIds).toEqual(expect.arrayContaining(['text', 'image', 'text-2'])));
  });

  it('text first while the image is still downloading: the text waits (off the poll loop) and is replayed once with the attachment', async () => {
    let release!: (value: { fileName: string; filePath: string }) => void;
    const f = await fixture((_item, signal) => new Promise((resolve, reject) => {
      release = resolve; signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
    }), 12_000);
    f.push([image, text]); f.listener.start();
    await vi.waitFor(() => expect(logger.info).toHaveBeenCalledWith(expect.objectContaining({ msgId: 'text', queued: 1 }),
      'WeChat text held for the attachment merge window'));
    // The poll loop kept running: the batch was acknowledged while the text is held.
    await vi.waitFor(() => expect(f.snapshot()?.cursor).toBe('after'));
    expect(f.processor).not.toHaveBeenCalled();
    release({ fileName: 'shot.png', filePath: f.path });
    await vi.waitFor(() => expect(f.processor).toHaveBeenCalledOnce());
    const [turn] = turns(f.processor);
    expect(turn).toMatchObject({ messageId: 'image', metadata: { attachmentRecovery: expect.objectContaining({ state: 'completed', resumedRequest: true, resumedFromMessageId: 'text' }) } });
    expect(turn.content).toContain('这张图里的报错怎么处理\n\n[Image received]');
    expect(turn.content).not.toContain('仍在处理中');
    await vi.waitFor(() => expect(f.snapshot()?.seenMessageIds).toEqual(expect.arrayContaining(['image', 'text'])));
  });

  it('text first, download slower than the window: the text goes out with the #5754 status line, unchanged', async () => {
    const f = await fixture(hangingDownload(), 40);
    f.push([image, text]); f.listener.start();
    await vi.waitFor(() => expect(f.processor).toHaveBeenCalledOnce());
    expect(turns(f.processor)[0]).toMatchObject({ messageId: 'text' });
    expect(turns(f.processor)[0].content).toBe('这张图里的报错怎么处理\n[系统注记: 此前发送的 1 条图片/文件消息仍在处理中(排队/下载中),暂无法读取;无需重新发送]');
    await vi.waitFor(() => expect(f.snapshot()?.seenMessageIds).toContain('text'));
  });

  it('a failed download is not delayed: the held text goes out plain first, then the recovery notice keeps its own turn', async () => {
    const f = await fixture(() => Promise.reject(new WeChatMediaError({ stage: 'decrypt', reason: 'decrypt', elapsedMs: 1 })), 12_000);
    f.push([image, text]); f.listener.start();
    await vi.waitFor(() => expect(f.processor).toHaveBeenCalledTimes(2));
    const [held, notice] = turns(f.processor);
    expect(held).toMatchObject({ messageId: 'text', content: '这张图里的报错怎么处理' });
    expect(notice).toMatchObject({ messageId: expect.stringMatching(/^media-failure:/),
      metadata: { attachmentRecovery: expect.objectContaining({ state: 'failed', originalMessageId: 'image' }) } });
    expect(notice.content).toContain('Attachment processing failed');
  });

  it('mergeWindowMs: 0 keeps the separate turns', async () => {
    const f = await fixture(() => Promise.resolve({ fileName: 'shot.png', filePath: join(tmpdir(), 'shot.png') }), 0);
    f.push([image, text]); f.listener.start();
    await vi.waitFor(() => expect(f.processor).toHaveBeenCalledTimes(2));
    const [first, second] = turns(f.processor);
    expect(first).toMatchObject({ messageId: 'text' });
    expect(first.content).toContain('仍在处理中');
    expect(second).toMatchObject({ messageId: 'image' });
    expect(second.content).toContain('这张图里的报错怎么处理');
  });

  it('stop() never waits out the window: a held attachment is delivered and its recovery record closed cleanly', async () => {
    const f = await fixture(() => Promise.resolve({ fileName: 'shot.png', filePath: join(tmpdir(), 'shot.png') }), 12_000);
    f.push([image]); f.listener.start();
    await vi.waitFor(() => expect(logger.info).toHaveBeenCalledWith(expect.objectContaining({ msgId: 'image' }),
      'WeChat attachment turn held for merge window'));
    expect(f.processor).not.toHaveBeenCalled();
    await f.listener.stop();
    expect(f.processor).toHaveBeenCalledOnce();
    expect(turns(f.processor)[0]).toMatchObject({ messageId: 'image' });
    const saved = await f.store.loadSession('bot');
    expect(saved.mediaInbox).toBeUndefined();
    expect(saved.seenMessageIds).toContain('image');
  });
});

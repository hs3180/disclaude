/**
 * WeChat Message Listener.
 *
 * Implements long-poll based message listening via the getUpdates API.
 * Handles message deduplication, type parsing, and graceful shutdown.
 *
 * @module channels/wechat/message-listener
 * @see Issue #1556 - WeChat Channel Feature Enhancement (Phase 3.1)
 */

import { createLogger, type IncomingMessage } from '@disclaude/core';
import { WeChatApiError, type WeChatApiClient } from './api-client.js';
import type { WeChatUpdate, WeChatImageItem, WeChatFileItem } from './types.js';
import { WeChatMediaError } from './media-error.js';
import { WeChatMediaInbox, type MediaInboxEntry } from './media-inbox.js';

const logger = createLogger('WeChatMessageListener');

/** Maximum number of consecutive errors before extended backoff. */
const MAX_CONSECUTIVE_ERRORS = 5;

/** Exponential backoff base for consecutive errors (milliseconds). */
const BACKOFF_BASE_MS = 2_000;

/** Maximum backoff delay (milliseconds). */
const MAX_BACKOFF_MS = 30_000;

/** Maximum dedup cache size before FIFO eviction. */
const MAX_DEDUP_CACHE_SIZE = 10_000;

/** Number of entries to evict when dedup cache is full. */
const DEDUP_EVICTION_COUNT = 5_000;

/**
 * Grace before stop() stops waiting for a poll loop whose transport wait
 * ignored its abort signal (#5479). Shutdown must not be held hostage by a
 * wedged request; the loop still exits on its own once it observes the abort.
 */
const STOP_GRACE_MS = 5_000;

/**
 * Callback for processing received messages.
 */
export type MessageProcessor = (message: IncomingMessage) => Promise<void>;

/**
 * One per-peer slot of the #5804 merge window: a turn held for at most the window
 * so the same peer's counterpart (text ↔ attachment notification) can join it.
 * `settle` resumes the media worker that handed over a held notification.
 */
interface HeldTurn {
  kind: 'media' | 'text';
  message: IncomingMessage;
  /** Message ids confirmed as processed once the held turn is delivered. */
  ids: string[];
  timer?: ReturnType<typeof setTimeout>;
  settle?: (error?: unknown) => void;
}

/**
 * Remote login confirmation derived from actual traffic (#5479).
 *
 * - 'pending': listening started, but the remote has not answered yet
 * - 'confirmed': the remote accepted a poll or a startup session probe
 * - 'login-expired': the remote rejected the credentials (-14/401); re-login required
 */
export type WeChatAuthConfirmation = 'pending' | 'confirmed' | 'login-expired';

export interface WeChatListenerState {
  cursor: string;
  seenMessageIds: string[];
  mediaInbox?: MediaInboxEntry[];
}

export interface WeChatListenerOptions {
  state?: WeChatListenerState;
  checkpoint?: (state: WeChatListenerState) => Promise<void>;
  /** Keep reply credentials out of generic message/thread metadata. */
  onContext?: (peer: string, token: string) => void;
  resolveAttachment?: (item: WeChatImageItem | WeChatFileItem, signal?: AbortSignal) => Promise<NonNullable<IncomingMessage['attachments']>[number]>;
  /**
   * #5804 merge window in milliseconds (0 = off, the listener default; the channel
   * passes `mergeWindowMs` or its own 12 s default). An attachment notification
   * is held for the window so the same peer's text arriving inside it joins the same
   * turn; text arriving while the same peer's media is still queued is held the same
   * way. Only inert when the media inbox is not configured.
   */
  mergeWindowMs?: number;
}

/**
 * WeChat Message Listener.
 *
 * Long-polls the getUpdates API for incoming messages, converts them
 * to the universal IncomingMessage format, and passes them to the
 * registered message processor.
 *
 * Features:
 * - Long-poll based message receiving (35s timeout)
 * - Message deduplication via seen message IDs (FIFO eviction)
 * - Exponential backoff on consecutive errors
 * - Graceful shutdown via AbortController
 */
export class WeChatMessageListener {
  private readonly client: WeChatApiClient;
  private readonly processor: MessageProcessor;
  private abortController?: AbortController;
  private pollPromise?: Promise<void>;
  private readonly seenMessageIds: Set<string>;
  private consecutiveErrors: number;
  private remoteAuth: WeChatAuthConfirmation;
  private readonly mediaInbox: WeChatMediaInbox;
  private mediaWorker?: Promise<void>;
  private checkpointFlight: Promise<void> = Promise.resolve();
  private readonly mergeWindowMs: number;
  /** #5804: at most one held turn per peer. */
  private readonly held = new Map<string, HeldTurn>();

  /**
   * Create a new message listener.
   *
   * @param client - WeChat API client
   * @param processor - Callback to process incoming messages
   */
  constructor(client: WeChatApiClient, processor: MessageProcessor, private readonly options: WeChatListenerOptions = {}) {
    this.client = client;
    this.processor = processor;
    this.seenMessageIds = new Set(options.state?.seenMessageIds.slice(-MAX_DEDUP_CACHE_SIZE));
    if (options.state) { this.client.setUpdatesCursor(options.state.cursor); }
    this.consecutiveErrors = 0;
    this.remoteAuth = 'pending';
    this.mergeWindowMs = Math.max(0, options.mergeWindowMs ?? 0);
    this.mediaInbox = new WeChatMediaInbox(options.state?.mediaInbox?.filter(e => !this.seenMessageIds.has(e.id)),
      () => this.checkpoint(), (update, signal, cached) => this.convertToIncomingMessage(update, signal, cached),
      message => this.acceptMedia(message));
  }

  /**
   * Start the message listening loop.
   *
   * Begins long-polling for incoming messages. The loop runs
   * until stop() is called or an unrecoverable error occurs.
   */
  start(): void {
    if (this.abortController) {
      logger.warn('Message listener already running');
      return;
    }

    this.abortController = new AbortController();
    this.consecutiveErrors = 0;
    this.remoteAuth = 'pending';
    this.mediaWorker = this.mediaInbox.run(this.abortController.signal);
    this.pollPromise = this.pollLoop(this.abortController.signal);
    logger.info('WeChat message listener started');
  }

  /**
   * Stop the message listening loop.
   *
   * Aborts the current poll and waits for the loop to exit.
   * Safe to call multiple times.
   */
  async stop(): Promise<void> {
    if (!this.abortController && !this.pollPromise) {
      return;
    }

    logger.info('Stopping WeChat message listener...');
    this.abortController?.abort();
    this.abortController = undefined;

    // #5804: a held turn never waits out its window during shutdown; the media worker
    // is still draining and must see its hand-off settle so the record is closed cleanly.
    await this.flushHeld();

    if (this.pollPromise || this.mediaWorker) {
      const grace = new Promise<void>((resolve) => { setTimeout(resolve, STOP_GRACE_MS).unref(); });
      try {
        await Promise.race([Promise.allSettled([this.pollPromise, this.mediaWorker]), grace]);
      } catch {
        // Expected: poll loop throws on abort
      }
      this.pollPromise = undefined;
      this.mediaWorker = undefined;
    }

    this.mediaInbox.invalidate();
    // Clear seen messages to free memory
    this.seenMessageIds.clear();
    logger.info('WeChat message listener stopped');
  }

  /**
   * Check if the listener is currently active.
   */
  isListening(): boolean {
    return !!this.abortController && !this.abortController.signal.aborted;
  }

  isHealthy(): boolean { return this.isListening() && this.consecutiveErrors === 0 && this.remoteAuth === 'confirmed'; }

  /**
   * Remote login confirmation state (#5479): a started listener stays
   * 'pending' until the remote accepts a poll, so freshly restored
   * credentials are never reported as proven-healthy without traffic.
   */
  authState(): WeChatAuthConfirmation { return this.remoteAuth; }

  /**
   * Fold a read-only session probe verdict into the auth confirmation state
   * (#5479). An expired verdict always wins; a passing probe only confirms
   * still-pending credentials and never overrides poll traffic. Inconclusive
   * probes (network errors) are not reported here — the listener stays
   * pending until real traffic decides.
   */
  applyAuthProbe(authExpired: boolean): void {
    if (authExpired) { this.remoteAuth = 'login-expired'; return; }
    if (this.remoteAuth === 'pending') { this.remoteAuth = 'confirmed'; }
  }

  /**
   * Main polling loop.
   *
   * Continuously polls getUpdates until aborted. On timeout (normal),
   * immediately re-polls. On error, applies exponential backoff.
   *
   * Yields to the macrotask queue between iterations to prevent
   * microtask starvation and allow stop() to interleave.
   */
  private async pollLoop(signal: AbortSignal): Promise<void> {
    try {
      while (!signal.aborted) {
        try {
          const updates = await this.client.getUpdates({
            signal,
          });

          // Reset error counter on successful poll; the remote just
          // accepted these credentials, so login is confirmed (#5479).
          this.consecutiveErrors = 0;
          this.remoteAuth = 'confirmed';

          // Process each update
          for (const update of updates) {
            if (signal.aborted) { break; }
            await this.processUpdate(update, signal);
          }
          if (signal.aborted) { break; }
          this.client.acknowledgeUpdates();
          await this.checkpoint();

          // Yield to macrotask queue to prevent microtask starvation
          // and allow stop()/abort to interleave between poll cycles
          await new Promise<void>((resolve) => setImmediate(resolve));
        } catch (error) {
          if (signal.aborted || (error instanceof Error && error.name === 'AbortError')) {
            // Graceful shutdown
            break;
          }
          if (error instanceof WeChatApiError && error.authExpired) {
            this.remoteAuth = 'login-expired';
            logger.error({ code: error.code }, 'WeChat login expired; run disclaude wechat login, then restart this channel');
            break;
          }

          this.consecutiveErrors++;
          const errMsg = error instanceof Error ? error.message : String(error);
          logger.error(
            { err: errMsg, consecutiveErrors: this.consecutiveErrors },
            'Error in message poll loop',
          );

          if (this.consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
            logger.error(
              { consecutiveErrors: this.consecutiveErrors },
              'Too many consecutive errors, applying extended backoff',
            );
          }

          // Exponential backoff with cap
          const backoffMs = Math.min(
            BACKOFF_BASE_MS * Math.pow(2, Math.min(this.consecutiveErrors - 1, 5)),
            MAX_BACKOFF_MS,
          );

          logger.debug({ backoffMs }, 'Waiting before retry');

          await this.delay(backoffMs, signal);
        }
      }
    } finally {
      if (this.abortController?.signal === signal) { this.abortController.abort(); this.abortController = undefined; }
    }
  }

  private async checkpoint(): Promise<void> {
    if (!this.options.checkpoint) { return; }
    const inbox = this.mediaInbox.snapshot();
    const state = { cursor: this.client.getUpdatesCursor(), seenMessageIds: [...this.seenMessageIds], ...(inbox.length ? { mediaInbox: inbox } : {}) };
    // Polling and the media worker share one ordered stream of immutable snapshots.
    const flight = this.checkpointFlight.catch(() => {}).then(() => this.options.checkpoint?.(state));
    this.checkpointFlight = flight; await flight;
  }

  /**
   * Process a single update from getUpdates.
   *
   * Deduplicates by msg_id, converts to IncomingMessage, and
   * calls the registered processor.
   */
  private async processUpdate(update: WeChatUpdate, signal?: AbortSignal): Promise<void> {
    if (update.message_type === 2 || update.group_id || !update.from_user_id || !update.item_list?.length) { return; }
    const id = update.message_id ?? update.msg_id ?? update.client_id;
    if (!id) {
      logger.warn('Received update without message ID, skipping');
      return;
    }

    // Deduplication
    if (this.seenMessageIds.has(id)) {
      logger.debug({ msgId: id }, 'Duplicate message, skipping');
      return;
    }
    const pendingMedia = this.mediaInbox.has(id);
    if (pendingMedia || (this.options.resolveAttachment && this.options.checkpoint && update.item_list?.some(i => i.type === 2 || i.type === 4))) {
      if (!pendingMedia && update.context_token && update.from_user_id) { this.options.onContext?.(update.from_user_id, update.context_token); }
      await this.mediaInbox.enqueue(update); return;
    }
    const message = await this.convertToIncomingMessage(update, signal);
    if (signal?.aborted) { return; }
    if (!message) {
      logger.debug({ msgId: id }, 'Could not convert update to message, skipping');
      return;
    }

    // #5804: an attachment notification held for this peer takes the text into the same
    // turn, in arrival order (media first, then text), and settles the media worker.
    const held = this.held.get(update.from_user_id);
    if (held?.kind === 'media') {
      this.held.delete(update.from_user_id);
      if (held.timer) { clearTimeout(held.timer); }
      const merged: IncomingMessage = { ...held.message, content: `${held.message.content}\n\n${message.content}` };
      logger.info({ msgId: held.message.messageId, chatId: message.chatId, joinedMsgId: id, type: message.messageType },
        'WeChat text joined the held attachment turn');
      if (update.context_token) { this.options.onContext?.(message.chatId, update.context_token); }
      await this.deliver(merged, [...held.ids, id], held.settle);
      return;
    }
    if (held?.kind === 'text') { await this.releaseHeld(update.from_user_id); }

    // #5754: same-peer media still queued in the inbox is surfaced as one bounded
    // status line appended to this text turn. No timing promise; no change without entries.
    const queuedMedia = this.mediaInbox.pendingSummary(update.from_user_id);
    if (queuedMedia) {
      // #5754: remember this latest text on the peer's queued media, so the recovery turn
      // can resume the original request instead of delivering bare attachments.
      await this.mediaInbox.recordPendingRequest(update.from_user_id,
        { text: message.content, messageId: id, timestamp: message.timestamp ?? Date.now() });
      // #5804: with a merge window the text waits (bounded, off the poll loop) for that media,
      // so the replay above is the one turn; the window closing falls through unchanged.
      if (this.mergeWindowMs > 0) {
        this.holdText(update.from_user_id, message, id);
        logger.info({ msgId: id, chatId: message.chatId, mergeWindowMs: this.mergeWindowMs, queued: queuedMedia.count },
          'WeChat text held for the attachment merge window');
        return;
      }
    }
    const deliver = queuedMedia
      ? { ...message, content: `${message.content}\n[系统注记: 此前发送的 ${queuedMedia.count} 条图片/文件消息仍在处理中(排队/下载中),暂无法读取;无需重新发送]` }
      : message;

    logger.info(
      { msgId: message.messageId, chatId: message.chatId, type: message.messageType },
      'WeChat message received',
    );

    try {
      if (update.context_token) { this.options.onContext?.(message.chatId, update.context_token); }
      await this.processor(deliver);
      this.seenMessageIds.add(id);
      this.evictDedupCacheIfNeeded();
      await this.checkpoint();
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error);
      logger.error(
        { err: errMsg, msgId: message.messageId },
        'Message processor failed',
      );
      throw error;
    }
  }

  /**
   * Media worker hand-off (#5804). A ready attachment notification is held for the merge
   * window so the same peer's text arriving inside it joins the same turn in arrival order;
   * no text inside the window → delivered as before. Text held for this peer (it arrived
   * while the media was still queued) was already replayed by the inbox, so it is only
   * confirmed here. Failure notices never wait; a text held for the failed media goes out
   * first, as before. The worker is blocked for at most one window per notification.
   */
  private async acceptMedia(message: IncomingMessage): Promise<void> {
    const peer = message.chatId;
    const held = this.held.get(peer);
    if (message.messageId.startsWith('media-failure:')) {
      if (held?.kind === 'text') { await this.releaseHeld(peer); }
      await this.deliver(message, [message.messageId]);
      return;
    }
    if (held?.kind === 'text') {
      this.held.delete(peer);
      if (held.timer) { clearTimeout(held.timer); }
      await this.deliver(message, [...held.ids, message.messageId]);
      return;
    }
    if (held) { await this.releaseHeld(peer); }
    if (this.mergeWindowMs <= 0 || !this.isListening()) {
      await this.deliver(message, [message.messageId]);
      return;
    }
    await new Promise<void>((resolve, reject) => {
      logger.info({ msgId: message.messageId, chatId: peer, mergeWindowMs: this.mergeWindowMs }, 'WeChat attachment turn held for merge window');
      const entry: HeldTurn = { kind: 'media', message, ids: [message.messageId], settle: (error) => error ? reject(error) : resolve() };
      entry.timer = setTimeout(() => {
        this.releaseHeld(peer).catch(error => logger.error({ err: error instanceof Error ? error.message : String(error),
          msgId: message.messageId }, 'Held attachment turn delivery failed'));
      }, this.mergeWindowMs);
      entry.timer.unref?.();
      this.held.set(peer, entry);
    });
  }

  /** #5804: a text waits here (off the poll loop) for the peer's queued media; the window closing delivers it as before. */
  private holdText(peer: string, message: IncomingMessage, id: string): void {
    const entry: HeldTurn = { kind: 'text', message, ids: [id] };
    entry.timer = setTimeout(() => {
      this.releaseHeld(peer).catch(error => logger.error({ err: error instanceof Error ? error.message : String(error),
        msgId: id }, 'Held text turn delivery failed'));
    }, this.mergeWindowMs);
    entry.timer.unref?.();
    this.held.set(peer, entry);
  }

  /** Delivers a held turn now (window closed, counterpart arrived, failure notice, or stop) and settles the worker if any. */
  private async releaseHeld(peer: string): Promise<void> {
    const entry = this.held.get(peer);
    if (!entry) { return; }
    this.held.delete(peer);
    if (entry.timer) { clearTimeout(entry.timer); }
    if (entry.kind === 'media') {
      await this.deliver(entry.message, entry.ids, entry.settle);
      return;
    }
    // The pre-#5804 text path: the #5754 status line only while the media is still queued.
    const queuedMedia = this.mediaInbox.pendingSummary(peer);
    const message = queuedMedia
      ? { ...entry.message, content: `${entry.message.content}\n[系统注记: 此前发送的 ${queuedMedia.count} 条图片/文件消息仍在处理中(排队/下载中),暂无法读取;无需重新发送]` }
      : entry.message;
    logger.info({ msgId: entry.message.messageId, chatId: peer, type: 'text' }, 'WeChat message received');
    await this.deliver(message, entry.ids);
    await this.checkpoint();
  }

  private async flushHeld(): Promise<void> {
    const peers = [...this.held.keys()];
    await Promise.all(peers.map(peer => this.releaseHeld(peer).catch(error => logger.error(
      { err: error instanceof Error ? error.message : String(error), chatId: peer }, 'Held turn delivery failed on stop'))));
  }

  /** Hands one turn to the processor and confirms its message ids only after a fulfilled admission. */
  private async deliver(message: IncomingMessage, ids: string[], settle?: HeldTurn['settle']): Promise<void> {
    try {
      await this.processor(message);
    } catch (error) {
      settle?.(error);
      logger.error({ err: error instanceof Error ? error.message : String(error), msgId: message.messageId }, 'Message processor failed');
      throw error;
    }
    for (const seen of ids) { this.seenMessageIds.add(seen); }
    this.evictDedupCacheIfNeeded();
    settle?.();
  }

  /**
   * Evict oldest entries from dedup cache when it exceeds MAX_DEDUP_CACHE_SIZE.
   *
   * Uses FIFO eviction: removes the first DEDUP_EVICTION_COUNT entries
   * that were inserted (oldest first).
   */
  private evictDedupCacheIfNeeded(): void {
    if (this.seenMessageIds.size <= MAX_DEDUP_CACHE_SIZE) {
      return;
    }

    let count = 0;
    for (const id of this.seenMessageIds) {
      this.seenMessageIds.delete(id);
      count++;
      if (count >= DEDUP_EVICTION_COUNT) {
        break;
      }
    }
    logger.debug(
      { evicted: count, remaining: this.seenMessageIds.size },
      'Trimmed message dedup cache',
    );
  }

  /**
   * Convert a WeChat update to the universal IncomingMessage format.
   */
  private async convertToIncomingMessage(update: WeChatUpdate, signal?: AbortSignal, cached?: NonNullable<IncomingMessage['attachments']>): Promise<IncomingMessage | null> {
    if (!update.from_user_id || !update.item_list?.length) {
      return null;
    }

    const textParts: string[] = [];
    const attachments: NonNullable<IncomingMessage['attachments']> = [];
    let messageType: IncomingMessage['messageType'] = 'text';
    let mediaIndex = 0;
    for (const item of update.item_list) {
      if (item.type === 1) {
        if (item.text_item?.text) { textParts.push(item.text_item.text); }
      } else if (item.type === 2) {
        messageType = 'image';
        textParts.push('[Image received]');
      } else if (item.type === 4) {
        messageType = 'file';
        const file = item.file_item;
        textParts.push(`[File received: ${file?.file_name ?? 'unknown'}]`);
      } else {
        textParts.push(`[Unsupported message type: ${String((item as { type?: number }).type)}]`);
      }
      if (item.type === 2 || item.type === 4) {
        if (cached) { attachments.push(cached[mediaIndex++]); continue; }
        try {
          if (this.options.resolveAttachment) { attachments.push(await this.options.resolveAttachment(item, signal)); }
          else if (item.type === 2 && item.image_item?.url) { attachments.push({ fileName: 'image', filePath: item.image_item.url }); }
          else if (item.type === 4 && item.file_item?.url) { attachments.push({ fileName: item.file_item.file_name ?? 'unknown', filePath: item.file_item.url, size: item.file_item.file_size }); }
          else { throw new Error('WeChat attachment has no media downloader'); }
        } catch (error) {
          if (signal?.aborted) { throw new DOMException('aborted', 'AbortError'); }
          logger.warn({ event: 'attachment_failure', msgId: update.message_id ?? update.msg_id ?? update.client_id,
            itemType: item.type, ...(error instanceof WeChatMediaError ? error.detail : { stage: 'unknown' }) }, 'WeChat attachment resolution failed');
          throw error instanceof WeChatMediaError ? error : new Error('WeChat attachment resolution failed; no media was accepted');
        }
      }
    }
    const content = textParts.join('\n');

    return {
      messageId: update.message_id ?? update.msg_id ?? update.client_id ?? '',
      chatId: update.from_user_id, // In WeChat, chatId = userId for P2P
      userId: update.from_user_id,
      content,
      messageType,
      timestamp: update.create_time_ms ?? (update.create_time ? update.create_time * 1000 : Date.now()),
      attachments: attachments.length ? attachments : undefined,
    };
  }

  /**
   * Delay helper that respects AbortSignal.
   */
  private delay(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise<void>((resolve) => {
      if (signal?.aborted) { resolve(); return; }
      const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve(); };
      const timer = setTimeout(done, ms);
      signal?.addEventListener('abort', done, { once: true });
    });
  }
}

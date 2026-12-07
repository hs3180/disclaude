import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { createLogger } from "../../../../core/dist/index.js";
import { WeChatMediaError } from './media-error.js';
import { MAX_MEDIA_INBOX, validMediaInbox } from './media-inbox-state.js';
const logger = createLogger('WeChatMediaInbox');
const MAX_FAILURES = 3;
/** Names the undelivered media in the failure notice (#5754); only file names, ordinals and send time — never private CDN references. */
function describeFailedMedia(update) {
    const parts = [];
    const sentAt = update.create_time !== undefined ? `(消息时间 ${new Date(update.create_time * 1000).toISOString()})` : '';
    let images = 0;
    for (const item of update.item_list ?? []) {
        if (item.type === 4) {
            parts.push(`文件「${item.file_item.file_name ?? '未命名文件'}」`);
        }
        else if (item.type === 2) {
            parts.push(`第 ${++images} 张图片${sentAt}`);
        }
    }
    return parts.length ? `\n[未送达附件: ${parts.join('、')}]` : '';
}
const RETRY_MS = 5_000;
const RETENTION_MS = 24 * 60 * 60_000;
/** One account-owned worker; polling never waits for media network I/O. */
export class WeChatMediaInbox {
    persist;
    resolve;
    accept;
    entries = new Map();
    ready = new Set();
    wake;
    generation = 0;
    constructor(entries = [], persist, resolve, accept) {
        this.persist = persist;
        this.resolve = resolve;
        this.accept = accept;
        if (!validMediaInbox(entries)) {
            throw new Error('Invalid WeChat media recovery state');
        }
        for (const value of structuredClone(entries)) {
            if (value.state === 'dispatching') {
                value.state = 'uncertain';
                value.reported = false;
            }
            this.entries.set(value.id, value);
            this.ready.add(value.id);
        }
    }
    snapshot() { return structuredClone([...this.entries.values()]); }
    has(id) { return this.entries.has(id); }
    /** Read-only peer view (#5754): media still queued, downloading, or dispatching for this peer. */
    pendingSummary(peer) {
        const states = { pending: 0, dispatching: 0, uncertain: 0 };
        for (const entry of this.entries.values()) {
            if (entry.update.from_user_id === peer && (entry.state === 'pending' || entry.state === 'dispatching' || entry.state === 'uncertain')) {
                states[entry.state]++;
            }
        }
        const count = states.pending + states.dispatching + states.uncertain;
        return count ? { count, states } : undefined;
    }
    /** #5754: single per-peer slot, last-wins — the latest text sent while media was queued is
     * attached to that peer's newest still-running entry and replayed once on accept. */
    async recordPendingRequest(peer, request) {
        let touched = false;
        for (const entry of this.entries.values()) {
            if (entry.update.from_user_id === peer && entry.pendingRequest) {
                entry.pendingRequest = undefined;
                touched = true;
            }
        }
        const latest = [...this.entries.values()]
            .filter(e => e.update.from_user_id === peer && (e.state === 'pending' || e.state === 'dispatching')).pop();
        if (latest) {
            latest.pendingRequest = { ...request };
            touched = true;
        }
        if (touched) {
            await this.persist();
        }
    }
    /** Called when the owner finishes draining (or its grace expires). */
    invalidate() { this.generation++; }
    async enqueue(update) {
        const id = update.message_id ?? update.msg_id ?? update.client_id;
        if (!id) {
            throw new Error('WeChat media has no message identity');
        }
        if (!this.entries.has(id)) {
            if (this.entries.size >= MAX_MEDIA_INBOX) {
                const terminal = [...this.entries.values()].find(e => e.state === 'failed' && e.reported);
                if (terminal) {
                    this.entries.delete(terminal.id);
                    this.ready.delete(terminal.id);
                }
            }
            if (this.entries.size >= MAX_MEDIA_INBOX) {
                throw new Error('WeChat media recovery queue is full; update was not acknowledged');
            }
            const entry = { id, recoveryId: randomUUID(), update: structuredClone(update), state: 'pending',
                failures: 0, nextAt: Date.now(), expiresAt: Date.now() + RETENTION_MS };
            if (!validMediaInbox([entry])) {
                throw new Error('Invalid WeChat media identity or payload');
            }
            this.entries.set(id, entry);
        }
        // Even a repeated update retries a failed checkpoint before cursor ACK.
        await this.persist();
        this.ready.add(id);
        this.wake?.();
    }
    wait(signal, ms) {
        return new Promise(resolve => {
            let timer;
            const finish = () => {
                if (timer) {
                    clearTimeout(timer);
                }
                signal.removeEventListener('abort', finish);
                if (this.wake === finish) {
                    this.wake = undefined;
                }
                resolve();
            };
            this.wake = finish;
            signal.addEventListener('abort', finish, { once: true });
            if (ms !== undefined) {
                timer = setTimeout(finish, Math.max(1, ms));
            }
            if (signal.aborted) {
                finish();
            }
        });
    }
    async run(signal) {
        const generation = ++this.generation;
        const active = () => generation === this.generation;
        while (!signal.aborted && active()) {
            try {
                const now = Date.now();
                const values = [...this.entries.values()].filter(e => this.ready.has(e.id));
                const entry = values.find(e => e.expiresAt <= now || (e.state === 'pending' && e.nextAt <= now)
                    || ((e.state === 'failed' || e.state === 'uncertain') && !e.reported));
                if (!entry) {
                    const next = Math.min(...values.map(e => e.state === 'pending' ? Math.min(e.nextAt, e.expiresAt) : e.expiresAt));
                    await this.wait(signal, Number.isFinite(next) ? next - now : undefined);
                    continue;
                }
                if (entry.expiresAt <= now) {
                    logger.warn({ event: 'media_recovery_expired', messageId: entry.id, recoveryId: entry.recoveryId, state: entry.state }, 'WeChat media recovery record expired');
                    this.entries.delete(entry.id);
                    this.ready.delete(entry.id);
                    await this.persist();
                    continue;
                }
                if (entry.state === 'uncertain') {
                    logger.error({ event: 'media_dispatch_uncertain', messageId: entry.id, recoveryId: entry.recoveryId }, 'Media task admission is uncertain; original request will not be replayed');
                    entry.reported = true;
                    await this.persist();
                    continue;
                }
                if (entry.state === 'failed') {
                    // Notification has its own identity and is attempted at most once.
                    entry.reported = true;
                    await this.persist();
                    if (signal.aborted || !active()) {
                        return;
                    }
                    const peer = entry.update.from_user_id;
                    if (!peer) {
                        throw new Error('WeChat media recovery has no bound peer');
                    }
                    await this.accept({ messageId: `media-failure:${entry.recoveryId}`, chatId: peer, userId: peer,
                        messageType: 'text', timestamp: now,
                        content: `[Attachment processing failed; automatic recovery stopped. The original attachment was not delivered. Do not treat the original request as completed.]${describeFailedMedia(entry.update)}`,
                        metadata: { attachmentRecovery: { state: 'failed', originalMessageId: entry.id, failures: entry.failures, recoveryId: entry.recoveryId } } });
                    continue;
                }
                entry.nextAt = now + RETRY_MS * 2 ** entry.failures;
                let message;
                try {
                    if (entry.attachments) {
                        const files = await Promise.all(entry.attachments.map(a => stat(a.filePath).then(s => s.isFile()).catch(() => false)));
                        if (files.some(exists => !exists)) {
                            entry.attachments = undefined;
                        }
                    }
                    message = await this.resolve(entry.update, signal, entry.attachments);
                    if (signal.aborted || !active()) {
                        return;
                    }
                    if (!message?.attachments?.length) {
                        throw new Error('Media resolver returned no attachments');
                    }
                }
                catch (error) {
                    if (signal.aborted) {
                        return;
                    }
                    entry.failures++;
                    if (entry.failures >= MAX_FAILURES || (error instanceof WeChatMediaError && !error.retryable)) {
                        entry.state = 'failed';
                    }
                    logger.warn({ event: 'media_recovery_failed', messageId: entry.id, recoveryId: entry.recoveryId, failures: entry.failures,
                        state: entry.state, ...(error instanceof WeChatMediaError ? error.detail : { stage: 'unknown' }) }, 'WeChat media processing failed');
                    await this.persist();
                    continue;
                }
                entry.attachments = message.attachments;
                await this.persist(); // Keep the successful download across restart/dispatch failure.
                if (signal.aborted || !active()) {
                    return;
                }
                entry.state = 'dispatching';
                try {
                    await this.persist();
                }
                catch (error) {
                    entry.state = 'pending';
                    throw error;
                }
                if (!active()) {
                    return;
                }
                if (signal.aborted) {
                    entry.state = 'pending';
                    await this.persist();
                    return;
                }
                try {
                    // #5754: with a remembered same-peer request, one turn resumes the original text
                    // together with the now-available media; without it the generic prefix is unchanged.
                    const pending = entry.pendingRequest;
                    await this.accept({ ...message,
                        content: pending
                            ? `[系统注记: 此前发送的附件已就绪,现连同您稍后发送的最新文字一并送达,请按该文字处理附件]\n\n${pending.text}\n\n${message.content}`
                            : `[Attachments from an earlier message are now available. Later user instructions take precedence; do not restart or repeat already completed work.]\n\n${message.content}`,
                        metadata: { ...message.metadata, attachmentRecovery: { state: 'completed', failures: entry.failures,
                                recoveryId: entry.recoveryId, originalMessageId: entry.id, originalTimestamp: message.timestamp,
                                ...(pending ? { resumedRequest: true, resumedFromMessageId: pending.messageId } : {}) } } });
                }
                catch {
                    if (!active()) {
                        return;
                    }
                    entry.state = 'uncertain';
                    await this.persist();
                    continue;
                }
                // A fulfilled admission is a confirmed fact even if polling ended.
                // Save it during stop's drain lease, but never after that lease expires.
                if (!active()) {
                    return;
                }
                this.entries.delete(entry.id);
                this.ready.delete(entry.id);
                await this.persist();
            }
            catch {
                if (signal.aborted) {
                    return;
                }
                logger.error({ event: 'media_recovery_checkpoint_or_handoff_failed' }, 'WeChat media recovery could not finish; retained for inspection');
                await this.wait(signal, RETRY_MS);
            }
        }
    }
}

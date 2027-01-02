/**
 * WeChat Channel Implementation.
 *
 * WeChat (Tencent ilink) bot integration with:
 * - QR code authentication (ilink/bot/get_bot_qrcode + get_qrcode_status)
 * - Text message sending (ilink/bot/sendmessage)
 * - Message listening via getUpdates long-poll (Issue #1556 Phase 3.1)
 * - Typing indicator (ilink/bot/typing) (Issue #1556 Phase 3.2)
 * - Media handling: image/file sending via CDN upload (Issue #1556 Phase 3.2)
 *
 * Based on official @tencent-weixin/openclaw-weixin implementation.
 *
 * Not yet implemented (future phases):
 * - Native threads; iLink replies use private per-peer context instead.
 *
 * @module channels/wechat/wechat-channel
 * @see Issue #1473 - WeChat Channel MVP
 * @see Issue #1556 - WeChat Channel Feature Enhancement
 */
import { buildWelcomeMessage, createLogger, BaseChannel, AppError, ErrorCategory, ErrorSeverity } from "../../../../core/dist/index.js";
import * as fs from 'node:fs';
import * as path from 'node:path';
import { WeChatApiClient, WeChatApiError } from './api-client.js';
import { WeChatAuth } from './auth.js';
import { WeChatMessageListener } from './message-listener.js';
import { messageLogger } from '../../utils/message-logger.js';
import { WeChatStateStore } from './state-store.js';
import { WeChatPeerIdentityStore, WECHAT_PEER_SHARED_SCOPE, markWeChatChannelServing, unmarkWeChatChannelServing } from './peer-identity.js';
import { wechatChannelId, wechatPeer, lockWeChatIdentity } from './identity.js';
import { downloadWeChatMedia, WECHAT_MEDIA_MAX_BYTES } from './media.js';
import { tmpdir } from 'node:os';
import { dirname } from 'node:path';
import { createHash } from 'node:crypto';
import { WeChatTypingController } from './typing-controller.js';
import { emptyWelcomeState, WeChatWelcome } from './welcome.js';
import { WeChatPendingDeliveryStore, buildPendingDeliverySummary, sha256File } from './pending-delivery.js';
const logger = createLogger('WeChatChannel');
/** Default API base URL for WeChat ilink Bot API. */
const DEFAULT_BASE_URL = 'https://ilinkai.weixin.qq.com';
/** Default #5804 merge window (ms) between an attachment notification and the same peer's next text. */
const DEFAULT_MERGE_WINDOW_MS = 12_000;
/**
 * WeChat Channel.
 *
 * Provides WeChat (Tencent ilink) bot integration with:
 * - QR code authentication on start
 * - Text message sending
 * - Long-poll message listening
 *
 * Extends BaseChannel for lifecycle management and handler registration.
 */
export class WeChatChannel extends BaseChannel {
    baseUrl;
    routeTag;
    client;
    auth;
    messageListener;
    contexts = new Map();
    /** Canonical chatId → peer on this account (#5600 continuation aliases). */
    peerAliases = new Map();
    peerIdentities;
    peerIdentityDir;
    peerIdentityScope = 'shared';
    welcome;
    /** #5788: lazily created; see pendingStore(). */
    pendingDeliveries;
    /**
     * #5788: progress/heartbeat text the platform refused for a peer since its
     * last successful delivery (count + last line). Best-effort, in-memory only:
     * it is folded into the pending-delivery entry when an attachment is refused
     * in the same turn, so the re-send can state ONE merged summary instead of
     * replaying stale progress one by one.
     */
    undeliveredProgress = new Map();
    releaseAccount;
    releaseIdentity;
    typing;
    constructor(config = {}) {
        const id = config.registrationId ? wechatChannelId(config.registrationId) : 'wechat';
        super({ ...config, id }, 'wechat', 'WeChat');
        this.baseUrl = config.baseUrl || DEFAULT_BASE_URL;
        this.routeTag = config.routeTag;
    }
    /**
     * Start the WeChat channel.
     *
     * Flow:
     * 1. Create API client
     * 2. If no pre-configured token, run QR code auth
     * 3. Set token on client
     * 4. Start message listener (Issue #1556 Phase 3.1)
     */
    async doStart() {
        let session;
        let store;
        let credentials;
        if (this.config.stateDir) {
            if (this.config.token) {
                throw new Error('Use saved WeChat login or a programmatic token, not both');
            }
            store = new WeChatStateStore(this.config.stateDir);
            this.releaseAccount = await store.lock();
            try {
                credentials = await store.loadCredentials();
                if (!credentials) {
                    throw new Error('No saved WeChat login; run disclaude wechat login with the configured --state-dir');
                }
                this.releaseIdentity = await lockWeChatIdentity(credentials.botId);
                session = await store.loadSession(credentials.botId);
                this.contexts.clear();
                for (const [peer, token] of Object.entries(session.contexts)) {
                    this.contexts.set(peer, token);
                }
                // #5600: bind conversations to a stable peer id so a re-registered
                // account (new registrationId prefix) continues the original chatId.
                this.peerAliases.clear();
                this.peerIdentities = this.config.registrationId
                    ? new WeChatPeerIdentityStore(this.config.peerIdentityDir ?? dirname(this.config.stateDir))
                    : undefined;
                this.peerIdentityDir = this.peerIdentities?.dir;
                this.peerIdentityScope = credentials.userId ?? WECHAT_PEER_SHARED_SCOPE;
                // Warm aliases for persisted peers so a restarted channel already owns
                // its continued (old-prefix) chatIds before the next poll arrives.
                for (const peer of Object.keys(session.contexts)) {
                    const continuation = await this.continuePeerIdentity(peer);
                    if (continuation) {
                        this.peerAliases.set(continuation.chatId, peer);
                    }
                }
            }
            catch (error) {
                await this.releaseIdentity?.();
                this.releaseIdentity = undefined;
                await this.releaseAccount();
                this.releaseAccount = undefined;
                throw error;
            }
        }
        try {
            let botId = credentials?.botId ?? 'ephemeral-account';
            // Create API client
            this.client = new WeChatApiClient({
                baseUrl: credentials?.baseUrl ?? this.baseUrl,
                token: credentials?.token ?? this.config.token,
                routeTag: this.routeTag,
            });
            // If token is already configured, skip auth
            if (credentials || this.config.token) {
                logger.info('Using pre-configured bot token');
            }
            else {
                // Run QR code authentication
                this.auth = new WeChatAuth(this.client);
                logger.info('Starting WeChat QR code authentication...');
                const result = await this.auth.authenticate();
                if (!result.success || !result.token) {
                    throw new Error(`WeChat authentication failed: ${result.error || 'unknown error'}`);
                }
                this.client.setToken(result.token);
                botId = result.botId ?? botId;
                if (result.baseUrl) {
                    this.client = new WeChatApiClient({ baseUrl: result.baseUrl, token: result.token, routeTag: this.routeTag });
                }
                logger.info({ botId: result.botId, userId: result.userId }, 'WeChat channel authenticated successfully');
            }
            const typingClient = this.client;
            this.typing = new WeChatTypingController((peer, status) => typingClient.sendTyping({
                to: peer, status, contextToken: this.contexts.get(peer),
            }), (peer, event, owners) => logger.debug({ channelId: this.id, peerHash: createHash('sha256').update(peer).digest('hex').slice(0, 12), event, owners }, 'WeChat typing lifecycle'));
            // Issue #5803: iLink turns were never written to the shared chat log, so
            // `history query` for a WeChat chat read an empty directory. The read side
            // (WECHAT_WIRED_DESCRIPTOR getChatHistory) was already wired; only the
            // writes were missing. Init is idempotent (feishu-channel.ts does the same).
            try {
                await messageLogger.init();
            }
            catch (err) {
                logger.warn({ err: err instanceof Error ? err.message : String(err), channelId: this.id }, 'WeChat chat-log init failed; history will not be recorded');
            }
            // Start message listener (Issue #1556 Phase 3.1)
            const processor = async (message) => {
                if (!this.config.registrationId) {
                    await this.logIncomingToHistory(message, message.chatId);
                    await this.emitMessage(message);
                    return;
                }
                // #5600: a recognized peer keeps its originally bound chatId even
                // after this account re-registered under a new registrationId.
                const continuation = await this.continuePeerIdentity(message.chatId);
                const chatId = continuation?.chatId ?? `${this.id}:${message.chatId}`;
                this.peerAliases.set(chatId, message.chatId);
                const routed = {
                    ...message, chatId, messageId: `${this.id}:${message.messageId}`,
                    metadata: { ...message.metadata, channelId: this.id, registrationId: this.config.registrationId },
                };
                await this.logIncomingToHistory(routed, message.chatId);
                await this.emitMessage(routed);
            };
            this.messageListener = new WeChatMessageListener(this.client, processor, {
                state: session,
                onContext: (peer, token) => {
                    this.contexts.set(peer, token);
                    this.welcome?.request(peer);
                    // #5788: a valid new message from this peer is the only trigger that
                    // may re-send an attachment the platform refused earlier — bounded, after
                    // the fresh context is recorded, never on the rejected turn itself.
                    void this.resendPendingForPeer(peer).catch((error) => {
                        logger.warn({ event: 'attachment_resend', peerHash: createHash('sha256').update(peer).digest('hex').slice(0, 12), outcome: 'failed',
                            errorClass: error instanceof Error ? error.constructor.name : typeof error }, 'WeChat pending attachment re-send aborted');
                    });
                },
                resolveAttachment: (item, signal) => downloadWeChatMedia(item, path.join(this.config.stateDir ?? path.join(tmpdir(), 'disclaude-wechat', this.id), 'media'), signal),
                // #5804: a screenshot and the short instruction sent right after it (or before it) reach the
                // session as one turn in arrival order; `mergeWindowMs: 0` keeps the separate turns.
                mergeWindowMs: this.config.mergeWindowMs ?? DEFAULT_MERGE_WINDOW_MS,
                checkpoint: store && session ? async (state) => {
                    await store.saveSession({ ...state, botId: session.botId, contexts: Object.fromEntries(this.contexts) });
                } : undefined,
            });
            // A dedicated file avoids racing cursor/media checkpoints in session.json.
            try {
                const welcomeClient = this.client;
                this.welcome = new WeChatWelcome(store ? await store.loadWelcome(botId) : emptyWelcomeState(botId), state => store ? store.saveWelcome(state) : Promise.resolve(), peer => this.contexts.get(peer), (peer, contextToken) => welcomeClient.sendText({ to: peer, content: buildWelcomeMessage('wechat'), contextToken }), (peer, event) => logger.info({ channelId: this.id, peerHash: createHash('sha256').update(peer).digest('hex').slice(0, 12), event }, 'WeChat onboarding'));
            }
            catch {
                logger.warn({ channelId: this.id }, 'Welcome state unavailable; task reception continues without resetting it');
            }
            this.messageListener.start();
            // Seed the auth confirmation with a read-only session probe (#5479):
            // health then reflects the remote verdict within one start instead of
            // waiting for the first long poll to answer (or reject with -14).
            await this.probeAuthState(credentials?.userId);
            // #5600/#5634: this registration is now serving; while it lives, its
            // bound conversations must not be continued (hijacked) by another
            // concurrently-live account of the same operator.
            if (this.peerIdentities && this.peerIdentityDir) {
                markWeChatChannelServing(this.peerIdentityDir, this.id);
            }
            logger.info('WeChat channel started with message listening');
        }
        catch (error) {
            await Promise.all([this.typing?.close(), this.welcome?.close()]);
            this.typing = undefined;
            this.welcome = undefined;
            await this.releaseIdentity?.();
            this.releaseIdentity = undefined;
            await this.releaseAccount?.();
            this.releaseAccount = undefined;
            throw error;
        }
    }
    /**
     * Probe the saved login once at startup and seed the listener's auth
     * confirmation (#5479). A -14/401 verdict marks the account login-expired
     * immediately; any other failure is inconclusive and leaves the listener
     * pending until poll traffic decides. Never fails the channel start.
     */
    async probeAuthState(userId) {
        if (!this.client || !userId || !this.messageListener) {
            return;
        }
        try {
            await this.client.checkSession(userId);
            this.messageListener.applyAuthProbe(false);
            logger.info('WeChat session probe confirmed the saved login');
        }
        catch (error) {
            if (error instanceof WeChatApiError && error.authExpired) {
                this.messageListener.applyAuthProbe(true);
                logger.error({ code: error.code }, 'WeChat login expired; run disclaude wechat login, then restart this channel');
                return;
            }
            logger.warn({ err: error instanceof Error ? error.message : String(error) }, 'WeChat session probe inconclusive; health stays pending until the first poll');
        }
    }
    /**
     * Stop the WeChat channel.
     *
     * Stops message listener and aborts any in-progress authentication.
     */
    async doStop() {
        const closingTyping = this.typing?.close();
        const closingWelcome = this.welcome?.close();
        // Stopped registrations release their conversations to a successor (#5600).
        if (this.peerIdentityDir) {
            unmarkWeChatChannelServing(this.peerIdentityDir, this.id);
        }
        try {
            // Stop message listener first
            if (this.messageListener) {
                await this.messageListener.stop();
                this.messageListener = undefined;
            }
            if (this.auth?.isAuthenticating()) {
                this.auth.abort();
            }
            this.auth = undefined;
            this.client = undefined;
            logger.info('WeChat channel stopped');
        }
        finally {
            try {
                await Promise.all([closingTyping, closingWelcome]);
            }
            finally {
                this.typing = undefined;
                this.welcome = undefined;
                this.client = undefined;
                try {
                    await this.releaseIdentity?.();
                    this.releaseIdentity = undefined;
                }
                finally {
                    await this.releaseAccount?.();
                    this.releaseAccount = undefined;
                }
            }
        }
    }
    /**
     * Resolve the canonical chatId for a peer on this account (#5600). A stable
     * peer id first seen by an earlier registration keeps that registration's
     * chatId, so agent sessions, history and schedules continue across the
     * re-registration instead of forking. Store failures are non-fatal: the
     * natural chatId is used and new conversations still work.
     */
    async continuePeerIdentity(peer) {
        if (!this.peerIdentities || !this.config.registrationId) {
            return undefined;
        }
        try {
            const continuation = await this.peerIdentities.continuePeer({
                peer, channelId: this.id, registrationId: this.config.registrationId, scope: this.peerIdentityScope,
            });
            if (continuation.continued) {
                logger.info({ channelId: this.id, chatId: continuation.chatId,
                    previousRegistrationId: continuation.previousRegistrationId,
                    peerHash: createHash('sha256').update(peer).digest('hex').slice(0, 12) }, 'WeChat peer matched across re-registration; continuing the original conversation');
            }
            return continuation;
        }
        catch (error) {
            logger.warn({ channelId: this.id, err: error instanceof Error ? error.message : String(error) }, 'WeChat peer identity store unavailable; falling back to this registration prefix');
            return undefined;
        }
    }
    /** Peer on this account for a (possibly earlier-registration) chatId (#5600). */
    peerForChatId(chatId) {
        const alias = this.peerAliases.get(chatId);
        if (alias) {
            return alias;
        }
        return wechatPeer(chatId, this.config.registrationId);
    }
    /** Account/peer-local leases. A stopped/missing-context channel never starts a new indicator. */
    beginTyping(chatId) {
        if (!this.typing) {
            return () => { };
        }
        const peer = this.peerForChatId(chatId);
        return this.contexts.has(peer) ? this.typing.begin(peer) : () => { };
    }
    /** Keep final text and attachments covered even after their model input has settled. */
    async sendMessage(message) {
        const release = message.type === 'done' ? () => { } : this.beginTyping(message.chatId);
        try {
            return await super.sendMessage(message);
        }
        finally {
            release();
        }
    }
    /**
     * Send a message through the WeChat channel.
     *
     * Supports text, internal card descriptions, and encrypted image/file delivery.
     * File messages are uploaded to CDN first, then sent via sendImage/sendFile.
     */
    async doSendMessage(message) {
        if (!this.client) {
            throw new Error('WeChat client not initialized');
        }
        if (message.type === 'done') {
            return;
        }
        // Issue #5803: the chat log is keyed by the routed chatId the agent and
        // `history query` use, not by the bare peer the API needs.
        const routedChatId = message.chatId;
        message = { ...message, chatId: this.peerForChatId(message.chatId) };
        const contextToken = this.contexts.get(message.chatId);
        if (!contextToken) {
            throw new Error('No WeChat reply context for this peer; send a message to the bot first');
        }
        if (message.mentions?.length) {
            throw new Error('WeChat mentions are not supported');
        }
        const text = message.type === 'text' ? message.text : message.type === 'card' ? message.description : undefined;
        if (text) {
            // Local 4000-byte policy. Iterate code points so emoji/Chinese stay intact.
            const chunks = [];
            let chunk = '';
            let size = 0;
            for (const char of text) {
                const bytes = Buffer.byteLength(char);
                if (size + bytes > 4000) {
                    chunks.push(chunk);
                    chunk = '';
                    size = 0;
                }
                chunk += char;
                size += bytes;
            }
            if (chunk) {
                chunks.push(chunk);
            }
            let sent = 0;
            let messageId;
            try {
                for (const content of chunks) {
                    messageId = await this.client.sendText({ to: message.chatId, content, contextToken });
                    sent++;
                    this.logOutgoingToHistory(messageId, routedChatId, content, 'text');
                }
            }
            catch (error) {
                // #5788: the refused parts stay a count + last line, so a later re-send can
                // state one merged summary; the lines themselves are never replayed.
                this.noteUndeliveredProgress(message.chatId, chunks.slice(sent), message.taskId);
                if (sent) {
                    throw new Error(`WeChat delivery failed after ${sent}/${chunks.length} text parts; delivery is partial, verify before retrying`, { cause: error });
                }
                throw this.describeDeliveryFailure(error);
            }
            // Everything reached the peer: nothing of this turn is "missed" any more.
            this.undeliveredProgress.delete(message.chatId);
            return messageId;
        }
        // File sending via CDN upload (Issue #1556 Phase 3.2)
        if (message.type === 'file' && message.filePath) {
            try {
                const sentId = await this.sendViaCdn(message);
                this.logOutgoingToHistory(sentId, routedChatId, `[file sent] → ${message.filePath}`, 'file');
                return sentId;
            }
            catch (error) {
                throw this.describeDeliveryFailure(error);
            }
        }
        // Unsupported message types
        throw new Error(`Unsupported or empty WeChat message: ${message.type}`);
    }
    /**
     * Issue #5803: write an iLink turn to the shared chat log (`<workspace>/chat/<date>/<chatId>.md`,
     * same contract as the Feishu handler) so `history query` sees it. Logging is
     * best-effort: a failed write must never drop or fail the user's turn.
     * `sender` is the bare peer; `message.chatId` is the routed id the agent sees.
     */
    async logIncomingToHistory(message, sender) {
        try {
            await messageLogger.logIncomingMessage(message.messageId, sender || 'unknown', message.chatId, message.content, message.messageType, message.timestamp);
        }
        catch (err) {
            logger.warn({ err: err instanceof Error ? err.message : String(err), chatId: message.chatId }, 'WeChat incoming message not written to chat log');
        }
    }
    /**
     * Issue #5803: fire-and-forget outgoing log entry (feishu-channel.ts does the
     * same), keyed by the routed chatId and the routed message id (T-106 registry
     * convention). Never blocks or fails the send.
     */
    logOutgoingToHistory(messageId, chatId, content, messageType) {
        if (!messageId) {
            return;
        }
        messageLogger.logOutgoingMessage(messageId, chatId, content, messageType, undefined, `${this.id}:${messageId}`).catch((err) => {
            logger.warn({ err: err instanceof Error ? err.message : String(err), chatId }, 'WeChat outgoing message not written to chat log');
        });
    }
    /**
     * Frame a failed send in operator terms (#5478): what is known, what it is
     * not, and the next step — without ever claiming delivery. A rejection is
     * never auto-retried, re-typed or re-sent without a new peer message; a
     * generic -2 is never upgraded to "login expired".
     */
    describeDeliveryFailure(error) {
        if (!(error instanceof WeChatApiError)) {
            return error;
        }
        const rejoin = this.config.registrationId
            ? `disclaude wechat login --id ${this.config.registrationId} --force`
            : 'disclaude wechat login';
        if (error.authExpired) {
            return new Error(`WeChat message NOT sent: this account's login expired. Next: run '${rejoin}' (pauses this account's listener while re-authenticating), then retry after the account is enabled again.`, { cause: error });
        }
        const reason = ` (code ${error.code}${error.detail?.errmsg ? `, server said: ${error.detail.errmsg}` : ''})`;
        const diag = error.detail?.diagnosticId ? ` [diag ${error.detail.diagnosticId}]` : '';
        return new Error(`WeChat message NOT sent: the server rejected delivery${reason}. The account check may still pass — this is a delivery rejection, not a confirmed login or configuration failure. Next: have the peer send the bot a new message, then retry once; if they cannot find the bot chat, re-join with '${rejoin}' (pauses this account's listener while re-authenticating)${diag}`, { cause: error });
    }
    /**
     * Check if the WeChat channel is healthy.
     *
     * Returns true if the client has a valid token and message listener is active.
     */
    checkHealth() {
        return (this.client?.hasToken() ?? false) && this.messageListener?.isHealthy() === true;
    }
    /**
     * Get the capabilities of the WeChat channel.
     *
     * Supports text and file sending. Native cards are unavailable.
     */
    getCapabilities() {
        return {
            supportsCard: false,
            supportsThread: false,
            supportsFile: true,
            supportsMarkdown: false,
            supportsMention: false,
            supportsUpdate: false,
            supportsStreaming: false,
            supportedChannelTools: ['send_text', 'send_file'],
            nativeVideoFormats: ['mp4'],
            // Issue #5788 ①: the size ceiling is public so callers can validate
            // before uploading instead of discovering it as an opaque send failure.
            maxAttachmentBytes: WECHAT_MEDIA_MAX_BYTES,
        };
    }
    /**
     * Check if this channel owns a given chatId.
     * Only received/persisted iLink peers are owned. Unknown chat IDs never
     * borrow another account or channel's reply context.
     *
     * Issue #3824: Channel ownership query for post-restart routing.
     */
    ownsChatId(chatId) {
        try {
            return this.contexts.has(this.peerForChatId(chatId));
        }
        catch {
            return false;
        }
    }
    /**
     * Send a file via CDN upload + sendImage/sendFile.
     *
     * Flow: read file → upload to CDN → send CDN URL as image or file message.
     * Auto-detects image vs file based on file extension.
     *
     * Issue #5719 (T-102): every attachment delivery is accounted SEPARATELY
     * from model text output (`attachment_delivery` events, peer-hashed —
     * never raw CDN keys or file content). A successful generation is not a
     * delivered attachment: `upload_result` then `send_result` record the
     * platform outcome, and `phoneReceipt: 'unverifiable_server_side'` marks
     * the boundary no server log can cross — only the user seeing the file
     * proves receipt. A failure is recorded as failed and re-thrown so the
     * caller (model tool or REST handler) cannot mistake generation success
     * for delivery.
     */
    async sendViaCdn(message) {
        if (!this.client || !message.filePath) {
            return;
        }
        const { filePath } = message;
        const fileName = path.basename(filePath);
        // Read file from disk. Over-limit files fail LOCALLY (Issue #5788 ①): a
        // structured validation error with the published ceiling, so the caller
        // can report "too large" instead of a platform refusal or a 500 — and
        // nothing reaches the pending-delivery ledger for a file never attempted.
        const stat = await fs.promises.stat(filePath);
        if (!stat.isFile()) {
            throw new Error('WeChat file must be a regular file');
        }
        if (stat.size > WECHAT_MEDIA_MAX_BYTES) {
            const limitMiB = Math.round(WECHAT_MEDIA_MAX_BYTES / (1024 * 1024));
            throw new AppError(`WeChat file exceeds the ${limitMiB} MiB (${WECHAT_MEDIA_MAX_BYTES} bytes) attachment limit`, ErrorCategory.VALIDATION, ErrorSeverity.WARN, {
                retryable: false,
                userMessage: `附件超过微信 ${limitMiB} MiB 上限(${stat.size} 字节),未发送`,
                context: { code: 'attachment_too_large', limitBytes: WECHAT_MEDIA_MAX_BYTES, actualBytes: stat.size, channel: 'wechat' },
            });
        }
        const fileData = await fs.promises.readFile(filePath);
        const ext = path.extname(fileName).toLowerCase();
        const imageExtensions = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp']);
        const kind = imageExtensions.has(ext) ? 'image' : ext === '.mp4' ? 'video' : 'file';
        const peerHash = createHash('sha256').update(message.chatId).digest('hex').slice(0, 12);
        const base = {
            event: 'attachment_delivery', peerHash, fileName, kind, bytes: stat.size,
            phoneReceipt: 'unverifiable_server_side',
        };
        logger.info({ ...base, stage: 'attempt' }, 'WeChat attachment send attempt');
        // Which phase a throw came from — the failure row must name the stage
        // that actually broke (upload vs platform send), not a generic one.
        let failedStage = 'upload_result';
        try {
            // Upload to CDN
            const uploaded = await this.client.uploadMedia({
                fileData,
                fileName,
                to: message.chatId,
                kind,
            });
            logger.info({ ...base, stage: 'upload_result', outcome: 'uploaded' }, 'WeChat attachment CDN upload accepted');
            failedStage = 'send_result';
            // Auto-detect image vs file by extension
            let sentMessageId;
            if (kind === 'image') {
                sentMessageId = await this.client.sendImage({
                    to: message.chatId,
                    uploaded,
                    contextToken: this.contexts.get(message.chatId),
                });
            }
            else if (kind === 'video') {
                sentMessageId = await this.client.sendVideo({ to: message.chatId, uploaded, contextToken: this.contexts.get(message.chatId) });
            }
            else {
                sentMessageId = await this.client.sendFile({
                    to: message.chatId,
                    uploaded,
                    fileName,
                    contextToken: this.contexts.get(message.chatId),
                });
            }
            logger.info({ ...base, stage: 'send_result', outcome: 'sent', messageId: typeof sentMessageId === 'string' ? sentMessageId : undefined }, 'WeChat attachment platform result: sent (generation ≠ delivery; phone receipt unverifiable server-side)');
            return sentMessageId;
        }
        catch (error) {
            // The artifact exists on disk and the model believes it produced it —
            // this ledger row is what separates "generated" from "delivered".
            logger.warn({ ...base, stage: failedStage, outcome: 'failed',
                errorClass: error instanceof Error ? error.constructor.name : typeof error,
                code: error instanceof WeChatApiError ? error.code : undefined }, failedStage === 'upload_result'
                ? 'WeChat attachment CDN upload failed — generation success is NOT attachment delivery'
                : 'WeChat attachment platform send failed — generation success is NOT attachment delivery');
            // #5788: an artifact the CDN accepted but the platform refused at send is
            // "completed, pending delivery" — remember it (path + SHA-256 + peer +
            // classification) so the next valid peer message can re-send it once.
            // Only the send stage is recorded: a failed upload has no artifact the
            // platform ever saw, and an expired login must not queue re-sends.
            if (failedStage === 'send_result' && !(error instanceof WeChatApiError && error.authExpired)) {
                try {
                    await this.recordPendingDelivery(message.chatId, { filePath, fileName, kind, fileData, error, taskId: message.taskId });
                }
                catch (ledgerError) {
                    logger.warn({ ...base, stage: 'pending_delivery_record', outcome: 'failed',
                        errorClass: ledgerError instanceof Error ? ledgerError.constructor.name : typeof ledgerError }, 'WeChat pending-delivery ledger write failed — the artifact is NOT re-sendable by a later peer message');
                }
            }
            throw error;
        }
    }
    /**
     * #5788: durable ledger of generated-but-refused attachments. Lives in the
     * account's state dir (same owner-only rule as credentials/contexts) so it
     * survives a restart; without a configured stateDir it follows the media
     * dir's per-channel tmp fallback.
     */
    pendingStore() {
        this.pendingDeliveries ??= new WeChatPendingDeliveryStore(this.config.stateDir ?? path.join(tmpdir(), 'disclaude-wechat', this.id));
        return this.pendingDeliveries;
    }
    /**
     * #5788: tally the text parts the platform refused for a peer since its last
     * successful delivery (count + last line + the task that emitted them,
     * bounded map). Consumed by recordPendingDelivery; never replayed.
     */
    noteUndeliveredProgress(peer, missed, taskId) {
        if (!missed.length) {
            return;
        }
        const prior = this.undeliveredProgress.get(peer);
        if (!prior && this.undeliveredProgress.size >= 64) {
            this.undeliveredProgress.delete(this.undeliveredProgress.keys().next().value);
        }
        this.undeliveredProgress.set(peer, {
            missed: (prior?.missed ?? 0) + missed.length, last: missed[missed.length - 1].slice(0, 160),
            ...(taskId ? { taskId } : (prior?.taskId ? { taskId: prior.taskId } : {})),
        });
    }
    async recordPendingDelivery(peer, artifact) {
        const api = artifact.error instanceof WeChatApiError ? artifact.error : undefined;
        // The progress the peer missed in this turn travels with the entry, so the
        // re-send can state it as ONE summary instead of replaying it.
        const progressSummary = this.undeliveredProgress.get(peer);
        this.undeliveredProgress.delete(peer);
        // "Task binding": the entry names the run that produced the artifact — the
        // attachment's own task when the sender stated one, else the run whose
        // progress this peer missed in the same turn.
        const taskId = artifact.taskId ?? progressSummary?.taskId;
        const entry = await this.pendingStore().record({
            peer,
            filePath: artifact.filePath,
            sha256: sha256File(artifact.fileData),
            fileName: artifact.fileName,
            kind: artifact.kind,
            bytes: artifact.fileData.length,
            classification: api ? (api.code === -2 ? 'platform_rejected' : 'send_failed') : 'unknown',
            ...(api && typeof api.code === 'number' ? { apiCode: api.code } : {}),
            ...(api?.detail?.diagnosticId ? { diagnosticId: api.detail.diagnosticId } : {}),
            ...(taskId ? { taskId } : {}),
            ...(progressSummary ? { progressSummary } : {}),
        });
        logger.info({ event: 'attachment_resend', peerHash: createHash('sha256').update(peer).digest('hex').slice(0, 12),
            stage: 'pending_recorded', outcome: 'recorded', fileName: artifact.fileName, kind: artifact.kind,
            classification: entry.classification, apiCode: entry.apiCode, diagnosticId: entry.diagnosticId, taskId: entry.taskId }, 'WeChat attachment recorded as completed-pending-delivery; a new peer message will re-send it once');
        return entry;
    }
    /** Queryable "completed, pending delivery" view (REST/tool surface wires this next). */
    listPendingDeliveries(peer) {
        return this.pendingStore().pending(peer);
    }
    /**
     * #5788: re-send refused attachments for `peer`, triggered ONLY by a valid
     * new message from that peer. Bounded: every entry gets at most ONE attempt
     * (persisted before the attempt, so a crash or restart cannot duplicate it);
     * the artifact must still exist with the same SHA-256 and size; an expired
     * login stops the loop. Success = platform accepted (phone receipt is still
     * unverifiable server-side) and is followed by ONE merged status summary
     * (the re-sent files, the progress the peer missed — count + last line, never
     * replayed one by one — and what expired); any failure — including an
     * unknown outcome — ends the entry as exhausted and is never retried
     * automatically.
     */
    async resendPendingForPeer(peer) {
        const store = this.pendingStore();
        const entries = await store.pending(peer);
        const result = { resent: 0, exhausted: 0, stale: 0, skipped: 0 };
        const delivered = [];
        let missed = 0;
        let lastMissed;
        for (const entry of entries) {
            if (entry.attempts >= 1 || !this.client?.hasToken()) {
                result.skipped++;
                continue;
            }
            const contextToken = this.contexts.get(peer);
            if (!contextToken) {
                result.skipped++;
                continue;
            }
            let fileData;
            try {
                fileData = await fs.promises.readFile(entry.filePath);
            }
            catch {
                fileData = Buffer.alloc(0);
            }
            if (!fileData.length || fileData.length !== entry.bytes || sha256File(fileData) !== entry.sha256) {
                await store.update(entry.id, { status: 'stale', lastError: 'artifact missing or content changed since refusal' });
                result.stale++;
                continue;
            }
            // Persist the attempt BEFORE sending: a crash mid-send must never become a duplicate after restart.
            await store.update(entry.id, { attempts: 1, lastAttemptAt: new Date().toISOString() });
            const base = {
                event: 'attachment_resend', peerHash: createHash('sha256').update(peer).digest('hex').slice(0, 12),
                fileName: entry.fileName, kind: entry.kind, bytes: entry.bytes, phoneReceipt: 'unverifiable_server_side', entryId: entry.id,
            };
            logger.info({ ...base, stage: 'attempt' }, 'WeChat pending attachment re-send attempt (new peer message)');
            try {
                const uploaded = await this.client.uploadMedia({ fileData, fileName: entry.fileName, to: peer, kind: entry.kind });
                const send = entry.kind === 'image' ? this.client.sendImage : entry.kind === 'video' ? this.client.sendVideo : this.client.sendFile;
                const sentMessageId = await send.call(this.client, { to: peer, uploaded, fileName: entry.fileName, contextToken });
                logger.info({ ...base, stage: 'send_result', outcome: 'sent', messageId: typeof sentMessageId === 'string' ? sentMessageId : undefined }, 'WeChat pending attachment platform result: sent (generation ≠ delivery; phone receipt unverifiable server-side)');
            }
            catch (error) {
                const api = error instanceof WeChatApiError ? error : undefined;
                await store.update(entry.id, { status: 'exhausted', lastError: error instanceof Error ? error.message : String(error) });
                result.exhausted++;
                logger.warn({ ...base, stage: 'send_result', outcome: 'failed', code: api?.code, apiCode: api?.code,
                    errorClass: error instanceof Error ? error.constructor.name : typeof error }, 'WeChat pending attachment re-send failed — entry exhausted, not retried automatically');
                if (api?.authExpired) {
                    break;
                }
                continue;
            }
            await store.update(entry.id, { status: 'delivered' });
            result.resent++;
            delivered.push(entry.fileName);
            if (entry.progressSummary) {
                missed += entry.progressSummary.missed;
                if (entry.progressSummary.last) {
                    lastMissed = entry.progressSummary.last;
                }
            }
        }
        // One merged status summary so the peer knows what just arrived and what
        // they missed; its own failure never undoes a delivered attachment and is
        // not retried. Nothing is sent when nothing was delivered.
        if (delivered.length) {
            const { client } = this;
            const contextToken = this.contexts.get(peer);
            if (client && contextToken) {
                try {
                    await client.sendText({ to: peer, contextToken, content: buildPendingDeliverySummary(delivered, missed, lastMissed, result) });
                }
                catch (error) {
                    logger.warn({ event: 'attachment_resend', peerHash: createHash('sha256').update(peer).digest('hex').slice(0, 12),
                        stage: 'notice_result', outcome: 'failed', errorClass: error instanceof Error ? error.constructor.name : typeof error }, 'WeChat pending attachment delivered but the merged status summary was not sent');
                }
            }
        }
        return result;
    }
    /**
     * Get the underlying API client (for testing/debugging).
     */
    getApiClient() {
        return this.client;
    }
    /**
     * Get the message listener (for testing/debugging).
     */
    getMessageListener() {
        return this.messageListener;
    }
}

import type { PrivateWorkflowRequest } from './feishu/private-workflows.js';
/**
 * Feishu Channel Implementation.
 *
 * Handles Feishu/Lark messaging platform integration via WebSocket.
 * Implements the IChannel interface for unified message handling.
 *
 * Issue #694: Refactored to use modular components.
 * Migrated to @disclaude/service (Issue #1040)
 * Issue #1351: WsConnectionManager for health detection & auto-reconnect.
 */

import * as fs from 'node:fs';
import { promises as fsp } from 'node:fs';
import * as path from 'node:path';
import * as lark from '@larksuiteoapi/node-sdk';
import {
  Config,
  WS_HEALTH,
  createLogger,
  BaseChannel,
  eventBus,
  type ActionBoundInput,
  type FeishuEventData,
  type FeishuCardActionEventData,
  type FeishuChatMemberAddedEventData,
  type FeishuP2PChatEnteredEventData,
  type OutgoingMessage,
  type ChannelCapabilities,
  DEFAULT_CHANNEL_CAPABILITIES,
  type ChatType,
  attachmentManager,
} from '@disclaude/core';
import {
  InteractionManager,
  WelcomeService,
  createFeishuClient,
} from '../platforms/feishu/index.js';
import type { TaskQuestionFlowPorts } from '../agents/task-question-flow.js';
import {
  TriggerModeManager,
  MentionDetector,
  WelcomeHandler,
  MessageHandler as FeishuMessageHandler,
  messageLogger,
  type MessageCallbacks,
  WsConnectionManager,
  recoverBotIdentity,
} from './feishu/index.js';
import { VIDEO_EXTENSIONS, extractVideoCover } from '../utils/video-cover-extractor.js';
import {
  IMAGE_EXTENSIONS,
  EXT_TO_FEISHU_FILE_TYPE,
  MAX_IMAGE_SIZE,
  MAX_FILE_SIZE,
  uploadImage,
  uploadFile,
} from '../utils/feishu-upload.js';
import { extractCardTextContent } from '../platforms/feishu/card-builders/card-text-extractor.js';
import {
  buildTextContent,
  normalizeCardMarkdown,
  normalizeMarkdownLineBreaks,
} from '../platforms/feishu/card-builders/content-builder.js';
// #5193: deterministic `## Sources` citation card (narrow contract).
import {
  buildCitationCard,
  buildCitationStreamingCard,
  extractCitations,
} from '../platforms/feishu/card-builders/citation-card.js';
// #5487: automatic Card 2.0 for final Markdown answers containing GFM tables.
import {
  buildFinalMarkdownCard,
  buildFinalMarkdownStreamingCard,
} from '../platforms/feishu/card-builders/final-markdown-card.js';
// Issue #4400 (#4208 P2-c): Card Kit streaming wiring.
import {
  FeishuCardKitClient,
  createCardKitClientFromEnv,
} from '../platforms/feishu/feishu-cardkit-client.js';
import {
  buildStreamingPlaceholderCard,
  STREAMING_REPLY_ELEMENT_ID,
  STREAMING_THINKING_ELEMENT_ID,
} from '../platforms/feishu/card-builders/streaming-card-builder.js';
import {
  configuredFeishuMessageBytes,
  FEISHU_RETRY_MESSAGE_BYTES,
  truncateFeishuMessage,
} from './feishu-message-chunker.js';
import type { DeliveryHealth } from '../health-types.js';

const logger = createLogger('FeishuChannel');

/**
 * Extract chat ID from various Feishu event data formats.
 *
 * Handles different event types with different data structures:
 * - im.message.receive_v1: data.event.message.chat_id
 * - card.action.trigger: data.context.open_chat_id
 * - bot_p2p_chat_entered_v1: data.event.user.open_id
 * - chat.member.added_v1: data.event.chat_id
 *
 * Issue #1357: Used in event dispatcher catch blocks to notify users of errors.
 */
export function extractChatIdFromEvent(data: unknown): string | undefined {
  const raw = data as Record<string, unknown>;
  if (!raw) {
    return undefined;
  }

  // Try message event format: data.event.message.chat_id
  const event = (raw.event ?? raw) as Record<string, unknown>;
  if (event?.message) {
    const message = event.message as Record<string, unknown>;
    if (typeof message.chat_id === 'string') {
      return message.chat_id;
    }
  }

  // Try card action format: data.context.open_chat_id
  if (raw.context) {
    const context = raw.context as Record<string, unknown>;
    if (typeof context.open_chat_id === 'string') {
      return context.open_chat_id;
    }
  }

  // Try member added event format: data.event.chat_id
  if (event && typeof event.chat_id === 'string') {
    return event.chat_id;
  }

  // Try P2P chat entered format: data.event.user.open_id
  if (event?.user) {
    const user = event.user as Record<string, unknown>;
    if (typeof user.open_id === 'string') {
      return user.open_id;
    }
  }

  return undefined;
}

/**
 * Extract structured Feishu API error details from a thrown lark SDK / axios error.
 *
 * Feishu returns business-level errors (e.g. an HTTP 400 for `im.message.reply`)
 * as a JSON body of shape `{ code, msg, log_id, data }`. The lark SDK surfaces
 * these as axios-style errors where the body lives on `err.response.data`, but
 * that body rarely serializes cleanly through the logger — which is why Issue
 * #4452 recorded 644 thread-reply failures "falling back to message.create"
 * with no captured root cause (the `code`/`msg`/`log_id` that pinpoint it).
 *
 * This normalizes the common shapes (axios `.response.data`, a direct `.code`
 * / `.msg` on the thrown object, and a bare `Error`) into a flat object safe to
 * spread into a pino log field. Only fields that are actually present are
 * included, so logs stay clean for ordinary `Error` throws.
 */
export function extractFeishuApiError(err: unknown): Record<string, unknown> {
  if (!err || typeof err !== 'object') {
    return { errorMessage: String(err) };
  }
  const e = err as Record<string, unknown>;
  // Feishu business error body: prefer axios `.response.data`, then a direct
  // `.data`, then the thrown object itself (some SDKs unwrap the body).
  const response = e.response as Record<string, unknown> | undefined;
  const body = (response?.data ?? e.data ?? e) as Record<string, unknown> | undefined;
  const apiCode = body?.code ?? e.code;
  const apiMsg = body?.msg ?? e.msg ?? e.message;
  const logId = body?.log_id ?? e.log_id ?? e.logId;
  const httpStatus = response?.status ?? e.status;

  const detail: Record<string, unknown> = {
    errorMessage: typeof e.message === 'string' ? e.message : String(err),
  };
  if (apiCode !== undefined) {
    detail.apiCode = apiCode;
  }
  if (apiMsg !== undefined && apiMsg !== e.message) {
    detail.apiMsg = apiMsg;
  }
  if (logId !== undefined) {
    detail.apiLogId = logId;
  }
  if (httpStatus !== undefined) {
    detail.httpStatus = httpStatus;
  }
  return detail;
}

/** A structured API rejection is safe to retry as a different message type. */
function isDefiniteFeishuApiRejection(err: unknown): boolean {
  const details = extractFeishuApiError(err);
  const httpStatus = Number(details.httpStatus);
  const apiCode = Number(details.apiCode);

  // A server error or a transport error can happen after Feishu accepted the
  // request. Do not send a second message when delivery outcome is ambiguous.
  if (Number.isFinite(httpStatus) && httpStatus >= 500) {
    return false;
  }
  if (Number.isFinite(httpStatus) && httpStatus >= 400 && httpStatus < 500) {
    return true;
  }
  return Number.isFinite(apiCode) && apiCode !== 0;
}

/**
 * Feishu channel configuration.
 */
export interface FeishuChannelConfig {
  /** Agent/tool integration owns the operation and its authorization policy. */
  privateInput?: ActionBoundInput;
  /** Channel ID (optional) */
  id?: string;
  /**
   * Named-declaration mode: stable channel name from `channels.<name>` (the
   * declaration key). Present only for channels created from a named
   * declaration; the legacy single-app channel leaves it undefined so bare
   * Feishu chat IDs stay bit-identical.
   */
  channelName?: string;
  /** Feishu App ID */
  appId?: string;
  /** Feishu App Secret */
  appSecret?: string;
  /**
   * Enable native streaming replies (Card Kit). Issue #4400 / #4208.
   * Default false → supportsStreaming capability is false → ChatAgent uses
   * sendMessage (unchanged). When true, the channel reports supportsStreaming.
   * Issue #4510 (part 2): the p2p-first narrowing is built-in (agent-side
   * chatType gate), not a config value — `true` means streaming in single
   * chats only; group/topic turns keep sendMessage.
   */
  streamingCard?: boolean;

  /**
   * Resolve action prompt for a card action.
   * Issue #1572: Looks up the prompt template from InteractiveContextStore.
   */
  resolveActionPrompt?: (
    messageId: string,
    chatId: string,
    actionValue: string,
    actionText?: string
  ) => string | undefined;
  resolveActionText?: (
    messageId: string,
    chatId: string,
    actionValue: string
  ) => string | undefined;
  resolveActionThreadRoot?: (messageId: string, chatId: string) => string | undefined;
  /**
   * Issue #5400: GitHub App client used by /feedback confirmation cards.
   * Injected by the wired-descriptor setup from the `github` config section;
   * undefined disables submission (cards still render the summary).
   */
  issueReportingClient?: import('@disclaude/core').GitHubIssueClient;
  /**
   * #4914: runtime catalog and chat-level selection ports backing the native
   * agent config card. Injected by the wired-descriptor setup (same services
   * the /agent command consumes); undefined disables `/agent config` cards.
   */
  agentConfigAccess?: import('./feishu/agent-config-cards.js').FeishuAgentConfigAccess;
}

/**
 * Feishu Channel - Handles Feishu/Lark messaging via WebSocket.
 *
 * Features:
 * - WebSocket-based event receiving with SDK-driven reconnection (Issue #2905)
 * - Auto-reconnect with exponential backoff triggered by SDK error/close events
 * - Offline message queue for messages sent during reconnection
 * - Message deduplication
 * - File/image handling
 * - Interactive card support
 * - Typing reactions
 */
export class FeishuChannel extends BaseChannel<FeishuChannelConfig> {
  private appId: string;
  private appSecret: string;
  /** Undefined in single-app mode — bare Feishu IDs stay bit-identical. */
  private readonly routePrefix?: string;
  private client?: lark.Client;

  // Issue #4400 (#4208 P2-c): Card Kit streaming state.
  // `streamingSequences` holds the per-card monotonic `sequence` counter that
  // Card Kit requires across ALL PUT/PATCH operations on one card (out-of-order
  // / reused values are rejected with business code 300317). createCard itself
  // carries no sequence, so the first PUT starts at 1.
  private streamingCardKitClient?: FeishuCardKitClient;
  private readonly streamingMessageIds = new Map<string, string>();
  private readonly streamingSequences = new Map<string, number>();
  /** Full accumulated stream text, retained for deterministic final rendering. */
  private readonly streamingReplyText = new Map<string, string>();
  private readonly deliveryHealth: DeliveryHealth = {
    status: 'unknown',
    attempts: 0,
    successes: 0,
    failures: 0,
  };

  /** WebSocket connection manager for health detection & auto-reconnect (Issue #1351) */
  private wsConnectionManager?: WsConnectionManager;
  /** In-flight bot/v3/info retry loop shared by concurrent triggers (Issue #5794). */
  private botIdentityRecovery?: Promise<void>;

  // Modular components
  private triggerModeManager: TriggerModeManager;
  private mentionDetector: MentionDetector;
  private welcomeHandler: WelcomeHandler;
  private feishuMessageHandler: FeishuMessageHandler;
  private interactionManager: InteractionManager;

  /**
   * Offline message queue (Issue #1351).
   *
   * When the WebSocket is reconnecting, outgoing messages are buffered here
   * and automatically flushed after the connection is restored. Messages
   * older than `WS_HEALTH.OFFLINE_QUEUE.MAX_MESSAGE_AGE_MS` are discarded.
   */
  private offlineQueue: Array<{ message: OutgoingMessage; queuedAt: number }> = [];

  /** Append this app's route prefix before persistence and agent routing. */
  toRoutedChatId(chatId: string): string {
    if (!this.routePrefix || !chatId || chatId.startsWith(this.routePrefix)) {
      return chatId;
    }
    return `${this.routePrefix}${chatId}`;
  }

  toRoutedMessageId(messageId: string): string {
    if (!this.routePrefix || !messageId || messageId.startsWith(this.routePrefix)) {
      return messageId;
    }
    return `${this.routePrefix}${messageId}`;
  }

  /** Strip only this app's prefix at the Feishu API boundary; history keeps the routed ID. */
  toApiChatId(chatId: string): string {
    return this.routePrefix && chatId.startsWith(this.routePrefix)
      ? chatId.slice(this.routePrefix.length)
      : chatId;
  }

  requestPrivateWorkflow(request: PrivateWorkflowRequest): Promise<{ actionId: string }> {
    // T-083 R1 (#5254 rework): the workflow layer binds and compares PLATFORM
    // chat ids — the form callback round-trips the bare `open_chat_id`. Strip
    // this channel's route prefix at the adapter boundary and reject ids that
    // are not bare Feishu chats, instead of loosening the actor/card/nonce
    // binding comparisons. The caller's request object stays untouched.
    const chatId = this.toApiChatId(request.chatId);
    if (!/^o[cu]_/.test(chatId)) {
      return Promise.reject(
        new Error(
          `Private workflow target ${request.chatId} is not a Feishu chat of channel ${this.id}; use this channel's chat ID`
        )
      );
    }
    return this.feishuMessageHandler.requestPrivateWorkflow({ ...request, chatId });
  }

  /** #5411: route consumed private-input outcomes back to the waiting session. */
  setPrivateWorkflowNotifier(
    notify: import('./feishu/private-workflows.js').PrivateOutcomeNotifier
  ): void {
    // T-083 R5: the workflows layer reports the bare platform chat id it
    // bound; the waiting session lives under this channel's routed id, so
    // re-prefix at the adapter boundary. Notifiers installed per instance
    // therefore route back to their own named conversations.
    this.feishuMessageHandler.setPrivateWorkflowNotifier((chatId, message) =>
      notify(this.toRoutedChatId(chatId), message)
    );
  }

  requestAgentInput(
    request: import('@disclaude/core').AgentInputRequest,
    context: import('@disclaude/core').AgentInputContext
  ): Promise<void> {
    // T-083 R2: convert host-routed targets to bare platform ids at the
    // platform adapter boundary — FeishuAgentInput echoes API-returned bare
    // ids in its target checks and passes `receive_id` straight to the Feishu
    // API (direct-create must never see a prefixed id). The caller's context
    // object is not mutated, so answer continuation keeps the host
    // conversation identity.
    const chatId = this.toApiChatId(context.chatId);
    if (!/^o[cu]_/.test(chatId)) {
      return Promise.reject(
        new Error(
          `Agent input target ${context.chatId} is not a Feishu chat of channel ${this.id}; use this channel's chat ID`
        )
      );
    }
    const platformContext: import('@disclaude/core').AgentInputContext = {
      ...context,
      chatId,
      // Message ids share the same route prefix; toApiChatId is a plain
      // prefix strip, so it applies to them equally.
      sourceMessageId: this.toApiChatId(context.sourceMessageId),
      ...(context.threadRootId !== undefined
        ? { threadRootId: this.toApiChatId(context.threadRootId) }
        : {}),
      ...(context.replyRootId !== undefined
        ? { replyRootId: context.replyRootId === null ? null : this.toApiChatId(context.replyRootId) }
        : {}),
    };
    return this.feishuMessageHandler.requestAgentInput(request, platformContext);
  }

  configureTaskQuestions(ports: Omit<TaskQuestionFlowPorts, 'send' | 'reconcileCard'>): void {
    this.feishuMessageHandler.configureTaskQuestions(this.appId, ports);
  }
  requestTaskQuestion(
    question: import('@disclaude/core').TaskQuestion
  ): Promise<import('@disclaude/core').TaskQuestionRecord> {
    return this.feishuMessageHandler.requestTaskQuestion(question);
  }
  reconcileTaskQuestionWake(id: string): Promise<import('@disclaude/core').TaskQuestionRecord> {
    return this.feishuMessageHandler.reconcileTaskQuestionWake(id);
  }

  /** Issue #5400: send the /feedback confirmation card for the chat's last failure. */
  requestIssueReport(
    record: import('@disclaude/core').ChatFailureRecord,
    target: { chatId: string; threadRootId?: string; actorId?: string }
  ): Promise<{ ok: true } | { ok: false; error: string }> {
    return this.feishuMessageHandler.requestIssueReport(record, target);
  }

  /** #4914: send the native agent config card (harness/model/thinking). */
  requestAgentConfigCard(target: { chatId: string; threadRootId?: string; actorId?: string }):
    Promise<{ ok: true } | { ok: false; error: string }> {
    return this.feishuMessageHandler.requestAgentConfigCard(target);
  }

  constructor(config: FeishuChannelConfig = {}) {
    super(config, 'feishu', 'Feishu');
    // Preserve explicitly supplied empty strings so callers/tests can model
    // missing credentials without being overridden by ambient configuration.
    this.appId = config.appId ?? Config.FEISHU_APP_ID;
    this.appSecret = config.appSecret ?? Config.FEISHU_APP_SECRET;
    this.routePrefix = config.channelName ? `${this.id}:` : undefined;
    const toRoutedChatId = (chatId: string): string =>
      this.routePrefix && chatId ? `${this.routePrefix}${chatId}` : chatId;
    const toRoutedMessageId = (messageId: string): string =>
      this.routePrefix && messageId ? `${this.routePrefix}${messageId}` : messageId;

    // Initialize modular components
    this.triggerModeManager = new TriggerModeManager();
    this.mentionDetector = new MentionDetector();
    this.interactionManager = new InteractionManager();
    this.welcomeHandler = new WelcomeHandler(this.appId, () => this.isRunning);

    // Create message callbacks
    const callbacks: MessageCallbacks = {
      emitMessage: async (message: Parameters<BaseChannel['emitMessage']>[0]) => {
        await this.emitMessage({ ...message, chatId: toRoutedChatId(message.chatId) });
      },
      emitControl: async (control: Parameters<BaseChannel['emitControl']>[0]) => {
        if (this.controlHandler) {
          return await this.emitControl({ ...control, chatId: toRoutedChatId(control.chatId) });
        }
        return { success: false };
      },
      sendMessage: async (message: {
        chatId: string;
        type: string;
        text?: string;
        card?: Record<string, unknown>;
        description?: string;
        threadId?: string;
        filePath?: string;
      }) => {
        return await this.sendMessage(message as OutgoingMessage);
      },
      // Descriptor setup installs the resolver after this constructor returns.
      // Read it at callback time instead of capturing the initial undefined value.
      resolveActionPrompt: (...args) =>
        config.resolveActionPrompt?.(args[0], toRoutedChatId(args[1]), args[2], args[3]),
      resolveActionText: (...args) =>
        config.resolveActionText?.(args[0], toRoutedChatId(args[1]), args[2]),
      resolveActionThreadRoot: (...args) =>
        config.resolveActionThreadRoot?.(args[0], toRoutedChatId(args[1])),
      // Issue #4031: Emit topic message events through InternalEventBus
      onTopicMessage: (event) => {
        eventBus.emit('feishu.topic.message', event);
      },
    };

    this.feishuMessageHandler = new FeishuMessageHandler({
      triggerModeManager: this.triggerModeManager,
      mentionDetector: this.mentionDetector,
      interactionManager: this.interactionManager,
      callbacks,
      privateInput: config.privateInput,
      routedChatId: toRoutedChatId,
      routedMessageId: toRoutedMessageId,
      isRunning: () => this.isRunning,
      hasControlHandler: () => !!this.controlHandler,
      tenantAccessToken: this.routePrefix
        ? ''
        : process.env.LARKSUITE_CLI_TENANT_ACCESS_TOKEN || '',
      // Issue #5400: descriptor setup injects the GitHub client after this
      // constructor returns; read it at callback time like the resolvers above.
      issueClient: () => config.issueReportingClient,
      // #4914: same deferred-injection pattern for the config-card ports.
      agentConfigAccess: () => config.agentConfigAccess,
    });

    logger.info({ id: this.id }, 'FeishuChannel created');
  }

  protected async doStart(): Promise<void> {
    await this.feishuMessageHandler.drainTaskQuestions();
    // Initialize message logger
    await messageLogger.init();

    // Create Feishu client
    this.client = createFeishuClient(this.appId, this.appSecret, {
      loggerLevel: lark.LoggerLevel.info,
    });

    // Set client on mention detector and fetch bot info
    this.mentionDetector.setClient(this.client);
    await this.mentionDetector.fetchBotInfo();
    if (!this.mentionDetector.hasBotInfo()) {
      // Issue #5794: a startup DNS failure must not leave the identity unloaded
      // for the life of the process; the WebSocket-ready hook retries below.
      logger.warn({ id: this.id }, 'Bot identity unavailable at start; will retry once the WebSocket is ready');
    }

    // Initialize message handler
    this.feishuMessageHandler.initialize(this.client);

    const eventDispatcher = new lark.EventDispatcher({}).register({
      'im.message.receive_v1': async (data: unknown) => {
        try {
          await this.feishuMessageHandler.handleMessageReceive(data as FeishuEventData);
        } catch (error) {
          logger.error({ err: error }, 'Failed to handle message receive');
          await this.notifyUserDirectly(
            extractChatIdFromEvent(data) ?? '',
            '⚠️ 处理消息时遇到内部错误，请稍后重试。'
          );
        }
      },
      'card.action.trigger': async (data: unknown) => {
        try {
          return await this.feishuMessageHandler.handleCardAction(
            data as FeishuCardActionEventData
          );
        } catch (error) {
          logger.error({ err: error }, 'Failed to handle card action');
          await this.notifyUserDirectly(
            extractChatIdFromEvent(data) ?? '',
            '⚠️ 处理卡片操作时遇到错误，请稍后重试。'
          );
        }
      },
      'im.message.message_read_v1': () => {
        // No action needed for read receipts
      },
      'im.message.reaction.created_v1': () => {
        // No action needed — bot adds typing reactions which trigger these events
      },
      'im.message.reaction.deleted_v1': () => {
        // No action needed — reaction removal events are not actionable
      },
      'im.chat.access_event.bot_p2p_chat_entered_v1': async (data: unknown) => {
        try {
          await this.welcomeHandler.handleP2PChatEntered(data as FeishuP2PChatEnteredEventData);
        } catch (error) {
          logger.error({ err: error }, 'Failed to handle P2P chat entered');
          await this.notifyUserDirectly(
            extractChatIdFromEvent(data) ?? '',
            '⚠️ 欢迎消息发送失败，但这不影响正常使用。'
          );
        }
      },
      'im.chat.member.added_v1': async (data: unknown) => {
        try {
          await this.welcomeHandler.handleChatMemberAdded(data as FeishuChatMemberAddedEventData);
        } catch (error) {
          logger.error({ err: error }, 'Failed to handle chat member added');
          await this.notifyUserDirectly(
            extractChatIdFromEvent(data) ?? '',
            '⚠️ 欢迎消息发送失败，但这不影响正常使用。'
          );
        }
      },
      'im.chat.member.bot.added_v1': async (data) => {
        try {
          await this.welcomeHandler.handleBotAdded(data);
        } catch (error) {
          logger.error({ err: error }, 'Failed to handle bot added');
          await this.notifyUserDirectly(
            extractChatIdFromEvent(data) ?? '',
            '⚠️ 欢迎消息发送失败，但这不影响正常使用。'
          );
        }
      },
      'im.chat.member.user.added_v1': async (data) => {
        try {
          await this.welcomeHandler.handleUserAdded(data);
        } catch (error) {
          logger.error({ err: error }, 'Failed to handle user added');
          await this.notifyUserDirectly(
            extractChatIdFromEvent(data) ?? '',
            '⚠️ 欢迎消息发送失败，但这不影响正常使用。'
          );
        }
      },
      'im.chat.updated_v1': (data: unknown) => {
        // A chat's properties changed (rename, description, or a group/topic
        // format toggle). Drop the cached chat_mode / group_message_type so the
        // next message re-fetches — no need to parse the diff, lazy re-fetch on
        // the next message is correct and wastes nothing when no message comes.
        try {
          const chatId = extractChatIdFromEvent(data);
          if (chatId) {
            this.feishuMessageHandler.invalidateChatModeCache(chatId);
          }
        } catch (error) {
          logger.warn({ err: error }, 'Failed to invalidate chat_mode cache on chat update');
        }
      },
    });

    // Create SDK logger
    const sdkLogger = {
      error: (...msg: unknown[]) => logger.error({ context: 'LarkSDK' }, String(msg)),
      warn: (...msg: unknown[]) => logger.warn({ context: 'LarkSDK' }, String(msg)),
      info: (...msg: unknown[]) => logger.info({ context: 'LarkSDK' }, String(msg)),
      debug: (...msg: unknown[]) => logger.debug({ context: 'LarkSDK' }, String(msg)),
      trace: (...msg: unknown[]) => logger.trace({ context: 'LarkSDK' }, String(msg)),
    };

    // Create WebSocket connection manager (Issue #1351, simplified in #2905)
    this.wsConnectionManager = new WsConnectionManager({
      appId: this.appId,
      appSecret: this.appSecret,
      sdkLogger,
      sdkLogLevel: lark.LoggerLevel.info,
    });

    // Listen for connection state events
    this.wsConnectionManager.on('stateChange', (state) => {
      logger.info({ wsState: state }, 'WebSocket connection state changed');
    });

    this.wsConnectionManager.on('reconnected', (attempt) => {
      logger.info({ attempt }, 'WebSocket reconnected successfully');
      // Flush offline message queue after reconnect
      void this.flushOfflineQueue();
      // Issue #5794: the first handshake and every reconnect are the moments a
      // DNS-starved startup can finally load the bot identity it missed.
      void this.recoverBotIdentityIfNeeded('ws-ready');
    });

    this.wsConnectionManager.on('reconnectFailed', (totalAttempts) => {
      logger.error({ totalAttempts }, 'WebSocket reconnection failed after all attempts');
    });

    // Start the connection manager (creates WSClient + registers SDK event listeners)
    await this.wsConnectionManager.start(eventDispatcher);

    logger.info('FeishuChannel started');
  }

  protected async doStop(): Promise<void> {
    await this.feishuMessageHandler.drainTaskQuestions();
    // Stop WebSocket connection manager (closes WSClient + cleans up resources)
    if (this.wsConnectionManager) {
      await this.wsConnectionManager.stop();
      this.wsConnectionManager = undefined;
    }

    this.feishuMessageHandler.clearClient();

    // Dispose interaction manager
    this.interactionManager.dispose();

    // Clear offline queue
    this.offlineQueue = [];

    // Clean up old attachments to prevent memory leaks
    attachmentManager.cleanupOldAttachments();

    logger.info('FeishuChannel stopped');
  }

  /**
   * Re-run the bot/v3/info lookup when the connection is usable but this
   * channel still has no identity (Issue #5794). Concurrent triggers share one
   * bounded retry loop; stopping the channel ends it. Never rejects.
   */
  private recoverBotIdentityIfNeeded(trigger: string): Promise<void> {
    if (this.botIdentityRecovery) { return this.botIdentityRecovery; }
    if (!this.isRunning || this.mentionDetector.hasBotInfo()) { return Promise.resolve(); }
    const { id } = this;
    logger.info({ id, trigger }, 'Bot identity missing after WebSocket ready; starting bounded recovery');
    const run = async (): Promise<void> => {
      const result = await recoverBotIdentity({
        attempt: async () => {
          await this.mentionDetector.fetchBotInfo();
          return this.mentionDetector.hasBotInfo();
        },
        isStopped: () => !this.isRunning,
      });
      if (result === 'recovered') {
        logger.info({ id, trigger, result }, 'Bot identity recovered after WebSocket ready');
      } else {
        logger.warn({ id, trigger, result }, 'Bot identity recovery ended without an identity');
      }
    };
    this.botIdentityRecovery = run()
      .catch((err: unknown) => {
        logger.warn({ id, trigger, err }, 'Bot identity recovery failed');
      })
      .finally(() => {
        this.botIdentityRecovery = undefined;
      });
    return this.botIdentityRecovery;
  }

  protected async doSendMessage(message: OutgoingMessage): Promise<string | void> {
    try {
      const messageId = await this.doSendMessageInternal(message);
      if (messageId) {
        this.deliveryHealth.attempts += 1;
        this.deliveryHealth.successes += 1;
        this.deliveryHealth.status = 'healthy';
        this.deliveryHealth.lastAttemptAt = new Date().toISOString();
        this.deliveryHealth.lastSuccessAt = this.deliveryHealth.lastAttemptAt;
      }
      return messageId;
    } catch (error) {
      this.deliveryHealth.attempts += 1;
      this.deliveryHealth.failures += 1;
      this.deliveryHealth.status = 'degraded';
      this.deliveryHealth.lastAttemptAt = new Date().toISOString();
      this.deliveryHealth.lastFailureAt = this.deliveryHealth.lastAttemptAt;
      this.deliveryHealth.lastErrorType =
        Number(extractFeishuApiError(error).apiCode) === 230025 ? 'http_4xx' : 'delivery_error';
      throw error;
    }
  }

  private async doSendMessageInternal(message: OutgoingMessage): Promise<string | void> {
    if (!this.client) {
      throw new Error('Client not initialized');
    }

    // If WebSocket is reconnecting, queue message for later (Issue #1351)
    if (this.wsConnectionManager && this.wsConnectionManager.state !== 'connected') {
      this.queueOfflineMessage(message);
      return;
    }

    const threadRootId = message.threadRootId?.trim();
    const useThreadReply = !!(message.threadId || threadRootId);

    // Narrow client type for use inside closure (TS can't narrow this.client in closures)
    // eslint-disable-next-line prefer-destructuring
    const client = this.client;
    // Persistence and ownership keep the routed chat ID; Feishu APIs need the bare ID.
    const apiChatId = this.toApiChatId(message.chatId);

    const assertApiSuccess = (response: { code?: number; msg?: string }): void => {
      if (response.code !== undefined && response.code !== 0) {
        throw Object.assign(
          new Error(`Feishu message rejected: ${response.code} ${response.msg ?? ''}`),
          {
            code: response.code,
            msg: response.msg,
          }
        );
      }
    };

    // Keep a real trigger as the reply parent only if it belongs to the requested
    // topic. Card-action IDs are synthetic; read failures safely select the root
    // before sending anything, rather than sending into an unverified thread.
    let replyTargetPromise: Promise<string> | undefined;
    const resolveReplyTarget = (): Promise<string> => {
      replyTargetPromise ??= (async () => {
        const parent = message.threadId;
        if (!threadRootId || !parent || parent === threadRootId) {
          return threadRootId ?? (parent as string);
        }
        try {
          const response = await client.im.message.get({ path: { message_id: parent } });
          assertApiSuccess(response);
          const item = response.data?.items?.find((entry) => entry.message_id === parent);
          if (
            item &&
            !item.deleted &&
            item.chat_id === apiChatId &&
            item.root_id === threadRootId
          ) {
            return parent;
          }
        } catch (err) {
          logger.warn(
            { chatId: message.chatId, parent, threadRootId, ...extractFeishuApiError(err) },
            'Reply parent could not be verified; using the explicit topic root'
          );
        }
        return threadRootId;
      })();
      return replyTargetPromise;
    };

    type DeliveredMessage = {
      message_id?: string;
      root_id?: string;
      chat_id?: string;
      thread_id?: string;
    };
    const confirmDelivery = async (
      data: DeliveredMessage | undefined
    ): Promise<string | undefined> => {
      const messageId = data?.message_id;
      if ((message.type === 'card' || threadRootId) && !messageId?.trim()) {
        throw new Error('Feishu delivery returned no message_id; delivery outcome is unknown');
      }
      if (!threadRootId) {
        return messageId;
      }
      const locationMatches = (item: DeliveredMessage | undefined): boolean =>
        !!item &&
        item.message_id === messageId &&
        item.root_id === threadRootId &&
        item.chat_id === apiChatId &&
        !!item.thread_id;

      if (locationMatches(data)) {
        return messageId;
      }
      if (
        (data?.root_id && data.root_id !== threadRootId) ||
        (data?.chat_id && data.chat_id !== apiChatId)
      ) {
        throw new Error(`Feishu delivered ${messageId} outside the requested topic; do not resend`);
      }
      try {
        const response = await client.im.message.get({ path: { message_id: messageId as string } });
        assertApiSuccess(response);
        const item = response.data?.items?.find((entry) => entry.message_id === messageId);
        if (locationMatches(item)) {
          return messageId;
        }
      } catch {
        // The send has already returned a message ID. A read failure is not a
        // send rejection and must never authorize another send to the root.
      }
      throw new Error(
        `Feishu delivered ${messageId}, but the requested topic could not be verified; do not resend`
      );
    };

    const replyTo = async (
      target: string,
      msgType: string,
      content: string
    ): Promise<string | undefined> => {
      const response = await client.im.message.reply({
        path: { message_id: target },
        data: {
          msg_type: msgType,
          content,
          ...(message.type === 'card' || threadRootId ? { reply_in_thread: true } : {}),
        },
      });
      assertApiSuccess(response);
      return confirmDelivery(response.data);
    };

    /**
     * Helper: send a Feishu message via create or reply API.
     * Returns the real message_id from the API response.
     */
    const sendFeishuMessage = async (
      msgType: string,
      content: string,
      options: { avoidRetryAfterAmbiguousThreadReply?: boolean } = {}
    ): Promise<string | undefined> => {
      if (useThreadReply) {
        const threadId = await resolveReplyTarget();
        try {
          return await replyTo(threadId, msgType, content);
        } catch (err) {
          if (threadRootId && threadId !== threadRootId && isDefiniteFeishuApiRejection(err)) {
            logger.warn(
              { threadId, threadRootId, chatId: message.chatId, ...extractFeishuApiError(err) },
              'Reply parent was rejected; retrying once at the explicit topic root'
            );
            return replyTo(threadRootId, msgType, content);
          }
          if (
            threadRootId ||
            message.type === 'card' ||
            ((options.avoidRetryAfterAmbiguousThreadReply || message.type === 'file') &&
              !isDefiniteFeishuApiRejection(err))
          ) {
            throw err;
          }
          logger.warn(
            {
              threadId,
              chatId: message.chatId,
              ...extractFeishuApiError(err),
            },
            'Thread reply failed; using legacy chat-level message.create fallback'
          );
        }
      }
      const createResp = await client.im.message.create({
        params: {
          receive_id_type: 'chat_id',
        },
        data: {
          receive_id: apiChatId,
          msg_type: msgType,
          content,
        },
      });
      assertApiSuccess(createResp);
      return confirmDelivery(createResp.data);
    };

    /**
     * Helper: log an outgoing message to the chat history (Issue #3795).
     * Fire-and-forget to avoid blocking the send flow.
     */
    const logOutgoing = (
      msgId: string | undefined,
      contentSummary: string,
      msgType: string
    ): void => {
      if (!msgId) {
        return;
      }
      messageLogger
        .logOutgoingMessage(msgId, message.chatId, contentSummary, msgType, undefined, this.toRoutedMessageId(msgId))
        .catch((err) => {
          logger.warn({ err, chatId: message.chatId, msgId }, 'Failed to log outgoing message');
        });
    };

    switch (message.type) {
      case 'text': {
        // Issue #1742: If mentions are provided, send as post (rich text) with @mention tags
        if (message.mentions && message.mentions.length > 0) {
          const postContent = this.buildPostContentWithMentions(
            message.mentions,
            message.text || ''
          );
          const messageId = await sendFeishuMessage('post', JSON.stringify(postContent));
          logger.debug(
            {
              chatId: message.chatId,
              messageId,
              mentionCount: message.mentions.length,
              threadReply: useThreadReply,
            },
            'Post message (with mentions) sent'
          );
          logOutgoing(messageId, message.text || '', 'post');
          return messageId;
        }
        // Issue #4817: restore escaped newlines *before* measuring bytes, so the
        // truncation budget reflects what is actually sent and a head/tail cut
        // can never land in the middle of an `\n` escape sequence.
        const text = normalizeMarkdownLineBreaks(message.text || '');

        // #5193 POC (#5227 review): a trailing `## Sources` section is the narrow
        // citation contract — render it deterministically as ONE interactive card
        // (body + sources block), so markers and source numbers stay aligned in a
        // single message. Malformed sections, oversized cards, and definite
        // Feishu rejections fall through to the legacy plain-text path. A
        // transport/server error with an unknown outcome is propagated instead
        // of risking a duplicate message.
        const citations = extractCitations(text);
        if (citations) {
          try {
            const cardContent = JSON.stringify(
              buildCitationCard(citations.body, citations.sources)
            );
            // Bound the serialized JSON plus card markdown conservatively; large
            // citation answers remain readable through the existing text path.
            if (Buffer.byteLength(cardContent, 'utf8') <= FEISHU_RETRY_MESSAGE_BYTES) {
              const cardMessageId = await sendFeishuMessage('interactive', cardContent, {
                avoidRetryAfterAmbiguousThreadReply: true,
              });
              logger.info(
                {
                  chatId: message.chatId,
                  messageId: cardMessageId,
                  sourceCount: citations.sources.length,
                  threadReply: useThreadReply,
                },
                'Citation card sent (## Sources narrow contract)'
              );
              logOutgoing(cardMessageId, text, 'interactive');
              return cardMessageId;
            }
            logger.info(
              { chatId: message.chatId, cardBytes: Buffer.byteLength(cardContent, 'utf8') },
              'Citation card exceeds the conservative payload budget; using plain text'
            );
          } catch (err) {
            if (!isDefiniteFeishuApiRejection(err)) {
              throw err;
            }
            logger.warn(
              { err, chatId: message.chatId },
              'Feishu rejected the citation card — falling back to plain text delivery'
            );
          }
        }

        // #5487: a final Markdown answer with a GFM table but no `## Sources`
        // section is the automatic Claude/Codex default-result case. Render it
        // as ONE Card 2.0 (markdown + column_set) instead of raw pipe text.
        // Eligibility excludes raw JSON and defers anything Sources-shaped to
        // the strict citation contract above; budget/rejection semantics match
        // that contract exactly.
        const finalCard = citations ? null : buildFinalMarkdownCard(text);
        if (finalCard) {
          try {
            const cardContent = JSON.stringify(finalCard);
            if (Buffer.byteLength(cardContent, 'utf8') <= FEISHU_RETRY_MESSAGE_BYTES) {
              const cardMessageId = await sendFeishuMessage('interactive', cardContent, {
                avoidRetryAfterAmbiguousThreadReply: true,
              });
              logger.info(
                {
                  chatId: message.chatId,
                  messageId: cardMessageId,
                  threadReply: useThreadReply,
                },
                'Final Markdown card sent (GFM table, no Sources section)'
              );
              logOutgoing(cardMessageId, text, 'interactive');
              return cardMessageId;
            }
            logger.info(
              { chatId: message.chatId, cardBytes: Buffer.byteLength(cardContent, 'utf8') },
              'Final Markdown card exceeds the conservative payload budget; using plain text'
            );
          } catch (err) {
            if (!isDefiniteFeishuApiRejection(err)) {
              throw err;
            }
            logger.warn(
              { err, chatId: message.chatId },
              'Feishu rejected the final Markdown card — falling back to plain text delivery'
            );
          }
        }

        let textToSend = truncateFeishuMessage(text, configuredFeishuMessageBytes());
        let messageId: string | undefined;
        try {
          messageId = await sendFeishuMessage('text', buildTextContent(textToSend));
        } catch (err) {
          const apiError = extractFeishuApiError(err);
          if (Number(apiError.apiCode) !== 230025) {
            throw err;
          }
          textToSend = truncateFeishuMessage(text, FEISHU_RETRY_MESSAGE_BYTES);
          logger.warn(
            {
              chatId: message.chatId,
              originalBytes: Buffer.byteLength(text),
              sentBytes: Buffer.byteLength(textToSend),
              apiCode: apiError.apiCode,
            },
            'Feishu 230025; retrying with a more compact head-tail truncation (Issue #4693)'
          );
          try {
            messageId = await sendFeishuMessage('text', buildTextContent(textToSend));
          } catch (retryErr) {
            const retryApiError = extractFeishuApiError(retryErr);
            if (Number(retryApiError.apiCode) !== 230025) {
              throw retryErr;
            }
            // Keep the session responsive even if the platform limit is lower
            // than our conservative retry budget or changes again.
            textToSend = '⚠️ 回复内容过长，已发送截断提示。请缩小测试范围后重试。';
            logger.error(
              {
                chatId: message.chatId,
                originalBytes: Buffer.byteLength(text),
                apiCode: retryApiError.apiCode,
              },
              'Feishu rejected the compact retry as oversized; sending a short fallback'
            );
            messageId = await sendFeishuMessage('text', buildTextContent(textToSend));
          }
        }
        logger.debug(
          {
            chatId: message.chatId,
            messageId,
            truncated: textToSend !== text,
            threadReply: useThreadReply,
          },
          'Text message sent'
        );
        logOutgoing(messageId, textToSend, 'text');
        return messageId;
      }

      case 'card': {
        const messageId = await sendFeishuMessage(
          'interactive',
          JSON.stringify(normalizeCardMarkdown(message.card || {}))
        );
        logger.debug(
          { chatId: message.chatId, messageId, threadReply: useThreadReply },
          'Card message sent'
        );
        // Issue #3995: Extract card text content when description is missing
        const rawCardDescription =
          message.description || (message.card ? extractCardTextContent(message.card) : '[card]');
        const cardDescription =
          rawCardDescription.length > 200
            ? `${rawCardDescription.slice(0, 197)}...`
            : rawCardDescription;
        logOutgoing(messageId, cardDescription, 'interactive');
        return messageId;
      }

      case 'file': {
        if (!message.filePath) {
          logger.error({ chatId: message.chatId }, 'File path missing in file message');
          throw new Error('File path is required for file messages');
        }

        // eslint-disable-next-line prefer-destructuring
        const filePath = message.filePath;
        const fileName = path.basename(filePath);
        const ext = path.extname(filePath).toLowerCase();
        const { size: fileSize } = fs.statSync(filePath);

        logger.info({ chatId: message.chatId, filePath, fileName, fileSize }, 'Uploading file');

        // Issue #5630: phase timing — the upload (im.file/im.image create) and
        // message-create (im.message create/reply) phases share one REST
        // deadline client-side; these timestamps attribute slow chains.
        const uploadStartedAt = Date.now();

        // Determine message type based on file extension
        const isImage = IMAGE_EXTENSIONS.has(ext);

        let fileMessageId: string | undefined;

        if (isImage) {
          // Upload image using shared utility
          if (fileSize > MAX_IMAGE_SIZE) {
            throw new Error(
              `Image file too large: ${fileSize} bytes (max ${MAX_IMAGE_SIZE / 1024 / 1024}MB)`
            );
          }
          const imageKey = await uploadImage(this.client, filePath);
          if (!imageKey) {
            logger.error(
              { chatId: message.chatId, fileName },
              'Failed to upload image, no image_key returned'
            );
            throw new Error(`Failed to upload image: ${fileName}`);
          }
          const uploadedAt = Date.now();
          logger.info(
            { chatId: message.chatId, imageKey, fileName, uploadMs: uploadedAt - uploadStartedAt },
            'Image uploaded, sending message'
          );

          // Send image message
          fileMessageId = await sendFeishuMessage('image', JSON.stringify({ image_key: imageKey }));
          logger.info(
            {
              chatId: message.chatId,
              messageId: fileMessageId,
              fileName,
              threadReply: useThreadReply,
              sendMs: Date.now() - uploadedAt,
              totalMs: Date.now() - uploadStartedAt,
            },
            'Image message sent'
          );
          logOutgoing(fileMessageId, `[image: ${fileName}]`, 'image');
        } else if (VIDEO_EXTENSIONS.has(ext)) {
          // Upload video file — use msg_type:'media' with auto-generated cover image
          // Issue #2265: Proper video support via Feishu media message type.
          if (fileSize > MAX_FILE_SIZE) {
            throw new Error(
              `File too large: ${fileSize} bytes (max ${MAX_FILE_SIZE / 1024 / 1024}MB)`
            );
          }

          const fileKey = await uploadFile(this.client, filePath, fileName, 'mp4');
          if (!fileKey) {
            logger.error(
              { chatId: message.chatId, fileName },
              'Failed to upload video, no file_key returned'
            );
            throw new Error(`Failed to upload video: ${fileName}`);
          }
          const uploadedAt = Date.now();
          logger.info(
            { chatId: message.chatId, fileKey, fileName, uploadMs: uploadedAt - uploadStartedAt },
            'Video uploaded, extracting cover image'
          );

          // Extract first frame as cover image
          const coverResult = extractVideoCover(filePath);
          let imageKey: string | undefined;

          if (coverResult.success && coverResult.coverPath) {
            imageKey = await uploadImage(this.client, coverResult.coverPath);
            // Clean up temp cover file
            try {
              fs.unlinkSync(coverResult.coverPath);
            } catch {
              /* ignore */
            }
          }

          if (!imageKey) {
            // Fallback: send as generic file if cover extraction/upload fails
            logger.warn(
              { chatId: message.chatId, fileName, coverError: coverResult.error },
              'Cover image unavailable, sending video as file attachment'
            );
            fileMessageId = await sendFeishuMessage('file', JSON.stringify({ file_key: fileKey }));
          } else {
            // Send as media message with video + cover image
            fileMessageId = await sendFeishuMessage(
              'media',
              JSON.stringify({ file_key: fileKey, image_key: imageKey })
            );
          }
          logger.info(
            {
              chatId: message.chatId,
              messageId: fileMessageId,
              fileName,
              threadReply: useThreadReply,
              hasCover: !!imageKey,
              sendMs: Date.now() - uploadedAt,
              totalMs: Date.now() - uploadStartedAt,
            },
            'Video message sent'
          );
          logOutgoing(fileMessageId, `[video: ${fileName}]`, 'media');
        } else {
          // Upload file using shared utility
          if (fileSize > MAX_FILE_SIZE) {
            throw new Error(
              `File too large: ${fileSize} bytes (max ${MAX_FILE_SIZE / 1024 / 1024}MB)`
            );
          }

          const fileType = EXT_TO_FEISHU_FILE_TYPE[ext] || 'stream';
          const fileKey = await uploadFile(this.client, filePath, fileName, fileType);
          if (!fileKey) {
            logger.error(
              { chatId: message.chatId, fileName },
              'Failed to upload file, no file_key returned'
            );
            throw new Error(`Failed to upload file: ${fileName}`);
          }
          const uploadedAt = Date.now();
          logger.info(
            {
              chatId: message.chatId,
              fileKey,
              fileName,
              fileType,
              uploadMs: uploadedAt - uploadStartedAt,
            },
            'File uploaded, sending message'
          );

          // Send file message
          fileMessageId = await sendFeishuMessage('file', JSON.stringify({ file_key: fileKey }));
          logger.info(
            {
              chatId: message.chatId,
              messageId: fileMessageId,
              fileName,
              threadReply: useThreadReply,
              sendMs: Date.now() - uploadedAt,
              totalMs: Date.now() - uploadStartedAt,
            },
            'File message sent'
          );
          logOutgoing(fileMessageId, `[file: ${fileName}]`, 'file');
        }
        return fileMessageId;
      }

      case 'done':
        logger.info({ chatId: message.chatId }, 'Task completed (done signal)');
        return;

      default:
        throw new Error(`Unsupported message type: ${(message as { type: string }).type}`);
    }
  }

  /** Ingress readiness never inferred from outbound delivery counters. */
  getConnectionHealth(): { state: string; healthy: boolean } {
    return { state: this.wsConnectionManager?.state ?? 'stopped', healthy: this.checkHealth() };
  }

  /** Snapshot of recent Feishu result-delivery attempts for monitoring. */
  getDeliveryHealth(): DeliveryHealth {
    return { ...this.deliveryHealth };
  }

  /**
   * Build Feishu post content with @mention tags.
   *
   * Constructs a rich text (post) message structure with @mention elements
   * followed by the text content. Used when sending messages with mentions
   * to properly render @mention tags in Feishu.
   *
   * Issue #1742: Bot-to-bot @mention support.
   *
   * @param mentions - Array of mention targets with openId and optional name
   * @param text - The text content to include after mentions
   * @returns Feishu post content structure
   */
  private buildPostContentWithMentions(
    mentions: Array<{ openId: string; name?: string }>,
    text: string
  ): Record<string, unknown> {
    const inlineElements: Array<Record<string, unknown>> = [];
    for (const mention of mentions) {
      inlineElements.push({ tag: 'at', user_id: mention.openId });
    }
    if (text) {
      // Issue #4817: any @mention reply is routed here instead of msg_type
      // 'text', so it needs the same escaped-newline semantics.
      inlineElements.push({ tag: 'text', text: ` ${normalizeMarkdownLineBreaks(text)}` });
    }
    return {
      zh_cn: {
        title: '',
        content: [inlineElements],
      },
    };
  }

  protected checkHealth(): boolean {
    // Issue #2905: Simplified health check — just check connection state.
    // Previous custom health check (lastMessageReceivedAt) caused false positives.
    if (this.wsConnectionManager) {
      return this.wsConnectionManager.isHealthy();
    }
    return false;
  }

  /**
   * Upload an image to Feishu and return the image_key for card embedding.
   * Issue #2951: Used by channel send_card to auto-translate local image paths.
   *
   * @param filePath - Local file path to upload
   * @returns Feishu image_key (e.g., "img_v3_xxx")
   * @throws Error if client not initialized or upload fails
   */
  async uploadImage(filePath: string): Promise<{ imageKey: string }> {
    if (!this.client) {
      throw new Error('Feishu client not initialized — call start() first');
    }

    const { size: fileSize } = await fsp.stat(filePath);
    if (fileSize > MAX_IMAGE_SIZE) {
      throw new Error(
        `Image file too large: ${fileSize} bytes (max ${MAX_IMAGE_SIZE / 1024 / 1024}MB)`
      );
    }

    // Issue #4132: reuse shared upload utility (dedup with the send path).
    const imageKey = await uploadImage(this.client, filePath);
    if (!imageKey) {
      throw new Error(`Failed to upload image: ${path.basename(filePath)}`);
    }

    logger.info(
      { imageKey, fileName: path.basename(filePath) },
      'Image uploaded for card embedding'
    );
    return { imageKey };
  }

  /**
   * Get the capabilities of Feishu channel.
   */
  getCapabilities(): ChannelCapabilities {
    const credentialsConfigured = Boolean(this.appId && this.appSecret);
    return {
      ...DEFAULT_CHANNEL_CAPABILITIES,
      supportsCard: true,
      supportsThread: true,
      supportsFile: true,
      supportsMarkdown: true,
      supportsMention: true,
      supportsUpdate: true,
      // Issue #4400 / #4208: native streaming is opt-in via the
      // streamingCard flag (default off → capability false → ChatAgent
      // degrades to sendMessage). When on, the streaming callbacks below
      // implement the Card Kit two-step flow driven by StreamingReplyDriver.
      // Issue #4510 (part 2): the p2p narrowing is built into the ChatAgent
      // gate (chatType === 'p2p'), not a scope capability — this channel has
      // no per-chat type state, so it only reports the raw flag.
      supportsStreaming: this.config.streamingCard === true,
      // Do not advertise channel-send tools to an agent when the channel
      // cannot authenticate. This prevents Codex from discovering a tool that
      // can only fail later with "Feishu credentials not configured".
      supportedChannelTools: credentialsConfigured
        ? ['send_text', 'send_card', 'send_interactive', 'send_file']
        : [],
    };
  }

  // ───────────────────────────────────────────────────────────────────────
  // Issue #4400 (#4208 P2-c): Card Kit streaming wiring.
  //
  // Implements the IChannel streaming contract (startStreaming / streamText /
  // finalizeStreaming) the ChatAgent StreamingReplyDriver (#4399) drives. The
  // 2-step Card Kit flow (verified against the live Feishu API):
  //   1. startStreaming  → POST /cardkit/v1/cards (createCard) → card_id,
  //                        then IM-send the card to the chat by card_id
  //                        (msg_type "interactive", {type:'card',data:{card_id}}).
  //   2. streamText      → PUT /cards/{card_id}/elements/{element_id}/content
  //                        (full buffer; platform applies the typewriter delta).
  //   3. finalizeStreaming → PATCH /cards/{card_id}/settings (streaming_mode off).
  //
  // Safety: every step is gated on the streamingCard flag and degrades to
  // sendMessage on ANY failure — startStreaming returns null (or throws) and
  // the StreamingReplyDriver catches it, so a reply is never lost. The flag is
  // default-off, so today's flows are bit-identical until a gray rollout.
  // ───────────────────────────────────────────────────────────────────────

  /**
   * Reuse the channel SDK's current authentication without exporting tokens.
   * Retain the fixed-token fallback for legacy callers without a token manager.
   */
  private getCardKitClient(): FeishuCardKitClient | null {
    if (this.streamingCardKitClient) {
      return this.streamingCardKitClient;
    }
    try {
      const tokenManager = this.client?.tokenManager;
      this.streamingCardKitClient = tokenManager?.getTenantAccessToken
        ? new FeishuCardKitClient({
            getTenantAccessToken: () => tokenManager.getTenantAccessToken(),
          })
        : this.routePrefix
          ? undefined
          : createCardKitClientFromEnv();
      return this.streamingCardKitClient ?? null;
    } catch (err) {
      logger.warn(
        { err },
        'startStreaming: Card Kit client unavailable (tenant token missing?) — declining to sendMessage'
      );
      return null;
    }
  }

  /** A repeated request uses the same message and emoji; never creates a text fallback. */
  async addReaction(messageId: string, emoji: string): Promise<boolean> {
    if (!this.client) {
      return false;
    }
    const result = await this.client.im.messageReaction.create({
      path: { message_id: messageId },
      data: { reaction_type: { emoji_type: emoji } },
    });
    return result.code === 0;
  }

  /**
   * Begin a streaming reply: create a streaming card and send it to the chat.
   * Returns the card_id handle for subsequent streamText/finalizeStreaming
   * calls, or null to signal "degrade to sendMessage".
   */
  async startStreaming(chatId: string, parentMessageId?: string): Promise<string | null> {
    // Defense-in-depth: the ChatAgent already gates on supportsStreaming, but a
    // misconfigured capability must never silently activate streaming.
    // Issue #4510 (part 2): the p2p narrowing lives in the agent-side chatType
    // gate (this channel has no per-chat type state, and calling startStreaming
    // at all already means the agent decided this turn is streamable).
    if (this.config.streamingCard !== true) {
      return null;
    }
    const cardKitClient = this.getCardKitClient();
    if (!cardKitClient) {
      return null;
    }
    const larkClient = this.client;
    if (!larkClient) {
      logger.warn(
        { chatId },
        'startStreaming: lark IM client not ready — declining to sendMessage'
      );
      return null;
    }
    const apiChatId = this.toApiChatId(chatId);
    try {
      // Step 1: create the streaming card entity → card_id.
      const created = await cardKitClient.createCard(buildStreamingPlaceholderCard());
      const { cardId } = created;
      if (!cardId) {
        logger.warn(
          { chatId, created },
          'startStreaming: createCard returned no card_id — declining to sendMessage'
        );
        return null;
      }
      // Step 2: send the created card to the conversation by card_id. The same
      // app that created the card entity must send it. Reply through the IM
      // reply endpoint when a parent message anchors this turn.
      const content = JSON.stringify({ type: 'card', data: { card_id: cardId } });
      const sent = parentMessageId
        ? await larkClient.im.message.reply({
            path: { message_id: parentMessageId },
            data: { msg_type: 'interactive', content, reply_in_thread: true },
          })
        : await larkClient.im.message.create({
            params: { receive_id_type: 'chat_id' },
            data: { receive_id: apiChatId, msg_type: 'interactive', content },
          });
      if (sent.code !== undefined && sent.code !== 0) {
        throw new Error(`Streaming card delivery failed: ${sent.code}`);
      }
      if (sent.data?.message_id) {
        this.streamingMessageIds.set(cardId, sent.data.message_id);
      }
      // createCard carries no sequence; the first PUT/PATCH uses sequence 1.
      this.streamingSequences.set(cardId, 0);
      this.streamingReplyText.set(cardId, '');
      logger.info(
        { chatId, cardId, parentMessageId },
        'startStreaming: streaming card created and sent to chat'
      );
      return cardId;
    } catch (err) {
      // Decline → the StreamingReplyDriver degrades this turn to sendMessage.
      logger.warn({ err, chatId }, 'startStreaming failed — degrading to sendMessage');
      return null;
    }
  }

  /**
   * Patch the in-flight card's reply element with the latest accumulated text.
   * The Card Kit `sequence` is strictly increasing per card; assigning it
   * synchronously (before the await) keeps it monotonic in emission order even
   * though the throttle fires PATCHes fire-and-forget. A rejected PATCH (e.g.
   * rare wire-level reorder → 300317) is swallowed by the driver and the
   * complete buffer is re-delivered on finalize.
   */
  async streamText(id: string, text: string): Promise<void> {
    if (!this.streamingSequences.has(id)) {
      // Unknown / already-finalized card — nothing to patch.
      return;
    }
    this.streamingReplyText.set(id, text);
    const client = this.streamingCardKitClient;
    if (!client) {
      return;
    }
    const sequence = (this.streamingSequences.get(id) ?? 0) + 1;
    this.streamingSequences.set(id, sequence);
    if (sequence === 1) {
      // Replace both regions atomically; otherwise the completed answer keeps
      // the original 'thinking' placeholder visible to users.
      await client.updateCard(
        id,
        buildStreamingPlaceholderCard({
          thinkingPlaceholder: '✍️ 回复中…',
          replyText: text,
        }),
        sequence
      );
    } else {
      await client.updateElementContent(id, STREAMING_REPLY_ELEMENT_ID, text, sequence);
    }
  }

  /**
   * Freeze the in-flight card (turn the breathing cursor off) and drop its
   * sequence state. Idempotent — safe on every turn-exit path.
   */
  async finalizeStreaming(id: string): Promise<string | void> {
    if (!this.streamingSequences.has(id)) {
      return;
    }
    const client = this.streamingCardKitClient;
    const sequence = (this.streamingSequences.get(id) ?? 0) + 1;
    this.streamingSequences.set(id, sequence);
    try {
      if (!client) {
        throw new Error('Streaming client unavailable during finalization');
      }
      const finalText = normalizeMarkdownLineBreaks(this.streamingReplyText.get(id) ?? '');
      const citations = extractCitations(finalText);
      const citationCard = citations
        ? buildCitationStreamingCard(citations.body, citations.sources)
        : null;
      // #5487: with no `## Sources` section, a GFM-table answer still needs its
      // final in-place Card Kit update. Replacing the same streaming card (not
      // sending a second message) preserves the one-message streaming contract.
      const finalCard = citationCard ?? buildFinalMarkdownStreamingCard(finalText);
      const finalCardBytes = finalCard
        ? Buffer.byteLength(JSON.stringify(finalCard), 'utf8')
        : 0;
      if (finalCard && finalCardBytes <= FEISHU_RETRY_MESSAGE_BYTES) {
        // Replace the streamed Markdown with the final structured answer, then
        // freeze it below. Citations keep their dedicated source block shape.
        await client.updateCard(id, finalCard, sequence);
        logger.info(
          {
            cardId: id,
            sourceCount: citations?.sources.length,
            citationCard: Boolean(citationCard),
          },
          citations
            ? 'Citation sources rendered into the final streaming card'
            : 'Final Markdown card rendered into the streaming card (GFM table, no Sources section)'
        );
      } else {
        if (finalCard) {
          logger.info(
            { cardId: id, cardBytes: finalCardBytes, citationCard: Boolean(citationCard) },
            'Final streaming card exceeds the conservative payload budget; keeping streamed Markdown'
          );
        }
        await client.updateElementContent(
          id,
          STREAMING_THINKING_ELEMENT_ID,
          '本次回复已结束',
          sequence
        );
      }
      this.streamingSequences.set(id, sequence + 1);
      await client.finalizeStreaming(id, sequence + 1);
      logger.info({ cardId: id, sequence }, 'finalizeStreaming: streaming card frozen');
      return this.streamingMessageIds.get(id);
    } catch (err) {
      // A failed freeze degrades (driver sendMessage-flushes the full buffer);
      // still clean up so the per-card counter does not leak.
      logger.warn({ err, cardId: id }, 'finalizeStreaming failed — driver will sendMessage-flush');
      throw err;
    } finally {
      this.streamingSequences.delete(id);
      this.streamingMessageIds.delete(id);
      this.streamingReplyText.delete(id);
    }
  }

  /**
   * Check if this channel owns a given chatId.
   * Feishu chatIds follow specific patterns: "oc_" (group) or "ou_" (user).
   *
   * Issue #3824: Channel ownership query for post-restart routing.
   */
  ownsChatId(chatId: string): boolean {
    if (this.routePrefix) {
      return chatId.startsWith(this.routePrefix);
    }
    return chatId.startsWith('oc_') || chatId.startsWith('ou_');
  }

  // Delegate trigger mode methods to TriggerModeManager (Issue #2193: renamed from PassiveMode)
  isTriggerEnabled(chatId: string): boolean {
    return this.triggerModeManager.isTriggerEnabled(chatId);
  }

  setTriggerEnabled(chatId: string, enabled: boolean): void {
    this.triggerModeManager.setTriggerEnabled(chatId, enabled);
  }

  getTriggerEnabledChats(): string[] {
    return this.triggerModeManager.getTriggerEnabledChats();
  }

  /**
   * Get the TriggerModeManager instance.
   * Issue #2069: Allows external initialization from persisted records.
   * Issue #2193: Renamed from getPassiveModeManager.
   */
  getTriggerModeManager(): TriggerModeManager {
    return this.triggerModeManager;
  }

  /**
   * Get the InteractionManager for this channel.
   */
  getInteractionManager(): InteractionManager {
    return this.interactionManager;
  }

  /**
   * Set the WelcomeService for this channel.
   */
  setWelcomeService(service: WelcomeService): void {
    this.welcomeHandler.setWelcomeService(service);
    this.feishuMessageHandler.setWelcomeService(service);
  }

  /** Welcome events have no reply anchor; validate a real native receipt and never enqueue/retry. */
  async sendWelcomeMessage(chatId: string, text: string, _chatType: ChatType): Promise<void> {
    if (!this.client || !this.isRunning) {
      throw new Error('Welcome channel is unavailable');
    }
    const routedChatId = this.toRoutedChatId(chatId);
    const apiChatId = this.toApiChatId(routedChatId);
    const response = await this.client.im.message.create({
      params: { receive_id_type: apiChatId.startsWith('ou_') ? 'open_id' : 'chat_id' },
      data: { receive_id: apiChatId, msg_type: 'text', content: JSON.stringify({ text }) },
    });
    if (response.code !== 0 || !response.data?.message_id) {
      throw new Error('Welcome delivery was not confirmed');
    }
    await messageLogger
      .logOutgoingMessage(response.data.message_id, routedChatId, text, 'text', undefined, this.toRoutedMessageId(response.data.message_id))
      .catch((error) => {
        logger.warn({ error, chatId: routedChatId }, 'Failed to record welcome receipt');
      });
  }

  /**
   * Handle incoming message event (for testing purposes).
   * @internal
   */
  handleMessageReceive(data: FeishuEventData): Promise<void> {
    return this.feishuMessageHandler.handleMessageReceive(data);
  }

  /**
   * Get bot info for REST API handlers.
   * Returns bot's open_id and app_id.
   */
  getBotInfo(): { openId: string; name?: string; avatarUrl?: string } {
    const botInfo = this.mentionDetector.getBotInfo();
    return {
      openId: botInfo?.open_id || '',
      name: 'Bot',
    };
  }

  // ─── WebSocket monitoring ──────────────────────────────────────────

  /**
   * Send a text message directly via Feishu API client, bypassing all routing/queue logic.
   *
   * Used as a last-resort fallback for error notifications when the normal message
   * flow has failed. This is intentionally simple — no offline queue, no routing,
   * no formatting — to maximize the chance of delivery.
   *
   * The notification itself is wrapped in try/catch to ensure it never throws.
   *
   * Issue #1357: Error notification for critical event handler failures.
   */
  private async notifyUserDirectly(chatId: string, text: string): Promise<void> {
    if (!this.client || !chatId) {
      return;
    }
    const routedChatId = this.toRoutedChatId(chatId);
    try {
      const resp = await this.client.im.message.create({
        params: { receive_id_type: 'chat_id' },
        data: {
          receive_id: this.toApiChatId(routedChatId),
          msg_type: 'text',
          content: buildTextContent(text),
        },
      });
      const msgId = resp.data?.message_id;
      if (msgId) {
        messageLogger.logOutgoingMessage(msgId, routedChatId, text, 'text', undefined, this.toRoutedMessageId(msgId)).catch((err) => {
          logger.warn(
            { err, chatId: routedChatId, msgId },
            'Failed to log outgoing notification message'
          );
        });
      }
    } catch (notifyErr) {
      // Never throw from error notification — just log the secondary failure
      logger.error(
        { err: notifyErr, chatId: routedChatId },
        'Failed to send error notification to user'
      );
    }
  }

  /**
   * Get WebSocket connection metrics for observability.
   */
  getWsMetrics(): ReturnType<WsConnectionManager['getMetrics']> | undefined {
    return this.wsConnectionManager?.getMetrics();
  }

  /**
   * Queue a message for later delivery when the WebSocket is reconnecting.
   *
   * Messages older than `MAX_MESSAGE_AGE_MS` are discarded during flush.
   * Queue size is bounded by `MAX_SIZE` — oldest messages are dropped when full.
   */
  private queueOfflineMessage(message: OutgoingMessage): void {
    const maxSize = WS_HEALTH.OFFLINE_QUEUE.MAX_SIZE;

    // Drop oldest if queue is full
    if (this.offlineQueue.length >= maxSize) {
      const dropped = this.offlineQueue.shift();
      logger.warn(
        { chatId: dropped?.message.chatId, type: dropped?.message.type },
        'Offline queue full, dropping oldest message'
      );
    }

    this.offlineQueue.push({ message, queuedAt: Date.now() });

    logger.info(
      { chatId: message.chatId, type: message.type, queueSize: this.offlineQueue.length },
      'Message queued (WebSocket reconnecting)'
    );
  }

  /**
   * Flush the offline message queue after a successful reconnection.
   *
   * Filters out expired messages (older than `MAX_MESSAGE_AGE_MS`) and
   * sends the remaining ones via `doSendMessage()`. Errors on individual
   * messages are logged but do not prevent other messages from being sent.
   */
  private async flushOfflineQueue(): Promise<void> {
    if (this.offlineQueue.length === 0) {
      return;
    }

    const now = Date.now();
    const maxAge = WS_HEALTH.OFFLINE_QUEUE.MAX_MESSAGE_AGE_MS;
    const queue = this.offlineQueue;
    this.offlineQueue = [];

    // Filter out expired messages
    const valid = queue.filter((entry) => {
      const age = now - entry.queuedAt;
      if (age > maxAge) {
        logger.debug(
          { chatId: entry.message.chatId, type: entry.message.type, ageMs: age, maxAgeMs: maxAge },
          'Discarding expired offline message'
        );
        return false;
      }
      return true;
    });

    if (valid.length === 0) {
      return;
    }

    logger.info({ count: valid.length }, 'Flushing offline message queue');

    // Send each message; don't let individual failures block others
    for (const entry of valid) {
      try {
        await this.doSendMessage(entry.message);
      } catch (error) {
        logger.error(
          { err: error, chatId: entry.message.chatId, type: entry.message.type },
          'Failed to send queued message'
        );
      }
    }

    logger.info(
      { flushed: valid.length, dropped: queue.length - valid.length },
      'Offline queue flushed'
    );
  }
}

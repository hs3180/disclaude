/**
 * Shared Channel Handler Utilities.
 *
 * Issue #1555 Phase 2: Extracted from wired-descriptors.ts to make
 * channel handler creation reusable across all channel types.
 *
 * These utilities encapsulate the common patterns for:
 * - Creating ChatAgentCallbacks from any IChannel instance
 * - Processing incoming messages through the agent pool
 *
 * New channels (WeChat, etc.) should use these utilities instead of
 * duplicating handler registration logic.
 *
 * @module utils/channel-handlers
 */

import {
  type IChannel,
  type IncomingMessage,
  type FileRef,
  type ChannelApiHandlers,
  type FeishuCard,
  type UserMessage,
  type ControlCommandType,
  createControlCommand,
  createLogger as coreCreateLogger,
} from '@disclaude/core';
import type { ChatAgentCallbacks } from '../agents/types.js';
import type { Logger } from 'pino';
import type { WiredContext } from '../channel-lifecycle-manager.js';
import { getIncomingInputSource } from '../agents/input-provenance.js';
import { currentDeliveryTaskId } from '../agents/delivery-task-context.js';

const routingLogger = coreCreateLogger('ChannelMessageRouter');

/** Convert a timestamp (seconds or milliseconds) to ISO string, falling back to now. */
function toISOStringSafe(ts: number | undefined): string {
  if (ts === null || ts === undefined || !Number.isFinite(ts)) {return new Date().toISOString();}
  // Feishu create_time is in seconds; values < 1e12 are seconds, otherwise ms
  const ms = ts < 1e12 ? ts * 1000 : ts;
  const d = new Date(ms);
  return isNaN(d.getTime()) ? new Date().toISOString() : d.toISOString();
}

// ============================================================================
// Types
// ============================================================================

/**
 * Options for creating channel callbacks.
 */
export interface ChannelCallbacksOptions {
  /** Whether to send a 'done' signal on task completion (REST sync mode) */
  sendDoneSignal?: boolean;

  /** Keep progress narration out of aggregated assistant responses (REST). */
  finalReplyOnly?: boolean;

  /**
   * Optional callback to retrieve chat history for a given chat.
   * Wired to MessageLogger.getChatHistory() for channels that support message logging.
   * @param chatId - Platform-specific chat identifier
   * @returns Chat history context string or undefined if not available
   *
   * @see Issue #1863 - Wire getChatHistory callback for session restoration
   */
  getChatHistory?: (chatId: string) => Promise<string | undefined>;

  /**
   * Optional callback to retrieve chat log file paths for a given chat.
   * Wired to MessageLogger.getChatLogFilePaths() for channels that support message logging.
   * @param chatId - Platform-specific chat identifier
   * @returns Array of absolute file paths to chat log files
   *
   * @see Issue #3996 - Agent needs to know log file paths to read beyond context window
   */
  getChatLogFilePaths?: (chatId: string) => Promise<string[]>;

  /**
   * #4914 (T-088): contextual agent-config hint wired by channels that have a
   * native config card and a real preset choice. Passed through verbatim to
   * {@link ChatAgentCallbacks.suggestAgentConfig}.
   */
  suggestAgentConfig?: ChatAgentCallbacks['suggestAgentConfig'];
}

/**
 * Options for creating a default message handler.
 */
export interface MessageHandlerOptions {
  /** Display name for logging */
  channelName: string;
  /** Whether to send a 'done' signal on error (REST sync mode) */
  sendDoneSignal?: boolean;
  /**
   * Extract file attachments from the message.
   * If provided, attachments are converted to FileRef[] for agent processing.
   */
  extractAttachments?: (message: IncomingMessage) => FileRef[] | undefined;
}

// ============================================================================
// createChannelCallbacksFactory
// ============================================================================

/**
 * Create a ChatAgentCallbacks factory for a channel.
 *
 * Wraps channel.sendMessage() into the ChatAgentCallbacks interface.
 * The returned factory captures the channel and each message's explicit topic root.
 *
 * @param channel - The channel instance to send messages through
 * @param logger - Logger instance for warnings
 * @param options - Options for channel-specific behavior
 * @returns A factory function that takes a chatId and optional topic root
 *
 * @example
 * ```typescript
 * const callbacksFactory = createChannelCallbacksFactory(channel, logger, {
 *   sendDoneSignal: true,
 * });
 * const callbacks = callbacksFactory('chat-123');
 * await callbacks.sendMessage('chat-123', 'Hello!');
 * ```
 */
export function createChannelCallbacksFactory(
  channel: IChannel,
  logger: Logger,
  options?: ChannelCallbacksOptions
): (chatId: string, threadRootId?: string) => ChatAgentCallbacks {
  return (_chatId: string, threadRootId?: string): ChatAgentCallbacks => ({
    ...(options?.finalReplyOnly ? { finalReplyOnly: true } : {}),
    ...(channel.requestAgentInput ? { requestAgentInput: channel.requestAgentInput.bind(channel) } : {}),
    ...(channel.addReaction ? {
      addReaction: channel.addReaction.bind(channel),
    } : {}),
    sendMessage: async (chatId: string, text: string, parentMessageId?: string) => {
      // #5788: inside a delivery scope the message names its task, so a channel
      // can bind a refused attachment's pending-delivery record to the run.
      const taskId = currentDeliveryTaskId();
      return await channel.sendMessage({
        chatId,
        type: 'text',
        text,
        threadId: parentMessageId,
        ...(threadRootId ? { threadRootId } : {}),
        ...(taskId ? { taskId } : {}),
      });
    },
    sendCard: async (
      chatId: string,
      card: FeishuCard,
      description?: string,
      parentMessageId?: string
    ) => {
      await channel.sendMessage({
        chatId,
        type: 'card',
        card,
        description,
        threadId: parentMessageId,
        ...(threadRootId ? { threadRootId } : {}),
      });
    },
    // eslint-disable-next-line require-await
    sendFile: async (chatId: string, filePath: string) => {
      logger.warn({ chatId, filePath }, 'File sending not fully implemented');
    },
    onDone: options?.sendDoneSignal
      ? async (chatId: string, parentMessageId?: string) => {
          logger.info({ chatId }, 'Task completed');
          await channel.sendMessage({
            chatId,
            type: 'done',
            threadId: parentMessageId,
          });
        }
      : // eslint-disable-next-line require-await
        async (chatId: string) => {
          logger.info({ chatId }, 'Task completed');
        },
    // Issue #1863: Wire getChatHistory callback for session restoration
    getChatHistory: options?.getChatHistory,
    // Issue #3996: Wire getChatLogFilePaths so agent knows where log files are
    getChatLogFilePaths: options?.getChatLogFilePaths,
    // #4914 (T-088): contextual /agent config hint on model-class failures.
    ...(options?.suggestAgentConfig ? { suggestAgentConfig: options.suggestAgentConfig } : {}),
    // Issue #3530: Wire getCapabilities so message construction can correctly
    // include/exclude channel operations based on actual channel support.
    // These capabilities scope channel CLI guidance; API handlers enforce
    // actual transport availability and the native platform's permissions.
    getCapabilities: (_chatId: string) => channel.getCapabilities(),
    // Issue #4400 (#4208 P2-c): wire the IChannel streaming callbacks when the
    // channel exposes them. The ChatAgent gate additionally requires
    // `getCapabilities().supportsStreaming === true` (per chatId) before
    // constructing the StreamingReplyDriver, so wiring here is safe for any
    // channel — non-streaming channels leave these unset and degrade to
    // sendMessage unchanged.
    ...((): Partial<Pick<ChatAgentCallbacks, 'startStreaming' | 'streamText' | 'finalizeStreaming'>> => {
      const { startStreaming, streamText, finalizeStreaming } = channel;
      if (!startStreaming || !streamText || !finalizeStreaming) {
        return {};
      }
      return {
        startStreaming: (chatId: string, parentMessageId?: string) =>
          startStreaming.call(channel, chatId, parentMessageId),
        streamText: (id: string, text: string) => streamText.call(channel, id, text),
        finalizeStreaming: (id: string) => finalizeStreaming.call(channel, id),
      };
    })(),
  });
}

// ============================================================================
// createDefaultMessageHandler
// ============================================================================

/**
 * Create a default message handler using the shared processing pattern.
 *
 * Pattern: extract data → get/create agent → optional attachment conversion → process → error handling
 *
 * @param channel - The channel instance (for error response)
 * @param context - Wired context with agentPool and callbacks factory
 * @param options - Channel-specific options
 * @returns A message handler function for processing incoming messages
 *
 * @example
 * ```typescript
 * const handler = createDefaultMessageHandler(channel, wiredContext, {
 *   channelName: 'Feishu channel',
 *   extractAttachments: (msg) => msg.attachments?.map(convertAttachment),
 * });
 * channel.onMessage(handler);
 * ```
 */
export function createDefaultMessageHandler(
  channel: IChannel,
  context: WiredContext,
  options: MessageHandlerOptions
): (message: IncomingMessage) => Promise<void> {
  return async (message: IncomingMessage) => {
    const { chatId, content, messageId, userId, metadata, messageType } = message;
    const source = getIncomingInputSource(message);
    const provenance = source === undefined ? {} : { runtimeSource: source };
    context.logger.info(
      { chatId, messageId, messageType, contentLength: content.length, hasAttachments: !!message.attachments },
      `Processing message from ${options.channelName}`
    );

    // #5476: channels without a dedicated slash router (WeChat) share the
    // control handler. Unrecognized commands fall through as ordinary text,
    // matching the Feishu command-router contract.
    const text = content.trim();
    if (text.startsWith('/')) {
      const [command, ...args] = text.slice(1).split(/\s+/);
      const threadRootId = metadata?.threadRootId as string | undefined;
      const response = await context.controlHandler(createControlCommand(
        command.toLowerCase() as ControlCommandType,
        chatId,
        { args },
        {
          ...(threadRootId ? { threadRootId } : {}),
          ...(userId ? { actorId: userId } : {}),
          ...(messageId ? { sourceMessageId: messageId } : {}),
        },
      ));
      if (response?.message) {
        await channel.sendMessage({
          chatId, type: 'text', text: response.message, ...(threadRootId ? { threadId: threadRootId } : {}),
        });
        return;
      }
    }

    // Issue #3582: Route through InputMessageRouter when available (Phase 3)
    if (context.inputMessageRouter) {
      const senderOpenId = userId;
      const chatHistoryContext = metadata?.chatHistoryContext as string | undefined;
      const pendingQuestionEligible = metadata?.pendingQuestionEligible === true;
      const attachmentOnly = metadata?.attachmentOnly === true;
      const chatType = metadata?.chatType as string | undefined;
      const threadContext = metadata?.threadContext as string | undefined;
      // Issue #4587 (part 1): thread root for topic-group session keying (part 2)
      const threadRootId = metadata?.threadRootId as string | undefined;
      const fileRefs = options.extractAttachments?.(message);

      const userMessage: UserMessage = {
        id: messageId,
        source: 'user',
        ...provenance,
        payload: content,
        chatId,
        messageId,
        senderOpenId,
        attachments: fileRefs,
        chatHistoryContext,
        pendingQuestionEligible,
        attachmentOnly,
        chatType,
        threadContext,
        threadRootId,
        createdAt: toISOStringSafe(message.timestamp),
      };

      try {
        await context.inputMessageRouter.route(userMessage);
      } catch (error) {
        routingLogger.error({ err: error, chatId, messageId }, 'Failed to route user message via InputMessageRouter');
        await channel.sendMessage({
          chatId,
          type: 'text',
          text: `❌ Error: ${error instanceof Error ? error.message : String(error)}`,
        });
        if (options.sendDoneSignal) {
          await channel.sendMessage({ chatId, type: 'done' });
        }
      }
      return;
    }

    // Existing path: direct agent pool access (backward compatible fallback)
    // Extract context
    const senderOpenId = userId;
    const chatHistoryContext = metadata?.chatHistoryContext as string | undefined;
    const pendingQuestionEligible = metadata?.pendingQuestionEligible === true;
    const attachmentOnly = metadata?.attachmentOnly === true;
    const chatType = metadata?.chatType as string | undefined;
    const threadContext = metadata?.threadContext as string | undefined;
    // Issue #4587 (part 2): thread root for per-thread session keying
    const threadRootId = metadata?.threadRootId as string | undefined;

    const callbacks = threadRootId ? context.callbacks(chatId, threadRootId) : context.callbacks(chatId);
    const agent = context.agentPool.getOrCreateChatAgent(chatId, callbacks, threadRootId);

    // Convert attachments if the channel supports them
    const fileRefs = options.extractAttachments?.(message);

    try {
      void agent.processMessage({ chatId, payload: content, messageId, senderOpenId, attachments: fileRefs, chatHistoryContext, pendingQuestionEligible, attachmentOnly, chatType, threadContext, threadRootId, ...provenance });
    } catch (error) {
      context.logger.error({ err: error, chatId, messageId }, 'Failed to process message');
      const errorMsg = error instanceof Error ? error.message : String(error);
      await channel.sendMessage({
        chatId,
        type: 'text',
        text: `❌ Error: ${errorMsg}`,
      });
      if (options.sendDoneSignal) {
        await channel.sendMessage({ chatId, type: 'done' });
      }
    }
  };
}

// ============================================================================
// createChannelApiHandlers
// ============================================================================

/**
 * Options for creating channel API handlers.
 */
export interface ChannelApiHandlersOptions {
  /**
   * Logger instance for warnings.
   */
  logger: Logger;
  /**
   * Channel display name for logging.
   */
  channelName: string;
}

/**
 * Create common ChannelApiHandlers from a channel instance.
 *
 * Extracts the shared REST API handler pattern (sendMessage, sendCard, uploadFile)
 * that was previously duplicated in each channel descriptor's setup() method.
 * Callers can spread the result and add channel-specific handlers
 * (sendInteractive, listTempChats, etc.) on top.
 *
 * This unifies the REST API handler creation with the same `channel.sendMessage()`
 * delegation pattern used by `createChannelCallbacksFactory`.
 *
 * @see createChannelCallbacksFactory — for ChatAgentCallbacks (worker-to-channel),
 *      this function creates ChannelApiHandlers (CLI/API-to-channel).
 *
 * @param channel - The channel instance to send messages through
 * @param options - Options for handler creation
 * @returns Partial ChannelApiHandlers with sendMessage, sendCard, uploadFile
 *
 * @example
 * ```typescript
 * const baseHandlers = createChannelApiHandlers(feishuChannel, { logger, channelName: 'Feishu' });
 * const fullHandlers: ChannelApiHandlers = {
 *   ...baseHandlers,
 *   sendInteractive: async (chatId, params) => { ... },
 *   listTempChats: () => { ... },
 * };
 * context.service.registerFeishuHandlers(fullHandlers);
 * ```
 */
export function createChannelApiHandlers(
  channel: IChannel,
  options: ChannelApiHandlersOptions
): Pick<ChannelApiHandlers, 'sendMessage' | 'sendCard' | 'uploadFile'> {
  const { logger, channelName } = options;

  return {
    sendMessage: async (chatId: string, text: string, threadId?: string, mentions?: Array<{ openId: string; name?: string }>) => {
      try {
        return await channel.sendMessage({ chatId, type: 'text', text, threadId, mentions });
      } catch (error) {
        logger.error({ err: error, chatId, channel: channelName, handler: 'sendMessage' }, 'REST API handler failed');
        throw error;
      }
    },

    sendCard: async (
      chatId: string,
      card: FeishuCard,
      threadId?: string,
      description?: string
    ) => {
      try {
        // Issue #5722: surface the platform message_id like sendMessage/uploadFile
        // so the REST layer can echo the delivery position (thread reply vs chat
        // root). Channels whose sendMessage returns void simply yield undefined.
        return await channel.sendMessage({ chatId, type: 'card', card, threadId, description });
      } catch (error) {
        logger.error({ err: error, chatId, channel: channelName, handler: 'sendCard' }, 'REST API handler failed');
        throw error;
      }
    },

    uploadFile: async (chatId: string, filePath: string, threadId?: string) => {
      logger.debug(
        { chatId, filePath, threadId, channel: channelName },
        'uploadFile: using channel.sendMessage — file metadata may be incomplete'
      );
      let messageId: string | void;
      try {
        // Issue #5630: preserve the platform message_id — it is the verifiable
        // delivery conclusion surfaced through the REST response. Channels whose
        // sendMessage returns void simply omit it.
        messageId = await channel.sendMessage({ chatId, type: 'file', filePath, threadId });
      } catch (error) {
        logger.error({ err: error, chatId, channel: channelName, handler: 'uploadFile' }, 'REST API handler failed');
        throw error;
      }
      // NOTE: fileKey and fileSize are synthetic placeholders.
      // channel.sendMessage() does not return real file metadata.
      // Callers should not rely on these fields for business logic.
      // Issue #5722: report the actual delivery position alongside the message_id
      // so callers can tell a thread/topic reply from a parent-less send. In Feishu
      // topic groups a parent-less send does NOT land in the current topic — it
      // starts a NEW topic whose root is the delivered message itself (maintainer
      // evidence: im +messages-mget shows thread_message_position=-1); that
      // misplacement was previously invisible because the success output was
      // byte-identical to an in-topic reply.
      const deliveredMessageId = typeof messageId === 'string' && messageId ? messageId : undefined;
      const isThreadReply = !!threadId;
      return {
        fileKey: '',    // synthetic — not available via sendMessage
        fileType: 'file',
        fileName: filePath.split('/').pop() || 'file',
        fileSize: 0,    // synthetic — not available via sendMessage
        ...(deliveredMessageId ? { messageId: deliveredMessageId } : {}),
        deliveryPosition: isThreadReply ? ('thread-reply' as const) : ('chat-root' as const),
        ...(isThreadReply ? { threadId } : {}),
        ...(!isThreadReply && deliveredMessageId ? { rootId: deliveredMessageId } : {}),
      };
    },
  };
}

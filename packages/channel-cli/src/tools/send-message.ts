/**
 * send_text tool implementation.
 *
 * This tool sends plain text messages to Feishu chats.
 * For cards, use send_card or send_interactive instead.
 *
 * @module channel-cli/tools/send-message
 */

import { createLogger, sendMessage, type ChannelApiDeliveryStatus, type ChannelApiFailureDetails, type ChannelApiMethodResult } from '@disclaude/core';
import { isChannelApiAvailable, getChannelApiErrorMessage, getChannelApiClient, buildChannelApiFallbackHint } from './channel-api-utils.js';
import { resolveDeliveryPosition } from './delivery-position.js';
import { invokeMessageSentCallback, setMessageSentCallback, getMessageSentCallback } from './callback-manager.js';
import type { SendMessageResult } from './types.js';

const logger = createLogger('SendText');

// Re-export callback functions for backward compatibility
export { setMessageSentCallback, getMessageSentCallback };

/**
 * Send text message via REST API to DisclaudeService's LarkClientService.
 * Issue #1035: Routes Feishu API calls through unified client.
 * Issue #1088: Improved error handling with detailed error information.
 * Issue #5782: results carry the machine-readable delivery conclusion.
 */
async function sendMessageViaChannelApi(
  chatId: string,
  text: string,
  threadId?: string,
  mentions?: Array<{ openId: string; name?: string }>
): Promise<ChannelApiMethodResult & { messageId?: string; deliveryStatus?: ChannelApiDeliveryStatus }> {
  const apiClient = getChannelApiClient();
  return await sendMessage(apiClient, chatId, text, threadId, mentions);
}

/**
 * Send a plain text message to a Feishu chat.
 *
 * @param params.text - The text content to send
 * @param params.chatId - Target chat ID
 * @param params.parentMessageId - Optional parent message ID for thread reply
 */
export async function send_text(params: {
  text: string;
  chatId: string;
  parentMessageId?: string;
  mentions?: Array<{ openId: string; name?: string }>;
}): Promise<SendMessageResult & { diagnostic?: ChannelApiFailureDetails }> {
  const { text, chatId, parentMessageId, mentions } = params;

  logger.info({
    chatId,
    textPreview: text.substring(0, 100),
    hasParent: !!parentMessageId,
  }, 'send_text called');

  try {
    if (!text) {
      throw new Error('text is required');
    }
    if (!chatId) {
      throw new Error('chatId is required');
    }

    // Check REST API availability (Issue #1355: async connection probe)
    if (!(await isChannelApiAvailable())) {
      const errorMsg = 'REST API service unavailable. Please ensure disclaude service is running.';
      logger.error({ chatId }, errorMsg);
      return {
        success: false,
        error: errorMsg,
        // Issue #5782: the probe failed before any send — nothing was delivered.
        deliveryStatus: 'not_sent',
        // Issue #4576: actionable fallback — +messages-send loses thread
        // attribution in topic groups; +messages-reply preserves it.
        message: `❌ REST API 服务不可用。请检查 disclaude service 服务是否正在运行。${buildChannelApiFallbackHint(parentMessageId)}`,
      };
    }

    logger.debug({ chatId, parentMessageId }, 'Using REST API for text message');
    const result = await sendMessageViaChannelApi(chatId, text, parentMessageId, mentions);
    if (!result.success) {
      const errorMsg = getChannelApiErrorMessage(result.errorType, result.error);
      logger.error({ chatId, errorType: result.errorType, error: result.error }, 'REST API text message failed');
      return {
        success: false,
        error: result.error ?? 'Failed to send message via REST API',
        message: errorMsg,
        // Issue #5782: 'not_sent' (proven not delivered / explicitly rejected)
        // or 'unknown' (no verifiable receipt — verify before retrying). A
        // facade result without a conclusion is an explicit `success:false`
        // from the service, i.e. not sent.
        deliveryStatus: result.deliveryStatus ?? 'not_sent',
        // #5616: safe structured diagnostics (endpoint/ret/errmsg/errorKind +
        // both diagnostic IDs) so the CLI JSON need not be string-parsed.
        ...(result.failure ? { diagnostic: result.failure } : {}),
      };
    }

    invokeMessageSentCallback(chatId);
    // Issue #5722: echo the delivery position (same contract as send_file /
    // send_card) so a missing --parent in a topic group is visible in the
    // success output instead of silently starting a NEW topic. The REST
    // response carries no position yet — derive from the --parent request.
    const delivery = resolveDeliveryPosition({ parentMessageId, messageId: result.messageId });
    if (delivery.parentOmitted) {
      logger.warn({ chatId, messageId: result.messageId }, 'send_text without --parent: in a topic group the message starts a NEW topic instead of landing in the current one');
    }
    logger.debug({ chatId, parentMessageId, deliveryPosition: delivery.deliveryPosition }, 'Text message sent');
    return {
      success: true,
      message: `✅ Text message sent ${delivery.suffix}`,
      // Issue #5782: the service reported the platform accepted the message.
      deliveryStatus: 'sent',
      deliveryPosition: delivery.deliveryPosition,
      ...(delivery.threadId ? { parentMessageId: delivery.threadId } : {}),
      ...(result.messageId ? { messageId: result.messageId } : {}),
    };

  } catch (error) {
    logger.error({ err: error, chatId }, 'send_text FAILED');
    const errorMessage = error instanceof Error ? error.message : 'Unknown error';
    return { success: false, error: errorMessage, message: `❌ Failed to send text: ${errorMessage}` };
  }
}

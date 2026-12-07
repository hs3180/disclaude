/**
 * Shared type definitions for channel tools.
 *
 * @module channel-cli/tools/types
 */

import type { ChannelApiDeliveryStatus } from '@disclaude/core';

/**
 * Result type for send_message tool.
 */
export interface SendMessageResult {
  success: boolean;
  message: string;
  error?: string;
  /**
   * Machine-readable delivery conclusion (Issue #5782): 'sent' = the service
   * reported the platform accepted the message; 'not_sent' = proven not
   * delivered or explicitly rejected; 'unknown' = the request was sent but no
   * verifiable receipt came back — confirm the actual delivery before
   * retrying, never blindly resend.
   */
  deliveryStatus?: ChannelApiDeliveryStatus;
  /**
   * Delivery position echoed in the success message (Issue #5722):
   * 'thread-reply' — delivered under the requested --parent; 'chat-root' —
   * new chat-level message (in topic groups a NEW topic).
   */
  deliveryPosition?: 'thread-reply' | 'chat-root';
  /** Parent message id the delivery replied under ('thread-reply' only, Issue #5722). */
  parentMessageId?: string;
  /** Platform message_id of the delivered message, when confirmed (Issue #5722). */
  messageId?: string;
}

/**
 * Result type for send_file tool.
 */
export interface SendFileResult {
  success: boolean;
  message: string;
  fileName?: string;
  fileSize?: number;
  sizeMB?: string;
  error?: string;
  platformCode?: string | number;
  platformMsg?: string;
  platformLogId?: string;
  troubleshooterUrl?: string;
  /** Platform message_id of the delivered file message, when confirmed (Issue #5630). */
  messageId?: string;
  /**
   * Delivery position echoed in the success message (Issue #5722):
   * 'thread-reply' — delivered under the requested --parent; 'chat-root' —
   * new chat-level message (in topic groups a NEW topic outside the current one).
   */
  deliveryPosition?: 'thread-reply' | 'chat-root';
  /** Parent message id the file was replied under ('thread-reply' only, Issue #5722). */
  parentMessageId?: string;
  /** True when the attempt timed out with an unknown delivery outcome (Issue #5630). */
  outcomeUnknown?: boolean;
  /** Retry-dedup key; reuse it when retrying an outcomeUnknown attempt (Issue #5630). */
  idempotencyKey?: string;
}

/**
 * Message sent callback type.
 * Called when a message is successfully sent to track user communication.
 */
export type MessageSentCallback = (chatId: string) => void;

/**
 * Map of action values to prompt templates.
 * Keys are action values from button/menu components.
 * Values are prompt templates that can include placeholders:
 * - {{actionText}} - The display text of the clicked button/option
 * - {{actionValue}} - The value of the action
 * - {{actionType}} - The type of action (button, select_static, etc.)
 * - {{form.fieldName}} - Form field values (for form submissions)
 */
export type ActionPromptMap = Record<string, string>;

/**
 * Interactive message option configuration.
 * Used by send_interactive_message to define button options.
 */
export interface InteractiveOption {
  /** Button display text */
  text: string;
  /** Action value (plain string, used as action prompt key) */
  value: string;
  /** Button style */
  type?: 'primary' | 'default' | 'danger';
}

/**
 * Result type for send_interactive_message tool.
 */
export interface SendInteractiveResult {
  success: boolean;
  message: string;
  messageId?: string;
  error?: string;
}


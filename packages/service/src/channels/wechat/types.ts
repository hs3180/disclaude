/**
 * WeChat Channel type definitions.
 *
 * Defines types for the WeChat (Tencent ilink) API integration,
 * including configuration and API request/response types.
 *
 * Based on official @tencent-weixin/openclaw-weixin implementation.
 *
 * @module channels/wechat/types
 * @see Issue #1473 - WeChat Channel MVP
 * @see Issue #1556 - WeChat Channel Feature Enhancement
 */

import type { ChannelConfig } from '@disclaude/core';

/**
 * WeChat channel configuration.
 */
export interface WeChatChannelConfig extends ChannelConfig {
  /** System-assigned dynamic registration identity; omitted only for an imported singleton. */
  registrationId?: string;
  /** API base URL (default: https://ilinkai.weixin.qq.com) */
  baseUrl?: string;
  /** Bot token obtained after QR code login (skip auth if provided) */
  token?: string;
  /** Route tag for message routing */
  routeTag?: string;
  /** Persistent account directory, populated by `disclaude wechat login`. */
  stateDir?: string;
  /**
   * Directory holding the cross-registration peer identity bindings (#5600).
   * Defaults to the parent of `stateDir` — the registry's accounts root
   * shared by every registration — so a re-registered peer continues its
   * original chatId.
   */
  peerIdentityDir?: string;
  /**
   * Merge window (#5804) in milliseconds: an attachment notification and the same
   * peer's text that closely follows it (either order) become one turn in arrival
   * order instead of each opening its own. `0` restores the separate turns.
   * Default 12000; inert while the channel has no media recovery checkpoint.
   */
  mergeWindowMs?: number;
}

// ---------------------------------------------------------------------------
// getUpdates API types (Issue #1556 Phase 3.1)
// ---------------------------------------------------------------------------

/**
 * Text item in a WeChat message.
 */
export interface WeChatTextItem {
  /** Item type (1 = text) */
  type: 1;
  /** Text content */
  text_item: {
    text: string;
  };
}

/**
 * Image item in a WeChat message.
 */
export interface WeChatImageItem {
  /** Item type (2 = image) */
  type: 2;
  /** Image content */
  image_item: {
    /** Image CDN URL */
    url?: string;
    media?: WeChatCdnMedia;
    /** Some inbound images carry the raw AES key as hex here. */
    aeskey?: string;
    /** Image width */
    width?: number;
    /** Image height */
    height?: number;
  };
}

/**
 * File item in a WeChat message.
 */
export interface WeChatFileItem {
  /** Item type (4 = file; 3 is voice in iLink). */
  type: 4;
  /** File content */
  file_item: {
    /** File CDN URL */
    url?: string;
    media?: WeChatCdnMedia;
    len?: string;
    /** File name */
    file_name?: string;
    /** File size in bytes */
    file_size?: number;
  };
}

/**
 * Union type for message content items.
 */
export type WeChatMessageItem = WeChatTextItem | WeChatImageItem | WeChatFileItem;

export interface WeChatCdnMedia {
  encrypt_query_param?: string;
  aes_key?: string;
  encrypt_type?: number;
  full_url?: string;
}

export interface WeChatUploadedMedia {
  media: WeChatCdnMedia;
  size: number;
  encryptedSize: number;
}

/**
 * A single update from the getUpdates long-poll API.
 */
export interface WeChatUpdate {
  /** Current iLink identifier (uint64 parsed losslessly as a string). */
  message_id?: string;
  create_time_ms?: number;
  /** Unique message identifier */
  msg_id?: string;
  client_id?: string;
  group_id?: string;
  /** Sender user ID */
  from_user_id?: string;
  /** Recipient user ID (bot ID) */
  to_user_id?: string;
  /** Message content items */
  item_list?: WeChatMessageItem[];
  /** Context token for thread replies */
  context_token?: string;
  /** Message creation timestamp (seconds since epoch) */
  create_time?: number;
  /** Message type (1 = user, 2 = bot) */
  message_type?: number;
}

/**
 * Response from the getUpdates long-poll API.
 */
export interface WeChatGetUpdatesResponse {
  /** Return code (0 = success) */
  ret?: number;
  errcode?: number;
  msgs?: WeChatUpdate[];
  get_updates_buf?: string;
  longpolling_timeout_ms?: number;
  /** List of new updates/messages */
  update_list?: WeChatUpdate[];
}

// ---------------------------------------------------------------------------
// CDN upload types (Issue #1556 Phase 3.2)
// ---------------------------------------------------------------------------

/**
 * Response from the CDN upload API.
 */
export interface WeChatCdnUploadResponse {
  /** Return code (0 = success) */
  ret?: number;
  /** CDN URL of the uploaded file */
  url?: string;
  /** File key for referencing the uploaded file */
  file_key?: string;
}

// ---------------------------------------------------------------------------
// Typing indicator types (Issue #1556 Phase 3.2)
// ---------------------------------------------------------------------------

/**
 * Response from the typing indicator API.
 */
export interface WeChatTypingResponse {
  /** Return code (0 = success) */
  ret?: number;
}

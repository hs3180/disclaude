/**
 * Channel abstraction types.
 *
 * A Channel represents a communication pathway between users and the agent.
 * Different platforms (Feishu, REST API, etc.) can implement this interface
 * to provide a unified way of receiving and sending messages.
 *
 * These types are shared between @disclaude/core and @disclaude/service.
 *
 * @module types/channel
 */

import type { AgentInputRequest, AgentInputContext } from '../sdk/user-input.js';
import type { ChatType } from '../utils/chat-type-utils.js';

/**
 * Generic message structure received from any channel.
 */
export interface IncomingMessage {
  /** Unique message identifier for tracking and deduplication */
  messageId: string;

  /** Chat/conversation identifier (platform-specific) */
  chatId: string;

  /** User identifier (platform-specific, e.g., open_id for Feishu) */
  userId?: string;

  /** Message content (text or structured data) */
  content: string;

  /** Message type (text, image, file, etc.) */
  // Issue #846: Add 'share_chat' for forwarded chat history messages
  // Issue #3657: Add 'interactive' for incoming card messages
  messageType: 'text' | 'image' | 'file' | 'media' | 'audio' | 'post' | 'card' | 'share_chat' | 'interactive';

  /** Timestamp when message was created (ms since epoch) */
  timestamp?: number;

  /** Message ID to reply to (used as parent_id when sending) */
  threadId?: string;

  /** Additional metadata from the channel */
  metadata?: Record<string, unknown>;

  /** File attachments (if any) */
  attachments?: MessageAttachment[];
}

/**
 * File attachment in a message.
 */
export interface MessageAttachment {
  /** File name */
  fileName: string;

  /** Local file path (after download) */
  filePath: string;

  /** MIME type */
  mimeType?: string;

  /** File size in bytes */
  size?: number;
}

/**
 * Outgoing message content types.
 * - 'text': Text message
 * - 'card': Interactive card (platform-specific)
 * - 'file': File attachment
 * - 'done': Task completion signal (for REST sync mode)
 */
export type OutgoingContentType = 'text' | 'card' | 'file' | 'done';

/**
 * Outgoing message to be sent through a channel.
 */
export interface OutgoingMessage {
  /** Target chat/conversation ID */
  chatId: string;

  /** Content type */
  type: OutgoingContentType;

  /** Text content (for type 'text') */
  text?: string;

  /** Card structure (for type 'card', platform-specific JSON) */
  card?: Record<string, unknown>;

  /** File path (for type 'file') */
  filePath?: string;

  /** Optional description for logging */
  description?: string;

  /**
   * Reply parent message ID (om_...), possibly a trigger inside a topic.
   * The legacy threadId name does not mean Feishu's omt_... thread_id.
   */
  threadId?: string;

  /**
   * Explicit topic root message ID (om_...); verifies the parent and takes
   * precedence when that parent cannot be confirmed in this topic.
   */
  threadRootId?: string;

  /**
   * Mention targets for @mentioning users/bots in text messages.
   * When provided, the channel should use rich text format (e.g., Feishu post)
   * to include @mention tags. Issue #1742.
   */
  mentions?: Array<{ openId: string; name?: string }>;

  /**
   * Task/run that produced this message (#5788). Informational for delivery:
   * lets a channel bind a refused attachment's "completed, pending delivery"
   * record to the task that generated it, so a later query can name the run
   * that owes the peer an artifact.
   */
  taskId?: string;

  /** Task success status (for type 'done') */
  success?: boolean;

  /** Error message if task failed (for type 'done') */
  error?: string;
}

/**
 * Control command types.
 */
export type ControlCommandType =
  | 'reset'
  | 'restart'
  | 'stop'
  | 'status'
  | 'help'
  // Debug group command (Issue #2244: merged /show-debug & /clear-debug into /debug toggle)
  | 'debug'
  // Trigger mode control (Issue #511, renamed #2193)
  | 'trigger'
  // Project management commands (Issue #3335)
  | 'project'
  | 'agent'
  | 'steer'
  | 'goal'
  // One-click GitHub issue reporting of the chat's last failure (Issue #5400;
  // #5428: /feedback is the canonical and only entry — /issue was removed)
  | 'feedback';

/**
 * Typed data schema for each command type (Issue #3529).
 *
 * Commands with specific data needs define their schema here.
 * Commands without entries accept no data (`undefined`).
 */
export interface CommandDataMap {
  /** /help — explicit help or automatic-guidance preference */
  help: { mode?: string };
  /** /trigger — trigger mode toggle */
  trigger: { mode?: string };
  /** /project — project management */
  project: { subcommand: string; workingDir?: string };
  /** /reset — reset agent, optionally skip history loading (Issue #3696) */
  reset: { skipContext?: boolean };
  /**
   * /agent — inspect/select runtimes or switch one dimension orthogonally
   * (Issue #5255: backend/model). A `use <harness> [model]` switch is saved
   * for the chat and survives service restarts (#5476); dimension switches
   * are session-scoped until the next `use` or service restart.
   */
  agent: { subcommand: string; harness?: string; model?: string; value?: string };
  steer: { prompt?: string };
  /** Explicit Goal record commands; execution is a separate capability. */
  goal: { args?: string[] };
}

/**
 * Resolve the data type for a given command type.
 * Returns the mapped type if defined in CommandDataMap, otherwise undefined.
 */
export type CommandData<T extends ControlCommandType> =
  T extends keyof CommandDataMap ? CommandDataMap[T] : undefined;

/**
 * Control command from user to agent.
 *
 * Generic over the command type for compile-time data safety (Issue #3529).
 * - When T is a specific command type (e.g. `'project'`), `data` is typed accordingly.
 * - When T is omitted (dispatcher usage), `data` accepts `Record<string, unknown>`
 *   for backward compatibility with REST channel and generic dispatch.
 */
export interface ControlCommand<T extends ControlCommandType = ControlCommandType> {
  /** Command type */
  type: T;

  /** Target chat ID */
  chatId: string;

  /** Typed command data — shape depends on the command type */
  data?: [T] extends [never] ? never :
    T extends keyof CommandDataMap ? CommandDataMap[T] :
    Record<string, unknown>;


  /**
   * Thread root for topic-group commands (Issue #4587 part 3).
   *
   * When a `/reset` or `/stop` is typed inside a topic-group thread, the
   * command must address THAT thread's agent slot (`chatId::threadRoot`,
   * Issue #4587 part 2) rather than the chat-scoped one. Absent for p2p,
   * plain groups, and REST callers that don't supply it — those keep
   * addressing the chat-scoped agent, bit-identical to today.
   */
  threadRootId?: string;
  /** Inbound channel context, supplied by the channel rather than command arguments. */
  chatType?: ChatType;
  actorId?: string;
  /** Original inbound platform message, supplied by the channel rather than command arguments. */
  sourceMessageId?: string;
}

/**
 * Control response.
 */
export interface ControlResponse {
  /** Structured project context returned by /project info without changing sessions. */
  projectContext?: { workingDir: string; available: boolean };

  /** Whether the command was executed successfully */
  success: boolean;

  /** Response message or error */
  message?: string;

  /** Error details if failed */
  error?: string;
}

/**
 * Message handler function type.
 * Called when a new message is received from the channel.
 */
export type MessageHandler = (message: IncomingMessage) => Promise<void>;

/**
 * Control handler function type.
 * Called when a control command is received.
 */
export type ControlHandler = (command: ControlCommand) => Promise<ControlResponse>;

/**
 * Channel status.
 */
export type ChannelStatus = 'starting' | 'running' | 'stopping' | 'stopped' | 'error';

/**
 * Channel capabilities interface.
 * Describes what features a channel supports.
 * Used for capability-aware prompt generation (Issue #582).
 * Channel-send vocabulary describes CLI/API operations independently of SDK tool transports.
 */
export interface ChannelCapabilities {
  /** Whether the channel supports interactive cards */
  supportsCard: boolean;
  /** Whether the channel supports threaded replies */
  supportsThread: boolean;
  /** Whether the channel supports file attachments */
  supportsFile: boolean;
  /** Whether the channel supports markdown formatting */
  supportsMarkdown: boolean;
  /** Whether the channel supports @mentions */
  supportsMention: boolean;
  /** Whether the channel supports message updates */
  supportsUpdate: boolean;
  /**
   * Whether the channel supports streaming replies (incremental in-place
   * updates of a single message/card — Issue #4208 P2-a). Sibling to
   * `supportsUpdate`. Defaults to `false`; non-Feishu channels (REST, CLI,
   * WeChat) leave it false and ChatAgent degrades to `sendMessage`.
   */
  supportsStreaming: boolean;
  /**
   * Channel CLI send_* commands advertised to the agent. An explicit empty
   * list disables additional-delivery guidance; an omitted list derives from
   * format flags. This is capability metadata, not an authorization grant.
   */
  supportedChannelTools?: string[];
  /** Formats delivered as native playable videos by send_file, when available. */
  nativeVideoFormats?: string[];

  /**
   * Largest attachment (in bytes) this channel accepts before any platform
   * call; larger files fail with a local validation error carrying
   * `attachment_too_large` (never an opaque 500). Omitted = no channel-level
   * limit advertised (Issue #5788 ①).
   */
  maxAttachmentBytes?: number;
}

/**
 * Default capabilities for a basic channel.
 */
export const DEFAULT_CHANNEL_CAPABILITIES: ChannelCapabilities = {
  supportsCard: false,
  supportsThread: false,
  supportsFile: false,
  supportsMarkdown: true,
  supportsMention: false,
  supportsUpdate: false,
  supportsStreaming: false,
  supportedChannelTools: [],
};

/**
 * Issue #5788 ②: one entry of a channel's durable "completed, pending
 * delivery" ledger — an artifact that was generated for a peer but whose
 * platform send was refused. It is queryable so a caller can tell "not yet
 * delivered" apart from "delivered"; `delivered` only ever means the platform
 * accepted the send (phone receipt is unverifiable server-side).
 */
export interface ChannelPendingDelivery {
  id: string;
  /** Raw peer id — it already lives only in the account's owner-only state dir; callers echo it back to filter. */
  peer: string;
  filePath: string;
  sha256: string;
  fileName: string;
  kind: 'image' | 'video' | 'file';
  bytes: number;
  /** `platform_rejected` = explicit refusal; `send_failed` = other API error at send; `unknown` = non-API throw. */
  classification: 'platform_rejected' | 'send_failed' | 'unknown';
  apiCode?: number;
  diagnosticId?: string;
  /** Task/run that produced the artifact, when the caller knew it. */
  taskId?: string;
  createdAt: string;
  attempts: number;
  status: 'pending' | 'delivered' | 'exhausted' | 'stale';
  lastAttemptAt?: string;
  lastError?: string;
}

/**
 * Channel interface.
 *
 * All communication channels must implement this interface.
 * The DisclaudeService uses this interface to interact with channels.
 */
export interface IChannel {
  /**
   * Unique channel identifier.
   * Used for logging and debugging.
   */
  readonly id: string;

  /**
   * Channel name for display purposes.
   */
  readonly name: string;

  /**
   * Current channel status.
   */
  readonly status: ChannelStatus;

  /**
   * Register a handler for incoming messages.
   * Only one handler can be registered at a time.
   *
   * @param handler - Function to handle incoming messages
   */
  onMessage(handler: MessageHandler): void;

  /**
   * Register a handler for control commands.
   * Only one handler can be registered at a time.
   *
   * @param handler - Function to handle control commands
   */
  onControl(handler: ControlHandler): void;

  /**
   * Send a message through this channel.
   *
   * @param message - Message to send
   * @returns The platform message ID if available, void otherwise.
   *          Issue #1619: Return real messageId for action prompt matching.
   */
  sendMessage(message: OutgoingMessage): Promise<string | void>;
  requestAgentInput?(request: AgentInputRequest, context: AgentInputContext): Promise<void>;

  /** Best-effort reaction on a delivered platform message, not a stream handle. */
  addReaction?(messageId: string, emoji: string): Promise<boolean>;

  /**
   * Start the channel.
   * Should initialize connections, start listeners, etc.
   */
  start(): Promise<void>;

  /**
   * Stop the channel.
   * Should clean up resources, close connections, etc.
   */
  stop(): Promise<void>;

  /**
   * Check if the channel is healthy.
   * Used for health checks and monitoring.
   */
  isHealthy(): boolean;

  /**
   * Get the capabilities of this channel.
   * Used for capability-aware prompt generation.
   *
   * @returns Channel capabilities describing what features are supported
   */
  getCapabilities(): ChannelCapabilities;

  /**
   * Issue #5788 ②: query this channel's durable "completed, pending delivery"
   * ledger, optionally narrowed to one peer. Only channels that keep such a
   * ledger implement it; the REST/tool query surface treats its absence as
   * "this channel has no pending-delivery view" rather than "nothing pending".
   */
  listPendingDeliveries?(peer?: string): Promise<ChannelPendingDelivery[]>;

  /**
   * Check if this channel owns (can handle) a given chatId.
   * Used for channel ownership resolution after restart when chatIdChannelMap is empty.
   *
   * Each channel implementation knows how to identify its own chatIds:
   * - Feishu: chatId starts with "oc_" (group) or "ou_" (user)
   * - WeChat: chatId follows WeChat format conventions
   * - REST: chatId follows REST channel format
   *
   * @param chatId - Chat ID to check ownership for
   * @returns true if this channel can handle the given chatId
   *
   * Issue #3824: Channel ownership query for post-restart routing.
   */
  ownsChatId(chatId: string): boolean;

  // --------------------------------------------------------------------------
  // Streaming reply contract — Issue #4208 P2 (#4397 / #4400).
  // --------------------------------------------------------------------------
  // Optional provider-side counterparts of the ChatAgent streaming callbacks.
  // Only a channel that advertises `getCapabilities().supportsStreaming === true`
  // implements these; others leave them unset and ChatAgent degrades to
  // `sendMessage` (the reply is never lost). The ChatAgent-side gate reads
  // `supportsStreaming` per chat AND requires all three callbacks to be wired
  // before activating the StreamingReplyDriver (#4399).
  // --------------------------------------------------------------------------

  /**
   * Begin a streaming reply: create the in-place message/card to patch and
   * return a stream handle (e.g. card/message id), or `null` to signal
   * "degrade to sendMessage" for this turn. Throwing is equivalent to
   * returning `null` (the driver catches and degrades).
   *
   * Issue #4400: implemented on FeishuChannel behind `streamingCard`.
   *
   * @param chatId - Platform-specific chat identifier
   * @param parentMessageId - Optional parent message id for thread replies
   */
  startStreaming?(chatId: string, parentMessageId?: string): Promise<string | null>;

  /**
   * Patch the in-flight stream identified by `id` (returned by startStreaming)
   * with the latest accumulated `text` (replace-semantics — the full buffer is
   * passed each call; the platform applies the typewriter delta).
   */
  streamText?(id: string, text: string): Promise<void>;

  /**
   * Finalize (freeze) the in-flight stream identified by `id`. No further
   * streamText calls will be made for this id. Return the delivered message ID
   * when available; it may differ from the stream/card handle.
   */
  finalizeStreaming?(id: string): Promise<string | void>;
}

/**
 * Base configuration for all channels.
 */
export interface ChannelConfig {
  /** Channel identifier (optional, defaults to channel type) */
  id?: string;

  /** Enable/disable channel */
  enabled?: boolean;
}

/**
 * Channel factory function type.
 */
export type ChannelFactory<TConfig extends ChannelConfig = ChannelConfig> = (
  config: TConfig
) => IChannel;

/**
 * Channel Descriptor.
 *
 * Encapsulates channel type metadata, factory function, and default capabilities.
 * Used by ChannelRegistry for dynamic channel type registration and instantiation.
 *
 * @template TConfig - Channel configuration type (extends ChannelConfig)
 *
 * @example
 * ```typescript
 * const descriptor: ChannelDescriptor<RestChannelConfig> = {
 *   type: 'rest',
 *   name: 'REST API',
 *   factory: (config) => new RestChannel(config),
 *   defaultCapabilities: {
 *     supportsCard: true,
 *     supportsThread: false,
 *     supportsFile: false,
 *     supportsMarkdown: true,
 *     supportsMention: false,
 *     supportsUpdate: false,
 *     supportedChannelTools: ['send_text', 'send_card'],
 *   },
 * };
 * ```
 */
export interface ChannelDescriptor<TConfig extends ChannelConfig = ChannelConfig> {
  /** Unique channel type identifier (e.g. 'feishu', 'wechat', 'rest') */
  type: string;
  /** Human-readable display name */
  name: string;
  /** Factory function to create channel instance */
  factory: ChannelFactory<TConfig>;
  /** Default capabilities for this channel type */
  defaultCapabilities: ChannelCapabilities;
}

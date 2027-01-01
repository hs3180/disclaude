/**
 * Configuration type definitions for Disclaude core.
 *
 * This module defines the TypeScript interfaces for the configuration system,
 * which can be loaded from disclaude.config.yaml or environment variables.
 *
 * Channel-specific configurations (RestChannelConfig, FeishuChannelConfig, etc.)
 * are NOT included here - they are defined in the main project's config/types.ts.
 */

/**
 * Workspace configuration section.
 */
export interface WorkspaceConfig {
  /** Working directory for file operations */
  dir?: string;
  /** Maximum file size for operations (in bytes) */
  maxFileSize?: number;
}

/**
 * Codex backend governance caps (Issue #4634, S7).
 * Bounded so one busy chat / burst of chats cannot drain the shared
 * ChatGPT subscription or fork unbounded codex exec children.
 */
export interface CodexAgentGovernanceConfig {
  /** Codex process protocol. `exec` remains the compatibility default. */
  transport?: 'exec' | 'app-server';
  /** Max concurrently-alive codex sessions (queryStreams) per process. Default 3. */
  maxActiveSessions?: number;
  /** Max simultaneously-executing codex exec children. Default 2. */
  maxConcurrentRuns?: number;
  /**
   * Weekly-quota admission (#5607): `'observe'` (default) records and
   * reports the upstream rate-limit readings without gating; `'enforce'`
   * blocks NEW sessions while the quota usage progress exceeds the
   * weekly-window time progress (reset-time progress). Running turns,
   * resumed conversations and capacity-recovery retries are never gated;
   * a REAL usage-limit failure gates in both modes.
   */
  weeklyQuotaAdmission?: 'observe' | 'enforce';
  /** Conservative cooldown (ms) for a real limit hit without a parsable reset hint. Default 3600000. */
  weeklyLimitCooldownMs?: number;
}

/** Reasoning effort levels for runtimes that support effort control (generic config; currently matching the codex CLI catalog). */
export type ReasoningEffort =
  | 'minimal'
  | 'low'
  | 'medium'
  | 'high'
  | 'xhigh'
  | 'max'
  | 'ultra';

/**
 * mini-swe-agent execution settings (Issue #5006).
 *
 * The optional `miniswe` backend drives the open-source mini-swe-agent CLI
 * (LiteLLM / OpenAI-compatible model backends) as one headless subprocess per
 * turn. Endpoint, model and credentials belong to the bound
 * `llms.<name>.api` connection — never to this block.
 */
export interface MiniSweAgentConfig {
  /**
   * Executable name or absolute path. Default `mini`; the packaged
   * `mini-swe-agent` alias is probed as a fallback for default installs.
   */
  binary?: string;
  /**
   * Execution environment policy. Only `'local'` (subprocess in the managed
   * workspace cwd) is implemented; mini's docker / SWE-ReX environment
   * classes are explicitly out of scope and rejected at validation.
   */
  executionEnvironment?: 'local';
  /** Per-run wall-clock timeout in ms; 0 disables (default 0). */
  timeoutMs?: number;
}

/**
 * Google Antigravity CLI (`agy`) backend settings (Issue #5807).
 *
 * disclaude drives the real `agy` TUI through a pty and reads replies from
 * agy's own transcripts (headless `--input-format stream-json` is the
 * fallback). Google sign-in lives in an isolated per-account HOME that agy
 * owns (`disclaude harness login agy`); no API key or bound-LLM credential is
 * used by this backend.
 */
export interface AgyAgentConfig {
  /** Executable name or absolute path. Default: managed harness copy, then `agy` on PATH. */
  binary?: string;
  /** Isolated agy HOME (overrides DISCLAUDE_AGY_HOME). Default ~/.local/state/disclaude/agy/home. */
  home?: string;
  /** Driver transport: real TUI over pty (default auto), or headless stream-json fallback. */
  transport?: 'auto' | 'tui' | 'headless';
  /** agy agent mode flag: `auto` (default, policy a: agy's own tools enabled) or `default`. */
  mode?: 'auto' | 'default';
  /** Per-turn wall-clock timeout in ms (default 900000). */
  timeoutMs?: number;
  /** Turn idle timeout in ms before cancelling a silent turn (default 240000). */
  idleTimeoutMs?: number;
  /** Screen-untrustworthy fallback: how long a DONE transcript waits without READY before concluding (default 10000). */
  turnStallMs?: number;
  /** What to do when agy shows an approval prompt: ask via Feishu card (default), or allow/deny automatically. */
  approvalPolicy?: 'ask' | 'allow' | 'deny';
  /** Spare pre-started agy TUI instances (0..3, default 0; 0 disables background pre-warming). */
  spareCount?: number;
  /** Spare instance TTL in ms (default 600000). */
  spareTtlMs?: number;
  /** Maximum parked conversations kept for continuation (default 32). */
  maxParked?: number;
  /** Conversation retention in ms (default 86400000 = 24 h). */
  keepConversationMs?: number;
  /** Maximum conversations retained in the session store (default 32). */
  maxConversations?: number;
  /** Expose disclaude host tools to agy through the MCP bridge (default true). */
  mcpTools?: boolean;
  /**
   * Allow writing oversized replay history (>180 KB) directly into agy's
   * internal SQLite conversation store (default false; returns 413 instead).
   */
  seedOversizedReplay?: boolean;
}

/**
 * Claude's multi-agent model tiers (review 2026-11-06): the models that
 * pretend to be Claude Code's opus/sonnet/haiku slots. Every tier is
 * optional; an omitted tier falls back to the bound provider's
 * `defaultModel`, so configuring only the provider default points all three
 * tiers at that one model.
 */
export interface ClaudeModelMapping {
  /** Model serving the opus (heavyweight) tier. */
  opus?: string;
  /** Model serving the sonnet (default) tier. */
  sonnet?: string;
  /** Model serving the haiku (fast/background) tier. */
  haiku?: string;
}

export interface ClaudeAgentConfig {
  /**
   * Three-tier opus/sonnet/haiku model mapping, and the single source of the
   * capability-slot binding (Issue #5422): no separate `behavesAs` or raw
   * full-Claude-ID override configuration key exists — this
   * declaration is the only configuration source. Config completes the
   * declaration itself into the applied model mapping at config
   * time — every tier alias key maps to `modelMapping.<tier>`, an omitted
   * tier deriving from the provider `defaultModel` — so editing
   * `modelMapping` changes the applied Claude catalog identity everywhere at
   * once. Claude Code resolves each tier alias against its current catalog,
   * so the binding follows CLI upgrades instead of pinning a full ID.
   * Multi-slot gateway needs are expressed through these tiers; a stale
   * `behavesAs` or raw override key is a config error pointing here,
   * never a silent no-op.
   */
  modelMapping?: ClaudeModelMapping;
  /** Claude-specific environment, including ANTHROPIC_DEFAULT_{OPUS,SONNET,HAIKU}_MODEL. */
  env?: Record<string, string>;
}

export interface AgentConfig {
  /** Claude-only model and environment settings. */
  claude?: ClaudeAgentConfig;
  /** Agent runtime. */
  agentBackend?: 'claude' | 'pi' | 'codex' | 'dsh' | 'miniswe' | 'agy';
  /** DSH composition. Changes apply after service restart. Default: standard. */
  mode?: 'minimal' | 'standard';
  /** Optional isolated DSH home directory (overrides DSH_HOME). */
  dshHome?: string;
  /**
   * Codex exec sandbox level override (Issue #4631, S4 of #4627).
   * Only meaningful when `agentBackend: 'codex'`. Unset → the normal
   * workspace-write policy. An explicit value wins over that default, but the
   * explicit fullAccess setting takes precedence over it.
   */
  codexSandbox?: 'read-only' | 'workspace-write' | 'danger-full-access';
  /** Explicit opt-in to unrestricted execution for the active agent backend. */
  fullAccess?: boolean;
  /** Whether Codex workspace-write may make outbound network requests. */
  codexNetworkAccess?: boolean;
  /**
   * Codex backend concurrency governance (Issue #4634, S7). Only meaningful
   * with `agentBackend: 'codex'`; caps are per process.
   */
  codex?: CodexAgentGovernanceConfig;
  /**
   * mini-swe-agent execution settings (Issue #5006). Only meaningful with
   * `agentBackend: 'miniswe'`; endpoint/model/credentials stay on the bound
   * `llms.<name>.api` connection.
   */
  miniswe?: MiniSweAgentConfig;
  /**
   * Google Antigravity CLI (`agy`) backend settings (Issue #5807). Only
   * meaningful with `agentBackend: 'agy'`; Google sign-in and quota belong to
   * agy's isolated HOME (`disclaude harness login agy`), never to `llms.*.api`.
   */
  agy?: AgyAgentConfig;
  /** Permission mode for SDK */
  permissionMode?: 'default' | 'bypassPermissions';
  /** Maximum concurrent tasks */
  maxConcurrentTasks?: number;
  /**
   * Enable Claude Code Agent Teams mode.
   * When enabled, passes teammateMode='in-process' to the SDK via Settings.
   * This allows the agent to spawn and coordinate multiple teammate sessions.
   * @see https://code.claude.com/docs/en/agent-teams
   */
  enableAgentTeams?: boolean;
  /**
   * Claude leaves the SDK policy untouched when absent. 'auto' explicitly
   * opts into bound-provider model metadata discovery. A positive number sets
   * a token trigger; 0 disables automatic compaction. DSH resolves its own policy.
   */
  autoCompactWindow?: number | 'auto';
  /**
   * Issue #5762 (T-120): narration-silent progress heartbeat brief (#5654).
   * `detail`: `'labels'` (default) — recent model-authored tool labels plus
   * the tool mix; `'tools'` — tool mix only; `'off'` — counts only, the
   * pre-#5762 text. Labels are description-grade fields only (never command
   * bodies, file contents, URLs or environment values).
   */
  progressHeartbeat?: { detail?: 'off' | 'tools' | 'labels' };
  /**
   * SDK HTTP request timeout in milliseconds.
   * Sets the ANTHROPIC_TIMEOUT environment variable for the SDK subprocess,
   * preventing infinite hangs when the TCP connection to the API proxy stalls.
   * Default: 300000 (5 minutes). Set to 0 to disable.
   * @see Issue #2992
   */
  sdkTimeoutMs?: number;
}

/** Supported LLM wire formats, independent of model vendor. */
export type ApiProtocol = 'anthropic' | 'openai';

/**
 * How a named LLM is accessed (Issue #5338 / T-097).
 *
 * - `'chatgpt'` — the Codex-managed ChatGPT login (one-time interactive
 *   `codex login`) and its subscription quota. No API key or endpoint; the
 *   `api` block must be absent. Only the `codex` runtime can use it, because
 *   only the Codex CLI holds that login state.
 * - `'api'` — a compatible API connection described by the `api` block
 *   (protocol, endpoint, credential reference). Any runtime that speaks the
 *   configured protocol can bind it, `codex` included.
 *
 * This is a disclaude configuration key on `llms.<name>`; it intentionally
 * shares no name with the upstream Codex CLI `model_provider` /
 * `model_providers.<id>` config surface (see docs/agent-configuration.md).
 */
export type LlmAccessVia = 'chatgpt' | 'api';

/** An LLM provider connection with an optional default model. */
export interface LlmConfig {
  /**
   * Access method declaration (Issue #5338). `'chatgpt'` forbids the `api`
   * block and requires the binding runtime to be `codex`; `'api'` requires
   * the `api` block. When omitted, the presence of the `api` block decides
   * (`api` block → api access; none → the Codex ChatGPT login for a `codex`
   * runtime). A missing credential is never inferred as `chatgpt`.
   */
  via?: LlmAccessVia;
  /**
   * Default model for this provider. Agents bound to the provider can use
   * ANY model it serves; this key only pins the default used when nothing
   * more specific selects one. Optional — omit it to keep each bound
   * runtime's native selection.
   */
  defaultModel?: string;
  /**
   * Optional default reasoning effort for this provider's models. It is a
   * provider-level default, not a harness setting: runtimes that cannot
   * apply an effort ignore it. Omission keeps the model's own default.
   */
  reasoningEffort?: ReasoningEffort;
  /** Maximum live host sessions sharing this LLM, across named agents. */
  maxConcurrentSessions?: number;
  api?: {
    protocol: ApiProtocol;
    baseUrl?: string;
    /** Explicit environment reference: $VARIABLE or ${VARIABLE}. */
    apiKey?: string;
  };
  /** Provider-level native runtime settings. Claude model names belong in agent.claude. */
  env?: Record<string, string>;
}

/** A runtime keyed by its backend name, bound to exactly one named LLM. */
export interface AgentDefinition extends Omit<AgentConfig, 'agentBackend'> {
  llm: string;
  /**
   * Optional per-runtime model pin (r4 review 5948908832): outranks the bound
   * provider's defaultModel; when omitted the resolution falls back to
   * llms.<llm>.defaultModel.
   */
  model?: string;
  default?: boolean;
}

/** Internal resolved preset shared by validation and agent construction. */
export interface AgentRuntime extends AgentConfig {
  agentBackend: NonNullable<AgentConfig['agentBackend']>;
  /**
   * Resolved access method of the bound llms entry (Issue #5338). Always set
   * by resolveConfiguredAgents; hand-built presets may omit it and default
   * to the legacy chatgpt-only shape.
   */
  llmVia?: LlmAccessVia;
  model: string;
  apiKey: string;
  apiProtocol?: ApiProtocol;
  apiBaseUrl?: string;
  env?: Record<string, string>;
  credentialEnvKeys?: string[];
  /** Internal preflight errors for selected-only native environment references. */
  missingEnvReferences?: string[];
  default?: boolean;
  llm: string;
  reasoningEffort?: ReasoningEffort;
  maxConcurrentSessions?: number;
  /** Compiled three-tier `modelMapping` (Issue #5422): the agent's `claude.modelMapping` declaration completed at config time, omitted tiers deriving from the provider `defaultModel`; applied by Claude runtimes only. */
  modelMapping?: Record<string, string>;
}
export type AgentRuntimes = Record<string, AgentRuntime>;

/**
 * A user-declared channel: a `channels.<name>` entry carrying an explicit
 * `type` marker (e.g. `type: feishu`). The map key is the channel's stable
 * name and identity; type-specific fields (credentials, `agent`, …) sit next
 * to `type` and are validated per channel type.
 *
 * Legacy type sections (`channels.feishu`, `channels.rest`, …) carry no
 * `type` field and keep their original meaning (#5254 review rework).
 */
export type ChannelDeclarationConfig = ConfigChannelConfig & { type: string };

/**
 * Feishu/Lark platform configuration section.
 */
export interface FeishuConfig {
  /** Public application ID: literal or whole $VARIABLE / ${VARIABLE} reference. */
  appId?: string;
  /** Secret: whole $VARIABLE / ${VARIABLE} reference to the external service environment. */
  appSecret?: string;
  /** CLI chat ID for testing */
  cliChatId?: string;
  /**
   * Enable native streaming replies (Card Kit typewriter + breathing cursor).
   * Issue #4400 / #4208: gray-rollout flag. Default `false` — when off, the
   * Feishu channel reports `supportsStreaming: false` and the ChatAgent uses
   * the traditional `sendMessage` path (unchanged). When on, the channel
   * exposes the startStreaming/streamText/finalizeStreaming callbacks (Card
   * Kit two-step flow) which the ChatAgent's StreamingReplyDriver drives.
   *
   * Issue #4510 (part 2, 2026-08-16 revision): the p2p-first gray rollout is
   * built-in, not a config option — `true` means streaming in single chats
   * only; group/topic conversations always keep today's per-chunk
   * `sendMessage` path bit-identical (the ChatAgent gate checks chatType
   * directly). No scope enum exists; a future group rollout changes the
   * agent-side gate condition, not the config schema.
   */
  streamingCard?: boolean;
  /** Message deduplication settings */
  deduplication?: {
    /** Maximum number of message IDs to track */
    maxIds?: number;
    /** Maximum message age in milliseconds */
    maxAgeMs?: number;
  };
  /**
   * Topic group notification settings.
   * When enabled, ALL topic group text messages trigger a notification event
   * (TopicGroupMessageEvent) for real-time push to connected clients.
   * Notifications fire independently of trigger_mode — they are not limited
   * to messages where the bot is @mentioned.
   *
   * Disabled by default (opt-in).
   *
   * @example
   * ```yaml
   * feishu:
   *   topicNotify:
   *     enabled: true
   * ```
   *
   * Issue #4031: Topic group message push notification.
   */
  topicNotify?: {
    /** Enable/disable topic group message notifications (default: false) */
    enabled: boolean;
  };
}

/**
 * Ruliu reply mode.
 * Controls how the bot responds to messages.
 */
export type RuliuReplyMode =
  | 'ignore' // Discard messages
  | 'record' // Only record, no reply
  | 'mention-only' // Reply only when @mentioned
  | 'mention-and-watch' // @ + watch list + follow-up window (default)
  | 'proactive'; // Proactive participation

/**
 * Ruliu (如流) platform configuration section.
 * Baidu's enterprise instant messaging platform integration.
 * @see Issue #725
 */
export interface RuliuConfig {
  /** Enable/disable Ruliu integration */
  enabled?: boolean;
  /** API host (e.g., https://apiin.im.baidu.com) */
  apiHost?: string;
  /** Secret reference ($VARIABLE / ${VARIABLE}) to the Ruliu verification token. */
  checkToken?: string;
  /** Secret reference to the Base64 message encryption key. */
  encodingAESKey?: string;
  /** Public application key: literal or full environment reference. */
  appKey?: string;
  /** Secret reference to the Ruliu application secret. */
  appSecret?: string;
  /** Robot name for @mention detection */
  robotName?: string;
  /** Reply mode (default: mention-and-watch) */
  replyMode?: RuliuReplyMode;
  /** Enable follow-up mode */
  followUp?: boolean;
  /** Follow-up window in seconds */
  followUpWindow?: number;
  /** Users to watch for mentions */
  watchMentions?: string[];
  /** Webhook path for receiving messages */
  webhookPath?: string;
}

/**
 * Logging configuration section.
 */
export interface LoggingConfig {
  /** Log level (trace, debug, info, warn, error, fatal) */
  level?: string;
  /** Log file path */
  file?: string;
  /** Enable pretty printing in console */
  pretty?: boolean;
  /** Enable log rotation */
  rotate?: boolean;
  /** Enable SDK debug logging and capture subprocess stderr */
  sdkDebug?: boolean;
}

/**
 * Tools configuration section.
 */
export interface ToolsConfig {
  /** List of enabled tools (empty = all enabled) */
  enabled?: string[];
  /** List of disabled tools */
  disabled?: string[];
}

/**
 * Trigger mode for group chat message handling.
 * Issue #2291: Upgraded from boolean to enum for extensibility.
 * Issue #3345: Added 'auto' mode for intelligent group size detection.
 *
 * - `'mention'`: Bot only responds to @mentions
 * - `'always'`: Bot responds to all messages
 * - `'auto'`: Bot responds to all messages when group has ≤2 members (bot + 1 user),
 *   otherwise only responds to @mentions. This is the default for group chats.
 *
 * Future extensions may include `'regex'`, `'schedule'`, etc.
 */
export type TriggerMode = 'mention' | 'always' | 'auto';

/**
 * Filter reason types for message filtering.
 * @see Issue #597
 */
export type FilterReason =
  | 'missing_fields'
  | 'parse_failure'
  | 'duplicate'
  | 'bot'
  | 'old'
  | 'self_sent'
  | 'unsupported'
  | 'empty'
  | 'trigger_mode';

/**
 * Debug configuration for filtered message forwarding.
 * @see Issue #597
 */
export interface DebugConfig {
  /** Enable filtered message forwarding */
  enabled?: boolean;
  /** Chat ID to forward filtered messages to */
  filterForwardChatId?: string;
  /** Filter reasons to include in forwarding (empty = all) */
  includeReasons?: FilterReason[];
}

/**
 * Messaging routing configuration section.
 *
 * Controls how messages are routed between admin and user chats.
 * @see Issue #266
 */
export interface MessagingConfig {
  /** Admin chat configuration */
  admin?: {
    /** Admin chat ID (receives all messages including progress/debug) */
    chatId?: string;
    /** Enable/disable admin chat routing */
    enabled?: boolean;
  };
  /** Message routing configuration */
  routing?: {
    /** Message levels visible to users (debug, progress, info, notice, important, error, result) */
    userLevels?: string[];
    /** Task lifecycle message visibility */
    taskLifecycle?: {
      /** Show task start message */
      showStart?: boolean;
      /** Show progress messages */
      showProgress?: boolean;
      /** Show task complete message */
      showComplete?: boolean;
    };
    /** Error handling options */
    errors?: {
      /** Show stack traces to users */
      showStack?: boolean;
      /** Who can see detailed errors: 'admin' | 'all' */
      showDetails?: 'admin' | 'all';
    };
  };
  /** Debug configuration for filtered message forwarding */
  debug?: DebugConfig;
}

/**
 * Session restoration configuration (Issue #1213).
 * Controls how chat history is loaded when agent starts or resets.
 */
export interface SessionRestoreConfig {
  /** Number of days to look back for chat history (default: 7) */
  historyDays?: number;
  /** Maximum characters for restored session context (default: 4000) */
  maxContextLength?: number;
  /** Session timeout configuration (Issue #1313) */
  sessionTimeout?: SessionTimeoutConfig;
}

/**
 * Session timeout configuration (Issue #1313).
 * Controls automatic cleanup of idle sessions to release resources.
 */
export interface SessionTimeoutConfig {
  /** Enable session timeout management (default: false) */
  enabled?: boolean;
  /** Minutes of inactivity before session is closed (default: 30) */
  idleMinutes?: number;
  /** Maximum concurrent sessions allowed (default: 100) */
  maxSessions?: number;
  /** Interval in minutes between timeout checks (default: 5) */
  checkIntervalMinutes?: number;
}

/**
 * GitHub issue feedback configuration (Issue #5400).
 * Target repository + GitHub App credentials for one-click issue reporting.
 * The private key is a secret and must reference the service environment
 * (`privateKey: $GITHUB_APP_PRIVATE_KEY` holding the PEM, `\n`-escaped or literal).
 */
export interface GitHubFeedbackConfig {
  /** `owner/name` repository issues are filed to, e.g. `hs3180/disclaude`. */
  repository?: string;
  /** GitHub App numeric ID (public identifier). */
  appId?: string;
  /** Installation numeric ID the App is installed under. */
  installationId?: string;
  /** Whole `$VARIABLE` reference to the App PEM private key. */
  privateKey?: string;
}

/**
 * Main configuration interface (core).
 *
 * This represents the structure of disclaude.config.yaml WITHOUT channel-specific config.
 * Channel configurations are added in the main project's extended DisclaudeConfig.
 *
 * All fields are optional - environment variables take precedence.
 */
export interface DisclaudeConfig {
  /** Workspace settings */
  workspace?: WorkspaceConfig;
  /** Named runtimes and their LLM bindings. */
  agents?: Record<string, AgentDefinition>;
  /**
   * Default harness binding for chats that declare no runtime (r4 review
   * 5948908832): names a configured `agents` key.
   */
  defaultHarness?: string;
  /** Named models and API connections. */
  llms?: Record<string, LlmConfig>;
  /** Channel settings. */
  channels?: ChannelsConfig;
  /** Logging settings */
  logging?: LoggingConfig;
  /** Tool configuration */
  tools?: ToolsConfig;
  /** Message routing configuration */
  messaging?: MessagingConfig;
  /** GitHub issue feedback settings (Issue #5400) */
  github?: GitHubFeedbackConfig;
  /** Session restoration configuration (Issue #1213) */
  sessionRestore?: SessionRestoreConfig;
  /** Global environment variables applied to all agent processes */
  env?: Record<string, string>;
  /**
   * Project template configuration overrides (Issue #2227).
   *
   * Extends or overrides auto-discovered templates with display metadata.
   * Uses the same `ProjectTemplatesConfig` type from the project module
   * to avoid type duplication.
   *
   * ```yaml
   * projectTemplates:
   *   research:
   *     displayName: "研究模式"
   *     description: "专注研究的独立空间"
   * ```
   */
  projectTemplates?: Record<string, { displayName?: string; description?: string }>;
}

/**
 * Configuration file metadata.
 */
export interface ConfigFileInfo {
  /** Path to the config file */
  path: string;
  /** Whether the file exists */
  exists: boolean;
}

/**
 * Loaded configuration with metadata.
 */
export interface LoadedConfig extends DisclaudeConfig {
  /** Source file path */
  _source?: string;
  /** Whether config was loaded from file */
  _fromFile: boolean;
}

/**
 * Configuration validation error.
 */
export interface ConfigValidationError {
  /** Field path that failed validation (e.g., 'llms.chat.defaultModel') */
  field: string;
  /** Human-readable error message */
  message: string;
}

/**
 * Base channel configuration interface.
 * Extended by specific channel implementations in main project.
 */
export interface ConfigChannelConfig {
  /** Enable/disable channel */
  enabled?: boolean;
  [key: string]: unknown;
}

/**
 * Channels configuration section.
 *
 * Two entry kinds share this map:
 * - **Named channel declarations** — `channels.<name>: { type: feishu, … }`.
 *   The key is the channel's stable name; several declarations may share one
 *   type. Reserved for future expansion beyond static YAML (see
 *   `config/channel-declarations.ts` for the declaration seam).
 * - **Legacy type sections** — `channels.feishu`, `channels.rest`,
 *   `channels.ruliu`, `channels.wechat` without a `type` field configure one
 *   instance per type and keep their original shape.
 */
export interface ChannelsConfig {
  rest?: ConfigChannelConfig & { authToken?: string };
  feishu?: ConfigChannelConfig & FeishuConfig;
  ruliu?: ConfigChannelConfig & RuliuConfig;
  [channelName: string]: ConfigChannelConfig | ChannelDeclarationConfig | undefined;
}

/**
 * Extended Disclaude config with channel support.
 */
export interface DisclaudeConfigWithChannels extends DisclaudeConfig {
  /** Channels configuration */
  channels?: ChannelsConfig;
}

/**
 * Agent Type Definitions - Unified interfaces for Agent classification.
 *
 * This module defines the core interfaces for the Agent architecture (Issue #1501):
 *
 * Simplified Architecture (ChatAgent-only):
 * - ChatAgent is the single Agent implementation in code
 * - Subagent functionality is defined via .md files in .claude/agents/
 * - Managed by Claude Code's native subagent mechanism (Issue #1410)
 *
 * Key Design Principles (Issue #1501):
 * 1. **ChatAgent as the only Agent implementation** - Single code-level Agent type
 * 2. **SkillAgent removed** - Skills handled via ChatAgent or .md-defined subagents
 * 3. **Subagent via .md files** - Defined in .claude/agents/, managed by Claude Code
 *
 * @module agents/types
 */

import type { ApiProtocol, AgentConfig as AgentSettings, LlmAccessVia } from '../config/types.js';
import type { AgentMessage } from '../types/index.js';
import type { UserMessageParams } from '../messaging/message-router.js';

// ============================================================================
// Disposable Interface (Issue #328)
// ============================================================================

/**
 * Disposable - Interface for resource cleanup.
 *
 * All agents should implement this interface to ensure proper resource release.
 * The dispose() method is called when the agent is no longer needed.
 *
 * @example
 * ```typescript
 * const agent = new ChatAgent(config);
 * try {
 *   await agent.start();
 *   // use agent...
 * } finally {
 *   agent.dispose();
 * }
 * ```
 */
export interface Disposable {
  /**
   * Dispose of resources held by this agent.
   *
   * This method should:
   * - Release all held resources
   * - Close any open connections
   * - Clear any cached data
   * - Be idempotent (safe to call multiple times)
   */
  dispose(): void;
}

// ============================================================================
// User Input Types
// ============================================================================

/**
 * User input for agent processing.
 */
export interface UserInput {
  /** User role */
  role: 'user';
  /** Message content */
  content: string;
  /** Optional metadata */
  metadata?: {
    /** Chat ID for context */
    chatId?: string;
    /** Parent message ID for thread replies */
    parentMessageId?: string;
    /** File references attached to the message */
    fileRefs?: Array<{
      name: string;
      path: string;
      type: string;
    }>;
  };
}

// ============================================================================
// ChatAgent Interface (Issue #1501: Only remaining Agent type)
// ============================================================================

/**
 * ChatAgent - Continuous conversation agent with streaming input/output.
 *
 * This is the **only** agent interface in the simplified architecture (Issue #1501).
 * ChatAgent implements this interface and serves as the universal agent for all scenarios:
 * - Long-lived conversation (via handleInput + processMessage)
 * - One-shot task execution (via processMessage + taskComplete) - replaces former SkillAgent/Subagent
 * - Scheduled tasks (via AgentFactory.createAgent())
 *
 * @example
 * ```typescript
 * const chatAgent: ChatAgent = new ChatAgent(config);
 * await chatAgent.start();
 *
 * // Process user messages
 * for await (const response of chatAgent.handleInput(userInputStream)) {
 *   console.log(response.content);
 * }
 *
 * // Reset session when done
 * chatAgent.reset();
 *
 * // Dispose when agent is no longer needed
 * chatAgent.dispose();
 * ```
 */
export interface ChatAgent extends Disposable {
  /** Agent type identifier */
  readonly type: 'chat';

  /** Agent name for logging */
  readonly name: string;

  /**
   * Start the agent session.
   * Called once before processing any messages.
   */
  start(): Promise<void>;

  /**
   * Handle streaming user input and yield responses.
   *
   * @param input - AsyncGenerator yielding user messages
   * @yields AgentMessage responses
   */
  handleInput(input: AsyncGenerator<UserInput>): AsyncGenerator<AgentMessage>;

  /**
   * Process a message from a user.
   *
   * Issue #3779: Converted to options object for type safety.
   */
  processMessage(params: UserMessageParams): Promise<void>;

  /**
   * Promise that resolves when the current task completes.
   *
   * Set when a session is started (via processMessage or startAgentLoop).
   * Resolves when the SDK returns a `result` message or the session ends.
   * Rejects if an error occurs during processing.
   *
   * Consumers (e.g., ScheduleExecutor) can use this to await task completion
   * after calling processMessage().
   *
   * Undefined if no session has been started yet.
   */
  readonly taskComplete?: Promise<void>;

  /**
   * Promise that resolves when the current turn (single message → result) completes.
   *
   * Unlike `taskComplete` (which only resolves in once-mode), `turnComplete` works
   * in both persistent and once-mode. It is set each time `processMessage()` pushes
   * a message and resolves when the SDK returns a `result` for that turn.
   *
   * Consumers (e.g., AgentPoolMessageHandler with waitForCompletion) can use this to
   * await a single agent turn in persistent pool agents (Issue #4063).
   *
   * Undefined if no message has been processed yet or the turn already completed.
   */
  readonly turnComplete?: Promise<void>;

  /**
   * Execute a one-shot query that completes after a single SDK turn.
   *
   * Unlike processMessage() which is non-blocking, runOnce() enables once-mode
   * internally, ensuring the channel closes after the first `result` message
   * and the returned Promise resolves when the task is complete.
   *
   * Issue #3369: This is the correct entry point for scheduled task execution,
   * replacing the broken processMessage() + await taskComplete pattern.
   *
   * @param chatId - Chat/conversation ID (must match bound chatId)
   * @param text - Message text
   * @param messageId - Optional unique message identifier
   * @param senderOpenId - Optional sender's open_id for @ mentions
   */
  runOnce(chatId: string, text: string, messageId?: string, senderOpenId?: string): Promise<void>;

  /**
   * Reset the agent session.
   * Clears conversation history and state.
   *
   * @param chatId - Optional chat ID to reset specific session
   * @param keepContext - If true, reloads history context after reset (default: false)
   */
  reset(chatId?: string, keepContext?: boolean): void;

  /**
   * Stop the current query without resetting the session.
   * Issue #1349: /stop command
   *
   * Unlike reset(), this only interrupts the current streaming response
   * while preserving the session state and conversation context.
   *
   * @param chatId - Optional chat ID to stop specific session
   * @returns true if a query was stopped, false if no active query
   */
  stop(chatId?: string): boolean;

  /**
   * Update the callbacks used for routing responses.
   *
   * Issue #3776: Called when an existing agent receives a message from
   * a different channel. Ensures responses route to the correct channel
   * when multiple channels share the same chatId.
   *
   * When the agent is actively processing, the update may be deferred
   * until the current query completes to prevent mid-query routing issues.
   *
   * @param callbacks - New callbacks matching the current channel
   * @returns true if applied immediately, false if deferred
   */
  updateCallbacks(callbacks: {
    sendMessage: (chatId: string, text: string, parentMessageId?: string) => Promise<void>;
    sendCard: (chatId: string, card: Record<string, unknown>, description?: string, parentMessageId?: string) => Promise<void>;
    sendFile: (chatId: string, filePath: string) => Promise<void>;
    onDone?: (chatId: string, parentMessageId?: string) => Promise<void>;
  }): boolean;
}

// ============================================================================
// Agent Type Guards
// ============================================================================

/**
 * Type guard to check if an agent is a ChatAgent.
 */
export function isChatAgent(agent: unknown): agent is ChatAgent {
  return (
    typeof agent === 'object' &&
    agent !== null &&
    'type' in agent &&
    (agent as { type: string }).type === 'chat'
  );
}

/**
 * Type guard to check if an object is Disposable.
 */
export function isDisposable(obj: unknown): obj is Disposable {
  return (
    typeof obj === 'object' &&
    obj !== null &&
    'dispose' in obj &&
    typeof (obj as { dispose: unknown }).dispose === 'function'
  );
}

// ============================================================================
// Agent Configuration Types (Issue #327)
// ============================================================================

/**
 * Base configuration for all agents.
 *
 * This is the unified configuration interface that all agents use.
 * It consolidates previously scattered configuration fields.
 *
 * @example
 * ```typescript
 * const config: BaseAgentConfig = {
 *   apiKey: 'sk-...',
 *   model: 'claude-3-5-sonnet-20241022',
 *   apiProtocol: 'anthropic',
 * };
 * ```
 */
export interface BaseAgentConfig {
  /** API key for authentication */
  apiKey: string;
  /** Model identifier */
  model: string;
  /** Bound LLM identity and its native model settings. */
  llm?: string;
  reasoningEffort?: string;
  maxConcurrentSessions?: number;
  /** Compiled three-tier `modelMapping` (Issue #5422): the agent's `claude.modelMapping` declaration completed at config time, omitted tiers deriving from the provider `defaultModel`; applied by Claude runtimes only. */
  modelMapping?: Record<string, string>;
  /** API wire format of the selected LLM. */
  apiProtocol?: ApiProtocol;
  /** Access method of the selected LLM: Codex ChatGPT login vs API (Issue #5338). */
  llmVia?: LlmAccessVia;
  env?: Record<string, string>;
  credentialEnvKeys?: string[];
  settings?: AgentSettings;
  /** Issue #5762 (T-120): detail level of the progress-heartbeat brief; unset → 'labels'. */
  progressHeartbeatDetail?: 'off' | 'tools' | 'labels';
  /** Optional API base URL for a compatible endpoint */
  apiBaseUrl?: string;
  /** Permission mode for tool execution */
  permissionMode?: 'default' | 'bypassPermissions';
  /** Agent SDK runtime. Omitted to preserve the process default. */
  agentBackend?: 'claude' | 'pi' | 'codex' | 'dsh' | 'miniswe' | 'agy';
}

/**
 * Configuration for the ChatAgent implementation.
 *
 * Extends BaseAgentConfig with platform-specific callbacks
 * for streaming conversation support.
 *
 * @example
 * ```typescript
 * const config: ChatAgentConfig = {
 *   apiKey: 'sk-...',
 *   model: 'claude-3-5-sonnet-20241022',
 *   apiProtocol: 'anthropic',
 *   callbacks: {
 *     sendMessage: async (chatId, text) => { ... },
 *     sendCard: async (chatId, card) => { ... },
 *     sendFile: async (chatId, filePath) => { ... },
 *   },
 * };
 * ```
 */
export interface ChatAgentConfig extends BaseAgentConfig {
  /**
   * Callback functions for platform-specific operations.
   */
  callbacks: {
    /** Send a text message */
    sendMessage: (chatId: string, text: string, parentMessageId?: string) => Promise<void>;
    /** Send an interactive card */
    sendCard: (chatId: string, card: Record<string, unknown>, description?: string, parentMessageId?: string) => Promise<void>;
    /** Send a file */
    sendFile: (chatId: string, filePath: string) => Promise<void>;
    /** Called when query completes */
    onDone?: (chatId: string, parentMessageId?: string) => Promise<void>;
  };
}

// ============================================================================
// Agent Factory Types
// ============================================================================

/**
 * Configuration for creating agents.
 * @deprecated Use BaseAgentConfig or ChatAgentConfig instead.
 */
export interface AgentConfig {
  /** API key for authentication */
  apiKey: string;
  /** Model identifier */
  model: string;
  /** Optional API base URL */
  apiBaseUrl?: string;
  /** Permission mode for tool execution */
  permissionMode?: 'default' | 'bypassPermissions';
}

// ============================================================================
// Runtime Context Interface (Issue #1040)
// ============================================================================

/**
 * Runtime context interface for dependency injection.
 *
 * Main package implements this interface and injects it into core
 * to decouple agents from platform-specific dependencies.
 *
 * @example
 * ```typescript
 * // In main package (src/cli-entry.ts)
 * import { setRuntimeContext } from '@disclaude/core';
 *
 * setRuntimeContext({
 *   getWorkspaceDir: () => Config.getWorkspaceDir(),
 *   getAgentConfig: () => Config.getAgentConfig(),
 *   getLoggingConfig: () => Config.getLoggingConfig(),
 *   getGlobalEnv: () => Config.getGlobalEnv(),
 *   isAgentTeamsEnabled: () => Config.isAgentTeamsEnabled(),
 * });
 * ```
 */
export interface AgentRuntimeContext {
  // Config-related methods
  /** Get the workspace directory path */
  getWorkspaceDir(): string;
  /** Get agent configuration (API key, model, provider) */
  getAgentConfig(): BaseAgentConfig;
  /** Get logging configuration */
  getLoggingConfig(): { sdkDebug: boolean };
  /** Get global environment variables */
  getGlobalEnv(): Record<string, string>;
  /** Check if Agent Teams mode is enabled */
  isAgentTeamsEnabled(): boolean;

  // Platform adapters (optional - only needed for ChatAgent)
  /** Send a text message to a chat */
  sendMessage?(chatId: string, text: string, parentMessageId?: string): Promise<void>;
  /** Send an interactive card to a chat */
  sendCard?(chatId: string, card: Record<string, unknown>, description?: string, parentMessageId?: string): Promise<void>;
  /** Send a file to a chat */
  sendFile?(chatId: string, filePath: string): Promise<void>;
}

// Global runtime context (set by main package)
let globalRuntimeContext: AgentRuntimeContext | null = null;

/**
 * Set the runtime context for agents.
 * Must be called by main package before using any agents.
 *
 * @param ctx - Runtime context implementation
 */
export function setRuntimeContext(ctx: AgentRuntimeContext): void {
  globalRuntimeContext = ctx;
}

/**
 * Get the runtime context.
 * Throws if context is not set.
 *
 * @returns The runtime context
 * @throws Error if context not set
 */
export function getRuntimeContext(): AgentRuntimeContext {
  if (!globalRuntimeContext) {
    throw new Error('Runtime context not set. Call setRuntimeContext() first.');
  }
  return globalRuntimeContext;
}

/**
 * Check if runtime context is set.
 * Useful for conditional behavior during migration.
 *
 * @returns true if context is set
 */
export function hasRuntimeContext(): boolean {
  return globalRuntimeContext !== null;
}

/**
 * Clear the runtime context (for testing).
 */
export function clearRuntimeContext(): void {
  globalRuntimeContext = null;
}

// ============================================================================
// Agent Factory Types (Issue #2941: Simplified to ChatAgent-only)
// ============================================================================

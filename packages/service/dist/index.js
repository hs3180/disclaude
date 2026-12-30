/**
 * @disclaude/service
 *
 * disclaude service process for disclaude.
 *
 * This package contains:
 * - Channels (Feishu, REST, Ruliu)
 * - DisclaudeService implementation
 * - Platform adapters
 * - REST API server
 * - Agent factory and ChatAgent (Issue #2717)
 *
 * @see Issue #1040 - Separate disclaude service code to @disclaude/service
 * @see Issue #2717 - Remove Worker Node design
 */
// Re-export constants and utilities from @disclaude/core
export { DEFAULT_CHANNEL_CAPABILITIES, createLogger } from "../../core/dist/index.js";
// Channel base class
export { BaseChannel } from "../../core/dist/index.js";
// Note: ChannelManager is now internal to DisclaudeService (Issue #1594).
// Access it via service.getChannelManager() instead of direct import.
// Platform adapters (Issue #1040)
export { 
// Welcome service
WelcomeService, initWelcomeService, getWelcomeService, resetWelcomeService, 
// Feishu client factory
createFeishuClient, 
// Interaction manager
InteractionManager, 
// Card builders
buildTextContent, buildPostContent, buildSimplePostContent, buildButton, buildMenu, buildDiv, buildMarkdown, buildDivider, buildActionGroup, buildNote, buildColumnSet, buildCard, buildConfirmCard, buildSelectionCard, extractCardTextContent, extractFullCardContent, } from './platforms/index.js';
// Services (Issue #1040)
export { DebugGroupService, getDebugGroupService, resetDebugGroupService, } from './services/index.js';
// DisclaudeService main class (Issue #1040)
export { DisclaudeService } from './service.js';
// Agent pool (Issue #1040)
export { ChatSessionPool } from './chat-session-pool.js';
// Agents (Issue #2717: consolidated into service)
export { AgentFactory, toChatAgentCallbacks } from './agents/factory.js';
export { AgentTaskRunner } from './agents/agent-task-runner.js';
// Issue #5603: shared read-only history backend for the CLI subcommand and REST route.
export { queryChatHistory } from './history/history-query.js';
export { BackgroundAgentTasks } from './agents/background-agent-tasks.js';
// Issue #5549: the CLI + built-in skill entry for explicit subtasks outside any Goal loop or board.
export { AgentTaskEntry, AgentTaskEntryError } from './agents/agent-task-entry.js';
export { NativeGoalExecutor } from './agents/native-goal-executor.js';
export { ChatAgent } from './agents/chat-agent.js';
// Channel Lifecycle Manager (Issue #1594 Phase 2)
export { ChannelLifecycleManager, } from './channel-lifecycle-manager.js';
// Interactive context store (Issue #1626, #1572)
export { InteractiveContextStore, } from './interactive-context.js';
// Feishu message handling (Issue #1626: integration test exports)
export { MessageHandler as FeishuMessageHandler, } from './channels/feishu/message-handler.js';
export { TriggerModeManager } from './channels/feishu/passive-mode.js';
export { MentionDetector } from './channels/feishu/mention-detector.js';
// Version (Issue #3857: extracted to version.ts to avoid heavy import chain in tests)
export { SERVICE_VERSION } from './version.js';
// HTTP API Server (Issue #3857 Phase 2)
export { HttpApiServer, } from './http-api-server.js';
// Messaging module (Issue #513, Issue #515)
export * from './messaging/index.js';
// Goal runtime host (#5212): one service-owned execution capability
export { GoalExecutionService } from './goals/goal-execution-service.js';

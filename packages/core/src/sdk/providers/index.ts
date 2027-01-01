/**
 * SDK Providers 模块导出
 */

export {
  ClaudeSDKProvider,
  StderrCapture,
  getErrorStderr,
  isStartupFailure,
  snapshotProcessListeners,
  cleanupNewProcessListeners,
  SDK_PROCESS_EVENTS,
} from './claude/index.js';
export type { ClaudeQueryOptions, ProcessListenerSnapshot, ProcessEventListener } from './claude/index.js';

// Issue #4385: pi.dev provider skeleton (stubbed loop; real lifecycle)
export { PiAgentProvider } from './pi/index.js';

// Issue #4629: Codex CLI provider skeleton (stubbed loop; real lifecycle)
export { CodexAgentProvider } from './codex/index.js';
export type { CodexAgentProviderOptions } from './codex/index.js';

// Issue #4741: DeepSeek harness backend registration and configuration probe.
export { DeepSeekHarnessProvider } from './deepseek/provider.js';
export type { DeepSeekHarnessProviderOptions } from './deepseek/provider.js';
export { DshSessionPool } from './deepseek/dsh-session-pool.js';
export type { DshSessionPoolOptions, DshTransportFactory } from './deepseek/dsh-session-pool.js';

// Issue #5006: optional mini-swe-agent backend (headless CLI subprocess).
export { MiniSweAgentProvider, MINI_DEFAULT_BINARY, MINI_DEFAULT_TIMEOUT_MS } from './miniswe/index.js';
export type { MiniSweAgentProviderOptions } from './miniswe/index.js';

// Issue #5807: Antigravity CLI (agy) backend — real TUI over pty + headless fallback.
export { AgyAgentProvider } from './agy/index.js';
export type { AgyAgentProviderOptions } from './agy/index.js';

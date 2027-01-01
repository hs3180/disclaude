/**
 * Antigravity CLI (`agy`) agent backend (Issue #5807).
 */

export { AgyAgentProvider } from './provider.js';
export type { AgyAgentProviderOptions } from './provider.js';
export {
  AGY_DEFAULT_TIMEOUT_MS,
  AGY_DEFAULT_IDLE_TIMEOUT_MS,
  AGY_DEFAULT_TURN_STALL_MS,
  AGY_DEFAULT_SPARE_COUNT,
} from './provider.js';
export {
  AGY_MAX_MESSAGE_BYTES,
  AGY_INPUT_BUDGET_BYTES,
  AGY_MAX_PATHS_PER_PASTE,
  PromptTooLargeError,
  prepareAgyPrompt,
  preparePromptText,
  splitByBytes,
} from './prompt.js';
export {
  runAgyTuiTurn,
  AgyTuiSparePool,
  agyTuiSpareKey,
  prewarmAgySpares,
} from './transport-tui.js';
export type { AgyTuiEvent, AgyTuiTurnResult, AgyTuiTurnOptions } from './transport-tui.js';
export {
  AgyHeadlessSession,
  parseHeadlessLine,
  agyHeadlessArgs,
  headlessFailure,
} from './transport-headless.js';
export {
  decideContinuation,
  loadSessionState,
  saveSessionState,
  recordSessionTurn,
  snapshotConversation,
  branchConversation,
  forkConversation,
  clearSessionState,
  forgetSessionRecord,
} from './session-store.js';

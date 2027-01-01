/** Public channel operation surface used by the CLI and CLI Skill shim. */

export type {
  ActionPromptMap,
  InteractiveOption,
  MessageSentCallback,
  SendFileResult,
  SendInteractiveResult,
  SendMessageResult,
} from './tools/types.js';

export {
  getChannelApiErrorMessage,
  buildChannelApiFallbackHint,
  isChannelApiAvailable,
  setMessageSentCallback,
  getMessageSentCallback,
  invokeMessageSentCallback,
} from './tools/index.js';

export { send_text } from './tools/send-message.js';
export { send_card } from './tools/send-card.js';
export { send_file } from './tools/send-file.js';
export { push_to_agent } from './tools/push-to-agent.js';
export { send_interactive, send_interactive_message } from './tools/interactive-message.js';

export { isValidFeishuCard, getCardValidationError, detectMarkdownTableWarnings } from './utils/card-validator.js';
export {
  CARD2_SPEC,
  CARD2_COMPONENTS,
  METRICS_COLLAPSIBLE_EXAMPLE,
  buildCard2Help,
  checkCard2,
  type Card2Diagnostic,
  type Card2CheckResult,
  type Card2HelpResult,
  type Card2SpecProvenance,
} from './utils/card2-help.js';
export { transformCardTables } from './utils/table-converter.js';
export { resolveCardImages } from './utils/card-image-resolver.js';
export { getChatIdValidationError } from './utils/chat-id-validator.js';

export { request_private_input } from './tools/request-private-input.js';
export { agent_task_start, agent_task_result, agent_task_stop, type AgentTaskView } from './tools/agent-task.js';
export { task_question_ask } from './tools/task-question-ask.js';

/** Channel API exports: HTTP client, typed requests, method helpers, and channel handlers. */

// Protocol types
export {
  type ChannelApiRequestType,
  type ChannelApiRequestPayloads,
  type ChannelApiResponsePayloads,
} from './protocol.js';

// Channel API handler contracts
export {
  type ChannelApiHandlers,
  type ChannelHandlersContainer,
  type FeishuApiHandlers,
  type FeishuHandlersContainer,
} from './channel-api-handlers.js';

// REST API client (Issue #4279 Phase 2 — channel-method surface via HTTP)
export {
  ChannelApiClient,
  ChannelApiRequestError,
  ChannelApiDeliveryUnknownError,
  normalizeChannelApiBaseUrl,
  type ChannelApiClientOptions,
  type ChannelApiFailureDetails,
} from './client.js';

// Client facade (protocol convenience methods)
export {
  sendMessage,
  sendCard,
  uploadFile,
  uploadImage,
  sendInteractive,
  listTempChats,
  markChatResponded,
  pushToAgent,
  type ChannelApiMethodErrorType,
  type ChannelApiMethodResult,
  type ChannelApiClientLike,
  type ChannelApiDeliveryStatus,
} from './client-methods.js';

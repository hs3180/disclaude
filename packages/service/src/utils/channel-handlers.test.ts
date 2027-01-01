/**
 * Tests for shared channel handler utilities.
 *
 * Issue #1555 Phase 2: Tests for createChannelCallbacksFactory and
 * createDefaultMessageHandler extracted from wired-descriptors.ts.
 */

 

import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  createChannelCallbacksFactory,
  createDefaultMessageHandler,
  createChannelApiHandlers,
} from './channel-handlers.js';
import { currentDeliveryTaskId, runWithDeliveryTaskId } from '../agents/delivery-task-context.js';
import type { IChannel, IncomingMessage, MessageRouter } from '@disclaude/core';
import type { WiredContext } from '../channel-lifecycle-manager.js';

// ============================================================================
// Helpers
// ============================================================================

const mockLogger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
} as any;

function createMockChannel(): IChannel {
  return {
    id: 'test-channel',
    name: 'Test Channel',
    status: 'running',
    sendMessage: vi.fn().mockResolvedValue(undefined),
    onMessage: vi.fn(),
    onControl: vi.fn(),
    start: vi.fn().mockResolvedValue(undefined),
    stop: vi.fn().mockResolvedValue(undefined),
    getCapabilities: vi.fn().mockReturnValue({
      supportsCard: true,
      supportsThread: false,
      supportsFile: false,
      supportsMarkdown: true,
      supportsMention: false,
      supportsUpdate: false,
    }),
    ownsChatId: vi.fn().mockReturnValue(false),
  } as unknown as IChannel;
}

function createMockWiredContext(overrides?: Partial<WiredContext>): WiredContext {
  return {
    channel: createMockChannel(),
    agentPool: {
      getOrCreateChatAgent: vi.fn().mockReturnValue({
        processMessage: vi.fn(),
      }),
      getPoolStats: vi.fn(() => ({ active: 0, busy: 0, idle: 0, peakActive: 0, totalEvictions: 0 })),
    },
    controlHandler: vi.fn(),
    controlHandlerContext: {},
    logger: mockLogger,
    service: {
      getInteractiveContextStore: vi.fn().mockReturnValue({
        generatePrompt: vi.fn().mockReturnValue('prompt'),
      }),
      registerFeishuHandlers: vi.fn(),
      registerChannelHandlers: vi.fn(),
    },
    callbacks: vi.fn().mockReturnValue({
      sendMessage: vi.fn().mockResolvedValue(undefined),
      sendCard: vi.fn().mockResolvedValue(undefined),
      sendFile: vi.fn().mockResolvedValue(undefined),
      onDone: vi.fn().mockResolvedValue(undefined),
    }),
    ...overrides,
  };
}

function createMockMessage(overrides?: Partial<IncomingMessage>): IncomingMessage {
  return {
    messageId: 'msg-001',
    chatId: 'chat-001',
    userId: 'user-001',
    content: 'Hello, agent!',
    messageType: 'text',
    timestamp: Date.now(),
    ...overrides,
  };
}

// ============================================================================
// Tests: createChannelCallbacksFactory
// ============================================================================

describe('createChannelCallbacksFactory', () => {
  let channel: IChannel;

  beforeEach(() => {
    channel = createMockChannel();
    vi.clearAllMocks();
  });

  it('should return a factory function', () => {
    const factory = createChannelCallbacksFactory(channel, mockLogger);
    expect(typeof factory).toBe('function');
  });

  it('should return ChatAgentCallbacks when factory is called', () => {
    const factory = createChannelCallbacksFactory(channel, mockLogger);
    const callbacks = factory('chat-001');
    expect(callbacks.sendMessage).toBeDefined();
    expect(callbacks.sendCard).toBeDefined();
    expect(callbacks.sendFile).toBeDefined();
    expect(callbacks.onDone).toBeDefined();
  });

  it('sendMessage should delegate to channel.sendMessage with text type', async () => {
    const factory = createChannelCallbacksFactory(channel, mockLogger);
    const callbacks = factory('chat-001');
    await callbacks.sendMessage('chat-001', 'Hello!');
    expect(channel.sendMessage).toHaveBeenCalledWith({
      chatId: 'chat-001',
      type: 'text',
      text: 'Hello!',
      threadId: undefined,
    });
  });

  it('sendMessage names the delivery task on the outgoing message only inside a delivery scope (#5788 ②)', async () => {
    const factory = createChannelCallbacksFactory(channel, mockLogger);
    const callbacks = factory('chat-001');
    await runWithDeliveryTaskId('run-1', () => callbacks.sendMessage('chat-001', 'done'));
    await callbacks.sendMessage('chat-001', 'outside');
    const sent = vi.mocked(channel.sendMessage).mock.calls.map(([message]) => message);
    expect(sent[0]).toMatchObject({ text: 'done', taskId: 'run-1' });
    expect(sent[1]).toMatchObject({ text: 'outside' });
    expect(sent[1]).not.toHaveProperty('taskId');
    // Async scope only: a later tick outside the chain sees no task.
    await new Promise((resolve) => setImmediate(resolve));
    expect(currentDeliveryTaskId()).toBeUndefined();
  });

  it('preserves a platform-issued message ID through the common API handler', async () => {
    vi.mocked(channel.sendMessage).mockResolvedValueOnce('actual-platform-id');
    const handlers = createChannelApiHandlers(channel, { logger: mockLogger, channelName: 'Test' });
    expect(await handlers.sendMessage('user@im.wechat', 'hello')).toBe('actual-platform-id');
  });

  it('sendMessage should pass threadId as parentMessageId', async () => {
    const factory = createChannelCallbacksFactory(channel, mockLogger);
    const callbacks = factory('chat-001');
    await callbacks.sendMessage('chat-001', 'Reply', 'thread-123');
    expect(channel.sendMessage).toHaveBeenCalledWith({
      chatId: 'chat-001',
      type: 'text',
      text: 'Reply',
      threadId: 'thread-123',
    });
  });

  it('sendCard should delegate to channel.sendMessage with card type', async () => {
    const factory = createChannelCallbacksFactory(channel, mockLogger);
    const callbacks = factory('chat-001');
    const card = { config: {}, header: { title: { tag: 'plain_text', content: 'Test' } }, elements: [] };
    await callbacks.sendCard('chat-001', card, 'Test card');
    expect(channel.sendMessage).toHaveBeenCalledWith({
      chatId: 'chat-001',
      type: 'card',
      card,
      description: 'Test card',
      threadId: undefined,
    });
  });

  it('sendCard should pass threadId as parentMessageId', async () => {
    const factory = createChannelCallbacksFactory(channel, mockLogger);
    const callbacks = factory('chat-001');
    await callbacks.sendCard('chat-001', { config: {}, header: { title: { tag: 'plain_text', content: 'Test' } }, elements: [] }, 'desc', 'thread-456');
    expect(channel.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ threadId: 'thread-456' }),
    );
  });

  it('sendFile should log a warning (not fully implemented)', async () => {
    const factory = createChannelCallbacksFactory(channel, mockLogger);
    const callbacks = factory('chat-001');
    await callbacks.sendFile('chat-001', '/path/to/file.pdf');
    expect(mockLogger.warn).toHaveBeenCalledWith(
      { chatId: 'chat-001', filePath: '/path/to/file.pdf' },
      'File sending not fully implemented',
    );
  });

  it('onDone should log completion when sendDoneSignal is false', async () => {
    const factory = createChannelCallbacksFactory(channel, mockLogger, {
      sendDoneSignal: false,
    });
    const callbacks = factory('chat-001');
    await callbacks.onDone!('chat-001');
    expect(mockLogger.info).toHaveBeenCalledWith({ chatId: 'chat-001' }, 'Task completed');
    expect(channel.sendMessage).not.toHaveBeenCalled();
  });

  it('onDone should send done message when sendDoneSignal is true', async () => {
    const factory = createChannelCallbacksFactory(channel, mockLogger, {
      sendDoneSignal: true,
    });
    const callbacks = factory('chat-001');
    await callbacks.onDone!('chat-001');
    expect(channel.sendMessage).toHaveBeenCalledWith({
      chatId: 'chat-001',
      type: 'done',
      threadId: undefined,
    });
  });

  it('onDone with sendDoneSignal=true should pass threadId', async () => {
    const factory = createChannelCallbacksFactory(channel, mockLogger, {
      sendDoneSignal: true,
    });
    const callbacks = factory('chat-001');
    await callbacks.onDone!('chat-001', 'thread-789');
    expect(channel.sendMessage).toHaveBeenCalledWith({
      chatId: 'chat-001',
      type: 'done',
      threadId: 'thread-789',
    });
  });

  it('onDone should default to false when no options provided', async () => {
    const factory = createChannelCallbacksFactory(channel, mockLogger);
    const callbacks = factory('chat-001');
    await callbacks.onDone!('chat-001');
    expect(channel.sendMessage).not.toHaveBeenCalled();
    expect(mockLogger.info).toHaveBeenCalledWith({ chatId: 'chat-001' }, 'Task completed');
  });

  it('should NOT include getChatHistory when not provided in options', () => {
    const factory = createChannelCallbacksFactory(channel, mockLogger);
    const callbacks = factory('chat-001');
    expect(callbacks.getChatHistory).toBeUndefined();
  });

  it('should include getChatHistory callback when provided in options', async () => {
    const mockGetChatHistory = vi.fn().mockResolvedValue('chat history content');
    const factory = createChannelCallbacksFactory(channel, mockLogger, {
      getChatHistory: mockGetChatHistory,
    });
    const callbacks = factory('chat-001');
    expect(callbacks.getChatHistory).toBeDefined();
    const history = await callbacks.getChatHistory!('chat-001');
    expect(mockGetChatHistory).toHaveBeenCalledWith('chat-001');
    expect(history).toBe('chat history content');
  });
});

// ============================================================================
// Tests: createDefaultMessageHandler
// ============================================================================

describe('createDefaultMessageHandler', () => {
  let channel: IChannel;
  let context: WiredContext;

  beforeEach(() => {
    channel = createMockChannel();
    context = createMockWiredContext({ channel });
    vi.clearAllMocks();
  });

  it('should return a message handler function', () => {
    const handler = createDefaultMessageHandler(channel, context, {
      channelName: 'Test channel',
    });
    expect(typeof handler).toBe('function');
  });

  it('routes shared slash commands (WeChat) through the control handler with actor identity', async () => {
    const controlHandler = vi.fn().mockResolvedValue({ success: true, message: 'switched' });
    const routedContext = createMockWiredContext({ channel, controlHandler });
    const handler = createDefaultMessageHandler(channel, routedContext, { channelName: 'WeChat channel' });
    await handler(createMockMessage({
      chatId: 'peer@im.wechat',
      userId: 'user@im.wechat',
      messageId: 'wx-1',
      content: '/agent use assistant',
      metadata: { threadRootId: 'wx-topic' },
    }));
    expect(controlHandler).toHaveBeenCalledWith(expect.objectContaining({
      type: 'agent', chatId: 'peer@im.wechat', actorId: 'user@im.wechat', sourceMessageId: 'wx-1',
      threadRootId: 'wx-topic', data: { subcommand: 'use', harness: 'assistant' },
    }));
    expect(channel.sendMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      chatId: 'peer@im.wechat', threadId: 'wx-topic', text: 'switched',
    }));
    expect(routedContext.agentPool.getOrCreateChatAgent).not.toHaveBeenCalled();
  });

  it('should get or create agent from pool with callbacks', async () => {
    const handler = createDefaultMessageHandler(channel, context, {
      channelName: 'Test channel',
    });
    const message = createMockMessage();
    await handler(message);
    expect(context.agentPool.getOrCreateChatAgent).toHaveBeenCalledWith(
      'chat-001',
      expect.objectContaining({
        sendMessage: expect.any(Function),
        sendCard: expect.any(Function),
        sendFile: expect.any(Function),
        onDone: expect.any(Function),
      }),
      undefined, // Issue #4587 (part 2): no threadRootId → chat-scoped agent
    );
  });

  it('should process message through agent', async () => {
    const handler = createDefaultMessageHandler(channel, context, {
      channelName: 'Test channel',
    });
    const message = createMockMessage();
    await handler(message);

    const agent = (context.agentPool.getOrCreateChatAgent as any).mock.results[0].value;
    expect(agent.processMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        chatId: 'chat-001',
        payload: 'Hello, agent!',
        messageId: 'msg-001',
        senderOpenId: 'user-001',
      }),
    );
  });

  it('should pass file refs when extractAttachments is provided', async () => {
    const fileRefs = [{
      id: 'file-001',
      fileName: 'test.pdf',
      source: 'user' as const,
      localPath: '/tmp/test.pdf',
      createdAt: Date.now(),
    }];
    const handler = createDefaultMessageHandler(channel, context, {
      channelName: 'Test channel',
      extractAttachments: () => fileRefs,
    });
    const message = createMockMessage();
    await handler(message);

    const agent = (context.agentPool.getOrCreateChatAgent as any).mock.results[0].value;
    expect(agent.processMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        chatId: 'chat-001',
        payload: 'Hello, agent!',
        messageId: 'msg-001',
        senderOpenId: 'user-001',
        attachments: fileRefs,
      }),
    );
  });

  it('should pass chatHistoryContext from metadata', async () => {
    const handler = createDefaultMessageHandler(channel, context, {
      channelName: 'Test channel',
    });
    const message = createMockMessage({
      metadata: { chatHistoryContext: 'Previous conversation context', pendingQuestionEligible: true },
    });
    await handler(message);

    const agent = (context.agentPool.getOrCreateChatAgent as any).mock.results[0].value;
    expect(agent.processMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        chatId: 'chat-001',
        payload: 'Hello, agent!',
        messageId: 'msg-001',
        senderOpenId: 'user-001',
        chatHistoryContext: 'Previous conversation context',
        pendingQuestionEligible: true,
      }),
    );
  });

  // Issue #4587 (part 2): a topic-group thread message's metadata.threadRootId
  // selects that thread's agent on the direct (non-router) path.
  it('should pass metadata.threadRootId to the pool for session keying (#4587 part 2)', async () => {
    const handler = createDefaultMessageHandler(channel, context, {
      channelName: 'Test channel',
    });
    const message = createMockMessage({
      metadata: { chatType: 'topic', threadRootId: 'om_root' },
    });
    await handler(message);

    expect(context.agentPool.getOrCreateChatAgent).toHaveBeenCalledWith(
      'chat-001',
      expect.anything(),
      'om_root',
    );
  });

  it('should handle undefined userId gracefully', async () => {
    const handler = createDefaultMessageHandler(channel, context, {
      channelName: 'Test channel',
    });
    const message = createMockMessage({ userId: undefined });
    await handler(message);

    const agent = (context.agentPool.getOrCreateChatAgent as any).mock.results[0].value;
    expect(agent.processMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        chatId: 'chat-001',
        payload: 'Hello, agent!',
        messageId: 'msg-001',
      }),
    );
  });

  it('should log message processing with correct channel name', async () => {
    const handler = createDefaultMessageHandler(channel, context, {
      channelName: 'My Custom Channel',
    });
    const message = createMockMessage();
    await handler(message);
    expect(context.logger.info).toHaveBeenCalledWith(
      expect.objectContaining({
        chatId: 'chat-001',
        messageId: 'msg-001',
        messageType: 'text',
        contentLength: 13,
        hasAttachments: false,
      }),
      'Processing message from My Custom Channel',
    );
  });

  it('should log messageType for card action messages (Issue #2007)', async () => {
    const handler = createDefaultMessageHandler(channel, context, {
      channelName: 'Feishu channel',
    });
    const cardMessage = createMockMessage({
      messageType: 'card',
      content: 'User clicked confirm button',
      messageId: 'card-msg-001-action1',
    });
    await handler(cardMessage);
    expect(context.logger.info).toHaveBeenCalledWith(
      expect.objectContaining({
        messageType: 'card',
        chatId: 'chat-001',
        messageId: 'card-msg-001-action1',
      }),
      'Processing message from Feishu channel',
    );
    // Verify the card message is still forwarded to the agent
    const agent = (context.agentPool.getOrCreateChatAgent as any).mock.results[0].value;
    expect(agent.processMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        chatId: 'chat-001',
        payload: 'User clicked confirm button',
        messageId: 'card-msg-001-action1',
        senderOpenId: 'user-001',
      }),
    );
  });

  it('should log hasAttachments as true when attachments present', async () => {
    const handler = createDefaultMessageHandler(channel, context, {
      channelName: 'Test channel',
    });
    const message = createMockMessage({
      attachments: [{ fileName: 'file.pdf', filePath: '/tmp/file.pdf' }],
    });
    await handler(message);
    expect(context.logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ hasAttachments: true }),
      expect.any(String),
    );
  });

  it('should send error message when agent.processMessage throws', async () => {
    const handler = createDefaultMessageHandler(channel, context, {
      channelName: 'Test channel',
    });
    const mockAgent = {
      processMessage: vi.fn().mockImplementation(() => {
        throw new Error('Agent exploded');
      }),
    };
    (context.agentPool.getOrCreateChatAgent as any).mockReturnValue(mockAgent);

    const message = createMockMessage();
    await handler(message);

    expect(channel.sendMessage).toHaveBeenCalledWith({
      chatId: 'chat-001',
      type: 'text',
      text: '❌ Error: Agent exploded',
    });
  });

  it('should send done signal on error when sendDoneSignal is true', async () => {
    const handler = createDefaultMessageHandler(channel, context, {
      channelName: 'Test channel',
      sendDoneSignal: true,
    });
    const mockAgent = {
      processMessage: vi.fn().mockImplementation(() => {
        throw new Error('Fail');
      }),
    };
    (context.agentPool.getOrCreateChatAgent as any).mockReturnValue(mockAgent);

    const message = createMockMessage();
    await handler(message);

    // First call: error message, Second call: done signal
    expect(channel.sendMessage).toHaveBeenCalledTimes(2);
    expect(channel.sendMessage).toHaveBeenLastCalledWith({
      chatId: 'chat-001',
      type: 'done',
    });
  });

  it('should NOT send done signal on error when sendDoneSignal is false', async () => {
    const handler = createDefaultMessageHandler(channel, context, {
      channelName: 'Test channel',
      sendDoneSignal: false,
    });
    const mockAgent = {
      processMessage: vi.fn().mockImplementation(() => {
        throw new Error('Fail');
      }),
    };
    (context.agentPool.getOrCreateChatAgent as any).mockReturnValue(mockAgent);

    const message = createMockMessage();
    await handler(message);

    // Only the error message, no done signal
    expect(channel.sendMessage).toHaveBeenCalledTimes(1);
    expect(channel.sendMessage).toHaveBeenCalledWith({
      chatId: 'chat-001',
      type: 'text',
      text: '❌ Error: Fail',
    });
  });

  it('should handle non-Error exceptions in processMessage', async () => {
    const handler = createDefaultMessageHandler(channel, context, {
      channelName: 'Test channel',
    });
    const mockAgent = {
      processMessage: vi.fn().mockImplementation(() => {
        throw 'string error'; // eslint-disable-line no-throw-literal
      }),
    };
    (context.agentPool.getOrCreateChatAgent as any).mockReturnValue(mockAgent);

    const message = createMockMessage();
    await handler(message);

    expect(channel.sendMessage).toHaveBeenCalledWith({
      chatId: 'chat-001',
      type: 'text',
      text: '❌ Error: string error',
    });
  });
});

// ============================================================================
// Tests: createDefaultMessageHandler with InputMessageRouter (Issue #3776)
// ============================================================================

describe('createDefaultMessageHandler with InputMessageRouter', () => {
  let channel: IChannel;
  let context: WiredContext;
  let mockRouter: { route: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    channel = createMockChannel();
    mockRouter = { route: vi.fn().mockResolvedValue(undefined) };
    context = createMockWiredContext({
      channel,
      inputMessageRouter: mockRouter as unknown as MessageRouter,
    });
    vi.clearAllMocks();
  });

  it('should route through InputMessageRouter when available', async () => {
    const handler = createDefaultMessageHandler(channel, context, {
      channelName: 'REST channel',
      sendDoneSignal: true,
    });
    const message = createMockMessage();
    await handler(message);

    // Should call router.route() instead of agent pool directly
    expect(mockRouter.route).toHaveBeenCalledTimes(1);
    expect(mockRouter.route).toHaveBeenCalledWith(
      expect.objectContaining({
        source: 'user',
        chatId: 'chat-001',
        payload: 'Hello, agent!',
        messageId: 'msg-001',
        createdAt: expect.any(String),
      }),
    );

    // Should NOT call agentPool.getOrCreateChatAgent (routed through router instead)
    expect(context.agentPool.getOrCreateChatAgent).not.toHaveBeenCalled();

    // Should NOT call channel.sendMessage on successful route
    expect(channel.sendMessage).not.toHaveBeenCalled();
  });

  it('should pass senderOpenId from userId in UserMessage', async () => {
    const handler = createDefaultMessageHandler(channel, context, {
      channelName: 'REST channel',
    });
    const message = createMockMessage({ userId: 'ou_user123' });
    await handler(message);

    expect(mockRouter.route).toHaveBeenCalledWith(
      expect.objectContaining({
        senderOpenId: 'ou_user123',
      }),
    );
  });

  it('should pass chatHistoryContext from metadata in UserMessage', async () => {
    const handler = createDefaultMessageHandler(channel, context, {
      channelName: 'REST channel',
    });
    const message = createMockMessage({
      metadata: { chatHistoryContext: 'Previous context', pendingQuestionEligible: true },
    });
    await handler(message);

    expect(mockRouter.route).toHaveBeenCalledWith(
      expect.objectContaining({
        chatHistoryContext: 'Previous context',
        pendingQuestionEligible: true,
      }),
    );
  });

  it('should pass chatType from metadata in UserMessage', async () => {
    const handler = createDefaultMessageHandler(channel, context, {
      channelName: 'Feishu channel',
    });
    const message = createMockMessage({
      metadata: { chatType: 'group' },
    });
    await handler(message);

    expect(mockRouter.route).toHaveBeenCalledWith(
      expect.objectContaining({
        chatType: 'group',
      }),
    );
  });

  it('should pass threadContext from metadata in UserMessage', async () => {
    const handler = createDefaultMessageHandler(channel, context, {
      channelName: 'Feishu channel',
    });
    const message = createMockMessage({
      metadata: { threadContext: 'thread-abc123' },
    });
    await handler(message);

    expect(mockRouter.route).toHaveBeenCalledWith(
      expect.objectContaining({
        threadContext: 'thread-abc123',
      }),
    );
  });

  it('should pass threadRootId from metadata in UserMessage (Issue #4587 part 1)', async () => {
    const handler = createDefaultMessageHandler(channel, context, {
      channelName: 'Feishu channel',
    });
    const message = createMockMessage({
      metadata: { chatType: 'topic', threadRootId: 'om_thread_root' },
    });
    await handler(message);

    expect(mockRouter.route).toHaveBeenCalledWith(
      expect.objectContaining({
        threadRootId: 'om_thread_root',
      }),
    );
    // Absent threadRootId must NOT be stringified 'undefined' — plain chats
    // keep the field truly unset so part 2's session keying stays chat-scoped.
    const plain = createMockMessage({ metadata: { chatType: 'group' } });
    await handler(plain);
    const routedPlain = mockRouter.route.mock.lastCall?.[0] as Record<string, unknown>;
    expect(routedPlain.threadRootId).toBeUndefined();
  });

  it('should pass attachments from extractAttachments in UserMessage', async () => {
    const fileRefs = [{
      id: 'file-001',
      fileName: 'test.pdf',
      source: 'user' as const,
      localPath: '/tmp/test.pdf',
      createdAt: Date.now(),
    }];
    const handler = createDefaultMessageHandler(channel, context, {
      channelName: 'Feishu channel',
      extractAttachments: () => fileRefs,
    });
    const message = createMockMessage();
    await handler(message);

    expect(mockRouter.route).toHaveBeenCalledWith(
      expect.objectContaining({
        attachments: fileRefs,
      }),
    );
  });

  it('should pass undefined attachments when extractAttachments is not provided', async () => {
    const handler = createDefaultMessageHandler(channel, context, {
      channelName: 'REST channel',
      // No extractAttachments provided
    });
    const message = createMockMessage();
    await handler(message);

    expect(mockRouter.route).toHaveBeenCalledWith(
      expect.objectContaining({
        attachments: undefined,
      }),
    );
  });

  it('should send error message to channel when router.route() throws', async () => {
    mockRouter.route.mockRejectedValue(new Error('No channel available'));
    const handler = createDefaultMessageHandler(channel, context, {
      channelName: 'REST channel',
      sendDoneSignal: true,
    });
    const message = createMockMessage();
    await handler(message);

    // Should send error text to the originating channel
    expect(channel.sendMessage).toHaveBeenCalledWith({
      chatId: 'chat-001',
      type: 'text',
      text: '❌ Error: No channel available',
    });
  });

  it('should send done signal on router error when sendDoneSignal is true', async () => {
    mockRouter.route.mockRejectedValue(new Error('Routing failed'));
    const handler = createDefaultMessageHandler(channel, context, {
      channelName: 'REST channel',
      sendDoneSignal: true,
    });
    const message = createMockMessage();
    await handler(message);

    // Error message + done signal = 2 calls
    expect(channel.sendMessage).toHaveBeenCalledTimes(2);
    expect(channel.sendMessage).toHaveBeenLastCalledWith({
      chatId: 'chat-001',
      type: 'done',
    });
  });

  it('should NOT send done signal on router error when sendDoneSignal is false', async () => {
    mockRouter.route.mockRejectedValue(new Error('Routing failed'));
    const handler = createDefaultMessageHandler(channel, context, {
      channelName: 'Feishu channel',
      sendDoneSignal: false,
    });
    const message = createMockMessage();
    await handler(message);

    // Only error message, no done signal
    expect(channel.sendMessage).toHaveBeenCalledTimes(1);
    expect(channel.sendMessage).toHaveBeenCalledWith({
      chatId: 'chat-001',
      type: 'text',
      text: '❌ Error: Routing failed',
    });
  });

  it('should handle non-Error exceptions from router', async () => {
    mockRouter.route.mockRejectedValue('string error');
    const handler = createDefaultMessageHandler(channel, context, {
      channelName: 'REST channel',
    });
    const message = createMockMessage();
    await handler(message);

    expect(channel.sendMessage).toHaveBeenCalledWith({
      chatId: 'chat-001',
      type: 'text',
      text: '❌ Error: string error',
    });
  });

  it('should fall back to direct agent pool when inputMessageRouter is not present', async () => {
    // Remove router from context
    const contextWithoutRouter = createMockWiredContext({ channel });
    const handler = createDefaultMessageHandler(channel, contextWithoutRouter, {
      channelName: 'Test channel',
    });
    const message = createMockMessage();
    await handler(message);

    // Should use agentPool directly (backward compatible path)
    expect(contextWithoutRouter.agentPool.getOrCreateChatAgent).toHaveBeenCalledWith(
      'chat-001',
      expect.objectContaining({
        sendMessage: expect.any(Function),
      }),
      undefined, // Issue #4587 (part 2): no threadRootId → chat-scoped agent
    );
  });
});

// ============================================================================
// Tests: createChannelApiHandlers
// ============================================================================

describe('createChannelApiHandlers', () => {
  let channel: IChannel;

  beforeEach(() => {
    channel = createMockChannel();
    vi.clearAllMocks();
  });

  it('should return handlers with sendMessage, sendCard, and uploadFile', () => {
    const handlers = createChannelApiHandlers(channel, {
      logger: mockLogger,
      channelName: 'Test',
    });
    expect(typeof handlers.sendMessage).toBe('function');
    expect(typeof handlers.sendCard).toBe('function');
    expect(typeof handlers.uploadFile).toBe('function');
    // Should NOT include Feishu-specific methods
    expect((handlers as any).sendInteractive).toBeUndefined();
  });

  it('sendMessage should delegate to channel.sendMessage with text type', async () => {
    const handlers = createChannelApiHandlers(channel, {
      logger: mockLogger,
      channelName: 'Test',
    });
    await handlers.sendMessage('chat-001', 'Hello REST API');
    expect(channel.sendMessage).toHaveBeenCalledWith({
      chatId: 'chat-001',
      type: 'text',
      text: 'Hello REST API',
      threadId: undefined,
    });
  });

  it('sendMessage should pass threadId', async () => {
    const handlers = createChannelApiHandlers(channel, {
      logger: mockLogger,
      channelName: 'Test',
    });
    await handlers.sendMessage('chat-001', 'Reply', 'thread-123');
    expect(channel.sendMessage).toHaveBeenCalledWith({
      chatId: 'chat-001',
      type: 'text',
      text: 'Reply',
      threadId: 'thread-123',
      mentions: undefined,
    });
  });

  it('sendMessage should pass mentions', async () => {
    const handlers = createChannelApiHandlers(channel, {
      logger: mockLogger,
      channelName: 'Test',
    });
    const mentions = [{ openId: 'ou_xxx', name: 'Bot User' }];
    await handlers.sendMessage('chat-001', 'Hello with mention', undefined, mentions);
    expect(channel.sendMessage).toHaveBeenCalledWith({
      chatId: 'chat-001',
      type: 'text',
      text: 'Hello with mention',
      threadId: undefined,
      mentions,
    });
  });

  it('sendMessage should pass threadId and mentions together', async () => {
    const handlers = createChannelApiHandlers(channel, {
      logger: mockLogger,
      channelName: 'Test',
    });
    const mentions = [{ openId: 'ou_yyy' }];
    await handlers.sendMessage('chat-001', 'Reply with mention', 'thread-789', mentions);
    expect(channel.sendMessage).toHaveBeenCalledWith({
      chatId: 'chat-001',
      type: 'text',
      text: 'Reply with mention',
      threadId: 'thread-789',
      mentions,
    });
  });

  it('sendCard should delegate to channel.sendMessage with card type', async () => {
    const handlers = createChannelApiHandlers(channel, {
      logger: mockLogger,
      channelName: 'Test',
    });
    const card = { config: {}, header: { title: { tag: 'plain_text', content: 'Test' } }, elements: [] };
    await handlers.sendCard('chat-001', card, 'thread-1', 'My card');
    expect(channel.sendMessage).toHaveBeenCalledWith({
      chatId: 'chat-001',
      type: 'card',
      card,
      threadId: 'thread-1',
      description: 'My card',
    });
  });

  it('sendCard should work with only required params', async () => {
    const handlers = createChannelApiHandlers(channel, {
      logger: mockLogger,
      channelName: 'Test',
    });
    const card = { config: {}, header: { title: { tag: 'plain_text', content: 'Test' } }, elements: [] };
    await handlers.sendCard('chat-001', card);
    expect(channel.sendMessage).toHaveBeenCalledWith({
      chatId: 'chat-001',
      type: 'card',
      card,
      threadId: undefined,
      description: undefined,
    });
  });

  it('sendCard should return the messageId the channel reports (#5722)', async () => {
    const handlers = createChannelApiHandlers(channel, {
      logger: mockLogger,
      channelName: 'Test',
    });
    vi.mocked(channel.sendMessage).mockResolvedValueOnce('om_card_1');
    const card = { config: {}, header: { title: { tag: 'plain_text', content: 'Test' } }, elements: [] };
    await expect(handlers.sendCard('chat-001', card, 'thread-1')).resolves.toBe('om_card_1');
  });

  it('uploadFile should delegate to channel.sendMessage and return file metadata', async () => {
    const handlers = createChannelApiHandlers(channel, {
      logger: mockLogger,
      channelName: 'Test',
    });
    const result = await handlers.uploadFile('chat-001', '/path/to/report.pdf');
    expect(channel.sendMessage).toHaveBeenCalledWith({
      chatId: 'chat-001',
      type: 'file',
      filePath: '/path/to/report.pdf',
      threadId: undefined,
    });
    expect(result).toEqual({
      fileKey: '',
      fileType: 'file',
      fileName: 'report.pdf',
      fileSize: 0,
      // Issue #5722: parent-less send reports the chat-root delivery position
      // (no rootId — the mock channel reports no messageId).
      deliveryPosition: 'chat-root',
    });
  });

  it('uploadFile should report thread-reply position with threadId echo when --parent was passed (#5722)', async () => {
    const handlers = createChannelApiHandlers(channel, {
      logger: mockLogger,
      channelName: 'Test',
    });
    vi.mocked(channel.sendMessage).mockResolvedValueOnce('om_file_9');
    const result = await handlers.uploadFile('chat-001', '/path/to/file.pdf', 'thread-456');
    expect(result.messageId).toBe('om_file_9');
    expect(result.deliveryPosition).toBe('thread-reply');
    expect(result.threadId).toBe('thread-456');
    // The reply's own root is not separately reported — rootId stays absent.
    expect(result.rootId).toBeUndefined();
  });

  it('uploadFile should report chat-root position with rootId === messageId for a parent-less send (#5722)', async () => {
    const handlers = createChannelApiHandlers(channel, {
      logger: mockLogger,
      channelName: 'Test',
    });
    vi.mocked(channel.sendMessage).mockResolvedValueOnce('om_new_topic_root');
    const result = await handlers.uploadFile('chat-001', '/path/to/file.pdf');
    expect(result.deliveryPosition).toBe('chat-root');
    // In Feishu topic groups a parent-less send becomes its own NEW topic root.
    expect(result.rootId).toBe('om_new_topic_root');
    expect(result.threadId).toBeUndefined();
  });

  it('uploadFile should pass threadId', async () => {
    const handlers = createChannelApiHandlers(channel, {
      logger: mockLogger,
      channelName: 'Test',
    });
    await handlers.uploadFile('chat-001', '/path/to/file.pdf', 'thread-456');
    expect(channel.sendMessage).toHaveBeenCalledWith({
      chatId: 'chat-001',
      type: 'file',
      filePath: '/path/to/file.pdf',
      threadId: 'thread-456',
    });
  });

  it('uploadFile should extract filename from path with no slashes', async () => {
    const handlers = createChannelApiHandlers(channel, {
      logger: mockLogger,
      channelName: 'Test',
    });
    const result = await handlers.uploadFile('chat-001', 'simple-file.txt');
    expect(result.fileName).toBe('simple-file.txt');
  });

  it('uploadFile should preserve the messageId the channel reports (#5630)', async () => {
    const handlers = createChannelApiHandlers(channel, {
      logger: mockLogger,
      channelName: 'Test',
    });
    vi.mocked(channel.sendMessage).mockResolvedValueOnce('om_file_1');
    const result = await handlers.uploadFile('chat-001', '/path/to/report.pdf');
    // The message_id is the verifiable delivery conclusion for the REST response.
    expect(result.messageId).toBe('om_file_1');
  });

  it('uploadFile should omit messageId when the channel reports none', async () => {
    const handlers = createChannelApiHandlers(channel, {
      logger: mockLogger,
      channelName: 'Test',
    });
    const result = await handlers.uploadFile('chat-001', '/path/to/report.pdf');
    expect(result.messageId).toBeUndefined();
  });

  it('uploadFile should log debug about incomplete metadata', async () => {
    const handlers = createChannelApiHandlers(channel, {
      logger: mockLogger,
      channelName: 'Feishu',
    });
    await handlers.uploadFile('chat-001', '/path/to/doc.pdf');
    expect(mockLogger.debug).toHaveBeenCalledWith(
      expect.objectContaining({ chatId: 'chat-001', channel: 'Feishu' }),
      'uploadFile: using channel.sendMessage — file metadata may be incomplete'
    );
  });

  it('should be spreadable with channel-specific handlers', async () => {
    const baseHandlers = createChannelApiHandlers(channel, {
      logger: mockLogger,
      channelName: 'Test',
    });
    // Simulate Feishu pattern: spread base + add specific handlers
    const fullHandlers = {
      ...baseHandlers,
      sendInteractive: vi.fn().mockResolvedValue({ messageId: 'synth-123' }),
    };

    // Base handler still works
    await fullHandlers.sendMessage('chat-001', 'test');
    expect(channel.sendMessage).toHaveBeenCalled();

    // Specific handler also works
    const interactiveResult = await fullHandlers.sendInteractive('chat-001', {
      question: 'Pick one',
      options: [{ text: 'A', value: 'a' }],
    });
    expect(interactiveResult.messageId).toBe('synth-123');
  });

  it('sendMessage should log error and re-throw on channel failure', async () => {
    const error = new Error('Network error');
    (channel.sendMessage as any).mockRejectedValueOnce(error);
    const handlers = createChannelApiHandlers(channel, {
      logger: mockLogger,
      channelName: 'Test',
    });
    await expect(handlers.sendMessage('chat-001', 'fail')).rejects.toThrow('Network error');
    expect(mockLogger.error).toHaveBeenCalledWith(
      expect.objectContaining({ chatId: 'chat-001', channel: 'Test', handler: 'sendMessage' }),
      'REST API handler failed',
    );
  });

  it('sendCard should log error and re-throw on channel failure', async () => {
    const error = new Error('Card send failed');
    (channel.sendMessage as any).mockRejectedValueOnce(error);
    const handlers = createChannelApiHandlers(channel, {
      logger: mockLogger,
      channelName: 'Test',
    });
    const card = { config: {}, header: { title: { tag: 'plain_text', content: 'Test' } }, elements: [] };
    await expect(handlers.sendCard('chat-001', card)).rejects.toThrow('Card send failed');
    expect(mockLogger.error).toHaveBeenCalledWith(
      expect.objectContaining({ chatId: 'chat-001', channel: 'Test', handler: 'sendCard' }),
      'REST API handler failed',
    );
  });

  it('uploadFile should log error and re-throw on channel failure', async () => {
    const error = new Error('File send failed');
    (channel.sendMessage as any).mockRejectedValueOnce(error);
    const handlers = createChannelApiHandlers(channel, {
      logger: mockLogger,
      channelName: 'Test',
    });
    await expect(handlers.uploadFile('chat-001', '/path/to/file.pdf')).rejects.toThrow('File send failed');
    expect(mockLogger.error).toHaveBeenCalledWith(
      expect.objectContaining({ chatId: 'chat-001', channel: 'Test', handler: 'uploadFile' }),
      'REST API handler failed',
    );
  });
});


describe('completion delivery callback contract', () => {
  it('preserves the channel receiver and delivered stream receipt', async () => {
    const channel = createMockChannel();
    channel.addReaction = vi.fn(function (this: IChannel, messageId: string, emoji: string) {
      expect(this).toBe(channel);
      expect([messageId, emoji]).toEqual(['om-final', 'DONE']);
      return Promise.resolve(true);
    });
    channel.startStreaming = vi.fn().mockResolvedValue('card-handle');
    channel.streamText = vi.fn().mockResolvedValue(undefined);
    channel.finalizeStreaming = vi.fn().mockResolvedValue('om-final');
    const cb = createChannelCallbacksFactory(channel, mockLogger)('oc_chat');
    const receipt = await cb.finalizeStreaming?.('card-handle');
    expect(receipt).toBe('om-final');
    await expect(cb.addReaction?.(receipt as string, 'DONE')).resolves.toBe(true);
  });
  it('leaves reaction capability absent for unsupported channels', () => {
    expect(createChannelCallbacksFactory(createMockChannel(), mockLogger)('oc_chat').addReaction).toBeUndefined();
  });
});

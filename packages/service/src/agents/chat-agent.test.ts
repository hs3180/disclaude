/**
 * Tests for ChatAgent agent (packages/service/src/agents/chat-agent.ts)
 *
 * Tests the AbortController mechanism ported from worker-node (Issue #2926):
 * - /reset, /stop, and /restart commands should immediately stop the running Agent loop
 * - The AbortController breaks the for-await loop in processIterator()
 *
 * Issue #2926: The previous fix (PR #2930) was applied to the worker-node copy,
 * but the runtime uses the service copy. This test file verifies the fix
 * is correctly applied to the service ChatAgent.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Mock all @disclaude/core dependencies
vi.mock('@disclaude/core', async (importOriginal) => {
  // Issue #4399: StreamingReplyDriver is exercised for real (the wiring under
  // test). Pull the real class from the actual module; everything else stays
  // explicitly mocked below.
  const actual = await importOriginal<typeof import('@disclaude/core')>();
  const BaseAgent = vi.fn().mockImplementation(function (this: any, config: any) {
    this.createSdkOptions = vi.fn((extra: Record<string, unknown> = {}) => extra);
    this.createQueryStream = vi.fn(() => ({
      handle: { close: vi.fn(), cancel: vi.fn() },
      iterator: (async function* () {
        /* empty */
      })(),
    }));
    // Issue #4391 (part 2 review): deliberately NOT forcing
    // `this.initialized = true` here — production BaseAgent never sets it
    // true, and forcing it in this mock masked the dead `!this.initialized`
    // disposed-guard in the empty-turn replay (the guard only ever worked
    // under this mock).
    this.dispose = vi.fn();
    // Issue #4644: real BaseAgent always resolves a provider singleton —
    // mirror it so reset()'s optional forgetSession capability is callable.
    this.sdkProvider = {
      name: config.agentBackend ?? 'claude',
      forgetSession: vi.fn(),
    };
    this.logger = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    };
  });
  // Add dispose to prototype so super.dispose() works from ChatAgent (Issue #3745)
  BaseAgent.prototype.dispose = function (this: any) {
    if (!this.initialized) {
      return;
    }
    this.initialized = false;
  };
  return {
    createLogger: actual.createLogger,
    MessageRouter: actual.MessageRouter,
    Config: {
      getSessionRestoreConfig: vi.fn(() => ({
        historyDays: 1,
        maxContextLength: 50000,
      })),
    },
    BaseAgent,
    // Issue #4399: real driver so the streaming wiring is exercised end-to-end.
    StreamingReplyDriver: actual.StreamingReplyDriver,
    sanitizeDiagnosticText: actual.sanitizeDiagnosticText,
    // T-085: failure diagnostics append a locally built prefilled issue URL.
    createPrefilledIssueUrl: actual.createPrefilledIssueUrl,
    DEFAULT_ISSUE_REPOSITORY: actual.DEFAULT_ISSUE_REPOSITORY,
    // Issue #4649 (review ①): real class — ChatAgent throws it from
    // setTurnPending and the tests below assert instanceof on the exact
    // class the production import resolves to.
    TurnSupersededError: actual.TurnSupersededError,
    LiveInputRejectedError: actual.LiveInputRejectedError,
    REACTIONS: actual.REACTIONS,
    // Issue #4391: real policy — the reset+replay bounding under test.
    EmptyTurnRetryPolicy: actual.EmptyTurnRetryPolicy,
    MessageBuilder: vi.fn(class {
      buildStableContext = vi.fn(() => 'Stable shared instructions');
      // Issue #4391 (§6 history re-injection): append the chat-history
      // context (when present) to the built content so tests can verify the
      // consume-once stash actually flowed into the pushed payload.
      // Issue #4391 (part 3 review nit): mirror the production builder's TWO
      // history sections (chat history + persisted history) so tests can also
      // catch duplicated context in the pushed payload — the single-section
      // stub below rendered persistedHistoryContext invisible here.
      buildEnhancedContent = vi.fn((input: any) => {
        const sections = [input.text];
        if (input.persistedHistoryContext) {
          sections.push(`## Previous Session Context\n\n${input.persistedHistoryContext}`);
        }
        if (input.chatHistoryContext) {
          sections.push(`## Recent Chat History\n\n${input.chatHistoryContext}`);
        }
        return sections.join('\n');
      });
    }),
    MessageChannel: vi.fn(class {
      push = vi.fn().mockReturnValue(true);
      close = vi.fn();
      generator = vi.fn(() =>
        (async function* () {
          /* empty */
        })()
      );
    }),
    RestartManager: vi.fn(class {
      recordSuccess = vi.fn();
      recordFailure = vi.fn();
      shouldRestart = vi.fn(() => ({
        allowed: false,
        reason: 'max_restarts_exceeded',
        restartCount: 3,
      }));
      reset = vi.fn();
      clearAll = vi.fn();
    }),
    ConversationOrchestrator: vi.fn(class {
      setThreadRoot = vi.fn();
      getThreadRoot = vi.fn(() => 'thread-root-123');
      deleteThreadRoot = vi.fn();
      clearAll = vi.fn();
    }),
    // Issue #2920: Real implementations for startup failure detection
    isStartupFailure: (messageCount: number, elapsedMs: number) => {
      return messageCount === 0 && elapsedMs < 10_000;
    },
    getErrorStderr: (error: unknown) => {
      if (error instanceof Error) {
        return (error as any).__stderr__;
      }
      return undefined;
    },
    tagErrorCategory: actual.tagErrorCategory,
    isEgressConnectivityFailure: actual.isEgressConnectivityFailure,
    automaticReplayBlock: actual.automaticReplayBlock,
  };
});

// Mock debug-group-service (Issue #3809)
const mockGetDebugGroup = vi.fn<(chatId?: string) => { chatId: string; setAt: number } | null>(
  () => null
);
vi.mock('../services/debug-group-service.js', () => ({
  getDebugGroupService: vi.fn(() => ({
    getDebugGroup: mockGetDebugGroup,
    setDebugGroup: vi.fn(),
    clearDebugGroup: vi.fn(),
    isDebugGroup: vi.fn(),
  })),
}));

import { ChatAgent, HEARTBEAT_TIMER_SILENCE_MS, PROGRESS_HEARTBEAT_TICK_MS } from './chat-agent.js';
import { currentDeliveryTaskId } from './delivery-task-context.js';
import { createChannelCallbacksFactory, createDefaultMessageHandler } from '../utils/channel-handlers.js';
import { registerFeishuInputSource, readVerifiedInputSource } from './input-provenance.js';
import { readActiveVerifiedTurn } from './verified-turn.js';
import type { WiredContext } from '../channel-lifecycle-manager.js';
import { MessageRouter, TurnSupersededError, LiveInputRejectedError,
  type IChannel, type OutgoingMessage, type IncomingMessage, type StreamingUserMessage } from '@disclaude/core';
import type { Logger } from 'pino';
import { ServiceTurnRecoveryStore } from '../service-turn-recovery.js';
import { AgentPoolMessageHandler } from '../messaging/agent-pool-handler.js';

const createMockCallbacks = () => ({
  sendMessage: vi.fn().mockResolvedValue(undefined),
  sendCard: vi.fn().mockResolvedValue(undefined),
  sendFile: vi.fn().mockResolvedValue(undefined),
  onDone: vi.fn().mockResolvedValue(undefined),
  getCapabilities: vi.fn(),
  getChatHistory: vi.fn().mockResolvedValue(undefined),
});

const turnEvents = (agent: ChatAgent, state: string) => {
  const { logger } = agent as any;
  return [...logger.info.mock.calls, ...logger.warn.mock.calls, ...logger.error.mock.calls]
    .map(([event]) => event)
    .filter(event => event?.event === 'agent_turn' && event.state === state);
};

describe('disposed query reconnect ownership', () => {
  it.each(['before-decision', 'backoff', 'notice'] as const)('does not reconnect when disposed at %s', async phase => {
    vi.useFakeTimers();
    const gate = () => { let release!: () => void; const promise = new Promise<void>(resolve => { release = resolve; }); return { promise, release }; };
    const decision = gate(), entered = gate(), delivery = gate();
    const callbacks = createMockCallbacks();
    const agent = new ChatAgent({ chatId: 'disposed-reconnect', callbacks, apiKey: 'key', model: 'model' });
    const internal = agent as any;
    const start = vi.spyOn(internal, 'startAgentLoop').mockImplementation(() => {});
    internal.isSessionActive = true;
    internal.queryHandle = { close: vi.fn(), cancel: vi.fn() };
    internal.restartManager.shouldRestart.mockImplementation(() => {
      decision.release(); return { allowed: true, restartCount: 1, waitMs: phase === 'backoff' ? 5000 : 0 };
    });
    callbacks.sendMessage.mockImplementation(async (_chat, message) => {
      if ((phase === 'before-decision' && message === 'Partial evidence') ||
          (phase === 'notice' && message.includes('会话正在重新连接'))) { entered.release(); await delivery.promise; }
    });
    const iterator = (async function* () {
      if (phase === 'before-decision') { yield { parsed: { type: 'text', content: 'Partial evidence' } }; }
      throw new Error('injected unexpected native stream failure');
    })();
    const loop = internal.processIterator(iterator);
    try {
      if (phase === 'backoff') { await decision.promise; }
      else { await entered.promise; }
      ChatAgent.prototype.dispose.call(agent);
      delivery.release(); await vi.advanceTimersByTimeAsync(5000); await loop;
      expect(start).not.toHaveBeenCalled();
      if (phase === 'before-decision') { expect(internal.restartManager.shouldRestart).not.toHaveBeenCalled(); }
    } finally {
      delivery.release(); ChatAgent.prototype.dispose.call(agent);
      await vi.runOnlyPendingTimersAsync(); await loop; vi.useRealTimers();
    }
  });

  it('refuses a late internal start callback after disposal', async () => {
    const agent = new ChatAgent({ chatId: 'late-disposed-start', callbacks: createMockCallbacks(), apiKey: 'key', model: 'model' });
    ChatAgent.prototype.dispose.call(agent);
    await (agent as any).startAgentLoop();
    expect((agent as any).createQueryStream).not.toHaveBeenCalled();
    ChatAgent.prototype.dispose.call(agent);
  });
});

describe('ChatAgent (service)', () => {
  let chatAgent: InstanceType<typeof ChatAgent>;
  let callbacks: ReturnType<typeof createMockCallbacks>;

  beforeEach(() => {
    vi.clearAllMocks();
    callbacks = createMockCallbacks();
    chatAgent = new ChatAgent({
      chatId: 'oc_test_chat',
      callbacks,
      apiKey: 'test-key',
      model: 'test-model',
      apiProtocol: 'anthropic',
      apiBaseUrl: 'https://api.example.com',
    });
  });

  describe('constructor', () => {
    it('confirms capacity waiting only after accepting the original message and keeps its topic', async () => {
      const handle = { close: vi.fn(), cancel: vi.fn(), capacityQueued: true, inputDelivery: 'queued' };
      let finish!: () => void;
      (chatAgent as any).createQueryStream.mockReturnValue({ handle,
        iterator: (async function* () { await new Promise<void>(resolve => { finish = resolve; }); })() });
      try {
        await chatAgent.processMessage({ chatId: 'oc_test_chat', payload: 'Retained input', messageId: 'waiting-source',
          senderOpenId: 'original-actor', threadRootId: 'original-topic' });
        expect(callbacks.sendMessage).toHaveBeenCalledExactlyOnceWith('oc_test_chat', expect.stringContaining('无需重新发送'), 'original-topic');
        expect(chatAgent.hasPendingWork).toBe(true);
        expect(chatAgent.hasAdmittedInput('waiting-source')).toBe(true);
        expect(chatAgent.hasAdmittedInput('unknown-source')).toBe(false);
        const [[input]] = (chatAgent as any).channel.push.mock.calls;
        expect(input).toMatchObject({ correlation: { sourceMessageId: 'waiting-source' },
          inputContext: { actorId: 'original-actor', chatId: 'oc_test_chat', sourceMessageId: 'waiting-source', threadRootId: 'original-topic' },
          message: { content: expect.stringContaining('Retained input') } });
        expect((chatAgent as any).pendingTurnAnchors).toEqual(['original-topic']);
        expect(turnEvents(chatAgent, 'completed')).toHaveLength(0);
        expect((chatAgent as any).restartManager.recordSuccess).not.toHaveBeenCalled();
      } finally { chatAgent.reset(); finish?.(); ChatAgent.prototype.dispose.call(chatAgent); }
    });

    it('does not confirm capacity queuing for a rejected channel input', async () => {
      let finish!: () => void;
      (chatAgent as any).createQueryStream.mockReturnValue({
        handle: { close: vi.fn(), cancel: vi.fn(), capacityQueued: true },
        iterator: (async function* () { await new Promise<void>(resolve => { finish = resolve; }); })(),
      });
      try {
        await (chatAgent as any).startAgentLoop();
        (chatAgent as any).channel.push.mockReturnValue(false);
        await chatAgent.processMessage({ chatId: 'oc_test_chat', payload: 'Not accepted', messageId: 'rejected-source', threadRootId: 'original-topic' });
        expect(callbacks.sendMessage.mock.calls.some(([, text]) => text.includes('无需重新发送'))).toBe(false);
        await expect(chatAgent.turnCompleteFor('rejected-source')).rejects.toThrow('Channel closed');
        expect(chatAgent.hasAdmittedInput('rejected-source')).toBe(false);
      } finally { chatAgent.reset(); finish?.(); ChatAgent.prototype.dispose.call(chatAgent); }
    });

    it('hands the backend the #5434-guarded channel FIFO at session start', async () => {
      const guard = vi.spyOn(ChatAgent.prototype as any, 'guardChannelFifo');
      try {
        await (chatAgent as any).startAgentLoop();
        expect(guard).toHaveBeenCalledTimes(1);
        expect((chatAgent as any).createQueryStream.mock.calls[0][0])
          .toBe(guard.mock.results[0].value);
      } finally {
        guard.mockRestore();
        chatAgent.reset();
        ChatAgent.prototype.dispose.call(chatAgent);
      }
    });

    it('settles a capacity rejection with a channel notice and lets a later retry start', async () => {
      const rejection = Object.assign(new Error('LLM daily 的等待队列已满（64）；这条消息未被接收，请结束一个会话后重新发送。'),
        { code: 'LLM_SESSION_LIMIT' });
      const query = (chatAgent as any).createQueryStream;
      query.mockImplementationOnce(() => { throw rejection; });
      try {
        await expect(chatAgent.processMessage({ chatId: 'oc_test_chat', payload: 'first', messageId: 'full' })).resolves.toBeUndefined();
        await expect(chatAgent.turnCompleteFor('full')).rejects.toBe(rejection);
        expect(callbacks.sendMessage).toHaveBeenCalledWith('oc_test_chat', expect.stringContaining('未被接收'), 'full');
        expect(callbacks.onDone).toHaveBeenCalledWith('oc_test_chat', 'full');
        expect((chatAgent as any).restartManager.recordSuccess).not.toHaveBeenCalled();
        expect(query).toHaveBeenCalledTimes(1);
        await chatAgent.processMessage({ chatId: 'oc_test_chat', payload: 'retry', messageId: 'retry' });
        expect(query).toHaveBeenCalledTimes(2);
      } finally { chatAgent.reset(); ChatAgent.prototype.dispose.call(chatAgent); }
    });
    it.each([false, true])('rejects the owning completion on async delivery failure (once=%s)', async once => {
      const agent = new ChatAgent({ chatId: 'failed-input-chat', callbacks: createMockCallbacks(), apiKey: 'test', model: 'test' });
      (agent as any).isAgentTeamsEnabled = () => false;
      let emit!: () => void;
      (agent as any).createQueryStream = () => ({ handle: { close: vi.fn(), cancel: vi.fn() },
        iterator: (async function* () {
          await new Promise<void>(resolve => { emit = resolve; });
          yield { parsed: { type: 'result', content: 'Async question was not delivered',
            terminationDetail: 'Async question was not delivered', terminatedReason: 'turn_failed' }, raw: {} };
        })(),
      });
      try {
        const run = once ? agent.runOnce('failed-input-chat', 'Ask a question', 'original-failed-message')
          : agent.processMessage({ chatId: 'failed-input-chat', payload: 'Ask a question', messageId: 'original-failed-message' });
        await vi.waitFor(() => expect(agent.turnCompleteFor('original-failed-message')).toBeDefined());
        const outcome = expect(once ? run : agent.turnCompleteFor('original-failed-message'))
          .rejects.toMatchObject({ name: 'ProviderTurnFailedError', message: 'Async question was not delivered' });
        emit();
        await outcome;
        expect((agent as any).restartManager.recordSuccess).not.toHaveBeenCalled();
        const failedLog = (agent as any).logger.info.mock.calls.find(([entry]: any[]) => entry?.event === 'agent_turn' && entry.state === 'failed');
        expect(failedLog).toBeDefined();
      } finally { emit?.(); agent.reset(); ChatAgent.prototype.dispose.call(agent); }
    });

    it.each([true, false])('keeps delayed async-answer admission in the original generation/topic (channel accepts=%s)', async accepts => {
      const localCallbacks = { ...createMockCallbacks(), requestAgentInput: vi.fn().mockResolvedValue(undefined) };
      const agent = new ChatAgent({ chatId: 'async-chat', callbacks: localCallbacks, apiKey: 'test', model: 'test' });
      let finish!: () => void;
      const query = vi.fn((_input, _options) => ({ handle: { close: vi.fn(), cancel: vi.fn() },
        iterator: (async function* () { await new Promise<void>(resolve => { finish = resolve; }); })() }));
      (agent as any).createQueryStream = query;
      const context = { chatId: 'async-chat', actorId: 'original-actor', sourceMessageId: 'om-original', threadRootId: 'om-topic' };
      const request = { kind: 'async-message', requestId: 'question', threadId: 'native-thread', turnId: 'original-turn', itemId: 'question',
        isBlocking: false, signal: new AbortController().signal, questions: [], respond: vi.fn() } as import('@disclaude/core').AgentInputRequest;
      try {
        await agent.processMessage({ chatId: 'async-chat', payload: 'Original task', messageId: 'om-original', senderOpenId: context.actorId,
          threadRootId: context.threadRootId });
        const options = query.mock.calls[0][1] as import('@disclaude/core').AgentQueryOptions;
        await options.onUserInput!(request, context);
        expect(localCallbacks.requestAgentInput).toHaveBeenCalledExactlyOnceWith(request, context);
        const { channel } = agent as any;
        channel.push.mockReturnValue(accepts);
        const submission = options.onAsyncUserInputAnswer!(request, 'Submitted answers', context);
        if (accepts) {
          await submission;
          const [input] = channel.push.mock.calls.at(-1);
          expect(input.message.content).toContain('Submitted answers');
          expect(input.correlation.sourceMessageId).toMatch(/^msg-async-/);
          expect(input.inputContext).toMatchObject({ actorId: context.actorId, chatId: context.chatId, threadRootId: context.threadRootId });
          expect((agent as any).pendingTurnAnchors.at(-1)).toBe('om-topic');
          await options.onAsyncUserInputAnswer!(request, 'Duplicate answer', context);
          expect(channel.push).toHaveBeenCalledTimes(2);
        } else { await expect(submission).rejects.toThrow(/not admitted/); }
        agent.reset();
        await expect(options.onAsyncUserInputAnswer!(request, 'Stale answer', context)).rejects.toThrow(/no longer available/);
      } finally { finish?.(); agent.reset(); ChatAgent.prototype.dispose.call(agent); }
    });

    it('exports an async-question capability probe that tracks once-mode and session generation (#5467)', async () => {
      const localCallbacks = { ...createMockCallbacks(), requestAgentInput: vi.fn().mockResolvedValue(undefined) };
      const agent = new ChatAgent({ chatId: 'capable-chat', callbacks: localCallbacks, apiKey: 'test', model: 'test' });
      let finish!: () => void;
      const query = vi.fn((_input, _options) => ({ handle: { close: vi.fn(), cancel: vi.fn() },
        iterator: (async function* () { await new Promise<void>(resolve => { finish = resolve; }); })() }));
      (agent as any).createQueryStream = query;
      try {
        await agent.processMessage({ chatId: 'capable-chat', payload: 'Original task', messageId: 'cap-1' });
        const options = query.mock.calls[0][1] as import('@disclaude/core').AgentQueryOptions;
        expect(options.asyncUserInputCapable).toBeTypeOf('function');
        // Live session, not once-mode: capability on.
        expect(options.asyncUserInputCapable!()).toBe(true);
        // The same conditions that reject async answers at runtime (once-mode,
        // superseded generation) must switch the probe off — the prompt note
        // follows it instead of the model hitting a runtime rejection.
        (agent as any).onceMode = true;
        expect(options.asyncUserInputCapable!()).toBe(false);
        (agent as any).onceMode = false;
        (agent as any).sessionGeneration = (agent as any).sessionGeneration + 5;
        expect(options.asyncUserInputCapable!()).toBe(false);
      } finally { finish?.(); agent.reset(); ChatAgent.prototype.dispose.call(agent); }
    });

    it.each([null, 'om-explicit-root'])('preserves an explicit native-input anchor through a delayed answer (%s)', async replyRootId => {
      const cb = { ...createMockCallbacks(), requestAgentInput: vi.fn().mockResolvedValue(undefined) };
      const agent = new ChatAgent({ chatId: 'anchor-chat', callbacks: cb, apiKey: 'test', model: 'test' });
      let finish!: () => void;
      const query = vi.fn((_input, _options) => ({ handle: { close: vi.fn(), cancel: vi.fn() },
        iterator: (async function* () { await new Promise<void>(resolve => { finish = resolve; }); })() }));
      (agent as any).createQueryStream = query;
      const request = { kind: 'async-message', requestId: 'question', threadId: 'native-thread', turnId: 'native-turn', itemId: 'question',
        isBlocking: false, signal: new AbortController().signal, questions: [], respond: vi.fn() } as import('@disclaude/core').AgentInputRequest;
      try {
        await agent.processMessage({ chatId: 'anchor-chat', payload: 'Attachment task', messageId: 'internal-file',
          senderOpenId: 'original-actor', threadRootId: 'stale-topic', replyRootId });
        const { channel } = agent as any;
        const context = channel.push.mock.calls[0][0].inputContext;
        expect(context.replyRootId).toBe(replyRootId);
        expect(context.threadRootId).toBe(replyRootId ?? undefined);
        const options = query.mock.calls[0][1] as import('@disclaude/core').AgentQueryOptions;
        await options.onUserInput!(request, context);
        expect(cb.requestAgentInput).toHaveBeenCalledExactlyOnceWith(request, context);
        await options.onAsyncUserInputAnswer!(request, 'Answer', context);
        const [answer] = channel.push.mock.calls.at(-1);
        expect(answer.inputContext.replyRootId).toBe(replyRootId);
        expect(answer.inputContext.threadRootId).toBe(replyRootId ?? undefined);
        expect((agent as any).pendingTurnAnchors.at(-1)).toBe(replyRootId);
      } finally { finish?.(); agent.reset(); ChatAgent.prototype.dispose.call(agent); }
    });

    it.each([true, false])('preserves source identity through channel routing into native input (router=%s)', async routed => {
      let finish!: () => void;
      const agent = chatAgent;
      (agent as any).createQueryStream = () => ({ handle: { close: vi.fn(), cancel: vi.fn() },
        iterator: (async function* () { await new Promise<void>(resolve => { finish = resolve; }); })() });
      const agentPool = { getOrCreateChatAgent: () => agent };
      const router = new MessageRouter({ handler: new AgentPoolMessageHandler({ agentPool,
        callbacksFactory: () => callbacks, logger: (agent as any).logger }) });
      const channel = { sendMessage: vi.fn() } as unknown as IChannel;
      const context = { inputMessageRouter: routed ? router : undefined,
        agentPool, callbacks: () => callbacks,
        logger: (agent as any).logger } as unknown as WiredContext;
      const handle = createDefaultMessageHandler(channel, context, { channelName: 'Feishu' });
      const incoming: IncomingMessage = { messageId: 'om-media-file', chatId: 'oc_test_chat', userId: 'ou-original',
        content: 'Review this file', messageType: 'file', metadata: { threadRootId: 'om-topic' } };
      registerFeishuInputSource(incoming, 'om-media', 'user');
      try {
        await handle(incoming);
        await vi.waitFor(() => expect((agent as any).channel.push).toHaveBeenCalledOnce());
        const [[input]] = (agent as any).channel.push.mock.calls;
        expect(readVerifiedInputSource(input.inputContext)).toMatchObject({ chatId: 'oc_test_chat', actorId: 'ou-original',
          inputMessageId: 'om-media-file', sourceMessageId: 'om-media', threadRootId: 'om-topic' });
        expect(input.message.content).not.toContain('verifiedFeishuInput');
      } finally { finish?.(); agent.reset(); ChatAgent.prototype.dispose.call(agent); }
    });

    it('serves a verified human turn only while its native turn runs, never a queued input (Issue #5549)', async () => {
      let firstTurnEvent!: () => void;
      let endFirstTurn!: () => void;
      const agent = chatAgent;
      (agent as any).createQueryStream = () => ({ handle: { close: vi.fn(), cancel: vi.fn() },
        iterator: (async function* () {
          await new Promise<void>(resolve => { firstTurnEvent = resolve; });
          yield { parsed: { type: 'text', content: 'working' }, raw: {} };
          await new Promise<void>(resolve => { endFirstTurn = resolve; });
          yield { parsed: { type: 'result', content: '✅ Complete' }, raw: {} };
        })() });
      const agentPool = { getOrCreateChatAgent: () => agent };
      const router = new MessageRouter({ handler: new AgentPoolMessageHandler({ agentPool,
        callbacksFactory: () => callbacks, logger: (agent as any).logger }) });
      const channel = { sendMessage: vi.fn() } as unknown as IChannel;
      const context = { inputMessageRouter: router, agentPool, callbacks: () => callbacks,
        logger: (agent as any).logger } as unknown as WiredContext;
      const handle = createDefaultMessageHandler(channel, context, { channelName: 'Feishu' });
      const incoming = (messageId: string, userId: string, content: string): IncomingMessage =>
        ({ messageId, chatId: 'oc_test_chat', userId, content, messageType: 'text' });
      const first = incoming('om-turn-first', 'ou-first-actor', 'Run the check');
      const second = incoming('om-turn-second', 'ou-second-actor', 'Then run the other one');
      registerFeishuInputSource(first, 'om-turn-first-source', 'user');
      registerFeishuInputSource(second, 'om-turn-second-source', 'user');
      try {
        await handle(first);
        await vi.waitFor(() => expect((agent as any).channel.push).toHaveBeenCalledOnce());
        // Queued for the iterator but not yet taken up: no turn is being served.
        expect(readActiveVerifiedTurn('oc_test_chat')).toBeUndefined();
        firstTurnEvent();
        await vi.waitFor(() => expect(readActiveVerifiedTurn('oc_test_chat')).toMatchObject(
          { chatId: 'oc_test_chat', actorId: 'ou-first-actor', sourceMessageId: 'om-turn-first-source' }));
        await handle(second);
        await vi.waitFor(() => expect((agent as any).channel.push).toHaveBeenCalledTimes(2));
        // The second input waits behind the running turn and must not replace its identity.
        expect(readActiveVerifiedTurn('oc_test_chat')).toMatchObject({ actorId: 'ou-first-actor' });
        endFirstTurn();
        // The settled turn is no longer served: a later CLI call cannot ride on it.
        await vi.waitFor(() => expect(readActiveVerifiedTurn('oc_test_chat')).toBeUndefined());
      } finally {
        firstTurnEvent?.(); endFirstTurn?.();
        (agent as any).activeTurnMessageId = undefined;
        agent.reset(); ChatAgent.prototype.dispose.call(agent);
      }
    });

    it('never registers a turn whose input carries no verified source (Issue #5549)', async () => {
      const cb = { ...createMockCallbacks(), requestAgentInput: vi.fn().mockResolvedValue(undefined) };
      const agent = new ChatAgent({ chatId: 'unverified-chat', callbacks: cb, apiKey: 'test', model: 'test' });
      let firstTurnEvent!: () => void;
      let endTurn!: () => void;
      (agent as any).createQueryStream = () => ({ handle: { close: vi.fn(), cancel: vi.fn() },
        iterator: (async function* () {
          await new Promise<void>(resolve => { firstTurnEvent = resolve; });
          yield { parsed: { type: 'text', content: 'working' }, raw: {} };
          await new Promise<void>(resolve => { endTurn = resolve; });
          yield { parsed: { type: 'result', content: '✅ Complete' }, raw: {} };
        })() });
      try {
        // A sender ID without an in-process verified source is only a label.
        await agent.processMessage({ chatId: 'unverified-chat', payload: 'Run the check', messageId: 'om-unverified',
          senderOpenId: 'ou-claimed-actor' });
        firstTurnEvent();
        await vi.waitFor(() => expect((agent as any).activeTurnMessageId).toBe('om-unverified'));
        expect(readActiveVerifiedTurn('unverified-chat')).toBeUndefined();
        endTurn();
        await vi.waitFor(() => expect((agent as any).activeTurnMessageId).toBeUndefined());
      } finally { firstTurnEvent?.(); endTurn?.(); agent.reset(); ChatAgent.prototype.dispose.call(agent); }
    });

    it('rejects asynchronous questions for a one-shot task before claiming card delivery', async () => {
      const localCallbacks = { ...createMockCallbacks(), requestAgentInput: vi.fn().mockResolvedValue(undefined) };
      const agent = new ChatAgent({ chatId: 'once-chat', callbacks: localCallbacks, apiKey: 'test', model: 'test' });
      (agent as any).onceMode = true;
      (agent as any).startAgentLoop();
      const options = (agent as any).createSdkOptions.mock.results[0].value as import('@disclaude/core').AgentQueryOptions;
      try {
        await expect(options.onUserInput!({ kind: 'async-message' } as import('@disclaude/core').AgentInputRequest,
          { chatId: 'once-chat', actorId: 'owner', sourceMessageId: 'source' })).rejects.toThrow(/cannot answer/);
        expect(localCallbacks.requestAgentInput).not.toHaveBeenCalled();
      } finally { agent.reset(); ChatAgent.prototype.dispose.call(agent); }
    });

    it('uses injected message callbacks without selecting a backend policy', async () => {
      const core = await import('@disclaude/core');
      const actual = await vi.importActual<typeof core>('@disclaude/core');
      const options = { buildStableToolsSection: () => 'Injected instructions' };
      const agent = new ChatAgent({
        chatId: 'policy-chat', callbacks, apiKey: 'test', model: 'test',
        messageBuilderOptions: options,
      });
      const injected = vi.mocked(core.MessageBuilder).mock.calls.at(-1)?.[0];
      expect(injected).toBe(options);
      expect(new actual.MessageBuilder(injected).buildEnhancedContent({
        text: 'Question', messageId: 'm1',
      }, 'policy-chat')).toContain('Injected instructions');
      ChatAgent.prototype.dispose.call(agent);
    });

    it('applies an injected query policy when starting a session', () => {
      const configureQueryOptions = vi.fn((options) => ({ ...options, model: 'configured-model' }));
      const agent = new ChatAgent({
        chatId: 'policy-chat', callbacks, apiKey: 'test', model: 'test', configureQueryOptions,
      });
      (agent as any).startAgentLoop();
      const original = (agent as any).createSdkOptions.mock.results[0].value;
      expect(configureQueryOptions).toHaveBeenCalledExactlyOnceWith(original);
      expect((agent as any).createQueryStream).toHaveBeenCalledWith(
        expect.anything(), { ...original, model: 'configured-model', onActivity: expect.any(Function) },
      );
      expect(original).not.toHaveProperty('model');
      ChatAgent.prototype.dispose.call(agent);
    });

    it('uses an isolated provider session key while remaining bound to the real chat (#4812)', async () => {
      const agent = new ChatAgent({ chatId: 'oc_test_chat', callbacks, apiKey: 'test', model: 'test', apiProtocol: 'anthropic', sdkSessionKey: 'oc_test_chat::schedule:tick-1' });
      await agent.processMessage({ chatId: 'oc_test_chat', payload: 'run', messageId: 'tick-1' });
      expect((agent as any).createSdkOptions).toHaveBeenCalledWith(expect.objectContaining({ sessionKey: 'oc_test_chat::schedule:tick-1' }));
      expect(agent.getChatId()).toBe('oc_test_chat');
      agent.reset();
      expect((agent as any).sdkProvider.forgetSession).toHaveBeenCalledWith('oc_test_chat::schedule:tick-1');
      ChatAgent.prototype.dispose.call(agent);
    });
    it('should create a ChatAgent with bound chatId', () => {
      expect(chatAgent.getChatId()).toBe('oc_test_chat');
    });

    it('should have type "chat"', () => {
      expect(chatAgent.type).toBe('chat');
    });

    it('should have name "ChatAgent"', () => {
      expect(chatAgent.name).toBe('ChatAgent');
    });
  });

  describe('getChatId', () => {
    it('should return the bound chatId', () => {
      const p = new ChatAgent({
        chatId: 'oc_another_chat',
        callbacks,
        apiKey: 'key',
        model: 'model',
        apiProtocol: 'anthropic',
      });
      expect(p.getChatId()).toBe('oc_another_chat');
    });
  });

  describe('start', () => {
    it('should resolve immediately (no-op)', async () => {
      await expect(chatAgent.start()).resolves.toBeUndefined();
    });
  });

  describe('hasActiveSession / getActiveSessionCount', () => {
    it('should return false and 0 initially', () => {
      expect(chatAgent.hasActiveSession()).toBe(false);
      expect(chatAgent.getActiveSessionCount()).toBe(0);
    });
  });

  describe('stop', () => {
    it('should return false when no active query', () => {
      expect(chatAgent.stop()).toBe(false);
    });

    it('should return false for wrong chatId', () => {
      expect(chatAgent.stop('oc_wrong')).toBe(false);
    });
  });

  describe('reset', () => {
    it('should clear session state', () => {
      chatAgent.reset();
      expect(chatAgent.hasActiveSession()).toBe(false);
    });

    it('should forget provider-side session state keyed by the bound chatId (#4644)', () => {
      chatAgent.reset();
      // The codex provider's forgetSession clears the governor registration +
      // evicted-thread stash so a /reset cannot be undone by eviction-resume.
      expect((chatAgent as any).sdkProvider.forgetSession).toHaveBeenCalledWith('oc_test_chat');
    });

    it('should NOT forget provider session state when reset targets another chatId', () => {
      chatAgent.reset('oc_wrong');
      expect((chatAgent as any).sdkProvider.forgetSession).not.toHaveBeenCalled();
    });

    it('should ignore reset for wrong chatId', () => {
      chatAgent.reset();
      chatAgent.reset('oc_wrong');
      expect(chatAgent.getChatId()).toBe('oc_test_chat');
    });

    it('should handle multiple resets without error', () => {
      chatAgent.reset();
      chatAgent.reset();
      chatAgent.reset();
    });
  });

  describe('processMessage', () => {
    it('sends stable guidance once per admitted query and refreshes it for changed capabilities/reset (#5019)', async () => {
      let release!: () => void;
      const parked = new Promise<void>(resolve => { release = resolve; });
      (chatAgent as any).createQueryStream.mockImplementation(() => ({
        handle: { close: vi.fn(), cancel: vi.fn() },
        iterator: (async function* () { await parked; })(),
      }));
      try {
        await chatAgent.processMessage({ chatId: 'oc_test_chat', payload: 'First', messageId: 'context-1' });
        await chatAgent.processMessage({ chatId: 'oc_test_chat', payload: 'Second', messageId: 'context-2' });
        const pushed = (chatAgent as any).channel.push.mock.calls;
        expect(pushed[0][0].continuationContext).toBeUndefined();
        expect(pushed[1][0].continuationContext).toBe('Stable shared instructions');
        callbacks.getCapabilities.mockReturnValue({ supportsCard: false });
        await chatAgent.processMessage({ chatId: 'oc_test_chat', payload: 'Third', messageId: 'context-3' });
        await chatAgent.processMessage({ chatId: 'oc_test_chat', payload: 'Fourth', messageId: 'context-4' });
        chatAgent.reset();
        await chatAgent.processMessage({ chatId: 'oc_test_chat', payload: 'Fresh query', messageId: 'context-5' });
        const { calls } = (chatAgent as any).messageBuilder.buildEnhancedContent.mock;
        expect(calls.map((call: any[]) => call[0].includeStableContext)).toEqual([true, false, true, false, true]);
      } finally {
        ChatAgent.prototype.dispose.call(chatAgent);
        release();
      }
    });

    it('does not consume stable guidance on a rejected push or a minimal skill command', async () => {
      let release!: () => void;
      const parked = new Promise<void>(resolve => { release = resolve; });
      (chatAgent as any).createQueryStream.mockImplementation(() => ({
        handle: { close: vi.fn(), cancel: vi.fn() },
        iterator: (async function* () { await parked; })(),
      }));
      try {
        (chatAgent as any).startAgentLoop();
        (chatAgent as any).channel.push.mockReturnValueOnce(false);
        await chatAgent.processMessage({ chatId: 'oc_test_chat', payload: 'Rejected', messageId: 'context-rejected' });
        await chatAgent.processMessage({ chatId: 'oc_test_chat', payload: '/example', messageId: 'context-skill' });
        await chatAgent.processMessage({ chatId: 'oc_test_chat', payload: 'Ordinary', messageId: 'context-accepted' });
        await chatAgent.processMessage({ chatId: 'oc_test_chat', payload: 'Follow-up', messageId: 'context-followup' });
        const { calls } = (chatAgent as any).messageBuilder.buildEnhancedContent.mock;
        expect(calls.map((call: any[]) => call[0].includeStableContext)).toEqual([true, true, true, false]);
      } finally {
        ChatAgent.prototype.dispose.call(chatAgent);
        release();
      }
    });

    it('injects one bounded history section on the first message and none on later turns (#4795)', async () => {
      callbacks.getChatHistory.mockResolvedValue('stored snapshot' as never);
      await chatAgent.processMessage({ chatId: 'oc_test_chat', payload: 'first', messageId: 'history-1', chatHistoryContext: 'explicit first snapshot' });
      await chatAgent.processMessage({ chatId: 'oc_test_chat', payload: 'second', messageId: 'history-2', chatHistoryContext: 'repeated receive-time snapshot' });
      const builder = (chatAgent as any).messageBuilder.buildEnhancedContent;
      expect(builder.mock.calls[0][0].chatHistoryContext).toBe('explicit first snapshot');
      expect(builder.mock.calls[0][0].persistedHistoryContext).toBeUndefined();
      expect(builder.mock.calls[1][0].chatHistoryContext).toBeUndefined();
      expect(builder.mock.calls[1][0].persistedHistoryContext).toBeUndefined();
      expect(callbacks.getChatHistory).toHaveBeenCalledTimes(1);
      ChatAgent.prototype.dispose.call(chatAgent);
    });
    it('passes pending-question eligibility to the message builder', async () => {
      const agent = new ChatAgent({ chatId: 'eligible-mention', callbacks, apiKey: 'key', model: 'model', apiProtocol: 'anthropic' });
      await agent.processMessage({
        chatId: 'eligible-mention',
        payload: '',
        messageId: 'empty-mention',
        chatHistoryContext: 'history snapshot',
        pendingQuestionEligible: true,
      });

      expect((agent as any).messageBuilder.buildEnhancedContent).toHaveBeenCalledWith(
        expect.objectContaining({ pendingQuestionEligible: true }),
        'eligible-mention',
        undefined,
      );
      ChatAgent.prototype.dispose.call(agent);
    });
    it('should ignore messages for wrong chatId', () => {
      void chatAgent.processMessage({ chatId: 'oc_wrong', payload: 'hello', messageId: 'msg_1' });
      expect(chatAgent.hasActiveSession()).toBe(false);
    });

    it('should start a session when processing first message', () => {
      void chatAgent.processMessage({
        chatId: 'oc_test_chat',
        payload: 'hello',
        messageId: 'msg_1',
      });
      expect(chatAgent.hasActiveSession()).toBe(true);
    });

    it('acknowledges ordinary input queued behind an active turn', async () => {
      const push = vi.fn().mockReturnValue(true);
      (chatAgent as any).channel = { push, close: vi.fn() };
      (chatAgent as any).isSessionActive = true;
      (chatAgent as any).isProcessingMessage = true;
      (chatAgent as any).sdkProvider.name = 'codex';

      await chatAgent.processMessage({
        chatId: 'oc_test_chat',
        payload: 'follow-up',
        messageId: 'msg_queued',
      });

      expect(push).toHaveBeenCalledTimes(1);
      expect(callbacks.sendMessage).toHaveBeenCalledWith(
        'oc_test_chat',
        expect.stringContaining('已排队'),
        undefined
      );
    });
  });

  describe('runOnce', () => {
    async function completeOwnedOnce(): Promise<void> {
      let publish!: () => void;
      (chatAgent as any).isAgentTeamsEnabled = () => false;
      (chatAgent as any).createQueryStream = () => ({
        handle: { close: vi.fn(), cancel: vi.fn() },
        iterator: (async function* () {
          await new Promise<void>(resolve => { publish = resolve; });
          yield { parsed: { type: 'text', content: 'Owned successful result' }, raw: {} };
          yield { parsed: { type: 'result', content: '✅ Complete' }, raw: {} };
        })(),
      });
      const run = chatAgent.runOnce('oc_test_chat', 'hello', 'msg_1');
      await vi.waitFor(() => expect((chatAgent as any).channel.push).toHaveBeenCalled());
      publish();
      await run;
    }

    it('rejects a fast iterator end instead of reporting one-shot success', async () => {
      await expect(chatAgent.runOnce('oc_test_chat', 'hello', 'fast-empty')).rejects.toThrow();
      expect((chatAgent as any).onceMode).toBe(false);
    });

    it('should throw when chatId does not match bound chatId', async () => {
      await expect(chatAgent.runOnce('oc_wrong', 'hello', 'msg_1')).rejects.toThrow(
        'cannot execute for oc_wrong'
      );
    });

    it('should complete successfully for matching chatId', async () => {
      await expect(completeOwnedOnce()).resolves.toBeUndefined();
    });

    it('should set onceMode during execution', async () => {
      // Verify onceMode is cleaned up after execution
      await completeOwnedOnce();
      expect((chatAgent as any).onceMode).toBe(false);
    });
  });

  describe('dispose', () => {
    it('should call dispose without throwing', () => {
      expect(() => chatAgent.dispose()).not.toThrow();
    });

    it('Issue #3745: should synchronously close queryHandle and channel', () => {
      const closeHandle = vi.fn();
      const closeChannel = vi.fn();

      // Simulate an active agent with queryHandle and channel
      (chatAgent as any).queryHandle = { close: closeHandle, cancel: vi.fn() };
      (chatAgent as any).channel = { close: closeChannel };

      // Call the real ChatAgent dispose via prototype (BaseAgent mock overrides instance)
      ChatAgent.prototype.dispose.call(chatAgent);

      // Both should be closed synchronously before dispose() returns
      expect(closeHandle).toHaveBeenCalledTimes(1);
      expect(closeChannel).toHaveBeenCalledTimes(1);
      expect((chatAgent as any).queryHandle).toBeUndefined();
      expect((chatAgent as any).channel).toBeUndefined();
    });

    it('Issue #3745: should not throw when queryHandle/channel are undefined', () => {
      (chatAgent as any).queryHandle = undefined;
      (chatAgent as any).channel = undefined;
      expect(() => chatAgent.dispose()).not.toThrow();
    });

  });

  describe('steer acknowledgement', () => {
    it('waits for backend acknowledgement before reporting success', async () => {
      let acknowledge!: (value: { turnId: string }) => void;
      const steer = vi.fn().mockReturnValue(new Promise((resolve) => { acknowledge = resolve; }));
      (chatAgent as any).isProcessingMessage = true;
      (chatAgent as any).activeTurnMessageId = 'message-a';
      (chatAgent as any).queryHandle = { close: vi.fn(), steer };

      const result = ChatAgent.prototype.steer.call(chatAgent, 'change direction');
      let settled = false;
      void result.then(() => { settled = true; });
      await Promise.resolve();
      expect(settled).toBe(false);
      acknowledge({ turnId: 'turn-1' });
      await expect(result).resolves.toEqual({ ok: true, turnId: 'turn-1' });
    });

    it('reports reject, unsupported, completed, and stale acknowledgements as failures', async () => {
      (chatAgent as any).isProcessingMessage = true;
      (chatAgent as any).activeTurnMessageId = 'message-a';
      (chatAgent as any).queryHandle = {
        close: vi.fn(),
        steer: vi.fn().mockRejectedValue(new Error('turn disconnected')),
      };
      await expect(ChatAgent.prototype.steer.call(chatAgent, 'change')).resolves.toMatchObject({
        ok: false,
        error: expect.stringContaining('turn disconnected'),
      });

      (chatAgent as any).queryHandle = { close: vi.fn() };
      (chatAgent as any).sdkProvider.name = 'codex';
      await expect(ChatAgent.prototype.steer.call(chatAgent, 'change')).resolves.toMatchObject({
        ok: false,
        error: expect.stringContaining('unsupported'),
      });

      (chatAgent as any).isProcessingMessage = false;
      await expect(ChatAgent.prototype.steer.call(chatAgent, 'change')).resolves.toMatchObject({
        ok: false,
        error: expect.stringContaining('No active turn'),
      });

      let acknowledge!: (value: { turnId: string }) => void;
      const original = { close: vi.fn(), steer: vi.fn().mockReturnValue(new Promise((resolve) => { acknowledge = resolve; })) };
      (chatAgent as any).isProcessingMessage = true;
      (chatAgent as any).activeTurnMessageId = 'message-a';
      (chatAgent as any).queryHandle = original;
      const stale = ChatAgent.prototype.steer.call(chatAgent, 'change');
      (chatAgent as any).queryHandle = { close: vi.fn() };
      acknowledge({ turnId: 'old-turn' });
      await expect(stale).resolves.toMatchObject({
        ok: false,
        error: expect.stringContaining('turn changed'),
      });

      let acknowledgeSameHandle!: (value: { turnId: string }) => void;
      const persistentHandle = {
        close: vi.fn(),
        steer: vi.fn().mockReturnValue(new Promise((resolve) => { acknowledgeSameHandle = resolve; })),
      };
      (chatAgent as any).queryHandle = persistentHandle;
      (chatAgent as any).activeTurnMessageId = 'message-a';
      const lateFromA = ChatAgent.prototype.steer.call(chatAgent, 'change A');
      // B starts on the same persistent handle and session generation.
      (chatAgent as any).activeTurnMessageId = 'message-b';
      acknowledgeSameHandle({ turnId: 'turn-a' });
      await expect(lateFromA).resolves.toMatchObject({
        ok: false,
        error: expect.stringContaining('turn changed'),
      });
    });
  });

  describe('ordinary busy input (#5240/#5260)', () => {
    function owned(backend = 'codex', turnRecovery?: ServiceTurnRecoveryStore) {
      const callbacks = createMockCallbacks();
      const agent = new ChatAgent({ chatId: 'owned-steer', callbacks, agentBackend: backend as any, apiKey: 'test', model: 'test', turnRecovery });
      const push = vi.fn().mockReturnValue(true);
      const steer = vi.fn().mockResolvedValue({ turnId: 'native-A' });
      const handle = { close: vi.fn(), cancel: vi.fn(),
        ...(backend === 'codex' ? { steer } : {}),
        ...(backend === 'claude' ? { inputDelivery: 'streaming' as const } : {}),
      };
      Object.assign(agent as any, { channel: { push, close: vi.fn() }, queryHandle: handle, isSessionActive: true,
        isProcessingMessage: true, activeTurnMessageId: 'owner-A', isAgentTeamsEnabled: () => false,
        lastTurnMessage: { chatId: 'owned-steer', payload: 'original', messageId: 'owner-A' } });
      (agent as any).historyManager.firstMessageHistoryLoaded = true;
      (agent as any).createTurnCompletion('owner-A');
      return { agent, callbacks, push, steer, handle };
    }
    const input = (messageId = 'follow-B') => ({ chatId: 'owned-steer', payload: messageId, messageId, threadRootId: 'root-B' });
    const dispose = (agent: ChatAgent) => ChatAgent.prototype.dispose.call(agent);

    const liveTerminals = (agent: ChatAgent, messageId: string) =>
      ['info', 'warn', 'error'].flatMap(level => (agent as any).logger[level].mock.calls)
        .map(([record]: any[]) => record)
        .filter(record => record?.event === 'agent_turn' && record.sourceMessageId === messageId && record.state !== 'started');

    it.each([true, false])('records the steered input terminal and original visibility once (success=%s)', async success => {
      const { agent } = owned();
      const failure = new Error('Original native turn failed');
      try {
        await agent.processMessage(input());
        const started = (agent as any).logger.info.mock.calls.map(([record]: any[]) => record)
          .find((record: any) => record?.event === 'agent_turn' && record.sourceMessageId === 'follow-B');
        const completion = agent.turnCompleteFor('follow-B')!.then(() => undefined, error => error);
        (agent as any).didDeliverUserVisibleThisTurn = true;
        (agent as any).resolveTurn('owner-A', success ? undefined : failure);
        // The next turn can reset output state before the settled owner's callbacks run.
        (agent as any).didDeliverUserVisibleThisTurn = false;
        expect(await completion).toBe(success ? undefined : failure);
        await vi.waitFor(() => expect(liveTerminals(agent, 'follow-B')).toHaveLength(1));
        expect(liveTerminals(agent, 'follow-B')[0]).toMatchObject({
          state: success ? 'completed' : 'failed', user_visible: true,
          sourceMessageId: 'follow-B', runId: started.runId, traceId: started.traceId,
          ownerSourceMessageId: 'owner-A', nativeTurnId: 'native-A',
          ...(success ? {} : { errorMessage: failure.message }),
        });
      } finally { dispose(agent); }
    });

    it('records a late acknowledged input with the already completed owner visibility', async () => {
      const { agent, steer } = owned();
      let acknowledge!: (value: { turnId: string }) => void;
      steer.mockImplementation(() => new Promise(resolve => { acknowledge = resolve; }));
      try {
        const admission = agent.processMessage(input());
        await vi.waitFor(() => expect(steer).toHaveBeenCalledTimes(1));
        (agent as any).didDeliverUserVisibleThisTurn = true;
        (agent as any).resolveTurn('owner-A');
        (agent as any).didDeliverUserVisibleThisTurn = false;
        acknowledge({ turnId: 'native-A' });
        await admission;
        await agent.turnCompleteFor('follow-B');
        await vi.waitFor(() => expect(liveTerminals(agent, 'follow-B')).toHaveLength(1));
        expect(liveTerminals(agent, 'follow-B')[0]).toMatchObject({ state: 'completed', user_visible: true,
          ownerSourceMessageId: 'owner-A', nativeTurnId: 'native-A' });
      } finally { dispose(agent); }
    });

    it('records uncertain steer delivery as a terminal failure without queue replay', async () => {
      const { agent, steer, push } = owned();
      steer.mockRejectedValue(new Error('Native ACK timed out'));
      try {
        await agent.processMessage(input());
        await expect(agent.turnCompleteFor('follow-B')).rejects.toThrow('delivery is unconfirmed');
        await vi.waitFor(() => expect(liveTerminals(agent, 'follow-B')).toHaveLength(1));
        expect(liveTerminals(agent, 'follow-B')[0]).toMatchObject({ state: 'failed', user_visible: false,
          ownerSourceMessageId: 'owner-A', diagnosticId: expect.any(String) });
        expect(push).not.toHaveBeenCalled();
      } finally { dispose(agent); }
    });

    it('records the admitted input terminal if reset supersedes a pending steer ACK', async () => {
      const { agent, steer, push } = owned();
      let acknowledge!: (value: { turnId: string }) => void;
      steer.mockImplementation(() => new Promise(resolve => { acknowledge = resolve; }));
      try {
        const admission = agent.processMessage(input());
        await vi.waitFor(() => expect(steer).toHaveBeenCalledTimes(1));
        const completion = agent.turnCompleteFor('follow-B')!.catch(error => error);
        agent.reset();
        acknowledge({ turnId: 'native-A' });
        await admission;
        expect((await completion).message).toContain('Agent reset');
        await vi.waitFor(() => expect(liveTerminals(agent, 'follow-B')).toHaveLength(1));
        expect(liveTerminals(agent, 'follow-B')[0]).toMatchObject({ state: 'failed', user_visible: false,
          errorMessage: 'Agent reset', ownerSourceMessageId: 'owner-A' });
        expect(push).not.toHaveBeenCalled();
      } finally { dispose(agent); }
    });

    it('keeps a replacement waiter intact when an old steer ACK arrives after reset', async () => {
      const { agent, steer } = owned();
      let acknowledge!: (value: { turnId: string }) => void;
      steer.mockImplementation(() => new Promise(resolve => { acknowledge = resolve; }));
      try {
        const admission = agent.processMessage(input());
        await vi.waitFor(() => expect(steer).toHaveBeenCalledTimes(1));
        const original = agent.turnCompleteFor('follow-B')!.catch(error => error);
        agent.reset();
        (agent as any).createTurnCompletion('follow-B');
        let replacementSettled = false;
        const replacement = agent.turnCompleteFor('follow-B')!.then(
          () => { replacementSettled = true; }, () => { replacementSettled = true; });
        acknowledge({ turnId: 'native-A' });
        await admission;
        expect((await original).message).toContain('Agent reset');
        await vi.waitFor(() => expect(liveTerminals(agent, 'follow-B')).toHaveLength(1));
        expect(replacementSettled).toBe(false);
        (agent as any).resolveTurn('follow-B');
        await replacement;
      } finally { dispose(agent); }
    });

    it('defaults to one acknowledged steer and settles the input with its original turn', async () => {
      const { agent, callbacks, push, steer } = owned();
      try {
        await agent.processMessage(input());
        expect(steer).toHaveBeenCalledExactlyOnceWith('follow-B');
        expect(push).not.toHaveBeenCalled();
        expect((agent as any).pendingTurnMessageIds).toEqual([]);
        expect((agent as any).lastTurnMessage.messageId).toBe('owner-A');
        expect(callbacks.sendMessage.mock.calls[0]?.[1]).toContain('已交给当前运行的回合');
        let finished = false;
        const completion = agent.turnCompleteFor('follow-B')!.then(() => { finished = true; });
        await Promise.resolve();
        expect(finished).toBe(false);
        (agent as any).resolveTurn('owner-A');
        await completion;
        expect(finished).toBe(true);
      } finally { dispose(agent); }
    });

    it('Issue #5713: interjection confirmation carries the shared busy context and real queue depth', async () => {
      const { agent, callbacks, push } = owned();
      try {
        (agent as any).activeTurnTriggerLine = '原始回合任务摘要';
        (agent as any).turnStartedAtMsPrivate = Date.now() - 2 * 60_000;
        (agent as any).pendingTurnMessageIds = ['queued-1'];
        await agent.processMessage(input());
        const receipt = callbacks.sendMessage.mock.calls[0]?.[1] as string;
        expect(receipt).toContain('已交给当前运行的回合');
        expect(receipt).toContain('\n（当前回合「原始回合任务摘要」已运行 2 分钟，前方还有 1 条排队）');
        // The steered supplement merged into the running turn is not a queue row.
        expect((agent as any).pendingTurnMessageIds).toEqual(['queued-1']);
        expect(push).not.toHaveBeenCalled();
      } finally { dispose(agent); }
    });

    it('Issue #5713: steered attachments are named in the confirmation receipt', async () => {
      const { agent, callbacks } = owned();
      const shot = { id: 'att-5713', fileName: 'shot.png', source: 'user' as const,
        localPath: '/tmp/shot_5713.png', createdAt: 1 };
      try {
        await agent.processMessage({ chatId: 'owned-steer', payload: 'follow-att', messageId: 'follow-att',
          threadRootId: 'root-B', attachments: [shot] });
        const receipt = callbacks.sendMessage.mock.calls[0]?.[1] as string;
        expect(receipt).toContain('已交给当前运行的回合');
        expect(receipt).toContain('（含 1 个附件，将随这条输入一起处理）');
      } finally { dispose(agent); }
    });

    it('Issue #5713 (review 6723047312): streaming and interjection render one unified supplement hint from a single source', async () => {
      const interjection = owned();        // codex native steer
      const streaming = owned('claude');   // claude streaming input
      try {
        for (const { agent } of [interjection, streaming]) {
          (agent as any).activeTurnTriggerLine = '同一个运行任务';
          (agent as any).turnStartedAtMsPrivate = Date.now() - 90_000;
        }
        await interjection.agent.processMessage(input());
        await streaming.agent.processMessage(input());
        const steerReceipt = interjection.callbacks.sendMessage.mock.calls[0]?.[1] as string;
        const streamReceipt = streaming.callbacks.sendMessage.mock.calls[0]?.[1] as string;
        // The unified supplement line is the ONLY receipt source: both paths
        // produce the identical receipt — no per-harness status wording.
        expect(steerReceipt).toBe(streamReceipt);
        expect(steerReceipt).toContain('已交给当前运行的回合');
        expect(steerReceipt).not.toContain('已送入当前会话的输入流');
        expect(steerReceipt).not.toContain('后端已确认接收');
        // One display contract: both carry the same #5394 context block.
        expect(steerReceipt).toContain('\n（当前回合「同一个运行任务」已运行 1 分钟）');
      } finally { dispose(interjection.agent); dispose(streaming.agent); }
    });

    it('Issue #5713 review ⑥: no per-harness busy/interrupt hint strings remain in the host', () => {
      const source = readFileSync(new URL('./chat-agent.ts', import.meta.url), 'utf8');
      // Retired per-harness hint lines must not come back anywhere.
      expect(source).not.toContain('已送入当前会话的输入流');
      expect(source).not.toContain('后端已确认接收');
      // The unified supplement hint lives in exactly one construction point.
      expect(source.match(/已交给当前运行的回合/g)).toHaveLength(1);
    });

    it('Issue #5713 review ⑥ (round 2): a backend run-capacity wait marker renders through the unified busy-input receipt', async () => {
      const localCallbacks = createMockCallbacks();
      const agent = new ChatAgent({
        chatId: 'oc_user_chat',
        callbacks: localCallbacks,
        apiKey: 'key',
        model: 'model',
        apiProtocol: 'anthropic',
      });
      // The provider reports the governor wait as structured, content-free
      // facts (#5713 round 2) — no wording is composed harness-side.
      async function* queueWaitIterator() {
        yield {
          parsed: {
            type: 'status',
            content: '',
            metadata: { queueWait: { running: 2, capacity: 2, queued: 3 } },
          },
        };
        yield { parsed: { type: 'text', content: '清单整理完成。' } };
        yield { parsed: { type: 'result', content: 'Done' } };
      }
      (agent as any).createQueryStream = () => ({
        handle: { close: vi.fn(), cancel: vi.fn() },
        iterator: queueWaitIterator(),
      });
      try {
        void agent.processMessage({
          chatId: 'oc_user_chat',
          payload: '整理仓库里的依赖清单',
          messageId: 'msg_queue_wait_1',
        });
        await vi.waitFor(
          () => {
            expect(
              (agent as any).logger.info.mock.calls.some(
                (c: any[]) => c[1] === 'Result received, turn complete'
              )
            ).toBe(true);
          },
          { timeout: 1000, interval: 20 }
        );
        const receipts = localCallbacks.sendMessage.mock.calls
          .filter((call: any[]) => call[0] === 'oc_user_chat')
          .map((call: any[]) => call[1] as string)
          .filter(text => text.includes('已接收并排队'));
        // Exactly one receipt, built by the same unified builder as every other
        // busy-input notice: admission line + the marker's real queue depth.
        expect(receipts).toHaveLength(1);
        expect(receipts[0]).toContain('⏳ 这条消息已接收并排队；模型会话容量释放后会自动处理，无需重新发送。');
        expect(receipts[0]).toContain('前方还有 3 条排队');
        // The retired harness-side governor wording must not resurface.
        expect(receipts[0]).not.toContain('并发已满');
        expect(receipts[0]).not.toContain('排队等候');
      } finally { dispose(agent); }
    });

    it('Issue #5713 review ⑥ (round 2): harness modules keep no local busy/interrupt receipt construction', () => {
      // The unified service layer (buildBusyInputReceipt in chat-agent.ts)
      // is the only implementation path for busy-input/interjection notice
      // text. Provider/harness sources may report structured facts
      // (metadata.queueWait) but must not construct receipt wording — scan
      // every non-test source under the provider modules for residue.
      const providersRoot = new URL('../../../../packages/core/src/sdk/providers/', import.meta.url);
      const fragments = [
        '已接收并排队',       // unified queued-capacity line
        '已交给当前运行的回合', // unified supplement line
        '将在当前回合结束后处理', // unified queued-turn line
        '前方还有',           // unified queue-depth context
        '并发已满',           // retired codex governor notice
        '排队等候',           // retired codex governor notice
        '前面还有',           // retired codex governor queue-depth wording
        '已送入当前会话的输入流', // retired per-harness streaming hint
        '后端已确认接收',      // retired per-harness steer hint
      ];
      const scanned: string[] = [];
      for (const entry of readdirSync(providersRoot, { recursive: true, encoding: 'utf8' })) {
        if (!entry.endsWith('.ts') || entry.includes('.test.')) { continue; }
        const source = readFileSync(new URL(entry, providersRoot), 'utf8');
        scanned.push(entry);
        for (const fragment of fragments) {
          expect(source, `${entry} must not construct busy-receipt wording (${fragment})`).not.toContain(fragment);
        }
      }
      // The scan must actually cover the harness modules — it fails loudly
      // if the provider tree moves, instead of passing on an empty set.
      expect(scanned.length).toBeGreaterThan(30);
    });

    it('Issue #5434: suppresses a replayed attachment-only input the running turn already consumed', async () => {
      const { agent, push, steer, callbacks } = owned();
      // #5434: a proper inbound image FileRef (id/source/localPath per core type).
      const tireImage = () => ({ id: 'att-image-k', fileName: 'image_k.png', source: 'user' as const,
        localPath: '/tmp/image_k.png', createdAt: 1 });
      const attachmentInput = (messageId = 'image-1-file') => ({ chatId: 'owned-steer', payload: '用户上传了一个图片：image_k',
        messageId, attachments: [tireImage()], attachmentOnly: true });
      try {
        // Timeline step 1 (08:34): the bare image arrives while the main turn
        // runs and steers into it — the running request consumes the attachment.
        await agent.processMessage(attachmentInput());
        expect(steer).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('用户上传了一个图片'));
        expect(push).not.toHaveBeenCalled();
        (agent as any).resolveTurn('owner-A');
        await agent.turnCompleteFor('image-1-file');

        // Timeline step 2 (08:58-08:59): the same source message resurfaces
        // (redelivery/queue replay) after the main turn finished using the
        // image — it must NOT form an independent "what should I do?" turn.
        await agent.processMessage(attachmentInput());
        expect(steer).toHaveBeenCalledTimes(1);
        expect(push).not.toHaveBeenCalled();
        await agent.turnCompleteFor('image-1-file');
        expect((agent as any).logger.info.mock.calls.map(([record]: any[]) => record)
          .some((record: any) => record?.event === 'agent_turn' && record.sourceMessageId === 'image-1-file'
            && record.state === 'completed' && record.user_visible === false)).toBe(true);
        // Suppression is silent: the user already got the delivery, so no
        // additional notice may go out for the replayed copy.
        expect(callbacks.sendMessage).toHaveBeenCalledTimes(1);

        // Acceptance ②: a genuine later independent request carries a fresh
        // message id and is never suppressed — it steers as ordinary input.
        await agent.processMessage({ chatId: 'owned-steer', payload: '现在请单独处理这张图',
          messageId: 'later-request-c', attachments: [tireImage()] });
        expect(steer).toHaveBeenCalledTimes(2);
      } finally { dispose(agent); }
    });

    // #5434 queued-variant harness: a real in-test channel FIFO (steer is
    // rejected once, so the attachment-only input queues behind the running
    // text turn exactly like the issue's 08:34 "图片已排队" timeline) plus the
    // FIFO dequeue guard under test.
    const queuedVariant = (steer: ReturnType<typeof vi.fn>) => {
      const callbacks = createMockCallbacks();
      const agent = new ChatAgent({ chatId: 'owned-steer', callbacks, agentBackend: 'codex' as any, apiKey: 'test', model: 'test' });
      const fifo: StreamingUserMessage[] = [];
      const waiting: (() => void)[] = [];
      const channel = {
        push: (message: StreamingUserMessage): boolean => {
          fifo.push(message);
          waiting.splice(0).forEach(resolve => { resolve(); });
          return true;
        },
        close: vi.fn(),
      };
      Object.assign(agent as any, { channel, queryHandle: { close: vi.fn(), cancel: vi.fn(), steer },
        isSessionActive: true, isProcessingMessage: true, activeTurnMessageId: 'owner-A',
        isAgentTeamsEnabled: () => false,
        lastTurnMessage: { chatId: 'owned-steer', payload: 'original', messageId: 'owner-A' } });
      (agent as any).historyManager.firstMessageHistoryLoaded = true;
      (agent as any).createTurnCompletion('owner-A');
      const channelFifo = (async function* (): AsyncGenerator<StreamingUserMessage> {
        while (true) {
          while (fifo.length > 0) { yield fifo.shift()!; }
          await new Promise<void>(resolve => { waiting.push(resolve); });
        }
      })();
      const backendInputs: string[] = [];
      const drainFifo = async (): Promise<void> => {
        for await (const message of (agent as any).guardChannelFifo(channelFifo)) {
          backendInputs.push(message.correlation?.sourceMessageId ?? 'unknown');
        }
      };
      const imageInput = (messageId: string, attachmentId = 'att-tire-1') => ({
        chatId: 'owned-steer', payload: '用户上传了一个图片：tire_1', messageId,
        attachments: [{ id: attachmentId, fileName: 'tire_1.png', source: 'user' as const,
          localPath: '/tmp/tire_1.png', createdAt: 1 }],
        attachmentOnly: true, threadRootId: 'root-B' });
      return { agent, callbacks, steer, drainFifo, backendInputs, imageInput };
    };

    it('Issue #5434 (queued variant): suppresses a queued image turn at FIFO dequeue when the running turn consumed its attachment', async () => {
      const steer = vi.fn()
        .mockRejectedValueOnce(new LiveInputRejectedError('backend cannot take live input now'))
        .mockResolvedValue({ turnId: 'native-A' });
      const { agent, callbacks, drainFifo, backendInputs, imageInput } = queuedVariant(steer);
      try {
        // 08:34:29 (#5434): the bare image arrives while the main text turn
        // runs; the backend rejects the steer, so the input queues once
        // behind it in the channel FIFO.
        await agent.processMessage(imageInput('image-1-file'));
        expect(steer).toHaveBeenCalledTimes(1);
        expect(callbacks.sendMessage.mock.calls.some(([, text]) => text.includes('已排队'))).toBe(true);
        // The running request consumes the attachment copy that reached it
        // (steer ack) — the #5434 consumption marker is written.
        await agent.processMessage(imageInput('image-1-copy'));
        expect(steer).toHaveBeenCalledTimes(2);
        // 08:58 (#5434): FIFO dequeue after the main turn delivered — the
        // queued image turn must NOT reach the backend as an independent
        // "what should I do with this?" Q&A turn.
        void drainFifo();
        await agent.turnCompleteFor('image-1-file');
        expect(backendInputs).toEqual([]);
        expect((agent as any).pendingTurnMessageIds).not.toContain('image-1-file');
        expect((agent as any).queuedAttachmentInputs.has('image-1-file')).toBe(false);
        await vi.waitFor(() => expect((agent as any).logger.info.mock.calls.map(([record]: any[]) => record)
          .some((record: any) => record?.event === 'agent_turn' && record.sourceMessageId === 'image-1-file'
            && record.state === 'completed' && record.user_visible === false)).toBe(true));
        // Suppression is silent: only the queue notice and the steer-ack
        // notice went out — no additional question for the queued copy.
        expect(callbacks.sendMessage).toHaveBeenCalledTimes(2);
        expect(callbacks.onDone).toHaveBeenCalledWith('owned-steer', 'root-B');
      } finally { dispose(agent); }
    });

    it('Issue #5434 (queued variant): a queued image turn whose attachment was not consumed still runs its own turn', async () => {
      const steer = vi.fn()
        .mockRejectedValueOnce(new LiveInputRejectedError('backend cannot take live input now'));
      const { agent, drainFifo, backendInputs, imageInput } = queuedVariant(steer);
      try {
        await agent.processMessage(imageInput('image-2-file', 'att-tire-2'));
        expect(steer).toHaveBeenCalledTimes(1);
        // Nothing consumed the attachment: the FIFO dequeue must hand the
        // input to the backend so its own attachment turn runs normally.
        void drainFifo();
        await vi.waitFor(() => expect(backendInputs).toEqual(['image-2-file']));
        expect((agent as any).pendingTurnMessageIds).toContain('image-2-file');
        expect(agent.turnCompleteFor('image-2-file')).toBeDefined();
      } finally { dispose(agent); }
    });

    it.each([true, false])('settles the durable steered input with its original outcome (success=%s)', async success => {
      const directory = mkdtempSync(join(tmpdir(), 'steer-recovery-'));
      const journalPath = join(directory, 'turns.json');
      const store = new ServiceTurnRecoveryStore(journalPath);
      store.initialize();
      const { agent, push, steer } = owned('codex', store);
      const failure = new Error('Original tool transport failed');
      try {
        store.startTurn({ chatId: 'owned-steer', sessionKey: 'owned-steer', traceId: 'trace-owner',
          runId: 'run-owner', sourceMessageId: 'owner-A', threadRootId: 'root-A', startedAt: Date.now() });
        (agent as any).recoveryRunIds.set('owner-A', 'run-owner');
        steer.mockImplementation(() => {
          const active = JSON.parse(readFileSync(journalPath, 'utf8')).turns;
          expect(active.map((turn: { sourceMessageId: string }) => turn.sourceMessageId).sort()).toEqual(['follow-B', 'owner-A']);
          expect(active.every((turn: { state: string }) => turn.state === 'active')).toBe(true);
          return Promise.resolve({ turnId: 'native-A' });
        });
        await agent.processMessage(input());
        const completed = agent.turnCompleteFor('follow-B')!.then(() => undefined, error => error);
        expect(push).not.toHaveBeenCalled();
        expect(JSON.parse(readFileSync(journalPath, 'utf8')).turns).toHaveLength(2);
        (agent as any).resolveTurn('owner-A', success ? undefined : failure);
        expect(await completed).toBe(success ? undefined : failure);
        expect(JSON.parse(readFileSync(journalPath, 'utf8')).turns).toEqual([]);
        expect(steer).toHaveBeenCalledTimes(1);
      } finally { dispose(agent); rmSync(directory, { recursive: true, force: true }); }
    });

    it('preserves a completion already published before the steer acknowledgement', async () => {
      const { agent, steer } = owned();
      let acknowledge!: (value: { turnId: string }) => void;
      steer.mockImplementation(() => new Promise(resolve => { acknowledge = resolve; }));
      try {
        const admission = agent.processMessage(input());
        await vi.waitFor(() => expect(steer).toHaveBeenCalledTimes(1));
        if (!agent.turnCompleteFor('follow-B')) { (agent as any).createTurnCompletion('follow-B'); }
        const original = agent.turnCompleteFor('follow-B');
        acknowledge({ turnId: 'native-A' });
        await admission;
        expect(agent.turnCompleteFor('follow-B')).toBe(original);
        (agent as any).resolveTurn('owner-A');
        await expect(original).resolves.toBeUndefined();
      } finally { dispose(agent); }
    });

    it('steers consecutive inputs once each without creating queued turns', async () => {
      const { agent, steer, push } = owned();
      try {
        await Promise.all([agent.processMessage(input('follow-B')), agent.processMessage(input('follow-C'))]);
        expect(steer.mock.calls.map(call => call[0])).toEqual(['follow-B', 'follow-C']);
        expect(push).not.toHaveBeenCalled();
        (agent as any).resolveTurn('owner-A');
        await Promise.all([agent.turnCompleteFor('follow-B'), agent.turnCompleteFor('follow-C')]);
      } finally { dispose(agent); }
    });

    it('deduplicates a repeated source message while its ACK is pending and after acceptance', async () => {
      const { agent, steer, push } = owned();
      let acknowledge!: (value: { turnId: string }) => void;
      steer.mockImplementation(() => new Promise(resolve => { acknowledge = resolve; }));
      try {
        const first = agent.processMessage(input());
        const duplicate = agent.processMessage(input());
        expect(steer).toHaveBeenCalledTimes(1);
        acknowledge({ turnId: 'native-A' });
        await Promise.all([first, duplicate]);
        const completion = agent.turnCompleteFor('follow-B');
        await agent.processMessage(input());
        expect(agent.turnCompleteFor('follow-B')).toBe(completion);
        expect(steer).toHaveBeenCalledTimes(1);
        expect(push).not.toHaveBeenCalled();
      } finally { dispose(agent); }
    });

    it('keeps a late successful ACK attached to the completed original turn', async () => {
      const { agent, steer, push } = owned();
      let acknowledge!: (value: { turnId: string }) => void;
      steer.mockImplementation(() => new Promise(resolve => { acknowledge = resolve; }));
      try {
        const admission = agent.processMessage(input());
        expect(steer).toHaveBeenCalledTimes(1);
        (agent as any).resolveTurn('owner-A');
        (agent as any).activeTurnMessageId = 'owner-C';
        acknowledge({ turnId: 'native-A' });
        await admission;
        await agent.turnCompleteFor('follow-B');
        expect(push).not.toHaveBeenCalled();
        expect((agent as any).pendingTurnMessageIds).toEqual([]);
      } finally { dispose(agent); }
    });

    it('queues exactly once after a provider confirms input was rejected', async () => {
      const { LiveInputRejectedError } = await import('@disclaude/core');
      const { agent, callbacks, steer, push } = owned();
      steer.mockRejectedValue(new LiveInputRejectedError('Input was rejected'));
      try {
        await agent.processMessage(input());
        expect(steer).toHaveBeenCalledTimes(1);
        expect(push).toHaveBeenCalledTimes(1);
        expect((agent as any).pendingTurnMessageIds).toEqual(['follow-B']);
        expect(callbacks.sendMessage.mock.calls[0]?.[1]).toContain('已排队');
      } finally { dispose(agent); }
    });

    it('queues when native preflight confirms no control request was sent', async () => {
      const { LiveInputRejectedError } = await import('@disclaude/core');
      const { agent, steer, push } = owned();
      steer.mockRejectedValue(new LiveInputRejectedError('No control request was sent'));
      try { await agent.processMessage(input()); expect(push).toHaveBeenCalledTimes(1); }
      finally { dispose(agent); }
    });

    it.each(['timeout', 'internal'])('preserves an unconfirmed %s as failure without duplicate submission', async mode => {
      const { agent, callbacks, steer, push } = owned();
      steer.mockRejectedValue(mode === 'timeout' ? new Error('request timed out') : new Error('Internal backend error'));
      try {
        await agent.processMessage(input());
        expect(push).not.toHaveBeenCalled();
        await expect(agent.turnCompleteFor('follow-B')).rejects.toThrow('unconfirmed');
        expect(callbacks.sendMessage.mock.calls[0]?.[1]).toContain('未自动重复发送');
        expect(callbacks.sendMessage.mock.calls[0]?.[1]).toContain('诊断 ID');
      } finally { dispose(agent); }
    });

    it.each(['reset', 'stop'] as const)('does not enqueue or confirm old input after %s supersedes the ACK', async action => {
      const { agent, callbacks, steer, push } = owned();
      let acknowledge!: (value: { turnId: string }) => void;
      steer.mockImplementation(() => new Promise(resolve => { acknowledge = resolve; }));
      try {
        const admission = agent.processMessage(input());
        expect(steer).toHaveBeenCalledTimes(1);
        agent[action]();
        acknowledge({ turnId: 'native-A' });
        await admission;
        expect(push).not.toHaveBeenCalled();
        await expect(agent.turnCompleteFor('follow-B')).rejects.toThrow(/reset|supersed/i);
        expect(callbacks.sendMessage.mock.calls.some(call => String(call[1]).includes('已交给当前运行的回合'))).toBe(false);
      } finally { dispose(agent); }
    });

    it('keeps acknowledged input accepted when its user-facing notice fails', async () => {
      const { agent, callbacks, steer, push } = owned();
      callbacks.sendMessage.mockRejectedValue(new Error('owned notice unavailable'));
      try {
        await agent.processMessage(input());
        expect(steer).toHaveBeenCalledTimes(1);
        expect(push).not.toHaveBeenCalled();
        (agent as any).resolveTurn('owner-A');
        await agent.turnCompleteFor('follow-B');
      } finally { dispose(agent); }
    });

    it.each(['acknowledged', 'unconfirmed'])('finishes %s input admission while its notice is still pending', async mode => {
      const { agent, callbacks, steer, push } = owned();
      let finishNotice!: () => void;
      callbacks.sendMessage.mockReturnValue(new Promise<void>(resolve => { finishNotice = resolve; }));
      if (mode === 'unconfirmed') { steer.mockRejectedValue(new Error('request timed out')); }
      let admitted = false;
      const admission = agent.processMessage(input()).then(() => { admitted = true; });
      try {
        await vi.waitFor(() => expect(admitted).toBe(true), { timeout: 200, interval: 10 });
        expect(callbacks.sendMessage).toHaveBeenCalledTimes(1);
        expect(steer).toHaveBeenCalledTimes(1);
        expect(push).not.toHaveBeenCalled();
        if (mode === 'unconfirmed') {
          await expect(agent.turnCompleteFor('follow-B')).rejects.toThrow('unconfirmed');
        } else {
          (agent as any).resolveTurn('owner-A');
          await agent.turnCompleteFor('follow-B');
        }
      } finally { finishNotice(); await admission; dispose(agent); }
    });

    it('describes Claude streaming input accurately and guides explicit steer to ordinary messages', async () => {
      const { agent, callbacks, push } = owned('claude');
      try {
        await agent.processMessage(input());
        expect(push).toHaveBeenCalledTimes(1);
        expect(callbacks.sendMessage.mock.calls[0]?.[1]).toContain('已交给当前运行的回合');
        expect(callbacks.sendMessage.mock.calls[0]?.[1]).not.toContain('已排队');
        await expect(agent.steer('instruction')).resolves.toMatchObject({ ok: false, error: expect.stringContaining('normal message') });
      } finally { dispose(agent); }
    });

    it('queues once after a provider-neutral confirmed live-input rejection', async () => {
      const { LiveInputRejectedError } = await import('@disclaude/core');
      const { agent, callbacks, steer, push } = owned();
      (agent as any).sdkProvider.name = 'other-steering-provider';
      const cause = new Error('The target turn ended before submission');
      steer.mockRejectedValue(new LiveInputRejectedError('Input was not accepted', { cause }));
      try {
        await agent.processMessage(input());
        expect(steer).toHaveBeenCalledTimes(1);
        expect(push).toHaveBeenCalledTimes(1);
        expect(callbacks.sendMessage.mock.calls[0]?.[1]).toContain('已排队');
        expect(liveTerminals(agent, 'follow-B')).toHaveLength(0);
      } finally { dispose(agent); }
    });

    it.each(['streaming', 'queued'] as const)('uses provider-neutral input delivery (%s) for notices and steer guidance', async inputDelivery => {
      const { agent, callbacks, push, handle } = owned('other-provider');
      Object.assign(handle, { inputDelivery });
      try {
        await agent.processMessage(input());
        expect(push).toHaveBeenCalledTimes(1);
        const notice = String(callbacks.sendMessage.mock.calls[0]?.[1]);
        const guidance = await agent.steer('instruction');
        expect(guidance.ok).toBe(false);
        if (inputDelivery === 'streaming') {
          expect(notice).toContain('已交给当前运行的回合');
          expect(notice).not.toContain('已排队');
          expect(guidance).toMatchObject({ error: expect.stringContaining('normal message') });
        } else {
          expect(notice).toContain('已排队');
          expect(guidance).toMatchObject({ error: expect.stringContaining('unsupported') });
        }
      } finally { dispose(agent); }
    });

    it.each([true, false])('completes only Claude inputs consumed by the result (folded=%s)', async (folded) => {
      const { agent, callbacks } = owned('claude');
      const a = agent as any;
      const owner = { runId: 'run-A', chatId: 'owned-steer', sourceMessageId: 'owner-A', traceId: 'trace-A' };
      a.pendingTurnMessageIds = ['owner-A']; a.pendingTurnAnchors = ['root-A']; a.pendingLifecycleContexts = [owner];
      try {
        await a.processIterator((async function* () {
          yield { parsed: { type: 'tool_use', content: '' } };
          await agent.processMessage(input('follow-B'));
          await agent.processMessage({ ...input('follow-C'), threadRootId: 'root-C' });
          const b = a.pendingLifecycleContexts.find((x: any) => x.sourceMessageId === 'follow-B');
          const ids = folded ? [owner.runId, b.runId, b.runId, 'unknown-run'] : [owner.runId];
          expect(a.turnCompletions.get('follow-B').settled).toBe(false);
          yield { parsed: { type: 'text', content: 'original result' } };
          yield { parsed: { type: 'result', content: '', metadata: { consumedInputIds: ids } } };
          expect(a.turnCompletions.get('owner-A').settled).toBe(true);
          expect(a.turnCompletions.get('follow-B').settled).toBe(folded);
          expect(a.turnCompletions.get('follow-C').settled).toBe(false);
          expect(a.pendingTurnMessageIds).toEqual(folded ? ['follow-C'] : ['follow-B', 'follow-C']);
          if (folded) { await agent.turnCompleteFor('follow-B'); }
          const terminalB = a.logger.info.mock.calls.filter(([x]: any[]) => x?.event === 'agent_turn' &&
            x.sourceMessageId === 'follow-B' && x.state === 'completed');
          expect(terminalB).toHaveLength(folded ? 1 : 0);
          if (!folded) {
            yield { parsed: { type: 'text', content: 'separate B result' } };
            yield { parsed: { type: 'result', content: '', metadata: { consumedInputIds: [b.runId] } } };
          }
          yield { parsed: { type: 'text', content: 'separate C result' } };
          yield { parsed: { type: 'result', content: '' } };
        })());
        await agent.turnCompleteFor('follow-B'); await agent.turnCompleteFor('follow-C');
        expect(callbacks.sendMessage).toHaveBeenCalledWith('owned-steer', 'original result', 'root-A');
        expect(callbacks.sendMessage).toHaveBeenCalledWith('owned-steer', 'separate C result', 'root-C');
        if (!folded) { expect(callbacks.sendMessage).toHaveBeenCalledWith('owned-steer', 'separate B result', 'root-B'); }
      } finally { dispose(agent); }
    });

    it.each([true, false])('retains consumed Claude input visibility when the next turn resets it (success=%s)', async success => {
      const { agent } = owned('claude'); const a = agent as any;
      const failure = new Error('Original Claude turn failed');
      try {
        await agent.processMessage(input());
        const context = a.pendingLifecycleContexts.find((x: any) => x.sourceMessageId === 'follow-B');
        a.joinConsumedInputs([context.runId], 'owner-A');
        const completion = agent.turnCompleteFor('follow-B')!.then(() => undefined, error => error);
        a.didDeliverUserVisibleThisTurn = true;
        a.resolveTurn('owner-A', success ? undefined : failure);
        a.didDeliverUserVisibleThisTurn = false;
        expect(await completion).toBe(success ? undefined : failure);
        await vi.waitFor(() => expect(liveTerminals(agent, 'follow-B')).toHaveLength(1));
        expect(liveTerminals(agent, 'follow-B')[0]).toMatchObject({
          state: success ? 'completed' : 'failed', user_visible: true,
          sourceMessageId: 'follow-B', runId: context.runId, traceId: context.traceId,
          consumedBySourceMessageId: 'owner-A',
          ...(success ? {} : { errorMessage: failure.message }),
        });
      } finally { dispose(agent); }
    });

    it('records a consumed Claude input terminal when reset rejects the session', async () => {
      const { agent } = owned('claude'); const a = agent as any;
      try {
        await agent.processMessage(input());
        const context = a.pendingLifecycleContexts.find((x: any) => x.sourceMessageId === 'follow-B');
        a.joinConsumedInputs([context.runId], 'owner-A');
        const completion = agent.turnCompleteFor('follow-B')!.catch(error => error);
        agent.reset();
        expect((await completion).message).toContain('Agent reset');
        await vi.waitFor(() => expect(liveTerminals(agent, 'follow-B')).toHaveLength(1));
        expect(liveTerminals(agent, 'follow-B')[0]).toMatchObject({
          state: 'failed', user_visible: false, errorMessage: 'Agent reset',
          sourceMessageId: 'follow-B', runId: context.runId, traceId: context.traceId,
          consumedBySourceMessageId: 'owner-A',
        });
      } finally { dispose(agent); }
    });

    it('fails a consumed Claude supplement with the owner when the provider stalls', async () => {
      const { agent } = owned('claude'); const a = agent as any;
      a.pendingTurnMessageIds = ['owner-A']; a.pendingTurnAnchors = ['root-A'];
      a.pendingLifecycleContexts = [{ runId: 'run-A', chatId: 'owned-steer', sourceMessageId: 'owner-A', traceId: 'trace-A' }];
      try {
        await a.processIterator((async function* () {
          yield { parsed: { type: 'tool_use', content: '' } };
          await agent.processMessage(input());
          const [{ runId }] = a.pendingLifecycleContexts;
          yield { parsed: { type: 'result', content: 'stalled', terminatedReason: 'stall',
            terminationDetail: 'owned provider stall', metadata: { consumedInputIds: ['run-A', runId] } } };
        })());
        await expect(agent.turnCompleteFor('follow-B')).rejects.toThrow('owned provider stall');
        expect(a.pendingTurnMessageIds).toEqual([]);
        expect(a.logger.info.mock.calls.filter(([x]: any[]) => x?.sourceMessageId === 'follow-B' && x.state === 'completed')).toEqual([]);
      } finally { dispose(agent); }
    });

    it('does not automatically replay an empty original turn after accepting live input', async () => {
      const { agent } = owned();
      try {
        (agent as any).pendingTurnMessageIds = ['owner-A'];
        (agent as any).pendingTurnAnchors = ['root-A'];
        const retry = vi.spyOn((agent as any).emptyTurnRetryPolicy, 'markRetried');
        await agent.processMessage(input());
        await (agent as any).processIterator((async function* () { yield { parsed: { type: 'result', content: '✅ Complete' } }; })());
        expect(retry).not.toHaveBeenCalled();
        await agent.turnCompleteFor('follow-B');
      } finally { dispose(agent); }
    });
  });

  describe('busy-input thread ownership routing (#5464)', () => {
    /** Running turn owner-A with a recorded explicit thread key (`undefined` = main session). */
    function ownedOwnerThread(threadKey: string | undefined) {
      const callbacks = createMockCallbacks();
      const agent = new ChatAgent({ chatId: 'scope-steer', callbacks, agentBackend: 'codex' as any, apiKey: 'test', model: 'test' });
      const push = vi.fn().mockReturnValue(true);
      const steer = vi.fn().mockResolvedValue({ turnId: 'native-A' });
      Object.assign(agent as any, { channel: { push, close: vi.fn() }, queryHandle: { close: vi.fn(), cancel: vi.fn(), steer },
        isSessionActive: true, isProcessingMessage: true, activeTurnMessageId: 'owner-A',
        isAgentTeamsEnabled: () => false,
        lastTurnMessage: { chatId: 'scope-steer', payload: 'original', messageId: 'owner-A' } });
      (agent as any).historyManager.firstMessageHistoryLoaded = true;
      (agent as any).createTurnCompletion('owner-A');
      (agent as any).turnStartThreadKeys.set('owner-A', threadKey);
      return { agent, callbacks, push, steer };
    }
    const input = (messageId = 'task-B', threadRootId?: string) =>
      ({ chatId: 'scope-steer', payload: messageId, messageId, ...(threadRootId ? { threadRootId } : {}) });
    const dispose = (agent: ChatAgent) => ChatAgent.prototype.dispose.call(agent);

    it('steers a busy follow-up that belongs to the running turn topic', async () => {
      const { agent, push, steer } = ownedOwnerThread('root-A');
      try {
        await agent.processMessage(input('follow-B', 'root-A'));
        expect(steer).toHaveBeenCalledExactlyOnceWith('follow-B');
        expect(push).not.toHaveBeenCalled();
        expect((agent as any).pendingTurnMessageIds).toEqual([]);
      } finally { dispose(agent); }
    });

    it('queues a thread-less main-session task beside a running topic turn instead of steering it', async () => {
      const { agent, callbacks, push, steer } = ownedOwnerThread('root-A');
      try {
        await agent.processMessage(input('task-B'));
        expect(steer).not.toHaveBeenCalled();
        expect(push).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ message: expect.objectContaining({ content: 'task-B' }) }));
        expect((agent as any).pendingTurnMessageIds).toEqual(['task-B']);
        // Independent delivery boundary: the queued task gets its own reply
        // anchor slot (the mocked orchestrator's last-seen root here), never
        // the running topic turn's thread.
        expect((agent as any).pendingTurnAnchors).toHaveLength(1);
        expect((agent as any).pendingTurnAnchors[0]).not.toBe('root-A');
        expect(callbacks.sendMessage.mock.calls[0]?.[1]).toContain('已排队');
        let settled = false;
        const completion = agent.turnCompleteFor('task-B')!.then(() => { settled = true; });
        (agent as any).resolveTurn('owner-A');
        await new Promise(resolve => { setTimeout(resolve, 0); });
        expect(settled).toBe(false);
        (agent as any).resolveTurn('task-B');
        await completion;
      } finally { dispose(agent); }
    });

    it('queues a busy follow-up from a different topic', async () => {
      const { agent, push, steer } = ownedOwnerThread('root-A');
      try {
        await agent.processMessage(input('follow-C', 'root-C'));
        expect(steer).not.toHaveBeenCalled();
        expect(push).toHaveBeenCalledTimes(1);
        expect((agent as any).pendingTurnAnchors).toEqual(['root-C']);
      } finally { dispose(agent); }
    });

    it('keeps steering thread-less supplements while a thread-less turn runs (p2p scope)', async () => {
      const { agent, push, steer } = ownedOwnerThread(undefined);
      try {
        await agent.processMessage(input('follow-B'));
        expect(steer).toHaveBeenCalledExactlyOnceWith('follow-B');
        expect(push).not.toHaveBeenCalled();
      } finally { dispose(agent); }
    });

    it('records each queued turn starter thread key for later routing decisions', async () => {
      const { agent } = ownedOwnerThread('root-A');
      try {
        await agent.processMessage(input('task-B'));
        expect((agent as any).turnStartThreadKeys.has('task-B')).toBe(true);
        expect((agent as any).turnStartThreadKeys.get('task-B')).toBeUndefined();
        await agent.processMessage(input('follow-C', 'root-C'));
        expect((agent as any).turnStartThreadKeys.get('follow-C')).toBe('root-C');
      } finally { dispose(agent); }
    });

    it('keeps idle admission unchanged: a thread-less message starts an ordinary turn', async () => {
      const { agent, push, steer } = ownedOwnerThread('root-A');
      (agent as any).isProcessingMessage = false;
      try {
        await agent.processMessage(input('task-B'));
        expect(steer).not.toHaveBeenCalled();
        expect(push).toHaveBeenCalledTimes(1);
      } finally { dispose(agent); }
    });
  });

  describe('turn-start-window supplements (#5758)', () => {
    /** Next turn admitted (image turn queued at the FIFO head) but its first
     * SDK event has not arrived: activeTurnMessageId is unassigned, so a text
     * supplement in that window cannot steer yet and would queue as its own
     * turn — the model then re-asks the question it already answered.
     * `headThreadKey=null` leaves the head turn's thread identity unrecorded
     * (legacy/unknown owner). */
    function turnStartWindow(headThreadKey: string | null = 'root-B') {
      const callbacks = createMockCallbacks();
      const agent = new ChatAgent({ chatId: 'window-chat', callbacks, agentBackend: 'codex' as any, apiKey: 'test', model: 'test' });
      const push = vi.fn().mockReturnValue(true);
      const steer = vi.fn().mockResolvedValue({ turnId: 'native-A' });
      Object.assign(agent as any, { channel: { push, close: vi.fn() }, queryHandle: { close: vi.fn(), cancel: vi.fn(), steer },
        isSessionActive: true, isProcessingMessage: true, activeTurnMessageId: undefined,
        isAgentTeamsEnabled: () => false,
        lastTurnMessage: { chatId: 'window-chat', payload: 'image turn', messageId: 'img-turn' } });
      (agent as any).historyManager.firstMessageHistoryLoaded = true;
      (agent as any).createTurnCompletion('img-turn');
      (agent as any).pendingTurnMessageIds = ['img-turn'];
      (agent as any).pendingTurnAnchors = ['root-B'];
      if (headThreadKey !== null) { (agent as any).turnStartThreadKeys.set('img-turn', headThreadKey); }
      return { agent, callbacks, push, steer };
    }
    const input = (messageId = 'supp-1', threadRootId = 'root-B') =>
      ({ chatId: 'window-chat', payload: messageId, messageId, threadRootId });
    const dispose = (agent: ChatAgent) => ChatAgent.prototype.dispose.call(agent);
    /** The head turn's first SDK event: consume its anchor, adopt its id. */
    const firstEvent = (agent: ChatAgent): void => {
      (agent as any).pendingTurnMessageIds.shift();
      (agent as any).pendingTurnAnchors.shift();
      (agent as any).activeTurnMessageId = 'img-turn';
    };

    it('steers a window supplement exactly once at first-event capability and settles its queued row', async () => {
      const { agent, callbacks, push, steer } = turnStartWindow();
      try {
        await agent.processMessage(input());
        // Registration: the supplement keeps its queued FIFO row (status quo
        // on any failure) plus one deferred candidate; the user still gets the
        // ordinary queue receipt.
        expect((agent as any).deferredLiveInputs.has('supp-1')).toBe(true);
        expect((agent as any).pendingTurnMessageIds).toEqual(['img-turn', 'supp-1']);
        expect(push).toHaveBeenCalledTimes(1);
        expect(steer).not.toHaveBeenCalled();
        expect(callbacks.sendMessage.mock.calls[0]?.[1]).toContain('已排队');
        firstEvent(agent);
        await (agent as any).flushDeferredLiveInputs();
        expect(steer).toHaveBeenCalledExactlyOnceWith('supp-1');
        expect((agent as any).deferredLiveInputs.size).toBe(0);
        // The steered row never dequeues twice: removed from the FIFO and
        // settled here, finishing with its own recorded anchor.
        expect((agent as any).pendingTurnMessageIds).toEqual([]);
        await agent.turnCompleteFor('supp-1');
        expect(callbacks.onDone).toHaveBeenCalledExactlyOnceWith('window-chat', 'root-B');
        // One shot per candidate: a later anchor must not steer it again.
        await (agent as any).flushDeferredLiveInputs();
        expect(steer).toHaveBeenCalledTimes(1);
        // Receipts stay unified #5713: exactly one queue receipt at enqueue
        // and one supplement receipt from the steered delivery.
        const receipts = callbacks.sendMessage.mock.calls.map(call => call[1] as string);
        expect(receipts.filter(text => text.includes('已排队'))).toHaveLength(1);
        expect(receipts.filter(text => text.includes('已交给当前运行的回合'))).toHaveLength(1);
      } finally { dispose(agent); }
    });

    it('keeps the queued-turn status quo when the deferred retry is explicitly rejected', async () => {
      const { agent, callbacks, steer } = turnStartWindow();
      steer.mockRejectedValue(new LiveInputRejectedError('backend cannot take live input now'));
      try {
        await agent.processMessage(input());
        firstEvent(agent);
        await (agent as any).flushDeferredLiveInputs();
        expect(steer).toHaveBeenCalledTimes(1);
        // Fail-closed retry: the FIFO row survives to run as its own turn.
        expect((agent as any).pendingTurnMessageIds).toEqual(['supp-1']);
        expect((agent as any).deferredLiveInputs.size).toBe(0);
        let settled = false;
        const completion = agent.turnCompleteFor('supp-1')!.then(() => { settled = true; });
        await new Promise(resolve => { setTimeout(resolve, 0); });
        expect(settled).toBe(false);
        expect(callbacks.onDone).not.toHaveBeenCalled();
        (agent as any).resolveTurn('supp-1');
        await completion;
      } finally { dispose(agent); }
    });

    it('does not defer without steer capability and stays a plain queued turn', async () => {
      const { agent, push } = turnStartWindow();
      (agent as any).queryHandle = { close: vi.fn(), cancel: vi.fn() };
      try {
        await agent.processMessage(input());
        expect((agent as any).deferredLiveInputs.size).toBe(0);
        expect(push).toHaveBeenCalledTimes(1);
        firstEvent(agent);
        await (agent as any).flushDeferredLiveInputs();
        expect(push).toHaveBeenCalledTimes(1);
      } finally { dispose(agent); }
    });

    it('keeps the direct steer path once the turn is already steerable', async () => {
      const { agent, push, steer } = turnStartWindow();
      (agent as any).activeTurnMessageId = 'img-turn';
      try {
        await agent.processMessage(input());
        expect(steer).toHaveBeenCalledExactlyOnceWith('supp-1');
        expect(push).not.toHaveBeenCalled();
        expect((agent as any).deferredLiveInputs.size).toBe(0);
      } finally { dispose(agent); }
    });

    it('never defers the attachment-only turn itself', async () => {
      const { agent } = turnStartWindow();
      try {
        await agent.processMessage({ chatId: 'window-chat', payload: '用户上传了一个图片：image_k',
          messageId: 'img-att', attachments: [{ id: 'att-image-k', fileName: 'image_k.png', source: 'user' as const,
            localPath: '/tmp/image_k.png', createdAt: 1 }], attachmentOnly: true, threadRootId: 'root-B' });
        expect((agent as any).deferredLiveInputs.size).toBe(0);
        expect((agent as any).pendingTurnMessageIds).toEqual(['img-turn', 'img-att']);
      } finally { dispose(agent); }
    });

    it('drops deferred candidates across reset and dispose', async () => {
      const { agent, steer } = turnStartWindow();
      try {
        await agent.processMessage(input());
        expect((agent as any).deferredLiveInputs.size).toBe(1);
        agent.reset();
        expect((agent as any).deferredLiveInputs.size).toBe(0);
        firstEvent(agent);
        await (agent as any).flushDeferredLiveInputs();
        expect(steer).not.toHaveBeenCalled();
      } finally { dispose(agent); }
      const disposed = turnStartWindow();
      await disposed.agent.processMessage(input());
      ChatAgent.prototype.dispose.call(disposed.agent);
      expect((disposed.agent as any).deferredLiveInputs.size).toBe(0);
      firstEvent(disposed.agent);
      await (disposed.agent as any).flushDeferredLiveInputs();
      expect(disposed.steer).not.toHaveBeenCalled();
    });

    it('never defers a supplement from another topic, but fails open on an unknown head', async () => {
      const other = turnStartWindow('root-A');
      try {
        await other.agent.processMessage(input('task-C', 'root-C'));
        expect((other.agent as any).deferredLiveInputs.size).toBe(0);
        expect((other.agent as any).pendingTurnMessageIds).toEqual(['img-turn', 'task-C']);
      } finally { dispose(other.agent); }
      const unknown = turnStartWindow(null);
      try {
        await unknown.agent.processMessage(input('task-C', 'root-C'));
        expect((unknown.agent as any).deferredLiveInputs.has('task-C')).toBe(true);
      } finally { dispose(unknown.agent); }
    });

    it('registers a redelivered duplicate event only once', async () => {
      const { agent, steer } = turnStartWindow();
      try {
        const first = input();
        await agent.processMessage(first);
        await agent.processMessage(input());
        expect((agent as any).deferredLiveInputs.size).toBe(1);
        expect((agent as any).deferredLiveInputs.get('supp-1').params).toBe(first);
        firstEvent(agent);
        await (agent as any).flushDeferredLiveInputs();
        expect(steer).toHaveBeenCalledTimes(1);
      } finally { dispose(agent); }
    });

    it('settles an unconfirmed deferred retry as a failed turn without queue replay', async () => {
      const { agent, callbacks, push, steer } = turnStartWindow();
      steer.mockRejectedValue(new Error('Native ACK timed out'));
      try {
        await agent.processMessage(input());
        firstEvent(agent);
        await (agent as any).flushDeferredLiveInputs();
        expect(steer).toHaveBeenCalledTimes(1);
        await expect(agent.turnCompleteFor('supp-1')).rejects.toThrow('delivery is unconfirmed');
        // The row never dequeues a second copy, and nothing is resubmitted.
        expect((agent as any).pendingTurnMessageIds).toEqual([]);
        expect(push).toHaveBeenCalledTimes(1);
        expect(callbacks.onDone).not.toHaveBeenCalled();
        expect(callbacks.sendMessage.mock.calls.some(call => (call[1] as string).includes('未收到后端确认'))).toBe(true);
      } finally { dispose(agent); }
    });
  });

  describe('busy-input receipt topic routing (#5435)', () => {
    /** Running thread-less turn whose body replies into the chat's sticky topic root. */
    function stickyTopicTurn() {
      const callbacks = createMockCallbacks();
      const agent = new ChatAgent({ chatId: 'receipt-chat', callbacks, agentBackend: 'codex' as any, apiKey: 'test', model: 'test' });
      const push = vi.fn().mockReturnValue(true);
      const steer = vi.fn().mockResolvedValue({ turnId: 'native-A' });
      Object.assign(agent as any, { channel: { push, close: vi.fn() }, queryHandle: { close: vi.fn(), cancel: vi.fn(), steer },
        isSessionActive: true, isProcessingMessage: true, activeTurnMessageId: 'owner-A',
        isAgentTeamsEnabled: () => false,
        lastTurnMessage: { chatId: 'receipt-chat', payload: 'original', messageId: 'owner-A' } });
      (agent as any).historyManager.firstMessageHistoryLoaded = true;
      (agent as any).createTurnCompletion('owner-A');
      (agent as any).turnStartThreadKeys.set('owner-A', undefined);
      // Auto-opened topic: the delivery anchor the turn's enqueue recorded
      // (sticky root at owner admission) — where the turn's body replies go.
      (agent as any).turnStartAnchors.set('owner-A', 'topic-A');
      return { agent, callbacks, push, steer };
    }
    const dispose = (agent: ChatAgent) => ChatAgent.prototype.dispose.call(agent);

    it('anchors the steer receipt to the topic the running turn replies into', async () => {
      const { agent, callbacks, steer } = stickyTopicTurn();
      try {
        await agent.processMessage({ chatId: 'receipt-chat', payload: 'supplement', messageId: 'follow-B' });
        expect(steer).toHaveBeenCalledExactlyOnceWith('supplement');
        expect(callbacks.sendMessage.mock.calls[0]?.[2]).toBe('topic-A');
        expect(callbacks.sendMessage.mock.calls[0]?.[1]).toContain('已交给当前运行的回合');
      } finally { dispose(agent); }
    });

    it('keeps an explicit input topic for the receipt', async () => {
      const { agent, callbacks, steer } = stickyTopicTurn();
      (agent as any).turnStartThreadKeys.set('owner-A', 'root-A');
      try {
        await agent.processMessage({ chatId: 'receipt-chat', payload: 'supplement', messageId: 'follow-B', threadRootId: 'root-A' });
        expect(steer).toHaveBeenCalledExactlyOnceWith('supplement');
        expect(callbacks.sendMessage.mock.calls[0]?.[2]).toBe('root-A');
      } finally { dispose(agent); }
    });

    it('honors a reply-only anchor (replyRootId without threadRootId)', async () => {
      const { agent, callbacks, steer } = stickyTopicTurn();
      (agent as any).turnStartThreadKeys.set('owner-A', 'root-A');
      try {
        await agent.processMessage({ chatId: 'receipt-chat', payload: 'supplement', messageId: 'follow-B', replyRootId: 'root-A' });
        expect(steer).toHaveBeenCalledExactlyOnceWith('supplement');
        expect(callbacks.sendMessage.mock.calls[0]?.[2]).toBe('root-A');
      } finally { dispose(agent); }
    });

    it('keeps replyRootId: null an explicit main-session notice', async () => {
      const { agent, callbacks, steer } = stickyTopicTurn();
      try {
        await agent.processMessage({ chatId: 'receipt-chat', payload: 'supplement', messageId: 'follow-B', replyRootId: null });
        expect(steer).toHaveBeenCalledExactlyOnceWith('supplement');
        expect(callbacks.sendMessage.mock.calls[0]?.[2]).toBeUndefined();
      } finally { dispose(agent); }
    });

    it('falls open to a main-session receipt when the owner anchor was never recorded', async () => {
      const { agent, callbacks, steer } = stickyTopicTurn();
      (agent as any).turnStartAnchors.delete('owner-A');
      try {
        await agent.processMessage({ chatId: 'receipt-chat', payload: 'supplement', messageId: 'follow-B' });
        expect(steer).toHaveBeenCalledExactlyOnceWith('supplement');
        expect(callbacks.sendMessage.mock.calls[0]?.[2]).toBeUndefined();
      } finally { dispose(agent); }
    });
  });

  describe('MCP-free startup (Issue #4652)', () => {
    it('starts the production query path without constructing or injecting mcpServers', () => {
      (chatAgent as any).startAgentLoop();

      const createSdkOptions = (chatAgent as any).createSdkOptions as ReturnType<typeof vi.fn>;
      expect(createSdkOptions).toHaveBeenCalledTimes(1);
      expect(createSdkOptions.mock.calls[0][0]).not.toHaveProperty('mcpServers');
      expect((chatAgent as any).createQueryStream).toHaveBeenCalledWith(
        expect.anything(),
        expect.not.objectContaining({ mcpServers: expect.anything() }),
      );
    });

  });

  // Issue #4448 (direction #1): a chat bound to a directory that does not
  // exist must fail closed rather than falling back to the workspace cwd. The
  // structured cwdResolver turns that into a user-visible rejection — the plain
  // cwdProvider can't distinguish bound-missing from unbound.
  describe('bound-missing cwd fallback warning (Issue #4448 direction #1)', () => {
    // `resolverStates` lets the mutating tests flip the resolution between
    // startAgentLoop() calls (restart cycles) — the closures read the current
    // state on each call, like ProjectManager.resolveCwd re-checking the disk.
    const mkAgent = (
      reason: 'unbound' | 'bound' | 'bound-missing',
      resolverStates?: Array<'unbound' | 'bound' | 'bound-missing'>
    ) => {
      const states = resolverStates ?? [reason];
      let call = 0;
      const stateAt = () => states[Math.min(call, states.length - 1)];
      return new ChatAgent({
        chatId: 'oc_test_chat',
        callbacks,
        apiKey: 'test-key',
        model: 'test-model',
        apiProtocol: 'anthropic',
        apiBaseUrl: 'https://api.example.com',
        cwdProvider: (chatId: string) =>
          chatId === 'oc_test_chat' && stateAt() === 'bound' ? '/bound/project/dir' : undefined,
        cwdResolver: (_chatId: string) => {
          const current = stateAt();
          call += 1;
          return {
            effectiveCwd: current === 'bound' ? '/bound/project/dir' : undefined,
            boundWorkingDir: current === 'unbound' ? undefined : '/gone/project/dir',
            reason: current,
          };
        },
      });
    };

    it('rejects without constructing an SDK query when the bound directory is missing', () => {
      const agent = mkAgent('bound-missing');
      (agent as any).startAgentLoop();

      expect(callbacks.sendMessage).toHaveBeenCalledTimes(1);
      const [chatId, text] = callbacks.sendMessage.mock.calls[0] as unknown as [
        string,
        string,
      ];
      expect(chatId).toBe('oc_test_chat');
      expect(text).toContain('/gone/project/dir');
      expect(text).toContain('不会回退');
      expect((agent as any).createSdkOptions).not.toHaveBeenCalled();
      expect((agent as any).createQueryStream).not.toHaveBeenCalled();
      expect((agent as any).isSessionActive).toBe(false);
    });

    it('returns from processMessage without parking the turn on a missing binding', async () => {
      const agent = mkAgent('bound-missing');

      await expect(
        agent.processMessage({
          chatId: 'oc_test_chat',
          payload: 'do not run this elsewhere',
          messageId: 'om_missing_cwd',
        })
      ).resolves.toBeUndefined();

      expect((agent as any).createQueryStream).not.toHaveBeenCalled();
      expect((agent as any).channel).toBeUndefined();
    });

    it('finishes a rejected request only after its recovery notice is delivered', async () => {
      let deliver!: () => void;
      callbacks.sendMessage.mockReturnValueOnce(new Promise<void>(resolve => { deliver = resolve; }));
      const agent = mkAgent('bound-missing');
      const admission = agent.processMessage({
        chatId: 'oc_test_chat', payload: 'must stay in the bound project',
        messageId: 'om_missing_pending', threadRootId: 'owned-topic',
      });
      expect(callbacks.onDone).not.toHaveBeenCalled();
      deliver();
      await admission;
      expect(callbacks.onDone).toHaveBeenCalledExactlyOnceWith('oc_test_chat', 'owned-topic');
      expect((agent as any).createQueryStream).not.toHaveBeenCalled();
    });

    it('settles each rejected input with its own missing-project cause and terminal', async () => {
      const agent = mkAgent('bound-missing');
      for (const messageId of ['om_missing_first', 'om_missing_second']) {
        await agent.processMessage({ chatId: 'oc_test_chat', payload: 'do not run elsewhere', messageId });
        const completion = agent.turnCompleteFor(messageId);
        expect(completion).toBeDefined();
        await expect(completion).rejects.toThrow('bound project directory is unavailable');
      }
      expect(callbacks.onDone).toHaveBeenCalledTimes(2);
      expect(callbacks.sendMessage).toHaveBeenCalledTimes(2);
      expect(callbacks.sendMessage.mock.calls[1][1]).toContain('/project reset');
      const terminals = (agent as any).logger.warn.mock.calls
        .map((call: unknown[]) => call[0] as Record<string, unknown>)
        .filter((entry: Record<string, unknown>) => entry.event === 'agent_turn' && entry.state === 'failed');
      expect(terminals.map((entry: Record<string, unknown>) => entry.sourceMessageId))
        .toEqual(['om_missing_first', 'om_missing_second']);
      expect(terminals.every((entry: Record<string, unknown>) => entry.user_visible === true && typeof entry.diagnosticId === 'string')).toBe(true);
      expect((agent as any).createQueryStream).not.toHaveBeenCalled();
    });

    it('signals rejection completion even when its recovery notice cannot be delivered', async () => {
      callbacks.sendMessage.mockRejectedValueOnce(new Error('channel down'));
      const agent = mkAgent('bound-missing');
      await agent.processMessage({ chatId: 'oc_test_chat', payload: 'do not run elsewhere', messageId: 'om_missing_channel_failure' });
      expect(callbacks.onDone).toHaveBeenCalledTimes(1);
      const completion = agent.turnCompleteFor('om_missing_channel_failure');
      expect(completion).toBeDefined();
      await expect(completion).rejects.toThrow('bound project directory is unavailable');
      const terminal = (agent as any).logger.warn.mock.calls
        .map((call: unknown[]) => call[0] as Record<string, unknown>)
        .find((entry: Record<string, unknown>) => entry.event === 'agent_turn' && entry.state === 'failed');
      expect(terminal).toMatchObject({ sourceMessageId: 'om_missing_channel_failure', user_visible: false });
      expect((agent as any).createQueryStream).not.toHaveBeenCalled();
    });

    it('does not warn when the binding resolves cleanly (bound)', () => {
      const agent = mkAgent('bound');
      (agent as any).startAgentLoop();

      expect(callbacks.sendMessage).not.toHaveBeenCalled();
    });

    it('does not warn when the chat is unbound (workspace is expected)', () => {
      const agent = mkAgent('unbound');
      (agent as any).startAgentLoop();

      expect(callbacks.sendMessage).not.toHaveBeenCalled();
    });

    it('a rejecting sendMessage still fails closed', () => {
      const sendErr = callbacks.sendMessage as unknown as ReturnType<typeof vi.fn>;
      sendErr.mockRejectedValueOnce(new Error('channel down'));

      const agent = mkAgent('bound-missing');
      // Must not throw despite the rejected warning send (fire-and-forget).
      expect(() => (agent as any).startAgentLoop()).not.toThrow();
      expect((agent as any).createQueryStream).not.toHaveBeenCalled();
    });

    // Nit (restart re-announce): startAgentLoop() re-runs on restart cycles —
    // the same missing target must not warn the chat twice per agent instance.
    it('does not re-warn the same missing directory on a restart cycle', () => {
      const agent = mkAgent('bound-missing', ['bound-missing', 'bound-missing']);
      (agent as any).startAgentLoop(); // first spawn → warns
      (agent as any).startAgentLoop(); // restart cycle → same target, stays quiet

      expect(callbacks.sendMessage).toHaveBeenCalledTimes(1);
    });

    it('warns again after the binding recovers and the target goes missing again', () => {
      const agent = mkAgent('bound-missing', ['bound-missing', 'bound', 'bound-missing']);
      (agent as any).startAgentLoop(); // missing → warns
      (agent as any).startAgentLoop(); // recovered (bound) → no warn, fingerprint cleared
      (agent as any).startAgentLoop(); // missing again → warns again

      expect(callbacks.sendMessage).toHaveBeenCalledTimes(2);
    });

    // Nit (double resolveCwd): when cwdResolver is present it subsumes
    // cwdProvider — the provider must not be consulted at all.
    it('uses cwdResolver alone and does not call cwdProvider (no double resolveCwd)', () => {
      const cwdProvider = vi.fn(() => '/bound/project/dir');
      const agent = new ChatAgent({
        chatId: 'oc_test_chat',
        callbacks,
        apiKey: 'test-key',
        model: 'test-model',
        apiProtocol: 'anthropic',
        apiBaseUrl: 'https://api.example.com',
        cwdProvider,
        cwdResolver: () => ({
          effectiveCwd: '/bound/project/dir',
          boundWorkingDir: '/bound/project/dir',
          reason: 'bound',
        }),
      });
      (agent as any).startAgentLoop();

      expect(cwdProvider).not.toHaveBeenCalled();
    });

    it('passes the resolved project cwd to the SDK options', () => {
      const agent = new ChatAgent({
        chatId: 'oc_test_chat',
        callbacks,
        apiKey: 'test-key',
        model: 'test-model',
        apiProtocol: 'anthropic',
        apiBaseUrl: 'https://api.example.com',
        cwdResolver: () => ({
          effectiveCwd: '/bound/project/dir',
          boundWorkingDir: '/bound/project/dir',
          reason: 'bound',
        }),
      });

      (agent as any).startAgentLoop();

      const createSdkOptions = (agent as any).createSdkOptions as ReturnType<typeof vi.fn>;
      expect(createSdkOptions).toHaveBeenCalledWith(
        expect.objectContaining({ cwd: '/bound/project/dir' }),
      );
    });

    it('re-resolves the SDK cwd after switching projects', () => {
      const resolvedCwds = ['/project-a', '/project-b'];
      let resolutionIndex = 0;
      const agent = new ChatAgent({
        chatId: 'oc_test_chat',
        callbacks,
        apiKey: 'test-key',
        model: 'test-model',
        apiProtocol: 'anthropic',
        apiBaseUrl: 'https://api.example.com',
        cwdResolver: () => {
          const workingDir = resolvedCwds[Math.min(resolutionIndex, resolvedCwds.length - 1)];
          resolutionIndex += 1;
          return {
            effectiveCwd: workingDir,
            boundWorkingDir: workingDir,
            reason: 'bound' as const,
          };
        },
      });

      // A restart/new turn must observe the current project binding rather
      // than retaining the cwd from the previous project.
      (agent as any).startAgentLoop();
      (agent as any).startAgentLoop();

      const createSdkOptions = (agent as any).createSdkOptions as ReturnType<typeof vi.fn>;
      expect(createSdkOptions.mock.calls.map(([options]) => options.cwd)).toEqual(resolvedCwds);
    });
  });

  describe('shutdown', () => {
    it('should complete shutdown without throwing', async () => {
      await expect(chatAgent.shutdown()).resolves.toBeUndefined();
    });
  });

  describe('Issue #3776: updateCallbacks concurrency safety', () => {
    it('should apply callbacks immediately when agent is idle', () => {
      const newCallbacks = createMockCallbacks();
      const result = chatAgent.updateCallbacks(newCallbacks);
      expect(result).toBe(true);
    });

    it('should defer callbacks when agent is busy (taskCompletionPromise set)', () => {
      const newCallbacks = createMockCallbacks();

      // Simulate a running task by setting taskCompletionPromise
      let resolveTask!: () => void;
      (chatAgent as any).taskCompletionPromise = new Promise<void>((r) => {
        resolveTask = r;
      });

      const result = chatAgent.updateCallbacks(newCallbacks);
      expect(result).toBe(false);

      // Clean up
      resolveTask();
    });

    it('should apply deferred callbacks after task completes', async () => {
      const idleCallbacks = createMockCallbacks();
      const busyCallbacks = createMockCallbacks();

      // Set initial callbacks
      chatAgent.updateCallbacks(idleCallbacks);

      // Simulate a running task
      let resolveTask!: () => void;
      (chatAgent as any).taskCompletionPromise = new Promise<void>((r) => {
        resolveTask = r;
      });

      // Try to update while busy — should defer
      chatAgent.updateCallbacks(busyCallbacks);

      // Complete the task
      resolveTask();
      (chatAgent as any).taskCompletionPromise = undefined;

      // Wait for deferred update to apply (Issue #4394: deterministic wait
      // instead of a fixed 50ms wall-clock setTimeout).
      await vi.waitFor(
        () => {
          expect((chatAgent as any).callbacks).toBe(busyCallbacks);
        },
        { timeout: 1000, interval: 20 }
      );

      // Verify callbacks were applied (check via processMessage which uses callbacks)
      // The agent should use busyCallbacks now
      // We can verify by checking that the internal callbacks reference changed
      expect((chatAgent as any).callbacks).toBe(busyCallbacks);
    });

    it('should apply callbacks immediately again after task completes', () => {
      const newCallbacks = createMockCallbacks();

      // Simulate task completed (no taskCompletionPromise)
      (chatAgent as any).taskCompletionPromise = undefined;

      const result = chatAgent.updateCallbacks(newCallbacks);
      expect(result).toBe(true);
    });
  });

  describe('session lifecycle', () => {
    it('should allow reset after processMessage', () => {
      void chatAgent.processMessage({
        chatId: 'oc_test_chat',
        payload: 'hello',
        messageId: 'msg_1',
      });
      expect(chatAgent.hasActiveSession()).toBe(true);

      chatAgent.reset();
      expect(chatAgent.hasActiveSession()).toBe(false);
    });

    it('should allow new session after reset', () => {
      void chatAgent.processMessage({
        chatId: 'oc_test_chat',
        payload: 'first',
        messageId: 'msg_1',
      });
      expect(chatAgent.hasActiveSession()).toBe(true);

      chatAgent.reset();
      expect(chatAgent.hasActiveSession()).toBe(false);

      void chatAgent.processMessage({
        chatId: 'oc_test_chat',
        payload: 'second',
        messageId: 'msg_2',
      });
      expect(chatAgent.hasActiveSession()).toBe(true);
    });
  });

  describe('Provider stall termination (Issues #3706, #5283)', () => {
    it.each(['claude', 'codex'] as const)('sends notice, retains the %s cause and suppresses restart', async backend => {
      const localCallbacks = { ...createMockCallbacks(), onTurnResult: vi.fn() };
      const agent = new ChatAgent({
        chatId: 'oc_stall',
        callbacks: localCallbacks,
        apiKey: 'key',
        model: 'model',
        apiProtocol: 'anthropic',
        agentBackend: backend,
      });

      let releaseStall!: () => void;
      const stallReady = new Promise<void>((resolve) => { releaseStall = resolve; });

      async function* stallResultIterator() {
        await stallReady;
        yield {
          parsed: {
            type: 'result',
            content: '⚠️ 上游模型响应超时（疑似 stall），已自动取消本次响应。请稍后重试。',
            terminatedReason: 'stall',
            terminationDetail: 'codex app-server stalled for 30ms',
          },
          raw: {},
        };
      }

      (agent as any).createQueryStream = () => ({
        handle: { close: vi.fn(), cancel: vi.fn() },
        iterator: stallResultIterator(),
      });

      void agent.processMessage({ chatId: 'oc_stall', payload: 'hello', messageId: 'msg_1', threadRootId: 'om_stall_root' });

      await vi.waitFor(
        () => expect(agent.turnCompleteFor('msg_1')).toBeDefined(),
        { timeout: 1000, interval: 20 }
      );
      releaseStall();

      // Notice delivered (Issue #4394: deterministic wait for the stall notice
      // instead of a fixed 150ms wall-clock setTimeout).
      await vi.waitFor(
        () => {
          expect(
            localCallbacks.sendMessage.mock.calls.some(
              (c: any[]) => typeof c[1] === 'string' && c[1].includes('stall')
            )
          ).toBe(true);
        },
        { timeout: 1000, interval: 20 }
      );
      // recordFailure called (not recordSuccess)
      const rm = (agent as any).restartManager;
      expect(rm.recordFailure).toHaveBeenCalledWith('oc_stall', 'stall');
      expect(rm.shouldRestart).not.toHaveBeenCalled();
      await expect(agent.turnCompleteFor('msg_1')!).rejects.toThrow('codex app-server stalled for 30ms');
      const failure = await agent.turnCompleteFor('msg_1')!.catch(error => error);
      expect(failure).toMatchObject({ name: 'ProviderStallError', sourceMessageId: 'msg_1', provider: backend });
      expect(failure.runId).toEqual(expect.any(String));
      expect(failure.traceId).toEqual(expect.any(String));
      const terminal = (agent as any).logger.warn.mock.calls
        .filter(([context]: any[]) => context?.event === 'agent_turn' && context.sourceMessageId === 'msg_1');
      expect(terminal).toHaveLength(1);
      expect(terminal[0][0]).toMatchObject({ state: 'failed', user_visible: true, provider: backend,
        sourceMessageId: 'msg_1', diagnosticId: expect.any(String), terminationDetail: 'codex app-server stalled for 30ms' });
      expect(failure.diagnosticId).toBe(terminal[0][0].diagnosticId);
      const notices = localCallbacks.sendMessage.mock.calls.filter(([, text]) => text.includes('诊断 ID'));
      expect(notices).toHaveLength(1);
      expect(notices[0][1]).toContain('msg_1');
      expect(notices[0][1]).toContain(failure.diagnosticId);
      expect(notices[0][1]).toContain('没有自动重放工具');
      for (const field of ['Run ID:', '会话 ID:', 'UTC:', '日志:', 'provider-stall', 'om_stall_root']) {
        expect(notices[0][1]).toContain(field);
      }
      expect(notices[0][2]).toBe('om_stall_root');
      expect(localCallbacks.onTurnResult).toHaveBeenCalledExactlyOnceWith({ success: false, text: '', truncated: false });
      // Session inactive (restart suppressed)
      expect(agent.hasActiveSession()).toBe(false);
      // Context preserved (deleteThreadRoot NOT called)
      expect((agent as any).conversationOrchestrator.deleteThreadRoot).not.toHaveBeenCalled();
      const records = [...(agent as any).logger.warn.mock.calls, ...(agent as any).logger.info.mock.calls]
        .filter(([, message]: any[]) => String(message).startsWith('Provider stall:'));
      expect(records).toHaveLength(2);
      for (const [context, message] of records) {
        expect(context.provider).toBe(backend);
        expect(message).not.toContain('GLM');
      }
    });

    it.each([false, true])('rejects one-shot stall waiters when notice delivery fails=%s, including empty provider notices', async deliveryFails => {
      const localCallbacks = { ...createMockCallbacks(), onTurnResult: vi.fn() };
      if (deliveryFails) { localCallbacks.sendMessage.mockRejectedValue(new Error('Channel unavailable')); }
      const agent = new ChatAgent({ chatId: 'oc_once_stall', callbacks: localCallbacks,
        apiKey: 'key', model: 'model', agentBackend: 'codex' });
      let release!: () => void;
      const ready = new Promise<void>(resolve => { release = resolve; });
      (agent as any).createQueryStream = () => ({ handle: { close: vi.fn(), cancel: vi.fn() },
        iterator: (async function* () {
          await ready;
          yield { parsed: { type: 'result', content: '', terminatedReason: 'stall',
            terminationDetail: 'codex app-server exited during an active tool' }, raw: {} };
        })() });
      const task = agent.runOnce('oc_once_stall', 'one scheduled request', 'msg_once_stall');
      void task.catch(() => {});
      await vi.waitFor(() => expect(agent.turnCompleteFor('msg_once_stall')).toBeDefined());
      release();
      await expect(task).rejects.toMatchObject({ name: 'ProviderStallError', sourceMessageId: 'msg_once_stall',
        message: 'codex app-server exited during an active tool', diagnosticId: expect.any(String) });
      expect(localCallbacks.sendMessage).toHaveBeenCalledTimes(1);
      const terminal = (agent as any).logger.warn.mock.calls
        .filter(([context]: any[]) => context?.event === 'agent_turn' && context.sourceMessageId === 'msg_once_stall');
      expect(terminal).toHaveLength(1);
      expect(terminal[0][0]).toMatchObject({ state: 'failed', user_visible: !deliveryFails });
      expect(localCallbacks.onTurnResult).toHaveBeenCalledExactlyOnceWith({ success: false, text: '', truncated: false });
      expect((agent as any).restartManager.shouldRestart).not.toHaveBeenCalled();
      expect((agent as any).onceMode).toBe(false);
      ChatAgent.prototype.dispose.call(agent);
    });
  });

  describe('Empty-stream termination (Issue #4442 part 3)', () => {
    it('should deliver the ❌ notice, recordFailure, resolve the turn, and not auto-restart', async () => {
      const localCallbacks = createMockCallbacks();
      const agent = new ChatAgent({
        chatId: 'oc_empty_stream',
        callbacks: localCallbacks,
        apiKey: 'key',
        model: 'model',
        apiProtocol: 'anthropic',
      });

      // Provider-level synthesized terminal result: the SDK query ended cleanly
      // with zero messages and the in-request retries were exhausted
      // (terminatedReason 'empty-stream' hoisted to top-level parsed field by
      // convertToLegacyFormat, same shape as the stall path).
      async function* emptyStreamResultIterator() {
        yield {
          parsed: {
            type: 'result',
            content: '❌ 上游返回了空响应（200 但零内容事件），本次会话未产生任何输出。请稍后重试。',
            terminatedReason: 'empty-stream',
          },
          raw: {},
        };
      }

      (agent as any).createQueryStream = () => ({
        handle: { close: vi.fn(), cancel: vi.fn() },
        iterator: emptyStreamResultIterator(),
      });

      void agent.processMessage({ chatId: 'oc_empty_stream', payload: 'hello', messageId: 'msg_1' });

      // The ❌ notice is delivered through the generic content-send path.
      await vi.waitFor(
        () => {
          expect(
            localCallbacks.sendMessage.mock.calls.some(
              (c: any[]) => typeof c[1] === 'string' && c[1].includes('空响应')
            )
          ).toBe(true);
        },
        { timeout: 1000, interval: 20 }
      );
      // recordFailure called with the empty-stream reason (not recordSuccess).
      const rm = (agent as any).restartManager;
      expect(rm.recordFailure).toHaveBeenCalledWith('oc_empty_stream', 'empty-stream');
      expect(rm.shouldRestart).not.toHaveBeenCalled();
      // Session inactive (restart suppressed)
      expect(agent.hasActiveSession()).toBe(false);
      // Context preserved (deleteThreadRoot NOT called).
      expect((agent as any).conversationOrchestrator.deleteThreadRoot).not.toHaveBeenCalled();
    });
  });

  describe('Mid-stream interruption auto-continue (2026-09-08)', () => {
    // Proxy(litellm custom_callbacks)在 mid-stream 中断恢复时补的正文自带
    // [proxy:midstream-interrupted] 标记 + 提示文本;recovery 补的是独立 text 块。
    const MARKER_TAIL =
      ' [proxy:midstream-interrupted] [Upstream response was interrupted mid-stream ' +
      '(timeout/connection error). The output above may be incomplete. Please retry the ' +
      'previous request.]';

    /** Agent whose (reused) SDK iterator yields the given parsed messages. */
    function makeMidstreamAgent(
      parsedMessages: Array<Record<string, unknown>>,
      chatId = 'oc_midstream'
    ) {
      const localCallbacks = createMockCallbacks();
      const agent = new ChatAgent({
        chatId,
        callbacks: localCallbacks,
        apiKey: 'key',
        model: 'model',
        apiProtocol: 'anthropic',
      });
      // One generator instance, reused for every session start (a finished async
      // generator stays finished, so a second startAgentLoop drains nothing).
      async function* scripted() {
        for (const parsed of parsedMessages) {
          yield { parsed, raw: {} };
        }
      }
      const iterator = scripted();
      (agent as any).createQueryStream = () => ({
        handle: { close: vi.fn(), cancel: vi.fn() },
        iterator,
      });
      (agent as any).isAgentTeamsEnabled = () => false;
      return { agent, localCallbacks };
    }

    const deliveredContents = (localCallbacks: ReturnType<typeof createMockCallbacks>) =>
      (localCallbacks.sendMessage as ReturnType<typeof vi.fn>).mock.calls
        .map((c: any[]) => (typeof c[1] === 'string' ? c[1] : ''))
        .filter((s: string) => s.length > 0);

    it('detects the marker: delivers only the real head, suppresses ✅ Complete, records failure, and auto-continues once', async () => {
      process.env.DISCLAUDE_MIDSTREAM_RETRY_DELAY_MS = '5';
      try {
        const { agent, localCallbacks } = makeMidstreamAgent([
          { type: 'text', content: `Writing the script now.${MARKER_TAIL}` },
          { type: 'result', content: '✅ Complete | Cost: $9.6322' },
        ]);
        const pm = vi.spyOn(agent as any, 'processMessage');
        void agent.processMessage({ chatId: 'oc_midstream', payload: 'hello', messageId: 'msg_1' });

        await vi.waitFor(() => {
          const rm = (agent as any).restartManager;
          expect(rm.recordFailure).toHaveBeenCalledWith('oc_midstream', 'midstream-interrupt');
        }, { timeout: 1000, interval: 20 });

        const sent = deliveredContents(localCallbacks);
        // Real partial head delivered; the machine marker/hint text and the fake
        // ✅ Complete summary are NOT surfaced to the user.
        expect(sent.some((s: string) => s.includes('Writing the script now.'))).toBe(true);
        expect(sent.some((s: string) => s.includes('proxy:midstream-interrupted'))).toBe(false);
        expect(sent.some((s: string) => s.includes('✅ Complete'))).toBe(false);
        // No ❌ on the auto-continue path.
        expect(sent.some((s: string) => s.includes('本轮被上游中断'))).toBe(false);

        // One auto-continue nudge scheduled.
        await vi.waitFor(() => {
          expect(
            pm.mock.calls.some((c: any[]) =>
              typeof c[0]?.messageId === 'string' && c[0].messageId.startsWith('auto-midstream-')
            )
          ).toBe(true);
        }, { timeout: 1000, interval: 20 });
      } finally {
        delete process.env.DISCLAUDE_MIDSTREAM_RETRY_DELAY_MS;
      }
    });

    it('does not auto-continue a second time in the same health gap — reports ❌ instead', async () => {
      const { agent, localCallbacks } = makeMidstreamAgent([
        { type: 'text', content: `partial${MARKER_TAIL}` },
        { type: 'result', content: '✅ Complete | Cost: $1.0000' },
      ]);
      // First interruption already consumed the budget (armed=false).
      (agent as any).midstreamAutoRetryAvailable = false;
      const pm = vi.spyOn(agent as any, 'processMessage');
      void agent.processMessage({ chatId: 'oc_midstream', payload: 'hello', messageId: 'msg_1' });

      await vi.waitFor(() => {
        expect(
          deliveredContents(localCallbacks).some((s: string) => s.includes('本轮被上游中断'))
        ).toBe(true);
      }, { timeout: 1000, interval: 20 });

      const rm = (agent as any).restartManager;
      expect(rm.recordFailure).toHaveBeenCalledWith('oc_midstream', 'midstream-interrupt');
      expect(rm.recordSuccess).not.toHaveBeenCalled();
      // No auto-continue scheduled.
      await new Promise((r) => setTimeout(r, 30));
      expect(
        pm.mock.calls.some((c: any[]) =>
          typeof c[0]?.messageId === 'string' && c[0].messageId.startsWith('auto-midstream-')
        )
      ).toBe(false);
    });

    it('re-arms the auto-continue budget after a genuine successful turn', async () => {
      const { agent } = makeMidstreamAgent([
        { type: 'text', content: 'real answer' },
        { type: 'result', content: '✅ Complete | Cost: $0.0100' },
      ]);
      (agent as any).midstreamAutoRetryAvailable = false;
      void agent.processMessage({ chatId: 'oc_midstream', payload: 'hello', messageId: 'msg_1' });

      await vi.waitFor(() => {
        expect((agent as any).restartManager.recordSuccess).toHaveBeenCalled();
      }, { timeout: 1000, interval: 20 });
      expect((agent as any).midstreamAutoRetryAvailable).toBe(true);
    });

    it('does not auto-continue in once-mode (scheduled task) — reports ❌', async () => {
      const { agent, localCallbacks } = makeMidstreamAgent([
        { type: 'text', content: `partial${MARKER_TAIL}` },
        { type: 'result', content: '✅ Complete | Cost: $1.0000' },
      ]);
      (agent as any).onceMode = true;
      const pm = vi.spyOn(agent as any, 'processMessage');
      void agent.processMessage({ chatId: 'oc_midstream', payload: 'hello', messageId: 'msg_1' });

      await vi.waitFor(() => {
        expect(
          deliveredContents(localCallbacks).some((s: string) => s.includes('本轮被上游中断'))
        ).toBe(true);
      }, { timeout: 1000, interval: 20 });
      await new Promise((r) => setTimeout(r, 30));
      expect(
        pm.mock.calls.some((c: any[]) =>
          typeof c[0]?.messageId === 'string' && c[0].messageId.startsWith('auto-midstream-')
        )
      ).toBe(false);
    });

    it('drops the scheduled auto-continue when the agent is disposed before it fires', async () => {
      process.env.DISCLAUDE_MIDSTREAM_RETRY_DELAY_MS = '50';
      try {
        const { agent } = makeMidstreamAgent([
          { type: 'text', content: `partial${MARKER_TAIL}` },
          { type: 'result', content: '✅ Complete | Cost: $1.0000' },
        ]);
        const pm = vi.spyOn(agent as any, 'processMessage');
        void agent.processMessage({ chatId: 'oc_midstream', payload: 'hello', messageId: 'msg_1' });

        // Wait until the interruption is being handled (auto-continue scheduled),
        // then dispose before the 50ms timer fires.
        await vi.waitFor(() => {
          expect((agent as any).restartManager.recordFailure).toHaveBeenCalled();
        }, { timeout: 1000, interval: 20 });
        (agent as any).disposed = true;

        // Give the timer a chance to fire — it must be dropped by the guard.
        await new Promise((r) => setTimeout(r, 80));
        expect(
          pm.mock.calls.some((c: any[]) =>
            typeof c[0]?.messageId === 'string' && c[0].messageId.startsWith('auto-midstream-')
          )
        ).toBe(false);
      } finally {
        delete process.env.DISCLAUDE_MIDSTREAM_RETRY_DELAY_MS;
      }
    });
  });

  describe('Issue #4626: sendMessage failure isolated from the agent loop', () => {
    /** Axios-style Feishu 400 (invalid receive_id) — the incident's error shape. */
    function feishu400(): Error {
      const err = new Error('Request failed with status code 400');
      (err as any).response = {
        status: 400,
        data: { code: 230001, msg: 'receive_id is invalid' },
      };
      return err;
    }

    /** Build an agent whose SDK iterator yields the given parsed messages. */
    function makeAgent(
      parsedMessages: Array<Record<string, unknown>>,
      sendMessageImpl: () => Promise<string | void>
    ) {
      const localCallbacks = createMockCallbacks();
      (localCallbacks.sendMessage as ReturnType<typeof vi.fn>).mockImplementation(sendMessageImpl);
      const agent = new ChatAgent({
        chatId: 'oc_sendfail',
        callbacks: localCallbacks,
        apiKey: 'key',
        model: 'model',
        apiProtocol: 'anthropic',
      });
      async function* scriptedIterator() {
        for (const parsed of parsedMessages) {
          yield { parsed, raw: {} };
        }
      }
      (agent as any).createQueryStream = () => ({
        handle: { close: vi.fn(), cancel: vi.fn() },
        iterator: scriptedIterator(),
      });
      // The result branch consults isAgentTeamsEnabled() (chat-agent.ts),
      // whose real impl needs a runtime context these tests never build —
      // override it like every other result-reaching test in this file does.
      (agent as any).isAgentTeamsEnabled = () => false;
      return { agent, localCallbacks };
    }

    it('a 4xx loop-send failure opens the delivery circuit immediately; the turn completes instead of dying (incident kill #1)', async () => {
      const { agent, localCallbacks } = makeAgent(
        [
          { type: 'text', content: 'working...' },
          { type: 'result', content: '✅ Complete (test)', subtype: 'success' },
        ],
        () => Promise.reject(feishu400())
      );

      void agent.processMessage({ chatId: 'oc_sendfail', payload: 'hello', messageId: 'msg_1' });

      // The circuit-open error log is the deterministic marker that the loop
      // reached (and survived) the failing send.
      await vi.waitFor(() => {
        expect(
          (agent as any).logger.error.mock.calls.some((c: any[]) =>
            String(c[c.length - 1]).includes('delivery circuit OPENED')
          )
        ).toBe(true);
      }, { timeout: 1000, interval: 20 });

      const send = localCallbacks.sendMessage as ReturnType<typeof vi.fn>;
      // Exactly ONE send attempted (the text): the ✅ Complete marker send is
      // skipped by the open circuit — retrying a rejected target is futile.
      expect(send.mock.calls.filter((c: any[]) => c[0] === 'oc_sendfail')).toHaveLength(1);
      // The SDK stream was consumed to completion — the turn was recorded as a
      // SUCCESS, not killed by the send failure. In the incident this same
      // scenario logged "Iterator error" and tore the session down.
      const rm = (agent as any).restartManager;
      expect(rm.recordSuccess).toHaveBeenCalled();
      expect(rm.recordFailure).not.toHaveBeenCalled();
      const errorLogs = (agent as any).logger.error.mock.calls.map((c: any[]) =>
        String(c[c.length - 1])
      );
      expect(errorLogs.some((m: string) => m.includes('Iterator error'))).toBe(false);
    });

    it('records a successful delivery only after the channel returns its message ID', async () => {
      const { agent } = makeAgent(
        [{ type: 'text', content: 'delivered text' }, { type: 'result', content: '✅ Complete (test)', subtype: 'success' }],
        () => Promise.resolve('om_sent_123')
      );

      void agent.processMessage({ chatId: 'oc_sendfail', payload: 'hello', messageId: 'msg_1' });

      await vi.waitFor(() => {
        const events = (agent as any).logger.info.mock.calls.map((call: any[]) => call[0]);
        expect(events).toContainEqual(expect.objectContaining({
          event: 'delivery_final', state: 'final', messageId: 'om_sent_123', user_visible: true,
        }));
      }, { timeout: 1000, interval: 20 });
    });

    it('records an isolated delivery failure as not user-visible', async () => {
      const { agent } = makeAgent(
        [{ type: 'text', content: 'cannot deliver' }, { type: 'result', content: '✅ Complete (test)', subtype: 'success' }],
        () => Promise.reject(feishu400())
      );

      void agent.processMessage({ chatId: 'oc_sendfail', payload: 'hello', messageId: 'msg_1' });

      await vi.waitFor(() => {
        const events = (agent as any).logger.info.mock.calls.map((call: any[]) => call[0]);
        expect(events).toContainEqual(expect.objectContaining({
          event: 'delivery_final', state: 'delivery_failed', errorCategory: 'target', user_visible: false,
        }));
      }, { timeout: 1000, interval: 20 });
    });

    it('a transient (statusless) failure is counted but does not open the circuit; success resets the counter', async () => {
      let call = 0;
      const { agent, localCallbacks } = makeAgent(
        [
          { type: 'text', content: 'attempt 1' },
          { type: 'text', content: 'attempt 2' },
          { type: 'result', content: '✅ Complete (test)', subtype: 'success' },
        ],
        () => {
          call++;
          // First send: transient network error (no HTTP status). Rest succeed.
          return call === 1 ? Promise.reject(new Error('read ECONNRESET')) : Promise.resolve();
        }
      );

      void agent.processMessage({ chatId: 'oc_sendfail', payload: 'hello', messageId: 'msg_1' });

      await vi.waitFor(() => {
        expect((agent as any).restartManager.recordSuccess).toHaveBeenCalled();
      }, { timeout: 1000, interval: 20 });

      const send = localCallbacks.sendMessage as ReturnType<typeof vi.fn>;
      // Both assistant sends attempted; the standalone completion marker is suppressed.
      // (A 4th send may follow: the test generator just ends, which routes
      // into the unexpected-end path's 🚫 circuit-breaker notice — a mock
      // artifact, the persistent-session generator in production does not
      // end after a result.)
      const scripted = send.mock.calls.filter((c: any[]) =>
        ['attempt 1', 'attempt 2', '✅ Complete (test)'].includes(c[1])
      );
      expect(scripted).toHaveLength(2);
      expect((agent as any).sendCircuitOpen).toBe(false);
      expect((agent as any).consecutiveSendFailures).toBe(0);
      const errorLogs = (agent as any).logger.error.mock.calls.map((c: any[]) =>
        String(c[c.length - 1])
      );
      expect(errorLogs.some((m: string) => m.includes('delivery circuit OPENED'))).toBe(false);
    });

    it('three consecutive transient failures open the circuit and skip further sends', async () => {
      const { agent, localCallbacks } = makeAgent(
        [
          { type: 'text', content: 'a' },
          { type: 'text', content: 'b' },
          { type: 'text', content: 'c' },
          { type: 'text', content: 'd' },
          { type: 'result', content: '✅ Complete (test)', subtype: 'success' },
        ],
        () => Promise.reject(new Error('read ECONNRESET'))
      );

      void agent.processMessage({ chatId: 'oc_sendfail', payload: 'hello', messageId: 'msg_1' });

      await vi.waitFor(() => {
        expect((agent as any).restartManager.recordSuccess).toHaveBeenCalled();
      }, { timeout: 1000, interval: 20 });

      const send = localCallbacks.sendMessage as ReturnType<typeof vi.fn>;
      // Sends 1-3 fail transiently → circuit opens on the 3rd; text 4 and the
      // result marker are skipped.
      expect(send.mock.calls.filter((c: any[]) => c[0] === 'oc_sendfail')).toHaveLength(3);
      expect((agent as any).sendCircuitOpen).toBe(true);
    });

    async function recoveryFixture(error: Error = new Error('ECONNRESET')) {
      const send = vi.fn<() => Promise<string | void>>().mockRejectedValue(error);
      const { agent, localCallbacks } = makeAgent([
        { type: 'text', content: 'lost-a' }, { type: 'text', content: 'lost-b' }, { type: 'text', content: 'lost-c' },
        { type: 'result', content: '✅ Complete', subtype: 'success' },
      ], send);
      const original = (agent as any).createQueryStream;
      (agent as any).createQueryStream = () => {
        const scripted = original();
        let finish: (() => void) | undefined;
        let closed = false;
        return {
          handle: { close: () => { closed = true; finish?.(); }, cancel: vi.fn() },
          iterator: (async function* () { yield* scripted.iterator; if (!closed) { await new Promise<void>(resolve => { finish = resolve; }); } })(),
        };
      };
      await agent.processMessage({ chatId: 'oc_sendfail', payload: 'work', messageId: 'trip-circuit' });
      await vi.waitFor(() => expect((agent as any).restartManager.recordSuccess).toHaveBeenCalled());
      const deliver = (content: string) => (agent as any).deliverUserVisible('oc_sendfail', content) as Promise<boolean>;
      return { agent, send, localCallbacks, deliver };
    }

    it.each([undefined, 408, 429, 503])('recovers transient status %s with one current half-open probe, re-sending replies skipped while open (#5470)', async status => {
      const realNow = Date.now.bind(Date); let offset = 0;
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + offset);
      const f = await recoveryFixture(Object.assign(new Error('temporary'), status ? { status } : {}));
      try {
        expect(f.send).toHaveBeenCalledTimes(3);
        f.send.mockResolvedValue('current-message');
        expect(await f.deliver('before cooldown')).toBe(false);
        offset += 30_001;
        let release!: (id: string) => void;
        f.send.mockImplementationOnce(() => new Promise<string>(resolve => { release = resolve; }));
        const probe = f.deliver('current probe');
        expect(await f.deliver('concurrent probe')).toBe(false);
        expect(f.send).toHaveBeenCalledTimes(4);
        release('probe-receipt'); expect(await probe).toBe(true);
        expect(await f.deliver('next output')).toBe(true);
        const sent = f.localCallbacks.sendMessage.mock.calls.map(call => call[1]);
        // Failed ATTEMPTS (lost-a/b/c) are never retried; payloads SKIPPED
        // while the circuit was open are backlogged and re-sent once it
        // closes — a completed task's owed reply included (#5470). The
        // backfill interleaves with fresh output, so compare order-insensitively.
        expect(sent.slice(0, 4)).toEqual(['lost-a', 'lost-b', 'lost-c', 'current probe']);
        expect(sent.slice(4).sort()).toEqual(['before cooldown', 'concurrent probe', 'next output'].sort());
        expect(f.agent.deliveryCircuitStatus()).toEqual({ open: false, retryAtMs: 0, queuedReplies: 0 });
      } finally { f.agent.dispose(); clock.mockRestore(); }
    });

    it('starts another cooldown after a failed probe and does not unlock another agent', async () => {
      const realNow = Date.now.bind(Date); let offset = 0;
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + offset);
      const a = await recoveryFixture(), b = await recoveryFixture();
      try {
        offset += 30_001;
        expect(await a.deliver('failed probe')).toBe(false);
        a.send.mockResolvedValue('a-recovered');
        expect(await a.deliver('too soon')).toBe(false);
        offset += 30_001;
        expect(await a.deliver('recovered')).toBe(true);
        expect(await b.deliver('b-still-broken')).toBe(false);
        // a: 3 failed attempts + failed probe + successful probe + the one
        // backlogged reply ('too soon') re-sent by the post-recovery backfill
        // (#5470). b stays isolated at 3 + 1 skipped.
        expect(a.send).toHaveBeenCalledTimes(6);
        expect(b.send).toHaveBeenCalledTimes(4);
      } finally { a.agent.dispose(); b.agent.dispose(); clock.mockRestore(); }
    });

    it('re-sends a backlogged final reply via the cooldown half-open probe with no new agent output (#5470)', async () => {
      const realNow = Date.now.bind(Date); let offset = 0;
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + offset);
      const f = await recoveryFixture();
      try {
        // The turn completed during a channel outage: its final reply is
        // skipped by the open circuit → backlogged, with a cooldown probe
        // timer armed (the timer's callback is invoked directly here).
        expect(await f.deliver('✅ final reply of the finished task')).toBe(false);
        expect(f.agent.deliveryCircuitStatus()).toMatchObject({ open: true, queuedReplies: 1 });
        expect((f.agent as any).sendCircuitRecoveryTimer).toBeTruthy();
        // Channel recovers; cooldown elapses with NO further agent output.
        f.send.mockResolvedValue('recovered');
        offset += 30_001;
        await (f.agent as any).probeSendCircuitRecovery();
        expect(f.localCallbacks.sendMessage.mock.calls.map(call => call[1]))
          .toEqual(['lost-a', 'lost-b', 'lost-c', '✅ final reply of the finished task']);
        expect(f.agent.deliveryCircuitStatus()).toEqual({ open: false, retryAtMs: 0, queuedReplies: 0 });
      } finally { f.agent.dispose(); clock.mockRestore(); }
    });

    it('a failed recovery probe keeps the circuit open, re-queues the reply and starts another cooldown (#5470)', async () => {
      const realNow = Date.now.bind(Date); let offset = 0;
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + offset);
      const f = await recoveryFixture();
      try {
        expect(await f.deliver('✅ final reply')).toBe(false);
        offset += 30_001;
        await (f.agent as any).probeSendCircuitRecovery();
        // Probe send failed → circuit re-opened with a fresh cooldown and the
        // probed reply re-queued for the next window (isolation preserved).
        expect(f.send).toHaveBeenCalledTimes(4);
        expect(f.agent.deliveryCircuitStatus()).toMatchObject({ open: true, queuedReplies: 1 });
        f.send.mockResolvedValue('recovered');
        expect(await f.deliver('still cooling down')).toBe(false);
        offset += 30_001;
        await (f.agent as any).probeSendCircuitRecovery();
        // The re-queued reply is retried (4th call failed, 5th succeeds) and
        // the backlog then drains through the closed circuit.
        expect(f.localCallbacks.sendMessage.mock.calls.map(call => call[1]))
          .toEqual(['lost-a', 'lost-b', 'lost-c', '✅ final reply', '✅ final reply', 'still cooling down']);
        expect(f.agent.deliveryCircuitStatus()).toEqual({ open: false, retryAtMs: 0, queuedReplies: 0 });
      } finally { f.agent.dispose(); clock.mockRestore(); }
    });

    it.each([400, 401, 403, 'expired'])('keeps permanent/auth failure %s closed to automatic probes', async status => {
      const realNow = Date.now.bind(Date); let offset = 0;
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + offset);
      const f = await recoveryFixture(Object.assign(new Error('rejected'), status === 'expired' ? { authExpired: true } : { detail: { httpStatus: status } }));
      try {
        expect(f.send).toHaveBeenCalledOnce();
        offset += 86_400_000;
        f.send.mockResolvedValue('not authorized to probe');
        expect(await f.deliver('later output')).toBe(false);
        expect(f.send).toHaveBeenCalledOnce();
      } finally { f.agent.dispose(); clock.mockRestore(); }
    });

    it('does not let an old successful probe clear a new session circuit', async () => {
      const realNow = Date.now.bind(Date); let offset = 0;
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + offset);
      const f = await recoveryFixture();
      try {
        offset += 30_001;
        let release!: (id: string) => void;
        f.send.mockImplementationOnce(() => new Promise<string>(resolve => { release = resolve; }));
        const oldProbe = f.deliver('old probe');
        f.agent.reset();
        f.send.mockRejectedValue(feishu400());
        await f.agent.processMessage({ chatId: 'oc_sendfail', payload: 'new session', messageId: 'new-session' });
        await vi.waitFor(() => expect(f.send).toHaveBeenCalledTimes(5));
        release('old-receipt'); expect(await oldProbe).toBe(true);
        offset += 30_001;
        expect(await f.deliver('still invalid target')).toBe(false);
        expect(f.send).toHaveBeenCalledTimes(5);
      } finally { f.agent.dispose(); clock.mockRestore(); }
    });

    it('a failing error-notice after an iterator error does not cascade into the outer Agent-loop handler (incident kill #2)', async () => {
      let call = 0;
      // Streamed text (send #1) succeeds; every later send — the ❌ Session
      // error notice, then the restart/circuit-breaker notices — hits the same
      // 400 the incident had.
      const { agent, localCallbacks } = makeAgent(
        [{ type: 'text', content: 'partial output' }],
        () => {
          call++;
          return call === 1 ? Promise.resolve() : Promise.reject(feishu400());
        }
      );
      // The SDK stream itself breaks AFTER producing output (messageCount ≥ 1,
      // so this is a runtime error, not a startup failure).
      const scripted = ((agent as any).createQueryStream as () => {
        iterator: AsyncGenerator;
      }).call(agent);
      async function* throwingIterator() {
        yield* scripted.iterator;
        throw new Error('upstream ECONNRESET');
      }
      (agent as any).createQueryStream = () => ({
        handle: { close: vi.fn(), cancel: vi.fn() },
        iterator: throwingIterator(),
      });

      void agent.processMessage({ chatId: 'oc_sendfail', payload: 'hello', messageId: 'msg_1' });

      // processIterator survived its catch path: the rejecting error-notice
      // was isolated, so execution reached the restart decision.
      await vi.waitFor(() => {
        expect((agent as any).restartManager.shouldRestart).toHaveBeenCalled();
      }, { timeout: 1000, interval: 20 });

      // The incident cascade marker: processIterator itself throwing lands in
      // the outer startAgentLoop catch ("Agent loop error"). Must be absent.
      const errorLogs = (agent as any).logger.error.mock.calls.map((c: any[]) =>
        String(c[c.length - 1])
      );
      expect(errorLogs.some((m: string) => m.includes('Agent loop error'))).toBe(false);
      // Text sent OK (1) + error notice attempted and 400-rejected (2). The
      // circuit-breaker notice is skipped: that 400 opened the circuit.
      const send = localCallbacks.sendMessage as ReturnType<typeof vi.fn>;
      expect(send.mock.calls.filter((c: any[]) => c[0] === 'oc_sendfail')).toHaveLength(2);
    });
  });

  describe('Issue #4322: upstream-API-error turn reported as failed, not ✅ Complete', () => {
    it('should send ❌ Failed notice (with request_id) and recordFailure when provider tags the result', async () => {
      const localCallbacks = createMockCallbacks();
      const agent = new ChatAgent({
        chatId: 'oc_upstream',
        callbacks: localCallbacks,
        apiKey: 'key',
        model: 'model',
        apiProtocol: 'anthropic',
      });

      // #4322 shape: the turn streamed partial user-visible work, THEN the SDK
      // gave up on an upstream overloaded_error but still emitted a subtype=
      // success result. The provider detected the stderr signature and tagged
      // the result (upstreamApiError + upstreamApiErrorStderr with the upstream
      // request_id), hoisted to top-level parsed fields by convertToLegacyFormat
      // (same shape as terminatedReason for the stall path).
      async function* upstreamErrorResultIterator() {
        yield { parsed: { type: 'text', role: 'assistant', content: 'partial work output' }, raw: {} };
        yield {
          parsed: {
            type: 'result',
            content: '✅ Complete | Cost: $1.3361 | Tokens: 71.8k',
            upstreamApiError: true,
            upstreamApiErrorStderr:
              'Error in API request: {"type":"error","error":{"type":"overloaded_error","code":"500",' +
              '"request_id":"20260714182952476a7a385dcd435c"}}',
          },
          raw: {},
        };
      }

      (agent as any).createQueryStream = () => ({
        handle: { close: vi.fn(), cancel: vi.fn() },
        iterator: upstreamErrorResultIterator(),
      });
      // BaseAgent mock doesn't define isAgentTeamsEnabled(); stub it so the
      // #3706 zero-tool check at the result marker doesn't throw and short-
      // circuit before the #4322 upstream-error branch runs.
      (agent as any).isAgentTeamsEnabled = () => false;

      void agent.processMessage({ chatId: 'oc_upstream', payload: 'hello', messageId: 'msg_1' });
      await vi.waitFor(
        () => {
          // ❌ Failed notice delivered, surfacing the upstream request_id (actionable).
          const failedCall = localCallbacks.sendMessage.mock.calls.find(
            (c: any[]) => typeof c[1] === 'string' && c[1].includes('上游 API 错误')
          );
          expect(failedCall).toBeDefined();
        },
        { timeout: 1000, interval: 20 }
      );

      const failedCall = localCallbacks.sendMessage.mock.calls.find(
        (c: any[]) => typeof c[1] === 'string' && c[1].includes('上游 API 错误')
      );
      expect(failedCall![1]).toContain('20260714182952476a7a385dcd435c');
      expect(failedCall![0]).toBe('oc_upstream');
      // Threaded to the turn's thread root (3rd sendMessage arg), like #4258.
      expect(failedCall![2]).toBe('thread-root-123');

      // recordFailure('upstream-api-error') — NOT recordSuccess — so chronic
      // upstream issues can trip the restart circuit.
      const rm = (agent as any).restartManager;
      expect(rm.recordFailure).toHaveBeenCalledWith('oc_upstream', 'upstream-api-error');
      expect(rm.recordSuccess).not.toHaveBeenCalled();
    });

    it('Issue #4322 (true-regression guard): an untagged successful turn does NOT fire the ❌ Failed notice', async () => {
      // Same stream shape (partial work + result) but WITHOUT the upstreamApiError
      // tag → a genuinely successful turn must be reported normally (recordSuccess),
      // proving the notice + recordFailure branch is gated on the provider tag and
      // not firing on every result. Revert the chat-agent branch and this still
      // passes; revert the provider tagging and the upstream-error test above
      // would regress (no notice / recordSuccess instead).
      const localCallbacks = createMockCallbacks();
      const agent = new ChatAgent({
        chatId: 'oc_ok',
        callbacks: localCallbacks,
        apiKey: 'key',
        model: 'model',
        apiProtocol: 'anthropic',
      });

      async function* okResultIterator() {
        yield { parsed: { type: 'text', role: 'assistant', content: 'done' }, raw: {} };
        yield { parsed: { type: 'result', content: '✅ Complete | Cost: $0.01 | Tokens: 0.5k' }, raw: {} };
      }

      (agent as any).createQueryStream = () => ({
        handle: { close: vi.fn(), cancel: vi.fn() },
        iterator: okResultIterator(),
      });
      (agent as any).isAgentTeamsEnabled = () => false;

      void agent.processMessage({ chatId: 'oc_ok', payload: 'hello', messageId: 'msg_1' });
      await vi.waitFor(
        () => {
          const rm = (agent as any).restartManager;
          expect(rm.recordSuccess).toHaveBeenCalledWith('oc_ok');
        },
        { timeout: 1000, interval: 20 }
      );

      expect(
        localCallbacks.sendMessage.mock.calls.some(
          (c: any[]) => typeof c[1] === 'string' && c[1].includes('上游 API 错误')
        )
      ).toBe(false);
      const rm = (agent as any).restartManager;
      expect(rm.recordFailure).not.toHaveBeenCalledWith('oc_ok', 'upstream-api-error');
    });

    it('Issue #4322 (edge case): an EMPTY turn killed by an upstream error surfaces only the ❌ notice, records upstream-api-error', async () => {
      // Boundary: when the SDK gives up on an upstream overload BEFORE any
      // content/tool flowed, the turn is BOTH empty (isEmptyTurn) and tagged
      // upstreamApiError. The upstream ❌ notice (with request_id, and the
      // correct "transient overload — retry shortly" diagnosis) must win over
      // the generic ⚠️ empty-turn notice — whose "session may be invalid, try
      // resetting" advice is wrong for a transient upstream error and would
      // otherwise double-notify. The recorded reason must be the more specific
      // 'upstream-api-error', not 'empty-turn'. True-regression for the
      // precedence fix: revert the `&& !upstreamApiError` guard (or the
      // recordFailure reorder) and this fails.
      const localCallbacks = createMockCallbacks();
      const agent = new ChatAgent({
        chatId: 'oc_empty_upstream',
        callbacks: localCallbacks,
        apiKey: 'key',
        model: 'model',
        apiProtocol: 'anthropic',
      });

      // Result-only stream (no assistant text / no tools) → isEmptyTurn becomes
      // true at the result, AND the result is tagged upstreamApiError.
      async function* emptyUpstreamErrorIterator() {
        yield {
          parsed: {
            type: 'result',
            content: '✅ Complete | Cost: $1.3361 | Tokens: 71.8k',
            upstreamApiError: true,
            upstreamApiErrorStderr:
              'Error in API request: {"type":"error","error":{"type":"overloaded_error","code":"500",' +
              '"request_id":"20260714182952476a7a385dcd435c"}}',
          },
          raw: {},
        };
      }

      (agent as any).createQueryStream = () => ({
        handle: { close: vi.fn(), cancel: vi.fn() },
        iterator: emptyUpstreamErrorIterator(),
      });
      (agent as any).isAgentTeamsEnabled = () => false;

      void agent.processMessage({
        chatId: 'oc_empty_upstream',
        payload: 'hello',
        messageId: 'msg_1',
      });

      await vi.waitFor(
        () => {
          const rm = (agent as any).restartManager;
          expect(rm.recordFailure).toHaveBeenCalledWith(
            'oc_empty_upstream',
            'upstream-api-error'
          );
        },
        { timeout: 1000, interval: 20 }
      );

      // ❌ upstream notice fired, surfacing the upstream request_id.
      const upstreamNotice = localCallbacks.sendMessage.mock.calls.find(
        (c: unknown[]) => typeof c[1] === 'string' && (c[1] as string).includes('上游 API 错误')
      );
      expect(upstreamNotice).toBeDefined();
      expect(upstreamNotice![1]).toContain('20260714182952476a7a385dcd435c');

      // ⚠️ empty-turn notice did NOT fire (no double notice).
      expect(
        localCallbacks.sendMessage.mock.calls.some(
          (c: unknown[]) => typeof c[1] === 'string' && (c[1] as string).includes('未产生任何可见输出')
        )
      ).toBe(false);

      const rm = (agent as any).restartManager;
      // More specific cause wins; the generic empty-turn reason is NOT recorded.
      expect(rm.recordFailure).not.toHaveBeenCalledWith('oc_empty_upstream', 'empty-turn');
      expect(rm.recordSuccess).not.toHaveBeenCalled();
    });
  });

  describe('Issue #4320: stop_reason surfaced in turn-complete log (Gap D)', () => {
    it('should log stopReason from parsed.metadata on turn completion', async () => {
      const localCallbacks = createMockCallbacks();
      const agent = new ChatAgent({
        chatId: 'oc_stop_reason',
        callbacks: localCallbacks,
        apiKey: 'key',
        model: 'model',
        apiProtocol: 'anthropic',
      });

      async function* resultIterator() {
        yield {
          parsed: {
            type: 'result',
            content: '✅ Complete',
            metadata: { stopReason: 'tool_use' },
          },
          raw: {},
        };
      }

      (agent as any).createQueryStream = () => ({
        handle: { close: vi.fn(), cancel: vi.fn() },
        iterator: resultIterator(),
      });

      void agent.processMessage({
        chatId: 'oc_stop_reason',
        payload: 'do something',
        messageId: 'msg_1',
      });
      // Gap D: the 'Result received, turn complete' log carries stopReason
      // threaded from parsed.metadata.stopReason. (Issue #4394: deterministic
      // wait for the log instead of a fixed 150ms wall-clock setTimeout.)
      const { logger } = agent as any;
      await vi.waitFor(
        () => {
          expect(logger.info).toHaveBeenCalledWith(
            expect.objectContaining({ stopReason: 'tool_use' }),
            'Result received, turn complete'
          );
        },
        { timeout: 1000, interval: 20 }
      );
    });

    it('should log stopReason undefined when metadata has no stopReason', async () => {
      const localCallbacks = createMockCallbacks();
      const agent = new ChatAgent({
        chatId: 'oc_stop_reason_none',
        callbacks: localCallbacks,
        apiKey: 'key',
        model: 'model',
        apiProtocol: 'anthropic',
      });

      async function* resultIterator() {
        yield {
          parsed: { type: 'result', content: '✅ Complete' },
          raw: {},
        };
      }

      (agent as any).createQueryStream = () => ({
        handle: { close: vi.fn(), cancel: vi.fn() },
        iterator: resultIterator(),
      });

      void agent.processMessage({
        chatId: 'oc_stop_reason_none',
        payload: 'do something',
        messageId: 'msg_1',
      });
      // When no stopReason is present the field is undefined (key present, value
      // absent) — an explicit marker rather than an omitted field. (Issue #4394:
      // deterministic wait instead of a fixed 150ms wall-clock setTimeout.)
      const { logger } = agent as any;
      await vi.waitFor(
        () => {
          expect(
            logger.info.mock.calls.find((c: any[]) => c[1] === 'Result received, turn complete')
          ).toBeDefined();
        },
        { timeout: 1000, interval: 20 }
      );
      const turnCompleteCall = logger.info.mock.calls.find(
        (c: any[]) => c[1] === 'Result received, turn complete'
      );
      expect((turnCompleteCall as any[])[0].stopReason).toBeUndefined();
    });

    it('should log numTurns / durationMs / durationApiMs on turn completion (Issue #4320 part 2)', async () => {
      const localCallbacks = createMockCallbacks();
      const agent = new ChatAgent({
        chatId: 'oc_turn_stats',
        callbacks: localCallbacks,
        apiKey: 'key',
        model: 'model',
        apiProtocol: 'anthropic',
      });

      async function* resultIterator() {
        yield {
          parsed: {
            type: 'result',
            content: '✅ Complete',
            metadata: { stopReason: 'end_turn', numTurns: 3, durationMs: 4200, durationApiMs: 3100 },
          },
          raw: {},
        };
      }

      (agent as any).createQueryStream = () => ({
        handle: { close: vi.fn(), cancel: vi.fn() },
        iterator: resultIterator(),
      });

      void agent.processMessage({
        chatId: 'oc_turn_stats',
        payload: 'do something',
        messageId: 'msg_1',
      });
      // Part 2: turn-level observability is surfaced alongside stopReason so a
      // premature end_turn (few round-trips / low API time) is diagnosable.
      // (Issue #4394: deterministic wait instead of a fixed 150ms setTimeout.)
      const { logger } = agent as any;
      await vi.waitFor(
        () => {
          expect(logger.info).toHaveBeenCalledWith(
            expect.objectContaining({ numTurns: 3, durationMs: 4200, durationApiMs: 3100 }),
            'Result received, turn complete'
          );
        },
        { timeout: 1000, interval: 20 }
      );
    });
  });

  it.each([false, true])('recovers UNKNOWN once without replaying input (tool emitted: %s)', async toolEmitted => {
    const { RestartManager: RealRestartManager } = await vi.importActual<typeof import('@disclaude/core')>('@disclaude/core');
    const callbacks = createMockCallbacks();
    const agent = new ChatAgent({ chatId: 'unknown-recovery', callbacks, apiKey: 'key', model: 'model', apiProtocol: 'anthropic' });
    const internals = agent as any;
    internals.restartManager = new RealRestartManager({ logger: internals.logger, initialBackoffMs: 5 });
    let fail!: () => void;
    const requestAccepted = new Promise<void>(resolve => { fail = resolve; });
    internals.createQueryStream = vi.fn(() => ({
      handle: { close: vi.fn(), cancel: vi.fn() },
      iterator: (async function* () {
        await requestAccepted;
        if (toolEmitted) {yield { parsed: { type: 'tool_use', content: 'operation already submitted' } };}
        throw new Error('opaque failure token=synthetic-credential');
      })(),
    }));
    await agent.processMessage({ chatId: 'unknown-recovery', payload: 'do work', messageId: 'source-123' });
    fail();
    await vi.waitFor(() => expect(JSON.stringify(callbacks.sendMessage.mock.calls)).toContain('自动恢复次数已用完'));
    expect(internals.createQueryStream).toHaveBeenCalledTimes(2);
    const { MessageChannel } = await import('@disclaude/core');
    const pushes = vi.mocked(MessageChannel).mock.results.flatMap(result => result.value.push.mock.calls);
    expect(pushes.filter(call => JSON.stringify(call).includes('do work'))).toHaveLength(1);
    const output = JSON.stringify(callbacks.sendMessage.mock.calls);
    expect(output).not.toContain('synthetic-credential');
    expect(output).toContain('系统没有自动重放工具');
    const [diagnostic] = internals.logger.error.mock.calls.find((call: any[]) => call[1] === 'Iterator error');
    expect(output).toContain(diagnostic.diagnosticId);
    expect(JSON.stringify(diagnostic)).not.toContain('synthetic-credential');
    agent.reset();
  });

  describe('Issue #2920: startup failure detection and diagnostics', () => {
    it('should detect startup failure and show diagnostic message (no stderr)', async () => {
      const localCallbacks = createMockCallbacks();
      const agent = new ChatAgent({
        chatId: 'oc_startup_fail',
        callbacks: localCallbacks,
        apiKey: 'key',
        model: 'model',
        apiProtocol: 'anthropic',
      });

      // Iterator that throws immediately (0 messages = startup failure)
      async function* failingIterator() {
        throw new Error('Invalid configuration');
      }

      (agent as any).createQueryStream = () => ({
        handle: { close: vi.fn(), cancel: vi.fn() },
        iterator: failingIterator(),
      });

      // Trigger the agent loop
      void agent.processMessage({
        chatId: 'oc_startup_fail',
        payload: 'hello',
        messageId: 'msg_1',
      });

      // Wait for processIterator to handle the error (Issue #4394:
      // deterministic wait for the diagnostic instead of a fixed 100ms
      // wall-clock setTimeout).
      await vi.waitFor(
        () => {
          expect(
            localCallbacks.sendMessage.mock.calls.find(
              (call: any[]) => typeof call[1] === 'string' && call[1].includes('Agent 启动失败')
            )
          ).toBeDefined();
        },
        { timeout: 1000, interval: 20 }
      );

      // Should show startup failure message
      const sendMessageCalls = localCallbacks.sendMessage.mock.calls;
      const diagnosticCall = sendMessageCalls.find(
        (call: any[]) => typeof call[1] === 'string' && call[1].includes('Agent 启动失败')
      );
      expect(diagnosticCall).toBeDefined();
      expect(diagnosticCall![1]).toContain('诊断 ID:');
      expect(diagnosticCall![1]).toContain('运行环境');
      expect(diagnosticCall![1]).toContain('/reset');
      for (const field of ['Run ID:', '会话 ID:', 'UTC:', '日志:', 'startup-failure', 'Invalid configuration']) {
        expect(diagnosticCall![1]).toContain(field);
      }

      // Session should be inactive
      expect(agent.hasActiveSession()).toBe(false);

      // onDone should be called
      expect(localCallbacks.onDone).toHaveBeenCalled();
    });

    it('keeps raw startup stderr out of user diagnostics', async () => {
      const localCallbacks = createMockCallbacks();
      const agent = new ChatAgent({
        chatId: 'oc_startup_stderr',
        callbacks: localCallbacks,
        apiKey: 'key',
        model: 'model',
        apiProtocol: 'anthropic',
      });

      // Iterator that throws with stderr attached
      async function* failingIteratorWithStderr() {
        const error = new Error('Invalid MCP configuration');
        (error as any).__stderr__ =
          'MCP server "amap-maps" failed to initialize\nCaused by: command is empty';
        throw error;
      }

      (agent as any).createQueryStream = () => ({
        handle: { close: vi.fn(), cancel: vi.fn() },
        iterator: failingIteratorWithStderr(),
      });

      void agent.processMessage({
        chatId: 'oc_startup_stderr',
        payload: 'hello',
        messageId: 'msg_1',
      });
      // Issue #4394: deterministic wait for the diagnostic instead of a fixed
      // 100ms wall-clock setTimeout.
      await vi.waitFor(
        () => {
          expect(
            localCallbacks.sendMessage.mock.calls.find(
              (call: any[]) => typeof call[1] === 'string' && call[1].includes('Agent 启动失败')
            )
          ).toBeDefined();
        },
        { timeout: 1000, interval: 20 }
      );

      // Should show stderr content in the diagnostic message
      const sendMessageCalls = localCallbacks.sendMessage.mock.calls;
      const diagnosticCall = sendMessageCalls.find(
        (call: any[]) => typeof call[1] === 'string' && call[1].includes('Agent 启动失败')
      );
      expect(diagnosticCall).toBeDefined();
      expect(diagnosticCall![1]).not.toContain('MCP server');
      expect(diagnosticCall![1]).not.toContain('command is empty');
      expect(diagnosticCall![1]).toContain('诊断 ID:');
    });

    it('should NOT trigger restart/circuit-breaker for startup failure', async () => {
      const localCallbacks = createMockCallbacks();
      const agent = new ChatAgent({
        chatId: 'oc_startup_no_retry',
        callbacks: localCallbacks,
        apiKey: 'key',
        model: 'model',
        apiProtocol: 'anthropic',
      });

      async function* failingIterator() {
        throw new Error('Invalid configuration');
      }

      (agent as any).createQueryStream = () => ({
        handle: { close: vi.fn(), cancel: vi.fn() },
        iterator: failingIterator(),
      });

      void agent.processMessage({
        chatId: 'oc_startup_no_retry',
        payload: 'hello',
        messageId: 'msg_1',
      });
      // Issue #4394: deterministic wait for the startup-failure diagnostic
      // (which proves the error path ran) instead of a fixed 100ms setTimeout.
      await vi.waitFor(
        () => {
          expect(
            localCallbacks.sendMessage.mock.calls.find(
              (call: any[]) => typeof call[1] === 'string' && call[1].includes('Agent 启动失败')
            )
          ).toBeDefined();
        },
        { timeout: 1000, interval: 20 }
      );

      // Session should be inactive (not restarted)
      expect(agent.hasActiveSession()).toBe(false);

      // Should NOT see the restart/backoff messages
      const sendMessageCalls = localCallbacks.sendMessage.mock.calls;
      const restartCall = sendMessageCalls.find(
        (call: any[]) => typeof call[1] === 'string' && call[1].includes('重新连接')
      );
      expect(restartCall).toBeUndefined();

      // Should NOT see circuit breaker message
      const circuitBreakerCall = sendMessageCalls.find(
        (call: any[]) => typeof call[1] === 'string' && call[1].includes('暂停处理')
      );
      expect(circuitBreakerCall).toBeUndefined();
    });

    it('should treat runtime error (with messages) as normal error, not startup failure', async () => {
      const localCallbacks = createMockCallbacks();
      const agent = new ChatAgent({
        chatId: 'oc_runtime_error',
        callbacks: localCallbacks,
        apiKey: 'key',
        model: 'model',
        apiProtocol: 'anthropic',
      });

      // Iterator that yields messages before throwing (runtime error).
      // Issue #4394: no real 20ms setTimeout — the gap between the yielded
      // message and the throw is irrelevant to the assertion (messageCount > 0
      // is what classifies this as a runtime error, not a startup failure), so
      // the iterator throws immediately after yielding. Deterministic, zero
      // wall-clock dependency.
      async function* runtimeErrorIterator() {
        yield { parsed: { type: 'text', content: 'Hello from agent' } };
        throw new Error('Runtime crash after messages; token=synthetic-runtime-secret');
      }

      (agent as any).createQueryStream = () => ({
        handle: { close: vi.fn(), cancel: vi.fn() },
        iterator: runtimeErrorIterator(),
      });

      void agent.processMessage({
        chatId: 'oc_runtime_error',
        payload: 'hello',
        messageId: 'msg_1',
      });
      // Issue #4394: deterministic wait for the Session-error diagnostic
      // instead of a fixed 150ms wall-clock setTimeout.
      await vi.waitFor(
        () => {
          expect(
            localCallbacks.sendMessage.mock.calls.find(
              (call: any[]) => typeof call[1] === 'string' && call[1].includes('本次请求中断')
            )
          ).toBeDefined();
        },
        { timeout: 1000, interval: 20 }
      );

      // Should show Session error (not startup failure)
      const sendMessageCalls = localCallbacks.sendMessage.mock.calls;
      const sessionErrorCall = sendMessageCalls.find(
        (call: any[]) => typeof call[1] === 'string' && call[1].includes('本次请求中断')
      );
      expect(sessionErrorCall).toBeDefined();
      expect(sessionErrorCall![1]).toContain('Runtime crash after messages');
      expect(sessionErrorCall![1]).not.toContain('synthetic-runtime-secret');

      // Should NOT show startup failure message
      const startupFailCall = sendMessageCalls.find(
        (call: any[]) => typeof call[1] === 'string' && call[1].includes('Agent 启动失败')
      );
      expect(startupFailCall).toBeUndefined();

      // Session should be inactive
      expect(agent.hasActiveSession()).toBe(false);
    });
  });

  describe('Issue #2926: abort mechanism for immediate stop/reset', () => {
    it('should break out of iterator when reset() is called during processing', async () => {
      const agent = new ChatAgent({
        chatId: 'oc_abort_test',
        callbacks,
        apiKey: 'key',
        model: 'model',
        apiProtocol: 'anthropic',
      });

      // Iterator that parks after the first yield until close() is called.
      // Issue #4394: no real 10ms setTimeout gaps — a real-timer gap made
      // "when does the pending next() settle" a host-load race; parking on a
      // promise that the mock handle's close() resolves makes it
      // deterministic: reset() calls queryHandle.close() synchronously →
      // every remaining next() settles immediately.
      // NOTE: the loop-head abort check (chat-agent.ts:1059) does NOT fire on
      // the reset() path — reset() nulls this.abortController after aborting
      // (chat-agent.ts:1670), so the check reads null and stays false. The
      // iterator therefore drains all 20 messages and the loop exits via the
      // explicit-close path (isSessionActive=false set before close). The
      // assertion only checks session-inactive, which that path satisfies.
      let releaseIterator!: () => void;
      const parked = new Promise<void>((resolve) => {
        releaseIterator = resolve;
      });
      async function* parkingIterator() {
        for (let i = 1; i <= 20; i++) {
          yield { parsed: { type: 'text', content: `msg-${i}` } };
          await parked; // park until close(); no real timer
        }
      }

      // Override createQueryStream on the instance
      (agent as any).createQueryStream = () => ({
        handle: { close: vi.fn(() => releaseIterator()), cancel: vi.fn() },
        iterator: parkingIterator(),
      });

      // Start the session by sending a message
      void agent.processMessage({ chatId: 'oc_abort_test', payload: 'hello', messageId: 'msg_1' });

      // Wait until the session is active (streaming has started), then reset.
      // (Issue #4394: deterministic wait instead of a fixed 50ms setTimeout.)
      await vi.waitFor(
        () => {
          expect(agent.hasActiveSession()).toBe(true);
        },
        { timeout: 1000, interval: 20 }
      );
      agent.reset();

      // Wait for processIterator to complete after the reset (Issue #4394:
      // deterministic wait instead of a fixed 100ms setTimeout).
      await vi.waitFor(
        () => {
          expect(agent.hasActiveSession()).toBe(false);
        },
        { timeout: 1000, interval: 20 }
      );

      // The agent should have stopped - verify session is not active
      expect(agent.hasActiveSession()).toBe(false);
    });

    it.each([false, true])('settles explicit stop without restart when close throws: %s', async (throwsOnClose) => {
      const agent = new ChatAgent({
        chatId: 'oc_stop_test',
        callbacks,
        apiKey: 'key',
        model: 'model',
        apiProtocol: 'anthropic',
      });

      // Issue #4394: same parking-iterator shape as the reset() test above.
      // Unlike reset(), stop() does NOT null abortController — the loop-head
      // abort check (chat-agent.ts:1059) fires on the first settled next(),
      // so this exercises the real abort-break path (verified: the abort log
      // fires and only msg-1 is processed before the break).
      let releaseIterator!: () => void;
      const parked = new Promise<void>((resolve) => {
        releaseIterator = resolve;
      });
      async function* parkingIterator() {
        for (let i = 1; i <= 20; i++) {
          yield { parsed: { type: 'text', content: `msg-${i}` } };
          await parked; // park until close(); no real timer
          if (throwsOnClose) { throw new Error('interrupted'); }
        }
      }

      (agent as any).createQueryStream = () => ({
        handle: { close: vi.fn(() => releaseIterator()), cancel: vi.fn() },
        iterator: parkingIterator(),
      });

      await agent.processMessage({ chatId: 'oc_stop_test', payload: 'hello', messageId: 'msg_1' });

      // Wait until the session is active (streaming has started), then stop.
      // (Issue #4394: deterministic wait instead of a fixed 50ms setTimeout.)
      await vi.waitFor(
        () => {
          expect(agent.hasActiveSession()).toBe(true);
        },
        { timeout: 1000, interval: 20 }
      );
      const completion = agent.turnCompleteFor('msg_1');
      const cancelled = completion?.catch((error: Error) => error.message);
      const stopped = agent.stop();

      expect(stopped).toBe(true);
      await vi.waitFor(() => expect(agent.isBusy).toBe(false));
      expect(await cancelled).toBe('Agent turn cancelled by stop');
      expect(callbacks.onDone).toHaveBeenCalledWith('oc_stop_test', 'thread-root-123');
      expect(callbacks.sendMessage).toHaveBeenCalledWith('oc_stop_test', '⏹️ 本轮已停止。', 'thread-root-123');
      expect(JSON.stringify(callbacks.sendMessage.mock.calls)).not.toMatch(/non_transient|会话已暂停/);
      expect(agent.hasActiveSession()).toBe(false);
      const [started] = turnEvents(agent, 'started');
      expect(turnEvents(agent, 'interrupted')).toEqual([expect.objectContaining({
        chatId: 'oc_stop_test', sourceMessageId: 'msg_1', runId: started.runId,
        traceId: started.traceId, diagnosticId: expect.any(String),
        interruptionCause: 'user_stop', user_visible: true,
      })]);
      await agent.dispose();
    });

    it.each(['wall-clock', 'no-progress'])('delivers the %s policy cause once to the original turn', async kind => {
      const callbacks = createMockCallbacks();
      const agent = new ChatAgent({ chatId: 'policy-chat', callbacks, apiKey: 'key', model: 'model' });
      let release!: () => void;
      const parked = new Promise<void>(resolve => { release = resolve; });
      (agent as any).createQueryStream = () => ({ handle: { close: vi.fn(release), cancel: vi.fn() },
        iterator: (async function* () { await parked; })() });
      const reason = `⏹️ **响应已停止**（${kind}；达到配置的上限 5 分钟）`;
      try {
        await agent.processMessage({ chatId: 'policy-chat', payload: 'work', messageId: 'policy-source', threadRootId: 'policy-root' });
        const rejected = expect(agent.turnCompleteFor('policy-source')).rejects.toThrow(reason);
        expect(agent.stop('another-chat', 'wrong owner')).toBe(false);
        expect(agent.stop('policy-chat', reason)).toBe(true);
        expect(agent.stop('policy-chat', 'duplicate reason')).toBe(false);
        await rejected;
        await vi.waitFor(() => expect(callbacks.onDone).toHaveBeenCalledExactlyOnceWith('policy-chat', 'policy-root'));
        expect(callbacks.sendMessage).toHaveBeenCalledExactlyOnceWith('policy-chat', reason, 'policy-root');
        expect(agent.isBusy).toBe(false);
        expect(agent.hasActiveSession()).toBe(false);
        expect((agent as any).stopReasons.size).toBe(0);
        const [started] = turnEvents(agent, 'started');
        expect(turnEvents(agent, 'interrupted')).toEqual([expect.objectContaining({
          chatId: 'policy-chat', sourceMessageId: 'policy-source', runId: started.runId,
          traceId: started.traceId, diagnosticId: expect.any(String),
          interruptionCause: 'activity_policy', stopReason: reason,
          errorMessage: expect.stringContaining(reason), user_visible: true,
        })]);
      } finally { release(); agent.dispose(); }
    });

    it('keeps a pending policy notice from completing an explicit replacement turn', async () => {
      const callbacks = createMockCallbacks();
      const reason = '⏹️ **响应已停止**（wall-clock；达到配置的绝对上限 5 分钟）';
      let releaseNotice!: () => void;
      const notice = new Promise<void>(resolve => { releaseNotice = resolve; });
      callbacks.sendMessage.mockImplementation(async (_chat, text) => { if (text === reason) { await notice; } });
      const agent = new ChatAgent({ chatId: 'policy-replace', callbacks, apiKey: 'key', model: 'model' });
      (agent as any).isAgentTeamsEnabled = () => false;
      let releaseOld!: () => void, releaseNew!: () => void;
      const old = new Promise<void>(resolve => { releaseOld = resolve; });
      const next = new Promise<void>(resolve => { releaseNew = resolve; });
      const create = vi.fn().mockReturnValueOnce({ handle: { close: vi.fn(releaseOld), cancel: vi.fn() },
        iterator: (async function* () { await old; })() })
        .mockReturnValueOnce({ handle: { close: vi.fn(releaseNew), cancel: vi.fn() }, iterator: (async function* () {
          await next;
          yield { parsed: { type: 'text', content: 'Explicit continuation finished' } };
          yield { parsed: { type: 'result', content: '✅ Complete' } };
        })() });
      (agent as any).createQueryStream = create;
      try {
        await agent.processMessage({ chatId: 'policy-replace', payload: 'old', messageId: 'old-source', threadRootId: 'old-root' });
        const rejected = expect(agent.turnCompleteFor('old-source')).rejects.toThrow('wall-clock');
        expect(agent.stop('policy-replace', reason)).toBe(true);
        await rejected;
        await vi.waitFor(() => expect(callbacks.sendMessage).toHaveBeenCalledWith('policy-replace', reason, 'old-root'));
        await agent.processMessage({ chatId: 'policy-replace', payload: 'continue', messageId: 'new-source', threadRootId: 'new-root' });
        releaseNotice();
        expect(agent.isBusy).toBe(true);
        releaseNew();
        await agent.turnCompleteFor('new-source');
        await vi.waitFor(() => expect(callbacks.onDone).toHaveBeenCalledExactlyOnceWith('policy-replace', 'new-root'));
        expect(callbacks.sendMessage.mock.calls.filter(([, text]) => text === reason)).toHaveLength(1);
        expect(callbacks.sendMessage).toHaveBeenCalledWith('policy-replace', 'Explicit continuation finished', 'new-root');
        expect(create).toHaveBeenCalledTimes(2);
        const oldStarted = turnEvents(agent, 'started').find(event => event.sourceMessageId === 'old-source');
        expect(turnEvents(agent, 'interrupted')).toEqual([expect.objectContaining({
          sourceMessageId: 'old-source', runId: oldStarted.runId,
          traceId: oldStarted.traceId, interruptionCause: 'activity_policy', user_visible: true,
        })]);
        expect(turnEvents(agent, 'completed')).toEqual([expect.objectContaining({ sourceMessageId: 'new-source' })]);
      } finally { releaseOld(); releaseNotice(); releaseNew(); agent.dispose(); }
    });

    it('records each queued unfinished input once when the session is stopped', async () => {
      const callbacks = createMockCallbacks();
      const agent = new ChatAgent({ chatId: 'queued-stop', callbacks, apiKey: 'key', model: 'model' });
      let release!: () => void;
      const parked = new Promise<void>(resolve => { release = resolve; });
      (agent as any).createQueryStream = () => ({ handle: { close: vi.fn(release), cancel: vi.fn() },
        iterator: (async function* () {
          yield { parsed: { type: 'text', content: 'Working on the first input' } };
          await parked;
        })() });
      try {
        await agent.processMessage({ chatId: 'queued-stop', payload: 'first', messageId: 'first-source', threadRootId: 'first-root' });
        await vi.waitFor(() => expect(callbacks.sendMessage).toHaveBeenCalledWith('queued-stop', 'Working on the first input', 'first-root'));
        await agent.processMessage({ chatId: 'queued-stop', payload: 'second', messageId: 'second-source', threadRootId: 'second-root' });
        const rejected = ['first-source', 'second-source'].map(id => expect(agent.turnCompleteFor(id)).rejects.toThrow('cancelled by stop'));
        expect(agent.stop()).toBe(true);
        await Promise.all(rejected);
        await vi.waitFor(() => expect(callbacks.onDone).toHaveBeenCalled());
        const started = turnEvents(agent, 'started');
        const interrupted = turnEvents(agent, 'interrupted');
        expect(interrupted).toHaveLength(2);
        for (const source of started) {
          expect(interrupted).toContainEqual(expect.objectContaining({
            sourceMessageId: source.sourceMessageId, runId: source.runId, traceId: source.traceId,
            diagnosticId: expect.any(String), interruptionCause: 'user_stop',
            user_visible: source.sourceMessageId === 'first-source',
          }));
        }
        expect(callbacks.sendMessage.mock.calls.filter(([, text]) => text === '⏹️ 本轮已停止。')).toEqual([
          ['queued-stop', '⏹️ 本轮已停止。', 'first-root'],
        ]);
      } finally { release(); agent.dispose(); }
    });

    it('does not give a completed input a second terminal when stopping idle background work', async () => {
      const callbacks = createMockCallbacks();
      const agent = new ChatAgent({ chatId: 'completed-stop', callbacks, apiKey: 'key', model: 'model' });
      (agent as any).isAgentTeamsEnabled = () => false;
      let release!: () => void;
      const parked = new Promise<void>(resolve => { release = resolve; });
      (agent as any).createQueryStream = () => ({ handle: { close: vi.fn(release), cancel: vi.fn() },
        iterator: (async function* () {
          yield { parsed: { type: 'text', content: 'Completed answer' } };
          yield { parsed: { type: 'result', content: '✅ Complete' } };
          await parked;
        })() });
      try {
        await agent.processMessage({ chatId: 'completed-stop', payload: 'work', messageId: 'completed-source' });
        await agent.turnCompleteFor('completed-source');
        await vi.waitFor(() => expect(agent.isBusy).toBe(false));
        expect(agent.stop()).toBe(true);
        await vi.waitFor(() => expect(agent.hasActiveSession()).toBe(false));
        expect(turnEvents(agent, 'completed')).toHaveLength(1);
        expect(turnEvents(agent, 'interrupted')).toEqual([]);
      } finally { release(); agent.dispose(); }
    });

    describe('background terminal lifecycle', () => {
      const gate = () => {
        let release!: () => void;
        const promise = new Promise<void>(resolve => { release = resolve; });
        return { promise, release };
      };
      const terminalsFor = (agent: ChatAgent, id: string) =>
        ['completed', 'failed', 'interrupted'].flatMap(state => turnEvents(agent, state))
          .filter(event => event.sourceMessageId === id);

      it.each([false, true])('delivers natural background output once without resettling its parent, then records a new input (failed=%s)', async failed => {
        const callbacks = { ...createMockCallbacks(), onTurnResult: vi.fn().mockResolvedValue(undefined) };
        const agent = new ChatAgent({ chatId: 'background-terminal', callbacks, apiKey: 'key', model: 'model' });
        (agent as any).isAgentTeamsEnabled = () => false;
        const parent = gate(), child = gate(), follow = gate();
        const create = vi.fn(() => ({ handle: { close: vi.fn(), cancel: vi.fn() },
          iterator: (async function* () {
            await parent.promise;
            yield { parsed: { type: 'text', content: '', metadata: { backgroundTask: { id: 'owned-child', state: 'running' } } } };
            yield { parsed: { type: 'text', content: 'Parent dispatched the child.' } };
            yield { parsed: { type: 'result', content: '' } };
            await child.promise;
            yield { parsed: { type: 'text', content: '', metadata: { backgroundTask: { id: 'owned-child', state: 'completed' } } } };
            yield { parsed: { type: 'text', content: 'Child completed naturally.' } };
            yield { parsed: { type: 'result', content: '' } };
            await follow.promise;
            yield { parsed: { type: 'text', content: 'Independent follow-up.' } };
            yield { parsed: { type: 'result', content: '', ...(failed ? { terminatedReason: 'turn_failed' } : {}) } };
            throw new Error('Owned iterator failure after the completed inputs');
          })() }));
        (agent as any).createQueryStream = create;
        try {
          await agent.processMessage({ chatId: 'background-terminal', payload: 'start a background child', messageId: 'parent-input', threadRootId: 'parent-root', chatType: 'group' });
          parent.release();
          await agent.turnCompleteFor('parent-input');
          await vi.waitFor(() => expect(callbacks.onDone).toHaveBeenCalledTimes(1));
          expect(agent.activeBackgroundTaskCount).toBe(1);
          child.release();
          await vi.waitFor(() => expect(callbacks.onDone).toHaveBeenCalledTimes(2));
          expect(agent.activeBackgroundTaskCount).toBe(0);
          expect(callbacks.sendMessage.mock.calls.filter(([, text]) => text === 'Child completed naturally.')).toEqual([
            ['background-terminal', 'Child completed naturally.', 'parent-root'],
          ]);
          expect(callbacks.onTurnResult).toHaveBeenCalledTimes(2);
          expect(terminalsFor(agent, 'parent-input')).toEqual([
            expect.objectContaining({ state: 'completed', sourceMessageId: 'parent-input' }),
          ]);

          await agent.processMessage({ chatId: 'background-terminal', payload: 'explicit next input', messageId: 'follow-input', threadRootId: 'follow-root' });
          const completion = agent.turnCompleteFor('follow-input')!;
          const observed = failed ? expect(completion).rejects.toThrow('Provider turn failed') : expect(completion).resolves.toBeUndefined();
          follow.release();
          await observed;
          await vi.waitFor(() => expect(agent.hasActiveSession()).toBe(false));
          expect(create).toHaveBeenCalledTimes(1);
          expect(terminalsFor(agent, 'parent-input')).toHaveLength(1);
          expect(terminalsFor(agent, 'follow-input')).toEqual([
            expect.objectContaining({ state: failed ? 'failed' : 'completed', sourceMessageId: 'follow-input' }),
          ]);
          for (const id of ['parent-input', 'follow-input']) {
            const started = turnEvents(agent, 'started').find(event => event.sourceMessageId === id);
            expect(terminalsFor(agent, id)[0]).toMatchObject({ runId: started.runId, traceId: started.traceId });
          }
          expect(callbacks.onTurnResult).toHaveBeenCalledTimes(3);
          expect(callbacks.onDone).toHaveBeenCalledTimes(3);
          expect(callbacks.sendMessage.mock.calls.some(([, text, root]) => String(text).includes('Independent follow-up.') && root === 'follow-root')).toBe(true);
        } finally { parent.release(); child.release(); follow.release(); agent.dispose(); }
      });

      it.each(['failed', 'completed'] as const)('honors a terminal task_notification after a snapshot so a killed child cannot stay running (#5330, %s)', async state => {
        const callbacks = { ...createMockCallbacks(), onTurnResult: vi.fn().mockResolvedValue(undefined) };
        const agent = new ChatAgent({ chatId: 'background-snapshot', callbacks, apiKey: 'key', model: 'model' });
        (agent as any).isAgentTeamsEnabled = () => false;
        const parent = gate(), terminal = gate(), follow = gate();
        (agent as any).createQueryStream = () => ({ handle: { close: vi.fn(), cancel: vi.fn() },
          iterator: (async function* () {
            await parent.promise;
            // background_tasks_changed snapshot: stateless id list that still
            // contains the child the CLI silently killed after this turn.
            yield { parsed: { type: 'text', content: '', metadata: { backgroundTaskIds: ['snap-child'] } } };
            yield { parsed: { type: 'text', content: 'Parent dispatched the child.' } };
            yield { parsed: { type: 'result', content: '' } };
            await terminal.promise;
            // Late task_notification: the only visible evidence the child died.
            yield { parsed: { type: 'text', content: '', metadata: { backgroundTask: { id: 'snap-child', state } } } };
            yield { parsed: { type: 'text', content: `Child settled (${state}).` } };
            yield { parsed: { type: 'result', content: '' } };
            await follow.promise;
          })() });
        try {
          await agent.processMessage({ chatId: 'background-snapshot', payload: 'start a snapshotted child', messageId: 'parent-input' });
          parent.release();
          await agent.turnCompleteFor('parent-input');
          await vi.waitFor(() => expect(callbacks.onDone).toHaveBeenCalledTimes(1));
          expect(agent.activeBackgroundTaskCount).toBe(1);
          expect(agent.hasPendingWork).toBe(true);
          terminal.release();
          await vi.waitFor(() => expect(callbacks.onDone).toHaveBeenCalledTimes(2));
          expect(agent.activeBackgroundTaskCount).toBe(0);
          // Session still live: pending work must drop with the terminal event,
          // not latch until the query closes (#5330 busy-queue fake hang).
          expect(agent.hasPendingWork).toBe(false);
          expect(callbacks.sendMessage.mock.calls.some(([, text]) => String(text).includes(`Child settled (${state}).`))).toBe(true);
        } finally { parent.release(); terminal.release(); follow.release(); agent.dispose(); }
      });

      it('drops background continuation pending once every native background task settles (#5330)', async () => {
        const callbacks = { ...createMockCallbacks(), onTurnResult: vi.fn().mockResolvedValue(undefined) };
        const agent = new ChatAgent({ chatId: 'background-unlatch', callbacks, apiKey: 'key', model: 'model' });
        (agent as any).isAgentTeamsEnabled = () => false;
        const parent = gate(), child = gate(), follow = gate();
        (agent as any).createQueryStream = () => ({ handle: { close: vi.fn(), cancel: vi.fn() },
          iterator: (async function* () {
            await parent.promise;
            yield { parsed: { type: 'text', content: '', metadata: { backgroundTask: { id: 'owned-child', state: 'running' } } } };
            yield { parsed: { type: 'text', content: 'Parent dispatched the child.' } };
            yield { parsed: { type: 'result', content: '' } };
            await child.promise;
            yield { parsed: { type: 'text', content: '', metadata: { backgroundTask: { id: 'owned-child', state: 'completed' } } } };
            yield { parsed: { type: 'text', content: 'Child completed.' } };
            yield { parsed: { type: 'result', content: '' } };
            await follow.promise;
          })() });
        try {
          await agent.processMessage({ chatId: 'background-unlatch', payload: 'start a child', messageId: 'parent-input' });
          parent.release();
          await agent.turnCompleteFor('parent-input');
          await vi.waitFor(() => expect(callbacks.onDone).toHaveBeenCalledTimes(1));
          expect(agent.hasPendingWork).toBe(true);
          child.release();
          await vi.waitFor(() => expect(callbacks.onDone).toHaveBeenCalledTimes(2));
          expect(agent.activeBackgroundTaskCount).toBe(0);
          // No queued input, no active turn, no live background id: the agent
          // must not keep reporting pending work (isProjectBusy busy-queue).
          expect(agent.hasPendingWork).toBe(false);
          await expect(agent.waitForWorkSettlement()).resolves.toBeUndefined();
        } finally { parent.release(); child.release(); follow.release(); agent.dispose(); }
      });

      it.each(['stall', 'missing-reply'] as const)('records the first %s failure but never a second terminal for the same input', async reason => {
        const callbacks = { ...createMockCallbacks(), onTurnResult: vi.fn().mockResolvedValue(undefined) };
        // Keep missing-reply detection true after its first undelivered warning.
        if (reason === 'missing-reply') { callbacks.sendMessage.mockRejectedValueOnce(new Error('Owned delivery failure')); }
        const agent = new ChatAgent({ chatId: 'background-failure', callbacks, apiKey: 'key', model: 'model' });
        (agent as any).isAgentTeamsEnabled = () => false;
        const first = gate(), late = gate(), end = gate();
        (agent as any).createQueryStream = () => ({ handle: { close: vi.fn(end.release), cancel: vi.fn() },
          iterator: (async function* () {
            await first.promise;
            if (reason === 'missing-reply') { yield { parsed: { type: 'tool_use', content: 'owned tool metadata' } }; }
            yield { parsed: { type: 'result', content: '', ...(reason === 'stall' ? { terminatedReason: 'stall' } : {}) } };
            await late.promise;
            if (reason === 'missing-reply') { yield { parsed: { type: 'tool_use', content: 'late owned tool metadata' } }; }
            yield { parsed: { type: 'result', content: '', ...(reason === 'stall' ? { terminatedReason: 'stall' } : {}) } };
            await end.promise;
          })() });
        try {
          await agent.processMessage({ chatId: 'background-failure', payload: 'owned failing work', messageId: 'failure-input' });
          const completion = expect(agent.turnCompleteFor('failure-input')).rejects.toThrow();
          first.release();
          await completion;
          await vi.waitFor(() => expect(callbacks.onDone).toHaveBeenCalledTimes(1));
          expect(terminalsFor(agent, 'failure-input')).toEqual([
            expect.objectContaining({ state: 'failed', sourceMessageId: 'failure-input' }),
          ]);
          late.release();
          await vi.waitFor(() => expect(callbacks.onDone).toHaveBeenCalledTimes(2));
          expect(terminalsFor(agent, 'failure-input')).toHaveLength(1);
          expect(callbacks.onTurnResult).toHaveBeenCalledTimes(2);
        } finally { first.release(); late.release(); end.release(); agent.dispose(); }
      });
    });

    it('should abort AbortController on reset()', () => {
      const agent = new ChatAgent({
        chatId: 'oc_reset_abort_test',
        callbacks,
        apiKey: 'key',
        model: 'model',
        apiProtocol: 'anthropic',
      });

      // Start a session to create AbortController
      void agent.processMessage({
        chatId: 'oc_reset_abort_test',
        payload: 'hello',
        messageId: 'msg_1',
      });
      expect(agent.hasActiveSession()).toBe(true);

      // The abortController should exist
      const ac = (agent as any).abortController as AbortController;
      expect(ac).not.toBeNull();
      expect(ac.signal.aborted).toBe(false);

      // Reset should abort it
      agent.reset();
      expect(ac.signal.aborted).toBe(true);
      expect((agent as any).abortController).toBeNull();
    });

    it('should abort AbortController on stop()', () => {
      const agent = new ChatAgent({
        chatId: 'oc_stop_abort_test',
        callbacks,
        apiKey: 'key',
        model: 'model',
        apiProtocol: 'anthropic',
      });

      void agent.processMessage({
        chatId: 'oc_stop_abort_test',
        payload: 'hello',
        messageId: 'msg_1',
      });
      const ac = (agent as any).abortController as AbortController;

      agent.stop();
      expect(ac.signal.aborted).toBe(true);
    });

    it('should abort AbortController on shutdown()', async () => {
      const agent = new ChatAgent({
        chatId: 'oc_shutdown_abort_test',
        callbacks,
        apiKey: 'key',
        model: 'model',
        apiProtocol: 'anthropic',
      });

      void agent.processMessage({
        chatId: 'oc_shutdown_abort_test',
        payload: 'hello',
        messageId: 'msg_1',
      });
      const ac = (agent as any).abortController as AbortController;

      await agent.shutdown();
      expect(ac.signal.aborted).toBe(true);
      expect((agent as any).abortController).toBeNull();
    });
  });

  describe('backend terminal interruption', () => {
    it('admits an explicit follow-up while the stopped notice is still pending', async () => {
      const callbacks = createMockCallbacks();
      let finishNotice!: () => void, noticeStarted!: () => void;
      const notice = new Promise<void>(resolve => { finishNotice = resolve; });
      const notified = new Promise<void>(resolve => { noticeStarted = resolve; });
      callbacks.sendMessage.mockImplementation(async (_chat, text) => {
        if (text === '⏹️ 本轮已停止。') { noticeStarted(); await notice; }
      });
      const agent = new ChatAgent({ chatId: 'backend-resume', callbacks, apiKey: 'key', model: 'model', apiProtocol: 'anthropic' });
      (agent as any).isAgentTeamsEnabled = () => false;
      let interrupt!: () => void, complete!: () => void;
      const interrupted = new Promise<void>(resolve => { interrupt = resolve; });
      const completed = new Promise<void>(resolve => { complete = resolve; });
      async function* first() {
        await interrupted;
        yield { parsed: { type: 'result', content: '', terminatedReason: 'interrupted' } };
      }
      async function* second() {
        await completed;
        yield { parsed: { type: 'text', content: 'Explicit follow-up completed.' } };
        yield { parsed: { type: 'result', content: '✅ Complete' } };
      }
      const create = vi.fn()
        .mockReturnValueOnce({ handle: { close: vi.fn(), cancel: vi.fn() }, iterator: first() })
        .mockReturnValueOnce({ handle: { close: vi.fn(), cancel: vi.fn() }, iterator: second() });
      (agent as any).createQueryStream = create;
      try {
        await agent.processMessage({ chatId: 'backend-resume', payload: 'first', messageId: 'old' });
        const rejected = expect(agent.turnCompleteFor('old')).rejects.toThrow('interrupted');
        interrupt();
        await notified;
        await rejected;
        expect(agent.hasActiveSession()).toBe(false);
        expect(agent.isBusy).toBe(false);
        await agent.processMessage({ chatId: 'backend-resume', payload: 'resume explicitly', messageId: 'new' });
        expect(create).toHaveBeenCalledTimes(2);
        finishNotice();
        await Promise.resolve();
        await Promise.resolve();
        expect(agent.hasActiveSession()).toBe(true);
        expect(agent.isBusy).toBe(true);
        complete();
        await agent.turnCompleteFor('new');
        expect(callbacks.sendMessage.mock.calls.some(call => call[1] === 'Explicit follow-up completed.')).toBe(true);
      } finally { finishNotice(); complete(); agent.dispose(); }
    });

    it.each([{ partial: false, once: false }, { partial: true, once: false }, { partial: false, once: true }, { partial: true, once: true }])('rejects interrupted work without success or automatic replay (%j)', async ({ partial, once }) => {
      const callbacks = { ...createMockCallbacks(), onTurnResult: vi.fn().mockResolvedValue(undefined) };
      const agent = new ChatAgent({ chatId: 'backend-stop', callbacks, apiKey: 'key', model: 'model', apiProtocol: 'anthropic' });
      (agent as any).isAgentTeamsEnabled = () => false;
      const close = vi.fn();
      let publish!: () => void;
      const ready = new Promise<void>(resolve => { publish = resolve; });
      async function* output() {
        await ready;
        if (partial) { yield { parsed: { type: 'text', content: 'Partial findings retained.' } }; }
        yield { parsed: { type: 'result', content: '⏹️ Codex turn interrupted', terminatedReason: 'interrupted' } };
        yield { parsed: { type: 'text', content: 'Late output must not be published.' } };
      }
      const create = vi.fn(() => ({ handle: { close, cancel: vi.fn() }, iterator: output() }));
      (agent as any).createQueryStream = create;
      try {
        const run = once ? agent.runOnce('backend-stop', 'Continue the task', 'interrupt-msg')
          : agent.processMessage({ chatId: 'backend-stop', payload: 'Continue the task', messageId: 'interrupt-msg' });
        await vi.waitFor(() => expect(agent.turnCompleteFor('interrupt-msg')).toBeDefined());
        if (!once) { await run; } // Publish only after the original input was accepted.
        const rejected = expect(once ? run : agent.turnCompleteFor('interrupt-msg')).rejects.toThrow('interrupted');
        publish();
        await rejected;
        await vi.waitFor(() => expect(agent.hasActiveSession()).toBe(false));
        expect(agent.isBusy).toBe(false);
        expect(close).toHaveBeenCalled();
        expect(create).toHaveBeenCalledTimes(1);
        expect(callbacks.onTurnResult).not.toHaveBeenCalledWith(expect.objectContaining({ success: true }));
        expect((agent as any).restartManager.recordSuccess).not.toHaveBeenCalled();
        expect((agent as any).restartManager.recordFailure).not.toHaveBeenCalled();
        expect(callbacks.sendMessage.mock.calls.some(call => call[1] === '⏹️ 本轮已停止。')).toBe(true);
        expect(callbacks.sendMessage.mock.calls.some(call => String(call[1]).includes('Late output'))).toBe(false);
        await vi.waitFor(() => expect(turnEvents(agent, 'interrupted')).toHaveLength(1));
        const [started] = turnEvents(agent, 'started');
        expect(turnEvents(agent, 'interrupted')).toEqual([expect.objectContaining({
          sourceMessageId: 'interrupt-msg', runId: started.runId, traceId: started.traceId,
          diagnosticId: expect.any(String), interruptionCause: 'backend_interrupted', user_visible: true,
        })]);
      } finally { agent.dispose(); }
    });
  });

  describe('service restart interruption (#5273)', () => {
    it('delivers a prior-process interruption before accepting the next session turn', async () => {
      const directory = mkdtempSync(join(tmpdir(), 'chat-agent-reconcile-'));
      const journalPath = join(directory, 'turns.json');
      const previousProcess = new ServiceTurnRecoveryStore(journalPath);
      previousProcess.initialize(100);
      previousProcess.startTurn({
        chatId: 'reconcile-chat',
        sessionKey: 'reconcile-chat',
        traceId: 'reconcile-chat:old-message',
        runId: 'old-run',
        sourceMessageId: 'old-message',
        startedAt: 100,
      });
      const nextProcess = new ServiceTurnRecoveryStore(journalPath);
      nextProcess.initialize(200);
      const localCallbacks = createMockCallbacks();
      localCallbacks.sendMessage.mockResolvedValue('restart-notice-receipt');
      const agent = new ChatAgent({
        chatId: 'reconcile-chat', callbacks: localCallbacks, apiKey: 'key', model: 'model',
        apiProtocol: 'anthropic', turnRecovery: nextProcess,
      });
      (agent as any).isAgentTeamsEnabled = () => false;
      (agent as any).createQueryStream = vi.fn(() => ({
        handle: { close: vi.fn(), cancel: vi.fn() },
        iterator: (async function* () {
          yield { parsed: { type: 'text', content: 'New request response.' } };
          yield { parsed: { type: 'result', content: '✅ Complete' } };
        })(),
      }));

      try {
        await agent.processMessage({ chatId: 'reconcile-chat', payload: 'new request', messageId: 'new-message' });
        await agent.turnCompleteFor('new-message');
        expect(localCallbacks.sendMessage.mock.calls[0]?.[1]).toContain('old-message');
        expect(localCallbacks.sendMessage.mock.calls[0]?.[1]).toContain('系统没有自动重放');
        expect(localCallbacks.sendMessage.mock.calls[1]?.[1]).toBe('New request response.');
        expect(nextProcess.getPendingNotifications('reconcile-chat')).toEqual([]);
      } finally {
        agent.dispose();
        rmSync(directory, { recursive: true, force: true });
      }
    });

    it('persists and delivers a distinct interruption without replaying the Codex turn', async () => {
      const directory = mkdtempSync(join(tmpdir(), 'chat-agent-restart-'));
      const journalPath = join(directory, 'turns.json');
      const store = new ServiceTurnRecoveryStore(journalPath);
      store.initialize();
      const localCallbacks = createMockCallbacks();
      localCallbacks.sendMessage.mockResolvedValue('restart-notice-receipt');
      const agent = new ChatAgent({
        chatId: 'restart-chat',
        callbacks: localCallbacks,
        apiKey: 'key',
        model: 'gpt-5.6-luna',
        agentBackend: 'codex',
        sdkSessionKey: 'restart-chat::topic-root',
        turnRecovery: store,
      });
      (agent as any).isAgentTeamsEnabled = () => false;
      let release!: () => void;
      const parked = new Promise<void>(resolve => { release = resolve; });
      async function* activeTurn() {
        await parked;
        yield { parsed: { type: 'text', content: 'This late output must be suppressed.' } };
        yield { parsed: { type: 'result', content: '✅ Complete' } };
      }
      const close = vi.fn();
      const createQueryStream = vi.fn(() => ({ handle: { close, cancel: vi.fn() }, iterator: activeTurn() }));
      (agent as any).createQueryStream = createQueryStream;

      try {
        await agent.processMessage({
          chatId: 'restart-chat',
          payload: 'Continue the research task',
          messageId: 'source-message-1',
          threadRootId: 'topic-root',
        });
        expect(agent.isBusy).toBe(true);
        expect(JSON.parse(readFileSync(journalPath, 'utf8')).turns[0]).toMatchObject({
          runId: expect.any(String),
          sourceMessageId: 'source-message-1',
          state: 'active',
        });

        await agent.interruptForServiceRestart(100);
        const { turns } = JSON.parse(readFileSync(journalPath, 'utf8'));
        const [persisted] = turns;
        expect(persisted).toMatchObject({
          sourceMessageId: 'source-message-1',
          state: 'interrupted_by_service_restart',
          interruptionCause: 'service_restart',
          noticeDeliveredAt: expect.any(Number),
        });
        expect(localCallbacks.sendMessage).toHaveBeenCalledWith(
          'restart-chat',
          expect.stringContaining('系统没有自动重放'),
          'topic-root'
        );

        release();
        await vi.waitFor(() => expect(agent.hasActiveSession()).toBe(false));
        expect(createQueryStream).toHaveBeenCalledTimes(1);
        expect(localCallbacks.sendMessage).toHaveBeenCalledTimes(1);
        expect(localCallbacks.sendMessage).not.toHaveBeenCalledWith(
          'restart-chat', '⏹️ 本轮已停止。', expect.anything()
        );
      } finally {
        release();
        agent.dispose();
        rmSync(directory, { recursive: true, force: true });
      }
    });
  });

  it('keeps the last durable active record if persisting restart interruption fails', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'restart-journal-failure-'));
    const filePath = join(directory, 'turns.json');
    const store = new ServiceTurnRecoveryStore(filePath);
    store.initialize();
    const callbacks = createMockCallbacks();
    callbacks.sendMessage.mockResolvedValue('restart-notice-receipt');
    const agent = new ChatAgent({ chatId: 'restart-disk-failure', callbacks, apiKey: 'key', model: 'model', turnRecovery: store });
    let release!: () => void;
    const parked = new Promise<void>(resolve => { release = resolve; });
    (agent as any).createQueryStream = () => ({ handle: { close: vi.fn(), cancel: vi.fn() },
      iterator: (async function* () { await parked; })() });
    try {
      await agent.processMessage({ chatId: 'restart-disk-failure', payload: 'work', messageId: 'durable-input' });
      const rejected = expect(agent.turnCompleteFor('durable-input')).rejects.toThrow('service restart');
      vi.spyOn(store, 'interruptSession').mockImplementation(() => { throw new Error('Disk full'); });
      await agent.interruptForServiceRestart(1);
      await rejected;
      agent.dispose();
      expect(JSON.parse(readFileSync(filePath, 'utf8')).turns[0].state).toBe('active');
      const recovered = new ServiceTurnRecoveryStore(filePath).initialize();
      expect(recovered).toEqual([expect.objectContaining({ sourceMessageId: 'durable-input', state: 'interrupted_by_service_restart' })]);
    } finally { release(); agent.dispose(); rmSync(directory, { recursive: true, force: true }); }
  });

  it('reconciles an input accepted before history loading without later pushing or replaying it', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'restart-history-loading-'));
    const filePath = join(directory, 'turns.json');
    const store = new ServiceTurnRecoveryStore(filePath);
    store.initialize();
    const callbacks = createMockCallbacks();
    callbacks.sendMessage.mockResolvedValue('restart-notice-receipt');
    const agent = new ChatAgent({ chatId: 'restart-history', callbacks, apiKey: 'key', model: 'model', turnRecovery: store });
    let releaseHistory!: () => void;
    const history = new Promise<void>(resolve => { releaseHistory = resolve; });
    let releaseIterator!: () => void;
    const parked = new Promise<void>(resolve => { releaseIterator = resolve; });
    (agent as any).historyManager.loadFirstMessageHistory = () => history;
    (agent as any).createQueryStream = () => ({ handle: { close: vi.fn(), cancel: vi.fn() },
      iterator: (async function* () { await parked; })() });
    try {
      const processing = agent.processMessage({ chatId: 'restart-history', payload: 'work', messageId: 'history-input' });
      const { channel } = agent as any;
      const rejected = expect(agent.turnCompleteFor('history-input')).rejects.toThrow('service restart');
      expect(JSON.parse(readFileSync(filePath, 'utf8')).turns[0].state).toBe('active');
      await agent.interruptForServiceRestart(100);
      await rejected;
      releaseHistory();
      await processing;
      expect(channel.push).not.toHaveBeenCalled();
      expect(callbacks.sendMessage).toHaveBeenCalledExactlyOnceWith('restart-history', expect.stringContaining('history-input'), 'thread-root-123');
    } finally { releaseHistory(); releaseIterator(); agent.dispose(); rmSync(directory, { recursive: true, force: true }); }
  });

  describe('unexpected iterator terminal outcomes (#5288)', () => {
    it.each([null, 'om-owned-failure-root'])('settles a fatal agent-loop exception with safe correlated feedback (root=%s)', async replyRootId => {
      const callbacks = createMockCallbacks();
      const agent = new ChatAgent({ chatId: 'loop-failure', callbacks, apiKey: 'key', model: 'model', agentBackend: 'codex' });
      let fail!: (error: Error) => void;
      const fatal = new Promise<void>((_resolve, reject) => { fail = reject; });
      vi.spyOn(agent as any, 'processIterator').mockImplementation(() => fatal);
      const close = vi.fn();
      (agent as any).createQueryStream = () => ({
        handle: { close, cancel: vi.fn(), sessionId: 'native-loop-session' },
        iterator: (async function* () {})(),
      });
      try {
        await agent.processMessage({ chatId: 'loop-failure', payload: 'owned work', messageId: 'owned-loop-source', replyRootId });
        const outcome = expect(agent.turnCompleteFor('owned-loop-source')).rejects.toMatchObject({
          diagnosticId: expect.any(String), message: expect.stringContaining('Owned loop crash'),
        });
        fail(new Error('Owned loop crash; Bearer synthetic-loop-secret'));
        await outcome;
        await vi.waitFor(() => expect(callbacks.sendMessage).toHaveBeenCalledWith('loop-failure', expect.stringContaining('agent-loop-error'), replyRootId ?? undefined));
        const [, notice] = callbacks.sendMessage.mock.calls.find(([, text]) => text.includes('agent-loop-error'))!;
        for (const value of ['native-loop-session', 'owned-loop-source', 'UTC:', 'Run ID:', '日志:', 'Owned loop crash']) {
          expect(notice).toContain(value);
        }
        const logs = (agent as any).logger.error.mock.calls;
        const [terminal] = logs.find(([fields]: any[]) => fields.event === 'agent_turn');
        expect(notice).toContain(terminal.diagnosticId);
        expect(notice).not.toContain('synthetic-loop-secret');
        expect(JSON.stringify(logs)).not.toContain('synthetic-loop-secret');
        expect(agent.hasPendingWork).toBe(false);
        expect(close).toHaveBeenCalledOnce();
      } finally { agent.dispose(); }
    });

    it('records the fatal failure for the per-chat /feedback registry (#5400)', async () => {
      const callbacks = createMockCallbacks();
      const recorded: any[] = [];
      const agent = new ChatAgent({ chatId: 'loop-failure', callbacks, apiKey: 'key', model: 'model', agentBackend: 'codex',
        failureRecorder: failure => recorded.push(failure) });
      let fail!: (error: Error) => void;
      const fatal = new Promise<void>((_resolve, reject) => { fail = reject; });
      vi.spyOn(agent as any, 'processIterator').mockImplementation(() => fatal);
      (agent as any).createQueryStream = () => ({
        handle: { close: vi.fn(), cancel: vi.fn(), sessionId: 'native-loop-session' },
        iterator: (async function* () {})(),
      });
      try {
        await agent.processMessage({ chatId: 'loop-failure', payload: 'owned work', messageId: 'owned-loop-source' });
        const outcome = expect(agent.turnCompleteFor('owned-loop-source')).rejects.toMatchObject({ diagnosticId: expect.any(String) });
        fail(new Error('Owned loop crash; Bearer synthetic-loop-secret'));
        await outcome;
        await vi.waitFor(() => expect(recorded.length).toBeGreaterThan(0));
        expect(recorded.at(-1)).toMatchObject({
          chatId: 'loop-failure', diagnosticId: expect.any(String), failureClass: 'agent-loop-error',
          sessionId: 'native-loop-session', sourceMessageId: 'owned-loop-source',
          detail: expect.stringContaining('Owned loop crash'),
        });
        // The record is already sanitized: no raw auth material rides along.
        expect(JSON.stringify(recorded)).not.toContain('synthetic-loop-secret');
      } finally { agent.dispose(); }
    });

    it.each([false, true])('settles active and queued requests once without replay (throws=%s)', async throws => {
      const callbacks = createMockCallbacks();
      const agent = new ChatAgent({ chatId: 'iterator-end', callbacks, apiKey: 'key', model: 'model' });
      let finish!: () => void;
      const ready = new Promise<void>(resolve => { finish = resolve; });
      async function* events() {
        await ready;
        yield { parsed: { type: 'text', content: 'Partial evidence' } };
        yield { parsed: { type: 'tool_use', content: 'Operation may already have happened' } };
        if (throws) { throw new Error('Connection closed mid-operation; Bearer synthetic-iterator-secret'); }
      }
      const create = vi.fn(() => ({ handle: { close: vi.fn(), cancel: vi.fn(), sessionId: 'native-iterator-session' }, iterator: events() }));
      (agent as any).createQueryStream = create;
      try {
        await agent.processMessage({ chatId: 'iterator-end', payload: 'first', messageId: 'original', threadRootId: 'first-thread' });
        await agent.processMessage({ chatId: 'iterator-end', payload: 'second', messageId: 'queued', threadRootId: 'second-thread' });
        const first = expect(agent.turnCompleteFor('original')).rejects.toThrow();
        const second = expect(agent.turnCompleteFor('queued')).rejects.toThrow();
        finish();
        await Promise.all([first, second]);
        await vi.waitFor(() => expect((agent as any).restartManager.shouldRestart).toHaveBeenCalled());
        const notices = callbacks.sendMessage.mock.calls.filter(([, content]) => String(content).includes('本次请求中断'));
        expect(notices).toHaveLength(2);
        expect(notices[0]).toEqual(['iterator-end', expect.stringContaining('消息 ID: original'), 'first-thread']);
        expect(notices[1]).toEqual(['iterator-end', expect.stringContaining('消息 ID: queued'), 'second-thread']);
        expect(notices.every(([, content]) => String(content).includes('诊断 ID:') && String(content).includes('重新提交'))).toBe(true);
        for (const [, content] of notices) {
          for (const field of ['Run ID:', 'native-iterator-session', 'UTC:', '日志:', throws ? 'iterator-error' : 'iterator-ended']) {
            expect(content).toContain(field);
          }
          expect(content).not.toContain('synthetic-iterator-secret');
        }
        expect(create).toHaveBeenCalledTimes(1);
        expect((agent as any).restartManager.recordSuccess).not.toHaveBeenCalled();
        const outcomes = (agent as any).logger.warn.mock.calls.filter(([fields]: any[]) => fields.state === 'interrupted');
        expect(outcomes.map(([fields]: any[]) => fields.sourceMessageId)).toEqual(['original', 'queued']);
        expect(outcomes.every(([fields]: any[]) => fields.diagnosticId && fields.runId && fields.traceId)).toBe(true);
        expect(JSON.stringify(outcomes)).not.toContain('synthetic-iterator-secret');
        if (throws) {
          await expect(agent.turnCompleteFor('original')).rejects.not.toThrow('synthetic-iterator-secret');
        }
      } finally { finish(); agent.dispose(); }
    });

    // Issue #5779: an early iterator failure settles each affected request
    // with its own notice; the delivery attempt/result of every notice must
    // carry that request's lifecycle correlation, not the active run's.
    const deliveryRecords = (agent: ChatAgent): any[] =>
      (agent as any).logger.info.mock.calls.map(([fields]: any[]) => fields)
        .filter((fields: any) => fields.event === 'delivery_attempt' || fields.event === 'delivery_final');
    const noticeMessageId = (content: unknown): string => /消息 ID: (\S+)/.exec(String(content))![1];

    it('correlates each interrupted request failure notice delivery with its own run (#5779)', async () => {
      const callbacks = createMockCallbacks();
      const agent = new ChatAgent({ chatId: 'delivery-correlation', callbacks, apiKey: 'key', model: 'model' });
      let finish!: () => void;
      const ready = new Promise<void>(resolve => { finish = resolve; });
      async function* events() {
        await ready;
        yield { parsed: { type: 'text', content: 'Partial evidence' } };
        yield { parsed: { type: 'tool_use', content: 'Operation may already have happened' } };
        throw new Error('Connection closed mid-operation');
      }
      const create = vi.fn(() => ({ handle: { close: vi.fn(), cancel: vi.fn(), sessionId: 'delivery-correlation-session' }, iterator: events() }));
      (agent as any).createQueryStream = create;
      // Mixed channel outcomes: the active and the last queued notice are
      // accepted with distinct platform receipts; the middle one fails in transport.
      callbacks.sendMessage.mockImplementation((_chat: string, content: string) => {
        if (content.includes('消息 ID: queued-a')) { return Promise.reject(new Error('socket hang up')); }
        return Promise.resolve(`receipt:${content.includes('消息 ID:') ? noticeMessageId(content) : 'partial'}`);
      });
      const requests = [
        { messageId: 'original', threadRootId: 'first-thread' },
        { messageId: 'queued-a', threadRootId: 'second-thread' },
        { messageId: 'queued-b', threadRootId: 'third-thread' },
      ];
      try {
        for (const { messageId, threadRootId } of requests) {
          await agent.processMessage({ chatId: 'delivery-correlation', payload: messageId, messageId, threadRootId });
        }
        const settled = requests.map(({ messageId }) => expect(agent.turnCompleteFor(messageId)).rejects.toThrow());
        finish();
        await Promise.all(settled);
        await vi.waitFor(() => expect((agent as any).restartManager.shouldRestart).toHaveBeenCalled());
        const notices = callbacks.sendMessage.mock.calls.filter(([, content]) => String(content).includes('本次请求中断'));
        expect(notices.map(call => [call[2], noticeMessageId(call[1])])).toEqual([
          ['first-thread', 'original'], ['second-thread', 'queued-a'], ['third-thread', 'queued-b'],
        ]);
        const outcomes = (agent as any).logger.warn.mock.calls.filter(([fields]: any[]) => fields.state === 'interrupted');
        expect(outcomes.map(([fields]: any[]) => fields.sourceMessageId)).toEqual(['original', 'queued-a', 'queued-b']);
        expect(new Set(outcomes.map(([fields]: any[]) => fields.runId)).size).toBe(3);
        expect(outcomes.map(([fields]: any[]) => fields.user_visible)).toEqual([true, false, true]);
        let records: any[] = [];
        await vi.waitFor(() => {
          records = deliveryRecords(agent);
          expect(records.filter(fields => fields.event === 'delivery_final' && fields.sourceMessageId === 'queued-b')).toHaveLength(1);
        });
        // Every record logged under a request's run belongs to that request,
        // and every request's delivery records are under its own run.
        for (const [fields] of outcomes) {
          const own = records.filter(record => record.sourceMessageId === fields.sourceMessageId);
          expect(own.map(record => record.runId)).toEqual(fields.sourceMessageId === 'original'
            ? Array.from({ length: 4 }, () => fields.runId) : [fields.runId, fields.runId]);
          expect(own.every(record => record.traceId === fields.traceId)).toBe(true);
        }
        expect(records.filter(record => record.event === 'delivery_attempt').map(record => record.sourceMessageId))
          .toEqual(['original', 'original', 'queued-a', 'queued-b']);
        // Accepted transport results and the rejected one stay separate per request.
        expect(records.filter(record => record.event === 'delivery_final').map(record =>
          [record.sourceMessageId, record.state, record.messageId, record.errorCategory ?? null, record.attempt, record.user_visible]))
          .toEqual([
            ['original', 'final', 'receipt:partial', null, 1, true],
            ['original', 'final', 'receipt:original', null, 1, true],
            ['queued-a', 'delivery_failed', undefined, 'transport', 1, false],
            // The transport failure only counted once; the circuit stayed closed
            // and the next accepted send reset it (delivery-circuit isolation).
            ['queued-b', 'final', 'receipt:queued-b', null, 2, true],
          ]);
        expect((agent as any).sendCircuitOpen).toBe(false);
        expect((agent as any).sendCircuitBacklog).toEqual([]);
        expect((agent as any).consecutiveSendFailures).toBe(0);
        expect((agent as any).logger.error.mock.calls.some(([, message]: any[]) => String(message).includes('circuit OPENED'))).toBe(false);
        // Terminal settlement and generation guards: one query, no replay.
        expect(create).toHaveBeenCalledTimes(1);
        expect((agent as any).restartManager.recordSuccess).not.toHaveBeenCalled();
      } finally { finish(); agent.dispose(); }
    });

    it('keeps a single interrupted request failure notice delivery under its own run (#5779 control)', async () => {
      const callbacks = createMockCallbacks();
      callbacks.sendMessage.mockImplementation((_chat: string, content: string) =>
        Promise.resolve(`receipt:${content.includes('消息 ID:') ? noticeMessageId(content) : 'partial'}`));
      const agent = new ChatAgent({ chatId: 'delivery-control', callbacks, apiKey: 'key', model: 'model' });
      let finish!: () => void;
      const ready = new Promise<void>(resolve => { finish = resolve; });
      async function* events() {
        await ready;
        yield { parsed: { type: 'text', content: 'Partial evidence' } };
        yield { parsed: { type: 'tool_use', content: 'Operation may already have happened' } };
        throw new Error('Connection closed mid-operation');
      }
      const create = vi.fn(() => ({ handle: { close: vi.fn(), cancel: vi.fn(), sessionId: 'delivery-control-session' }, iterator: events() }));
      (agent as any).createQueryStream = create;
      try {
        await agent.processMessage({ chatId: 'delivery-control', payload: 'only', messageId: 'only', threadRootId: 'only-thread' });
        const settled = expect(agent.turnCompleteFor('only')).rejects.toThrow();
        finish();
        await settled;
        await vi.waitFor(() => expect((agent as any).restartManager.shouldRestart).toHaveBeenCalled());
        expect(callbacks.sendMessage.mock.calls.filter(([, content]) => String(content).includes('本次请求中断')))
          .toEqual([['delivery-control', expect.stringContaining('消息 ID: only'), 'only-thread']]);
        const [outcome] = (agent as any).logger.warn.mock.calls.map(([fields]: any[]) => fields)
          .filter((fields: any) => fields.event === 'agent_turn' && fields.sourceMessageId === 'only');
        expect(outcome.interruptionCause).toBe('iterator_error');
        let records: any[] = [];
        await vi.waitFor(() => {
          records = deliveryRecords(agent);
          expect(records.filter(fields => fields.event === 'delivery_final')).toHaveLength(2);
        });
        expect(records).toHaveLength(4);
        expect(records.map(record => [record.event, record.sourceMessageId, record.runId])).toEqual([
          ['delivery_attempt', 'only', outcome.runId], ['delivery_final', 'only', outcome.runId],
          ['delivery_attempt', 'only', outcome.runId], ['delivery_final', 'only', outcome.runId],
        ]);
        expect(records.map(record => record.messageId ?? record.state).sort())
          .toEqual(['receipt:only', 'receipt:partial', 'started', 'started']);
        expect(create).toHaveBeenCalledTimes(1);
      } finally { finish(); agent.dispose(); }
    });

    it.each([false, true])('settles a provider-declared error-only stream once with its real failure (progress=%s)', async progress => {
      const callbacks = createMockCallbacks();
      const agent = new ChatAgent({ chatId: 'codex-ack-loss', callbacks, apiKey: 'key', model: 'model' });
      (agent as any).isAgentTeamsEnabled = () => false;
      async function* events() {
        if (progress) { yield { parsed: { type: 'text', content: 'First turn delivered' }, raw: {} }; }
        // #5505: the provider's terminal turn/start ACK timeout — typed error
        // metadata, then the stream ends normally without a result.
        yield {
          parsed: {
            type: 'error', role: 'system', content: 'codex app-server request timed out: turn/start',
            metadata: { error: { kind: 'CodexAppServerRequestTimeoutError', method: 'turn/start', stage: 'turn-start', timeoutMs: 30000, uncertain: true } },
          }, raw: {},
        };
      }
      const create = vi.fn(() => ({ handle: { close: vi.fn(), cancel: vi.fn(), sessionId: 'native-ack-loss' }, iterator: events() }));
      (agent as any).createQueryStream = create;
      try {
        await agent.processMessage({ chatId: 'codex-ack-loss', payload: 'read-only query', messageId: 'ack-loss-source', threadRootId: 'ack-loss-thread' });
        await expect(agent.turnCompleteFor('ack-loss-source')).rejects.toThrow('timed out: turn/start');
        await vi.waitFor(() => expect(callbacks.onDone).toHaveBeenCalled());
        // Exactly one failure notice, carrying the real timeout — not the bare
        // timeout as progress plus a second generic interruption notice.
        const notices = callbacks.sendMessage.mock.calls.filter(([, content]) => String(content).includes('本次请求中断'));
        expect(notices).toHaveLength(1);
        expect(String(notices[0][1])).toContain('codex app-server request timed out: turn/start');
        expect(String(notices[0][1])).toContain('iterator-error');
        expect(String(notices[0][1])).not.toContain('iterator-ended');
        expect(callbacks.sendMessage.mock.calls.some(([, content]) => content === 'codex app-server request timed out: turn/start')).toBe(false);
        if (progress) {
          expect(callbacks.sendMessage.mock.calls.some(([, content]) => content === 'First turn delivered')).toBe(true);
        }
        // The restart classification sees the real cause as a transient
        // failure (the timeout class name classifies NETWORK/transient), and
        // the request is not replayed.
        await vi.waitFor(() => {
          const classified = (agent as any).logger.warn.mock.calls
            .filter(([fields]: any[]) => fields.errorCategory !== undefined && fields.errorMessage !== undefined);
          expect(classified.some(([fields]: any[]) =>
            String(fields.errorMessage).includes('timed out: turn/start') && fields.transient === true)).toBe(true);
        });
        expect(create).toHaveBeenCalledTimes(1);
      } finally { agent.dispose(); }
    });

    it('does not overwrite a replacement session while the old terminal notice is pending', async () => {
      const callbacks = createMockCallbacks();
      const agent = new ChatAgent({ chatId: 'iterator-replace', callbacks, apiKey: 'key', model: 'model' });
      (agent as any).isAgentTeamsEnabled = () => false;
      let finishOld!: () => void;
      const old = new Promise<void>(resolve => { finishOld = resolve; });
      let finishNotice!: () => void;
      const notice = new Promise<void>(resolve => { finishNotice = resolve; });
      let finishNew!: () => void;
      const current = new Promise<void>(resolve => { finishNew = resolve; });
      callbacks.sendMessage.mockImplementation((_, text) => String(text).includes('本次请求中断') ? notice : Promise.resolve());
      const create = vi.fn().mockReturnValueOnce({ handle: { close: vi.fn(), cancel: vi.fn() },
        iterator: (async function* () { await old; })() })
        .mockReturnValueOnce({ handle: { close: vi.fn(), cancel: vi.fn() }, iterator: (async function* () {
          await current;
          yield { parsed: { type: 'text', content: 'Explicit recovery completed' } };
          yield { parsed: { type: 'result', content: '✅ Complete' } };
        })() });
      (agent as any).createQueryStream = create;
      try {
        await agent.processMessage({ chatId: 'iterator-replace', payload: 'old', messageId: 'old', threadRootId: 'old-thread' });
        const rejected = expect(agent.turnCompleteFor('old')).rejects.toThrow();
        finishOld();
        await rejected;
        await vi.waitFor(() => expect(callbacks.sendMessage.mock.calls.some(([, text]) => String(text).includes('本次请求中断'))).toBe(true));
        await agent.processMessage({ chatId: 'iterator-replace', payload: 'continue after inspection', messageId: 'new', threadRootId: 'new-thread' });
        finishNotice();
        await vi.waitFor(() => expect((agent as any).logger.warn).toHaveBeenCalledWith(
          expect.objectContaining({ state: 'interrupted', sourceMessageId: 'old' }), expect.any(String)));
        expect((agent as any).pendingTurnMessageIds).toEqual(['new']);
        expect(agent.isBusy).toBe(true);
        expect(agent.hasActiveSession()).toBe(true);
        finishNew();
        await agent.turnCompleteFor('new');
        expect(callbacks.sendMessage).toHaveBeenCalledWith('iterator-replace', 'Explicit recovery completed', 'new-thread');
        expect(create).toHaveBeenCalledTimes(2);
      } finally { finishOld(); finishNotice(); finishNew(); agent.dispose(); }
    });

    it('does not mark a completed request interrupted when its queued successor has no events', async () => {
      const callbacks = createMockCallbacks();
      const agent = new ChatAgent({ chatId: 'iterator-between', callbacks, apiKey: 'key', model: 'model' });
      (agent as any).isAgentTeamsEnabled = () => false;
      let finish!: () => void;
      const ready = new Promise<void>(resolve => { finish = resolve; });
      async function* events() {
        await ready;
        yield { parsed: { type: 'text', content: 'First request completed' } };
        yield { parsed: { type: 'result', content: '✅ Complete' } };
      }
      (agent as any).createQueryStream = () => ({ handle: { close: vi.fn(), cancel: vi.fn() }, iterator: events() });
      try {
        await agent.processMessage({ chatId: 'iterator-between', payload: 'first', messageId: 'completed', threadRootId: 'old-thread' });
        await agent.processMessage({ chatId: 'iterator-between', payload: 'second', messageId: 'unstarted', threadRootId: 'new-thread' });
        const rejected = expect(agent.turnCompleteFor('unstarted')).rejects.toThrow();
        finish();
        await agent.turnCompleteFor('completed');
        await rejected;
        await vi.waitFor(() => expect(callbacks.sendMessage.mock.calls.some(([, text]) => String(text).includes('消息 ID: unstarted'))).toBe(true));
        const notices = callbacks.sendMessage.mock.calls.filter(([, text]) => String(text).includes('本次请求中断'));
        expect(notices).toEqual([['iterator-between', expect.stringContaining('消息 ID: unstarted'), 'new-thread']]);
      } finally { finish(); agent.dispose(); }
    });
  });

  describe('Codex LRU session eviction', () => {
    it('settles eviction without reconnect, then starts a fresh loop for the next message', async () => {
      const callbacks = createMockCallbacks();
      let releaseEvictionCallback!: () => void;
      let evictionCallbackStarted!: () => void;
      const evictionCallback = new Promise<void>(resolve => { releaseEvictionCallback = resolve; });
      const evictionStarted = new Promise<void>(resolve => { evictionCallbackStarted = resolve; });
      let emitEvicted!: () => void;
      const evictedReady = new Promise<void>(resolve => { emitEvicted = resolve; });
      callbacks.onDone.mockImplementationOnce(async () => {
        evictionCallbackStarted();
        await evictionCallback;
      });

      const agent = new ChatAgent({ chatId: 'evicted-session', callbacks, apiKey: 'key', model: 'gpt-5.6-luna', agentBackend: 'codex' });
      (agent as any).isAgentTeamsEnabled = () => false;
      let finishFollowUp!: () => void;
      const followUpReady = new Promise<void>(resolve => { finishFollowUp = resolve; });
      async function* evicted() {
        await evictedReady;
        yield { parsed: { type: 'result', content: '', terminatedReason: 'evicted' } };
      }
      async function* followUp() {
        await followUpReady;
        yield { parsed: { type: 'text', content: 'Follow-up used the restored Codex thread.' } };
        yield { parsed: { type: 'result', content: '✅ Complete' } };
      }
      const createQueryStream = vi.fn()
        .mockReturnValueOnce({ handle: { close: vi.fn(), cancel: vi.fn() }, iterator: evicted() })
        .mockReturnValueOnce({ handle: { close: vi.fn(), cancel: vi.fn() }, iterator: followUp() });
      (agent as any).createQueryStream = createQueryStream;
      const resolveTurn = vi.spyOn(agent as any, 'resolveTurn');
      const startAgentLoop = vi.spyOn(agent as any, 'startAgentLoop');
      const { restartManager } = agent as any;

      try {
        await agent.processMessage({ chatId: 'evicted-session', payload: 'first request', messageId: 'evicted-turn' });
        emitEvicted();
        await agent.turnCompleteFor('evicted-turn');
        await evictionStarted;

        expect(resolveTurn).toHaveBeenCalledTimes(1);
        expect(callbacks.onDone).toHaveBeenCalledTimes(1);
        expect(restartManager.shouldRestart).not.toHaveBeenCalled();
        expect(callbacks.sendMessage.mock.calls.some(([, text]) => String(text).includes('正在重新连接'))).toBe(false);

        // A new request may arrive while the evicted iterator is still
        // finishing callbacks. It must start a replacement query rather than
        // enter the dead session; old-generation cleanup must not close it.
        await agent.processMessage({ chatId: 'evicted-session', payload: 'continue', messageId: 'follow-up-turn' });
        expect(createQueryStream).toHaveBeenCalledTimes(2);
        expect(startAgentLoop).toHaveBeenCalledTimes(2);
        releaseEvictionCallback();
        finishFollowUp();
        await agent.turnCompleteFor('follow-up-turn');

        expect(agent.hasActiveSession()).toBe(true);
        expect(createQueryStream).toHaveBeenCalledTimes(2);
        expect(resolveTurn).toHaveBeenCalledTimes(2);
        expect(callbacks.sendMessage.mock.calls.some(([, text]) => String(text).includes('Follow-up used the restored Codex thread.'))).toBe(true);
        expect(restartManager.shouldRestart).not.toHaveBeenCalled();
      } finally {
        releaseEvictionCallback();
        finishFollowUp();
        agent.dispose();
      }
    });
  });

  describe('group assistant delivery (#5239)', () => {
    it.each([false, true])('streams decision narration in p2p while tool traces stay private, finalOnly=%s', async finalReplyOnly => {
      const callbacks = {
        ...createMockCallbacks(), finalReplyOnly,
        getCapabilities: vi.fn(() => ({ supportsStreaming: true, supportsCard: true, supportsThread: true,
          supportsFile: true, supportsMarkdown: true, supportsMention: true, supportsUpdate: true })),
        startStreaming: vi.fn(() => Promise.resolve('owned-stream')),
        streamText: vi.fn(() => Promise.resolve()), finalizeStreaming: vi.fn(() => Promise.resolve('owned-final')),
      };
      const agent = new ChatAgent({ chatId: 'owned-stream-chat', callbacks, apiKey: 'test', model: 'test' });
      (agent as any).chatType = 'p2p';
      (agent as any).isAgentTeamsEnabled = vi.fn(() => false);
      await (agent as any).processIterator((async function* () {
        yield { parsed: { type: 'text', content: '先检查现有文件，避免覆盖已有修改。' } };
        yield { parsed: { type: 'tool_use', content: 'private command', metadata: { toolName: 'Bash' } } };
        yield { parsed: { type: 'tool_progress', content: 'private child answer' } };
        yield { parsed: { type: 'tool_result', content: 'private result' } };
        yield { parsed: { type: 'text', content: 'Final answer' } };
        yield { parsed: { type: 'result', content: '' } };
      })());
      const texts = callbacks.sendMessage.mock.calls.map(([, text]) => text);
      expect(texts).toEqual(finalReplyOnly ? ['Final answer'] : []);
      expect(JSON.stringify(callbacks.sendMessage.mock.calls)).not.toContain('private');
      expect(callbacks.startStreaming).toHaveBeenCalledTimes(finalReplyOnly ? 0 : 1);
      if (!finalReplyOnly) {
        // Narration streams into the same card the final reply builds.
        expect(callbacks.streamText).toHaveBeenCalledWith('owned-stream', '先检查现有文件，避免覆盖已有修改。\nFinal answer');
        expect(callbacks.finalizeStreaming).toHaveBeenCalledWith('owned-stream');
      }
    });

    it.each(['group', 'topic'])('delivers decision narration live in %s while raw traces stay private (#5377)', async chatType => {
      const { agent, callbacks } = ownedAgent(chatType);
      (agent as any).pendingTurnAnchors = ['root-A', 'root-B'];
      (agent as any).pendingTurnMessageIds = ['source-A', 'source-B'];
      const onTurnResult = vi.fn().mockResolvedValue(undefined);
      (agent as any).callbacks.onTurnResult = onTurnResult;
      await (agent as any).processIterator((async function* () {
        yield { parsed: { type: 'text', content: '先检查现有文件，避免覆盖已有修改。' } };
        yield { parsed: { type: 'tool_use', content: '[tool_use] Bash: cat /private/owned-secret',
          metadata: { toolName: 'Bash' } } };
        expect(callbacks.sendMessage).toHaveBeenCalledWith('owned-delivery', '先检查现有文件，避免覆盖已有修改。', 'root-A');
        expect(onTurnResult).not.toHaveBeenCalled();
        for (let i = 0; i < 50; i++) {
          yield { parsed: { type: 'tool_progress', content: 'owned-secret output' } };
        }
        expect(callbacks.sendMessage).toHaveBeenCalledTimes(1);
        yield { parsed: { type: 'tool_result', content: 'owned-secret result' } };
        yield { parsed: { type: 'text', content: 'Answer A', metadata: { phase: 'final_answer' } } };
        yield { parsed: { type: 'result', content: '' } };
        yield { parsed: { type: 'tool_use', content: '[tool_use] custom/owned-secret',
          metadata: { toolName: 'custom/owned-secret', narration: '已确认缺少权限，改为核验可见元数据。' } } };
        yield { parsed: { type: 'text', content: 'Answer B', metadata: { phase: 'final_answer' } } };
        yield { parsed: { type: 'result', content: '' } };
      })());
      const messages = callbacks.sendMessage.mock.calls;
      expect(messages.map(([, text]) => text)).toEqual([
        '先检查现有文件，避免覆盖已有修改。', 'Answer A', '已确认缺少权限，改为核验可见元数据。', 'Answer B',
      ]);
      expect(messages.slice(0, 2).every(([, , root]) => root === 'root-A')).toBe(true);
      expect(messages.slice(2).every(([, , root]) => root === 'root-B')).toBe(true);
      expect(JSON.stringify(messages)).not.toContain('owned-secret');
      expect(onTurnResult.mock.calls.map(([result]) => result)).toEqual([
        { success: true, text: 'Answer A', truncated: false },
        { success: true, text: 'Answer B', truncated: false },
      ]);
    });

    it('does not let narration hide a missing tool reply, or fail a successful turn when narration delivery fails', async () => {
      const { agent, callbacks } = ownedAgent();
      const onTurnResult = vi.fn().mockResolvedValue(undefined);
      (agent as any).callbacks.onTurnResult = onTurnResult;
      await (agent as any).processIterator((async function* () {
        yield { parsed: { type: 'tool_use', content: 'private', metadata: { narration: '正在核验。' } } };
        yield { parsed: { type: 'result', content: '' } };
      })());
      expect(callbacks.sendMessage.mock.calls.some(([, text]) => String(text).includes('未收到最终回复'))).toBe(true);
      expect(onTurnResult).toHaveBeenCalledWith({ success: false, text: '', truncated: false });

      const next = ownedAgent();
      const completed = vi.fn().mockResolvedValue(undefined);
      (next.agent as any).callbacks.onTurnResult = completed;
      next.callbacks.sendMessage.mockRejectedValueOnce(new Error('Owned narration delivery failure'));
      await (next.agent as any).processIterator((async function* () {
        yield { parsed: { type: 'tool_use', content: 'private', metadata: { narration: '正在核验。' } } };
        yield { parsed: { type: 'text', content: 'Delivered answer' } };
        yield { parsed: { type: 'result', content: '' } };
      })());
      expect(completed).toHaveBeenCalledWith({ success: true, text: 'Delivered answer', truncated: false });
    });

    it.each([false, true])('delivers completed commentary before the next tool, separately from final output, when its send fails=%s', async failProgress => {
      const callbacks = createMockCallbacks();
      if (failProgress) { callbacks.sendMessage.mockRejectedValueOnce(new Error('owned progress failure')); }
      const agent = new ChatAgent({ chatId: 'owned-progress', callbacks, apiKey: 'test', model: 'test' });
      (agent as any).isAgentTeamsEnabled = vi.fn(() => false);
      (agent as any).chatType = 'topic';
      (agent as any).pendingTurnAnchors = ['owned-root'];
      (agent as any).pendingTurnMessageIds = ['owned-input'];
      await (agent as any).processIterator((async function* () {
        yield { parsed: { type: 'text', content: '先检查现有文件，避免覆盖已有修改。', metadata: { phase: 'commentary' } } };
        expect(callbacks.sendMessage).toHaveBeenCalledWith('owned-progress', '先检查现有文件，避免覆盖已有修改。', 'owned-root');
        expect(callbacks.onDone).not.toHaveBeenCalled();
        yield { parsed: { type: 'tool_use', content: 'Read', metadata: { toolInput: { path: '/private/owned-input' } } } };
        yield { parsed: { type: 'tool_result', content: 'private tool result' } };
        yield { parsed: { type: 'tool_use', content: 'Bash' } };
        yield { parsed: { type: 'text', content: '最终结果', metadata: { phase: 'final_answer' } } };
        yield { parsed: { type: 'result', content: '' } };
      })());
      expect(callbacks.sendMessage.mock.calls.map(([, text]) => text)).toEqual(['先检查现有文件，避免覆盖已有修改。', '最终结果']);
      expect(callbacks.sendMessage.mock.calls.every(([, , root]) => root === 'owned-root')).toBe(true);
      expect(callbacks.onDone).toHaveBeenCalledTimes(1);
    });

    it('keeps public commentary out of final-only structured responses', async () => {
      const callbacks = { ...createMockCallbacks(), finalReplyOnly: true };
      const agent = new ChatAgent({ chatId: 'owned-progress-json', callbacks, apiKey: 'test', model: 'test' });
      (agent as any).isAgentTeamsEnabled = vi.fn(() => false);
      await (agent as any).processIterator((async function* () {
        yield { parsed: { type: 'text', content: 'public stage', metadata: { phase: 'commentary' } } };
        yield { parsed: { type: 'tool_use', content: 'Bash' } };
        yield { parsed: { type: 'text', content: '{"ok":true}' } };
        yield { parsed: { type: 'result', content: '' } };
      })());
      expect(callbacks.sendMessage.mock.calls.map(([, text]) => text)).toEqual(['{"ok":true}']);
    });

    it.each(['native commentary', 'unphased pre-tool text'])('keeps %s out of a final-only REST JSON response', async kind => {
      const sent: OutgoingMessage[] = [];
      const channel = {
        sendMessage: vi.fn((message: OutgoingMessage) => {
          sent.push(message);
          return Promise.resolve('owned-rest-receipt');
        }),
        getCapabilities: () => ({ supportsStreaming: false }),
      } as unknown as IChannel;
      const callbacks = createChannelCallbacksFactory(channel, {
        info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(),
      } as unknown as Logger, { sendDoneSignal: true, finalReplyOnly: true })('owned-rest');
      const agent = new ChatAgent({ chatId: 'owned-rest', callbacks, apiKey: 'test', model: 'test', agentBackend: 'codex' });
      (agent as any).isAgentTeamsEnabled = vi.fn(() => false);
      await (agent as any).processIterator((async function* () {
        yield { parsed: { type: 'text', content: 'I will keep waiting.',
          ...(kind === 'native commentary' ? { metadata: { phase: 'commentary' } } : {}) } };
        yield { parsed: { type: 'tool_use', content: 'exec_command' } };
        yield { parsed: { type: 'tool_result', content: 'finished' } };
        yield { parsed: { type: 'text', content: '{"stage":' } };
        yield { parsed: { type: 'text', content: '"finished"}', metadata: { phase: 'final_answer' } } };
        yield { parsed: { type: 'result', content: '' } };
      })());
      const texts = sent.filter(message => message.type === 'text').map(message => message.text);
      expect(texts).toEqual(['{"stage":"finished"}']);
      expect(JSON.parse(texts.join('\n'))).toEqual({ stage: 'finished' });
      expect(sent.filter(message => message.type === 'done')).toHaveLength(1);
    });

    function ownedAgent(chatType: string = 'group') {
      const callbacks = createMockCallbacks();
      const agent = new ChatAgent({ chatId: 'owned-delivery', callbacks, apiKey: 'test', model: 'test' });
      (agent as any).isAgentTeamsEnabled = vi.fn(() => false);
      (agent as any).chatType = chatType;
      return { agent, callbacks };
    }

    it.each(['group', 'topic'])('delivers %s text rounds followed by tools as live decision narration', async chatType => {
      const { agent, callbacks } = ownedAgent(chatType);
      const iterator = (async function* () {
        yield { parsed: { type: 'text', content: 'opaque pre-tool narration' } };
        yield { parsed: { type: 'tool_use', content: 'Read', metadata: { toolName: 'Read' } } };
        expect(callbacks.sendMessage).toHaveBeenCalledExactlyOnceWith('owned-delivery', 'opaque pre-tool narration', expect.anything());
        yield { parsed: { type: 'tool_result', content: 'read result' } };
        yield { parsed: { type: 'text', content: 'opaque verification narration' } };
        yield { parsed: { type: 'tool_use', content: 'Verify' } };
        expect(callbacks.sendMessage).toHaveBeenCalledTimes(2);
        yield { parsed: { type: 'tool_result', content: 'verified' } };
        yield { parsed: { type: 'text', content: 'Sent and verified.' } };
        yield { parsed: { type: 'text', content: '\n\nFinal count: 14.' } };
        yield { parsed: { type: 'result', content: '✅ Complete' } };
      })();
      await (agent as any).processIterator(iterator);
      expect(callbacks.sendMessage.mock.calls.map(([, text]) => text)).toEqual(['opaque pre-tool narration', 'opaque verification narration', 'Sent and verified.\n\nFinal count: 14.']);
    });

    it('delivers each completed public commentary as its own message before the final answer', async () => {
      const { agent, callbacks } = ownedAgent();
      await (agent as any).processIterator((async function* () {
        yield { parsed: { type: 'text', content: '已确认缺少权限，改为核验可见元数据。', metadata: { phase: 'commentary' } } };
        yield { parsed: { type: 'status', content: 'Please authorize the required operation.' } };
        yield { parsed: { type: 'tool_use', content: 'hidden tool' } };
        yield { parsed: { type: 'text', content: 'Final reply', metadata: { phase: 'final_answer' } } };
        yield { parsed: { type: 'result', content: '' } };
      })());
      expect(callbacks.sendMessage.mock.calls.map(call => call[1])).toEqual(['已确认缺少权限，改为核验可见元数据。', 'Please authorize the required operation.', 'Final reply']);
    });

    it('folds oversized payloads embedded in narration and commentary, never in the final answer', async () => {
      const { agent, callbacks } = ownedAgent();
      const dump = `{"imageSource":"https://example.com/shot_01.png?Signature=${'a'.repeat(400)}"}`;
      const narration = `**Input:**\n\`\`\`json\n${dump}\n\`\`\`\n*Executing on server...*`;
      const commentary = `**Output:**\n**summary:** [{"text": "${'long output '.repeat(40)}"}]`;
      await (agent as any).processIterator((async function* () {
        yield { parsed: { type: 'text', content: narration } };
        yield { parsed: { type: 'tool_use', content: 'hidden tool' } };
        yield { parsed: { type: 'text', content: commentary, metadata: { phase: 'commentary' } } };
        yield { parsed: { type: 'text', content: `最终结论（含完整 dump）：\n\`\`\`json\n${dump}\n\`\`\``, metadata: { phase: 'final_answer' } } };
        yield { parsed: { type: 'result', content: '' } };
      })());
      const messages = callbacks.sendMessage.mock.calls.map(([, text]) => text as string);
      expect(messages).toHaveLength(3);
      // Narration and commentary keep their framing but fold the payload.
      expect(messages[0]).toContain('**Input:**');
      expect(messages[0]).toContain('payload 已折叠');
      expect(messages[1]).toContain('**Output:**');
      expect(messages[1]).toContain('payload 已折叠');
      expect(messages.slice(0, 2).join('\n')).not.toContain('a'.repeat(100));
      // The final answer is never compacted.
      expect(messages[2]).toContain('aaaa');
    });

    it('keeps non-streaming private-chat delivery unchanged', async () => {
      const { agent, callbacks } = ownedAgent('p2p');
      await (agent as any).processIterator((async function* () {
        yield { parsed: { type: 'text', content: 'Private progress', metadata: { phase: 'commentary' } } };
        yield { parsed: { type: 'text', content: 'Private answer', metadata: { phase: 'final_answer' } } };
        yield { parsed: { type: 'result', content: '' } };
      })());
      expect(callbacks.sendMessage.mock.calls.map(call => call[1])).toEqual(['Private progress', 'Private answer']);
    });

    it('preserves the frozen source-thread anchors across two buffered turns', async () => {
      const { agent, callbacks } = ownedAgent('topic');
      (agent as any).pendingTurnAnchors = ['root-A', 'root-B'];
      (agent as any).pendingTurnMessageIds = ['source-A', 'source-B'];
      await (agent as any).processIterator((async function* () {
        yield { parsed: { type: 'text', content: 'Answer A' } };
        yield { parsed: { type: 'result', content: '' } };
        yield { parsed: { type: 'text', content: 'Answer B' } };
        yield { parsed: { type: 'result', content: '' } };
      })());
      expect(callbacks.sendMessage.mock.calls.map(call => [call[1], call[2]])).toEqual([['Answer A', 'root-A'], ['Answer B', 'root-B']]);
    });

    it('preserves an explicitly formatted answer across raw text chunks', async () => {
      const { agent, callbacks } = ownedAgent();
      await (agent as any).processIterator((async function* () {
        yield { parsed: { type: 'text', content: '{"count":' } };
        yield { parsed: { type: 'text', content: '14,"ok":true}' } };
        yield { parsed: { type: 'result', content: '✅ Complete' } };
      })());
      expect(callbacks.sendMessage).toHaveBeenCalledExactlyOnceWith('owned-delivery', '{"count":14,"ok":true}', expect.anything());
    });

    it('sends public commentary to the user while raw tool results remain in the configured debug group', async () => {
      const { agent, callbacks } = ownedAgent();
      mockGetDebugGroup.mockReturnValue({ chatId: 'owned-debug', setAt: 1 });
      try {
        await (agent as any).processIterator((async function* () {
          yield { parsed: { type: 'text', content: '已找到相关记录，继续核验。', metadata: { phase: 'commentary' } } };
          yield { parsed: { type: 'tool_result', content: 'private tool result' } };
          yield { parsed: { type: 'text', content: 'Answer', metadata: { phase: 'final_answer' } } };
          yield { parsed: { type: 'result', content: '' } };
        })());
        expect(callbacks.sendMessage.mock.calls.map(call => [call[0], call[1]])).toEqual([
          ['owned-delivery', '已找到相关记录，继续核验。'], ['owned-debug', '[tool_result] private tool result'], ['owned-delivery', 'Answer'],
        ]);
      } finally { mockGetDebugGroup.mockReturnValue(null); }
    });

    it('marks failed-turn output as partial and preserves the failed structured result', async () => {
      const { agent, callbacks } = ownedAgent();
      const onTurnResult = vi.fn().mockResolvedValue(undefined);
      (agent as any).callbacks.onTurnResult = onTurnResult;
      await (agent as any).processIterator((async function* () {
        yield { parsed: { type: 'text', content: 'Work observed before failure' } };
        yield { parsed: { type: 'result', content: '', terminatedReason: 'turn_failed' } };
      })());
      expect(callbacks.sendMessage.mock.calls[0]?.[1]).toContain('未确认完成');
      expect(onTurnResult).toHaveBeenCalledWith({ success: false, text: 'Work observed before failure', truncated: false });
    });

    it('does not report a successful turn after final-answer delivery fails', async () => {
      const { agent, callbacks } = ownedAgent();
      const onTurnResult = vi.fn().mockResolvedValue(undefined);
      (agent as any).callbacks.onTurnResult = onTurnResult;
      callbacks.sendMessage.mockRejectedValue(new Error('owned delivery failed'));
      await (agent as any).processIterator((async function* () {
        yield { parsed: { type: 'text', content: 'Final output' } };
        yield { parsed: { type: 'result', content: '' } };
      })());
      expect(callbacks.sendMessage).toHaveBeenCalledTimes(1);
      expect(onTurnResult).toHaveBeenCalledWith({ success: false, text: 'Final output', truncated: false });
    });

    it('labels an unconfirmed buffered reply as partial when the iterator ends', async () => {
      const { agent, callbacks } = ownedAgent();
      await (agent as any).processIterator((async function* () {
        yield { parsed: { type: 'text', content: 'Unconfirmed partial content' } };
      })());
      const partial = callbacks.sendMessage.mock.calls.find(call => String(call[1]).includes('Unconfirmed partial content'));
      expect(partial?.[1]).toContain('部分回复');
      expect(partial?.[1]).toContain('未确认完成');
    });

    it('drops buffered text when a reset supersedes the iterator', async () => {
      const { agent, callbacks } = ownedAgent();
      await (agent as any).processIterator((async function* () {
        yield { parsed: { type: 'text', content: 'Superseded text' } };
        agent.reset();
      })());
      expect(callbacks.sendMessage.mock.calls.some(call => String(call[1]).includes('Superseded text'))).toBe(false);
    });
  });

  describe('tool-only terminal outcome (#5288)', () => {
    it.each(['executed', 'shell-error'])('reports a missing reply without replaying tools (%s)', async outcome => {
      const directory = mkdtempSync(join(tmpdir(), 'tool-only-terminal-'));
      const checkpoint = join(directory, 'effects.json');
      const localCallbacks = {
        ...createMockCallbacks(),
        onTurnResult: vi.fn().mockResolvedValue(undefined),
        addReaction: vi.fn().mockResolvedValue(undefined),
      };
      const agent = new ChatAgent({ chatId: 'tool-only-chat', callbacks: localCallbacks, apiKey: 'key', model: 'model', apiProtocol: 'anthropic' });
      let toolAttempts = 0;
      async function* output() {
        yield { parsed: { type: 'tool_use' as const, content: 'execute owned command' }, raw: {} };
        toolAttempts++;
        if (outcome === 'executed') {
          const { writeFileSync } = await import('node:fs');
          writeFileSync(checkpoint, JSON.stringify({ attempts: toolAttempts }));
        }
        yield { parsed: { type: 'tool_result' as const, content: outcome === 'executed' ? 'owned command completed' : "zsh: unmatched '\nexit code 1" }, raw: {} };
        yield { parsed: { type: 'result' as const, content: '✅ Complete' }, raw: {} };
      }
      const create = vi.fn(() => ({ handle: { close: vi.fn(), cancel: vi.fn() }, iterator: output() }));
      (agent as any).createQueryStream = create;
      try {
        await agent.processMessage({ chatId: 'tool-only-chat', payload: 'Execute once and report the result', messageId: 'tool-only-source', threadRootId: 'tool-only-root' });
        await expect(agent.turnCompleteFor('tool-only-source')).rejects.toThrow('no user-visible reply');
        await vi.waitFor(() => expect(localCallbacks.onTurnResult).toHaveBeenCalledWith({ success: false, text: '', truncated: false }));
        const notices = localCallbacks.sendMessage.mock.calls.filter(([, text]) => String(text).includes('未收到最终回复'));
        expect(notices).toHaveLength(1);
        expect(notices[0]).toEqual(['tool-only-chat', expect.stringContaining('tool-only-source'), 'tool-only-root']);
        expect(notices[0][1]).toContain('诊断 ID:');
        expect(notices[0][1]).toContain('不会自动重放');
        expect((agent as any).logger.warn).toHaveBeenCalledWith(expect.objectContaining({ event: 'agent_turn', state: 'failed', sourceMessageId: 'tool-only-source', runId: expect.any(String), diagnosticId: expect.any(String), user_visible: true }), expect.any(String));
        expect((agent as any).logger.info).not.toHaveBeenCalledWith(expect.objectContaining({ event: 'agent_turn', state: 'completed', sourceMessageId: 'tool-only-source' }), expect.any(String));
        expect(create).toHaveBeenCalledTimes(1);
        expect(toolAttempts).toBe(1);
        if (outcome === 'executed') { expect(JSON.parse(readFileSync(checkpoint, 'utf8'))).toEqual({ attempts: 1 }); }
        expect(localCallbacks.addReaction).not.toHaveBeenCalled();
      } finally { agent.dispose(); rmSync(directory, { recursive: true, force: true }); }
    });

    it('preserves a successfully delivered asynchronous question without a redundant notice', async () => {
      const localCallbacks = {
        ...createMockCallbacks(),
        requestAgentInput: vi.fn().mockResolvedValue(undefined),
        onTurnResult: vi.fn().mockResolvedValue(undefined),
      };
      const agent = new ChatAgent({ chatId: 'question-chat', callbacks: localCallbacks, apiKey: 'key', model: 'model', apiProtocol: 'anthropic' });
      const request = { requestId: 'owned-question', params: { questions: [{ id: 'choice', header: 'Choice', question: 'Which option?', options: [{ label: 'One', description: 'First option' }, { label: 'Two', description: 'Second option' }] }] } };
      const context = { chatId: 'question-chat', sourceMessageId: 'question-source', threadRootId: 'question-root' };
      (agent as any).createQueryStream = (_input: unknown, options: any) => ({
        handle: { close: vi.fn(), cancel: vi.fn() },
        iterator: (async function* () {
          yield { parsed: { type: 'tool_use', content: 'request user input' }, raw: {} };
          await options.onUserInput(request, context);
          yield { parsed: { type: 'result', content: '✅ Complete' }, raw: {} };
        })(),
      });
      try {
        await agent.processMessage({ chatId: 'question-chat', payload: 'Ask me a question', messageId: 'question-source', threadRootId: 'question-root' });
        await agent.turnCompleteFor('question-source');
        await vi.waitFor(() => expect(localCallbacks.onTurnResult).toHaveBeenCalledWith({ success: true, text: '', truncated: false }));
        expect(localCallbacks.requestAgentInput).toHaveBeenCalledWith(request, context);
        expect(localCallbacks.sendMessage.mock.calls.some(([, text]) => String(text).includes('未收到最终回复'))).toBe(false);
      } finally { agent.dispose(); }
    });

    it('rejects one-shot completion after tool execution without a final reply', async () => {
      const agent = new ChatAgent({ chatId: 'tool-only-once', callbacks: createMockCallbacks(), apiKey: 'key', model: 'model', apiProtocol: 'anthropic' });
      const create = vi.fn(() => ({ handle: { close: vi.fn(), cancel: vi.fn() }, iterator: (async function* () {
        yield { parsed: { type: 'tool_use', content: 'owned command' }, raw: {} };
        yield { parsed: { type: 'result', content: '✅ Complete' }, raw: {} };
      })() }));
      (agent as any).createQueryStream = create;
      try {
        await expect(agent.runOnce('tool-only-once', 'Execute once', 'once-source')).rejects.toThrow('no user-visible reply');
        expect(create).toHaveBeenCalledTimes(1);
      } finally { agent.dispose(); }
    });

    it('retains failure when the missing-reply notification cannot be delivered', async () => {
      const localCallbacks = { ...createMockCallbacks(), sendMessage: vi.fn().mockRejectedValue(new Error('channel unavailable')) };
      const agent = new ChatAgent({ chatId: 'tool-only-undelivered', callbacks: localCallbacks, apiKey: 'key', model: 'model', apiProtocol: 'anthropic' });
      const create = vi.fn(() => ({ handle: { close: vi.fn(), cancel: vi.fn() }, iterator: (async function* () {
        yield { parsed: { type: 'tool_use', content: 'owned command' }, raw: {} };
        yield { parsed: { type: 'result', content: '✅ Complete' }, raw: {} };
      })() }));
      (agent as any).createQueryStream = create;
      try {
        await agent.processMessage({ chatId: 'tool-only-undelivered', payload: 'Execute once', messageId: 'undelivered-source', threadRootId: 'undelivered-root' });
        await expect(agent.turnCompleteFor('undelivered-source')).rejects.toThrow('no user-visible reply');
        expect((agent as any).logger.warn).toHaveBeenCalledWith(expect.objectContaining({ event: 'agent_turn', state: 'failed', sourceMessageId: 'undelivered-source', user_visible: false }), expect.any(String));
        expect(create).toHaveBeenCalledTimes(1);
        expect(localCallbacks.sendMessage.mock.calls.filter(([chatId, text]) => chatId === 'tool-only-undelivered' && String(text).includes('未收到最终回复'))).toHaveLength(1);
      } finally { agent.dispose(); }
    });
  });

  describe('structured internal turn results', () => {
    it.each([false, true])('bounds terminal output and resets the bound at a tool call (tool=%s)', async tool => {
      const callbacks = { ...createMockCallbacks(), onTurnResult: vi.fn().mockResolvedValue(undefined) };
      const agent = new ChatAgent({ chatId: 'bounded-result', callbacks, apiKey: 'key', model: 'model', apiProtocol: 'anthropic' });
      (agent as any).isAgentTeamsEnabled = () => false;
      async function* output() {
        yield { parsed: { type: 'text', content: 'x'.repeat(65_537) } };
        if (tool) {
          yield { parsed: { type: 'tool_use', content: 'check evidence' } };
          yield { parsed: { type: 'tool_result', content: 'evidence' } };
          yield { parsed: { type: 'text', content: 'Final answer' } };
        }
        yield { parsed: { type: 'result', content: '✅ Complete' } };
      }
      (agent as any).createQueryStream = () => ({ handle: { close: vi.fn(), cancel: vi.fn() }, iterator: output() });
      try {
        await agent.runOnce('bounded-result', 'Check the supplied evidence');
        expect(callbacks.onTurnResult).toHaveBeenCalledWith({
          success: tool, text: tool ? 'Final answer' : 'x'.repeat(65_536), truncated: !tool,
        });
      } finally { agent.dispose(); }
    });

    it.each([undefined, 'turn_failed'])('separates assistant output from progress and preserves failure (reason=%s)', async reason => {
      const callbacks = { ...createMockCallbacks(), onTurnResult: vi.fn().mockResolvedValue(undefined) };
      const agent = new ChatAgent({ chatId: 'research-result', callbacks, apiKey: 'key', model: 'model', apiProtocol: 'anthropic' });
      async function* output() {
        yield { parsed: { type: 'status', content: '🤔 Thinking...' } };
        yield { parsed: { type: 'text', content: 'I will check the supplied report first.' } };
        yield { parsed: { type: 'tool_use', content: 'read supplied report' } };
        yield { parsed: { type: 'tool_result', content: 'The report describes costs.' } };
        yield { parsed: { type: 'text', content: 'Still waiting for the tool.', metadata: { phase: 'commentary' } } };
        yield { parsed: { type: 'text', content: '{"directions":' } };
        yield { parsed: { type: 'text', content: '["costs"]}' } };
        yield { parsed: { type: 'result', content: '✅ Complete', terminatedReason: reason,
          terminationDetail: reason ? 'Owned provider failure after partial output' : undefined } };
      }
      (agent as any).createQueryStream = () => ({ handle: { close: vi.fn(), cancel: vi.fn() }, iterator: output() });
      try {
        const run = agent.runOnce('research-result', 'Plan the research', 'result-source');
        if (reason) {
          await expect(run).rejects.toMatchObject({ name: 'ProviderTurnFailedError',
            message: 'Owned provider failure after partial output', sourceMessageId: 'result-source' });
        } else {
          await expect(run).resolves.toBeUndefined();
        }
        await vi.waitFor(() => expect(callbacks.onTurnResult).toHaveBeenCalledWith({ success: !reason, text: '{"directions":["costs"]}', truncated: false }));
        const terminalLogs = (agent as any).logger.info.mock.calls
          .filter(([data]: any[]) => data?.event === 'agent_turn' && ['completed', 'failed'].includes(data.state));
        expect(terminalLogs).toHaveLength(1);
        expect(terminalLogs[0][0].state).toBe(reason ? 'failed' : 'completed');
        expect(callbacks.sendMessage.mock.calls.some(call => call[1] === 'Still waiting for the tool.')).toBe(true);
      } finally { agent.dispose(); }
    });
  });

  describe('Issue #3809: debug group forwarding', () => {
    it('should forward tool_use messages to debug group', async () => {
      const localCallbacks = createMockCallbacks();
      const agent = new ChatAgent({
        chatId: 'oc_user_chat',
        callbacks: localCallbacks,
        apiKey: 'key',
        model: 'model',
        apiProtocol: 'anthropic',
      });

      // Set up debug group
      mockGetDebugGroup.mockReturnValue({ chatId: 'oc_debug_group', setAt: Date.now() });

      // Create iterator that yields a tool_use message
      async function* toolUseIterator() {
        yield { parsed: { type: 'tool_use', content: '🔧 Using Read tool' } };
        yield { parsed: { type: 'result', content: 'Done' } };
      }

      (agent as any).createQueryStream = () => ({
        handle: { close: vi.fn(), cancel: vi.fn() },
        iterator: toolUseIterator(),
      });

      void agent.processMessage({
        chatId: 'oc_user_chat',
        payload: 'read file',
        messageId: 'msg_1',
      });
      // Issue #4394: deterministic wait for the unconditional turn-complete
      // log instead of a fixed 100ms wall-clock setTimeout — all forwarding
      // has settled by the time the result marker is logged.
      await vi.waitFor(
        () => {
          expect(
            (agent as any).logger.info.mock.calls.some(
              (c: any[]) => c[1] === 'Result received, turn complete'
            )
          ).toBe(true);
        },
        { timeout: 1000, interval: 20 }
      );

      // Should forward to debug group with prefix
      const debugCalls = localCallbacks.sendMessage.mock.calls.filter(
        (call: any[]) => call[0] === 'oc_debug_group'
      );
      expect(debugCalls.length).toBe(1);
      expect(debugCalls[0][1]).toContain('[tool_use]');
      expect(debugCalls[0][1]).toContain('Using Read tool');

      // Should also send to user chat (non-topic)
      const userCalls = localCallbacks.sendMessage.mock.calls.filter(
        (call: any[]) => call[0] === 'oc_user_chat'
      );
      expect(userCalls.length).toBeGreaterThanOrEqual(1);
    });

    it('filters transient progress placeholders (Thinking spam) from the user chat', async () => {
      const localCallbacks = createMockCallbacks();
      const agent = new ChatAgent({
        chatId: 'oc_user_chat',
        callbacks: localCallbacks,
        apiKey: 'key',
        model: 'model',
        apiProtocol: 'anthropic',
      });

      mockGetDebugGroup.mockReturnValue({ chatId: 'oc_debug_group', setAt: Date.now() });

      // SDK 在多步任务的每一步都发一次 status:'requesting'，adapter 为它打上
      // transientStatus。群聊没有流式卡片承载这个占位，不过滤就会每步单蹦一条
      // "🤔 Thinking..." 把群刷屏 —— 一个多步任务足以刷出十几条。
      async function* thinkingSpamIterator() {
        yield {
          parsed: {
            type: 'status',
            content: '🤔 Thinking...',
            metadata: { transientStatus: true },
          },
        };
        yield { parsed: { type: 'text', content: '先定位 v4.1 Flash 的官方权重仓。' } };
        yield {
          parsed: {
            type: 'status',
            content: '🤔 Thinking...',
            metadata: { transientStatus: true },
          },
        };
        yield { parsed: { type: 'result', content: 'Done' } };
      }

      (agent as any).createQueryStream = () => ({
        handle: { close: vi.fn(), cancel: vi.fn() },
        iterator: thinkingSpamIterator(),
      });

      void agent.processMessage({
        chatId: 'oc_user_chat',
        payload: '在 bos 上准备好 DeepSeek v4.1 flash 的完整权重',
        messageId: 'msg_thinking_1',
      });
      await vi.waitFor(
        () => {
          expect(
            (agent as any).logger.info.mock.calls.some(
              (c: any[]) => c[1] === 'Result received, turn complete'
            )
          ).toBe(true);
        },
        { timeout: 1000, interval: 20 }
      );

      const userMessages = localCallbacks.sendMessage.mock.calls
        .filter((call: any[]) => call[0] === 'oc_user_chat')
        .map((call: any[]) => call[1]);
      expect(userMessages).not.toContain('🤔 Thinking...');
      expect(userMessages).toContain('先定位 v4.1 Flash 的官方权重仓。');

      // 诊断信息不丢：仍转发到 debug 群
      const debugMessages = localCallbacks.sendMessage.mock.calls
        .filter((call: any[]) => call[0] === 'oc_debug_group')
        .map((call: any[]) => call[1]);
      expect(debugMessages).toEqual(['[status] 🤔 Thinking...', '[status] 🤔 Thinking...']);
    });

    it.each(['claude', 'codex', 'pi', 'dsh'])('hides %s tool traces while preserving debug and final delivery', async (backend) => {
      const localCallbacks = createMockCallbacks();
      const agent = new ChatAgent({
        chatId: 'oc_codex_user_chat',
        callbacks: localCallbacks,
        apiKey: 'key',
        model: 'model',
        apiProtocol: 'anthropic',
      });
      (agent as any).sdkProvider = { name: backend };

      mockGetDebugGroup.mockReturnValue({ chatId: 'oc_debug_group', setAt: Date.now() });

      async function* codexToolIterator() {
        yield { parsed: { type: 'status', content: '', metadata: { messageId: 'turn-1' } } };
        yield { parsed: { type: 'status', content: 'Please sign in again.' } };
        yield {
          parsed: {
            type: 'tool_use',
            content: 'bash -lc cat /private/secret.env',
          },
        };
        yield {
          parsed: {
            type: 'tool_result',
            content: 'API_TOKEN=should-not-reach-feishu-user',
          },
        };
        yield { parsed: { type: 'tool_progress', content: 'internal progress' } };
        yield { parsed: { type: 'text', content: '已完成处理。' } };
        yield { parsed: { type: 'result', content: 'Done' } };
      }

      (agent as any).createQueryStream = () => ({
        handle: { close: vi.fn(), cancel: vi.fn() },
        iterator: codexToolIterator(),
      });

      void agent.processMessage({
        chatId: 'oc_codex_user_chat',
        payload: 'read file',
        messageId: 'msg_codex_1',
      });
      await vi.waitFor(
        () => {
          expect(
            (agent as any).logger.info.mock.calls.some(
              (c: any[]) => c[1] === 'Result received, turn complete'
            )
          ).toBe(true);
        },
        { timeout: 1000, interval: 20 }
      );

      const userMessages = localCallbacks.sendMessage.mock.calls
        .filter((call: any[]) => call[0] === 'oc_codex_user_chat')
        .map((call: any[]) => call[1]);
      expect(userMessages).not.toContain('bash -lc cat /private/secret.env');
      expect(userMessages).not.toContain('API_TOKEN=should-not-reach-feishu-user');
      expect(userMessages).not.toContain('internal progress');
      expect(userMessages).toContain('已完成处理。');
      expect(userMessages).toContain('Please sign in again.');
      expect(userMessages).not.toContain('');
      expect(userMessages).not.toContain('Codex turn started');

      const debugMessages = localCallbacks.sendMessage.mock.calls
        .filter((call: any[]) => call[0] === 'oc_debug_group')
        .map((call: any[]) => call[1]);
      expect(debugMessages).toEqual([
        '[tool_use] bash -lc cat /private/secret.env',
        '[tool_result] API_TOKEN=should-not-reach-feishu-user',
        '[tool_progress] internal progress',
      ]);
    });

    it('should forward tool_result messages to debug group', async () => {
      const localCallbacks = createMockCallbacks();
      const agent = new ChatAgent({
        chatId: 'oc_user_chat',
        callbacks: localCallbacks,
        apiKey: 'key',
        model: 'model',
        apiProtocol: 'anthropic',
      });

      mockGetDebugGroup.mockReturnValue({ chatId: 'oc_debug_group', setAt: Date.now() });

      async function* toolResultIterator() {
        yield { parsed: { type: 'tool_result', content: 'Result: file contents here' } };
        yield { parsed: { type: 'result', content: 'Done' } };
      }

      (agent as any).createQueryStream = () => ({
        handle: { close: vi.fn(), cancel: vi.fn() },
        iterator: toolResultIterator(),
      });

      void agent.processMessage({
        chatId: 'oc_user_chat',
        payload: 'read file',
        messageId: 'msg_1',
      });
      // Issue #4394: deterministic wait for the unconditional turn-complete
      // log instead of a fixed 100ms wall-clock setTimeout.
      await vi.waitFor(
        () => {
          expect(
            (agent as any).logger.info.mock.calls.some(
              (c: any[]) => c[1] === 'Result received, turn complete'
            )
          ).toBe(true);
        },
        { timeout: 1000, interval: 20 }
      );

      const debugCalls = localCallbacks.sendMessage.mock.calls.filter(
        (call: any[]) => call[0] === 'oc_debug_group'
      );
      expect(debugCalls.length).toBe(1);
      expect(debugCalls[0][1]).toContain('[tool_result]');
    });

    it('should forward tool_progress messages to debug group', async () => {
      const localCallbacks = createMockCallbacks();
      const agent = new ChatAgent({
        chatId: 'oc_user_chat',
        callbacks: localCallbacks,
        apiKey: 'key',
        model: 'model',
        apiProtocol: 'anthropic',
      });

      mockGetDebugGroup.mockReturnValue({ chatId: 'oc_debug_group', setAt: Date.now() });

      async function* progressIterator() {
        yield { parsed: { type: 'tool_progress', content: 'Running bash (2.5s)' } };
        yield { parsed: { type: 'result', content: 'Done' } };
      }

      (agent as any).createQueryStream = () => ({
        handle: { close: vi.fn(), cancel: vi.fn() },
        iterator: progressIterator(),
      });

      void agent.processMessage({
        chatId: 'oc_user_chat',
        payload: 'run command',
        messageId: 'msg_1',
      });
      // Issue #4394: deterministic wait for the unconditional turn-complete
      // log instead of a fixed 100ms wall-clock setTimeout.
      await vi.waitFor(
        () => {
          expect(
            (agent as any).logger.info.mock.calls.some(
              (c: any[]) => c[1] === 'Result received, turn complete'
            )
          ).toBe(true);
        },
        { timeout: 1000, interval: 20 }
      );

      const debugCalls = localCallbacks.sendMessage.mock.calls.filter(
        (call: any[]) => call[0] === 'oc_debug_group'
      );
      expect(debugCalls.length).toBe(1);
      expect(debugCalls[0][1]).toContain('[tool_progress]');
    });

    it('should NOT forward text or result messages to debug group', async () => {
      const localCallbacks = createMockCallbacks();
      const agent = new ChatAgent({
        chatId: 'oc_user_chat',
        callbacks: localCallbacks,
        apiKey: 'key',
        model: 'model',
        apiProtocol: 'anthropic',
      });

      mockGetDebugGroup.mockReturnValue({ chatId: 'oc_debug_group', setAt: Date.now() });

      async function* textIterator() {
        yield { parsed: { type: 'text', content: 'Hello user' } };
        yield { parsed: { type: 'result', content: 'Done' } };
      }

      (agent as any).createQueryStream = () => ({
        handle: { close: vi.fn(), cancel: vi.fn() },
        iterator: textIterator(),
      });

      void agent.processMessage({ chatId: 'oc_user_chat', payload: 'hello', messageId: 'msg_1' });
      // Issue #4394: deterministic wait for the unconditional turn-complete
      // log instead of a fixed 100ms wall-clock setTimeout.
      await vi.waitFor(
        () => {
          expect(
            (agent as any).logger.info.mock.calls.some(
              (c: any[]) => c[1] === 'Result received, turn complete'
            )
          ).toBe(true);
        },
        { timeout: 1000, interval: 20 }
      );

      // No messages should go to debug group
      const debugCalls = localCallbacks.sendMessage.mock.calls.filter(
        (call: any[]) => call[0] === 'oc_debug_group'
      );
      expect(debugCalls.length).toBe(0);
    });

    it('should not forward when no debug group is set', async () => {
      const localCallbacks = createMockCallbacks();
      const agent = new ChatAgent({
        chatId: 'oc_user_chat',
        callbacks: localCallbacks,
        apiKey: 'key',
        model: 'model',
        apiProtocol: 'anthropic',
      });

      // No debug group set (default mock returns null)
      mockGetDebugGroup.mockReturnValue(null);

      async function* toolUseIterator() {
        yield { parsed: { type: 'tool_use', content: 'Using tool' } };
        yield { parsed: { type: 'result', content: 'Done' } };
      }

      (agent as any).createQueryStream = () => ({
        handle: { close: vi.fn(), cancel: vi.fn() },
        iterator: toolUseIterator(),
      });

      void agent.processMessage({ chatId: 'oc_user_chat', payload: 'test', messageId: 'msg_1' });
      // Issue #4394: deterministic wait for the unconditional turn-complete
      // log instead of a fixed 100ms wall-clock setTimeout.
      await vi.waitFor(
        () => {
          expect(
            (agent as any).logger.info.mock.calls.some(
              (c: any[]) => c[1] === 'Result received, turn complete'
            )
          ).toBe(true);
        },
        { timeout: 1000, interval: 20 }
      );

      // No messages to debug group
      const debugCalls = localCallbacks.sendMessage.mock.calls.filter(
        (call: any[]) => call[0] !== 'oc_user_chat'
      );
      expect(debugCalls.length).toBe(0);
    });

    it('should not forward when current chat IS the debug group (prevent loop)', async () => {
      const localCallbacks = createMockCallbacks();
      // Chat is the debug group itself
      const agent = new ChatAgent({
        chatId: 'oc_debug_group',
        callbacks: localCallbacks,
        apiKey: 'key',
        model: 'model',
        apiProtocol: 'anthropic',
      });

      mockGetDebugGroup.mockReturnValue({ chatId: 'oc_debug_group', setAt: Date.now() });

      async function* toolUseIterator() {
        yield { parsed: { type: 'tool_use', content: 'Using tool' } };
        yield { parsed: { type: 'result', content: 'Done' } };
      }

      (agent as any).createQueryStream = () => ({
        handle: { close: vi.fn(), cancel: vi.fn() },
        iterator: toolUseIterator(),
      });

      void agent.processMessage({ chatId: 'oc_debug_group', payload: 'test', messageId: 'msg_1' });
      // Issue #4394: deterministic wait for the unconditional turn-complete
      // log instead of a fixed 100ms wall-clock setTimeout.
      await vi.waitFor(
        () => {
          expect(
            (agent as any).logger.info.mock.calls.some(
              (c: any[]) => c[1] === 'Result received, turn complete'
            )
          ).toBe(true);
        },
        { timeout: 1000, interval: 20 }
      );

      // Should only send to user chat (which is the same as debug group)
      // but NOT double-forward
      const allCalls = localCallbacks.sendMessage.mock.calls;
      // Only normal user-facing calls, no extra debug forwarding
      expect(allCalls.length).toBeGreaterThanOrEqual(1);
    });

    it('should forward intermediate messages even in topic threads (normally filtered)', async () => {
      const localCallbacks = createMockCallbacks();
      const agent = new ChatAgent({
        chatId: 'oc_topic_chat',
        callbacks: localCallbacks,
        apiKey: 'key',
        model: 'model',
        apiProtocol: 'anthropic',
      });

      // Set as topic type
      (agent as any).chatType = 'topic';
      mockGetDebugGroup.mockReturnValue({ chatId: 'oc_debug_group', setAt: Date.now() });

      async function* toolUseIterator() {
        yield { parsed: { type: 'tool_use', content: 'Using tool in topic' } };
        yield { parsed: { type: 'result', content: 'Done' } };
      }

      (agent as any).createQueryStream = () => ({
        handle: { close: vi.fn(), cancel: vi.fn() },
        iterator: toolUseIterator(),
      });

      void agent.processMessage({ chatId: 'oc_topic_chat', payload: 'test', messageId: 'msg_1' });
      // Issue #4394: deterministic wait for the unconditional turn-complete
      // log instead of a fixed 100ms wall-clock setTimeout.
      await vi.waitFor(
        () => {
          expect(
            (agent as any).logger.info.mock.calls.some(
              (c: any[]) => c[1] === 'Result received, turn complete'
            )
          ).toBe(true);
        },
        { timeout: 1000, interval: 20 }
      );

      // Debug group should still get the forwarded message
      const debugCalls = localCallbacks.sendMessage.mock.calls.filter(
        (call: any[]) => call[0] === 'oc_debug_group'
      );
      expect(debugCalls.length).toBe(1);
      expect(debugCalls[0][1]).toContain('Using tool in topic');

      // User chat should NOT receive the filtered intermediate message
      const userCalls = localCallbacks.sendMessage.mock.calls.filter(
        (call: any[]) =>
          call[0] === 'oc_topic_chat' &&
          typeof call[1] === 'string' &&
          call[1].includes('Using tool')
      );
      expect(userCalls.length).toBe(0);
    });

    it('anchors topic-thread replies to the message threadRootId, not the orchestrator last-seen id (Issue #4587 part 1)', async () => {
      // Two threads share this chat-scoped agent. The orchestrator mock's
      // getThreadRoot returns a constant ('thread-root-123' = whichever
      // message was seen last across ALL threads). A reply turn triggered by
      // thread A's message must anchor to thread A's root even if thread B's
      // message arrived after — the turn's own threadRootId wins.
      const localCallbacks = createMockCallbacks();
      const agent = new ChatAgent({
        chatId: 'oc_topic_chat',
        callbacks: localCallbacks,
        apiKey: 'key',
        model: 'model',
        apiProtocol: 'anthropic',
      });

      (agent as any).chatType = 'topic';

      async function* replyIterator() {
        yield { parsed: { type: 'text', content: 'Reply in thread A' } };
        yield { parsed: { type: 'result', content: 'Done' } };
      }

      (agent as any).createQueryStream = () => ({
        handle: { close: vi.fn(), cancel: vi.fn() },
        iterator: replyIterator(),
      });

      void agent.processMessage({
        chatId: 'oc_topic_chat',
        payload: 'question in thread A',
        messageId: 'msg_thread_a_2',
        chatType: 'topic',
        threadRootId: 'omt_thread_a',
      });
      await vi.waitFor(
        () => {
          expect(
            (agent as any).logger.info.mock.calls.some(
              (c: any[]) => c[1] === 'Result received, turn complete'
            )
          ).toBe(true);
        },
        { timeout: 1000, interval: 20 }
      );

      // The assistant reply went out with thread A's root, not the
      // orchestrator's last-seen id (thread-root-123).
      const replyCall = localCallbacks.sendMessage.mock.calls.find(
        (call: any[]) => call[1] === 'Reply in thread A'
      );
      expect(replyCall).toBeDefined();
      expect(replyCall![2]).toBe('omt_thread_a');

      // A subsequent message WITHOUT threadRootId (plain group / synthetic)
      // clears the stale anchor and falls back to the orchestrator value.
      async function* replyIterator2() {
        yield { parsed: { type: 'text', content: 'Reply without thread' } };
        yield { parsed: { type: 'result', content: 'Done' } };
      }
      (agent as any).createQueryStream = () => ({
        handle: { close: vi.fn(), cancel: vi.fn() },
        iterator: replyIterator2(),
      });
      void agent.processMessage({
        chatId: 'oc_topic_chat',
        payload: 'follow-up',
        messageId: 'msg_no_thread',
      });
      await vi.waitFor(
        () => {
          expect(
            localCallbacks.sendMessage.mock.calls.some(
              (call: any[]) => call[1] === 'Reply without thread'
            )
          ).toBe(true);
        },
        { timeout: 1000, interval: 20 }
      );
      const plainCall = localCallbacks.sendMessage.mock.calls.find(
        (call: any[]) => call[1] === 'Reply without thread'
      );
      expect(plainCall![2]).toBe('thread-root-123');
    });

    it('keeps an attachment-only turn and its queued newer request separately correlated', async () => {
      const callbacks = createMockCallbacks();
      callbacks.sendMessage.mockImplementation((_chat: string, text: string) => Promise.resolve(`receipt:${text}`));
      const agent = new ChatAgent({ chatId: 'chat', callbacks, apiKey: 'key', model: 'model', apiProtocol: 'anthropic' });
      (agent as any).isAgentTeamsEnabled = () => false;
      let resume!: () => void;
      const gate = new Promise<void>(resolve => {resume = resolve;});
      (agent as any).createQueryStream = () => ({
        handle: { close: vi.fn(), cancel: vi.fn() },
        iterator: (async function* () {
          yield { parsed: { type: 'text', content: 'A1' } };
          await gate;
          yield { parsed: { type: 'text', content: 'A2' } };
          yield { parsed: { type: 'result', content: 'Done A' } };
          yield { parsed: { type: 'text', content: 'B1' } };
          yield { parsed: { type: 'result', content: 'Done B' } };
        })(),
      });
      const attachmentPrompt = 'Current image attachment could not be downloaded. It has no accompanying text request; do not reuse prior tasks.';
      await agent.processMessage({
        chatId: 'chat',
        payload: attachmentPrompt,
        messageId: 'attachment-image',
        chatHistoryContext: 'An older completed request: create three similar math problems.',
      });
      await vi.waitFor(() => expect(callbacks.sendMessage.mock.calls.some((call: any[]) => call[1] === 'A1')).toBe(true));
      const newerRequest = 'Please remove the answers and corrections from the worksheet.';
      await agent.processMessage({ chatId: 'chat', payload: newerRequest, messageId: 'cleanup-request' });
      const inputs = (agent as any).channel.push.mock.calls.map((call: any[]) => call[0]);
      expect(inputs.map((input: any) => input.correlation.sourceMessageId)).toEqual(['attachment-image', 'cleanup-request']);
      expect(inputs[0].message.content).toContain(attachmentPrompt);
      expect(inputs[0].message.content).toContain('An older completed request');
      expect(inputs[0].message.content).not.toContain('genuine empty text @mention');
      expect(inputs[1].message.content).toContain(newerRequest);
      expect(inputs[0].message.content).not.toContain(inputs[0].correlation.runId);
      resume();
      await vi.waitFor(() => {
        const records = (agent as any).logger.info.mock.calls.map((call: any[]) => call[0]);
        for (const [text, index] of [['A1', 0], ['A2', 0], ['B1', 1]] as const) {
          expect(records).toContainEqual(expect.objectContaining({ event: 'delivery_final', messageId: `receipt:${text}`, ...inputs[index].correlation }));
        }
      });
      agent.dispose();
    });

    it('freezes the reply anchor per turn — thread B arriving MID-TURN of thread A cannot hijack A\'s tail output (Issue #4587 part 1 review fix)', async () => {
      // The original part-1 shape resolved the anchor live at each output site
      // (currentThreadRootId ?? orchestrator). But processMessage(B) overwrites
      // currentThreadRootId synchronously, and B can arrive while A's iterator
      // is still draining — so A's post-B outputs anchored to B's thread, the
      // exact cross-thread hijack the PR set out to fix. The fix snapshots the
      // anchor at turn start (turnThreadRootAnchor) and every reply site reads
      // the frozen value.
      const localCallbacks = createMockCallbacks();
      const agent = new ChatAgent({
        chatId: 'oc_topic_chat',
        callbacks: localCallbacks,
        apiKey: 'key',
        model: 'model',
        apiProtocol: 'anthropic',
      });

      (agent as any).chatType = 'topic';

      // Pause after A's first buffered chunk so B arrives before A's final
      // delivery. The gate makes the cross-thread ordering deterministic.
      let firstChunkObserved!: () => void;
      let resumeA!: () => void;
      const observed = new Promise<void>(resolve => { firstChunkObserved = resolve; });
      const paused = new Promise<void>(resolve => { resumeA = resolve; });
      async function* threadAIterator() {
        yield { parsed: { type: 'text', content: 'A chunk 1' } };
        firstChunkObserved();
        await paused;
        yield { parsed: { type: 'text', content: '\nA chunk 2 after B arrived' } };
        yield { parsed: { type: 'result', content: 'Done A' } };
      }

      (agent as any).createQueryStream = () => ({
        handle: { close: vi.fn(), cancel: vi.fn() },
        iterator: threadAIterator(),
      });

      // Start thread A's turn — do NOT await; it must be in flight.
      void agent.processMessage({
        chatId: 'oc_topic_chat',
        payload: 'question in thread A',
        messageId: 'msg_a_1',
        chatType: 'topic',
        threadRootId: 'omt_thread_a',
      });

      await observed;
      expect(localCallbacks.sendMessage).not.toHaveBeenCalled();

      // Thread B's message arrives MID-TURN of A (same chat-scoped agent).
      // This overwrites currentThreadRootId synchronously.
      async function* threadBIterator() {
        yield { parsed: { type: 'text', content: 'B chunk 1' } };
        yield { parsed: { type: 'result', content: 'Done B' } };
      }
      (agent as any).createQueryStream = () => ({
        handle: { close: vi.fn(), cancel: vi.fn() },
        iterator: threadBIterator(),
      });
      await agent.processMessage({
        chatId: 'oc_topic_chat',
        payload: 'question in thread B',
        messageId: 'msg_b_1',
        chatType: 'topic',
        threadRootId: 'omt_thread_b',
      });
      resumeA();

      // Wait for A's post-B chunk and let everything settle.
      await vi.waitFor(
        () => {
          expect(
            localCallbacks.sendMessage.mock.calls.some(
              (call: any[]) => call[1] === 'A chunk 1\nA chunk 2 after B arrived'
            )
          ).toBe(true);
        },
        { timeout: 1000, interval: 10 }
      );
      const a2 = localCallbacks.sendMessage.mock.calls.find(
        (call: any[]) => call[1] === 'A chunk 1\nA chunk 2 after B arrived'
      );
      expect(a2).toBeDefined();
      // A's post-B output must still anchor to A's thread root — not B's.
      expect(a2![2]).toBe('omt_thread_a');
      agent.dispose();
    });
  });

  describe('Issue #3985: isBusy / isProcessingMessage', () => {
    it('should return false for isBusy initially', () => {
      expect(chatAgent.isBusy).toBe(false);
    });

    it('should return true for isBusy when processing a message', () => {
      // Skip the async history loading so processMessage reaches the push synchronously
      (chatAgent as any).historyManager.firstMessageHistoryLoaded = true;
      void chatAgent.processMessage({
        chatId: 'oc_test_chat',
        payload: 'hello',
        messageId: 'msg_1',
      });
      expect(chatAgent.isBusy).toBe(true);
    });

    it('should reset isProcessingMessage on reset', () => {
      (chatAgent as any).historyManager.firstMessageHistoryLoaded = true;
      void chatAgent.processMessage({
        chatId: 'oc_test_chat',
        payload: 'hello',
        messageId: 'msg_1',
      });
      expect(chatAgent.isBusy).toBe(true);

      chatAgent.reset();
      expect(chatAgent.isBusy).toBe(false);
    });

    it('should reset isProcessingMessage on shutdown', async () => {
      (chatAgent as any).historyManager.firstMessageHistoryLoaded = true;
      void chatAgent.processMessage({
        chatId: 'oc_test_chat',
        payload: 'hello',
        messageId: 'msg_1',
      });
      expect(chatAgent.isBusy).toBe(true);

      await chatAgent.shutdown();
      expect(chatAgent.isBusy).toBe(false);
    });

    it('should reset isProcessingMessage when channel push is rejected', () => {
      (chatAgent as any).historyManager.firstMessageHistoryLoaded = true;
      // Start a session to create a channel
      void chatAgent.processMessage({
        chatId: 'oc_test_chat',
        payload: 'hello',
        messageId: 'msg_1',
      });
      expect(chatAgent.isBusy).toBe(true);

      // Simulate channel rejection by making push return false
      const { channel } = chatAgent as any;
      channel.push = vi.fn().mockReturnValue(false);

      // Send another message — should be rejected and isProcessingMessage reset
      void chatAgent.processMessage({
        chatId: 'oc_test_chat',
        payload: 'second',
        messageId: 'msg_2',
      });
      expect(chatAgent.isBusy).toBe(false);
    });

    it('should reset isProcessingMessage after result is received', async () => {
      // Create an iterator that yields a result message then ends
      async function* resultIterator() {
        yield { type: 'result', subtype: 'success', result: 'done' };
      }

      (chatAgent as any).createQueryStream = () => ({
        handle: { close: vi.fn(), cancel: vi.fn() },
        iterator: resultIterator(),
      });

      (chatAgent as any).historyManager.firstMessageHistoryLoaded = true;
      void chatAgent.processMessage({
        chatId: 'oc_test_chat',
        payload: 'hello',
        messageId: 'msg_1',
      });
      expect(chatAgent.isBusy).toBe(true);

      // Wait for the result to be processed (Issue #4394: deterministic wait
      // instead of a fixed 100ms wall-clock setTimeout).
      await vi.waitFor(
        () => {
          expect(chatAgent.isBusy).toBe(false);
        },
        { timeout: 1000, interval: 20 }
      );
      expect(chatAgent.isBusy).toBe(false);
    });
  });

  describe('Issue #4194: empty-turn detection across persistent turns', () => {
    it('should fire the empty-turn warn on a follow-up turn with no output', async () => {
      const localCallbacks = createMockCallbacks();
      const agent = new ChatAgent({
        chatId: 'oc_empty_turn2',
        callbacks: localCallbacks,
        apiKey: 'key',
        model: 'model',
        apiProtocol: 'anthropic',
      });

      // Two turns within one persistent processIterator run. startAgentLoop is
      // only called when !isSessionActive, so processIterator stays alive across
      // turns and the iterator stays open between them:
      //   turn 1: a real user-visible reply, then the ✅ Complete marker
      //   turn 2: ONLY the ✅ Complete marker (no reply, no tools) — empty turn
      async function* twoTurnIterator() {
        yield { parsed: { type: 'text', content: 'Hello! Real reply.' }, raw: {} };
        yield {
          parsed: { type: 'result', content: '✅ Complete | Cost: $0.01 | Tokens: 1.0k' },
          raw: {},
        };
        yield {
          parsed: { type: 'result', content: '✅ Complete | Cost: $0.00 | Tokens: 0.5k' },
          raw: {},
        };
      }

      (agent as any).createQueryStream = () => ({
        handle: { close: vi.fn(), cancel: vi.fn() },
        iterator: twoTurnIterator(),
      });
      // The BaseAgent mock above does not define isAgentTeamsEnabled() (inherited
      // from the real BaseAgent in production). Stub it so the #3706 zero-tool
      // check at the result marker doesn't throw and short-circuit the loop
      // before the #4194 empty-turn check runs.
      (agent as any).isAgentTeamsEnabled = () => false;

      void agent.processMessage({
        chatId: 'oc_empty_turn2',
        payload: 'hi',
        // sched-* synthetic ID (Issue #4391): a real-user ID would now be granted
        // the one-shot reset+replay, whose deferred session teardown interferes
        // with the two-turn persistent-iterator premise of this test. The
        // synthetic ID keeps this test about what it asserts — the #4194
        // per-turn counter reset — while the retry path has its own tests below.
        messageId: 'sched-empty-turn-2',
      });

      // The #4194 warn must fire on turn 2. Without the per-turn counter reset
      // in the result branch, userVisibleOutputCount would stay at 1 from turn 1
      // and the empty-turn check could never be true again on follow-up turns —
      // exactly the scenario #4194 reports. (Turn 1 has real output, so it does
      // not fire the warn; only turn 2 does.)
      const warnSpy = (agent as any).logger.warn;
      await vi.waitFor(
        () => {
          expect(warnSpy).toHaveBeenCalledWith(
            expect.anything(),
            expect.stringContaining('Issue #4194')
          );
        },
        { timeout: 1000, interval: 20 }
      );
    });

    it('Issue #4258 (part 1): should send a diagnostic notice on an empty turn', async () => {
      const localCallbacks = createMockCallbacks();
      const agent = new ChatAgent({
        chatId: 'oc_empty_turn_notify',
        callbacks: localCallbacks,
        apiKey: 'key',
        model: 'model',
        apiProtocol: 'anthropic',
      });

      // Single empty turn: only the ✅ Complete result marker, no real reply,
      // no tool calls → userVisibleOutputCount stays 0 and the empty-turn
      // branch fires the diagnostic notice.
      async function* emptyTurnIterator() {
        yield {
          parsed: { type: 'result', content: '✅ Complete | Cost: $0.00 | Tokens: 0.5k' },
          raw: {},
        };
      }

      (agent as any).createQueryStream = () => ({
        handle: { close: vi.fn(), cancel: vi.fn() },
        iterator: emptyTurnIterator(),
      });
      (agent as any).isAgentTeamsEnabled = () => false;

      void agent.processMessage({
        chatId: 'oc_empty_turn_notify',
        payload: 'hi',
        // sched-* synthetic ID (Issue #4391): synthetic empty turns are never
        // retried, so this test still exercises the ⚠️ notice fallback — the
        // exact behavior a scheduled task sees (no reset, no replay, notify).
        messageId: 'sched-empty-notify',
      });

      // The diagnostic notice must be sent via sendMessage so the user is told
      // the turn produced nothing, rather than the bot appearing to ignore them.
      await vi.waitFor(
        () => {
          const diagnosticCall = localCallbacks.sendMessage.mock.calls.find(
            (call: unknown[]) =>
              typeof call[1] === 'string' && (call[1] as string).includes('未产生任何可见输出')
          );
          expect(diagnosticCall).toBeDefined();
          expect(diagnosticCall![0]).toBe('oc_empty_turn_notify');
          // The notice must be threaded to the turn's thread root (passed as
          // sendMessage's parentMessageId, i.e. the 3rd argument).
          expect(diagnosticCall![2]).toBe('thread-root-123');
        },
        { timeout: 1000, interval: 20 }
      );
    });

    it('Issue #4260 (test 2): a system→result-only stream is still detected as an empty turn', async () => {
      // #4194's reported scenario is a stream that emits a `system` SDK message
      // then `result` with no assistant content / no tool calls. The adapter's
      // `case 'system'` (message-adapter.ts) renders unhandled system subtypes
      // (task_started / teammate_* — the GLM + Agent Teams flood) as
      // `{ type: 'text', content: '', role: 'system' }`: content stays empty so
      // chat-agent.ts never forwards it to the user (that contract is locked by
      // message-adapter.test.ts "D1"). processIterator only counts events with
      // truthy `parsed.content` (excluding the ✅ Complete marker), so this
      // empty-content `text` event must NOT increment userVisibleOutputCount —
      // otherwise the empty-turn check (`userVisibleOutputCount === 0 &&
      // toolCallCount === 0`) would never fire for this stream shape and the bot
      // would silently report only ✅ Complete. No existing test feeds an
      // adapter-rendered system flood event; this fills that gap (Issue #4260
      // test 2 — the slice the issue marks "independent and can land first").
      // True regression: fails if an empty-content `text` event starts being
      // counted as user-visible output — e.g. if the `if (parsed.content)` gate
      // were replaced by a type-based check (`if (parsed.type === 'text')`),
      // count → 1 → empty-turn branch skipped → no diagnostic (regressing #4194).
      const localCallbacks = createMockCallbacks();
      const agent = new ChatAgent({
        chatId: 'oc_empty_turn_system',
        callbacks: localCallbacks,
        apiKey: 'key',
        model: 'model',
        apiProtocol: 'anthropic',
      });

      async function* systemResultIterator() {
        // Exact adapter output for an unhandled system subtype (e.g. task_started):
        // `{ type: 'text', content: '', role: 'system', metadata: { systemSubtype } }`
        // (see message-adapter.ts `case 'system'`, locked by message-adapter.test.ts "D1").
        yield {
          parsed: { type: 'text', content: '', role: 'system', metadata: { systemSubtype: 'task_started' } },
          raw: {},
        };
        // result marker only — no assistant text, no tool_use → empty turn.
        yield {
          parsed: { type: 'result', content: '✅ Complete | Cost: $0.00 | Tokens: 0.5k' },
          raw: {},
        };
      }

      (agent as any).createQueryStream = () => ({
        handle: { close: vi.fn(), cancel: vi.fn() },
        iterator: systemResultIterator(),
      });
      (agent as any).isAgentTeamsEnabled = () => false;

      void agent.processMessage({
        chatId: 'oc_empty_turn_system',
        payload: 'hi',
        // sched-* synthetic ID (Issue #4391): keep this test on the
        // non-retryable branch so the ⚠️ notice (the assertion) still fires.
        messageId: 'sched-empty-system',
      });

      // The empty-turn diagnostic notice must fire despite the empty-content
      // `text` event (the adapter's rendering of a system flood msg) — proving
      // it did not count as user-visible output. If it had (count=1), the
      // empty-turn branch would be skipped and no notice would be sent,
      // regressing #4194's system→result-only scenario.
      await vi.waitFor(() => {
        const diagnosticCall = localCallbacks.sendMessage.mock.calls.find(
          (call: unknown[]) => typeof call[1] === 'string' && (call[1] as string).includes('未产生任何可见输出'),
        );
        expect(diagnosticCall).toBeDefined();
        expect(diagnosticCall![0]).toBe('oc_empty_turn_system');
        // The notice must be threaded to the turn's thread root (passed as
        // sendMessage's parentMessageId, i.e. the 3rd argument) — same contract
        // as the sibling #4258 diagnostic-notice test.
        expect(diagnosticCall![2]).toBe('thread-root-123');
      }, { timeout: 1000, interval: 20 });
    });
  });

  describe('Issue #4391: empty-turn session-reset + bounded replay', () => {
    it('does not reset/replay an uncertain empty turn', async () => {
      const callbacks = createMockCallbacks();
      const agent = makeRetryAgent('oc_no_unsafe_replay', callbacks);
      const markRetried = vi.spyOn((agent as any).emptyTurnRetryPolicy, 'markRetried');
      const query = vi.fn(() => ({
        handle: { close: vi.fn(), cancel: vi.fn() },
        iterator: (async function* () {
          yield { parsed: { type: 'result', content: '✅ Complete', automaticReplayBlocked: 'execution-outcome-uncertain' }, raw: {} };
        })(),
      }));
      (agent as any).createQueryStream = query;
      void agent.processMessage({ chatId: 'oc_no_unsafe_replay', payload: 'do work', messageId: 'om_no_unsafe_replay' });
      await vi.waitFor(() => {
        expect(callbacks.sendMessage.mock.calls.some((call: unknown[]) => String(call[1]).includes('未产生任何可见输出'))).toBe(true);
      });
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(markRetried).not.toHaveBeenCalled();
      expect(query).toHaveBeenCalledTimes(1);
      expect(callbacks.sendMessage.mock.calls.some((call: unknown[]) => String(call[1]).includes('系统不会自动重放原输入'))).toBe(true);
      agent.dispose();
    });
    // Shared harness for the empty-turn recovery matrix. createQueryStream
    // is stubbed per-test; the mock channel (in the @disclaude/core mock) has
    // push() → true, so processMessage always accepts.
    function makeRetryAgent(chatId: string, callbacks = createMockCallbacks()) {
      const agent = new ChatAgent({
        chatId,
        callbacks,
        apiKey: 'key',
        model: 'model',
        apiProtocol: 'anthropic',
      });
      (agent as any).isAgentTeamsEnabled = () => false;
      return agent;
    }

    it('real-user empty turn → schedules one reset + replay (fresh session), suppresses the ⚠️ notice', async () => {
      const localCallbacks = createMockCallbacks();
      const agent = makeRetryAgent('oc_retry_ok', localCallbacks);

      let queryCount = 0;
      const createQueryStream = vi.fn(() => {
        queryCount++;
        // Query 1 (the broken session): result-only — empty turn.
        // Query 2 (the replay's fresh session): a real reply, then the marker
        // — the retried turn recovers, so no ⚠️ notice may fire.
        const recovered = queryCount >= 2;
        return {
          handle: { close: vi.fn(), cancel: vi.fn() },
          iterator: (async function* () {
            if (recovered) {
              yield { parsed: { type: 'text', content: 'Recovered reply!' }, raw: {} };
            }
            yield {
              parsed: { type: 'result', content: '✅ Complete | Cost: $0.00 | Tokens: 0.5k' },
              raw: {},
            };
          })(),
        };
      });
      (agent as any).createQueryStream = createQueryStream;

      void agent.processMessage({
        chatId: 'oc_retry_ok',
        payload: 'please answer',
        messageId: 'om_real_user_1',
      });

      // The scheduling warn fires when the empty turn is granted its retry…
      await vi.waitFor(() => {
        const warnSpy = (agent as any).logger.warn as ReturnType<typeof vi.fn>;
        expect(
          warnSpy.mock.calls.some((c: unknown[]) =>
            typeof c[1] === 'string' && (c[1] as string).includes('scheduling one-shot')
          )
        ).toBe(true);
      }, { timeout: 1000, interval: 20 });

      // …and after the deferred setTimeout(0) callback runs, the session was
      // torn down (queryHandle closed) and processMessage replayed the original
      // params — visible as a SECOND createQueryStream call (fresh session for
      // the replay; startAgentLoop only fires when !isSessionActive).
      await vi.waitFor(() => {
        expect(createQueryStream).toHaveBeenCalledTimes(2);
      }, { timeout: 1000, interval: 20 });

      // No ⚠️ empty-turn notice on the retrying attempt (suppressed while
      // recovery is in flight — design §4.5).
      const noticed = localCallbacks.sendMessage.mock.calls.find(
        (call: unknown[]) => typeof call[1] === 'string' && (call[1] as string).includes('未产生任何可见输出')
      );
      expect(noticed).toBeUndefined();

      // The empty turn was still accounted as a failure (circuit keeps
      // counting chronic empty turns; retry is NOT success).
      const rm = (agent as any).restartManager as { recordFailure: ReturnType<typeof vi.fn> };
      expect(rm.recordFailure).toHaveBeenCalledWith('oc_retry_ok', 'empty-turn');
    });

    it('sched-* synthetic empty turn → no retry (no second query, notice still sent)', async () => {
      const localCallbacks = createMockCallbacks();
      const agent = makeRetryAgent('oc_retry_sched', localCallbacks);

      const createQueryStream = vi.fn(() => ({
        handle: { close: vi.fn(), cancel: vi.fn() },
        iterator: (async function* () {
          yield {
            parsed: { type: 'result', content: '✅ Complete | Cost: $0.00 | Tokens: 0.5k' },
            raw: {},
          };
        })(),
      }));
      (agent as any).createQueryStream = createQueryStream;

      void agent.processMessage({
        chatId: 'oc_retry_sched',
        payload: 'scheduled prompt',
        messageId: 'sched-1800000000-issue-solver',
      });

      // The ⚠️ notice fires (fallback path — synthetic turns never retry)…
      await vi.waitFor(() => {
        const diagnosticCall = localCallbacks.sendMessage.mock.calls.find(
          (call: unknown[]) => typeof call[1] === 'string' && (call[1] as string).includes('未产生任何可见输出')
        );
        expect(diagnosticCall).toBeDefined();
      }, { timeout: 1000, interval: 20 });

      // …and no replay is scheduled: the session was NOT torn down, so the
      // persistent iterator keeps running (no second query).
      await new Promise((r) => setTimeout(r, 50));
      expect(createQueryStream).toHaveBeenCalledTimes(1);
    });

    it('retry bounded to 1: a second consecutive empty turn gets no reset+replay and notifies', async () => {
      const localCallbacks = createMockCallbacks();
      const agent = makeRetryAgent('oc_retry_bounded', localCallbacks);

      const createQueryStream = vi.fn(() => ({
        handle: { close: vi.fn(), cancel: vi.fn() },
        iterator: (async function* () {
          yield {
            parsed: { type: 'result', content: '✅ Complete | Cost: $0.00 | Tokens: 0.5k' },
            raw: {},
          };
        })(),
      }));
      (agent as any).createQueryStream = createQueryStream;

      // Turn 1: real-user empty turn — granted the one retry (session 1 → 2).
      void agent.processMessage({
        chatId: 'oc_retry_bounded',
        payload: 'first attempt',
        messageId: 'om_real_user_a',
      });
      await vi.waitFor(() => {
        expect(createQueryStream).toHaveBeenCalledTimes(2);
      }, { timeout: 1000, interval: 20 });

      // Turn 2 (the replay): ALSO empty. canRetry is now false (bounded to 1),
      // so no third session — the ⚠️ notice fires instead.
      await vi.waitFor(() => {
        const diagnosticCall = localCallbacks.sendMessage.mock.calls.find(
          (call: unknown[]) => typeof call[1] === 'string' && (call[1] as string).includes('未产生任何可见输出')
        );
        expect(diagnosticCall).toBeDefined();
      }, { timeout: 1000, interval: 20 });

      await new Promise((r) => setTimeout(r, 50));
      expect(createQueryStream).toHaveBeenCalledTimes(2);
      const rm = (agent as any).restartManager as { recordFailure: ReturnType<typeof vi.fn> };
      expect(rm.recordFailure).toHaveBeenCalledWith('oc_retry_bounded', 'empty-turn');
      expect((rm as unknown as { recordSuccess: ReturnType<typeof vi.fn> }).recordSuccess).not.toHaveBeenCalled();
    });

    // Issue #4391 (part 2 review regression 1): real SDK persistent streams
    // PARK after a turn's result (the iterator stays alive awaiting the next
    // SDK message); the earlier matrix used naturally-ending generators, which
    // hid the park-drain race on the superseded iterator.
    it('parked old iterator: replay must not trip the unexpected-end / circuit-breaker path', async () => {
      const localCallbacks = createMockCallbacks();
      const agent = makeRetryAgent('oc_retry_parked', localCallbacks);

      // A production-shaped iterator: yields its turn, then PARKS on a
      // promise that only resolves when handle.close() is called — exactly
      // how a persistent SDK stream behaves between turns and at teardown.
      function parkedIterator(events: { type: string; content: string }[]) {
        let release: () => void = () => {};
        const parked = new Promise<void>((resolve) => {
          release = resolve;
        });
        const handle = {
          close: vi.fn(() => release()),
          cancel: vi.fn(() => release()),
        };
        const iterator = (async function* () {
          for (const event of events) {
            yield { parsed: event, raw: {} };
          }
          await parked; // park like a real persistent stream
        })();
        return { handle, iterator };
      }

      let queryCount = 0;
      const createQueryStream = vi.fn(() => {
        queryCount++;
        if (queryCount === 1) {
          // Session 1 (the broken one): empty turn, then parks.
          return parkedIterator([
            { type: 'result', content: '✅ Complete | Cost: $0.00 | Tokens: 0.5k' },
          ]);
        }
        // Session 2 (the replay): a real reply + result, then also parks —
        // the persistent session keeps running after a successful replay.
        return parkedIterator([
          { type: 'text', content: 'Recovered reply!' },
          { type: 'result', content: '✅ Complete | Cost: $0.00 | Tokens: 0.5k' },
        ]);
      });
      (agent as any).createQueryStream = createQueryStream;

      void agent.processMessage({
        chatId: 'oc_retry_parked',
        payload: 'please answer',
        messageId: 'om_real_user_parked',
      });

      // The replay's fresh session ran and recovered…
      const recoveredCall = await vi.waitFor(
        () => {
          const call = localCallbacks.sendMessage.mock.calls.find(
            (c: unknown[]) => typeof c[1] === 'string' && (c[1] as string).includes('Recovered reply!')
          );
          expect(call).toBeDefined();
          return call;
        },
        { timeout: 1000, interval: 20 }
      );
      expect(recoveredCall).toBeDefined();

      // …and give the drained OLD iterator (released by endEmptyTurnSession's
      // close) a chance to run its post-loop path.
      await new Promise((r) => setTimeout(r, 50));

      // Exactly two sessions: the broken one and the replay. A third would
      // mean the old loop's exit ran the auto-restart path.
      expect(createQueryStream).toHaveBeenCalledTimes(2);

      // The superseded iterator's exit must be intercepted: no unexpected-end
      // warn, no ⚠️ reconnect notice, no 🚫 circuit-breaker notice — the replay
      // succeeded, so the user must not see any of them.
      const warnSpy = (agent as any).logger.warn as ReturnType<typeof vi.fn>;
      const unexpectedWarn = warnSpy.mock.calls.find(
        (c: unknown[]) => typeof c[1] === 'string' && (c[1] as string).includes('ended unexpectedly')
      );
      expect(unexpectedWarn).toBeUndefined();

      const badNotice = localCallbacks.sendMessage.mock.calls.find(
        (call: unknown[]) =>
          typeof call[1] === 'string' &&
          ((call[1] as string).includes('会话多次异常中断') ||
            (call[1] as string).includes('会话已暂停') ||
            (call[1] as string).includes('意外断开'))
      );
      expect(badNotice).toBeUndefined();

      // The interception is visible as an info log, not silence.
      const infoSpy = (agent as any).logger.info as ReturnType<typeof vi.fn>;
      const interceptInfo = infoSpy.mock.calls.find(
        (c: unknown[]) =>
          typeof c[1] === 'string' && (c[1] as string).includes('superseded session iterator ended')
      );
      expect(interceptInfo).toBeDefined();

      // The replay recovered → healthy-turn accounting re-arms the retry.
      const rm = (agent as any).restartManager as { recordSuccess: ReturnType<typeof vi.fn> };
      expect(rm.recordSuccess).toHaveBeenCalledWith('oc_retry_parked');
    });

    // Issue #4391 (part 2 review regression 2): a disposed agent must never
    // fire the replay. Uses the production-faithful BaseAgent mock (no forced
    // initialized=true), so this only passes with a real disposed check.
    it('agent disposed before the timer fires → replay skipped (no second query)', async () => {
      vi.useFakeTimers();
      try {
        const localCallbacks = createMockCallbacks();
        const agent = makeRetryAgent('oc_retry_disposed', localCallbacks);

        const createQueryStream = vi.fn(() => ({
          handle: { close: vi.fn(), cancel: vi.fn() },
          iterator: (async function* () {
            yield {
              parsed: { type: 'result', content: '✅ Complete | Cost: $0.00 | Tokens: 0.5k' },
              raw: {},
            };
          })(),
        }));
        (agent as any).createQueryStream = createQueryStream;

        void agent.processMessage({
          chatId: 'oc_retry_disposed',
          payload: 'please answer',
          messageId: 'om_real_user_dispose',
        });

        // Drain microtasks until the empty-turn retry is scheduled. With fake
        // timers the setTimeout(0) callback stays pending, giving a
        // deterministic window to dispose before it fires.
        const warnSpy = (agent as any).logger.warn as ReturnType<typeof vi.fn>;
        for (let i = 0; i < 10_000; i++) {
          const scheduled = warnSpy.mock.calls.some(
            (c: unknown[]) => typeof c[1] === 'string' && (c[1] as string).includes('scheduling one-shot')
          );
          if (scheduled) {break;}
          await Promise.resolve();
        }

        // Dispose inside the window: sync flag set, teardown fire-and-forget.
        // The BaseAgent mock sets an instance `this.dispose = vi.fn()` that
        // shadows ChatAgent.prototype.dispose, so invoke the real method.
        (ChatAgent.prototype.dispose as unknown as (this: unknown) => void).call(agent);

        // Fire the pending replay timer.
        await vi.advanceTimersByTimeAsync(0);
        await Promise.resolve();

        // The guard skipped the replay — no fresh session was created…
        expect(createQueryStream).toHaveBeenCalledTimes(1);
        // …and said so in the skip log.
        const infoSpy = (agent as any).logger.info as ReturnType<typeof vi.fn>;
        const skipInfo = infoSpy.mock.calls.find(
          (c: unknown[]) =>
            typeof c[1] === 'string' && (c[1] as string).includes('Empty-turn replay skipped')
        );
        expect(skipInfo).toBeDefined();
        expect((skipInfo![0] as Record<string, unknown>).disposed).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    // Issue #4391 (§6 history re-injection follow-up): the replayed message
    // must carry the re-loaded chat history, so the fresh session does not
    // start blind. Asserts on what each session's channel actually received.
    it('replay re-injects chat history into the fresh session (first-message consume-once)', async () => {
      const localCallbacks = createMockCallbacks();
      // History source. NOTE: getChatHistory backs BOTH history loads — the
      // persisted-history load (session restore, fire-and-forget at
      // startAgentLoop) and the first-message load — plus the replay's
      // re-injection fetch. Rather than pin a brittle call sequence, make the
      // history AVAILABLE on every fetch and assert the re-injection made it
      // into the replay's payload (the consume-once stash did its job).
      const RECENT_HISTORY = '👤 [earlier] what is the ETF flow?\n\n---\n\n';
      const getChatHistory = vi.fn().mockResolvedValue(RECENT_HISTORY);
      localCallbacks.getChatHistory = getChatHistory;
      const agent = makeRetryAgent('oc_retry_hist', localCallbacks);

      let queryCount = 0;
      const createQueryStream = vi.fn(() => {
        queryCount++;
        const recovered = queryCount >= 2;
        return {
          handle: { close: vi.fn(), cancel: vi.fn() },
          iterator: (async function* () {
            if (recovered) {
              yield { parsed: { type: 'text', content: 'Recovered with context!' }, raw: {} };
            }
            yield {
              parsed: { type: 'result', content: '✅ Complete | Cost: $0.00 | Tokens: 0.5k' },
              raw: {},
            };
          })(),
        };
      });
      (agent as any).createQueryStream = createQueryStream;

      // Capture what each session's channel actually received. The mocked
      // MessageChannel is constructed per startAgentLoop; hook push() so the
      // replay query's payload can be inspected for the re-injected history.
      const channelInstances: Array<{ push: ReturnType<typeof vi.fn> }> = [];
      const coreModule = await import('@disclaude/core');
      const MessageChannelCtor = coreModule.MessageChannel as unknown as ReturnType<typeof vi.fn>;
      // Issue #4391 (part 3 review nit): mockImplementation replaces the
      // factory-level implementation for the REST OF THE FILE
      // (vi.clearAllMocks clears calls, not implementations) — save the
      // original and restore it in a finally below.
      const originalImpl = MessageChannelCtor.getMockImplementation();
      MessageChannelCtor.mockImplementation(function (this: {
        push: ReturnType<typeof vi.fn>;
        close: ReturnType<typeof vi.fn>;
        generator: ReturnType<typeof vi.fn>;
      }) {
        this.push = vi.fn((_payload: unknown) => {
          return true;
        });
        this.close = vi.fn();
        this.generator = vi.fn(() =>
          (async function* () {
            /* empty */
          })()
        );
        channelInstances.push(this as never);
        return this;
      });

      try {
      void agent.processMessage({
        chatId: 'oc_retry_hist',
        payload: 'please answer',
        messageId: 'om_real_user_hist',
      });

      // The replay ran and recovered…
      await vi.waitFor(() => {
        expect(createQueryStream).toHaveBeenCalledTimes(2);
      }, { timeout: 1000, interval: 20 });
      await vi.waitFor(() => {
        const call = localCallbacks.sendMessage.mock.calls.find(
          (c: unknown[]) => typeof c[1] === 'string' && (c[1] as string).includes('Recovered with context!')
        );
        expect(call).toBeDefined();
      }, { timeout: 1000, interval: 20 });

      // …and the re-injection fetch actually happened, with the re-stash logged.
      expect(getChatHistory.mock.calls.length).toBeGreaterThanOrEqual(2);
      const infoSpy = (agent as any).logger.info as ReturnType<typeof vi.fn>;
      const reinjectInfo = infoSpy.mock.calls.find(
        (c: unknown[]) => typeof c[1] === 'string' && (c[1] as string).includes('Re-injected chat history')
      );
      expect(reinjectInfo).toBeDefined();

      // The replay's pushed payload (second session's message) embeds the
      // re-injected history — the fresh session did NOT start blind. (The
      // mock supplies history on every fetch, so the broken session's payload
      // may carry its own first-message load too; the assertion that matters
      // is the REPLAY's payload includes it via the re-injection stash.)
      expect(channelInstances.length).toBe(2);
      const replayPushed = channelInstances[1].push.mock.calls.map((c: unknown[]) => JSON.stringify(c[0]));
      expect(replayPushed.some((p) => p.includes('what is the ETF flow?'))).toBe(true);
      } finally {
        // Restore the factory-level implementation (undefined when nothing
        // was set — restore that too; mockImplementation(undefined) is
        // rejected by typings, so cast through the generic mock shape).
        if (originalImpl) {
          MessageChannelCtor.mockImplementation(originalImpl);
        } else {
          (MessageChannelCtor as unknown as { mockImplementation: (i?: unknown) => unknown })
            .mockImplementation(undefined);
        }
      }
    });

    // Issue #4391 (part 3 review nit): the replayed message rendered TWO
    // history sections — the session-start persistedHistoryContext snapshot
    // ("Previous Session Context") AND the fresh re-injection stash ("Recent
    // Chat History"). Both come from the same getChatHistory source, and the
    // re-injection fetch happens strictly LATER, so it is a superset of the
    // session-start snapshot: keeping both only doubles the token cost. The
    // replay payload must carry the fresh section alone (the log-paths hint
    // from the persisted section stays — only the duplicated CONTENT drops).
    it('replay payload renders the fresh history once, not duplicated as both persisted and fresh sections', async () => {
      const localCallbacks = createMockCallbacks();
      // First fetch = the session-start snapshot (persisted history); every
      // later fetch (first-message load, re-injection) returns history that
      // strictly contains it plus turns logged since.
      const SESSION_START = '👤 [day 1] earlier turns';
      const FRESH = '👤 [day 1] earlier turns\n👤 [day 2] turns logged after session start';
      let fetchCount = 0;
      const getChatHistory = vi.fn(() => {
        fetchCount++;
        return Promise.resolve(fetchCount === 1 ? SESSION_START : FRESH);
      });
      localCallbacks.getChatHistory = getChatHistory;
      const agent = makeRetryAgent('oc_retry_dedup', localCallbacks);

      let queryCount = 0;
      const createQueryStream = vi.fn(() => {
        queryCount++;
        const recovered = queryCount >= 2;
        return {
          handle: { close: vi.fn(), cancel: vi.fn() },
          iterator: (async function* () {
            if (recovered) {
              yield { parsed: { type: 'text', content: 'Recovered once!' }, raw: {} };
            }
            yield {
              parsed: { type: 'result', content: '✅ Complete | Cost: $0.00 | Tokens: 0.5k' },
              raw: {},
            };
          })(),
        };
      });
      (agent as any).createQueryStream = createQueryStream;

      const channelInstances: Array<{ push: ReturnType<typeof vi.fn> }> = [];
      const coreModule = await import('@disclaude/core');
      const MessageChannelCtor = coreModule.MessageChannel as unknown as ReturnType<typeof vi.fn>;
      const originalImpl = MessageChannelCtor.getMockImplementation();
      MessageChannelCtor.mockImplementation(function (this: {
        push: ReturnType<typeof vi.fn>;
        close: ReturnType<typeof vi.fn>;
        generator: ReturnType<typeof vi.fn>;
      }) {
        this.push = vi.fn((_payload: unknown) => true);
        this.close = vi.fn();
        this.generator = vi.fn(() =>
          (async function* () {
            /* empty */
          })()
        );
        channelInstances.push(this as never);
        return this;
      });

      try {
        void agent.processMessage({
          chatId: 'oc_retry_dedup',
          payload: 'please answer',
          messageId: 'om_real_user_dedup',
        });

        await vi.waitFor(() => {
          expect(createQueryStream).toHaveBeenCalledTimes(2);
        }, { timeout: 1000, interval: 20 });
        await vi.waitFor(() => {
          const call = localCallbacks.sendMessage.mock.calls.find(
            (c: unknown[]) => typeof c[1] === 'string' && (c[1] as string).includes('Recovered once!')
          );
          expect(call).toBeDefined();
        }, { timeout: 1000, interval: 20 });

        // The replay payload embeds the fresh history…
        expect(channelInstances.length).toBe(2);
        const replayPushed = channelInstances[1].push.mock.calls
          .map((c: unknown[]) => JSON.stringify(c[0]))
          .join('\n');
        expect(replayPushed.includes('turns logged after session start')).toBe(true);
        // …exactly once: the day-1 turns appear in the fresh section only, not
        // a second time through the stale persisted section.
        expect(replayPushed.split('👤 [day 1]').length - 1).toBe(1);
      } finally {
        if (originalImpl) {
          MessageChannelCtor.mockImplementation(originalImpl);
        } else {
          (MessageChannelCtor as unknown as { mockImplementation: (i?: unknown) => unknown })
            .mockImplementation(undefined);
        }
      }
    });

    // Issue #4391 (§6 review follow-up): trigger-mode @mentions carry a
    // receive-time chatHistoryContext param (message-handler snapshot), and
    // processMessage prefers the param over the consume-once stash. If the
    // replay re-passes those params unchanged, the re-injection stash is
    // never consumed by the replayed message — and then leaks onto the NEXT
    // param-less message as a stray "Recent Chat History" section. When
    // re-injection succeeded, the replay must drop the stale param so the
    // fresh fetch wins; a failed fetch keeps the stale param (v1 behavior).
    it('replay with trigger-mode chatHistoryContext param → re-injection stash wins, no leak to later messages', async () => {
      const localCallbacks = createMockCallbacks();
      // Stale receive-time snapshot rides on the original params (trigger
      // mode); the re-injection fetch returns fresher history.
      const STALE_SNAPSHOT = '👤 [stale] old receive-time snapshot\n\n---\n\n';
      const FRESH_HISTORY = '👤 [fresh] turn logged after the snapshot\n\n---\n\n';
      const getChatHistory = vi.fn().mockResolvedValue(FRESH_HISTORY);
      localCallbacks.getChatHistory = getChatHistory;
      const agent = makeRetryAgent('oc_retry_param', localCallbacks);

      let queryCount = 0;
      const createQueryStream = vi.fn(() => {
        queryCount++;
        const recovered = queryCount >= 2;
        return {
          handle: { close: vi.fn(), cancel: vi.fn() },
          iterator: (async function* () {
            if (recovered) {
              yield { parsed: { type: 'text', content: 'Recovered fresh!' }, raw: {} };
            }
            yield {
              parsed: { type: 'result', content: '✅ Complete | Cost: $0.00 | Tokens: 0.5k' },
              raw: {},
            };
          })(),
        };
      });
      (agent as any).createQueryStream = createQueryStream;

      // Capture each session's pushed payloads (same MessageChannel hook as
      // the re-injection test above).
      const channelInstances: Array<{ push: ReturnType<typeof vi.fn> }> = [];
      const coreModule = await import('@disclaude/core');
      const MessageChannelCtor = coreModule.MessageChannel as unknown as ReturnType<typeof vi.fn>;
      const originalImpl = MessageChannelCtor.getMockImplementation();
      MessageChannelCtor.mockImplementation(function (this: {
        push: ReturnType<typeof vi.fn>;
        close: ReturnType<typeof vi.fn>;
        generator: ReturnType<typeof vi.fn>;
      }) {
        this.push = vi.fn((_payload: unknown) => true);
        this.close = vi.fn();
        this.generator = vi.fn(() =>
          (async function* () {
            /* empty */
          })()
        );
        channelInstances.push(this as never);
        return this;
      });

      try {
        // The original turn is a trigger-mode mention: params carry the
        // receive-time snapshot.
        void agent.processMessage({
          chatId: 'oc_retry_param',
          payload: 'please answer',
          messageId: 'om_real_user_param',
          chatHistoryContext: STALE_SNAPSHOT,
        });

        await vi.waitFor(() => {
          expect(createQueryStream).toHaveBeenCalledTimes(2);
        }, { timeout: 1000, interval: 20 });
        await vi.waitFor(() => {
          const call = localCallbacks.sendMessage.mock.calls.find(
            (c: unknown[]) => typeof c[1] === 'string' && (c[1] as string).includes('Recovered fresh!')
          );
          expect(call).toBeDefined();
        }, { timeout: 1000, interval: 20 });

        // The replay's payload carries the FRESH re-injected history, not the
        // stale receive-time snapshot the original params carried.
        expect(channelInstances.length).toBe(2);
        const replayPushed = channelInstances[1].push.mock.calls.map((c: unknown[]) =>
          JSON.stringify(c[0])
        );
        expect(replayPushed.some((p) => p.includes('turn logged after the snapshot'))).toBe(true);
        expect(replayPushed.some((p) => p.includes('old receive-time snapshot'))).toBe(false);

        // The stash was consumed by the replay — a later param-less message
        // must NOT receive a stray history section (consume-once respected).
        const consumed = (agent as any).historyManager.firstMessageHistoryContext;
        expect(consumed).toBeUndefined();

        void agent.processMessage({
          chatId: 'oc_retry_param',
          payload: 'follow-up without history param',
          messageId: 'om_real_user_param_2',
        });
        await vi.waitFor(() => {
          expect(createQueryStream).toHaveBeenCalledTimes(3);
        }, { timeout: 1000, interval: 20 });
        const thirdPushed = channelInstances[2].push.mock.calls.map((c: unknown[]) =>
          JSON.stringify(c[0])
        );
        expect(
          thirdPushed.some((p) => p.includes('turn logged after the snapshot'))
        ).toBe(false);
      } finally {
        // Restore the factory-level implementation (it may be undefined when
        // nothing was set — restore that too, mockImplementation(undefined)
        // is rejected by typings, so cast through the generic mock shape).
        if (originalImpl) {
          MessageChannelCtor.mockImplementation(originalImpl);
        } else {
          (MessageChannelCtor as unknown as { mockImplementation: (i?: unknown) => unknown })
            .mockImplementation(undefined);
        }
      }
    });
  });

  describe('Issue #4192 (L0): classify restart-triggering error', () => {
    it('should log the classified error category + transient flag when the loop ends on an error', async () => {
      const localCallbacks = createMockCallbacks();
      const agent = new ChatAgent({
        chatId: 'oc_classify_err',
        callbacks: localCallbacks,
        apiKey: 'key',
        model: 'model',
        apiProtocol: 'anthropic',
      });

      // Yield one message first (so messageCount > 0 ⇒ not a startup failure),
      // then throw a transient network error → reaches the restart-decision
      // path where the classification log fires.
      async function* yieldThenThrowIterator() {
        yield { parsed: { type: 'text', content: 'partial reply' }, raw: {} };
        const err = new Error('write ECONNRESET');
        (err as any).code = 'ECONNRESET';
        throw err;
      }

      (agent as any).createQueryStream = () => ({
        handle: { close: vi.fn(), cancel: vi.fn() },
        iterator: yieldThenThrowIterator(),
      });
      (agent as any).isAgentTeamsEnabled = () => false;

      void agent.processMessage({
        chatId: 'oc_classify_err',
        payload: 'hi',
        messageId: 'msg_1',
      });

      const warnSpy = (agent as any).logger.warn;
      await vi.waitFor(
        () => {
          const classifyCall = warnSpy.mock.calls.find(
            (call: unknown[]) =>
              typeof call[1] === 'string' && (call[1] as string).includes('classified error')
          );
          expect(classifyCall).toBeDefined();
          // Context object (1st arg) carries the classification verdict.
          expect((classifyCall![0] as Record<string, unknown>).errorCategory).toBe('NETWORK');
          expect((classifyCall![0] as Record<string, unknown>).transient).toBe(true);
        },
        { timeout: 1000, interval: 20 }
      );
    });

    it('Issue #4989: persistent runtime errors terminate without restart accounting or a reconnect notice', async () => {
      const localCallbacks = createMockCallbacks();
      const agent = new ChatAgent({
        chatId: 'oc_persistent_runtime_error',
        callbacks: localCallbacks,
        apiKey: 'key',
        model: 'model',
        apiProtocol: 'anthropic',
      });

      async function* yieldThenThrowIterator() {
        yield { parsed: { type: 'text', content: 'partial reply' }, raw: {} };
        throw new Error('invalid provider configuration');
      }

      const createQueryStream = vi.fn(() => ({
        handle: { close: vi.fn(), cancel: vi.fn() },
        iterator: yieldThenThrowIterator(),
      }));
      (agent as any).createQueryStream = createQueryStream;
      (agent as any).isAgentTeamsEnabled = () => false;

      void agent.processMessage({
        chatId: 'oc_persistent_runtime_error',
        payload: 'hi',
        messageId: 'msg_1',
      });

      await vi.waitFor(() => {
        const messages = localCallbacks.sendMessage.mock.calls.map((call: unknown[]) => String(call[1]));
        expect(messages.some((message: string) => message.includes('本次请求中断'))).toBe(true);
      });

      const { restartManager } = agent as any;
      expect(restartManager.shouldRestart).not.toHaveBeenCalled();
      expect(createQueryStream).toHaveBeenCalledTimes(1);
      const messages = localCallbacks.sendMessage.mock.calls.map((call: unknown[]) => String(call[1]));
      expect(messages.some((message: string) => message.includes('正在重新连接'))).toBe(false);
      expect(messages.some((message: string) => message.includes('会话已暂停'))).toBe(false);
      expect(agent.hasActiveSession()).toBe(false);
    });

    it('Issue #4258 (part 2 / ③): should record failure (not success) on an empty turn', async () => {
      const localCallbacks = createMockCallbacks();
      const agent = new ChatAgent({
        chatId: 'oc_empty_turn_failed',
        callbacks: localCallbacks,
        apiKey: 'key',
        model: 'model',
        apiProtocol: 'anthropic',
      });

      // Single empty turn: only the ✅ Complete result marker, no real reply,
      // no tool calls → userVisibleOutputCount stays 0 and the empty-turn
      // branch must mark the turn as failed.
      async function* emptyTurnIterator() {
        yield {
          parsed: { type: 'result', content: '✅ Complete | Cost: $0.00 | Tokens: 0.5k' },
          raw: {},
        };
      }

      (agent as any).createQueryStream = () => ({
        handle: { close: vi.fn(), cancel: vi.fn() },
        iterator: emptyTurnIterator(),
      });
      (agent as any).isAgentTeamsEnabled = () => false;

      void agent.processMessage({
        chatId: 'oc_empty_turn_failed',
        payload: 'hi',
        messageId: 'msg_1',
      });

      const rm = (agent as any).restartManager;
      // Acceptance criterion (③): recordSuccess is NOT called for a turn
      // classified as failed; recordFailure is called instead so a chronically
      // broken session can still trip the restart circuit (#4194).
      await vi.waitFor(() => {
        expect(rm.recordFailure).toHaveBeenCalledWith('oc_empty_turn_failed', 'empty-turn');
      }, { timeout: 1000, interval: 20 });
      expect(rm.recordSuccess).not.toHaveBeenCalled();
    });

    it.each(['claude', 'codex', 'dsh', 'pi'] as const)('fatal %s turns expose safe correlated diagnostics', async agentBackend => {
      const localCallbacks = createMockCallbacks();
      const agent = new ChatAgent({
        chatId: 'oc_turn_failed', agentBackend,
        callbacks: localCallbacks,
        apiKey: 'key',
        model: 'model',
        apiProtocol: 'anthropic',
      });

      async function* failedTurnIterator() {
        yield {
          parsed: { type: 'result', content: '', terminatedReason: 'turn_failed', sessionId: 'native-failed-session', terminationDetail: 'HTTP 429 rate limited; Bearer private-failure-secret' },
          raw: {},
        };
      }

      (agent as any).createQueryStream = () => ({
        handle: { close: vi.fn(), cancel: vi.fn() },
        iterator: failedTurnIterator(),
      });

      void agent.processMessage({
        chatId: 'oc_turn_failed',
        payload: 'run it',
        messageId: 'msg_failed',
      });

      await vi.waitFor(() => {
        expect(
          localCallbacks.sendMessage.mock.calls.some(
            (call: any[]) => typeof call[1] === 'string' && call[1].includes('执行失败')
          )
        ).toBe(true);
      }, { timeout: 1000, interval: 20 });

      const sentText = localCallbacks.sendMessage.mock.calls.map((call: any[]) => call[1]);
      const diagnostic = sentText.find((text: string) => text.includes('诊断 ID:'));
      expect(diagnostic).toContain('native-failed-session');
      expect(diagnostic).toContain('msg_failed');
      expect(diagnostic).toContain('oc_turn_failed');
      expect(diagnostic).toContain('UTC:');
      expect(diagnostic).toContain('HTTP 429 rate limited');
      expect(diagnostic).not.toContain('private-failure-secret');
      expect(diagnostic).toContain(agentBackend);
      await expect(agent.turnCompleteFor('msg_failed')).rejects.not.toThrow('private-failure-secret');
      expect(sentText).not.toContain('✅ Complete');
      expect((agent as any).restartManager.recordFailure).toHaveBeenCalledWith(
        'oc_turn_failed',
        'turn_failed'
      );
      expect((agent as any).restartManager.recordSuccess).not.toHaveBeenCalled();
    });

    it.each([true, false])('separates failed input delivery from execution and prevents replay (native completed=%s)', async nativeCompleted => {
      const localCallbacks = { ...createMockCallbacks(), onTurnResult: vi.fn().mockResolvedValue(undefined) };
      const agent = new ChatAgent({ chatId: 'input-failure', agentBackend: 'codex', callbacks: localCallbacks, apiKey: 'test', model: 'test' });
      (agent as any).isAgentTeamsEnabled = () => false;
      let emit!: () => void;
      vi.spyOn((agent as any).emptyTurnRetryPolicy, 'markRetried');
      const query = vi.fn(() => ({ handle: { close: vi.fn(), cancel: vi.fn() }, iterator: (async function* () {
        await new Promise<void>(resolve => { emit = resolve; });
        if (nativeCompleted) {
          yield { parsed: { type: 'tool_use', content: 'write-once' }, raw: {} };
          yield { parsed: { type: 'tool_result', content: 'saved' }, raw: {} };
          yield { parsed: { type: 'text', content: '报告已经发送。', metadata: { phase: 'final_answer' } }, raw: {} };
        }
        yield { parsed: { type: 'result', content: '', terminatedReason: 'turn_failed',
          terminationDetail: 'Async question was not delivered', metadata: { inputDeliveryFailure: { nativeCompleted } } }, raw: {} };
      })() }));
      (agent as any).createQueryStream = query;
      try {
        await agent.processMessage({ chatId: 'input-failure', payload: 'Produce report', messageId: 'original-input', chatType: 'group', threadRootId: 'original-topic' });
        const outcome = nativeCompleted
          ? expect(agent.turnCompleteFor('original-input')).resolves.toBeUndefined()
          : expect(agent.turnCompleteFor('original-input')).rejects.toMatchObject({ name: 'ProviderTurnFailedError' });
        emit(); await outcome;
        const sent = localCallbacks.sendMessage.mock.calls.map(call => call[1]);
        const notices = sent.filter(text => text.includes('异步提问未能确认送达'));
        expect(notices).toHaveLength(1);
        expect(notices[0]).toContain('交互尚未完成'); expect(notices[0]).toContain('不会自动重放');
        expect(notices[0]).toContain('input-delivery-failed');
        expect(notices[0]).toContain('Async question was not delivered');
        expect(notices[0].includes('模型已结束本轮执行')).toBe(nativeCompleted);
        expect(notices[0]).not.toMatch(/未生成可交付结果|凭据|超时配置/);
        if (nativeCompleted) {
          expect(sent).toContain('报告已经发送。');
          // #5526: local card failure must not rewrite the native terminal state.
          expect(notices[0]).toContain('已送达的产出仍然有效');
          expect(localCallbacks.onTurnResult).toHaveBeenCalledWith(expect.objectContaining({ success: true, text: expect.stringContaining('报告已经发送。') }));
        } else {
          expect(localCallbacks.onTurnResult).toHaveBeenCalledWith(expect.objectContaining({ success: false }));
        }
        expect(sent.join('\n')).not.toContain('中断前的部分回复');
        expect(sent.join('\n')).not.toContain('会话可能已失效');
        expect(query).toHaveBeenCalledOnce();
        expect((agent as any).emptyTurnRetryPolicy.markRetried).not.toHaveBeenCalled();
        expect((agent as any).restartManager.recordSuccess).not.toHaveBeenCalled();
        expect((agent as any).restartManager.recordFailure).toHaveBeenCalledExactlyOnceWith('input-failure', 'input-delivery');
        for (const call of localCallbacks.sendMessage.mock.calls.filter(call => call[1] === '报告已经发送。' || call[1].includes('异步提问未能确认送达'))) { expect(call[2]).toBe('original-topic'); }
      } finally { emit?.(); agent.reset(); ChatAgent.prototype.dispose.call(agent); }
    });

    it('keeps a completed turn successful when the provider tags only the card delivery as failed (#5526, /api/push-initialized #5430)', async () => {
      const localCallbacks = { ...createMockCallbacks(), onTurnResult: vi.fn().mockResolvedValue(undefined) };
      const agent = new ChatAgent({ chatId: 'push-input-failure', agentBackend: 'codex', callbacks: localCallbacks, apiKey: 'test', model: 'test' });
      (agent as any).isAgentTeamsEnabled = () => false;
      vi.spyOn((agent as any).emptyTurnRetryPolicy, 'markRetried');
      let emit!: () => void;
      const anchorReason = 'Async question was not delivered: the channel could not confirm card delivery. '
        + 'Input card could not be delivered: {"channel":"feishu","operation":"public-card","stage":"send","outcome":"rejected","apiCode":230001}';
      const query = vi.fn(() => ({ handle: { close: vi.fn(), cancel: vi.fn() }, iterator: (async function* () {
        await new Promise<void>(resolve => { emit = resolve; });
        yield { parsed: { type: 'tool_use', content: 'write-once' }, raw: {} };
        yield { parsed: { type: 'tool_result', content: 'saved' }, raw: {} };
        yield { parsed: { type: 'text', content: '报告已生成（13 页）。', metadata: { phase: 'final_answer' } }, raw: {} };
        // Provider-level #5526 fix: completed turn carries the local failure as
        // metadata — no terminatedReason rewrite (push-init anchor is synthetic).
        yield { parsed: { type: 'result', content: '✅ Complete',
          metadata: { inputDeliveryFailure: { nativeCompleted: true, reason: anchorReason } } }, raw: {} };
      })() }));
      (agent as any).createQueryStream = query;
      try {
        await agent.processMessage({ chatId: 'push-input-failure', payload: 'Produce report', messageId: 'push_5430-init', chatType: 'group', threadRootId: 'push-topic' });
        const outcome = expect(agent.turnCompleteFor('push_5430-init')).resolves.toBeUndefined();
        emit(); await outcome;
        const sent = localCallbacks.sendMessage.mock.calls.map(call => call[1]);
        const notices = sent.filter(text => text.includes('异步提问未能确认送达'));
        expect(notices).toHaveLength(1);
        expect(notices[0]).toContain('已送达的产出仍然有效');
        expect(notices[0]).toContain('input-delivery-failed');
        expect(notices[0]).toContain('apiCode":230001');
        expect(sent).toContain('报告已生成（13 页）。');
        expect(sent.join('\n')).not.toContain('本轮失败');
        expect(localCallbacks.onTurnResult).toHaveBeenCalledWith(expect.objectContaining({ success: true, text: expect.stringContaining('13 页') }));
        expect((agent as any).restartManager.recordFailure).toHaveBeenCalledExactlyOnceWith('push-input-failure', 'input-delivery');
        expect((agent as any).emptyTurnRetryPolicy.markRetried).not.toHaveBeenCalled();
        expect(query).toHaveBeenCalledOnce();
      } finally { emit?.(); agent.reset(); ChatAgent.prototype.dispose.call(agent); }
    });

    it('gives output-limit turn failures a progress-aware receipt instead of service advice (#5452)', async () => {
      const localCallbacks = createMockCallbacks();
      const agent = new ChatAgent({
        chatId: 'oc_output_limit', agentBackend: 'codex',
        callbacks: localCallbacks,
        apiKey: 'key',
        model: 'model',
        apiProtocol: 'anthropic',
      });

      async function* outputLimitIterator() {
        // Real in-turn progress: one tool round already narrated and executed.
        yield { parsed: { type: 'text', content: '已修改下载策略，接下来运行离线验证。' }, raw: {} };
        yield { parsed: { type: 'tool_use', content: 'private-tool-command' }, raw: {} };
        yield {
          parsed: {
            type: 'result', content: '', sessionId: 'output-limit-session',
            terminatedReason: 'turn_failed',
            terminationDetail: 'codex app-server turn failed (output limit): Incomplete response returned, reason: max_output_tokens; {"threadId":"ol-thread","turnId":"ol-turn"}',
            metadata: {
              outputLimit: { lastTool: { kind: 'commandExecution', status: 'incomplete', inputLength: 353433 } },
            },
          },
          raw: {},
        };
      }

      (agent as any).createQueryStream = () => ({
        handle: { close: vi.fn(), cancel: vi.fn() },
        iterator: outputLimitIterator(),
      });

      void agent.processMessage({
        chatId: 'oc_output_limit',
        payload: 'refine the scheduled task',
        messageId: 'msg_output_limit',
      });

      await vi.waitFor(() => {
        expect(
          localCallbacks.sendMessage.mock.calls.some(
            (call: any[]) => typeof call[1] === 'string' && call[1].includes('输出生成上限')
          )
        ).toBe(true);
      }, { timeout: 1000, interval: 20 });

      const receipt = localCallbacks.sendMessage.mock.calls
        .map((call: any[]) => call[1])
        .find((text: string) => text.includes('输出生成上限'));
      // Names the actual failure class, not a service/credential/timeout guess.
      expect(receipt).toContain('max_output_tokens');
      expect(receipt).not.toContain('凭据');
      expect(receipt).not.toContain('超时配置');
      // Separates what already happened from the missing final answer.
      expect(receipt).toContain('1 次工具调用');
      expect(receipt).toContain('commandExecution');
      expect(receipt).toContain('incomplete');
      expect(receipt).toContain('353433');
      expect(receipt).toContain('不会自动重放');
      expect(receipt).toContain('尚未经过最终验证');
      // Same-session continuation, no whole-task replay.
      expect(receipt).toContain('沿用原会话上下文');
      // Bounded telemetry only: the swollen tool TEXT never reaches the user.
      expect(receipt).not.toContain('private-tool-command');
      expect((agent as any).restartManager.recordFailure).toHaveBeenCalledWith(
        'oc_output_limit',
        'output-limit'
      );
      expect((agent as any).restartManager.recordSuccess).not.toHaveBeenCalled();
      const sentText = localCallbacks.sendMessage.mock.calls.map((call: any[]) => call[1]);
      expect(sentText).not.toContain('✅ Complete');
    });

    it.each(['om_schedule_start', null])('freezes an explicit scheduler reply anchor instead of reusing the previous thread (%s)', async replyRootId => {
      const callbacks = createMockCallbacks();
      const agent = new ChatAgent({ chatId: 'scheduled-chat', callbacks, apiKey: 'key', model: 'model', apiProtocol: 'anthropic' });
      (agent as any).createQueryStream = () => ({ handle: { close: vi.fn(), cancel: vi.fn() }, iterator: (async function* () {
        yield { parsed: { type: 'text', content: 'owned scheduled reply' }, raw: {} };
        yield { parsed: { type: 'result', content: '' }, raw: {} };
      })() });
      try {
        await agent.processMessage({ chatId: 'scheduled-chat', payload: 'scheduled work', messageId: 'sched-internal', replyRootId });
        await vi.waitFor(() => expect(callbacks.sendMessage).toHaveBeenCalledWith('scheduled-chat', 'owned scheduled reply', replyRootId ?? undefined));
        expect(callbacks.sendMessage.mock.calls.every(call => call[2] !== 'sched-internal')).toBe(true);
      } finally {await agent.shutdown();}
    });

    it('Issue #4260 (test 1): a system→result-only stream is marked failed, not silent success', async () => {
      // #4194's exact reported scenario is a stream that emits a `system` SDK
      // message (the GLM / Agent Teams flood, rendered by the adapter as an
      // empty-content text event) and then a bare `result` marker — no assistant
      // content, no tool calls. #4289 locked the *detection* for this shape
      // (the empty-content system event does not count as user-visible output,
      // so the empty-turn diagnostic notice fires). #4290 locked the corrective
      // *action* for a result-only stream (recordFailure instead of
      // recordSuccess). This test (#4260 test 1) closes the gap between them:
      // for the system→result shape specifically, the turn must be recorded as
      // a FAILURE so a chronically-broken session can still trip the restart
      // circuit — it must NOT silently recordSuccess and report only ✅ Complete.
      // True regression: fails if the empty-content `text` event ever started
      // counting as user-visible output (count → 1 → isEmptyTurn false →
      // recordSuccess called, recordFailure NOT called), regressing #4194/#4258.
      const localCallbacks = createMockCallbacks();
      const agent = new ChatAgent({
        chatId: 'oc_empty_turn_system_failed',
        callbacks: localCallbacks,
        apiKey: 'key',
        model: 'model',
        apiProtocol: 'anthropic',
      });

      async function* systemResultIterator() {
        // Adapter rendering of an unhandled system subtype (e.g. task_started):
        // { type: 'text', content: '', role: 'system', metadata: { systemSubtype } }
        // (see message-adapter.ts `case 'system'`, locked by message-adapter.test.ts "D1").
        yield {
          parsed: { type: 'text', content: '', role: 'system', metadata: { systemSubtype: 'task_started' } },
          raw: {},
        };
        // result marker only — no assistant text, no tool_use → empty turn.
        yield {
          parsed: { type: 'result', content: '✅ Complete | Cost: $0.00 | Tokens: 0.5k' },
          raw: {},
        };
      }

      (agent as any).createQueryStream = () => ({
        handle: { close: vi.fn(), cancel: vi.fn() },
        iterator: systemResultIterator(),
      });
      (agent as any).isAgentTeamsEnabled = () => false;

      void agent.processMessage({
        chatId: 'oc_empty_turn_system_failed',
        payload: 'hi',
        messageId: 'msg_1',
      });

      const rm = (agent as any).restartManager;
      // #4258 (part 2 / ③): an empty turn — even one preceded by an empty-content
      // system flood event — is a failure, not a success.
      await vi.waitFor(() => {
        expect(rm.recordFailure).toHaveBeenCalledWith('oc_empty_turn_system_failed', 'empty-turn');
      }, { timeout: 1000, interval: 20 });
      expect(rm.recordSuccess).not.toHaveBeenCalled();
    });

  });

  describe('Issue #4399: streaming-card dispatch (supportsStreaming)', () => {
    // A ChannelCapabilities with streaming on/off. Other fields are populated
    // so message-building never sees an undefined capability during the turn.
    const caps = (supportsStreaming: boolean) => ({
      supportsCard: true,
      supportsThread: true,
      supportsFile: true,
      supportsMarkdown: true,
      supportsMention: true,
      supportsUpdate: supportsStreaming,
      supportsStreaming,
    });

    it('streams assistant text via startStreaming/streamText/finalizeStreaming when the channel supports it', async () => {
      const localCallbacks = {
        ...createMockCallbacks(),
        getCapabilities: vi.fn(() => caps(true)),
        startStreaming: vi.fn(() => Promise.resolve('card-42')),
        streamText: vi.fn(() => Promise.resolve()),
        finalizeStreaming: vi.fn(() => Promise.resolve()),
      };
      const agent = new ChatAgent({
        chatId: 'oc_stream',
        callbacks: localCallbacks,
        apiKey: 'key',
        model: 'model',
        apiProtocol: 'anthropic',
      });

      async function* replyIterator() {
        yield { parsed: { type: 'text', role: 'assistant', content: 'Hello' }, raw: {} };
        yield { parsed: { type: 'text', role: 'assistant', content: 'world' }, raw: {} };
        yield { parsed: { type: 'result', content: '✅ Complete | Cost: $0.01 | Tokens: 10' }, raw: {} };
      }

      (agent as any).createQueryStream = () => ({
        handle: { close: vi.fn(), cancel: vi.fn() },
        iterator: replyIterator(),
      });
      (agent as any).isAgentTeamsEnabled = () => false;

      void agent.processMessage({ chatId: 'oc_stream', payload: 'hi', messageId: 'msg_1', chatType: 'p2p' });

      // The streaming callbacks fire once the turn flows.
      await vi.waitFor(() => {
        expect(localCallbacks.finalizeStreaming).toHaveBeenCalledWith('card-42');
      }, { timeout: 1000, interval: 20 });

      // startStreaming called once for the turn (chatId + thread root).
      expect(localCallbacks.startStreaming).toHaveBeenCalledTimes(1);
      expect(localCallbacks.startStreaming).toHaveBeenCalledWith('oc_stream', expect.anything());
      // streamText PATCHed the card (leading chunk + final flush).
      expect(localCallbacks.streamText).toHaveBeenCalledWith('card-42', 'Hello');
      // The reply text was routed through the streaming card, NOT sendMessage.
      const sentTexts = localCallbacks.sendMessage.mock.calls
        .map((c: any[]) => c[1])
        .filter((s: unknown): s is string => typeof s === 'string');
      expect(sentTexts).not.toContain('Hello');
      expect(sentTexts).not.toContain('world');
      // Completion feedback must not create a standalone message.
      expect(sentTexts.some((s) => s.startsWith('✅ Complete'))).toBe(false);
    });

    it('degrades to sendMessage (streaming callbacks unused) when supportsStreaming is false', async () => {
      const localCallbacks = {
        ...createMockCallbacks(),
        getCapabilities: vi.fn(() => caps(false)),
        // Provided to prove their presence alone does NOT activate streaming.
        startStreaming: vi.fn(() => Promise.resolve('card-x')),
        streamText: vi.fn(() => Promise.resolve()),
        finalizeStreaming: vi.fn(() => Promise.resolve()),
      };
      const agent = new ChatAgent({
        chatId: 'oc_nostream',
        callbacks: localCallbacks,
        apiKey: 'key',
        model: 'model',
        apiProtocol: 'anthropic',
      });

      async function* noStreamIterator() {
        yield { parsed: { type: 'text', role: 'assistant', content: 'Hi there' }, raw: {} };
        yield { parsed: { type: 'result', content: '✅ Complete | Cost: $0.01 | Tokens: 5' }, raw: {} };
      }

      (agent as any).createQueryStream = () => ({
        handle: { close: vi.fn(), cancel: vi.fn() },
        iterator: noStreamIterator(),
      });
      (agent as any).isAgentTeamsEnabled = () => false;

      void agent.processMessage({ chatId: 'oc_nostream', payload: 'hi', messageId: 'msg_1' });
      await vi.waitFor(() => {
        expect(localCallbacks.sendMessage.mock.calls.some(
          (c: any[]) => c[1] === 'Hi there'
        )).toBe(true);
      }, { timeout: 1000, interval: 20 });

      // Default-off: streaming callbacks never used even though they are present.
      expect(localCallbacks.startStreaming).not.toHaveBeenCalled();
      expect(localCallbacks.streamText).not.toHaveBeenCalled();
      expect(localCallbacks.finalizeStreaming).not.toHaveBeenCalled();
    });

    it('records terminal delivery failure when card flush and fallback both fail', async () => {
      const localCallbacks = {
        ...createMockCallbacks(),
        getCapabilities: vi.fn(() => caps(true)),
        startStreaming: vi.fn(() => Promise.resolve('card-failed')),
        streamText: vi.fn(() => Promise.reject(new Error('patch failed'))),
        finalizeStreaming: vi.fn(() => Promise.resolve()),
        sendMessage: vi.fn(() => Promise.reject(new Error('fallback failed'))),
      };
      const agent = new ChatAgent({
        chatId: 'oc_stream_failed',
        callbacks: localCallbacks,
        apiKey: 'key',
        model: 'model',
        apiProtocol: 'anthropic',
      });

      (agent as any).createQueryStream = () => ({
        handle: { close: vi.fn(), cancel: vi.fn() },
        iterator: (async function* () {
          yield { parsed: { type: 'text', role: 'assistant', content: 'Answer' }, raw: {} };
          yield { parsed: { type: 'result', content: '✅ Complete' }, raw: {} };
        })(),
      });
      (agent as any).isAgentTeamsEnabled = () => false;

      void agent.processMessage({
        chatId: 'oc_stream_failed',
        payload: 'hi',
        messageId: 'msg_failed',
        chatType: 'p2p',
      });

      await vi.waitFor(() => {
        expect((agent as any).logger.error).toHaveBeenCalledWith(
          expect.objectContaining({ chatId: 'oc_stream_failed', turnMessageId: 'msg_failed' }),
          'Streaming terminal delivery failed after fallback'
        );
      });
    });
  });

  // Issue #4510 (part 2, 2026-08-16 revision): the p2p-first gray rollout is
  // built-in, not a config scope — streaming cards are only constructed for
  // single chats; group/topic turns always keep the per-chunk sendMessage
  // path bit-identically, regardless of how the channel advertises
  // supportsStreaming.
  describe('Issue #4510: p2p-only streaming (built-in chat-type gate)', () => {
    const capsStreaming = (supportsStreaming: boolean) => ({
      supportsCard: true,
      supportsThread: true,
      supportsFile: true,
      supportsMarkdown: true,
      supportsMention: true,
      supportsUpdate: true,
      supportsStreaming,
    });

    async function runTurn(chatType: string | undefined, supportsStreaming: boolean) {
      const localCallbacks = {
        ...createMockCallbacks(),
        getCapabilities: vi.fn(() => capsStreaming(supportsStreaming)),
        startStreaming: vi.fn(() => Promise.resolve('card-99')),
        streamText: vi.fn(() => Promise.resolve()),
        finalizeStreaming: vi.fn(() => Promise.resolve()),
      };
      const agent = new ChatAgent({
        chatId: 'oc_scope',
        callbacks: localCallbacks,
        apiKey: 'key',
        model: 'model',
        apiProtocol: 'anthropic',
      });

      async function* scopedIterator() {
        yield { parsed: { type: 'text', role: 'assistant', content: 'Chunk' }, raw: {} };
        yield { parsed: { type: 'result', content: '✅ Complete | Cost: $0.01 | Tokens: 3' }, raw: {} };
      }

      (agent as any).createQueryStream = () => ({
        handle: { close: vi.fn(), cancel: vi.fn() },
        iterator: scopedIterator(),
      });
      (agent as any).isAgentTeamsEnabled = () => false;

      void agent.processMessage({ chatId: 'oc_scope', payload: 'hi', messageId: 'msg_1', chatType });
      await vi.waitFor(() => {
        expect(localCallbacks.onDone).toHaveBeenCalled();
      }, { timeout: 1000, interval: 20 });
      return localCallbacks;
    }

    it('streams for a p2p chat when the flag is on', async () => {
      const cb = await runTurn('p2p', true);
      expect(cb.startStreaming).toHaveBeenCalledTimes(1);
      expect(cb.finalizeStreaming).toHaveBeenCalledWith('card-99');
      expect(cb.sendMessage.mock.calls.some((c: any[]) => c[1] === 'Chunk')).toBe(false);
    });

    it('falls back to sendMessage for a group chat even when the flag is on (built-in p2p narrowing)', async () => {
      const cb = await runTurn('group', true);
      expect(cb.startStreaming).not.toHaveBeenCalled();
      expect(cb.streamText).not.toHaveBeenCalled();
      expect(cb.finalizeStreaming).not.toHaveBeenCalled();
      expect(cb.sendMessage.mock.calls.some((c: any[]) => c[1] === 'Chunk')).toBe(true);
    });

    it('falls back to sendMessage for a topic chat even when the flag is on (thread groups stay non-streaming)', async () => {
      const cb = await runTurn('topic', true);
      expect(cb.startStreaming).not.toHaveBeenCalled();
      expect(cb.finalizeStreaming).not.toHaveBeenCalled();
      expect(cb.sendMessage.mock.calls.some((c: any[]) => c[1] === 'Chunk')).toBe(true);
    });

    it('does not stream for a p2p chat when the flag is off (default-off unchanged)', async () => {
      const cb = await runTurn('p2p', false);
      expect(cb.startStreaming).not.toHaveBeenCalled();
      expect(cb.sendMessage.mock.calls.some((c: any[]) => c[1] === 'Chunk')).toBe(true);
    });

    // Issue #4510 acceptance #5: the full 3 chatType × 2 flag matrix. The two
    // flag-off cells below are logically short-circuited before the chatType
    // check (supportsStreaming=false → no driver), but pin them so the matrix
    // is explicitly covered against future gate reordering.
    it.each([
      ['group', 'group chat'],
      ['topic', 'topic chat'],
    ])('does not stream for a %s when the flag is off', async (chatType) => {
      const cb = await runTurn(chatType, false);
      expect(cb.startStreaming).not.toHaveBeenCalled();
      expect(cb.streamText).not.toHaveBeenCalled();
      expect(cb.finalizeStreaming).not.toHaveBeenCalled();
      expect(cb.sendMessage.mock.calls.some((c: any[]) => c[1] === 'Chunk')).toBe(true);
    });

    it('degrades to sendMessage when the flag is on and chatType is unknown (fail-safe)', async () => {
      const cb = await runTurn(undefined, true);
      expect(cb.startStreaming).not.toHaveBeenCalled();
      expect(cb.sendMessage.mock.calls.some((c: any[]) => c[1] === 'Chunk')).toBe(true);
    });
  });
});

  // Issue #4649 (review ③): the turn-completion promise was a single slot
  // written at PUSH time. A message queued behind a running turn overwrote
  // the slot, so (a) the in-flight turn's await was rejected as "superseded"
  // even though that turn was alive and would finish on its own (review ①
  // shape), and (b) the in-flight turn's result then resolved the QUEUED
  // message's promise — a fake "completed" recorded by the scheduler while
  // the queued turn had not started, its later death leaving nothing to
  // reject (the 38-day incident shape, preserved for queued messages —
  // review ③). These tests pin the per-message registry that replaces it.
  describe('Issue #4649 review ③: per-message turn completions', () => {
    /** 'pending' unless the promise has already settled (sync race — returns a Promise, never awaits). */
    function settlementOf(p: Promise<void>): Promise<'pending' | 'settled'> {
      return Promise.race([
        p.then(
          () => 'settled' as const,
          () => 'settled' as const,
        ),
        Promise.resolve('pending' as const),
      ]);
    }

    function makeAgent() {
      const localCallbacks = createMockCallbacks();
      const agent = new ChatAgent({
        chatId: 'oc_queue',
        callbacks: localCallbacks,
        apiKey: 'key',
        model: 'model',
        apiProtocol: 'anthropic',
      });
      (agent as any).isAgentTeamsEnabled = () => false;
      return { agent, localCallbacks };
    }

    it('settles the completion named by the ended turn, not the oldest pending entry', async () => {
      const { agent } = makeAgent();
      (agent as any).createTurnCompletion('msg_1');
      (agent as any).createTurnCompletion('msg_2');

      (agent as any).resolveTurn('msg_2');

      expect(await settlementOf(agent.turnCompleteFor('msg_1')!)).toBe('pending');
      await agent.turnCompleteFor('msg_2')!;
    });

    it('a queued message is NOT resolved by the previous turn\'s result — each message gets its own turn outcome', async () => {
      const { agent } = makeAgent();

      let releaseSecondTurn!: () => void;
      const secondTurnGate = new Promise<void>((resolve) => {
        releaseSecondTurn = resolve;
      });
      async function* twoGatedTurnsIterator() {
        yield { parsed: { type: 'text', role: 'assistant', content: 'turn 1 work' }, raw: {} };
        yield { parsed: { type: 'result', content: '✅ Complete | Cost: $0.01 | Tokens: 0.5k' }, raw: {} };
        await secondTurnGate; // park between turn 1's result and turn 2's events
        yield { parsed: { type: 'text', role: 'assistant', content: 'turn 2 work' }, raw: {} };
        yield { parsed: { type: 'result', content: '✅ Complete | Cost: $0.01 | Tokens: 0.5k' }, raw: {} };
      }
      (agent as any).createQueryStream = () => ({
        handle: { close: vi.fn(), cancel: vi.fn() },
        iterator: twoGatedTurnsIterator(),
      });

      // msg_1's turn is in flight; msg_2 (the scheduled one, say) queues
      // behind it on the same channel. Deterministic order: both
      // processMessage calls run synchronously to their first await, then
      // resume in FIFO microtask order, so msg_1 pushes first.
      await Promise.all([
        agent.processMessage({ chatId: 'oc_queue', payload: 'first', messageId: 'msg_1' }),
        agent.processMessage({ chatId: 'oc_queue', payload: 'second', messageId: 'msg_2' }),
      ]);

      const t1 = agent.turnCompleteFor('msg_1');
      const t2 = agent.turnCompleteFor('msg_2');
      expect(t1).toBeDefined();
      expect(t2).toBeDefined();

      // Turn 1's result settles ONLY msg_1's promise. Pre-fix (single slot):
      // it resolved msg_2's promise — the scheduler logged "completed" while
      // msg_2's turn had not started.
      await t1!;
      expect(await settlementOf(t2!)).toBe('pending');

      // Corollary (review ①): the queued push did not reject msg_1's promise
      // either — no fake "Turn superseded" for a turn that is alive and
      // finishing on its own. (t1 resolved above, it did not reject.)
      releaseSecondTurn();
      await t2!;
    });

    it('a queued message\'s turn death is visible: session death rejects its completion promise', async () => {
      // The other half of the incident shape: msg_2's queued turn dies with
      // the session. Pre-fix, the slot was already cleared by turn 1's
      // result, so the death was invisible (and the scheduler had already
      // recorded "completed"). Now the rejection is observable.
      const { agent } = makeAgent();

      async function* resultThenThrowIterator() {
        yield { parsed: { type: 'text', role: 'assistant', content: 'turn 1 work' }, raw: {} };
        yield { parsed: { type: 'result', content: '✅ Complete | Cost: $0.01 | Tokens: 0.5k' }, raw: {} };
        throw new Error('Iterator died mid-session');
      }
      (agent as any).createQueryStream = () => ({
        handle: { close: vi.fn(), cancel: vi.fn() },
        iterator: resultThenThrowIterator(),
      });

      await Promise.all([
        agent.processMessage({ chatId: 'oc_queue', payload: 'first', messageId: 'msg_1' }),
        agent.processMessage({ chatId: 'oc_queue', payload: 'second', messageId: 'msg_2' }),
      ]);

      const t1 = agent.turnCompleteFor('msg_1')!;
      const t2 = agent.turnCompleteFor('msg_2')!;

      await t1; // turn 1 completed normally
      await expect(t2).rejects.toThrow('Iterator died mid-session');
    });

    it('a message whose channel push is rejected gets its OWN rejection — live turns\' awaiters are untouched', async () => {
      // Channel closed at push: pre-fix this called rejectTurn() on the
      // single slot, and post-③ rejectTurn() settles ALL entries — the push
      // site must settle only the refused message's entry so an unrelated
      // in-flight turn's awaiter is not dragged into the failure.
      const { agent } = makeAgent();

      let releaseTurn!: () => void;
      const turnGate = new Promise<void>((resolve) => {
        releaseTurn = resolve;
      });
      async function* gatedTurnIterator() {
        await turnGate;
        yield { parsed: { type: 'text', role: 'assistant', content: 'work' }, raw: {} };
        yield { parsed: { type: 'result', content: '✅ Complete | Cost: $0.01 | Tokens: 0.5k' }, raw: {} };
      }
      (agent as any).createQueryStream = () => ({
        handle: { close: vi.fn(), cancel: vi.fn() },
        iterator: gatedTurnIterator(),
      });

      // msg_1 accepted, its turn parks on the gate.
      await agent.processMessage({ chatId: 'oc_queue', payload: 'first', messageId: 'msg_1' });
      const t1 = agent.turnCompleteFor('msg_1')!;

      // msg_2: close the channel so its push is refused.
      (agent as any).channel = { push: () => false, close: vi.fn(), generator: vi.fn() };
      await agent.processMessage({ chatId: 'oc_queue', payload: 'second', messageId: 'msg_2' });

      await expect(agent.turnCompleteFor('msg_2')!).rejects.toThrow('Channel closed');
      expect(await settlementOf(t1)).toBe('pending'); // msg_1's turn unaffected

      releaseTurn();
      await t1; // still resolves with its own turn's outcome
    });

    it('turnCompleteFor: unknown messageId → undefined (never-started is distinguishable from finished)', async () => {
      // The contract turn ⑤ builds on: the handler treats undefined as a
      // FAILURE (message never entered a turn), so it must never be returned
      // for a message whose turn merely already finished.
      const { agent } = makeAgent();

      async function* oneTurnIterator() {
        yield { parsed: { type: 'text', role: 'assistant', content: 'work' }, raw: {} };
        yield { parsed: { type: 'result', content: '✅ Complete | Cost: $0.01 | Tokens: 0.5k' }, raw: {} };
      }
      (agent as any).createQueryStream = () => ({
        handle: { close: vi.fn(), cancel: vi.fn() },
        iterator: oneTurnIterator(),
      });

      expect(agent.turnCompleteFor('never_pushed')).toBeUndefined();

      await agent.processMessage({ chatId: 'oc_queue', payload: 'hello', messageId: 'msg_1' });
      await agent.turnCompleteFor('msg_1')!; // settles with the turn
      // Still retrievable AFTER settling — a caller grabbing it right after
      // processMessage() resolves can never miss it (pre-fix the slot was
      // cleared, making "finished" indistinguishable from "never started").
      expect(agent.turnCompleteFor('msg_1')).toBeDefined();
    });
  });


describe('Issue #4907: completion feedback belongs to delivered output', () => {
  async function runDelivery(opts: {
    streaming?: boolean; receipt?: string; failSend?: boolean; chatType?: 'p2p' | 'group' | 'topic';
    failFinalize?: boolean; failedTurn?: boolean; errorEvent?: boolean; statusOnly?: boolean;
  } = {}) {
    const callbacks = {
      ...createMockCallbacks(),
      sendMessage: opts.failSend ? vi.fn().mockRejectedValue(new Error('send failed'))
        : vi.fn().mockResolvedValue(opts.receipt),
      addReaction: vi.fn().mockResolvedValue(true),
      getCapabilities: vi.fn(() => ({ supportsStreaming: !!opts.streaming, supportsCard: true, supportsThread: true, supportsFile: true, supportsMarkdown: true, supportsMention: true, supportsUpdate: true })),
      startStreaming: vi.fn().mockResolvedValue('card-handle'),
      streamText: vi.fn().mockResolvedValue(undefined),
      finalizeStreaming: opts.failFinalize ? vi.fn().mockRejectedValue(new Error('freeze failed'))
        : vi.fn().mockResolvedValue('om-streamed-reply'),
    };
    const agent = new ChatAgent({ chatId: 'oc_delivery', callbacks, apiKey: 'key', model: 'model', apiProtocol: 'anthropic' });
    async function* events() {
      yield { parsed: { type: opts.statusOnly ? 'status' : 'text', content: 'final answer' }, raw: {} };
      if (opts.errorEvent) { yield { parsed: { type: 'error', content: 'upstream error' }, raw: {} }; }
      yield { parsed: { type: 'result', content: '✅ Complete', ...(opts.failedTurn ? { terminatedReason: 'turn_failed' } : {}) }, raw: {} };
    }
    (agent as any).createQueryStream = () => ({ handle: { close: vi.fn(), cancel: vi.fn() }, iterator: events() });
    (agent as any).isAgentTeamsEnabled = () => false;
    await agent.processMessage({ chatId: 'oc_delivery', payload: 'hi', messageId: 'om-user-request', chatType: opts.chatType ?? 'p2p' });
    await vi.waitFor(() => expect(callbacks.onDone).toHaveBeenCalled());
    expect(callbacks.sendMessage.mock.calls.some((call) => call[1] === '✅ Complete')).toBe(false);
    return callbacks;
  }

  it.each(['p2p', 'group', 'topic'] as const)('marks the returned %s IM reply ID, never the incoming request', async (chatType) => {
    const cb = await runDelivery({ receipt: 'om-delivered-reply', chatType });
    expect(cb.addReaction).toHaveBeenCalledExactlyOnceWith('om-delivered-reply', 'DONE');
    expect(cb.addReaction.mock.invocationCallOrder[0]).toBeLessThan((cb.onDone as any).mock.invocationCallOrder[0]);
  });

  it('marks the stream IM message only after freezing, never the card handle', async () => {
    const cb = await runDelivery({ streaming: true });
    expect(cb.addReaction).toHaveBeenCalledExactlyOnceWith('om-streamed-reply', 'DONE');
    expect(cb.finalizeStreaming.mock.invocationCallOrder[0]).toBeLessThan(cb.addReaction.mock.invocationCallOrder[0]);
  });

  it('uses the fallback receipt when a streaming freeze fails', async () => {
    const cb = await runDelivery({ streaming: true, failFinalize: true, receipt: 'om-fallback' });
    expect(cb.addReaction).toHaveBeenCalledExactlyOnceWith('om-fallback', 'DONE');
  });

  it.each([
    {}, { failSend: true }, { receipt: 'om-status', statusOnly: true }, { receipt: 'om-partial', failedTurn: true },
    { receipt: 'om-partial', errorEvent: true },
    { streaming: true, failFinalize: true, failSend: true },
  ])('does not mark missing/failed delivery or a failed turn: %j', async (opts) => {
    const cb = await runDelivery(opts);
    expect(cb.addReaction).not.toHaveBeenCalled();
  });

  it('keeps receipt and stream parent separate for queued turns', async () => {
    const cb = {
      ...createMockCallbacks(),
      addReaction: vi.fn().mockResolvedValue(true),
      getCapabilities: vi.fn(() => ({ supportsStreaming: true, supportsCard: true, supportsThread: true, supportsFile: true, supportsMarkdown: true, supportsMention: true, supportsUpdate: true })),
      startStreaming: vi.fn().mockResolvedValueOnce('card-1').mockResolvedValueOnce('card-2'),
      streamText: vi.fn().mockResolvedValue(undefined),
      finalizeStreaming: vi.fn().mockResolvedValueOnce('om-answer-1').mockResolvedValueOnce('om-answer-2'),
    };
    const agent = new ChatAgent({ chatId: 'oc_queue', callbacks: cb, apiKey: 'key', model: 'model', apiProtocol: 'anthropic' });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    async function* events() {
      await gate;
      for (const content of ['first answer', 'second answer']) {
        yield { parsed: { type: 'text', content }, raw: {} };
        yield { parsed: { type: 'result', content: '✅ Complete' }, raw: {} };
      }
    }
    (agent as any).createQueryStream = () => ({ handle: { close: vi.fn(), cancel: vi.fn() }, iterator: events() });
    (agent as any).isAgentTeamsEnabled = () => false;
    await Promise.all(['om-user-1', 'om-user-2'].map((messageId) => agent.processMessage({
      chatId: 'oc_queue', payload: 'hi', messageId, threadRootId: messageId, chatType: 'p2p',
    })));
    release();
    await agent.turnCompleteFor('om-user-2');
    expect(cb.startStreaming.mock.calls).toEqual([['oc_queue', 'om-user-1'], ['oc_queue', 'om-user-2']]);
    expect(cb.finalizeStreaming.mock.calls).toEqual([['card-1'], ['card-2']]);
    expect(cb.addReaction.mock.calls).toEqual([['om-answer-1', 'DONE'], ['om-answer-2', 'DONE']]);
  });

  it('shows queue, attachment and consumption receipts for a queued input (#5470 remaining items)', async () => {
    const cb = { ...createMockCallbacks() };
    const agent = new ChatAgent({ chatId: 'oc_consume', callbacks: cb, apiKey: 'key', model: 'model', apiProtocol: 'anthropic' });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    async function* events() {
      await gate;
      for (const content of ['first answer', 'second answer']) {
        yield { parsed: { type: 'text', content }, raw: {} };
        yield { parsed: { type: 'result', content: '✅ Complete' }, raw: {} };
      }
    }
    (agent as any).createQueryStream = () => ({ handle: { close: vi.fn(), cancel: vi.fn() }, iterator: events() });
    (agent as any).isAgentTeamsEnabled = () => false;
    try {
      const first = agent.processMessage({
        chatId: 'oc_consume', payload: 'first', messageId: 'c-user-1', threadRootId: 'c-user-1', chatType: 'p2p',
      });
      await first;
      // The running turn keeps the session busy, so this input (with a file)
      // waits in the queue: receipt at admission must mention both the queue
      // and the attachment.
      await agent.processMessage({
        chatId: 'oc_consume', payload: 'second', messageId: 'c-user-2', threadRootId: 'c-user-2', chatType: 'p2p',
        attachments: [{ fileId: 'f1', fileName: 'a.png' }] as any,
      });
      const queuedNotice = cb.sendMessage.mock.calls.map((call: unknown[]) => String(call[1]))
        .find((text: string) => text.includes('已排队'));
      expect(queuedNotice).toContain('1 个附件');
      release();
      await agent.turnCompleteFor('c-user-2');
      // Receipt at the moment the queued input is actually taken up.
      expect(cb.sendMessage.mock.calls.map((call: unknown[]) => String(call[1]))
        .some((text: string) => text.includes('已取用你排队的这条输入'))).toBe(true);
    } finally {
      agent.dispose();
    }
  });
});


describe('completion after asynchronous streaming delivery', () => {
  it('keeps a rootless scheduled stream rootless when iterator loss requires a fallback', async () => {
    const cb = {
      ...createMockCallbacks(),
      getCapabilities: vi.fn(() => ({ supportsStreaming: true, supportsCard: true, supportsThread: true, supportsFile: true, supportsMarkdown: true, supportsMention: true, supportsUpdate: true })),
      startStreaming: vi.fn().mockResolvedValue('card-rootless'),
      streamText: vi.fn().mockResolvedValue(undefined),
      finalizeStreaming: vi.fn().mockRejectedValue(new Error('Freeze failed')),
    };
    const agent = new ChatAgent({ chatId: 'rootless-stream', callbacks: cb, apiKey: 'key', model: 'model', apiProtocol: 'anthropic' });
    (agent as any).isAgentTeamsEnabled = () => false;
    (agent as any).createQueryStream = () => ({ handle: { close: vi.fn(), cancel: vi.fn() }, iterator: (async function* () {
      yield { parsed: { type: 'text', content: 'Owned partial report' }, raw: {} };
      throw new Error('Owned iterator loss');
    })() });
    try {
      await agent.processMessage({ chatId: 'rootless-stream', payload: 'scheduled work', messageId: 'sched-rootless-stream', replyRootId: null, chatType: 'p2p' });
      await expect(agent.turnCompleteFor('sched-rootless-stream')).rejects.toThrow('Owned iterator loss');
      await vi.waitFor(() => expect(cb.sendMessage).toHaveBeenCalledWith('rootless-stream', expect.stringContaining('Owned partial report'), undefined));
      expect(cb.startStreaming).toHaveBeenCalledExactlyOnceWith('rootless-stream', undefined);
      expect(cb.sendMessage.mock.calls.every(call => call[2] === undefined)).toBe(true);
    } finally { agent.dispose(); }
  });

  it.each([false, true])('waits for finalization and suppresses feedback if cancelled=%s', async (cancelled) => {
    let release!: (id: string) => void;
    const finalDelivery = new Promise<string>((resolve) => { release = resolve; });
    const cb = {
      ...createMockCallbacks(),
      addReaction: vi.fn().mockResolvedValue(true),
      getCapabilities: vi.fn(() => ({ supportsStreaming: true, supportsCard: true, supportsThread: true, supportsFile: true, supportsMarkdown: true, supportsMention: true, supportsUpdate: true })),
      startStreaming: vi.fn().mockResolvedValue('card-pending'),
      streamText: vi.fn().mockResolvedValue(undefined),
      finalizeStreaming: vi.fn(() => finalDelivery),
    };
    const agent = new ChatAgent({ chatId: 'oc_async', callbacks: cb, apiKey: 'key', model: 'model', apiProtocol: 'anthropic' });
    async function* events() {
      yield { parsed: { type: 'text', content: 'answer' }, raw: {} };
      yield { parsed: { type: 'result', content: '✅ Complete' }, raw: {} };
    }
    (agent as any).createQueryStream = () => ({ handle: { close: vi.fn(), cancel: vi.fn() }, iterator: events() });
    (agent as any).isAgentTeamsEnabled = () => false;
    await agent.processMessage({ chatId: 'oc_async', payload: 'hi', messageId: 'om-request', chatType: 'p2p' });
    await vi.waitFor(() => expect(cb.finalizeStreaming).toHaveBeenCalled());
    expect(cb.addReaction).not.toHaveBeenCalled();
    expect(cb.onDone).not.toHaveBeenCalled();
    if (cancelled) { (agent as any).abortController.abort(); }
    release('om-delivered');
    await vi.waitFor(() => expect(cb.onDone).toHaveBeenCalled());
    if (cancelled) { expect(cb.addReaction).not.toHaveBeenCalled(); }
    else { expect(cb.addReaction).toHaveBeenCalledExactlyOnceWith('om-delivered', 'DONE'); }
  });
});


describe('streaming delivery visibility', () => {
  function streamingAgent(options: { decline?: boolean; failPatch?: boolean; failSend?: boolean; receipt?: string } = {}) {
    const callbacks = {
      ...createMockCallbacks(),
      getCapabilities: vi.fn(() => ({ supportsStreaming: true, supportsCard: true, supportsThread: true,
        supportsFile: true, supportsMarkdown: true, supportsMention: true, supportsUpdate: true })),
      startStreaming: vi.fn().mockResolvedValue(options.decline ? null : 'owned-card'),
      streamText: options.failPatch ? vi.fn().mockRejectedValue(new Error('Owned patch failure'))
        : vi.fn().mockResolvedValue(undefined),
      finalizeStreaming: vi.fn().mockResolvedValue(options.receipt),
      sendMessage: options.failSend ? vi.fn().mockRejectedValue(new Error('Owned fallback failure'))
        : vi.fn().mockResolvedValue(undefined),
    };
    const agent = new ChatAgent({ chatId: 'owned-visibility', callbacks, apiKey: 'key', model: 'model' });
    (agent as any).isAgentTeamsEnabled = () => false;
    (agent as any).chatType = 'p2p';
    (agent as any).pendingTurnAnchors = ['root-A', 'root-B'];
    (agent as any).pendingTurnMessageIds = ['input-A', 'input-B'];
    (agent as any).pendingLifecycleContexts = ['A', 'B'].map(id => ({
      chatId: 'owned-visibility', sourceMessageId: `input-${id}`, traceId: `trace-${id}`, runId: `run-${id}`,
    }));
    const terminals = () => (agent as any).logger.info.mock.calls.map(([row]: [Record<string, unknown>]) => row)
      .filter((row: Record<string, unknown>) => row.event === 'agent_turn' && row.state !== 'started');
    return { agent, callbacks, terminals };
  }

  it.each([undefined, 'owned-receipt'])('records a successfully finalized nonempty card with receipt=%s', async receipt => {
    const { agent, callbacks, terminals } = streamingAgent({ receipt });
    let release!: (value: string | undefined) => void;
    callbacks.finalizeStreaming.mockImplementation(() => new Promise(resolve => { release = resolve; }));
    const running = (agent as any).processIterator((async function* () {
      yield { parsed: { type: 'text', content: 'Owned visible answer' } };
      expect((agent as any).didDeliverUserVisibleThisTurn).toBe(false);
      yield { parsed: { type: 'result', content: '' } };
    })());
    await vi.waitFor(() => expect(callbacks.finalizeStreaming).toHaveBeenCalled());
    expect((agent as any).didDeliverUserVisibleThisTurn).toBe(false);
    expect(terminals()).toEqual([]);
    release(receipt);
    await running;
    expect(terminals()).toEqual([expect.objectContaining({ sourceMessageId: 'input-A', user_visible: true })]);
    expect(callbacks.sendMessage).not.toHaveBeenCalled();
  });

  it.each([false, true])('records declined-stream fallback visibility only after send success (fail=%s)', async failSend => {
    const { agent, callbacks, terminals } = streamingAgent({ decline: true, failSend });
    await (agent as any).processIterator((async function* () {
      yield { parsed: { type: 'text', content: 'Owned fallback answer' } };
      yield { parsed: { type: 'result', content: '' } };
    })());
    expect(callbacks.sendMessage).toHaveBeenCalledWith('owned-visibility', 'Owned fallback answer', 'root-A');
    expect(terminals()).toEqual([expect.objectContaining({ sourceMessageId: 'input-A', user_visible: !failSend })]);
  });

  it('keeps visibility false when card flush and fallback fail', async () => {
    const { agent, callbacks, terminals } = streamingAgent({ failPatch: true, failSend: true });
    await (agent as any).processIterator((async function* () {
      yield { parsed: { type: 'text', content: 'Owned undelivered answer' } };
      yield { parsed: { type: 'result', content: '' } };
    })());
    expect(callbacks.finalizeStreaming).toHaveBeenCalled();
    expect(callbacks.sendMessage).toHaveBeenCalled();
    expect(terminals()).toEqual([expect.objectContaining({ sourceMessageId: 'input-A', user_visible: false })]);
  });

  it.each(['finalize', 'fallback'])('does not credit a new owner when old %s delivery settles late', async path => {
    const { agent, callbacks } = streamingAgent({ decline: path === 'fallback' });
    let release!: () => void;
    const delivered = new Promise<void>(resolve => { release = resolve; });
    if (path === 'finalize') { callbacks.finalizeStreaming.mockImplementation(() => delivered); }
    else { callbacks.sendMessage.mockImplementation(() => delivered); }
    const running = (agent as any).processIterator((async function* () {
      yield { parsed: { type: 'text', content: 'Owned old answer' } };
      yield { parsed: { type: 'result', content: '' } };
    })());
    await vi.waitFor(() => expect(path === 'finalize' ? callbacks.finalizeStreaming : callbacks.sendMessage).toHaveBeenCalled());
    // A reset/new query can replace the owner while a channel promise is pending.
    (agent as any).sessionGeneration++;
    (agent as any).activeTurnMessageId = 'new-owner';
    (agent as any).didDeliverUserVisibleThisTurn = false;
    release();
    await running;
    expect((agent as any).didDeliverUserVisibleThisTurn).toBe(false);
  });

  it('does not count an empty finish as delivery', async () => {
    const { agent, callbacks } = streamingAgent();
    await (agent as any).processIterator((async function* () {
      yield { parsed: { type: 'status', content: '' } };
    })());
    expect(callbacks.startStreaming).not.toHaveBeenCalled();
    expect(callbacks.finalizeStreaming).not.toHaveBeenCalled();
    expect(callbacks.sendMessage).not.toHaveBeenCalled();
    expect((agent as any).didDeliverUserVisibleThisTurn).toBe(false);
  });

  it('resets successful visibility before a subsequent failed stream', async () => {
    const { agent, callbacks, terminals } = streamingAgent({ failSend: true });
    let failPatch = false;
    callbacks.streamText.mockImplementation(() => failPatch
      ? Promise.reject(new Error('Owned next-turn failure')) : Promise.resolve());
    await (agent as any).processIterator((async function* () {
      yield { parsed: { type: 'text', content: 'Owned first answer' } };
      yield { parsed: { type: 'result', content: '' } };
      failPatch = true;
      yield { parsed: { type: 'text', content: 'Owned second answer' } };
      yield { parsed: { type: 'result', content: '' } };
    })());
    expect(terminals()).toEqual([
      expect.objectContaining({ sourceMessageId: 'input-A', user_visible: true }),
      expect.objectContaining({ sourceMessageId: 'input-B', user_visible: false }),
    ]);
    expect(callbacks.onDone).toHaveBeenCalledTimes(2);
  });
});

describe('Issue #5394: busy queue notice context', () => {
  function queueAgent() {
    const callbacks = createMockCallbacks();
    const agent = new ChatAgent({ chatId: 'ctx-chat', callbacks, agentBackend: 'claude' as any, apiKey: 'test', model: 'test' });
    const push = vi.fn().mockReturnValue(true);
    Object.assign(agent as any, { channel: { push, close: vi.fn() },
      queryHandle: { close: vi.fn(), cancel: vi.fn(), inputDelivery: 'streaming' as const },
      isSessionActive: true, isAgentTeamsEnabled: () => false });
    (agent as any).historyManager.firstMessageHistoryLoaded = true;
    return { agent, callbacks, push };
  }
  const input = (messageId: string, payload = `payload-${messageId}`) =>
    ({ chatId: 'ctx-chat', payload, messageId, threadRootId: 'thread-root' });
  const queueNotices = (callbacks: ReturnType<typeof createMockCallbacks>) =>
    callbacks.sendMessage.mock.calls.map(([, text]) => text as string).filter(t => t?.includes('已交给当前运行的回合') || t?.includes('排队'));

  it('describes the running turn, its elapsed time and the queue depth ahead', async () => {
    const { agent, callbacks } = queueAgent();
    try {
      // Turn-starting input: captured as the summary baseline, no busy notice.
      await agent.processMessage(input('m1', '根据这个剧本生成视频\n（剧本 zip 附件略）'));
      expect(queueNotices(callbacks)).toHaveLength(0);
      // The running turn has consumed its FIFO row; mirror consumeTurnAnchor().
      (agent as any).pendingTurnMessageIds.shift();
      (agent as any).pendingTurnAnchors.shift();
      (agent as any).pendingLifecycleContexts.shift();
      Object.assign(agent as any, { isProcessingMessage: true, activeTurnMessageId: 'm1',
        turnStartedAtMsPrivate: Date.now() - 4 * 60_000 });
      await agent.processMessage(input('m2'));
      await agent.processMessage(input('m3'));
      const texts = queueNotices(callbacks);
      expect(texts).toHaveLength(2);
      expect(texts[0]).toContain('当前回合「根据这个剧本生成视频」已运行 4 分钟');
      expect(texts[0]).not.toContain('前方还有');
      expect(texts[1]).toContain('当前回合「根据这个剧本生成视频」已运行 4 分钟');
      expect(texts[1]).toContain('前方还有 1 条排队');
      // Multi-user hygiene: only the first line is summarized, never the rest.
      expect(texts.join()).not.toContain('附件略');
    } finally { ChatAgent.prototype.dispose.call(agent); }
  });

  it('prefers the latest narration while the turn streams and clears it for the next turn', async () => {
    const { agent, callbacks } = queueAgent();
    try {
      (agent as any).pendingTurnAnchors = ['root-A', 'root-B'];
      (agent as any).pendingTurnMessageIds = ['m1', 'm2'];
      (agent as any).pendingLifecycleContexts = ['m1', 'm2'].map(id =>
        ({ chatId: 'ctx-chat', sourceMessageId: id, traceId: `t-${id}`, runId: `r-${id}` }));
      (agent as any).activeTurnTriggerLine = '根据这个剧本生成视频';
      (agent as any).turnStartedAtMsPrivate = Date.now() - 90_000;
      // The turn is already running: its start time must survive anchor consumption.
      (agent as any).isProcessingMessage = true;
      let midFirstTurn!: () => void;
      let midSecondTurn!: () => void;
      const running = (agent as any).processIterator((async function* () {
        // Co-narration arrives as tool_use metadata regardless of chat buffering.
        yield { parsed: { type: 'tool_use', name: 'bash', metadata: { narration: '正在核对第 3 场分镜与台词一致性' } } };
        await new Promise<void>(resolve => { midFirstTurn = resolve; });
        yield { parsed: { type: 'result', content: '' } };
        // First event of the next queued turn: consumes its anchor, delivers
        // nothing, and must reset the narration slot.
        yield { parsed: { type: 'text', content: '' } };
        await new Promise<void>(resolve => { midSecondTurn = resolve; });
        yield { parsed: { type: 'result', content: '' } };
      })());
      await vi.waitFor(() => expect((agent as any).activeTurnNarration).toBe('正在核对第 3 场分镜与台词一致性'));
      // Mid-turn, a queued input is told what is happening NOW, not the trigger.
      await agent.processMessage(input('m3'));
      const midFirst = queueNotices(callbacks).at(-1)!;
      expect(midFirst).toContain('当前回合「正在核对第 3 场分镜与台词一致性」已运行 1 分钟');
      expect(midFirst).not.toContain('根据这个剧本生成视频');
      midFirstTurn();
      await vi.waitFor(() => expect((agent as any).activeTurnNarration).toBe(''));
      // The next turn has started but not narrated yet: its queued inputs fall
      // back to the trigger-line summary, consistently with non-streaming.
      await agent.processMessage(input('m4'));
      expect(queueNotices(callbacks).at(-1)!).toContain('当前回合「根据这个剧本生成视频」');
      midSecondTurn();
      await running;
    } finally { ChatAgent.prototype.dispose.call(agent); }
  });
});

describe('Issue #5409: connectivity-class provider failures', () => {
  function failureAgent(chatId: string, terminationDetail: string) {
    const callbacks = createMockCallbacks();
    const agent = new ChatAgent({ chatId, callbacks, apiKey: 'key', model: 'model', apiProtocol: 'anthropic' });
    (agent as any).isAgentTeamsEnabled = () => false;
    const query = vi.fn(() => ({
      handle: { close: vi.fn(), cancel: vi.fn() },
      iterator: (async function* () {
        yield { parsed: { type: 'result', content: '✅ Complete', terminatedReason: 'turn_failed', terminationDetail }, raw: {} };
      })(),
    }));
    (agent as any).createQueryStream = query;
    return { agent, callbacks, query };
  }

  it('hints at the egress network and skips the same-window empty-turn replay', async () => {
    const { agent, callbacks, query } = failureAgent('oc_egress_down', 'Codex turn failed: workspace routing discovery failed');
    try {
      void agent.processMessage({ chatId: 'oc_egress_down', payload: 'continue the batch', messageId: 'om_egress_1' });
      await vi.waitFor(() => {
        expect(callbacks.sendMessage.mock.calls.some((call: unknown[]) => String(call[1]).includes('出口网络'))).toBe(true);
      });
      await new Promise(resolve => { setTimeout(resolve, 60); });
      const sent = callbacks.sendMessage.mock.calls.map((call: unknown[]) => String(call[1]));
      // The failure notice explains the likely network root cause…
      expect(sent.some(t => t.includes('执行失败'))).toBe(true);
      expect(sent.some(t => t.includes('凭据'))).toBe(false);
      // …no generic empty-turn advice (wrong root cause, double-notify)…
      expect(sent.some(t => t.includes('未产生任何可见输出'))).toBe(false);
      // …and no reset+replay into the same dead egress window; the chat's
      // single retry budget stays available for after recovery.
      const warns = (agent as any).logger.warn.mock.calls.map(([...args]: unknown[]) => args.join(' '));
      expect(warns.some((w: string) => w.includes('scheduling one-shot'))).toBe(false);
      expect((agent as any).emptyTurnRetryPolicy.hasRetried('oc_egress_down')).toBe(false);
      expect(query).toHaveBeenCalledTimes(1);
    } finally { agent.dispose(); }
  });

  it('keeps the generic hint and the replay for non-connectivity failures', async () => {
    const { agent, callbacks } = failureAgent('oc_plain_fail', 'model misconfigured for this account');
    try {
      void agent.processMessage({ chatId: 'oc_plain_fail', payload: 'do work', messageId: 'om_plain_1' });
      await vi.waitFor(() => {
        expect(callbacks.sendMessage.mock.calls.some((call: unknown[]) => String(call[1]).includes('凭据'))).toBe(true);
      });
      await vi.waitFor(() => {
        const warns = (agent as any).logger.warn.mock.calls.map(([...args]: unknown[]) => args.join(' '));
        expect(warns.some((w: string) => w.includes('scheduling one-shot'))).toBe(true);
      });
    } finally { agent.dispose(); }
  });
});

describe('Issue #4914: contextual agent-config hint on model-class failures', () => {
  const MODEL_FAILURE = 'Error code: 404 - The model `gpt-5.6-luna` does not exist or you do not have access to it.';
  function failureAgent(
    chatId: string,
    terminationDetail: string,
    suggestAgentConfig?: (chatId: string, failureText: string) => string | undefined
  ) {
    const callbacks = { ...createMockCallbacks(), ...(suggestAgentConfig ? { suggestAgentConfig } : {}) };
    const agent = new ChatAgent({ chatId, callbacks, apiKey: 'key', model: 'model', apiProtocol: 'anthropic' });
    (agent as any).isAgentTeamsEnabled = () => false;
    (agent as any).createQueryStream = vi.fn(() => ({
      handle: { close: vi.fn(), cancel: vi.fn() },
      iterator: (async function* () {
        yield { parsed: { type: 'result', content: '✅ Complete', terminatedReason: 'turn_failed', terminationDetail }, raw: {} };
      })(),
    }));
    return { agent, callbacks };
  }

  it('appends the config entry to a provider-turn failure when the channel offers the hint', async () => {
    const suggest = vi.fn(() => '💡 如需换一个模型：发送 /agent config 打开配置卡片，在受限选项中选择。');
    const { agent, callbacks } = failureAgent('oc_model_gone', MODEL_FAILURE, suggest);
    try {
      void agent.processMessage({ chatId: 'oc_model_gone', payload: 'continue the batch', messageId: 'om_mg_1' });
      await vi.waitFor(() => {
        expect(callbacks.sendMessage.mock.calls.some((call: unknown[]) => String(call[1]).includes('执行失败'))).toBe(true);
      });
      // The hint rides INSIDE the failure notice (no separate message), and
      // classification policy stayed in the channel wiring: the agent loop
      // only forwarded the failure text.
      expect(suggest).toHaveBeenCalledWith('oc_model_gone', MODEL_FAILURE);
      const failureNotice = callbacks.sendMessage.mock.calls
        .map((call: unknown[]) => String(call[1]))
        .find(t => t.includes('执行失败'))!;
      expect(failureNotice).toContain('/agent config');
      // The pre-existing generic advice is still there.
      expect(failureNotice).toContain('核对已执行的操作');
    } finally { agent.dispose(); }
  });

  it('keeps unrelated failures free of the hint even when the channel offers it', async () => {
    const suggest = vi.fn(() => undefined);
    const { agent, callbacks } = failureAgent('oc_overloaded', 'upstream request failed: overloaded_error (529)', suggest);
    try {
      void agent.processMessage({ chatId: 'oc_overloaded', payload: 'do work', messageId: 'om_ov_1' });
      await vi.waitFor(() => {
        expect(callbacks.sendMessage.mock.calls.some((call: unknown[]) => String(call[1]).includes('执行失败'))).toBe(true);
      });
      expect(suggest).toHaveBeenCalledWith('oc_overloaded', 'upstream request failed: overloaded_error (529)');
      const sent = callbacks.sendMessage.mock.calls.map((call: unknown[]) => String(call[1]));
      expect(sent.some(t => t.includes('/agent config'))).toBe(false);
    } finally { agent.dispose(); }
  });

  it('leaves failure notices unchanged for channels without the hint callback', async () => {
    const { agent, callbacks } = failureAgent('oc_no_card', MODEL_FAILURE);
    try {
      void agent.processMessage({ chatId: 'oc_no_card', payload: 'continue', messageId: 'om_nc_1' });
      await vi.waitFor(() => {
        expect(callbacks.sendMessage.mock.calls.some((call: unknown[]) => String(call[1]).includes('执行失败'))).toBe(true);
      });
      const sent = callbacks.sendMessage.mock.calls.map((call: unknown[]) => String(call[1]));
      expect(sent.some(t => t.includes('/agent config'))).toBe(false);
    } finally { agent.dispose(); }
  });
});

describe('Issue #5399: streaming busy-input admission budget', () => {
  const MAX = 50;

  // Busy session with one live owner turn, mirroring the #5240/#5260 harness:
  // codex gets a steer-capable handle, claude the streaming channel queue.
  function capacityAgent(backend: 'codex' | 'claude' = 'codex') {
    const callbacks = createMockCallbacks();
    const agent = new ChatAgent({ chatId: 'cap-chat', callbacks, agentBackend: backend as any, apiKey: 'test', model: 'test' });
    const push = vi.fn().mockReturnValue(true);
    const steer = vi.fn().mockResolvedValue({ turnId: 'native-A' });
    const handle = { close: vi.fn(), cancel: vi.fn(),
      ...(backend === 'codex' ? { steer } : { inputDelivery: 'streaming' as const }),
    };
    Object.assign(agent as any, { channel: { push, close: vi.fn() }, queryHandle: handle, isSessionActive: true,
      isProcessingMessage: true, activeTurnMessageId: 'owner-A', isAgentTeamsEnabled: () => false,
      lastTurnMessage: { chatId: 'cap-chat', payload: 'original', messageId: 'owner-A' } });
    (agent as any).historyManager.firstMessageHistoryLoaded = true;
    (agent as any).createTurnCompletion('owner-A');
    return { agent, callbacks, push, steer, handle };
  }
  const input = (messageId: string) => ({ chatId: 'cap-chat', payload: `text-${messageId}`, messageId, threadRootId: 'thread-root' });
  const dispose = (agent: ChatAgent) => ChatAgent.prototype.dispose.call(agent);
  // Outcome probe: resolves with the settlement (or its error message) only
  // when the completion actually settles inside the window.
  const outcomeWithin = async (promise: Promise<void>, ms: number): Promise<string | undefined> => {
    let settled: string | undefined;
    const watched = promise.then(() => { settled = 'resolved'; }, (error: Error) => { settled = error.message; });
    await Promise.race([watched, new Promise(resolve => { setTimeout(resolve, ms); })]);
    return settled;
  };

  it('refuses the next distinct input instead of evicting live completions (steer path)', async () => {
    const { agent, callbacks, steer, handle } = capacityAgent('codex');
    try {
      const accepted = Array.from({ length: MAX - 1 }, (_, i) => `follow-${i + 1}`);
      await Promise.all(accepted.map(id => agent.processMessage(input(id))));
      expect(steer).toHaveBeenCalledTimes(MAX - 1);
      const outcomes = ['owner-A', ...accepted].map(id => agent.turnCompleteFor(id)!);
      // Budget full (owner + MAX-1 acknowledged inputs): the next distinct
      // input must be explicitly refused — never admitted, never steered.
      await agent.processMessage(input('follow-overflow'));
      expect(steer).toHaveBeenCalledTimes(MAX - 1);
      expect(handle.cancel).not.toHaveBeenCalled();
      await expect(agent.turnCompleteFor('follow-overflow')).rejects.toThrow('request was not accepted');
      const refusals = callbacks.sendMessage.mock.calls
        .map(([, text]) => text as string).filter(text => text?.includes('未接收'));
      expect(refusals).toHaveLength(1);
      expect(refusals[0]).toContain('不受影响');
      // Every accepted input keeps its OWN still-pending completion: capacity
      // pressure must not fake a terminal outcome for a live turn.
      for (const outcome of outcomes) {
        expect(await outcomeWithin(outcome, 25)).toBeUndefined();
      }
    } finally { dispose(agent); }
  });

  it('refuses beyond the budget before the channel push and keeps every queued row', async () => {
    const { agent, push } = capacityAgent('claude');
    try {
      const accepted = Array.from({ length: MAX - 1 }, (_, i) => `q-${i + 1}`);
      await Promise.all(accepted.map(id => agent.processMessage(input(id))));
      expect(push).toHaveBeenCalledTimes(MAX - 1);
      // Identity is preserved per input: message ID, lifecycle context and
      // reply anchor stay index-aligned and untrimmed while turns are live.
      expect((agent as any).pendingTurnMessageIds).toEqual(accepted);
      expect((agent as any).pendingLifecycleContexts.map((c: any) => c.sourceMessageId)).toEqual(accepted);
      expect((agent as any).pendingTurnAnchors).toEqual(Array.from({ length: MAX - 1 }, () => 'thread-root'));
      await agent.processMessage(input('q-overflow'));
      expect(push).toHaveBeenCalledTimes(MAX - 1);
      expect((agent as any).pendingTurnMessageIds).toEqual(accepted);
      expect((agent as any).pendingLifecycleContexts).toHaveLength(MAX - 1);
      await expect(agent.turnCompleteFor('q-overflow')).rejects.toThrow('request was not accepted');
    } finally { dispose(agent); }
  });

  it('releases budget when an accepted input reaches its real terminal state', async () => {
    const { agent, push } = capacityAgent('claude');
    try {
      const accepted = Array.from({ length: MAX - 1 }, (_, i) => `q-${i + 1}`);
      await Promise.all(accepted.map(id => agent.processMessage(input(id))));
      (agent as any).resolveTurn('q-1');
      await agent.turnCompleteFor('q-1');
      await agent.processMessage(input('q-late'));
      expect(push).toHaveBeenCalledTimes(MAX);
      expect((agent as any).pendingTurnMessageIds).toEqual([...accepted, 'q-late']);
    } finally { dispose(agent); }
  });

  it('replaces the completion of a re-pushed message instead of consuming a new budget slot', async () => {
    const { agent, steer } = capacityAgent('codex');
    try {
      await Promise.all(Array.from({ length: MAX - 1 }, (_, i) => agent.processMessage(input(`follow-${i + 1}`))));
      const superseded = agent.turnCompleteFor('follow-1')!.then(() => undefined, (error: unknown) => error);
      // The empty-turn replay re-admits with the ORIGINAL message ID while the
      // budget is full: that must replace its own entry, not be refused.
      await (agent as any).admitMessage(input('follow-1'));
      expect(steer).toHaveBeenCalledTimes(MAX);
      expect(await superseded).toBeInstanceOf(TurnSupersededError);
      const replacement = agent.turnCompleteFor('follow-1')!;
      expect(await outcomeWithin(replacement, 10)).toBeUndefined();
      (agent as any).resolveTurn('follow-1');
      await replacement;
    } finally { dispose(agent); }
  });
});

describe('Issue #5654: narration-silent heartbeat and side-effect receipts', () => {
  const makeAgent = () => {
    const cb = createMockCallbacks();
    const agent = new ChatAgent({
      chatId: 'hb-chat',
      callbacks: cb,
      apiKey: 'test-key',
      model: 'test-model',
      apiProtocol: 'anthropic',
      apiBaseUrl: 'https://api.example.com',
    });
    return { agent, cb };
  };
  const cleanup = (agent: ChatAgent) => {
    agent.reset();
    ChatAgent.prototype.dispose.call(agent);
  };

  it('sends a platform heartbeat after the narration-silence window with live tool activity, then receipts side effects on the abrupt end', async () => {
    vi.useFakeTimers();
    const { agent, cb } = makeAgent();
    (agent as any).createQueryStream.mockReturnValue({
      handle: { close: vi.fn(), cancel: vi.fn() },
      // Fake-timer driven: the generator advances the clock between tool
      // calls, simulating a narration-silent backend (455 calls / 50 min).
      iterator: (async function* () {
        yield { parsed: { type: 'tool_use', content: 'step 1', metadata: { toolName: 'gh' } } };
        vi.setSystemTime(Date.now() + 3 * 60_000);
        yield { parsed: { type: 'tool_use', content: 'step 2', metadata: { toolName: 'gh' } } };
        vi.setSystemTime(Date.now() + 3 * 60_000);
        yield { parsed: { type: 'tool_use', content: 'step 3', metadata: { toolName: 'Browser' } } };
      })(),
    });
    try {
      await agent.processMessage({ chatId: 'hb-chat', payload: '长任务', messageId: 'hb-1' });
      await agent.turnCompleteFor('hb-1')?.catch(() => { /* iterator ends without a result */ });
      const sent = cb.sendMessage.mock.calls.filter(([, text]: unknown[]) => typeof text === 'string');
      const heartbeats = sent.filter(([, text]) => text.includes('⏳'));
      // Exactly one heartbeat in the 6-minute window (rate-bounded by the
      // reset silence clock), and none before the 5-minute threshold.
      expect(heartbeats).toHaveLength(1);
      const heartbeatText = String(heartbeats[0]?.[1] ?? '');
      expect(heartbeatText).toContain('6 分钟');
      // The in-flight (3rd) tool call counts too — it is what proved liveness.
      expect(heartbeatText).toContain('期间完成 3 次工具调用');
      // The abrupt (iterator-ended) settlement carries the side-effect receipt.
      const receiptText = String(sent.find(([, text]) => text.includes('📋'))?.[1] ?? '');
      expect(receiptText).toContain('📋');
      expect(receiptText).toContain('❌ 本次请求中断');
      expect(receiptText).toContain('3 次工具调用');
      expect(receiptText).toContain('gh×2');
      expect(receiptText).toContain('Browser×1');
    } finally {
      cleanup(agent);
      await vi.runOnlyPendingTimersAsync();
      vi.useRealTimers();
    }
  });

  it('never sends a heartbeat while the model narrates (#5377 semantics intact)', async () => {
    vi.useFakeTimers();
    const { agent, cb } = makeAgent();
    (agent as any).createQueryStream.mockReturnValue({
      handle: { close: vi.fn(), cancel: vi.fn() },
      iterator: (async function* () {
        for (let i = 0; i < 3; i++) {
          yield { parsed: { type: 'tool_use', content: `step ${i}`, metadata: { toolName: 'gh', narration: `第 ${i} 步` } } };
          vi.setSystemTime(Date.now() + 4 * 60_000);
        }
      })(),
    });
    try {
      await agent.processMessage({ chatId: 'hb-chat', payload: '会叙述的任务', messageId: 'hb-2' });
      await agent.turnCompleteFor('hb-2')?.catch(() => { /* iterator ends without a result */ });
      const sent = cb.sendMessage.mock.calls.filter(([, text]: unknown[]) => typeof text === 'string');
      expect(sent.some(([, text]) => text.includes('⏳'))).toBe(false);
      // Decision narration itself is still delivered live (#5377 untouched).
      expect(sent.some(([, text]) => text === '第 0 步')).toBe(true);
      expect(sent.some(([, text]) => text === '第 2 步')).toBe(true);
    } finally {
      cleanup(agent);
      await vi.runOnlyPendingTimersAsync();
      vi.useRealTimers();
    }
  });

  it('receipts completed side effects when the turn dies mid-stream (iterator error, e.g. context overflow)', async () => {
    const { agent, cb } = makeAgent();
    (agent as any).createQueryStream.mockReturnValue({
      handle: { close: vi.fn(), cancel: vi.fn() },
      iterator: (async function* () {
        yield { parsed: { type: 'tool_use', content: 'create issue', metadata: { toolName: 'gh' } } };
        yield { parsed: { type: 'tool_use', content: 'edit file', metadata: { toolName: 'Edit' } } };
        throw new Error('prompt is too long: context_length_exceeded');
      })(),
    });
    try {
      await agent.processMessage({ chatId: 'hb-chat', payload: 'build the issue', messageId: 'hb-3' });
      await agent.turnCompleteFor('hb-3')?.catch(() => { /* expected turn failure */ });
      const receipt = cb.sendMessage.mock.calls
        .map(([, text]: unknown[]) => text)
        .filter((text): text is string => typeof text === 'string' && text.includes('📋'));
      expect(receipt).toHaveLength(1);
      expect(String(receipt[0])).toContain('gh×1');
      expect(String(receipt[0])).toContain('Edit×1');
      expect(String(receipt[0])).toContain('2 次工具调用');
      expect(String(receipt[0])).toContain('系统不会自动重放');
    } finally {
      cleanup(agent);
    }
  });
});

describe('Issue #5719 (T-102): timer-backstop heartbeat and accounted progress delivery', () => {
  const makeAgent = () => {
    const cb = createMockCallbacks();
    const agent = new ChatAgent({
      chatId: 'hb-chat',
      callbacks: cb,
      apiKey: 'test-key',
      model: 'test-model',
      apiProtocol: 'anthropic',
      apiBaseUrl: 'https://api.example.com',
    });
    // Same instance override the queue-receipt tests use: no agent teams.
    (agent as any).isAgentTeamsEnabled = () => false;
    return { agent, cb };
  };
  const cleanup = (agent: ChatAgent) => {
    agent.reset();
    ChatAgent.prototype.dispose.call(agent);
  };
  const sentTexts = (cb: ReturnType<typeof createMockCallbacks>) =>
    cb.sendMessage.mock.calls.map((call: unknown[]) => call[1]).filter((text): text is string => typeof text === 'string');
  const progressRows = (agent: ChatAgent, state?: string) =>
    (agent as any).logger.info.mock.calls
      .map(([record]: any[]) => record)
      .filter((record: any) => record?.event === 'progress_delivery' && (state === undefined || record.state === state));

  it('delivers a heartbeat while the turn waits inside ONE long tool call (timer backstop, zero SDK events)', async () => {
    vi.useFakeTimers();
    const { agent, cb } = makeAgent();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    (agent as any).createQueryStream.mockReturnValue({
      handle: { close: vi.fn(), cancel: vi.fn() },
      // The #5719 shape: one tool_use, then the whole ~10-minute wait inside
      // that tool — NO further SDK event can arrive to drive the event path.
      iterator: (async function* () {
        yield { parsed: { type: 'tool_use', content: 'SECRET-TOOL-INPUT render video', metadata: { toolName: 'Browser' } } };
        await gate;
        yield { parsed: { type: 'tool_result', content: 'done' } };
        yield { parsed: { type: 'text', content: 'final answer' }, raw: {} };
        yield { parsed: { type: 'result', content: '✅ Complete', subtype: 'success' }, raw: {} };
      })(),
    });
    try {
      await agent.processMessage({ chatId: 'hb-chat', payload: '长任务', messageId: 't102-1' });
      // Past TWO timer-backstop windows: the first heartbeat reports the
      // completed tool call; the second — same tool STILL outstanding — is
      // the pure pending-wait variant (toolsSinceLast === 0, liveness proof
      // is only the outstanding tool result).
      await vi.advanceTimersByTimeAsync(2 * HEARTBEAT_TIMER_SILENCE_MS + PROGRESS_HEARTBEAT_TICK_MS);
      const heartbeats = sentTexts(cb).filter(text => text.includes('⏳'));
      expect(heartbeats).toHaveLength(2);
      expect(heartbeats[0]).toContain('期间完成 1 次工具调用');
      // The pending-tool variant: the outstanding tool wait is the liveness proof.
      expect(heartbeats[1]).toContain('仍在等待当前工具返回');
      // 验收⑤脱敏: the heartbeat is a public-readable summary only — no raw
      // tool content from the in-flight call.
      expect(heartbeats.every(text => !text.includes('SECRET-TOOL-INPUT'))).toBe(true);
      // 验收③ layering: attempt and platform result correlate on the same
      // turn, and neither claims phone receipt.
      const attempts = progressRows(agent, 'send_attempt');
      const results = progressRows(agent, 'platform_result');
      expect(attempts.length).toBeGreaterThanOrEqual(1);
      expect(attempts.every((row: any) => row.turnMessageId === 't102-1' && row.phoneReceipt === 'unverifiable_server_side')).toBe(true);
      expect(results.some((row: any) => row.outcome === 'sent' && row.turnMessageId === 't102-1')).toBe(true);
      // No payload ever logged — length only.
      expect(progressRows(agent).every((row: any) => typeof row.contentLength === 'number' && row.text === undefined && row.content === undefined)).toBe(true);
      // The turn is NOT ended or failed by the heartbeat: it completes and
      // delivers the final reply exactly once.
      release();
      await agent.turnCompleteFor('t102-1');
      expect(sentTexts(cb).filter(text => text.includes('final answer'))).toHaveLength(1);
      expect(sentTexts(cb).some(text => text.includes('❌ 本次请求中断'))).toBe(false);
    } finally {
      cleanup(agent);
      await vi.runOnlyPendingTimersAsync();
      vi.useRealTimers();
    }
  });

  it('rate-controls the timer backstop: one heartbeat per silence window, never one per tick', async () => {
    vi.useFakeTimers();
    const { agent, cb } = makeAgent();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    (agent as any).createQueryStream.mockReturnValue({
      handle: { close: vi.fn(), cancel: vi.fn() },
      iterator: (async function* () {
        yield { parsed: { type: 'tool_use', content: 'step', metadata: { toolName: 'gh' } } };
        await gate;
        yield { parsed: { type: 'text', content: 'done answer' }, raw: {} };
        yield { parsed: { type: 'result', content: '✅ Complete', subtype: 'success' }, raw: {} };
      })(),
    });
    try {
      await agent.processMessage({ chatId: 'hb-chat', payload: '长任务', messageId: 't102-2' });
      // Window + 10 ticks: the first due tick sends, the silence clock reset
      // must hold the rest back (a broken reset would emit ~10 heartbeats).
      await vi.advanceTimersByTimeAsync(HEARTBEAT_TIMER_SILENCE_MS + 10 * PROGRESS_HEARTBEAT_TICK_MS);
      expect(sentTexts(cb).filter(text => text.includes('⏳'))).toHaveLength(1);
      release();
      await agent.turnCompleteFor('t102-2');
    } finally {
      cleanup(agent);
      await vi.runOnlyPendingTimersAsync();
      vi.useRealTimers();
    }
  });

  it('timer backstop does not fire without liveness proof (no tool activity at all)', async () => {
    vi.useFakeTimers();
    const { agent, cb } = makeAgent();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    (agent as any).createQueryStream.mockReturnValue({
      handle: { close: vi.fn(), cancel: vi.fn() },
      // A parked stream that never ran a tool: silence is NOT evidence of work.
      iterator: (async function* () {
        await gate;
        yield { parsed: { type: 'text', content: 'quiet answer' }, raw: {} };
        yield { parsed: { type: 'result', content: '✅ Complete', subtype: 'success' }, raw: {} };
      })(),
    });
    try {
      await agent.processMessage({ chatId: 'hb-chat', payload: '任务', messageId: 't102-3' });
      await vi.advanceTimersByTimeAsync(3 * HEARTBEAT_TIMER_SILENCE_MS);
      expect(sentTexts(cb).some(text => text.includes('⏳'))).toBe(false);
      release();
      await agent.turnCompleteFor('t102-3');
    } finally {
      cleanup(agent);
      await vi.runOnlyPendingTimersAsync();
      vi.useRealTimers();
    }
  });

  it('timer backstop stays parked between turns even with stale tool counters', async () => {
    vi.useFakeTimers();
    const { agent, cb } = makeAgent();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    (agent as any).createQueryStream.mockReturnValue({
      handle: { close: vi.fn(), cancel: vi.fn() },
      iterator: (async function* () {
        // Turn 1 ends with un-heartbeated tool activity (stale counters).
        yield { parsed: { type: 'tool_use', content: 'step', metadata: { toolName: 'gh' } } };
        yield { parsed: { type: 'text', content: 'first answer' }, raw: {} };
        yield { parsed: { type: 'result', content: '✅ Complete', subtype: 'success' }, raw: {} };
        // Between turns the iterator parks — no live input.
        await gate;
        yield { parsed: { type: 'text', content: 'second answer' }, raw: {} };
        yield { parsed: { type: 'result', content: '✅ Complete', subtype: 'success' }, raw: {} };
      })(),
    });
    try {
      await agent.processMessage({ chatId: 'hb-chat', payload: 'first', messageId: 't102-4a' });
      await agent.turnCompleteFor('t102-4a');
      // Silence far beyond the window while NO turn is running: the stale
      // turnToolsSinceHeartbeat=1 must not authorize a heartbeat.
      await vi.advanceTimersByTimeAsync(3 * HEARTBEAT_TIMER_SILENCE_MS);
      expect(sentTexts(cb).some(text => text.includes('⏳'))).toBe(false);
      const second = agent.processMessage({ chatId: 'hb-chat', payload: 'second', messageId: 't102-4b' });
      release();
      await second;
      await agent.turnCompleteFor('t102-4b');
      expect(sentTexts(cb).filter(text => text.includes('second answer'))).toHaveLength(1);
      expect(sentTexts(cb).some(text => text.includes('⏳'))).toBe(false);
    } finally {
      cleanup(agent);
      await vi.runOnlyPendingTimersAsync();
      vi.useRealTimers();
    }
  });

  it('records a failed heartbeat send as failed (never silent success), keeps the turn alive and rate-bounded', async () => {
    vi.useFakeTimers();
    const { agent, cb } = makeAgent();
    cb.sendMessage.mockImplementation((_chatId: string, text: string) =>
      typeof text === 'string' && text.includes('⏳')
        ? Promise.reject(new Error('wechat channel rejected: 500'))
        : Promise.resolve(undefined));
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    (agent as any).createQueryStream.mockReturnValue({
      handle: { close: vi.fn(), cancel: vi.fn() },
      iterator: (async function* () {
        yield { parsed: { type: 'tool_use', content: 'step', metadata: { toolName: 'gh' } } };
        await gate;
        yield { parsed: { type: 'text', content: 'final answer' }, raw: {} };
        yield { parsed: { type: 'result', content: '✅ Complete', subtype: 'success' }, raw: {} };
      })(),
    });
    try {
      await agent.processMessage({ chatId: 'hb-chat', payload: '长任务', messageId: 't102-5' });
      await vi.advanceTimersByTimeAsync(HEARTBEAT_TIMER_SILENCE_MS + PROGRESS_HEARTBEAT_TICK_MS);
      // The failure is accounted at platform_result layer — not swallowed.
      const failedRows = progressRows(agent, 'platform_result').filter((row: any) => row.outcome === 'failed');
      expect(failedRows).toHaveLength(1);
      expect(failedRows[0].kind).toBe('heartbeat');
      // Best-effort contract (#5288/#5719 验收②): the turn was not killed.
      expect(sentTexts(cb).some(text => text.includes('❌ 本次请求中断'))).toBe(false);
      // No retry burst: clocks reset even on failure. The single ⏳ attempt
      // stays in mock.calls (it was attempted and rejected) — exactly one.
      await vi.advanceTimersByTimeAsync(6 * PROGRESS_HEARTBEAT_TICK_MS);
      expect(sentTexts(cb).filter(text => text.includes('⏳'))).toHaveLength(1);
      expect(progressRows(agent, 'send_attempt').filter((row: any) => row.kind === 'heartbeat')).toHaveLength(1);
      release();
      await agent.turnCompleteFor('t102-5');
      expect(sentTexts(cb).filter(text => text.includes('final answer'))).toHaveLength(1);
    } finally {
      cleanup(agent);
      await vi.runOnlyPendingTimersAsync();
      vi.useRealTimers();
    }
  });

  it('a failed commentary send is recorded, not counted as delivered progress, and cannot fail the turn', async () => {
    vi.useFakeTimers();
    const { agent, cb } = makeAgent();
    cb.sendMessage.mockImplementation((_chatId: string, text: string) =>
      text === '公开进度：正在分析' ? Promise.reject(new Error('send failed: 429')) : Promise.resolve(undefined));
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    (agent as any).createQueryStream.mockReturnValue({
      handle: { close: vi.fn(), cancel: vi.fn() },
      iterator: (async function* () {
        yield { parsed: { type: 'text', content: '公开进度：正在分析', metadata: { phase: 'commentary' } }, raw: {} };
        yield { parsed: { type: 'tool_use', content: 'SECRET-TOOL-INPUT', metadata: { toolName: 'Bash' } } };
        await gate;
        yield { parsed: { type: 'text', content: 'final answer' }, raw: {} };
        yield { parsed: { type: 'result', content: '✅ Complete', subtype: 'success' }, raw: {} };
      })(),
    });
    try {
      await agent.processMessage({ chatId: 'hb-chat', payload: '任务', messageId: 't102-6' });
      // The commentary failure is accounted (attempt + failed result).
      const failedRows = progressRows(agent, 'platform_result').filter((row: any) => row.outcome === 'failed' && row.kind === 'commentary');
      expect(failedRows).toHaveLength(1);
      // Not treated as delivered: the silence clock was NOT reset, so the
      // timer backstop still reaches its window (a false "delivered" would
      // have pushed the clock forward and suppressed this heartbeat).
      await vi.advanceTimersByTimeAsync(HEARTBEAT_TIMER_SILENCE_MS + PROGRESS_HEARTBEAT_TICK_MS);
      const heartbeats = sentTexts(cb).filter(text => text.includes('⏳'));
      expect(heartbeats).toHaveLength(1);
      expect(heartbeats[0]).not.toContain('SECRET-TOOL-INPUT');
      release();
      await agent.turnCompleteFor('t102-6');
      expect(sentTexts(cb).filter(text => text.includes('final answer'))).toHaveLength(1);
    } finally {
      cleanup(agent);
      await vi.runOnlyPendingTimersAsync();
      vi.useRealTimers();
    }
  });
});

describe('Issue #5762 (T-120): heartbeat carries a one-line "最近在做" brief', () => {
  const SECRET = 'SECRET-TOKEN-T120';
  const makeAgent = (extra: Record<string, unknown> = {}) => {
    const cb = createMockCallbacks();
    const agent = new ChatAgent({
      chatId: 'hb-chat', callbacks: cb, apiKey: 'test-key', model: 'test-model',
      apiProtocol: 'anthropic', apiBaseUrl: 'https://api.example.com', ...extra,
    });
    (agent as any).isAgentTeamsEnabled = () => false;
    return { agent, cb };
  };
  const cleanup = async (agent: ChatAgent) => {
    agent.reset();
    ChatAgent.prototype.dispose.call(agent);
    await vi.runOnlyPendingTimersAsync();
    vi.useRealTimers();
  };
  const sentTexts = (cb: ReturnType<typeof createMockCallbacks>) =>
    cb.sendMessage.mock.calls.map((call: unknown[]) => call[1]).filter((text): text is string => typeof text === 'string');
  const heartbeatsOf = (cb: ReturnType<typeof createMockCallbacks>) => sentTexts(cb).filter(text => text.includes('⏳'));
  const heartbeatRows = (agent: ChatAgent) =>
    (agent as any).logger.info.mock.calls.map(([record]: any[]) => record).filter((record: any) => record?.heartbeatIndex !== undefined);
  // A narration-silent backend: an in-progress todo, then a Bash call whose
  // body carries a credential but whose description is public-safe.
  const scenario = async function* () {
    yield { parsed: { type: 'tool_use', content: 'x', metadata: { toolName: 'TodoWrite', toolInput: { todos: [{ content: '修复 390px 表格溢出', status: 'in_progress' }] } } } };
    vi.setSystemTime(Date.now() + 6 * 60_000);
    yield { parsed: { type: 'tool_use', content: 'x', metadata: { toolName: 'Bash', toolInput: { command: `curl -H "Authorization: Bearer ${SECRET}"`, description: '校验调色板对比度' } } } };
  };

  it('default (labels) adds one bounded line from whitelisted tool metadata; the command body never shows', async () => {
    vi.useFakeTimers();
    const { agent, cb } = makeAgent();
    (agent as any).createQueryStream.mockReturnValue({ handle: { close: vi.fn(), cancel: vi.fn() }, iterator: scenario() });
    try {
      await agent.processMessage({ chatId: 'hb-chat', payload: '长任务', messageId: 't120-1' });
      await agent.turnCompleteFor('t120-1')?.catch(() => { /* iterator ends without a result */ });
      const heartbeats = heartbeatsOf(cb);
      expect(heartbeats).toHaveLength(1);
      const lines = (heartbeats[0] ?? '').split('\n');
      expect(lines).toHaveLength(3);
      expect(lines[1]).toBe('最近在做：修复 390px 表格溢出 → 校验调色板对比度（TodoWrite×1、Bash×1）');
      expect((lines[1] ?? '').length).toBeLessThanOrEqual(80);
      expect(heartbeats[0]).not.toContain(SECRET);
      expect(heartbeats[0]).not.toContain('curl');
      // Trigger/throttle wording is untouched (#5654/#5719).
      expect(lines[0]).toContain('期间完成 2 次工具调用');
      expect(lines[2]).toBe('无需干预，结果产出后会自动回复。');
      const rows = heartbeatRows(agent);
      expect(rows).toHaveLength(1);
      expect(rows[0].briefSource).toBe('bash-desc');
      expect(rows[0].briefLength).toBe((lines[1] ?? '').length);
      // kind + length only — the brief text never reaches the log (#4774).
      expect(JSON.stringify((agent as any).logger.info.mock.calls)).not.toContain('校验调色板对比度');
    } finally {
      await cleanup(agent);
    }
  });

  it('progressHeartbeat.detail=tools publishes the tool mix only', async () => {
    vi.useFakeTimers();
    const { agent, cb } = makeAgent({ progressHeartbeatDetail: 'tools' });
    (agent as any).createQueryStream.mockReturnValue({ handle: { close: vi.fn(), cancel: vi.fn() }, iterator: scenario() });
    try {
      await agent.processMessage({ chatId: 'hb-chat', payload: '长任务', messageId: 't120-2' });
      await agent.turnCompleteFor('t120-2')?.catch(() => { /* iterator ends without a result */ });
      const heartbeats = heartbeatsOf(cb);
      expect(heartbeats).toHaveLength(1);
      expect((heartbeats[0] ?? '').split('\n')[1]).toBe('最近在做：TodoWrite×1、Bash×1');
      expect(heartbeatRows(agent)[0].briefSource).toBe('tool-mix');
    } finally {
      await cleanup(agent);
    }
  });

  it('progressHeartbeat.detail=off keeps the pre-#5762 heartbeat text exactly', async () => {
    vi.useFakeTimers();
    const { agent, cb } = makeAgent({ progressHeartbeatDetail: 'off' });
    (agent as any).createQueryStream.mockReturnValue({ handle: { close: vi.fn(), cancel: vi.fn() }, iterator: scenario() });
    try {
      await agent.processMessage({ chatId: 'hb-chat', payload: '长任务', messageId: 't120-3' });
      await agent.turnCompleteFor('t120-3')?.catch(() => { /* iterator ends without a result */ });
      const heartbeats = heartbeatsOf(cb);
      expect(heartbeats).toHaveLength(1);
      expect(heartbeats[0]).not.toContain('最近在做：');
      expect(heartbeats[0]).not.toContain('\n');
      expect(heartbeats[0]?.endsWith('无需干预，结果产出后会自动回复。')).toBe(true);
      expect(heartbeatRows(agent)[0]).toMatchObject({ briefSource: 'off', briefLength: 0 });
    } finally {
      await cleanup(agent);
    }
  });

  it('timer backstop names the awaited tool once no call completed in the window (#5719)', async () => {
    vi.useFakeTimers();
    const { agent, cb } = makeAgent();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    (agent as any).createQueryStream.mockReturnValue({
      handle: { close: vi.fn(), cancel: vi.fn() },
      iterator: (async function* () {
        yield { parsed: { type: 'tool_use', content: SECRET, metadata: { toolName: 'Bash', toolInput: { command: SECRET, description: '渲染 390px 截图' } } } };
        await gate;
        yield { parsed: { type: 'tool_result', content: 'done' } };
        yield { parsed: { type: 'text', content: 'final answer' }, raw: {} };
        yield { parsed: { type: 'result', content: '✅ Complete', subtype: 'success' }, raw: {} };
      })(),
    });
    try {
      await agent.processMessage({ chatId: 'hb-chat', payload: '长任务', messageId: 't120-4' });
      await vi.advanceTimersByTimeAsync(2 * HEARTBEAT_TIMER_SILENCE_MS + PROGRESS_HEARTBEAT_TICK_MS);
      const heartbeats = heartbeatsOf(cb);
      expect(heartbeats).toHaveLength(2);
      // 1st: the call completed in this window → its label + mix.
      expect((heartbeats[0] ?? '').split('\n')[1]).toBe('最近在做：渲染 390px 截图（Bash×1）');
      // 2nd: same tool still outstanding → named, with the elapsed wait.
      expect((heartbeats[1] ?? '').split('\n')[1]).toBe('最近在做：等待「渲染 390px 截图」（Bash，已 15 分钟）');
      expect(heartbeats.every(text => !text.includes(SECRET))).toBe(true);
      expect(heartbeatRows(agent).map((row: any) => row.briefSource)).toEqual(['bash-desc', 'bash-desc']);
      release();
      await agent.turnCompleteFor('t120-4');
      expect(sentTexts(cb).filter(text => text.includes('final answer'))).toHaveLength(1);
    } finally {
      await cleanup(agent);
    }
  });

  it.each(['p2p', 'group', 'topic'])('chatType=%s gets the same brief line (验收⑦)', async (chatType) => {
    vi.useFakeTimers();
    const { agent, cb } = makeAgent();
    (agent as any).createQueryStream.mockReturnValue({ handle: { close: vi.fn(), cancel: vi.fn() }, iterator: scenario() });
    const messageId = `t120-5-${chatType}`;
    try {
      await agent.processMessage({ chatId: 'hb-chat', payload: '长任务', messageId, chatType } as any);
      await agent.turnCompleteFor(messageId)?.catch(() => { /* iterator ends without a result */ });
      const heartbeats = heartbeatsOf(cb);
      expect(heartbeats).toHaveLength(1);
      expect((heartbeats[0] ?? '').split('\n')[1]).toBe('最近在做：修复 390px 表格溢出 → 校验调色板对比度（TodoWrite×1、Bash×1）');
      expect(heartbeats[0]).not.toContain(SECRET);
    } finally {
      await cleanup(agent);
    }
  });
});

describe('user-visible delivery names its task (#5788 ②)', () => {
  it('enters the delivering run as delivery task scope around the send and leaves it afterwards', async () => {
    const callbacks = createMockCallbacks();
    const seenInSend: Array<string | undefined> = [];
    callbacks.sendMessage.mockImplementation(() => { seenInSend.push(currentDeliveryTaskId()); return Promise.resolve(); });
    const agent = new ChatAgent({ chatId: 'task-scope', callbacks, apiKey: 'key', model: 'model' });
    try {
      (agent as any).activeLifecycleContext = { traceId: 'task-scope:m-1', runId: 'run-42', sourceMessageId: 'm-1' };
      expect(await (agent as any).deliverUserVisible('task-scope', 'final reply')).toBe(true);
      expect(seenInSend).toEqual(['run-42']);
      // Scope is the send's async chain only — the next tick sees no task.
      await new Promise(resolve => setImmediate(resolve));
      expect(currentDeliveryTaskId()).toBeUndefined();
      // A send outside any run context still carries a (generated) task id, never undefined.
      (agent as any).activeLifecycleContext = undefined;
      expect(await (agent as any).deliverUserVisible('task-scope', 'orphan reply')).toBe(true);
      expect(seenInSend[1]).toMatch(/^[0-9a-f-]{36}$/);
    } finally {
      agent.reset();
      ChatAgent.prototype.dispose.call(agent);
    }
  });
});

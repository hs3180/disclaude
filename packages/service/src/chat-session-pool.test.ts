/**
 * Tests for ChatSessionPool (packages/service/src/chat-session-pool.ts)
 *
 * Issue #1617: Add unit tests for ChatSessionPool.
 *
 * Tests cover:
 * 1. getOrCreateChatAgent() creates new agents and returns cached ones
 * 2. getOrCreateChatAgent() passes options (messageBuilderOptions, cwdProvider) to factory
 * 3. reset() disposes and removes a specific agent
 * 4. reset() is no-op for non-existent chatId
 * 5. stop() delegates to agent.stop() and returns result
 * 6. stop() returns false for non-existent chatId
 * 7. disposeAll() disposes all agents and clears the pool
 * 8. disposeAll() on empty pool is safe
 */

import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { AgentQueryOptions, CwdProvider } from '@disclaude/core';

// Issue #4256: mock createLogger so logPoolSnapshot() output is observable in
// tests without a real pino instance. vi.hoisted() makes mockLogger available
// to the (hoisted) module mock factory before evaluation.
const { mockLogger } = vi.hoisted(() => ({
  mockLogger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    trace: vi.fn(),
    fatal: vi.fn(),
    child: vi.fn().mockReturnThis(),
  },
}));
vi.mock('@disclaude/core', async (importOriginal) => {
  // Issue #4587 (part 2): buildSessionKey / chatIdOfSessionKey are pure
  // functions with no dependencies — pull the real implementations from core
  // instead of re-implementing them here (PR #4590 review N4), and stub only
  // the logger.
  const actual = await importOriginal<typeof import('@disclaude/core')>();
  return {
    ...actual,
    createLogger: () => mockLogger,
    // Preset tests supply their own maps; legacy pool tests need no presets.
    // Developer config must not change the factory arguments or reset routing.
    Config: class extends actual.Config {
      static getAgentRuntimes() {
        return undefined;
      }
    },
  };
});

// Track mock agent instances for assertions
// Issue #4620: mock now carries turnStartedAtMs (0 = not set; tests that
// exercise the observation-based fallback leave it 0/undefined).
const mockAgents: Map<
  string,
  {
    dispose: ReturnType<typeof vi.fn>;
    stop: ReturnType<typeof vi.fn>;
    steer: ReturnType<typeof vi.fn>;
    updateCallbacks: ReturnType<typeof vi.fn>;
    interruptForServiceRestart: ReturnType<typeof vi.fn>;
    taskComplete?: Promise<void>;
    isBusy: boolean;
    turnStartedAtMs?: number;
    lastActivityAt?: number;
    lastActivityType?: string;
    hasPendingWork?: boolean;
    pendingWorkContext?: {
      runId?: string;
      sourceMessageId?: string;
      traceId?: string;
      threadRootId?: string;
    };
  }
> = new Map();

// Mock AgentFactory
vi.mock('./agents/factory.js', () => ({
  AgentFactory: {
    resolveConfig: vi.fn((options: { model: string; apiProtocol?: 'anthropic' | 'openai' }) => ({
      apiKey: 'test-key',
      model: options.model,
      apiProtocol: options.apiProtocol ?? 'anthropic',
    })),
    createChatAgent: vi.fn(
      (_name: string, chatId: string, _callbacks: unknown, _options?: unknown) => {
        const agent = {
          dispose: vi.fn(),
          reset: vi.fn(),
          stop: vi.fn().mockReturnValue(true),
          steer: vi.fn().mockResolvedValue({ ok: false, error: 'unsupported' }),
          updateCallbacks: vi.fn().mockReturnValue(true),
          interruptForServiceRestart: vi.fn().mockResolvedValue(undefined),
          beginServiceShutdown: vi.fn(),
          taskComplete: undefined as Promise<void> | undefined,
          isBusy: false,
          hasPendingWork: false,
          turnStartedAtMs: 0,
        };
        mockAgents.set(chatId, agent);
        return agent;
      }
    ),
  },
}));

import { AgentFactory, type AgentCreateOptions } from './agents/factory.js';
import { ChatSessionPool, chatIdOfSessionKey } from './chat-session-pool.js';
import { AgentSelectionStore } from './agent-selection-store.js';

// Helper to create mock ChatAgentCallbacks
const createMockCallbacks = () => ({
  sendMessage: vi.fn().mockResolvedValue(undefined),
  sendCard: vi.fn().mockResolvedValue(undefined),
  sendFile: vi.fn().mockResolvedValue(undefined),
  onDone: vi.fn().mockResolvedValue(undefined),
});

describe('ChatSessionPool', () => {
  it('forwards host query hooks with the original chat identity across topic sessions', () => {
    const configureQueryOptions = vi.fn((options: AgentQueryOptions, chatId: string) => ({
      ...options,
      systemPrompt: `host:${chatId}`,
    }));
    const pool = new ChatSessionPool({ configureQueryOptions });
    try {
      pool.getOrCreateChatAgent('hook-chat', createMockCallbacks(), 'hook-topic');
      const options = vi
        .mocked(AgentFactory.createChatAgent)
        .mock.calls.at(-1)![3] as AgentCreateOptions;
      const original: AgentQueryOptions = { cwd: '/fixture/project', settingSources: ['project'] };
      expect(options.configureQueryOptions?.(original)).toEqual({
        ...original,
        systemPrompt: 'host:hook-chat',
      });
      expect(configureQueryOptions).toHaveBeenCalledExactlyOnceWith(original, 'hook-chat');
    } finally {
      pool.disposeAll();
    }
  });
  it.each(['resolver', 'provider'] as const)(
    'pins isolated execution to its original directory (%s)',
    (mode) => {
      const root = mkdtempSync(join(tmpdir(), 'isolated-directory-'));
      const first = join(root, 'first'),
        second = join(root, 'second');
      mkdirSync(first);
      mkdirSync(second);
      let active = first;
      const cwdProvider = () => active;
      const pool = new ChatSessionPool({
        cwdProvider,
        ...(mode === 'resolver'
          ? {
              cwdResolver: () => ({
                effectiveCwd: active,
                boundWorkingDir: active,
                reason: 'bound' as const,
              }),
            }
          : {}),
      });
      try {
        const callbacks = createMockCallbacks();
        pool.getOrCreateChatAgent('directory-chat', callbacks);
        const userOptions = vi
          .mocked(AgentFactory.createChatAgent)
          .mock.calls.at(-1)![3] as AgentCreateOptions;
        pool.getOrCreateChatAgent('directory-chat', callbacks, undefined, {
          id: 'execution:fixed',
          releaseAfterTurn: true,
        });
        const taskOptions = vi
          .mocked(AgentFactory.createChatAgent)
          .mock.calls.at(-1)![3] as AgentCreateOptions;
        active = second;
        expect(userOptions.cwdProvider?.('directory-chat')).toBe(second);
        expect(taskOptions.cwdProvider?.('directory-chat')).toBe(first);
        expect(taskOptions.cwdResolver?.('directory-chat')).toEqual({
          effectiveCwd: first,
          boundWorkingDir: first,
          reason: 'bound',
        });
        rmSync(first, { recursive: true });
        expect(taskOptions.cwdResolver?.('directory-chat')).toEqual({
          effectiveCwd: first,
          boundWorkingDir: first,
          reason: 'bound-missing',
        });
        mkdirSync(first);
        expect(taskOptions.cwdResolver?.('directory-chat')?.reason).toBe('bound');
      } finally {
        pool.disposeAll();
        rmSync(root, { recursive: true, force: true });
      }
    }
  );

  it('does not pin a workspace fallback when the original binding is already missing', () => {
    const root = mkdtempSync(join(tmpdir(), 'isolated-missing-'));
    const missing = join(root, 'missing');
    const pool = new ChatSessionPool({
      cwdResolver: () => ({
        effectiveCwd: root,
        boundWorkingDir: missing,
        reason: 'bound-missing',
      }),
    });
    try {
      pool.getOrCreateChatAgent('missing-chat', createMockCallbacks(), undefined, {
        id: 'execution:missing',
      });
      const options = vi
        .mocked(AgentFactory.createChatAgent)
        .mock.calls.at(-1)![3] as AgentCreateOptions;
      expect(options.cwdProvider?.('missing-chat')).toBe(missing);
      expect(options.cwdResolver?.('missing-chat')).toEqual({
        effectiveCwd: missing,
        boundWorkingDir: missing,
        reason: 'bound-missing',
      });
    } finally {
      pool.disposeAll();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('isolates repeated scheduled ticks and preserves the user agent and delivery chat (#4812)', () => {
    const pool = new ChatSessionPool();
    const callbacks = createMockCallbacks();
    const user = pool.getOrCreateChatAgent('chat-1', callbacks);
    const a = pool.getOrCreateChatAgent('chat-1', callbacks, undefined, {
      id: 'execution:tick-a',
      releaseAfterTurn: true,
      skipHistory: false,
      model: 'task-model',
    });
    const b = pool.getOrCreateChatAgent('chat-1', callbacks, undefined, {
      id: 'execution:tick-b',
      releaseAfterTurn: true,
      skipHistory: true,
    });
    expect(a).not.toBe(b);
    expect(a).not.toBe(user);
    expect(pool.get('chat-1')).toBe(user);
    expect(AgentFactory.createChatAgent).toHaveBeenCalledWith(
      'pilot',
      'chat-1',
      callbacks,
      expect.objectContaining({
        sdkSessionKey: 'chat-1::execution:tick-a',
        skipHistory: false,
        model: 'task-model',
      })
    );
    expect(AgentFactory.createChatAgent).toHaveBeenCalledWith(
      'pilot',
      'chat-1',
      callbacks,
      expect.objectContaining({ sdkSessionKey: 'chat-1::execution:tick-b', skipHistory: true })
    );
    expect(() =>
      pool.getOrCreateChatAgent('chat-1', callbacks, undefined, {
        id: 'execution:tick-a',
        releaseAfterTurn: true,
        skipHistory: false,
      })
    ).toThrow('already owns');
    pool.releaseChatAgent('chat-1', 'execution:tick-b', b);
    expect(b.reset).toHaveBeenCalledOnce();
    expect(b.dispose).toHaveBeenCalledOnce();
    expect(user.dispose).not.toHaveBeenCalled();
    expect(a.dispose).not.toHaveBeenCalled();
    pool.releaseChatAgent('chat-1', 'execution:tick-a', a);
    pool.releaseChatAgent('chat-1', 'execution:tick-a', a);
    expect(a.dispose).toHaveBeenCalledOnce();
    expect(pool.get('chat-1')).toBe(user);
    pool.disposeAll();
  });

  it('applies temporary model/history overrides through the same preset-aware factory', () => {
    const pool = new ChatSessionPool({
      agentRuntimes: {
        default: { apiKey: 'test-key', llm: 'test', agentBackend: 'codex', model: 'gpt-5.6' },
      },
    });
    const callbacks = createMockCallbacks();
    const user = pool.getOrCreateChatAgent('chat-1', callbacks);
    const task = pool.getOrCreateChatAgent('chat-1', callbacks, undefined, {
      id: 'execution:model-override',
      model: 'gpt-5.6-mini',
      skipHistory: true,
      releaseAfterTurn: true,
    });
    expect(AgentFactory.createChatAgent).toHaveBeenLastCalledWith(
      'pilot',
      'chat-1',
      callbacks,
      expect.objectContaining({
        apiKey: 'test-key',
        llm: 'test',
        agentBackend: 'codex',
        model: 'gpt-5.6-mini',
        skipHistory: true,
        sdkSessionKey: 'chat-1::execution:model-override',
      })
    );
    expect(pool.getActiveAgentRuntime('chat-1')).toMatchObject({
      name: 'default',
      model: 'gpt-5.6',
    });
    pool.releaseChatAgent('chat-1', 'execution:model-override', task);
    expect(pool.get('chat-1')).toBe(user);
    expect(user.dispose).not.toHaveBeenCalled();
    pool.disposeAll();
  });

  it('rejects an empty temporary scope before creating an agent', () => {
    const pool = new ChatSessionPool();
    expect(() =>
      pool.getOrCreateChatAgent('chat-1', createMockCallbacks(), undefined, { id: '' })
    ).toThrow('nonempty');
    pool.disposeAll();
  });
  beforeEach(() => {
    vi.clearAllMocks();
    mockAgents.clear();
  });

  // ==========================================================================
  // getOrCreateChatAgent()
  // ==========================================================================

  describe('named runtime presets', () => {
    const presets = {
      default: {
        apiKey: 'test-key',
        llm: 'test',
        agentBackend: 'claude' as const,
        model: 'claude-sonnet',
      },
      fast: {
        apiKey: 'test-key',
        llm: 'test',
        agentBackend: 'claude' as const,
        model: 'claude-haiku',
      },
    };

    it('passes the resolved target configuration into the backend preflight', () => {
      const validateRuntimeBackend = vi.fn().mockReturnValue({ available: true });
      const pool = new ChatSessionPool({ agentRuntimes: presets, validateRuntimeBackend });
      try {
        expect(pool.switchAgentRuntime('chat-selected', 'fast')).toMatchObject({ ok: true });
        expect(validateRuntimeBackend).toHaveBeenCalledExactlyOnceWith('claude', {
          apiKey: 'test-key',
          model: 'claude-haiku',
          apiProtocol: 'anthropic',
        });
      } finally {
        pool.disposeAll();
      }
    });

    it('passes the default preset through the real pool-to-factory creation path', () => {
      const pool = new ChatSessionPool({
        agentRuntimes: presets,
        validateRuntimeBackend: () => ({ available: true }),
      });
      const callbacks = createMockCallbacks();
      pool.getOrCreateChatAgent('chat-default', callbacks);

      expect(AgentFactory.createChatAgent).toHaveBeenCalledWith(
        'pilot',
        'chat-default',
        callbacks,
        expect.objectContaining({
          apiKey: 'test-key',
          llm: 'test',
          agentBackend: 'claude',
          model: 'claude-sonnet',
        })
      );
      expect(pool.getActiveAgentRuntime('chat-default')).toEqual({
        name: 'default',
        agentBackend: 'claude',
        model: 'claude-sonnet',
      });
    });

    it('surfaces the pinned reasoning effort through the same selection API (#4914)', () => {
      const withEffort = {
        ...presets,
        deep: { apiKey: 'test-key', llm: 'test', agentBackend: 'codex' as const, model: 'gpt-5.1', reasoningEffort: 'high' as const },
      };
      const pool = new ChatSessionPool({ agentRuntimes: withEffort, validateRuntimeBackend: () => ({ available: true }) });
      try {
        expect(pool.listAgentRuntimes().find(p => p.name === 'deep')).toEqual({
          name: 'deep', agentBackend: 'codex', model: 'gpt-5.1', reasoningEffort: 'high',
        });
        expect(pool.switchAgentRuntime('chat-effort', 'deep')).toMatchObject({
          ok: true, active: { name: 'deep', reasoningEffort: 'high' },
        });
        expect(pool.getActiveAgentRuntime('chat-effort')).toEqual({
          name: 'deep', agentBackend: 'codex', model: 'gpt-5.1', reasoningEffort: 'high',
        });
      } finally { pool.disposeAll(); }
    });

    it('resolves per-channel defaults with /agent use taking precedence, across restart', () => {
      // Mirrors the wired per-app resolver: named declarations register as
      // `feishu:<name>` channel ids whose `agent` default lives under the
      // bare declaration key in `channels` (#5254) — one resolution path.
      const channelDefaults: Record<string, string> = { personal: 'fast', work: 'default' };
      const defaultFor = (chatId: string): string | undefined => {
        const channel = /^feishu:([^:]+):/.exec(chatId)?.[1];
        return channel ? channelDefaults[channel] : undefined;
      };
      const callbacks = createMockCallbacks();
      const first = new ChatSessionPool({
        agentRuntimes: presets,
        defaultAgentRuntimeForChat: defaultFor,
        validateRuntimeBackend: () => ({ available: true }),
      });
      try {
        first.getOrCreateChatAgent('feishu:personal:oc_same', callbacks);
        first.getOrCreateChatAgent('feishu:work:oc_same', callbacks);
        expect(AgentFactory.createChatAgent).toHaveBeenNthCalledWith(
          1,
          'pilot',
          'feishu:personal:oc_same',
          callbacks,
          expect.objectContaining({ model: 'claude-haiku' })
        );
        expect(AgentFactory.createChatAgent).toHaveBeenNthCalledWith(
          2,
          'pilot',
          'feishu:work:oc_same',
          callbacks,
          expect.objectContaining({ model: 'claude-sonnet' })
        );
        expect(first.switchAgentRuntime('feishu:work:oc_same', 'fast')).toMatchObject({ ok: true });
        expect(first.getActiveAgentRuntime('feishu:work:oc_same')?.name).toBe('fast');
      } finally {
        first.disposeAll();
      }

      // A restarted process keeps the configured app default; the in-memory
      // /agent use selection is intentionally not persisted.
      const second = new ChatSessionPool({
        agentRuntimes: presets,
        defaultAgentRuntimeForChat: defaultFor,
        validateRuntimeBackend: () => ({ available: true }),
      });
      try {
        second.getOrCreateChatAgent('feishu:work:oc_same', callbacks);
        expect(second.getActiveAgentRuntime('feishu:work:oc_same')?.name).toBe('default');
      } finally {
        second.disposeAll();
      }
    });

    it('isolates selections by chat and atomically replaces only the selected chat', () => {
      const pool = new ChatSessionPool({
        agentRuntimes: presets,
        validateRuntimeBackend: () => ({ available: true }),
      });
      const callbacksA = createMockCallbacks();
      const callbacksB = createMockCallbacks();
      const oldA = pool.getOrCreateChatAgent('chat-a', callbacksA);
      const oldB = pool.getOrCreateChatAgent('chat-b', callbacksB);

      expect(pool.switchAgentRuntime('chat-a', 'fast')).toMatchObject({ ok: true });
      expect(oldA.dispose).toHaveBeenCalledOnce();
      expect(oldB.dispose).not.toHaveBeenCalled();
      expect(pool.getActiveAgentRuntime('chat-a')?.name).toBe('fast');
      expect(pool.getActiveAgentRuntime('chat-b')?.name).toBe('default');
      expect(AgentFactory.createChatAgent).toHaveBeenLastCalledWith(
        'pilot',
        'chat-a',
        callbacksA,
        expect.objectContaining({ model: 'claude-haiku', skipHistory: true })
      );
    });

    it('switches one topic thread with its composite native session key', () => {
      const pool = new ChatSessionPool({
        agentRuntimes: presets,
        validateRuntimeBackend: () => ({ available: true }),
      });
      const callbacks = createMockCallbacks();
      const oldA = pool.getOrCreateChatAgent('chat-topic', callbacks, 'thread-a');
      const oldB = pool.getOrCreateChatAgent('chat-topic', callbacks, 'thread-b');
      expect(pool.switchAgentRuntime('chat-topic', 'fast', undefined, 'thread-a')).toMatchObject({ ok: true });
      expect(oldA.dispose).toHaveBeenCalledOnce();
      expect(oldB.dispose).not.toHaveBeenCalled();
      expect(AgentFactory.createChatAgent).toHaveBeenLastCalledWith(
        'pilot',
        'chat-topic',
        callbacks,
        expect.objectContaining({ model: 'claude-haiku', sdkSessionKey: 'chat-topic::thread-a' })
      );
    });

    it('keeps the accepted delivery callbacks after a duplicate temporary session is rejected', () => {
      const pool = new ChatSessionPool({
        agentRuntimes: presets,
        validateRuntimeBackend: () => ({ available: true }),
      });
      const accepted = createMockCallbacks();
      const rejected = createMockCallbacks();
      const scope = 'execution:research-a';
      const original = pool.getOrCreateChatAgent('chat-project', accepted, undefined, {
        id: scope,
        releaseAfterTurn: true,
      });
      try {
        expect(() =>
          pool.getOrCreateChatAgent('chat-project', rejected, undefined, {
            id: scope,
            releaseAfterTurn: true,
          })
        ).toThrow('already owns');
        expect(original.updateCallbacks).not.toHaveBeenCalled();
        expect(pool.switchAgentRuntime('chat-project', 'fast', undefined, scope)).toMatchObject({ ok: true });
        const lastCall = vi.mocked(AgentFactory.createChatAgent).mock.calls.at(-1);
        expect(lastCall?.[2]).toBe(accepted);
      } finally {
        pool.disposeAll();
      }
    });

    it('rejects a busy switch and preserves the old agent and selection', () => {
      const pool = new ChatSessionPool({
        agentRuntimes: presets,
        validateRuntimeBackend: () => ({ available: true }),
      });
      const old = pool.getOrCreateChatAgent('chat-busy', createMockCallbacks());
      const mutableOld = mockAgents.get('chat-busy');
      if (!mutableOld) {
        throw new Error('expected mock agent');
      }
      mutableOld.isBusy = true;

      expect(pool.switchAgentRuntime('chat-busy', 'fast')).toEqual({
        ok: false,
        error:
          'The current chat is busy; wait for the response or use /stop before switching runtimes',
      });
      expect(old.dispose).not.toHaveBeenCalled();
      expect(pool.get('chat-busy')).toBe(old);
      expect(pool.getActiveAgentRuntime('chat-busy')?.name).toBe('default');
    });

    it('rejects an unavailable backend before replacing the old agent', () => {
      const pool = new ChatSessionPool({
        agentRuntimes: presets,
        validateRuntimeBackend: () => ({ available: false, unavailableReason: 'login required' }),
      });
      const old = pool.getOrCreateChatAgent('chat-unavailable', createMockCallbacks());
      expect(pool.switchAgentRuntime('chat-unavailable', 'fast')).toEqual({
        ok: false,
        error: 'Agent runtime "fast" is unavailable: login required',
      });
      expect(pool.get('chat-unavailable')).toBe(old);
      expect(old.dispose).not.toHaveBeenCalled();
    });

    it('contains a failed backend factory/probe and retains the old session', () => {
      const pool = new ChatSessionPool({
        agentRuntimes: presets,
        validateRuntimeBackend: () => {
          throw new Error('token=private-backend-detail');
        },
      });
      const old = pool.getOrCreateChatAgent('chat-probe-failed', createMockCallbacks());
      const result = pool.switchAgentRuntime('chat-probe-failed', 'fast');
      expect(result).toMatchObject({
        ok: false,
        error: expect.stringContaining('current session is unchanged'),
      });
      expect(JSON.stringify(result)).not.toContain('private-backend-detail');
      expect(pool.getOrCreateChatAgent('chat-probe-failed', createMockCallbacks())).toBe(old);
      expect(old.dispose).not.toHaveBeenCalled();
    });

    it('preserves the old agent when candidate construction fails', () => {
      const pool = new ChatSessionPool({
        agentRuntimes: presets,
        validateRuntimeBackend: () => ({ available: true }),
      });
      const old = pool.getOrCreateChatAgent('chat-fail', createMockCallbacks());
      vi.mocked(AgentFactory.createChatAgent).mockImplementationOnce(() => {
        throw new Error('candidate rejected');
      });

      expect(pool.switchAgentRuntime('chat-fail', 'fast')).toEqual({
        ok: false,
        error: 'Could not activate agent runtime "fast": candidate rejected',
      });
      expect(old.dispose).not.toHaveBeenCalled();
      expect(pool.get('chat-fail')).toBe(old);
      expect(pool.getActiveAgentRuntime('chat-fail')?.name).toBe('default');
    });

    it('releases evicted callbacks while preserving the selected preset', () => {
      const pool = new ChatSessionPool({
        agentRuntimes: presets,
        validateRuntimeBackend: () => ({ available: true }),
        idleTimeoutMs: 1,
      });
      const oldCallbacks = createMockCallbacks();
      pool.getOrCreateChatAgent('chat-evicted', oldCallbacks);
      pool.evictIdleAgents(Date.now() + 100);

      // With no live agent/callback, switching records the next-session choice
      // but must not construct a candidate using the stale channel closure.
      expect(pool.switchAgentRuntime('chat-evicted', 'fast')).toMatchObject({
        ok: true,
        active: { name: 'fast' },
      });
      expect(AgentFactory.createChatAgent).toHaveBeenCalledTimes(1);

      const newCallbacks = createMockCallbacks();
      pool.getOrCreateChatAgent('chat-evicted', newCallbacks);
      expect(AgentFactory.createChatAgent).toHaveBeenLastCalledWith(
        'pilot',
        'chat-evicted',
        newCallbacks,
        expect.objectContaining({ model: 'claude-haiku' })
      );
      expect(pool.getActiveAgentRuntime('chat-evicted')?.name).toBe('fast');
    });

    it('releases reset callbacks while preserving the selected preset', () => {
      const pool = new ChatSessionPool({
        agentRuntimes: presets,
        validateRuntimeBackend: () => ({ available: true }),
      });
      pool.getOrCreateChatAgent('chat-reset', createMockCallbacks());
      expect(pool.switchAgentRuntime('chat-reset', 'fast')).toMatchObject({ ok: true });
      pool.reset('chat-reset');

      const callsBeforeSelection = vi.mocked(AgentFactory.createChatAgent).mock.calls.length;
      expect(pool.switchAgentRuntime('chat-reset', 'fast')).toMatchObject({ ok: true });
      expect(AgentFactory.createChatAgent).toHaveBeenCalledTimes(callsBeforeSelection);
      expect(pool.getActiveAgentRuntime('chat-reset')?.name).toBe('fast');
    });
  });

  describe('scheduled harness overrides (Issue #5731)', () => {
    const harnessPresets = {
      default: { apiKey: 'claude-key', llm: 'claude-binding', agentBackend: 'claude' as const, model: 'claude-sonnet', apiProtocol: 'anthropic' as const },
      fast: { apiKey: 'claude-key', llm: 'claude-binding', agentBackend: 'claude' as const, model: 'claude-haiku', apiProtocol: 'anthropic' as const },
      native: { apiKey: '', llm: 'codex-binding', agentBackend: 'codex' as const, model: 'gpt-6-luna' },
    };

    it.each([
      { name: 'default', backend: 'claude' as const, model: 'claude-opus-4-6' },
      { name: 'native', backend: 'codex' as const, model: 'gpt-6-codex' },
    ])('validates and creates an isolated execution with the requested %s runtime', ({ name, backend, model }) => {
      const validateRuntimeBackend = vi.fn().mockReturnValue({ available: true });
      const pool = new ChatSessionPool({ agentRuntimes: harnessPresets, validateRuntimeBackend });
      try {
        const callbacks = createMockCallbacks();
        const user = pool.getOrCreateChatAgent('chat-harness', callbacks);
        expect(pool.switchAgentRuntime('chat-harness', 'fast')).toMatchObject({ ok: true });
        vi.mocked(AgentFactory.createChatAgent).mockClear();
        validateRuntimeBackend.mockClear();

        const task = pool.getOrCreateChatAgent('chat-harness', callbacks, undefined, {
          id: `execution:${name}`, harness: name, model, skipHistory: true, releaseAfterTurn: true,
        });

        expect(task).not.toBe(user);
        expect(validateRuntimeBackend).toHaveBeenCalledExactlyOnceWith(backend, {
          apiKey: 'test-key', model, apiProtocol: 'anthropic',
        });
        expect(AgentFactory.createChatAgent).toHaveBeenLastCalledWith(
          'pilot', 'chat-harness', callbacks,
          expect.objectContaining({
            agentBackend: backend,
            model,
            settings: expect.objectContaining({ model }),
            sdkSessionKey: `chat-harness::execution:${name}`,
          }),
        );
        pool.releaseChatAgent('chat-harness', `execution:${name}`, task);
        expect(pool.get('chat-harness')).not.toBe(user);
        expect(pool.getActiveAgentRuntime('chat-harness')?.name).toBe('fast');
      } finally { pool.disposeAll(); }
    });

    it('preserves the chat binding and the default runtime around a borrowed harness', () => {
      const pool = new ChatSessionPool({ agentRuntimes: harnessPresets, validateRuntimeBackend: () => ({ available: true }) });
      try {
        const callbacks = createMockCallbacks();
        const defaultUser = pool.getOrCreateChatAgent('chat-binding', callbacks);
        expect(pool.switchAgentRuntime('chat-binding', 'fast')).toMatchObject({ ok: true });
        const fastUser = pool.getOrCreateChatAgent('chat-binding', callbacks);
        expect(fastUser).not.toBe(defaultUser);

        const unspecified = pool.getOrCreateChatAgent('chat-binding', callbacks, undefined, {
          id: 'execution:unspecified', model: 'claude-haiku', skipHistory: true, releaseAfterTurn: true,
        });
        expect(AgentFactory.createChatAgent).toHaveBeenLastCalledWith(
          'pilot', 'chat-binding', callbacks,
          expect.objectContaining({ agentBackend: 'claude', model: 'claude-haiku' }),
        );
        pool.releaseChatAgent('chat-binding', 'execution:unspecified', unspecified);

        const borrowed = pool.getOrCreateChatAgent('chat-binding', callbacks, undefined, {
          id: 'execution:codex', harness: 'native', model: 'gpt-6-luna', skipHistory: true, releaseAfterTurn: true,
        });
        pool.releaseChatAgent('chat-binding', 'execution:codex', borrowed);

        expect(pool.get('chat-binding')).toBe(fastUser);
        expect(fastUser.dispose).not.toHaveBeenCalled();
        expect(pool.getActiveAgentRuntime('chat-binding')?.name).toBe('fast');
        const otherChat = pool.getOrCreateChatAgent('chat-global', callbacks);
        expect(AgentFactory.createChatAgent).toHaveBeenLastCalledWith(
          'pilot', 'chat-global', callbacks,
          expect.objectContaining({ agentBackend: 'claude', model: 'claude-sonnet' }),
        );
        expect(pool.getActiveAgentRuntime('chat-global')?.name).toBe('default');
        expect(otherChat).toBeDefined();
      } finally { pool.disposeAll(); }
    });

    it('validates the model with the selected harness rules, not the chat binding', () => {
      const pool = new ChatSessionPool({ agentRuntimes: harnessPresets, validateRuntimeBackend: () => ({ available: true }) });
      try {
        const callbacks = createMockCallbacks();
        expect(pool.switchAgentRuntime('chat-model-rules', 'native')).toMatchObject({ ok: true });
        pool.getOrCreateChatAgent('chat-model-rules', callbacks);
        vi.mocked(AgentFactory.createChatAgent).mockClear();

        const claudeTask = pool.getOrCreateChatAgent('chat-model-rules', callbacks, undefined, {
          id: 'execution:claude-model', harness: 'default', model: 'claude-sonnet-4-5', releaseAfterTurn: true,
        });
        expect(AgentFactory.createChatAgent).toHaveBeenLastCalledWith(
          'pilot', 'chat-model-rules', callbacks,
          expect.objectContaining({ agentBackend: 'claude', model: 'claude-sonnet-4-5' }),
        );
        pool.releaseChatAgent('chat-model-rules', 'execution:claude-model', claudeTask);

        expect(() => pool.getOrCreateChatAgent('chat-model-rules', callbacks, undefined, {
          id: 'execution:codex-model', harness: 'native', model: 'claude-sonnet-4-5', releaseAfterTurn: true,
        })).toThrow(/Codex\/ChatGPT model identifier/);
        expect(pool.get('chat-model-rules', 'execution:codex-model')).toBeUndefined();
        expect(pool.getActiveAgentRuntime('chat-model-rules')?.name).toBe('native');
      } finally { pool.disposeAll(); }
    });

    it.each([
      ['without a runtime registry', undefined],
      ['with an unconfigured name', harnessPresets],
    ])('rejects an unknown harness explicitly %s', (_case, presets) => {
      const pool = new ChatSessionPool({
        ...(presets ? { agentRuntimes: presets } : {}),
        validateRuntimeBackend: () => ({ available: true }),
      });
      try {
        expect(() => pool.getOrCreateChatAgent('chat-unknown', createMockCallbacks(), undefined, {
          id: 'execution:unknown', harness: 'missing-runtime', releaseAfterTurn: true,
        })).toThrow(/Unknown scheduled harness "missing-runtime"/);
        expect(AgentFactory.createChatAgent).not.toHaveBeenCalled();
        expect(pool.get('chat-unknown')).toBeUndefined();
        expect(pool.get('chat-unknown', 'execution:unknown')).toBeUndefined();
        if (presets) {
          expect(pool.getActiveAgentRuntime('chat-unknown')?.name).toBe('default');
        }
      } finally { pool.disposeAll(); }
    });

    it('rejects an unavailable harness before creating or recording any execution state', () => {
      const pool = new ChatSessionPool({
        agentRuntimes: harnessPresets,
        validateRuntimeBackend: (_backend, config) => config.model === 'gpt-6-luna'
          ? { available: false, unavailableReason: 'ChatGPT login required' }
          : { available: true },
      });
      try {
        const callbacks = createMockCallbacks();
        const user = pool.getOrCreateChatAgent('chat-unavailable-harness', callbacks);
        vi.mocked(AgentFactory.createChatAgent).mockClear();

        expect(() => pool.getOrCreateChatAgent('chat-unavailable-harness', callbacks, undefined, {
          id: 'execution:unavailable', harness: 'native', releaseAfterTurn: true,
        })).toThrow('Scheduled harness "native" is unavailable: ChatGPT login required');
        expect(AgentFactory.createChatAgent).not.toHaveBeenCalled();
        expect(pool.get('chat-unavailable-harness')).toBe(user);
        expect(pool.get('chat-unavailable-harness', 'execution:unavailable')).toBeUndefined();
        expect(user.dispose).not.toHaveBeenCalled();
      } finally { pool.disposeAll(); }
    });

    it('validates a model-only override under the runtime resolved from the #5476 chain (#5731)', () => {
      const root = mkdtempSync(join(tmpdir(), 'selection-store-'));
      const selections = new AgentSelectionStore(join(root, 'agent-selections.json'));
      selections.set('chat-model-only', 'native', 'tester');
      const pool = new ChatSessionPool({
        agentRuntimes: harnessPresets,
        agentSelections: selections,
        validateRuntimeBackend: () => ({ available: true }),
      });
      try {
        const callbacks = createMockCallbacks();
        expect(pool.getActiveAgentRuntime('chat-model-only')?.name).toBe('native');

        expect(() => pool.getOrCreateChatAgent('chat-model-only', callbacks, undefined, {
          id: 'execution:bad-model', model: 'claude-sonnet-4-5', releaseAfterTurn: true,
        })).toThrow(/Invalid scheduled model override for agent runtime "native": .*Codex\/ChatGPT model identifier/);
        expect(AgentFactory.createChatAgent).not.toHaveBeenCalled();
        expect(pool.get('chat-model-only', 'execution:bad-model')).toBeUndefined();
        expect(selections.get('chat-model-only')?.presetName).toBe('native');

        const task = pool.getOrCreateChatAgent('chat-model-only', callbacks, undefined, {
          id: 'execution:gpt-model', model: 'gpt-6-codex', releaseAfterTurn: true,
        });
        expect(AgentFactory.createChatAgent).toHaveBeenLastCalledWith(
          'pilot', 'chat-model-only', callbacks,
          expect.objectContaining({ agentBackend: 'codex', model: 'gpt-6-codex' }),
        );
        pool.releaseChatAgent('chat-model-only', 'execution:gpt-model', task);
        expect(pool.getActiveAgentRuntime('chat-model-only')?.name).toBe('native');
      } finally { pool.disposeAll(); rmSync(root, { recursive: true, force: true }); }
    });

    it('resolves an unspecified harness through session > saved choice > per-app > global (#5702 base)', () => {
      const root = mkdtempSync(join(tmpdir(), 'selection-store-'));
      const selections = new AgentSelectionStore(join(root, 'agent-selections.json'));
      selections.set('chat-saved', 'native', 'tester');
      const pool = new ChatSessionPool({
        agentRuntimes: harnessPresets,
        agentSelections: selections,
        defaultAgentRuntimeForChat: (chatId) => (chatId === 'chat-per-app' ? 'fast' : undefined),
        validateRuntimeBackend: () => ({ available: true }),
      });
      const callbacks = createMockCallbacks();
      const expectExecBackend = (chatId: string, backend: string, model: string) => {
        const exec = pool.getOrCreateChatAgent(chatId, callbacks, undefined, {
          id: `execution:${chatId}`, releaseAfterTurn: true,
        });
        expect(AgentFactory.createChatAgent).toHaveBeenLastCalledWith(
          'pilot', chatId, callbacks,
          expect.objectContaining({ agentBackend: backend, model }),
        );
        pool.releaseChatAgent(chatId, `execution:${chatId}`, exec);
      };
      try {
        // saved choice (native) decides the chat's runs — the per-app default
        // is only set for chat-per-app, so it must not leak in here
        expect(pool.getActiveAgentRuntime('chat-saved')?.name).toBe('native');
        expectExecBackend('chat-saved', 'codex', 'gpt-6-luna');
        // per-app default when the chat has no saved choice
        expectExecBackend('chat-per-app', 'claude', 'claude-haiku');
        // global default otherwise
        expectExecBackend('chat-global-default', 'claude', 'claude-sonnet');
        // a later /agent use switch persists chat-wide (#5702) and the next
        // scoped execution follows the saved choice
        expect(pool.switchAgentRuntime('chat-saved', 'fast')).toMatchObject({ ok: true });
        expect(selections.get('chat-saved')?.presetName).toBe('fast');
        expectExecBackend('chat-saved', 'claude', 'claude-haiku');
      } finally { pool.disposeAll(); rmSync(root, { recursive: true, force: true }); }
    });

    it('outranks the #5476 chain for the borrowed run only and leaves it intact afterwards', () => {
      const root = mkdtempSync(join(tmpdir(), 'selection-store-'));
      const selections = new AgentSelectionStore(join(root, 'agent-selections.json'));
      selections.set('chat-borrow', 'native', 'tester');
      const pool = new ChatSessionPool({
        agentRuntimes: harnessPresets,
        agentSelections: selections,
        validateRuntimeBackend: () => ({ available: true }),
      });
      try {
        const callbacks = createMockCallbacks();
        const borrowed = pool.getOrCreateChatAgent('chat-borrow', callbacks, undefined, {
          id: 'execution:borrow-fast', harness: 'fast', model: 'claude-haiku', releaseAfterTurn: true,
        });
        expect(AgentFactory.createChatAgent).toHaveBeenLastCalledWith(
          'pilot', 'chat-borrow', callbacks,
          expect.objectContaining({ agentBackend: 'claude', model: 'claude-haiku' }),
        );
        pool.releaseChatAgent('chat-borrow', 'execution:borrow-fast', borrowed);

        expect(pool.getActiveAgentRuntime('chat-borrow')?.name).toBe('native');
        expect(selections.get('chat-borrow')?.presetName).toBe('native');
        const next = pool.getOrCreateChatAgent('chat-borrow', callbacks, undefined, {
          id: 'execution:chain-again', releaseAfterTurn: true,
        });
        expect(AgentFactory.createChatAgent).toHaveBeenLastCalledWith(
          'pilot', 'chat-borrow', callbacks,
          expect.objectContaining({ agentBackend: 'codex', model: 'gpt-6-luna' }),
        );
        pool.releaseChatAgent('chat-borrow', 'execution:chain-again', next);
      } finally { pool.disposeAll(); rmSync(root, { recursive: true, force: true }); }
    });
  });

  describe('getOrCreateChatAgent()', () => {
    it('should create a new agent for a new chatId', () => {
      const pool = new ChatSessionPool();
      const callbacks = createMockCallbacks();

      const agent = pool.getOrCreateChatAgent('chat-1', callbacks);

      expect(agent).toBeDefined();
      expect(AgentFactory.createChatAgent).toHaveBeenCalledOnce();
      expect(AgentFactory.createChatAgent).toHaveBeenCalledWith('pilot', 'chat-1', callbacks, {
        messageBuilderOptions: undefined,
        cwdProvider: undefined,
        cwdResolver: undefined,
        skipHistory: false,
        sdkSessionKey: 'chat-1',
      });
    });

    it('should return the same agent for the same chatId', () => {
      const pool = new ChatSessionPool();
      const callbacks = createMockCallbacks();

      const agent1 = pool.getOrCreateChatAgent('chat-1', callbacks);
      const agent2 = pool.getOrCreateChatAgent('chat-1', callbacks);

      expect(agent1).toBe(agent2);
      expect(AgentFactory.createChatAgent).toHaveBeenCalledOnce();
    });

    it('should create different agents for different chatIds', () => {
      const pool = new ChatSessionPool();
      const callbacks = createMockCallbacks();

      const agent1 = pool.getOrCreateChatAgent('chat-1', callbacks);
      const agent2 = pool.getOrCreateChatAgent('chat-2', callbacks);

      expect(agent1).not.toBe(agent2);
      expect(AgentFactory.createChatAgent).toHaveBeenCalledTimes(2);
    });

    it('should pass messageBuilderOptions to factory when provided', () => {
      const messageBuilderOptions = { channel: 'feishu' } as any;
      const pool = new ChatSessionPool({ messageBuilderOptions });
      const callbacks = createMockCallbacks();

      pool.getOrCreateChatAgent('chat-opts', callbacks);

      expect(AgentFactory.createChatAgent).toHaveBeenCalledWith('pilot', 'chat-opts', callbacks, {
        messageBuilderOptions,
        cwdProvider: undefined,
        cwdResolver: undefined,
        skipHistory: false,
        sdkSessionKey: 'chat-opts',
      });
    });

    it('should pass cwdProvider to factory when provided', () => {
      const cwdProvider: CwdProvider = () => '/project';
      const pool = new ChatSessionPool({ cwdProvider });
      const callbacks = createMockCallbacks();

      pool.getOrCreateChatAgent('chat-cwd', callbacks);

      expect(AgentFactory.createChatAgent).toHaveBeenCalledWith('pilot', 'chat-cwd', callbacks, {
        messageBuilderOptions: undefined,
        cwdProvider,
        cwdResolver: undefined,
        skipHistory: false,
        sdkSessionKey: 'chat-cwd',
      });
    });

    it('should pass both options when both are provided', () => {
      const messageBuilderOptions = { channel: 'feishu' } as any;
      const cwdProvider: CwdProvider = () => '/project';
      const pool = new ChatSessionPool({ messageBuilderOptions, cwdProvider });
      const callbacks = createMockCallbacks();

      pool.getOrCreateChatAgent('chat-both', callbacks);

      expect(AgentFactory.createChatAgent).toHaveBeenCalledWith('pilot', 'chat-both', callbacks, {
        messageBuilderOptions,
        cwdProvider,
        cwdResolver: undefined,
        skipHistory: false,
        sdkSessionKey: 'chat-both',
      });
    });

    // Issue #4448 (direction #1): the structured resolver travels with
    // cwdProvider so ChatAgent can warn the chat on the bound-missing
    // workspace fallback.
    it('should pass cwdResolver to factory when provided (Issue #4448 direction #1)', () => {
      const cwdProvider: CwdProvider = () => '/project';
      const cwdResolver = (_chatId: string) => ({
        effectiveCwd: '/project',
        boundWorkingDir: '/project',
        reason: 'bound' as const,
      });
      const pool = new ChatSessionPool({ cwdProvider, cwdResolver });
      const callbacks = createMockCallbacks();

      pool.getOrCreateChatAgent('chat-resolver', callbacks);

      expect(AgentFactory.createChatAgent).toHaveBeenCalledWith(
        'pilot',
        'chat-resolver',
        callbacks,
        {
          messageBuilderOptions: undefined,
          cwdProvider,
          cwdResolver,
          skipHistory: false,
          sdkSessionKey: 'chat-resolver',
        }
      );
    });

    it('should update callbacks on existing agent (Issue #3776)', () => {
      const pool = new ChatSessionPool();
      const feishuCallbacks = createMockCallbacks();
      const restCallbacks = createMockCallbacks();

      // First call: Feishu creates the agent
      const agent = pool.getOrCreateChatAgent('chat-1', feishuCallbacks);
      expect(AgentFactory.createChatAgent).toHaveBeenCalledOnce();

      // Second call: REST sends a message for the same chatId
      const sameAgent = pool.getOrCreateChatAgent('chat-1', restCallbacks);

      // Should return the same agent instance
      expect(sameAgent).toBe(agent);
      // Should NOT create a new agent
      expect(AgentFactory.createChatAgent).toHaveBeenCalledOnce();
      // Should update callbacks to REST's callbacks
      expect(agent.updateCallbacks).toHaveBeenCalledWith(restCallbacks);
    });

    it('should update callbacks on each call with different callbacks', () => {
      const pool = new ChatSessionPool();
      const callbacks1 = createMockCallbacks();
      const callbacks2 = createMockCallbacks();
      const callbacks3 = createMockCallbacks();

      pool.getOrCreateChatAgent('chat-1', callbacks1);
      pool.getOrCreateChatAgent('chat-1', callbacks2);
      pool.getOrCreateChatAgent('chat-1', callbacks3);

      const agent = mockAgents.get('chat-1')!;
      // First call creates, next two update callbacks
      expect(agent.updateCallbacks).toHaveBeenCalledWith(callbacks2);
      expect(agent.updateCallbacks).toHaveBeenCalledWith(callbacks3);
      expect(agent.updateCallbacks).toHaveBeenCalledTimes(2);
    });

    it('should pass through updateCallbacks return value (concurrency signal)', () => {
      const pool = new ChatSessionPool();
      const callbacks1 = createMockCallbacks();
      const callbacks2 = createMockCallbacks();

      pool.getOrCreateChatAgent('chat-1', callbacks1);
      const agent = mockAgents.get('chat-1')!;

      // Simulate agent being busy (updateCallbacks returns false)
      agent.updateCallbacks.mockReturnValue(false);
      pool.getOrCreateChatAgent('chat-1', callbacks2);

      // The pool should still call updateCallbacks even when agent is busy
      // (the agent handles deferral internally)
      expect(agent.updateCallbacks).toHaveBeenCalledWith(callbacks2);
    });
  });

  // ==========================================================================
  // reset()
  // ==========================================================================

  describe('Project session boundaries', () => {
    it('clears all persistent scopes including evicted topics, preserving other chats and pinned tasks', () => {
      const forgetProviderSession = vi.fn();
      const pool = new ChatSessionPool({ idleTimeoutMs: 1, forgetProviderSession });
      const callbacks = createMockCallbacks();
      try {
        pool.getOrCreateChatAgent('project-chat', callbacks);
        pool.getOrCreateChatAgent('project-chat', callbacks, 'old-topic');
        expect(pool.evictIdleAgents(Date.now() + 100)).toEqual([
          'project-chat',
          'project-chat::old-topic',
        ]);
        pool.getOrCreateChatAgent('project-chat', callbacks, 'live-topic');
        const other = pool.getOrCreateChatAgent('other-chat', callbacks, 'other-topic');
        const task = pool.getOrCreateChatAgent('project-chat', callbacks, undefined, {
          id: 'execution:pinned',
        });

        pool.resetProjectSessions('project-chat');

        expect(forgetProviderSession.mock.calls.map((call) => call[0]).sort()).toEqual([
          'project-chat',
          'project-chat::live-topic',
          'project-chat::old-topic',
        ]);
        expect(pool.get('project-chat', 'live-topic')).toBeUndefined();
        expect(pool.get('other-chat', 'other-topic')).toBe(other);
        expect(pool.get('project-chat', 'execution:pinned')).toBe(task);
        expect(other.dispose).not.toHaveBeenCalled();
        expect(task.dispose).not.toHaveBeenCalled();
      } finally {
        pool.disposeAll();
      }
    });

    it('guards busy or pending work across persistent topics while excluding isolated tasks', () => {
      const pool = new ChatSessionPool();
      const callbacks = createMockCallbacks();
      try {
        const topic = pool.getOrCreateChatAgent('project-chat', callbacks, 'topic') as unknown as {
          isBusy: boolean;
        };
        const task = pool.getOrCreateChatAgent('project-chat', callbacks, undefined, {
          id: 'execution:pinned',
        }) as unknown as { isBusy: boolean };
        task.isBusy = true;
        expect(pool.isProjectBusy('project-chat')).toBe(false);
        topic.isBusy = true;
        expect(pool.isProjectBusy('project-chat')).toBe(true);
        expect(pool.isProjectBusy('other-chat')).toBe(false);
        topic.isBusy = false;
        Object.defineProperty(topic, 'hasPendingWork', { value: true });
        expect(pool.isProjectBusy('project-chat')).toBe(true);
      } finally {
        pool.disposeAll();
      }
    });
  });

  describe('reset()', () => {
    it('should dispose and remove the agent for a given chatId', () => {
      const pool = new ChatSessionPool();
      const callbacks = createMockCallbacks();

      pool.getOrCreateChatAgent('chat-reset', callbacks);
      const agent = mockAgents.get('chat-reset')!;

      pool.reset('chat-reset');

      expect(agent.dispose).toHaveBeenCalledOnce();

      // Next getOrCreate should create a new agent, not return cached
      pool.getOrCreateChatAgent('chat-reset', callbacks);
      expect(AgentFactory.createChatAgent).toHaveBeenCalledTimes(2);
    });

    it('should be a no-op for non-existent chatId', () => {
      const pool = new ChatSessionPool();

      // Should not throw
      expect(() => pool.reset('nonexistent')).not.toThrow();
    });

    it('should not affect other agents when resetting one', () => {
      const pool = new ChatSessionPool();
      const callbacks = createMockCallbacks();

      pool.getOrCreateChatAgent('chat-a', callbacks);
      pool.getOrCreateChatAgent('chat-b', callbacks);

      pool.reset('chat-a');

      const agentB = mockAgents.get('chat-b')!;
      expect(agentB.dispose).not.toHaveBeenCalled();

      // chat-b should still return cached agent
      pool.getOrCreateChatAgent('chat-b', callbacks);
      expect(AgentFactory.createChatAgent).toHaveBeenCalledTimes(2); // only 2 creates
    });

    it('should make the next getOrCreate skip history after reset(chatId, true) (#4206)', () => {
      const pool = new ChatSessionPool();
      const callbacks = createMockCallbacks();

      pool.reset('chat-skip', true);

      pool.getOrCreateChatAgent('chat-skip', callbacks);
      expect(AgentFactory.createChatAgent).toHaveBeenCalledWith('pilot', 'chat-skip', callbacks, {
        messageBuilderOptions: undefined,
        cwdProvider: undefined,
        skipHistory: true,
        sdkSessionKey: 'chat-skip',
      });
    });

    it('should clear a stale skip-history flag on reset(chatId, false) so the next agent reloads history (#4206 nit)', () => {
      const pool = new ChatSessionPool();
      const callbacks = createMockCallbacks();

      // reset(chatId, true) sets the skip-history flag (no agent exists yet, so
      // nothing to dispose — this mirrors a clearContext task whose flag was
      // set but whose consuming getOrCreate never ran because the task failed).
      pool.reset('chat-stale', true);
      // reset(chatId, false) must clear that stale flag.
      pool.reset('chat-stale', false);

      pool.getOrCreateChatAgent('chat-stale', callbacks);
      expect(AgentFactory.createChatAgent).toHaveBeenCalledWith('pilot', 'chat-stale', callbacks, {
        messageBuilderOptions: undefined,
        cwdProvider: undefined,
        cwdResolver: undefined,
        skipHistory: false,
        sdkSessionKey: 'chat-stale',
      });
    });

    it('forgets provider-side session state on reset — keyed by the PLAIN chatId (#4644)', () => {
      const forgotten: string[] = [];
      const pool = new ChatSessionPool({
        forgetProviderSession: (chatId) => forgotten.push(chatId),
      });
      const callbacks = createMockCallbacks();

      pool.getOrCreateChatAgent('chat-ev', callbacks);
      pool.reset('chat-ev');

      // The provider stash is keyed by the plain chatId (what ChatAgent passes
      // as the SDK sessionKey), NOT this pool's composite thread key.
      expect(forgotten).toEqual(['chat-ev']);
    });

    it('forgets provider session state even when NO agent exists — the eviction-stash window (#4644)', () => {
      const forgotten: string[] = [];
      const pool = new ChatSessionPool({
        forgetProviderSession: (chatId) => forgotten.push(chatId),
      });

      // No ChatAgent instance: the chat was idle-evicted from the pool while
      // its codex evicted-thread stash lived on in the provider. A /reset now
      // must still clear that stash — pool disposal alone cannot reach it.
      expect(() => pool.reset('chat-gone')).not.toThrow();
      expect(forgotten).toEqual(['chat-gone']);
    });

    it('forgets the same scoped SDK key on a thread reset', () => {
      const forgotten: string[] = [];
      const pool = new ChatSessionPool({
        forgetProviderSession: (chatId) => forgotten.push(chatId),
      });
      const callbacks = createMockCallbacks();

      pool.getOrCreateChatAgent('chat-t', callbacks, 'om_root');
      pool.reset('chat-t', false, 'om_root');

      // Pool slot key is chat-t::om_root, but the codex stash is keyed by the
      // plain chatId the stream registered with — the forget must use that.
      expect(forgotten).toEqual(['chat-t::om_root']);
    });
  });

  // ==========================================================================
  // stop()
  // ==========================================================================

  describe('stop()', () => {
    it('should delegate to agent.stop() and return true when agent exists', () => {
      const pool = new ChatSessionPool();
      const callbacks = createMockCallbacks();

      pool.getOrCreateChatAgent('chat-stop', callbacks);
      const agent = mockAgents.get('chat-stop')!;
      agent.stop.mockReturnValue(true);

      const result = pool.stop('chat-stop');

      expect(agent.stop).toHaveBeenCalledWith('chat-stop');
      expect(result).toBe(true);
    });

    it('should return false when agent.stop() returns false', () => {
      const pool = new ChatSessionPool();
      const callbacks = createMockCallbacks();

      pool.getOrCreateChatAgent('chat-nostop', callbacks);
      const agent = mockAgents.get('chat-nostop')!;
      agent.stop.mockReturnValue(false);

      const result = pool.stop('chat-nostop');

      expect(result).toBe(false);
    });

    it('should return false for non-existent chatId', () => {
      const pool = new ChatSessionPool();

      const result = pool.stop('nonexistent');

      expect(result).toBe(false);
    });
  });

  describe('steer capability', () => {
    it('reports no active turn separately from unsupported runtime steer', async () => {
      const pool = new ChatSessionPool();
      await expect(pool.steer('chat', 'change')).resolves.toEqual({
        ok: false,
        error: 'No active turn to steer. Send the message normally to start or queue a turn.',
      });

      const agent = pool.getOrCreateChatAgent('chat', createMockCallbacks());
      const mutable = mockAgents.get('chat');
      if (!mutable) {
        throw new Error('expected mock agent');
      }
      mutable.isBusy = true;
      mutable.steer.mockResolvedValue({
        ok: false,
        error: 'Immediate steer unsupported; instruction was not queued.',
      });
      await expect(pool.steer('chat', 'change')).resolves.toEqual({
        ok: false,
        error: 'Immediate steer unsupported; instruction was not queued.',
      });
      expect(agent.stop).not.toHaveBeenCalled();
    });

    it('waits for agent acknowledgement and forwards the active turn id', async () => {
      const pool = new ChatSessionPool();
      pool.getOrCreateChatAgent('chat', createMockCallbacks());
      const agent = mockAgents.get('chat')!;
      agent.isBusy = true;
      let acknowledge!: (value: { ok: true; turnId: string }) => void;
      agent.steer.mockReturnValue(
        new Promise((resolve) => {
          acknowledge = resolve;
        })
      );
      const result = pool.steer('chat', 'change');
      let settled = false;
      void result.then(() => {
        settled = true;
      });
      await Promise.resolve();
      expect(settled).toBe(false);
      acknowledge({ ok: true, turnId: 'turn-2' });
      await expect(result).resolves.toEqual({
        ok: true,
        message: 'Steer acknowledged for active turn turn-2.',
      });
    });
  });

  // ==========================================================================
  // disposeAll()
  // ==========================================================================

  describe('disposeAll()', () => {
    it('should dispose all agents and clear the pool', () => {
      const pool = new ChatSessionPool();
      const callbacks = createMockCallbacks();

      pool.getOrCreateChatAgent('chat-1', callbacks);
      pool.getOrCreateChatAgent('chat-2', callbacks);
      pool.getOrCreateChatAgent('chat-3', callbacks);

      pool.disposeAll();

      // All agents should be disposed
      for (const agent of mockAgents.values()) {
        expect(agent.dispose).toHaveBeenCalledOnce();
      }

      // Pool should be empty — new calls should create fresh agents
      vi.clearAllMocks();
      pool.getOrCreateChatAgent('chat-1', callbacks);
      expect(AgentFactory.createChatAgent).toHaveBeenCalledOnce();
    });

    it('should be safe to call on empty pool', () => {
      const pool = new ChatSessionPool();

      expect(() => pool.disposeAll()).not.toThrow();
    });

    it('should be safe to call disposeAll multiple times', () => {
      const pool = new ChatSessionPool();
      const callbacks = createMockCallbacks();

      pool.getOrCreateChatAgent('chat-1', callbacks);

      pool.disposeAll();
      pool.disposeAll(); // second call should not throw

      const agent = mockAgents.get('chat-1')!;
      // dispose should have been called only once (from first disposeAll)
      expect(agent.dispose).toHaveBeenCalledOnce();
    });
  });

  describe('shutdownForServiceRestart()', () => {
    it('stops admission and interrupts remaining work after the bounded drain', async () => {
      const pool = new ChatSessionPool();
      const callbacks = createMockCallbacks();
      pool.getOrCreateChatAgent('shutdown-chat', callbacks);
      const agent = mockAgents.get('shutdown-chat')!;
      agent.hasPendingWork = true;

      await pool.shutdownForServiceRestart({ drainTimeoutMs: 0, noticeTimeoutMs: 1 });

      expect(agent.interruptForServiceRestart).toHaveBeenCalledWith(1);
      expect(agent.dispose).toHaveBeenCalledOnce();
      expect(() => pool.getOrCreateChatAgent('shutdown-chat', callbacks)).toThrow('shutting down');
    });

    it('lets an active turn finish inside the drain window without marking it interrupted', async () => {
      const pool = new ChatSessionPool();
      pool.getOrCreateChatAgent('drained-chat', createMockCallbacks());
      const agent = mockAgents.get('drained-chat')!;
      agent.hasPendingWork = true;
      setTimeout(() => {
        agent.hasPendingWork = false;
      }, 5);

      await pool.shutdownForServiceRestart({ drainTimeoutMs: 100, noticeTimeoutMs: 1 });

      expect(agent.interruptForServiceRestart).not.toHaveBeenCalled();
      expect(agent.dispose).toHaveBeenCalledOnce();
    });
  });

  // ==========================================================================
  // idle eviction (Issue #4169)
  // ==========================================================================

  describe('idle eviction (Issue #4169)', () => {
    it('should dispose agents idle longer than idleTimeoutMs', () => {
      const pool = new ChatSessionPool({ idleTimeoutMs: 1000 });
      const callbacks = createMockCallbacks();
      pool.getOrCreateChatAgent('chat-idle', callbacks);
      const agent = mockAgents.get('chat-idle')!;

      const evicted = pool.evictIdleAgents(Date.now() + 2000);

      expect(evicted).toEqual(['chat-idle']);
      expect(agent.dispose).toHaveBeenCalledOnce();
      // Evicted agent is gone — next access re-creates it
      pool.getOrCreateChatAgent('chat-idle', callbacks);
      expect(AgentFactory.createChatAgent).toHaveBeenCalledTimes(2);
    });

    it('should NOT evict recently-used agents', () => {
      const pool = new ChatSessionPool({ idleTimeoutMs: 1000 });
      const callbacks = createMockCallbacks();
      pool.getOrCreateChatAgent('chat-fresh', callbacks);
      const agent = mockAgents.get('chat-fresh')!;

      const evicted = pool.evictIdleAgents(Date.now());

      expect(evicted).toEqual([]);
      expect(agent.dispose).not.toHaveBeenCalled();
    });

    it('should NOT evict busy agents', () => {
      const pool = new ChatSessionPool({ idleTimeoutMs: 1000 });
      const callbacks = createMockCallbacks();
      pool.getOrCreateChatAgent('chat-busy', callbacks);
      const agent = mockAgents.get('chat-busy')!;
      agent.isBusy = true;

      const evicted = pool.evictIdleAgents(Date.now() + 100000);

      expect(evicted).toEqual([]);
      expect(agent.dispose).not.toHaveBeenCalled();
    });

    it('should be disabled when idleTimeoutMs is 0', () => {
      const pool = new ChatSessionPool({ idleTimeoutMs: 0 });
      const callbacks = createMockCallbacks();
      pool.getOrCreateChatAgent('chat-dis', callbacks);

      const evicted = pool.evictIdleAgents(Date.now() + 999999);

      expect(evicted).toEqual([]);
    });

    it('startIdleSweep/stopIdleSweep should be idempotent', () => {
      const pool = new ChatSessionPool({ idleTimeoutMs: 1000 });
      expect(() => pool.startIdleSweep()).not.toThrow();
      expect(() => pool.startIdleSweep()).not.toThrow();
      expect(() => pool.stopIdleSweep()).not.toThrow();
      expect(() => pool.stopIdleSweep()).not.toThrow();
    });
  });

  describe('pending work protection', () => {
    it.each(['busy', 'pending'] as const)(
      'retains silent %s work across long idle sweeps, then reclaims it after completion',
      (state) => {
        const pool = new ChatSessionPool({ idleTimeoutMs: 1000 });
        pool.getOrCreateChatAgent('owned-chat', createMockCallbacks(), 'owned-root');
        const agent = mockAgents.get('owned-chat')!;
        const started = Date.now();
        agent.isBusy = state === 'busy';
        agent.hasPendingWork = state === 'pending';
        agent.lastActivityAt = started;
        for (const minutes of [31, 96, 180]) {
          expect(pool.evictIdleAgents(started + minutes * 60_000)).toEqual([]);
          expect(pool.get('owned-chat', 'owned-root')).toBe(agent);
        }
        expect(agent.stop).not.toHaveBeenCalled();
        expect(agent.dispose).not.toHaveBeenCalled();
        agent.isBusy = false;
        agent.hasPendingWork = false;
        expect(pool.evictIdleAgents(started + 181 * 60_000)).toEqual(['owned-chat::owned-root']);
        expect(agent.dispose).toHaveBeenCalledOnce();
      }
    );
  });

  describe('pool stats / leak diagnostics (Issue #4256)', () => {
    it('getPoolStats() reports active/busy/idle for current agents', () => {
      const pool = new ChatSessionPool();
      const callbacks = createMockCallbacks();
      pool.getOrCreateChatAgent('chat-a', callbacks);
      pool.getOrCreateChatAgent('chat-b', callbacks);
      pool.getOrCreateChatAgent('chat-c', callbacks);
      // Mark one busy, the rest idle
      mockAgents.get('chat-a')!.isBusy = true;

      const stats = pool.getPoolStats();

      expect(stats.active).toBe(3);
      expect(stats.busy).toBe(1);
      expect(stats.idle).toBe(2);
    });

    it('peakActive retains the high-water mark after agents are evicted', () => {
      const pool = new ChatSessionPool({ idleTimeoutMs: 1000 });
      const callbacks = createMockCallbacks();
      pool.getOrCreateChatAgent('c1', callbacks);
      pool.getOrCreateChatAgent('c2', callbacks);
      pool.getOrCreateChatAgent('c3', callbacks);
      expect(pool.getPoolStats().peakActive).toBe(3);

      // Evict all three (all idle) — active drops to 0 but peakActive must NOT.
      pool.evictIdleAgents(Date.now() + 5000);
      const stats = pool.getPoolStats();
      expect(stats.active).toBe(0);
      expect(stats.peakActive).toBe(3);
    });

    it('totalEvictions accumulates across sweeps', () => {
      const pool = new ChatSessionPool({ idleTimeoutMs: 1000 });
      const callbacks = createMockCallbacks();
      pool.getOrCreateChatAgent('e1', callbacks);
      pool.getOrCreateChatAgent('e2', callbacks);

      pool.evictIdleAgents(Date.now() + 5000);
      expect(pool.getPoolStats().totalEvictions).toBe(2);

      // Re-create and evict again — counter keeps climbing.
      pool.getOrCreateChatAgent('e3', callbacks);
      pool.evictIdleAgents(Date.now() + 10000);
      expect(pool.getPoolStats().totalEvictions).toBe(3);
    });

    it('emits an idle-sweep snapshot even when idle eviction is disabled (idleTimeoutMs=0)', () => {
      // Issue #4256 (part 2): the snapshot timer must run regardless of the
      // eviction toggle, so leak diagnostics stay live when the pool is
      // unbounded. evictIdleAgents() is a no-op when idleTimeoutMs<=0.
      vi.useFakeTimers();
      try {
        const pool = new ChatSessionPool({ idleTimeoutMs: 0, idleSweepIntervalMs: 1000 });
        pool.startIdleSweep();
        mockLogger.info.mockClear();
        vi.advanceTimersByTime(1000);
        expect(mockLogger.info).toHaveBeenCalledWith(
          expect.objectContaining({ reason: 'idle-sweep' }),
          'Agent pool snapshot (Issue #4256)'
        );
        pool.stopIdleSweep();
      } finally {
        vi.useRealTimers();
      }
    });

    it('emits an immediate snapshot whenever peakActive hits a new high-water mark', () => {
      const pool = new ChatSessionPool();
      const callbacks = createMockCallbacks();
      mockLogger.info.mockClear();
      pool.getOrCreateChatAgent('p1', callbacks); // new peak (active 1)
      pool.getOrCreateChatAgent('p1', callbacks); // existing agent — no new peak
      pool.getOrCreateChatAgent('p2', callbacks); // new peak (active 2)

      const calls = mockLogger.info.mock.calls as unknown as Array<
        [Record<string, unknown>, string]
      >;
      const peakSnapshots = calls.filter(
        ([data, msg]) => msg === 'Agent pool snapshot (Issue #4256)' && data?.reason === 'peak'
      );
      expect(peakSnapshots).toHaveLength(2);
      expect(peakSnapshots[0][0]?.active).toBe(1);
      expect(peakSnapshots[1][0]?.active).toBe(2);
      expect(peakSnapshots[1][0]?.peakActive).toBe(2);
    });
  });

  // ==========================================================================
  // Per-thread session keying (Issue #4587 part 2)
  // ==========================================================================

  describe('per-thread session keying (Issue #4587 part 2)', () => {
    it('creates separate agents for two threads of the same topic group', () => {
      const pool = new ChatSessionPool();
      const callbacks = createMockCallbacks();

      const agentA = pool.getOrCreateChatAgent('oc_topic', callbacks, 'om_threadA');
      const agentB = pool.getOrCreateChatAgent('oc_topic', callbacks, 'om_threadB');

      expect(agentA).not.toBe(agentB);
      expect(AgentFactory.createChatAgent).toHaveBeenCalledTimes(2);
      expect(vi.mocked(AgentFactory.createChatAgent).mock.calls[0]?.[3]).toEqual(
        expect.objectContaining({ sdkSessionKey: 'oc_topic::om_threadA' })
      );
      expect(vi.mocked(AgentFactory.createChatAgent).mock.calls[1]?.[3]).toEqual(
        expect.objectContaining({ sdkSessionKey: 'oc_topic::om_threadB' })
      );
    });

    it('returns the same agent for subsequent messages in the same thread', () => {
      const pool = new ChatSessionPool();
      const callbacks = createMockCallbacks();

      const agentA1 = pool.getOrCreateChatAgent('oc_topic', callbacks, 'om_threadA');
      const agentA2 = pool.getOrCreateChatAgent('oc_topic', callbacks, 'om_threadA');

      expect(agentA1).toBe(agentA2);
      expect(AgentFactory.createChatAgent).toHaveBeenCalledOnce();
    });

    it('constructs thread agents with the PLAIN chatId (boundChatId/history stay chat-scoped)', () => {
      const pool = new ChatSessionPool();
      const callbacks = createMockCallbacks();

      pool.getOrCreateChatAgent('oc_topic', callbacks, 'om_threadA');

      // The factory receives the plain chatId — never the composite key — so
      // the agent's boundChatId guard (#644), HistoryManager, and callbacks
      // keep addressing the chat, not the thread.
      expect(AgentFactory.createChatAgent).toHaveBeenCalledWith('pilot', 'oc_topic', callbacks, {
        messageBuilderOptions: undefined,
        cwdProvider: undefined,
        cwdResolver: undefined,
        skipHistory: false,
        sdkSessionKey: 'oc_topic::om_threadA',
      });
      // And it is still retrievable only via the thread key...
      expect(pool.get('oc_topic', 'om_threadA')).toBeDefined();
      expect(pool.get('oc_topic')).toBeUndefined();
    });

    it('lazy migration: a thread agent never clobbers the existing chat-scoped agent', () => {
      const pool = new ChatSessionPool();
      const callbacks = createMockCallbacks();

      // Existing chat-scoped session (pre-topic-message state).
      const chatScoped = pool.getOrCreateChatAgent('oc_topic', callbacks);
      // First topic-group thread message arrives — it must get its OWN agent,
      // leaving the chat-scoped one untouched (the issue's 惰性迁移).
      const threadAgent = pool.getOrCreateChatAgent('oc_topic', callbacks, 'om_threadA');

      expect(threadAgent).not.toBe(chatScoped);
      expect(AgentFactory.createChatAgent).toHaveBeenCalledTimes(2);
      expect(pool.get('oc_topic')).toBe(chatScoped);
      expect(pool.get('oc_topic', 'om_threadA')).toBe(threadAgent);
    });

    it('reset(chatId, skip, threadRoot) disposes only that thread agent', () => {
      const pool = new ChatSessionPool();
      const callbacks = createMockCallbacks();

      const chatScoped = pool.getOrCreateChatAgent('oc_topic', callbacks);
      const agentA = pool.getOrCreateChatAgent('oc_topic', callbacks, 'om_threadA');
      const agentB = pool.getOrCreateChatAgent('oc_topic', callbacks, 'om_threadB');

      pool.reset('oc_topic', undefined, 'om_threadA');

      expect(agentA.dispose).toHaveBeenCalledOnce();
      expect(agentB.dispose).not.toHaveBeenCalled();
      expect(chatScoped.dispose).not.toHaveBeenCalled();
      // Other slots still return their cached agents.
      expect(pool.get('oc_topic')).toBe(chatScoped);
      expect(pool.get('oc_topic', 'om_threadB')).toBe(agentB);
    });

    it('reset without threadRoot still resets the chat-scoped agent only', () => {
      const pool = new ChatSessionPool();
      const callbacks = createMockCallbacks();

      const chatScoped = pool.getOrCreateChatAgent('oc_topic', callbacks);
      const agentA = pool.getOrCreateChatAgent('oc_topic', callbacks, 'om_threadA');

      pool.reset('oc_topic');

      expect(chatScoped.dispose).toHaveBeenCalledOnce();
      expect(agentA.dispose).not.toHaveBeenCalled();
    });

    it('reset(chatId, true, threadRoot) skips history for that thread only (#4206 × #4587)', () => {
      const pool = new ChatSessionPool();
      const callbacks = createMockCallbacks();

      pool.getOrCreateChatAgent('oc_topic', callbacks, 'om_threadA');
      pool.reset('oc_topic', true, 'om_threadA');
      mockAgents.clear();

      pool.getOrCreateChatAgent('oc_topic', callbacks, 'om_threadA');
      expect(AgentFactory.createChatAgent).toHaveBeenCalledWith(
        'pilot',
        'oc_topic',
        callbacks,
        expect.objectContaining({ skipHistory: true })
      );
    });

    it('stop(chatId, threadRoot) stops only that thread agent, with the plain chatId', () => {
      const pool = new ChatSessionPool();
      const callbacks = createMockCallbacks();

      const agentA = pool.getOrCreateChatAgent('oc_topic', callbacks, 'om_threadA');
      const agentB = pool.getOrCreateChatAgent('oc_topic', callbacks, 'om_threadB');

      const result = pool.stop('oc_topic', 'om_threadA');

      expect(result).toBe(true);
      // stop() receives the PLAIN chatId — the agent's boundChatId guard
      // rejects the composite key.
      expect(agentA.stop).toHaveBeenCalledWith('oc_topic');
      expect(agentB.stop).not.toHaveBeenCalled();
    });

    it('isAgentBusy(chatId, threadRoot) checks that thread only', () => {
      const pool = new ChatSessionPool();
      const callbacks = createMockCallbacks();

      pool.getOrCreateChatAgent('oc_topic', callbacks);
      // The factory mock returns a shared shape per call — capture the thread
      // agent by return value (mockAgents keys on the plain chatId).
      pool.getOrCreateChatAgent('oc_topic', callbacks, 'om_threadA');
      const threadAgent = pool.get('oc_topic', 'om_threadA');
      (threadAgent as unknown as { isBusy: boolean }).isBusy = true;

      // A busy thread does not make the chat-scoped agent (or another thread)
      // look busy — scheduler gating keys on the chat-scoped agent.
      expect(pool.isAgentBusy('oc_topic', 'om_threadA')).toBe(true);
      expect(pool.isAgentBusy('oc_topic')).toBe(false);
      expect(pool.isAgentBusy('oc_topic', 'om_threadB')).toBe(false);
    });

    it('idle eviction evicts thread agents under their session key and keeps others', () => {
      const pool = new ChatSessionPool({ idleTimeoutMs: 1000 });
      const callbacks = createMockCallbacks();

      pool.getOrCreateChatAgent('oc_topic', callbacks);
      pool.getOrCreateChatAgent('oc_topic', callbacks, 'om_threadA');

      const evicted = pool.evictIdleAgents(Date.now() + 2000);

      // Session keys, not plain chatIds, are reported for thread agents.
      expect(evicted).toEqual(['oc_topic', 'oc_topic::om_threadA']);
      expect(pool.get('oc_topic')).toBeUndefined();
      expect(pool.get('oc_topic', 'om_threadA')).toBeUndefined();
    });

    it('chatIdOfSessionKey inverts buildSessionKey', () => {
      expect(chatIdOfSessionKey('oc_topic')).toBe('oc_topic');
      expect(chatIdOfSessionKey('oc_topic::om_threadA')).toBe('oc_topic');
    });
  });

  describe('creation-time runtime profiles (#4913)', () => {
    const presets = {
      default: { apiKey: 'test-key', llm: 'test', agentBackend: 'claude' as const, model: 'claude-sonnet' },
      codex: { apiKey: 'test-key', llm: 'test', agentBackend: 'codex' as const, model: 'gpt-5.2-codex' },
    };
    const declaration = { harness: 'codex', model: 'gpt-5.3-codex', reasoningEffort: 'high' };
    const fakeStore = (): { store: import('./agent-selection-store.js').AgentSelectionStore; selections: Map<string, unknown> } => {
      const selections = new Map<string, unknown>();
      const store = {
        get: (chatId: string) => selections.get(chatId),
        set: (chatId: string, presetName: string, updatedBy: string, extras: { declared?: { model?: string; reasoningEffort?: string } } = {}) => {
          const value = { chatId, presetName, updatedBy, updatedAt: new Date().toISOString(), ...extras };
          selections.set(chatId, value);
          return value;
        },
      };
      return { store: store as unknown as import('./agent-selection-store.js').AgentSelectionStore, selections };
    };

    it('persists explicit overrides without exposing the internal credential base', () => {
      const { store, selections } = fakeStore();
      const pool = new ChatSessionPool({ agentRuntimes: presets, agentSelections: store });
      expect(pool.declareChatRuntimeProfile('oc_new', declaration, 'creator')).toEqual({
        ok: true,
        active: { agentBackend: 'codex', model: 'gpt-5.3-codex', reasoningEffort: 'high' },
        sessionBoundary: 'new-session',
      });
      expect(selections.get('oc_new')).toMatchObject({ presetName: 'codex', updatedBy: 'creator', declared: { model: 'gpt-5.3-codex', reasoningEffort: 'high' } });
      pool.getOrCreateChatAgent('oc_new', createMockCallbacks());
      expect(AgentFactory.createChatAgent).toHaveBeenLastCalledWith('pilot', 'oc_new', expect.anything(), expect.objectContaining({ agentBackend: 'codex', model: 'gpt-5.3-codex', reasoningEffort: 'high' }));
      // The active runtime object keeps main's shape: it carries the effort but
      // never an origin field (the declaration lives in the selection record).
      expect(pool.getActiveAgentRuntime('oc_new')).toMatchObject({ model: 'gpt-5.3-codex', reasoningEffort: 'high' });
      expect(pool.getActiveAgentRuntime('oc_new')).not.toHaveProperty('origin');
      expect(pool.getActiveAgentRuntime('oc_new')).not.toHaveProperty('thinking');
      pool.disposeAll();
    });

    it('rejects unsupported reasoning effort with an actionable error and binds nothing', () => {
      const { store, selections } = fakeStore();
      const pool = new ChatSessionPool({ agentRuntimes: presets, agentSelections: store });
      const rejected = pool.declareChatRuntimeProfile('oc_bad', { harness: 'claude', model: 'claude-sonnet', reasoningEffort: 'high' }, 'creator');
      expect(rejected).toMatchObject({ ok: false, error: expect.stringContaining('does not support a reasoning effort') });
      expect(selections.size).toBe(0);
      pool.disposeAll();
    });

    it('validate-only probes bind nothing and return no credential-base name', () => {
      const { store, selections } = fakeStore();
      const pool = new ChatSessionPool({ agentRuntimes: presets, agentSelections: store });
      const probe = pool.declareChatRuntimeProfile('oc_probe', declaration, 'preflight', { persist: false });
      expect(probe).toEqual({ ok: true, active: { agentBackend: 'codex', model: 'gpt-5.3-codex', reasoningEffort: 'high' }, sessionBoundary: 'new-session' });
      expect(selections.size).toBe(0);
      pool.disposeAll();
    });

    it('is idempotent when the same explicit profile is redeclared', () => {
      const { store, selections } = fakeStore();
      const pool = new ChatSessionPool({ agentRuntimes: presets, agentSelections: store });
      expect(pool.declareChatRuntimeProfile('oc_retry', declaration, 'creator')).toMatchObject({ ok: true });
      expect(pool.declareChatRuntimeProfile('oc_retry', declaration, 'creator')).toMatchObject({ ok: true });
      expect(selections.get('oc_retry')).toMatchObject({ presetName: 'codex', declared: { model: 'gpt-5.3-codex', reasoningEffort: 'high' } });
      pool.disposeAll();
    });

    it('preserves /agent use precedence over the creation binding', () => {
      const { store } = fakeStore();
      const pool = new ChatSessionPool({ agentRuntimes: presets, agentSelections: store, defaultAgentRuntimeForChat: () => 'default' });
      expect(pool.declareChatRuntimeProfile('oc_chain', declaration, 'creator')).toMatchObject({ ok: true });
      pool.getOrCreateChatAgent('oc_chain', createMockCallbacks());
      expect(AgentFactory.createChatAgent).toHaveBeenLastCalledWith('pilot', 'oc_chain', expect.anything(), expect.objectContaining({ agentBackend: 'codex' }));
      expect(pool.switchAgentRuntime('oc_chain', 'default', undefined, undefined, 'user')).toMatchObject({ ok: true, active: { name: 'default' } });
      pool.getOrCreateChatAgent('oc_chain', createMockCallbacks());
      expect(AgentFactory.createChatAgent).toHaveBeenLastCalledWith('pilot', 'oc_chain', expect.anything(), expect.objectContaining({ agentBackend: 'claude', model: 'claude-sonnet' }));
      pool.disposeAll();
    });

    it('resolves one precedence chain: session command > creation declaration > global default (#4913 r5)', () => {
      const { store, selections } = fakeStore();
      const pool = new ChatSessionPool({ agentRuntimes: presets, agentSelections: store, defaultAgentRuntimeForChat: () => 'default' });
      // 1. Global default: no declaration and no command resolve the configured default.
      expect(pool.getActiveAgentRuntime('oc_tier')).toMatchObject({ name: 'default', agentBackend: 'claude', model: 'claude-sonnet' });
      expect(pool.getActiveAgentRuntime('oc_tier')).not.toHaveProperty('reasoningEffort');
      // 2. Creation declaration: the chat-level runtime configuration wins over the default.
      expect(pool.declareChatRuntimeProfile('oc_tier', declaration, 'creator')).toMatchObject({ ok: true });
      expect(pool.getActiveAgentRuntime('oc_tier')).toMatchObject({ name: 'codex', agentBackend: 'codex', model: 'gpt-5.3-codex', reasoningEffort: 'high' });
      // 3. Session command: /agent use wins over the declaration; its saved record
      //    carries no declaration, so the effort/model of the declaration are gone.
      expect(pool.switchAgentRuntime('oc_tier', 'default', undefined, undefined, 'user')).toMatchObject({ ok: true, active: { name: 'default' } });
      expect(selections.get('oc_tier')).toMatchObject({ presetName: 'default', updatedBy: 'user' });
      expect(selections.get('oc_tier')).not.toHaveProperty('declared');
      expect(pool.getActiveAgentRuntime('oc_tier')).toMatchObject({ name: 'default', agentBackend: 'claude', model: 'claude-sonnet' });
      expect(pool.getActiveAgentRuntime('oc_tier')).not.toHaveProperty('reasoningEffort');
      pool.disposeAll();
    });

    it('composes /agent backend|model switches onto the creation declaration without touching it (#4913 × #5255)', () => {
      // A backend switch is only offered for an api-connected llm binding
      // (main's backendLlmCompatibility), so this fixture carries apiProtocol.
      const runtimes = {
        default: { apiKey: 'test-key', llm: 'test', apiProtocol: 'anthropic' as const, agentBackend: 'claude' as const, model: 'claude-sonnet' },
        codex: { apiKey: 'test-key', llm: 'test', apiProtocol: 'anthropic' as const, agentBackend: 'codex' as const, model: 'gpt-5.2-codex' },
      };
      const { store, selections } = fakeStore();
      const pool = new ChatSessionPool({
        agentRuntimes: runtimes,
        agentSelections: store,
        validateRuntimeBackend: () => ({ available: true }),
      });
      expect(pool.declareChatRuntimeProfile('oc_ortho', declaration, 'creator')).toMatchObject({ ok: true });
      // /agent backend flips the backend dimension only: the declared model (not
      // the raw `codex` entry's model) carries across, per main's
      // composeSessionRuntime semantics; the declaration is the base being
      // overridden, so its effort stays a backend-agnostic setting.
      expect(pool.switchAgentBackend('oc_ortho', 'claude')).toMatchObject({
        ok: true,
        active: { agentBackend: 'claude', model: 'gpt-5.3-codex', reasoningEffort: 'high', backendOverride: 'claude' },
        sessionBoundary: 'new-session',
      });
      pool.getOrCreateChatAgent('oc_ortho', createMockCallbacks());
      expect(AgentFactory.createChatAgent).toHaveBeenLastCalledWith(
        'pilot', 'oc_ortho', expect.anything(),
        expect.objectContaining({ agentBackend: 'claude', model: 'gpt-5.3-codex', reasoningEffort: 'high' })
      );
      // /agent model compares against the declared model, not the entry's.
      expect(pool.switchAgentModel('oc_ortho', 'claude-opus')).toMatchObject({
        ok: true,
        active: { agentBackend: 'claude', model: 'claude-opus', reasoningEffort: 'high', backendOverride: 'claude', modelOverride: 'claude-opus' },
      });
      // Naming the declared model again clears the model override while the
      // backend switch stays: two independent dimensions.
      expect(pool.switchAgentModel('oc_ortho', 'gpt-5.3-codex')).toMatchObject({
        ok: true,
        active: { agentBackend: 'claude', model: 'gpt-5.3-codex', backendOverride: 'claude' },
      });
      expect(pool.getActiveAgentRuntime('oc_ortho')).not.toHaveProperty('modelOverride');
      // Session switches never rewrite the chat's record: the declaration stays
      // the chat-level configuration, and another session of the same chat
      // resolves straight back to it.
      expect(selections.get('oc_ortho')).toMatchObject({ presetName: 'codex', declared: { model: 'gpt-5.3-codex', reasoningEffort: 'high' } });
      expect(pool.getActiveAgentRuntime('oc_ortho', 'thread-2')).toMatchObject({ agentBackend: 'codex', model: 'gpt-5.3-codex', reasoningEffort: 'high' });
      expect(pool.getActiveAgentRuntime('oc_ortho', 'thread-2')).not.toHaveProperty('backendOverride');
      pool.disposeAll();
    });
  });
});

describe('ChatSessionPool orthogonal dimension switches (Issue #5255)', () => {
  const mixedPresets = {
    default: {
      apiKey: 'k-claude', llm: 'direct', agentBackend: 'claude' as const,
      model: 'claude-sonnet', apiProtocol: 'anthropic' as const,
    },
    fast: {
      apiKey: 'k-fast', llm: 'direct', agentBackend: 'pi' as const,
      model: 'glm-flash', apiProtocol: 'anthropic' as const,
    },
  };
  const okBackend = () => ({ available: true });

  it('switches only the backend and keeps the model dimension of the preset', () => {
    const validateRuntimeBackend = vi.fn().mockReturnValue({ available: true });
    const pool = new ChatSessionPool({ agentRuntimes: mixedPresets, validateRuntimeBackend });
    const callbacks = createMockCallbacks();
    const old = pool.getOrCreateChatAgent('chat-ortho', callbacks);
    try {
      expect(pool.switchAgentBackend('chat-ortho', 'pi')).toEqual({
        ok: true,
        active: { name: 'default', agentBackend: 'pi', model: 'claude-sonnet', backendOverride: 'pi' },
        sessionBoundary: 'new-session',
      });
      // new native session semantics: the old agent is disposed and the
      // replacement is constructed fresh with skipHistory
      expect(old.dispose).toHaveBeenCalledOnce();
      expect(validateRuntimeBackend).toHaveBeenLastCalledWith('pi', {
        apiKey: 'test-key', model: 'claude-sonnet', apiProtocol: 'anthropic',
      });
      expect(AgentFactory.createChatAgent).toHaveBeenLastCalledWith(
        'pilot', 'chat-ortho', callbacks,
        expect.objectContaining({ agentBackend: 'pi', model: 'claude-sonnet', skipHistory: true, sdkSessionKey: 'chat-ortho' })
      );
      expect(pool.getActiveAgentRuntime('chat-ortho')).toEqual({
        name: 'default', agentBackend: 'pi', model: 'claude-sonnet', backendOverride: 'pi',
      });
    } finally { pool.disposeAll(); }
  });

  it('composes a dimension override onto the chat\'s saved /agent use choice and clears it on the next use (#5255 × #5476)', () => {
    // The saved store mimics AgentSelectionStore's read surface only.
    const saved = new Map<string, { presetName: string; updatedAt: string; actorId: string }>();
    const selections = {
      get: (chatId: string) => saved.get(chatId),
      set: (chatId: string, presetName: string, actorId: string) => {
        saved.set(chatId, { presetName, updatedAt: new Date().toISOString(), actorId });
      },
    };
    const pool = new ChatSessionPool({
      agentRuntimes: mixedPresets,
      validateRuntimeBackend: okBackend,
      agentSelections: selections as never,
    });
    const callbacks = createMockCallbacks();
    pool.getOrCreateChatAgent('chat-saved', callbacks);
    try {
      // A saved `fast` (pi / glm-flash) choice is the base for a NEW session
      // of the same chat, and the backend override composes onto it.
      expect(pool.switchAgentRuntime('chat-saved', 'fast', undefined, undefined, 'ou_op')).toMatchObject({ ok: true });
      expect(saved.get('chat-saved')?.presetName).toBe('fast');
      expect(pool.switchAgentModel('chat-saved', 'glm-5.3')).toMatchObject({
        ok: true,
        active: { name: 'fast', agentBackend: 'pi', model: 'glm-5.3', modelOverride: 'glm-5.3' },
      });
      // `use` sets both dimensions at once: the model override is superseded.
      expect(pool.switchAgentRuntime('chat-saved', 'default')).toMatchObject({
        ok: true,
        active: { name: 'default', agentBackend: 'claude', model: 'claude-sonnet' },
      });
      expect(pool.getActiveAgentRuntime('chat-saved')).toEqual({
        name: 'default', agentBackend: 'claude', model: 'claude-sonnet',
      });
    } finally { pool.disposeAll(); }
  });

  it('stacks a model switch on top of a backend override', () => {
    const pool = new ChatSessionPool({ agentRuntimes: mixedPresets, validateRuntimeBackend: okBackend });
    const callbacks = createMockCallbacks();
    pool.getOrCreateChatAgent('chat-stack', callbacks);
    try {
      expect(pool.switchAgentBackend('chat-stack', 'pi')).toMatchObject({ ok: true });
      expect(pool.switchAgentModel('chat-stack', 'glm-5.3')).toEqual({
        ok: true,
        active: {
          name: 'default', agentBackend: 'pi', model: 'glm-5.3',
          backendOverride: 'pi', modelOverride: 'glm-5.3',
        },
        sessionBoundary: 'new-session',
      });
      expect(AgentFactory.createChatAgent).toHaveBeenLastCalledWith(
        'pilot', 'chat-stack', callbacks,
        expect.objectContaining({ agentBackend: 'pi', model: 'glm-5.3', skipHistory: true })
      );
    } finally { pool.disposeAll(); }
  });

  it('answers an incompatible backend with the binding-compatible options, keeping the session', () => {
    const openaiPresets = {
      glm: { apiKey: 'k', llm: 'glm', agentBackend: 'pi' as const, model: 'glm-5', apiProtocol: 'openai' as const },
    };
    const pool = new ChatSessionPool({ agentRuntimes: openaiPresets, validateRuntimeBackend: okBackend });
    const old = pool.getOrCreateChatAgent('chat-openai', createMockCallbacks());
    const created = vi.mocked(AgentFactory.createChatAgent).mock.calls.length;
    try {
      const rejected = pool.switchAgentBackend('chat-openai', 'claude');
      expect(rejected).toMatchObject({
        ok: false,
        error: expect.stringContaining('anthropic-protocol'),
        // #5338: the OpenAI-protocol binding can also serve codex (#5006's
        // miniswe needs a baseUrl and stays out). agy is subscription-backed
        // and needs no llm binding (#5807).
        options: ['pi', 'codex', 'agy'],
      });
      expect(old.dispose).not.toHaveBeenCalled();
      expect(pool.get('chat-openai')).toBe(old);
      expect(AgentFactory.createChatAgent).toHaveBeenCalledTimes(created);
      expect(pool.getActiveAgentRuntime('chat-openai')).toEqual({
        name: 'glm', agentBackend: 'pi', model: 'glm-5',
      });
    } finally { pool.disposeAll(); }
  });

  it('rejects an unknown backend with the full switchable list', () => {
    const pool = new ChatSessionPool({ agentRuntimes: mixedPresets, validateRuntimeBackend: okBackend });
    try {
      // miniswe joined the switchable domain in main (#5006); a genuinely
      // unknown value still gets the full list.
      expect(pool.switchAgentBackend('chat-unknown', 'nope' as 'claude')).toMatchObject({
        ok: false,
        error: expect.stringContaining('Unknown agent backend'),
        options: ['claude', 'pi', 'codex', 'dsh', 'miniswe', 'agy'],
      });
    } finally { pool.disposeAll(); }
  });

  it('validates codex model ids against the effective backend and offers preset models', () => {
    const codexPresets = {
      default: { apiKey: '', llm: 'native', agentBackend: 'codex' as const, model: 'gpt-5.6' },
      claudeAlt: { apiKey: 'k', llm: 'direct', agentBackend: 'claude' as const, model: 'claude-sonnet', apiProtocol: 'anthropic' as const },
    };
    const pool = new ChatSessionPool({ agentRuntimes: codexPresets, validateRuntimeBackend: okBackend });
    try {
      const rejected = pool.switchAgentModel('chat-codex', 'claude-sonnet');
      expect(rejected).toMatchObject({
        ok: false,
        error: expect.stringContaining('not a valid codex model identifier'),
        // only the models usable on the codex dimension are offered
        options: ['gpt-5.6'],
      });
      expect(pool.switchAgentModel('chat-codex', 'gpt-6-luna')).toEqual({
        ok: true,
        active: { name: 'default', agentBackend: 'codex', model: 'gpt-6-luna', modelOverride: 'gpt-6-luna' },
        sessionBoundary: 'new-session',
      });
      // choice recorded before any agent existed: first creation composes it
      pool.getOrCreateChatAgent('chat-codex', createMockCallbacks());
      expect(AgentFactory.createChatAgent).toHaveBeenLastCalledWith(
        'pilot', 'chat-codex',
        expect.anything(),
        expect.objectContaining({ agentBackend: 'codex', model: 'gpt-6-luna', skipHistory: true })
      );
    } finally { pool.disposeAll(); }
  });

  it('treats /agent use as setting both dimensions and clears the overrides', () => {
    const pool = new ChatSessionPool({ agentRuntimes: mixedPresets, validateRuntimeBackend: okBackend });
    const callbacks = createMockCallbacks();
    pool.getOrCreateChatAgent('chat-use', callbacks);
    try {
      expect(pool.switchAgentBackend('chat-use', 'pi')).toMatchObject({ ok: true });
      expect(pool.switchAgentModel('chat-use', 'glm-5.3')).toMatchObject({ ok: true });
      expect(pool.switchAgentRuntime('chat-use', 'fast')).toEqual({
        ok: true,
        active: { name: 'fast', agentBackend: 'pi', model: 'glm-flash' },
        sessionBoundary: 'new-session',
      });
      expect(AgentFactory.createChatAgent).toHaveBeenLastCalledWith(
        'pilot', 'chat-use', callbacks,
        expect.objectContaining({ agentBackend: 'pi', model: 'glm-flash' })
      );
      // switching a dimension back to the preset value clears the override
      expect(pool.switchAgentModel('chat-use', 'glm-flash')).toEqual({
        ok: true,
        active: { name: 'fast', agentBackend: 'pi', model: 'glm-flash' },
        sessionBoundary: 'new-session',
      });
      expect(pool.getActiveAgentRuntime('chat-use')).toEqual({ name: 'fast', agentBackend: 'pi', model: 'glm-flash' });
    } finally { pool.disposeAll(); }
  });

  it('recomposes the overrides when the agent is rebuilt after reset', () => {
    const pool = new ChatSessionPool({ agentRuntimes: mixedPresets, validateRuntimeBackend: okBackend });
    expect(pool.switchAgentModel('chat-rebuild', 'glm-5.3')).toMatchObject({ ok: true });
    const first = pool.getOrCreateChatAgent('chat-rebuild', createMockCallbacks());
    expect(first).toBeDefined();
    pool.reset('chat-rebuild');
    pool.getOrCreateChatAgent('chat-rebuild', createMockCallbacks());
    expect(AgentFactory.createChatAgent).toHaveBeenLastCalledWith(
      'pilot', 'chat-rebuild',
      expect.anything(),
      expect.objectContaining({ agentBackend: 'claude', model: 'glm-5.3' })
    );
    pool.disposeAll();
  });

  it('keeps the dimensions across idle eviction', () => {
    const pool = new ChatSessionPool({
      agentRuntimes: mixedPresets, validateRuntimeBackend: okBackend, idleTimeoutMs: 1,
    });
    pool.getOrCreateChatAgent('chat-evict-ortho', createMockCallbacks());
    pool.evictIdleAgents(Date.now() + 100);
    expect(pool.switchAgentBackend('chat-evict-ortho', 'pi')).toMatchObject({ ok: true });
    expect(pool.switchAgentModel('chat-evict-ortho', 'glm-5.3')).toMatchObject({ ok: true });
    const fresh = createMockCallbacks();
    pool.getOrCreateChatAgent('chat-evict-ortho', fresh);
    expect(AgentFactory.createChatAgent).toHaveBeenLastCalledWith(
      'pilot', 'chat-evict-ortho', fresh,
      expect.objectContaining({ agentBackend: 'pi', model: 'glm-5.3' })
    );
    pool.disposeAll();
  });

  describe('singleton default without an agents: map', () => {
    const withSingleton = (
      impl: (options: AgentCreateOptions) => ReturnType<typeof AgentFactory.resolveConfig>,
      run: () => void
    ): void => {
      const mock = vi.mocked(AgentFactory.resolveConfig);
      const original = mock.getMockImplementation();
      mock.mockImplementation((options: AgentCreateOptions = {}) => impl(options));
      try { run(); } finally { mock.mockImplementation(original!); }
    };

    it('switches the model dimension with the singleton as the base value', () => {
      withSingleton(
        (options) => ({
          apiKey: 'singleton-key',
          model: options.model ?? 'claude-sonnet',
          agentBackend: options.agentBackend ?? 'claude',
          permissionMode: 'bypassPermissions',
        }),
        () => {
          const pool = new ChatSessionPool({ validateRuntimeBackend: okBackend });
          try {
            expect(pool.switchAgentModel('solo-model', 'claude-opus-4')).toEqual({
              ok: true,
              active: { name: 'default', agentBackend: 'claude', model: 'claude-opus-4', modelOverride: 'claude-opus-4' },
              sessionBoundary: 'new-session',
            });
            pool.getOrCreateChatAgent('solo-model', createMockCallbacks());
            expect(AgentFactory.createChatAgent).toHaveBeenLastCalledWith(
              'pilot', 'solo-model',
              expect.anything(),
              expect.objectContaining({ model: 'claude-opus-4', skipHistory: true })
            );
          } finally { pool.disposeAll(); }
        }
      );
    });

    it('switches the backend dimension carrying the singleton llm binding', () => {
      withSingleton(
        (options) => ({
          apiKey: 'singleton-key',
          model: options.model ?? 'claude-sonnet',
          apiProtocol: options.apiProtocol ?? 'anthropic',
          agentBackend: options.agentBackend ?? 'claude',
          permissionMode: 'bypassPermissions',
        }),
        () => {
          const pool = new ChatSessionPool({ validateRuntimeBackend: okBackend });
          try {
            expect(pool.switchAgentBackend('solo-backend', 'pi')).toEqual({
              ok: true,
              active: { name: 'default', agentBackend: 'pi', model: 'claude-sonnet', backendOverride: 'pi' },
              sessionBoundary: 'new-session',
            });
            pool.getOrCreateChatAgent('solo-backend', createMockCallbacks());
            expect(AgentFactory.createChatAgent).toHaveBeenLastCalledWith(
              'pilot', 'solo-backend',
              expect.anything(),
              expect.objectContaining({ agentBackend: 'pi', model: 'claude-sonnet' })
            );
          } finally { pool.disposeAll(); }
        }
      );
    });

    it('refuses an api-dependent backend from a codex singleton and lists what works', () => {
      withSingleton(
        (options) => ({
          apiKey: '',
          model: options.model ?? 'gpt-5.6',
          agentBackend: options.agentBackend ?? 'codex',
          permissionMode: 'bypassPermissions',
        }),
        () => {
          const pool = new ChatSessionPool({ validateRuntimeBackend: okBackend });
          try {
            expect(pool.switchAgentBackend('solo-codex', 'pi')).toMatchObject({
              ok: false,
              error: expect.stringContaining('api connection'),
              options: ['codex', 'agy'],
            });
            expect(pool.getActiveAgentRuntime('solo-codex')).toEqual({
              name: 'default', agentBackend: 'codex', model: 'gpt-5.6',
            });
            // /agent use keeps requiring a configured preset map
            expect(pool.switchAgentRuntime('solo-codex', 'fast')).toMatchObject({
              ok: false,
              error: expect.stringContaining('No named agent runtimes are configured'),
            });
          } finally { pool.disposeAll(); }
        }
      );
    });
  });
});

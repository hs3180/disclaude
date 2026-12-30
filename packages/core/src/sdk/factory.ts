/**
 * Agent SDK Provider 工厂
 *
 * 提供创建和管理 Provider 实例的统一入口。
 * 支持运行时切换不同的 Agent SDK 实现。
 */

import type { IAgentSDKProvider, ProviderFactory, ProviderConstructor } from './interface.js';
import { createHash } from 'node:crypto';
import type { ProviderInfo } from './types.js';
import type { DeepSeekHarnessProviderOptions } from './providers/deepseek/provider.js';
import {
  ClaudeSDKProvider,
  PiAgentProvider,
  CodexAgentProvider,
  DeepSeekHarnessProvider,
} from './providers/index.js';
// Imported from its own module so provider-list tests that mock
// ./providers/index.js do not need to know about the optional backend.
import {
  MiniSweAgentProvider,
  type MiniSweAgentProviderOptions,
} from './providers/miniswe/index.js';
import {
  AgyAgentProvider,
  type AgyAgentProviderOptions,
} from './providers/agy/index.js';
import { Config, type AgentConfig } from '../config/index.js';
import type { BaseAgentConfig } from '../agents/types.js';

/**
 * 已注册的 Provider 类型
 */
export type ProviderType = 'claude' | 'pi' | 'codex' | string;

/**
 * Map a resolved agent preset (or global agent config) onto the DSH
 * provider's construction options (Issue #5679: the bound LLM's `model` is
 * the DSH wire model — it is passed through verbatim, never alias-resolved).
 */
export function dshOptions(
  settings?: AgentConfig & Partial<BaseAgentConfig>
): DeepSeekHarnessProviderOptions {
  const defaults = settings === undefined ? Config.getAgentConfig() : undefined;
  const selected = settings ?? { ...defaults?.settings, ...defaults };
  return {
    mode: selected.mode ?? 'standard',
    dshHome: selected.dshHome || process.env.DSH_HOME || undefined,
    apiKey: selected.apiKey,
    ...(selected.apiProtocol
      ? {
          api: {
            protocol: selected.apiProtocol,
            baseUrl: selected.apiBaseUrl ?? '',
            model: selected.model ?? '',
          },
        }
      : {}),
  };
}

/**
 * mini-swe-agent options (Issue #5006) from the selected agent preset.
 *
 * Execution settings only — endpoint, model and credentials belong to the
 * bound llms.<name>.api connection and never pass through this path.
 */
function minisweOptions(
  settings?: AgentConfig & Partial<BaseAgentConfig>
): MiniSweAgentProviderOptions {
  const block = settings?.miniswe;
  return {
    ...(block?.binary ? { binary: block.binary } : {}),
    ...(block?.executionEnvironment ? { executionEnvironment: block.executionEnvironment } : {}),
    ...(block?.timeoutMs !== undefined ? { timeoutMs: block.timeoutMs } : {}),
  };
}

/**
 * Antigravity CLI options (Issue #5807) from the selected agent preset.
 * Antigravity authenticates through its own isolated HOME (`disclaude harness
 * login agy`), independent of API keys and bound LLM credentials.
 */
function agyOptions(
  settings?: AgentConfig & Partial<BaseAgentConfig>
): AgyAgentProviderOptions {
  const block = settings?.agy;
  return {
    ...(block?.binary ? { binary: block.binary } : {}),
    ...(block?.home ? { home: block.home } : {}),
    ...(block?.transport ? { transport: block.transport } : {}),
    ...(block?.mode ? { mode: block.mode } : {}),
    ...(block?.timeoutMs !== undefined ? { timeoutMs: block.timeoutMs } : {}),
    ...(block?.idleTimeoutMs !== undefined ? { idleTimeoutMs: block.idleTimeoutMs } : {}),
    ...(block?.turnStallMs !== undefined ? { turnStallMs: block.turnStallMs } : {}),
    ...(block?.approvalPolicy ? { approvalPolicy: block.approvalPolicy } : {}),
    ...(block?.spareCount !== undefined ? { spareCount: block.spareCount } : {}),
    ...(block?.spareTtlMs !== undefined ? { spareTtlMs: block.spareTtlMs } : {}),
    ...(block?.maxParked !== undefined ? { maxParked: block.maxParked } : {}),
    ...(block?.keepConversationMs !== undefined
      ? { keepConversationMs: block.keepConversationMs }
      : {}),
    ...(block?.maxConversations !== undefined
      ? { maxConversations: block.maxConversations }
      : {}),
    ...(block?.mcpTools !== undefined ? { mcpTools: block.mcpTools } : {}),
    ...(block?.seedOversizedReplay !== undefined
      ? { seedOversizedReplay: block.seedOversizedReplay }
      : {}),
  };
}

function providerCacheKey(type: ProviderType, settings?: AgentConfig): string {
  if (type === 'agy') {
    // Credentials never enter the key: Antigravity login lives in its
    // isolated HOME and is not a provider option.
    const options = agyOptions(settings);
    return JSON.stringify({
      binary: options.binary ?? '',
      home: options.home ?? '',
      transport: options.transport ?? 'auto',
      mode: options.mode ?? 'auto',
      timeoutMs: options.timeoutMs ?? 900_000,
      idleTimeoutMs: options.idleTimeoutMs ?? 240_000,
      turnStallMs: options.turnStallMs ?? 10_000,
      approvalPolicy: options.approvalPolicy ?? 'ask',
      spareCount: options.spareCount ?? 0,
      spareTtlMs: options.spareTtlMs ?? 600_000,
      maxConversations: options.maxConversations ?? 32,
      keepConversationMs: options.keepConversationMs ?? 86_400_000,
      mcpTools: options.mcpTools ?? true,
      seedOversizedReplay: options.seedOversizedReplay ?? false,
    });
  }
  if (type === 'miniswe') {
    // Provider variants differ by execution settings only; credentials are
    // never part of the key.
    const options = minisweOptions(settings);
    return JSON.stringify({
      binary: options.binary ?? 'mini',
      executionEnvironment: options.executionEnvironment ?? 'local',
      timeoutMs: options.timeoutMs ?? 0,
    });
  }
  if (type !== 'dsh') {
    return 'default';
  }
  const options = dshOptions(settings);
  return JSON.stringify({
    mode: options.mode ?? 'standard',
    api: options.api,
    dshHome: options.dshHome ?? process.env.DSH_HOME,
    // Keep credential values out of cache identifiers.
    credential: createHash('sha256')
      .update(options.apiKey ?? '')
      .digest('hex'),
  });
}

/**
 * Provider 注册表
 */
const providerRegistry = new Map<ProviderType, ProviderFactory>([
  ['claude', () => new ClaudeSDKProvider()],
  ['pi', () => new PiAgentProvider()],
  // Issue #4629 (S1 of #4627); sandbox override #4631 (S4); governance
  // caps wired in #4634 (S7).
  [
    'codex',
    () =>
      new CodexAgentProvider({
        sandboxOverride: Config.CODEX_SANDBOX,
        fullAccess: Config.FULL_ACCESS,
        networkAccess: Config.CODEX_NETWORK_ACCESS,
        maxActiveSessions: Config.CODEX_MAX_ACTIVE_SESSIONS,
        maxConcurrentRuns: Config.CODEX_MAX_CONCURRENT_RUNS,
        weeklyQuota: Config.CODEX_WEEKLY_QUOTA,
        transport: Config.CODEX_TRANSPORT,
        model: Config.CODEX_MODEL || undefined,
        modelSource: Config.CODEX_MODEL_SOURCE,
        reasoningEffort: Config.CODEX_REASONING_EFFORT,
        reasoningEffortSource: Config.CODEX_REASONING_EFFORT_SOURCE,
      }),
  ],
  ['dsh', (settings) => new DeepSeekHarnessProvider(dshOptions(settings))],
  // Issue #5006: optional mini-swe-agent backend (headless CLI subprocess,
  // LiteLLM/OpenAI-compatible model backends). Fail-fast binary detection and
  // unavailable reporting live in the provider.
  ['miniswe', (settings) => new MiniSweAgentProvider(minisweOptions(settings))],
  // Issue #5807: Antigravity CLI backend (real agy TUI over pty, headless
  // stream-json fallback). Auth is Antigravity's own isolated-HOME login.
  ['agy', (settings) => new AgyAgentProvider(agyOptions(settings))],
]);

/**
 * 默认 Provider 类型
 */
let defaultProviderType: ProviderType = 'claude';

/**
 * 缓存的 Provider 实例
 */
const providerCache = new Map<ProviderType, Map<string, IAgentSDKProvider>>();

/**
 * 获取 Provider 实例
 *
 * 如果缓存中存在则返回缓存的实例，否则创建新实例。
 *
 * @param type - Provider 类型，默认使用 defaultProviderType
 * @returns Provider 实例
 * @throws 如果 Provider 类型未注册
 */
export function getProvider(
  type?: ProviderType,
  settings?: AgentConfig & Partial<BaseAgentConfig>
): IAgentSDKProvider {
  const providerType = type ?? defaultProviderType;

  // Issue #4224: builtin skills/agents are now discovered in place via the
  // local-plugin option wired in adaptOptions() — no copy-on-start here.

  // 检查缓存
  const cacheKey = providerCacheKey(providerType, settings);
  const cached = providerCache.get(providerType)?.get(cacheKey);
  if (cached) {
    return cached;
  }

  // 获取工厂函数
  const factory = providerRegistry.get(providerType);
  if (!factory) {
    throw new Error(
      `Unknown provider type: ${providerType}. Available: ${[...providerRegistry.keys()].join(', ')}`
    );
  }

  // 创建并缓存实例
  const provider = factory(settings);
  const instances = providerCache.get(providerType) ?? new Map<string, IAgentSDKProvider>();
  instances.set(cacheKey, provider);
  providerCache.set(providerType, instances);

  return provider;
}

/**
 * 注册新的 Provider 类型
 *
 * @param type - Provider 类型名称
 * @param factory - Provider 工厂函数
 */
export function registerProvider(type: ProviderType, factory: ProviderFactory): void {
  providerRegistry.set(type, factory);
  // 清除该类型的缓存
  providerCache.delete(type);
}

/**
 * 注册 Provider 类（构造函数）
 *
 * @param type - Provider 类型名称
 * @param constructor - Provider 构造函数
 */
export function registerProviderClass(type: ProviderType, constructor: ProviderConstructor): void {
  registerProvider(type, () => new constructor());
}

/**
 * 设置默认 Provider 类型
 *
 * @param type - Provider 类型
 */
export function setDefaultProvider(type: ProviderType): void {
  if (!providerRegistry.has(type)) {
    throw new Error(
      `Unknown provider type: ${type}. Available: ${[...providerRegistry.keys()].join(', ')}`
    );
  }
  defaultProviderType = type;
}

/**
 * 获取默认 Provider 类型
 */
export function getDefaultProviderType(): ProviderType {
  return defaultProviderType;
}

/**
 * 获取所有已注册的 Provider 信息
 */
export function getAvailableProviders(): ProviderInfo[] {
  const infos: ProviderInfo[] = [];

  for (const [type, factory] of providerRegistry) {
    try {
      const provider = factory();
      infos.push(provider.getInfo());
    } catch {
      infos.push({
        name: type,
        version: 'unknown',
        available: false,
        unavailableReason: 'Failed to create provider instance',
      });
    }
  }

  return infos;
}

/**
 * 清除 Provider 缓存
 *
 * 用于测试或需要重新创建 Provider 实例时。
 *
 * @param type - 可选，指定要清除的 Provider 类型。不指定则清除全部。
 */
export function clearProviderCache(type?: ProviderType): void {
  if (type) {
    providerCache.delete(type);
  } else {
    providerCache.clear();
  }
}

/**
 * 检查 Provider 是否可用
 *
 * @param type - Provider 类型
 * @returns Provider 是否可用
 */
export function isProviderAvailable(type: ProviderType): boolean {
  const factory = providerRegistry.get(type);
  if (!factory) {
    return false;
  }

  try {
    const provider = factory();
    return provider.validateConfig();
  } catch {
    return false;
  }
}

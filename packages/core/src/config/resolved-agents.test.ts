import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveConfiguredAgents, validateResolvedAgent } from './resolved-agents.js';
import { resolveSessionAgentRuntime } from './agent-runtime.js';
import { validateConfig, validateRequiredConfig } from './loader.js';
import { buildSdkEnv } from '../utils/sdk.js';
import type { ClaudeAgentConfig, DisclaudeConfig, LlmConfig } from './types.js';

/**
 * A stale `behavesAs` key the schema no longer declares (Issue #5422 r3).
 * Real user YAML is untyped; runtime key validation rejects it with
 * migration guidance, which these fixtures simulate.
 */
const staleBehavesAs = (behavesAs: string): ClaudeAgentConfig =>
  ({ behavesAs } as unknown as ClaudeAgentConfig);
// Stale `modelOverrides` fixtures need the same escape hatch: the key is
// removed from ClaudeAgentConfig, and these tests exist to prove it is
// rejected with migration guidance (Issue #5422 r6).
const staleModelOverrides = (modelOverrides: unknown): ClaudeAgentConfig =>
  ({ modelOverrides } as unknown as ClaudeAgentConfig);

afterEach(() => vi.unstubAllEnvs());
const configuration = (): DisclaudeConfig => ({
  agents: {
    codex: {
      llm: 'daily',
      default: true,
    },
    claude: { llm: 'proxy' },
    pi: { llm: 'other' },
  },
  llms: {
    daily: { defaultModel: 'gpt-6-luna', reasoningEffort: 'max', maxConcurrentSessions: 3 },
    proxy: {
      defaultModel: 'glm-5.3',
      api: { protocol: 'anthropic', baseUrl: 'https://proxy.example', apiKey: '$PROXY_KEY' },
    },
    other: { defaultModel: 'other-model', api: { protocol: 'openai', apiKey: '$OTHER_KEY' } },
  },
  channels: { feishu: { appId: 'test-app', appSecret: '$FEISHU_APP_SECRET' } },
});

// Shared preset builders (review: deduplicate test preset configuration).
// The same named-LLM bindings recur across the suites below; construct them
// once so repeated fixtures stay in sync. Behaviour assertions are unchanged.
const nativeDshLlm = (): LlmConfig => ({
  defaultModel: 'glm-5.3',
  api: { protocol: 'openai', baseUrl: 'https://dsh.example/v1', apiKey: '$DSH_TEST_KEY' },
});
const selectedDshLlm = (protocol: 'openai' | 'anthropic', apiKeyRef = '$DSH_KEY'): LlmConfig => ({
  defaultModel: 'glm-5.3',
  api: { protocol, baseUrl: 'https://selected.example/v1', apiKey: apiKeyRef },
});
const miniSweLlm = (): LlmConfig => ({
  defaultModel: 'openai/gpt-5.4',
  api: { protocol: 'openai', baseUrl: 'https://litellm.example/v1', apiKey: '$MINISWE_KEY' },
});
const nonDshLlmBinding = (backend: string) => (backend === 'codex' ? 'daily' : 'proxy');
const kimiTierOverrides = { 'claude-opus-5': 'kimi-k3.1-pro', 'claude-sonnet-4-5': 'glm-5.3' };
const tierEnv = (opus: string, sonnet = opus, haiku = opus) => ({
  ANTHROPIC_DEFAULT_OPUS_MODEL: opus,
  ANTHROPIC_DEFAULT_SONNET_MODEL: sonnet,
  ANTHROPIC_DEFAULT_HAIKU_MODEL: haiku,
});

describe('named runtime and LLM configuration', () => {
  it('accepts explicit auto metadata discovery as an opt-in', () => {
    const config = configuration();
    config.agents!.claude.autoCompactWindow = 'auto';
    expect(validateConfig(config)).toBe(true);
    const result = resolveConfiguredAgents(config);
    expect(result.ok && result.presets.claude.autoCompactWindow).toBe('auto');
  });
  it('accepts the progress-heartbeat brief switch on a runtime and carries it into the preset (Issue #5762)', () => {
    const config = configuration();
    config.agents!.claude.progressHeartbeat = { detail: 'tools' };
    expect(validateConfig(config)).toBe(true);
    const result = resolveConfiguredAgents(config);
    expect(result.ok && result.presets.claude.progressHeartbeat?.detail).toBe('tools');
  });
  it('rejects an unknown progressHeartbeat key or detail value (Issue #5762)', () => {
    const config = configuration();
    config.agents!.claude.progressHeartbeat = { detail: 'verbose' } as never;
    const result = resolveConfiguredAgents(config);
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.errors).toContain('agents.claude.progressHeartbeat.detail must be off, tools or labels');
  });
  it('accepts a defaultHarness that names a configured runtime', () => {
    const config = configuration();
    config.defaultHarness = 'claude';
    expect(validateConfig(config)).toBe(true);
    expect(resolveConfiguredAgents(config).ok).toBe(true);
  });
  it('rejects a defaultHarness that names no configured runtime', () => {
    const config = configuration();
    config.defaultHarness = 'missing';
    const result = resolveConfiguredAgents(config);
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.errors).toContain('defaultHarness must reference a defined agents entry');
  });
  it('rejects an empty defaultHarness', () => {
    const config = configuration();
    config.defaultHarness = '  ';
    const result = resolveConfiguredAgents(config);
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.errors).toContain('defaultHarness must be a non-empty string when set');
  });
  it.each(['openai', 'anthropic'] as const)(
    'resolves a DSH %s connection from its LLM',
    (protocol) => {
      vi.stubEnv('DSH_KEY', 'selected-test-key');
      const config = configuration();
      config.agents!.dsh = { llm: 'selected', mode: 'minimal' };
      config.llms!.selected = selectedDshLlm(protocol, '${DSH_KEY}');
      const result = resolveConfiguredAgents(config);
      expect(result.ok).toBe(true);
      if (!result.ok) {
        return;
      }
      expect(result.presets.dsh).toMatchObject({
        apiProtocol: protocol,
        apiBaseUrl: 'https://selected.example/v1',
        apiKey: 'selected-test-key',
      });
      expect(validateResolvedAgent(result.presets.dsh)).toBeUndefined();
    }
  );

  it.each([undefined, { protocol: 'openai', apiKey: '$DSH_KEY' }])(
    'requires an explicit DSH connection and address (%j)',
    (api) => {
      const config = configuration();
      config.agents!.dsh = { llm: 'selected' };
      config.llms!.selected = { defaultModel: 'glm-5.3', api: api as never };
      expect(resolveConfiguredAgents(config)).toEqual({
        ok: false,
        errors: [
          'llms.selected.api with protocol, baseUrl and credential reference is required for DSH',
        ],
      });
    }
  );

  it('requires the selected DSH credential without blocking a dormant binding', () => {
    vi.stubEnv('DSH_KEY', '');
    const config = configuration();
    config.agents!.dsh = { llm: 'selected' };
    config.llms!.selected = selectedDshLlm('openai');
    expect(validateRequiredConfig(config).valid).toBe(true);
    const result = resolveConfiguredAgents(config);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(validateResolvedAgent(result.presets.dsh)).toContain('credential');
    }
  });

  it('keeps minimal DSH settings on a named DSH agent with a Codex default', () => {
    const config = configuration();
    config.llms!.native = nativeDshLlm();
    config.agents!.dsh = {
      llm: 'native',
      mode: 'minimal',
      dshHome: '/dsh-home',
    };
    expect(resolveConfiguredAgents(config)).toMatchObject({
      ok: true,
      presets: {
        dsh: {
          agentBackend: 'dsh',
          mode: 'minimal',
          dshHome: '/dsh-home',
          apiProtocol: 'openai',
          apiBaseUrl: 'https://dsh.example/v1',
        },
      },
    });
  });

  it('rejects the legacy backend with migration guidance', () => {
    const config = configuration();
    config.llms!.native = nativeDshLlm();
    config.agents!.dsh = { backend: 'deepseek', llm: 'native' } as never;
    expect(resolveConfiguredAgents(config)).toEqual({
      ok: false,
      errors: [
        'agents.dsh.backend is unsupported; models and API connections belong in llms',
      ],
    });
  });

  it.each(['dsh', 'codex', 'pi', 'claude'] as const)(
    'rejects a deepseek block under %s with migration guidance',
    (backend) => {
      const config = configuration();
      config.llms!.native = nativeDshLlm();
      const binding = backend === 'codex' ? 'daily' : backend === 'dsh' ? 'native' : 'proxy';
      config.agents![backend] = { llm: binding, deepseek: { mode: 'minimal' } } as never;
      expect(resolveConfiguredAgents(config)).toEqual({
        ok: false,
        errors: [
          `agents.${backend}.deepseek is unsupported; keep mode and dshHome on the agent and move protocol, baseUrl and credential reference to llms.${binding}.api`,
        ],
      });
    }
  );

  it.each(['codex', 'pi', 'claude'] as const)('rejects DSH settings under %s', (backend) => {
    const config = configuration();
    config.agents![backend] = {
      llm: nonDshLlmBinding(backend),
      dsh: { provider: 'native-route' },
    } as never;
    expect(resolveConfiguredAgents(config)).toMatchObject({
      ok: false,
      errors: [
        `agents.${backend}.dsh is unsupported; keep mode and dshHome on the agent and move protocol, baseUrl and credential reference to llms.${nonDshLlmBinding(backend)}.api`,
      ],
    });
  });

  it.each(['minimal', 'standard'] as const)(
    'accepts %s mode and home without a dsh connection block',
    (mode) => {
      const config = configuration();
      config.llms!.native = nativeDshLlm();
      config.agents!.dsh = { llm: 'native', mode, dshHome: '/selected-home' };
      expect(resolveConfiguredAgents(config)).toMatchObject({
        ok: true,
        presets: {
          dsh: { agentBackend: 'dsh', mode, dshHome: '/selected-home' },
        },
      });
    }
  );

  it.each(['codex', 'pi', 'claude'] as const)('rejects unsupported mode on %s', (backend) => {
    const config = configuration();
    config.agents![backend] = {
      llm: nonDshLlmBinding(backend),
      mode: 'minimal',
    };
    expect(resolveConfiguredAgents(config)).toEqual({
      ok: false,
      errors: [`agents.${backend}.mode requires backend: dsh`],
    });
  });

  it.each([null, false, 42, '', 'typo', {}])('rejects malformed mode (%j)', (mode) => {
    const config = configuration();
    config.llms!.native = nativeDshLlm();
    config.agents!.dsh = { llm: 'native', mode: mode as never };
    expect(resolveConfiguredAgents(config)).toEqual({
      ok: false,
      errors: ['agents.dsh.mode must be minimal or standard'],
    });
  });

  it.each([undefined, 'standard'] as const)(
    'rejects nested mode with migration guidance (flat mode: %s)',
    (mode) => {
      const config = configuration();
      config.llms!.native = nativeDshLlm();
      config.agents!.dsh = {
        llm: 'native',
        mode,
        dsh: { mode: 'minimal' },
      } as never;
      expect(resolveConfiguredAgents(config)).toEqual({
        ok: false,
        errors: [
          'agents.dsh.dsh is unsupported; keep mode and dshHome on the agent and move protocol, baseUrl and credential reference to llms.native.api',
        ],
      });
    }
  );

  it.each(['codex', 'pi', 'claude'] as const)('rejects unsupported dshHome on %s', (backend) => {
    const config = configuration();
    config.agents![backend] = {
      llm: nonDshLlmBinding(backend),
      dshHome: '/selected-home',
    };
    expect(resolveConfiguredAgents(config)).toEqual({
      ok: false,
      errors: [`agents.${backend}.dshHome requires backend: dsh`],
    });
  });

  it.each([null, false, 42, '', '   ', {}])('rejects malformed dshHome (%j)', (dshHome) => {
    const config = configuration();
    config.llms!.native = nativeDshLlm();
    config.agents!.dsh = { llm: 'native', dshHome: dshHome as never };
    expect(resolveConfiguredAgents(config)).toEqual({
      ok: false,
      errors: ['agents.dsh.dshHome must be a non-empty string'],
    });
  });

  it.each([undefined, '/selected-home'])(
    'rejects nested home with migration guidance (flat home: %s)',
    (dshHome) => {
      const config = configuration();
      config.llms!.native = nativeDshLlm();
      config.agents!.dsh = {
        llm: 'native',
        dshHome,
        dsh: { dshHome: '/legacy-home' },
      } as never;
      expect(resolveConfiguredAgents(config)).toEqual({
        ok: false,
        errors: [
          'agents.dsh.dsh is unsupported; keep mode and dshHome on the agent and move protocol, baseUrl and credential reference to llms.native.api',
        ],
      });
    }
  );

  it.each([
    null,
    'minimal',
    { mode: 'typo' },
    { provider: '' },
    { dshHome: 42 },
    { apiKeyEnv: '$DSH_TEST_KEY' },
    { ignoredSetting: true },
  ])('rejects malformed or ignored DSH settings (%j)', (dsh) => {
    const config = configuration();
    config.llms!.native = nativeDshLlm();
    config.agents!.dsh = { llm: 'native', dsh } as never;
    expect(resolveConfiguredAgents(config).ok).toBe(false);
  });

  it('resolves model vendors through API formats and independently binds native agents', () => {
    vi.stubEnv('PROXY_KEY', 'proxy-secret');
    const result = resolveConfiguredAgents(configuration());
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.presets.claude).toMatchObject({
      model: 'glm-5.3',
      apiProtocol: 'anthropic',
      apiKey: 'proxy-secret',
    });
    expect(result.presets.pi.apiProtocol).toBe('openai');
    expect(result.presets.codex).toMatchObject({
      apiKey: '',
      model: 'gpt-6-luna',
      reasoningEffort: 'max',
      maxConcurrentSessions: 3,
    });
    expect(resolveSessionAgentRuntime(result.presets)).toMatchObject({ ok: true, name: 'codex' });
  });
  it('validates only selected credentials and permits a native default with dormant API bindings', () => {
    vi.stubEnv('PROXY_KEY', '');
    vi.stubEnv('OTHER_KEY', '');
    const config = configuration();
    expect(validateRequiredConfig(config).valid).toBe(true);
    const result = resolveConfiguredAgents(config);
    if (!result.ok) {
      throw new Error(result.errors.join('\n'));
    }
    expect(validateResolvedAgent(result.presets.claude)).toContain('llms.proxy.api.apiKey');
  });
  it('injects only the selected external API credentials and endpoint', () => {
    vi.stubEnv('PROXY_KEY', 'selected-secret');
    vi.stubEnv('OTHER_KEY', 'other-secret');
    vi.stubEnv('ANTHROPIC_AUTH_TOKEN', 'host-bearer');
    vi.stubEnv('OPENAI_API_KEY', 'host-openai');
    vi.stubEnv('ANTHROPIC_BASE_URL', 'https://host.example');
    const config = configuration();
    const result = resolveConfiguredAgents(config);
    if (!result.ok) {
      throw new Error(result.errors.join('\n'));
    }
    const preset = result.presets.claude;
    const env = buildSdkEnv(preset.apiKey, preset.apiBaseUrl, {}, false, undefined, {
      protocol: preset.apiProtocol,
      credentialEnvKeys: preset.credentialEnvKeys,
    });
    expect(env.ANTHROPIC_API_KEY).toBe('selected-secret');
    expect(env.ANTHROPIC_BASE_URL).toBe('https://proxy.example');
    for (const key of ['PROXY_KEY', 'OTHER_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_AUTH_TOKEN']) {
      expect(env[key]).toBeUndefined();
    }
    expect(process.env.OTHER_KEY).toBe('other-secret');
  });
  it('projects an OpenAI connection without inherited Anthropic credentials or endpoint', () => {
    vi.stubEnv('OTHER_KEY', 'openai-secret');
    vi.stubEnv('ANTHROPIC_API_KEY', 'host-key');
    vi.stubEnv('OPENAI_BASE_URL', 'https://host-openai.example');
    const result = resolveConfiguredAgents(configuration());
    if (!result.ok) {
      throw new Error(result.errors.join('\n'));
    }
    const preset = result.presets.pi;
    const env = buildSdkEnv(preset.apiKey, preset.apiBaseUrl, {}, false, undefined, {
      protocol: preset.apiProtocol,
      credentialEnvKeys: preset.credentialEnvKeys,
    });
    expect(env.OPENAI_API_KEY).toBe('openai-secret');
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.OPENAI_BASE_URL).toBeUndefined();
  });
  it('allows an omitted provider default model without environment fallback', () => {
    vi.stubEnv('CODEX_MODEL', 'gpt-6-luna');
    const config = configuration();
    delete config.llms!.daily.defaultModel;
    expect(resolveConfiguredAgents(config)).toMatchObject({ ok: true, presets: { codex: { model: '' } } });
  });
  it.each(['', '   '])('rejects a blank provider default model (%j)', (model) => {
    const config = configuration();
    config.llms!.daily.defaultModel = model;
    expect(resolveConfiguredAgents(config)).toEqual({ ok: false, errors: [
      'llms.daily.defaultModel must be a non-empty string when set',
    ] });
  });
  it('rejects the pre-rename provider model key with migration guidance', () => {
    const config = configuration();
    (config.llms!.proxy as unknown as Record<string, unknown>).model = 'glm-5.3';
    expect(resolveConfiguredAgents(config)).toEqual({ ok: false, errors: [
      'llms.proxy.model has been renamed to llms.proxy.defaultModel; agents can use any model of this provider and defaultModel only sets the default',
    ] });
  });
  it.each([
    ['proxy', 'ANTHROPIC_MODEL'],
    ['other', 'OPENAI_MODEL'],
  ])('does not fill an omitted llms.%s.defaultModel from %s', (name, variable) => {
    vi.stubEnv(variable, 'inherited-model');
    const config = configuration();
    config.env = { [variable]: 'global-model' };
    delete config.llms![name].defaultModel;
    const result = resolveConfiguredAgents(config);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.presets[name === 'proxy' ? 'claude' : 'pi'].model).toBe('');
    }
  });
  it('keeps explicit models independent across bindings on different backends', () => {
    vi.stubEnv('ANTHROPIC_MODEL', 'unrelated-global-model');
    const config = configuration();
    config.agents!.dsh = { llm: 'second' };
    config.llms!.second = {
      defaultModel: 'second-explicit-model',
      api: { protocol: 'anthropic', baseUrl: 'https://second.example', apiKey: '$SECOND_KEY' },
    };
    expect(resolveConfiguredAgents(config)).toMatchObject({ ok: true, presets: {
      claude: { agentBackend: 'claude', model: 'glm-5.3', apiBaseUrl: 'https://proxy.example' },
      dsh: { agentBackend: 'dsh', model: 'second-explicit-model', apiBaseUrl: 'https://second.example' },
    } });
  });
  it('accepts an empty resolved model as the runtime default', () => {
    const result = resolveConfiguredAgents(configuration());
    if (!result.ok) { throw new Error(result.errors.join('\n')); }
    result.presets.codex.model = '';
    expect(validateResolvedAgent(result.presets.codex)).toBeUndefined();
  });
  it('resolves braced references and never expands embedded or shell expressions', () => {
    const config = configuration();
    config.llms!.proxy.api!.apiKey = '${PROXY_KEY}';
    vi.stubEnv('PROXY_KEY', 'selected-secret');
    expect(resolveConfiguredAgents(config)).toMatchObject({
      ok: true,
      presets: { claude: { apiKey: 'selected-secret' } },
    });
    for (const value of [
      'PROXY_KEY',
      'canary-secret',
      '$PROXY_KEY suffix',
      '${PROXY_KEY:-fallback}',
      '$(PROXY_KEY)',
    ]) {
      config.llms!.proxy.api!.apiKey = value;
      const resolved = resolveConfiguredAgents(config);
      expect(resolved.ok).toBe(false);
      expect(JSON.stringify(resolved)).not.toContain(value);
    }
  });
  it('binds shared model settings independently of the default agent', () => {
    const config = configuration();
    config.agents!.pi = { llm: 'independent' };
    config.llms!.independent = {
      defaultModel: 'gpt-6-luna',
      reasoningEffort: 'low',
      maxConcurrentSessions: 1,
    };
    expect(resolveConfiguredAgents(config)).toMatchObject({
      ok: true,
      presets: {
        codex: { llm: 'daily', reasoningEffort: 'max', maxConcurrentSessions: 3 },
        pi: { llm: 'independent', reasoningEffort: 'low', maxConcurrentSessions: 1 },
      },
    });
  });
  it('rejects old sections with migration guidance and no credential values', () => {
    const legacy = {
      agent: { model: 'old' },
      glm: { apiKey: 'canary-secret' },
    } as unknown as DisclaudeConfig;
    const result = resolveConfiguredAgents(legacy);
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).toContain('docs/agent-configuration.md');
    expect(JSON.stringify(result)).not.toContain('canary-secret');
  });
  it.each([
    (c: DisclaudeConfig) => {
      c.agents!.claude.llm = 'undefined';
    },
    (c: DisclaudeConfig) => {
      c.agents!.claude.default = true;
    },
    (c: DisclaudeConfig) => {
      c.llms!.proxy.api!.protocol = 'vendor' as never;
    },
    (c: DisclaudeConfig) => {
      c.llms!.proxy.api!.baseUrl = 'file:///invalid';
    },
    (c: DisclaudeConfig) => {
      c.llms!.proxy.api!.baseUrl = 'https://user:canary-secret@example.com';
    },
    (c: DisclaudeConfig) => {
      c.llms!.proxy.api!.apiKey = 'literal key';
    },
    (c: DisclaudeConfig) => {
      c.llms!.daily.api = { protocol: 'anthropic' };
    },
    (c: DisclaudeConfig) => {
      c.llms!.daily.defaultModel = 'claude-sonnet';
    },
    (c: DisclaudeConfig) => {
      c.agents!.codex.codex = { maxConcurrentRuns: 0 };
    },
    (c: DisclaudeConfig) => {
      c.llms!.daily.maxConcurrentSessions = 0;
    },
    (c: DisclaudeConfig) => {
      c.llms!.daily.maxConcurrentSessions = 1.5;
    },
    (c: DisclaudeConfig) => {
      c.llms!.daily.reasoningEffort = 'invalid' as never;
    },
    (c: DisclaudeConfig) => {
      c.agents!.codex.fullAccess = true;
      c.agents!.codex.codexSandbox = 'read-only';
    },
    (c: DisclaudeConfig) => {
      c.agents!.claude.autoCompactWindow = -1;
    },
    (c: DisclaudeConfig) => {
      c.agents!.claude.sdkTimeoutMs = 1.5;
    },
  ])('rejects invalid references, formats, endpoints and runtime settings', (mutate) => {
    const config = configuration();
    mutate(config);
    expect(validateConfig(config)).toBe(false);
    expect(JSON.stringify(resolveConfiguredAgents(config))).not.toContain('canary-secret');
  });
  it('rejects the removed behavesAs key with migration guidance (Issue #5422 r3)', () => {
    const config = configuration();
    config.agents!.claude.claude = staleBehavesAs('claude-opus-5');
    const result = resolveConfiguredAgents(config);
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.errors.length).toBe(1);
    expect(result.errors.join('\n')).toBe(
      'agents.claude.claude.behavesAs was removed (Issue #5422): declare the three tiers under '
      + 'agents.claude.claude.modelMapping instead — the tier declaration itself is compiled into the capability-slot mapping'
    );
  });
  it('rejects the removed raw modelOverrides key with migration guidance (Issue #5422)', () => {
    const config = configuration();
    config.agents!.claude.claude = staleModelOverrides({ ...kimiTierOverrides });
    const result = resolveConfiguredAgents(config);
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.errors.length).toBe(1);
    expect(result.errors.join('\n')).toBe(
      'agents.claude.claude.modelOverrides was removed (Issue #5422): declare the three tiers under '
      + 'agents.claude.claude.modelMapping instead — the tier declaration itself is compiled into the capability-slot parameter mapping'
    );
  });
  it.each([
    (c: DisclaudeConfig) => {
      c.agents!.claude.claude = staleBehavesAs('claude_OPUS');
    },
    (c: DisclaudeConfig) => {
      c.agents!.claude.claude = staleBehavesAs('');
    },
    (c: DisclaudeConfig) => {
      c.agents!.claude.claude = staleModelOverrides({ opus: 'kimi-k3.1-pro' });
    },
    (c: DisclaudeConfig) => {
      c.agents!.claude.claude = staleModelOverrides({});
    },
    (c: DisclaudeConfig) => {
      c.agents!.claude.claude = staleModelOverrides('claude-opus-5');
    },
    (c: DisclaudeConfig) => {
      (c.llms!.daily as unknown as Record<string, unknown>).behavesAs = 'claude-opus-5';
    },
    (c: DisclaudeConfig) => {
      (c.llms!.daily as unknown as Record<string, unknown>).modelOverrides = { 'claude-opus-5': 'kimi-k3.1-pro' };
    },
  ])('rejects malformed or mis-scoped model override declarations', (mutate) => {
    const config = configuration();
    mutate(config);
    const result = resolveConfiguredAgents(config);
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.errors.length).toBe(1);
    expect(result.errors.join('\n')).toMatch(/behavesAs|modelOverrides/);
  });
  it('compiles the declared three tiers into the tier-alias parameter mapping (Issue #5422 r3)', () => {
    const config = configuration();
    config.agents!.claude.claude = {
      modelMapping: { opus: 'kimi-k3.1-pro', sonnet: 'glm-5.3', haiku: 'deepseek-flash' },
    };
    const result = resolveConfiguredAgents(config);
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    // No behavesAs key exists: the tier declaration itself is the capability-
    // slot source, compiled at config time — the runtime never resolves
    // against a running Claude catalog.
    expect(result.presets.claude.modelMapping).toEqual({
      opus: 'kimi-k3.1-pro', sonnet: 'glm-5.3', haiku: 'deepseek-flash',
    });
    // The same declaration the tier environment builds from — one source of
    // truth, so redeclaring the mapping moves both together.
    expect(result.presets.claude.env).toEqual(tierEnv('kimi-k3.1-pro', 'glm-5.3', 'deepseek-flash'));
  });
  it('fills tiers omitted from claude.modelMapping with the provider default in the compiled mapping', () => {
    const config = configuration();
    config.agents!.claude.claude = { modelMapping: { sonnet: 'deepseek-flash' } };
    const result = resolveConfiguredAgents(config);
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.presets.claude.modelMapping).toEqual({
      opus: 'glm-5.3', sonnet: 'deepseek-flash', haiku: 'glm-5.3',
    });
  });
  it('compiles the parameter mapping from the provider default when no tiers are declared', () => {
    const config = configuration();
    const result = resolveConfiguredAgents(config);
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    // With modelMapping as the sole config source, an agent that declares no
    // tiers still gets all three capability slots pinned to the provider
    // default — matching the tier environment compiled in the same pass.
    expect(result.presets.claude.modelMapping).toEqual({
      opus: 'glm-5.3', sonnet: 'glm-5.3', haiku: 'glm-5.3',
    });
  });

  // --------------------------------------------------------------------------
  // mini-swe-agent optional backend (Issue #5006)
  // --------------------------------------------------------------------------

  it('resolves a mini-swe agent from its bound LLM connection', () => {
    vi.stubEnv('MINISWE_KEY', 'mini-test-key');
    const config = configuration();
    config.agents!.miniswe = {
      llm: 'mini-openai',
      miniswe: { binary: 'mini', executionEnvironment: 'local', timeoutMs: 90_000 },
    };
    config.llms!['mini-openai'] = miniSweLlm();
    const result = resolveConfiguredAgents(config);
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.presets.miniswe).toMatchObject({
      agentBackend: 'miniswe',
      model: 'openai/gpt-5.4',
      apiProtocol: 'openai',
      apiBaseUrl: 'https://litellm.example/v1',
      apiKey: 'mini-test-key',
      miniswe: { binary: 'mini', executionEnvironment: 'local', timeoutMs: 90_000 },
    });
    expect(validateResolvedAgent(result.presets.miniswe)).toBeUndefined();
  });

  it('requires the bound LLM api connection for mini-swe (no interactive fallback)', () => {
    const config = configuration();
    config.llms!.bare = { defaultModel: 'openai/gpt-5.4' };
    config.agents!.miniswe = { llm: 'bare' };
    expect(resolveConfiguredAgents(config)).toEqual({
      ok: false,
      errors: [
        'llms.bare.api with protocol, credential reference and (for custom endpoints) baseUrl is required for mini-swe',
      ],
    });
  });

  it('flags a missing mini-swe credential at selection time without blocking resolve', () => {
    vi.stubEnv('MINISWE_KEY', '');
    const config = configuration();
    config.agents!.miniswe = { llm: 'mini-openai' };
    config.llms!['mini-openai'] = miniSweLlm();
    const result = resolveConfiguredAgents(config);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(validateResolvedAgent(result.presets.miniswe)).toMatch(/credential referenced by llms\.mini-openai\.api\.apiKey is missing/);
    }
  });

  it('rejects non-local execution environments with the out-of-scope message', () => {
    const config = configuration();
    config.agents!.miniswe = {
      llm: 'proxy',
      miniswe: { executionEnvironment: 'docker' as never },
    };
    expect(resolveConfiguredAgents(config)).toEqual({
      ok: false,
      errors: [
        'agents.miniswe.miniswe.executionEnvironment must be local; docker and SWE-ReX execution environments are out of scope for this adapter (run those as native mini-swe-agent workflows, #5006)',
      ],
    });
  });

  it.each([
    (c: DisclaudeConfig) => {
      c.agents!.miniswe = { llm: 'proxy', miniswe: { image: 'swe' } as never };
    },
    (c: DisclaudeConfig) => {
      c.agents!.miniswe = { llm: 'proxy', miniswe: { binary: '  ' } };
    },
    (c: DisclaudeConfig) => {
      c.agents!.miniswe = { llm: 'proxy', miniswe: { timeoutMs: -1 } };
    },
    (c: DisclaudeConfig) => {
      c.agents!.miniswe = { llm: 'proxy', miniswe: { timeoutMs: 1.5 } };
    },
  ])('rejects malformed miniswe execution settings', (mutate) => {
    const config = configuration();
    mutate(config);
    const result = resolveConfiguredAgents(config);
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.errors.length).toBe(1);
    expect(result.errors.join('\n')).toMatch(/agents\.miniswe\.miniswe\./);
  });

  it('rejects a miniswe block on a non-miniswe backend', () => {
    const config = configuration();
    config.agents!.claude.miniswe = { timeoutMs: 5_000 };
    expect(resolveConfiguredAgents(config)).toEqual({
      ok: false,
      errors: ['agents.claude.miniswe requires backend: miniswe'],
    });
  });

  describe('shared bindings across harnesses (Issue #5679)', () => {
    it('serves one wire model to Claude and DSH from a single binding', () => {
      const config = configuration();
      config.llms!.proxy.defaultModel = 'group/hq-degrade';
      config.agents!.claude.claude = {
        ...config.agents!.claude.claude,
        modelMapping: { sonnet: 'group/hq-degrade' },
      };
      config.agents!.dsh = { llm: 'proxy' };
      const result = resolveConfiguredAgents(config);
      expect(result.ok).toBe(true);
      if (!result.ok) {
        return;
      }
      // The wire model is identical for both providers; only the Claude
      // preset carries the capability mapping. Omitted tiers fall back to
      // the provider default, which this binding pins to the same model.
      expect(result.presets.claude).toMatchObject({
        agentBackend: 'claude',
        model: 'group/hq-degrade',
        modelMapping: {
          opus: 'group/hq-degrade',
          sonnet: 'group/hq-degrade',
          haiku: 'group/hq-degrade',
        },
      });
      expect(result.presets.dsh).toMatchObject({
        agentBackend: 'dsh',
        model: 'group/hq-degrade',
      });
    });

    it('keeps Claude mappings off a Pi-only agent', () => {
      const config = configuration();
      config.agents!.claude.claude = { modelMapping: { sonnet: 'glm-5.3' } };
      const result = resolveConfiguredAgents(config);
      expect(result.ok).toBe(true);
      if (!result.ok) {
        return;
      }
      expect(result.presets.pi).toMatchObject({
        agentBackend: 'pi',
        model: 'other-model',
        modelMapping: undefined,
      });
    });

    it('rejects the old provider-level Claude mapping with migration guidance', () => {
      const config = configuration();
      (config.llms!.daily as unknown as Record<string, unknown>).behavesAs = 'claude-opus-5';
      const result = resolveConfiguredAgents(config);
      expect(result.ok).toBe(false);
      if (result.ok) {
        return;
      }
      expect(result.errors.join('\n')).toContain(
        'llms.daily.behavesAs was removed (Issue #5422); configure the three tiers under agents.<name>.claude.modelMapping'
      );
    });

    it('projects Claude model-name settings from the agent, not the provider', () => {
      const config = configuration();
      config.agents!.claude.claude = {
        modelMapping: { opus: 'kimi-k3.1-pro', sonnet: 'glm-5.3' },
        // haiku is left to the explicit tier env slot (double-configuring a
        // tier in both modelMapping and env stays rejected).
        env: { ANTHROPIC_DEFAULT_HAIKU_MODEL: 'endpoint-fast' },
      };
      const result = resolveConfiguredAgents(config);
      expect(result.ok).toBe(true);
      if (!result.ok) {
        return;
      }
      expect(result.presets.claude).toMatchObject({
        modelMapping: { opus: 'kimi-k3.1-pro', sonnet: 'glm-5.3', haiku: 'glm-5.3' },
        env: tierEnv('kimi-k3.1-pro', 'glm-5.3', 'endpoint-fast'),
      });
      expect(result.presets.pi.modelMapping).toBeUndefined();
    });

    it('rejects the old Claude alias environment placement with migration guidance', () => {
      const config = configuration();
      config.llms!.proxy.env = { ANTHROPIC_DEFAULT_SONNET_MODEL: 'endpoint-main' };
      const result = resolveConfiguredAgents(config);
      expect(result.ok).toBe(false);
      if (result.ok) {
        return;
      }
      expect(result.errors.join('\n')).toContain(
        'llms.proxy.env.ANTHROPIC_DEFAULT_SONNET_MODEL has moved to agents.<name>.claude.modelMapping or agents.<name>.claude.env.ANTHROPIC_DEFAULT_SONNET_MODEL'
      );
    });

    it('rejects a bare Claude alias shared across the harness boundary', () => {
      const config = configuration();
      config.llms!.proxy.defaultModel = 'sonnet';
      config.agents!.dsh = { llm: 'proxy' };
      const result = resolveConfiguredAgents(config);
      expect(result.ok).toBe(false);
      if (result.ok) {
        return;
      }
      expect(result.errors.join('\n')).toContain(
        'llms.proxy.defaultModel "sonnet" is a bare Claude alias'
      );
      expect(result.errors.join('\n')).toContain('dsh');
    });

    it('keeps a bare alias model on a DSH-only binding', () => {
      const config = configuration();
      config.agents!.dsh = { llm: 'aliasonly' };
      config.llms!.aliasonly = {
        defaultModel: 'sonnet',
        api: { protocol: 'anthropic', baseUrl: 'https://gateway.example', apiKey: '$GW_KEY' },
      };
      const result = resolveConfiguredAgents(config);
      expect(result.ok).toBe(true);
    });

    it('passes explicit canonical model IDs through unchanged without mappings', () => {
      const config = configuration();
      config.llms!.proxy.defaultModel = 'claude-sonnet-4-5';
      config.agents!.dsh = { llm: 'proxy' };
      const result = resolveConfiguredAgents(config);
      expect(result.ok).toBe(true);
      if (!result.ok) {
        return;
      }
      expect(result.presets.claude.model).toBe('claude-sonnet-4-5');
      // The canonical ID flows into every capability slot unchanged.
      expect(result.presets.claude.modelMapping).toEqual({
        opus: 'claude-sonnet-4-5', sonnet: 'claude-sonnet-4-5', haiku: 'claude-sonnet-4-5',
      });
      expect(result.presets.dsh.model).toBe('claude-sonnet-4-5');
      expect(result.presets.dsh.modelMapping).toBeUndefined();
    });

    it('rejects Claude model settings on a non-Claude agent', () => {
      const config = configuration();
      config.agents!.pi.claude = staleBehavesAs('claude-opus-5');
      const result = resolveConfiguredAgents(config);
      expect(result.ok).toBe(false);
      if (result.ok) {
        return;
      }
      expect(result.errors.join('\n')).toContain('agents.pi.claude requires backend: claude');
    });

    it('rejects a malformed or unknown Claude settings block', () => {
      const config = configuration();
      config.agents!.claude.claude = 'claude-opus-5' as never;
      const malformed = resolveConfiguredAgents(config);
      expect(malformed.ok).toBe(false);
      if (malformed.ok) {
        return;
      }
      expect(malformed.errors.join('\n')).toContain('agents.claude.claude must be a mapping');

      const unknown = configuration();
      unknown.agents!.claude.claude = { tiers: { opus: 'kimi-k3.1-pro' } } as never;
      const rejected = resolveConfiguredAgents(unknown);
      expect(rejected.ok).toBe(false);
      if (rejected.ok) {
        return;
      }
      expect(rejected.errors.join('\n')).toContain('agents.claude.claude.tiers is unsupported');
    });

    it('derives the mapping from fully declared tiers without a provider default model (Issue #5422 r3)', () => {
      const config = configuration();
      delete config.llms!.proxy.defaultModel;
      config.agents!.claude.claude = {
        modelMapping: { opus: 'kimi-k3.1-pro', sonnet: 'glm-5.3', haiku: 'deepseek-flash' },
      };
      const result = resolveConfiguredAgents(config);
      expect(result.ok).toBe(true);
      if (!result.ok) {
        return;
      }
      expect(result.presets.claude.modelMapping).toEqual({
        opus: 'kimi-k3.1-pro', sonnet: 'glm-5.3', haiku: 'deepseek-flash',
      });
    });
  });

  describe('Claude three-tier model mapping (review 2026-11-06)', () => {
    it('compiles explicit tiers into the native tier environment', () => {
      const config = configuration();
      config.agents!.claude.claude = {
        modelMapping: { opus: 'kimi-k3.1-pro', sonnet: 'glm-5.3', haiku: 'deepseek-flash' },
      };
      config.agents!.dsh = { llm: 'proxy' };
      const result = resolveConfiguredAgents(config);
      expect(result.ok).toBe(true);
      if (!result.ok) {
        return;
      }
      expect(result.presets.claude.env).toEqual(tierEnv('kimi-k3.1-pro', 'glm-5.3', 'deepseek-flash'));
      // Tier metadata rides the Claude preset only; the DSH agent sharing the
      // binding keeps the wire model without Claude environment.
      expect(result.presets.dsh.env?.ANTHROPIC_DEFAULT_OPUS_MODEL).toBeUndefined();
    });

    it('falls back to the provider default for omitted tiers', () => {
      const config = configuration();
      config.agents!.claude.claude = { modelMapping: { haiku: 'deepseek-flash' } };
      const result = resolveConfiguredAgents(config);
      expect(result.ok).toBe(true);
      if (!result.ok) {
        return;
      }
      expect(result.presets.claude.env).toEqual(tierEnv('glm-5.3', 'glm-5.3', 'deepseek-flash'));
    });

    it('points all three tiers at the only configured model by default', () => {
      const config = configuration();
      const result = resolveConfiguredAgents(config);
      expect(result.ok).toBe(true);
      if (!result.ok) {
        return;
      }
      expect(result.presets.claude.env).toEqual(tierEnv('glm-5.3'));
      // Non-Claude runtimes never receive the tier environment.
      expect(result.presets.pi.env).toEqual({});
    });

    it('keeps native tiers when neither models nor a default model is configured', () => {
      const config = configuration();
      delete config.llms!.proxy.defaultModel;
      const result = resolveConfiguredAgents(config);
      expect(result.ok).toBe(true);
      if (!result.ok) {
        return;
      }
      expect(result.presets.claude.env).toEqual({});
    });

    it('lets an explicit claude.env tier override the computed default', () => {
      const config = configuration();
      config.agents!.claude.claude = {
        env: { ANTHROPIC_DEFAULT_OPUS_MODEL: 'endpoint-large' },
      };
      const result = resolveConfiguredAgents(config);
      expect(result.ok).toBe(true);
      if (!result.ok) {
        return;
      }
      expect(result.presets.claude.env).toEqual(tierEnv('endpoint-large', 'glm-5.3', 'glm-5.3'));
    });

    it('rejects double-configuring one tier in models and env', () => {
      const config = configuration();
      config.agents!.claude.claude = {
        modelMapping: { haiku: 'deepseek-flash' },
        env: { ANTHROPIC_DEFAULT_HAIKU_MODEL: 'small-model' },
      };
      const result = resolveConfiguredAgents(config);
      expect(result.ok).toBe(false);
      if (result.ok) {
        return;
      }
      expect(result.errors.join('\n')).toContain(
        'agents.claude.claude.modelMapping.haiku conflicts with agents.claude.claude.env.ANTHROPIC_DEFAULT_HAIKU_MODEL; configure the tier in one place'
      );
    });

    it.each([
      {},
      { opus: '' },
      { sonnet: '   ' },
      { turbo: 'kimi-k3.1-pro' },
      'kimi-k3.1-pro',
    ])('rejects malformed tier declarations (%j)', (models) => {
      const config = configuration();
      config.agents!.claude.claude = { modelMapping: models as never };
      const result = resolveConfiguredAgents(config);
      expect(result.ok).toBe(false);
      if (result.ok) {
        return;
      }
      expect(result.errors.length).toBe(1);
      expect(result.errors.join('\n')).toMatch(/agents\.claude\.claude\.modelMapping/);
    });

    it('applies a provider reasoning effort to any runtime without a harness gate', () => {
      const config = configuration();
      config.llms!.proxy.reasoningEffort = 'high';
      const result = resolveConfiguredAgents(config);
      expect(result.ok).toBe(true);
      if (!result.ok) {
        return;
      }
      expect(result.presets.claude.reasoningEffort).toBe('high');
    });
  });

  describe('LLM access methods (Issue #5338)', () => {
    it('declares via: chatgpt and resolves it onto the codex preset', () => {
      const config = configuration();
      config.llms!.daily.via = 'chatgpt';
      const result = resolveConfiguredAgents(config);
      expect(result.ok).toBe(true);
      if (!result.ok) {
        return;
      }
      expect(result.presets.codex).toMatchObject({ agentBackend: 'codex', llmVia: 'chatgpt', apiKey: '' });
    });

    it('rejects declaring chatgpt together with an api block', () => {
      const config = configuration();
      config.llms!.daily.via = 'chatgpt';
      config.llms!.daily.api = { protocol: 'openai', baseUrl: 'https://api.example/v1', apiKey: '$API_KEY' };
      expect(resolveConfiguredAgents(config)).toEqual({
        ok: false,
        errors: [
          'llms.daily.via chatgpt uses the Codex-managed ChatGPT login and subscription; remove llms.daily.api or declare via: api',
        ],
      });
    });

    it.each(['claude', 'pi'] as const)(
      'rejects via: chatgpt bound to the %s runtime',
      (backend) => {
        const config = configuration();
        config.agents![backend] = { llm: 'sub' };
        config.llms!.sub = { via: 'chatgpt', defaultModel: 'gpt-6-luna' };
        expect(resolveConfiguredAgents(config)).toEqual({
          ok: false,
          errors: [
            `agents.${backend}: llms.sub.via chatgpt requires backend: codex — the ChatGPT login is managed by the Codex CLI`,
          ],
        });
      }
    );

    it('rejects via: chatgpt on dsh alongside its missing-connection error', () => {
      const config = configuration();
      config.agents!.dsh = { llm: 'sub' };
      config.llms!.sub = { via: 'chatgpt', defaultModel: 'gpt-6-luna' };
      expect(resolveConfiguredAgents(config)).toMatchObject({
        ok: false,
        errors: expect.arrayContaining([
          'agents.dsh: llms.sub.via chatgpt requires backend: codex — the ChatGPT login is managed by the Codex CLI',
          'llms.sub.api with protocol, baseUrl and credential reference is required for DSH',
        ]),
      });
    });

    it('rejects via: api without an api block — a missing credential is never chatgpt', () => {
      const config = configuration();
      config.agents!.codex = { llm: 'apionly' };
      config.llms!.apionly = { via: 'api', defaultModel: 'glm-5.3' };
      expect(resolveConfiguredAgents(config)).toEqual({
        ok: false,
        errors: [
          'llms.apionly.via api requires llms.apionly.api with protocol, baseUrl and credential reference; a missing credential is never treated as chatgpt',
        ],
      });
    });

    it('binds the codex runtime to a compatible API LLM instead of rejecting it', () => {
      vi.stubEnv('API_KEY', 'api-secret');
      const config = configuration();
      config.agents!.codex = { llm: 'gateway' };
      config.llms!.gateway = {
        defaultModel: 'glm-5.3',
        api: { protocol: 'openai', baseUrl: 'https://api.example/v1', apiKey: '$API_KEY' },
      };
      const result = resolveConfiguredAgents(config);
      expect(result.ok).toBe(true);
      if (!result.ok) {
        return;
      }
      expect(result.presets.codex).toMatchObject({
        agentBackend: 'codex',
        llmVia: 'api',
        apiProtocol: 'openai',
        apiBaseUrl: 'https://api.example/v1',
        apiKey: 'api-secret',
        model: 'glm-5.3',
      });
      expect(validateResolvedAgent(result.presets.codex)).toBeUndefined();
    });

    it('requires the openai protocol and an endpoint for codex API access', () => {
      const anthropic = configuration();
      anthropic.agents!.codex = { llm: 'gateway' };
      anthropic.llms!.gateway = {
        defaultModel: 'glm-5.3',
        api: { protocol: 'anthropic', baseUrl: 'https://api.example', apiKey: '$API_KEY' },
      };
      expect(resolveConfiguredAgents(anthropic)).toMatchObject({
        ok: false,
        errors: [
          'agents.codex: the codex runtime drives OpenAI-protocol (Responses API) endpoints; llms.gateway.api.protocol must be openai',
        ],
      });

      const addressless = configuration();
      addressless.agents!.codex = { llm: 'gateway' };
      addressless.llms!.gateway = {
        defaultModel: 'glm-5.3',
        api: { protocol: 'openai', apiKey: '$API_KEY' },
      };
      expect(resolveConfiguredAgents(addressless)).toMatchObject({
        ok: false,
        errors: ['llms.gateway.api.baseUrl is required for API access on the codex runtime'],
      });
    });

    it('serves a mixed deployment: chatgpt codex coexists with API Claude', () => {
      vi.stubEnv('API_KEY', 'api-secret');
      vi.stubEnv('PROXY_KEY', 'proxy-secret');
      const config = configuration();
      config.llms!.daily.via = 'chatgpt';
      const result = resolveConfiguredAgents(config);
      expect(result.ok).toBe(true);
      if (!result.ok) {
        return;
      }
      expect(result.presets.codex.llmVia).toBe('chatgpt');
      expect(result.presets.claude.llmVia).toBe('api');
      expect(resolveSessionAgentRuntime(result.presets)).toMatchObject({ ok: true, name: 'codex' });
    });

    it('reports a missing API credential on codex as a credential error, never a login error', () => {
      vi.stubEnv('API_KEY', '');
      const config = configuration();
      config.agents!.codex = { llm: 'gateway' };
      config.llms!.gateway = {
        defaultModel: 'glm-5.3',
        api: { protocol: 'openai', baseUrl: 'https://api.example/v1', apiKey: '$API_KEY' },
      };
      const result = resolveConfiguredAgents(config);
      expect(result.ok).toBe(true);
      if (!result.ok) {
        return;
      }
      const error = validateResolvedAgent(result.presets.codex);
      expect(error).toContain('llms.gateway.api.apiKey is missing');
      expect(error).not.toMatch(/codex login|chatgpt|chatGpt/i);
    });

    it('accepts third-party model identifiers on codex API bindings', () => {
      vi.stubEnv('API_KEY', 'api-secret');
      const config = configuration();
      config.agents!.codex = { llm: 'gateway' };
      config.llms!.gateway = {
        defaultModel: 'kimi-k3.1-pro',
        api: { protocol: 'openai', baseUrl: 'https://api.example/v1', apiKey: '$API_KEY' },
      };
      expect(resolveConfiguredAgents(config).ok).toBe(true);
    });

    it('keeps the api block as the implicit api declaration (upgrade scenario)', () => {
      const config = configuration();
      // No via key anywhere: api blocks resolve to api access, the api-less
      // codex binding keeps the ChatGPT login — pre-#5338 configs resolve
      // unchanged, now with the access method named on the preset.
      const result = resolveConfiguredAgents(config);
      expect(result.ok).toBe(true);
      if (!result.ok) {
        return;
      }
      expect(result.presets.codex.llmVia).toBe('chatgpt');
      expect(result.presets.claude.llmVia).toBe('api');
    });

    it.each(['subscription', 'API', 'chat', true, 42])('rejects a malformed via value (%j)', (via) => {
      const config = configuration();
      config.llms!.daily.via = via as never;
      expect(resolveConfiguredAgents(config)).toMatchObject({
        ok: false,
        errors: ['llms.daily.via must be chatgpt or api'],
      });
    });
  });
});

// r4 schema step (review 5948908832): each runtime binding may pin its own
// model; the provider defaultModel is only the fallback.
describe('per-runtime model pin', () => {
  it('outranks llms.<llm>.defaultModel when set', () => {
    const config = configuration();
    config.agents!.claude.model = 'glm-5.4-air';
    expect(validateConfig(config)).toBe(true);
    const result = resolveConfiguredAgents(config);
    expect(result.ok && result.presets.claude.model).toBe('glm-5.4-air');
    // No tiers declared: the per-runtime pin is the single source and derives
    // every capability slot (Issue #5422: modelMapping is the only mapping
    // form), so the llm defaultModel no longer leaks into the mapping.
    expect(result.ok && result.presets.claude.modelMapping).toEqual({
      opus: 'glm-5.4-air', sonnet: 'glm-5.4-air', haiku: 'glm-5.4-air',
    });
  });

  it('falls back to llms.<llm>.defaultModel when omitted', () => {
    const result = resolveConfiguredAgents(configuration());
    expect(result.ok && result.presets.claude.model).toBe('glm-5.3');
  });

  it('rejects an empty per-runtime model', () => {
    const config = configuration();
    (config.agents!.claude as unknown as Record<string, unknown>).model = '  ';
    const result = resolveConfiguredAgents(config);
    expect(result.ok).toBe(false);
    expect(result.ok ? [] : result.errors).toContain(
      'agents.claude.model must be a non-empty string when set'
    );
  });
});

describe('agy settings validation', () => {
  it('accepts seedOversizedReplay boolean and rejects non-boolean values', () => {
    const valid = configuration();
    valid.agents!.agy = {
      llm: 'daily',
      agy: { spareCount: 0, seedOversizedReplay: true },
    };
    const ok = resolveConfiguredAgents(valid);
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.presets.agy.agy).toMatchObject({ spareCount: 0, seedOversizedReplay: true });
    }

    const invalid = configuration();
    invalid.agents!.agy = {
      llm: 'daily',
      agy: { seedOversizedReplay: 'yes' as never },
    };
    const bad = resolveConfiguredAgents(invalid);
    expect(bad.ok).toBe(false);
    expect(bad.ok ? [] : bad.errors).toContain('agents.agy.agy.seedOversizedReplay must be a boolean');
  });
});

/**
 * Tests for Claude SDK options adapter.
 *
 * Verifies conversion of unified AgentQueryOptions to Claude SDK format.
 *
 * Issue #1617: Phase 2 - SDK providers test coverage.
 */

import { afterEach, describe, it, expect, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { browserAgentEnv } from '../../../utils/browser-env.js';
import { Config } from '../../../config/index.js';
import { adaptOptions, adaptInput, SKILL_LISTING_CHAR_BUDGET } from './options-adapter.js';

vi.mock('../../../config/loader.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../../config/loader.js')>(),
  loadConfigFile: () => ({ _fromFile: false }),
}));

afterEach(() => vi.unstubAllEnvs());

/** Frontmatter `description` of a SKILL.md, quotes stripped (single-line form, same as the registry). */
function readSkillDescription(skillFile: string): string {
  const match = fs.readFileSync(skillFile, 'utf8').match(/^description:[ \t]*(.*)$/m);
  expect(match, `missing description in ${skillFile}`).not.toBeNull();
  return match![1].trim().replace(/^["']|["']$/g, '');
}

describe('adaptOptions', () => {
  it('provides Claude native per-command defaults without an execution/Goal budget', () => {
    const env = { OTHER_VAR: 'kept' };
    const result = adaptOptions({ settingSources: [], env });
    expect(result.env).toMatchObject({ BASH_DEFAULT_TIMEOUT_MS: '600000', BASH_MAX_TIMEOUT_MS: '1800000', SLASH_COMMAND_TOOL_CHAR_BUDGET: SKILL_LISTING_CHAR_BUDGET, OTHER_VAR: 'kept' });
    expect(env).toEqual({ OTHER_VAR: 'kept' });
    expect(result).not.toHaveProperty('maxTurns'); expect(result).not.toHaveProperty('maxBudgetUsd');
  });
  it.each(['2500', '', '0'])('preserves an explicit native timeout value %j', value => {
    const result = adaptOptions({ settingSources: [], env: { BASH_DEFAULT_TIMEOUT_MS: value, BASH_MAX_TIMEOUT_MS: value } });
    expect(result.env).toMatchObject({ BASH_DEFAULT_TIMEOUT_MS: value, BASH_MAX_TIMEOUT_MS: value });
  });
  it('uses inherited native timeout values when the caller supplies no environment', () => {
    vi.stubEnv('BASH_DEFAULT_TIMEOUT_MS', '3500'); vi.stubEnv('BASH_MAX_TIMEOUT_MS', '7000');
    expect(adaptOptions({ settingSources: [] }).env).toMatchObject({ BASH_DEFAULT_TIMEOUT_MS: '3500', BASH_MAX_TIMEOUT_MS: '7000' });
  });
  it.each(['2500', '', '0'])('preserves an explicit skill listing budget %j (Issue #5783)', value => {
    const result = adaptOptions({ settingSources: [], env: { SLASH_COMMAND_TOOL_CHAR_BUDGET: value } });
    expect(result.env).toMatchObject({ SLASH_COMMAND_TOOL_CHAR_BUDGET: value });
  });
  it('uses the inherited skill listing budget when the caller supplies no environment (Issue #5783)', () => {
    vi.stubEnv('SLASH_COMMAND_TOOL_CHAR_BUDGET', '3500');
    expect(adaptOptions({ settingSources: [] }).env).toMatchObject({ SLASH_COMMAND_TOOL_CHAR_BUDGET: '3500' });
  });
  it('keeps every builtin skill description inside the default listing budget (Issue #5783)', () => {
    // The harness formats the listing as `- <plugin>:<name>: <description>\n`
    // per skill and drops descriptions from non-bundled skills first once it
    // outgrows the budget (stock: 8000 chars at a 200k window; the full
    // listing is ~10.7k). Claude Code's own bundled skills share the budget
    // (10 skills, ~5.3k chars measured on harness 0.3.263) but are not in
    // this repo, so reserve room for them. Model-free arithmetic over the
    // shipped SKILL.md files: a new builtin skill that pushes the listing
    // past the default budget fails here, so the budget is raised
    // deliberately rather than silently.
    const HARNESS_BUNDLED_SKILLS_RESERVE = 6000;
    const skillsDir = path.join(Config.getBuiltinsDir(), 'skills');
    const listing = fs.readdirSync(skillsDir, { withFileTypes: true })
      .filter(entry => entry.isDirectory())
      .map(entry => `- disclaude-builtins:${entry.name}: ${readSkillDescription(path.join(skillsDir, entry.name, 'SKILL.md'))}\n`)
      .join('');
    expect(listing.length + HARNESS_BUNDLED_SKILLS_RESERVE).toBeLessThanOrEqual(Number(SKILL_LISTING_CHAR_BUDGET));
  });
  it('should return empty options for minimal input', () => {
    const result = adaptOptions({
      settingSources: ['user', 'project', 'local'],
    });

    expect(result.settingSources).toEqual(['user', 'project', 'local']);
    expect(result.cwd).toBeUndefined();
    expect(result.model).toBeUndefined();
  });

  it('should wire builtin skills/agents as a local plugin (Issue #4224)', () => {
    const result = adaptOptions({
      settingSources: ['user', 'project', 'local'],
    });

    // Builtins load in place via the SDK local-plugin option — replaces the
    // copy-on-start materialization and removes the first-message race.
    const plugins = result.plugins as Array<{ type: string; path: string }> | undefined;
    expect(plugins).toBeDefined();
    expect(plugins).toHaveLength(1);
    expect(plugins![0].type).toBe('local');
    // Path must be absolute (relative would resolve against SDK cwd = workspace).
    expect(plugins![0].path).toMatch(/^\//);
  });

  it('should pass through cwd and model', () => {
    const result = adaptOptions({
      settingSources: ['user', 'project', 'local'],
      cwd: '/workspace',
      model: 'claude-sonnet-4-20250514',
    });

    expect(result.cwd).toBe('/workspace');
    expect(result.model).toBe('claude-sonnet-4-20250514');
  });

  it('should pass through permission mode', () => {
    const result = adaptOptions({
      settingSources: ['user', 'project', 'local'],
      permissionMode: 'bypassPermissions',
    });

    expect(result.permissionMode).toBe('bypassPermissions');
  });

  it('should pass through allowedTools and disallowedTools', () => {
    const result = adaptOptions({
      settingSources: ['user', 'project', 'local'],
    }, {
      allowedTools: ['tool1', 'tool2'],
      disallowedTools: ['tool3'],
    });

    expect(result.allowedTools).toEqual(['tool1', 'tool2']);
    expect(result.disallowedTools).toEqual(['tool3']);
  });

  it('re-enables AskUserQuestion with the permission bridge when a host input channel exists (T-057)', () => {
    const onUserInput = vi.fn(async () => {});
    const result = adaptOptions({
      settingSources: [],
      onUserInput,
    }, {
      disallowedTools: ['EnterPlanMode', 'AskUserQuestion'],
    }, {
      inputContext: () => undefined,
      sessionKey: 'sess',
      queryId: 'q-1',
    });

    expect(result.disallowedTools).toEqual(['EnterPlanMode']);
    expect(typeof result.canUseTool).toBe('function');
  });

  it('keeps AskUserQuestion disallowed and attaches no bridge without onUserInput', () => {
    const withHost = adaptOptions({ settingSources: [] }, {
      disallowedTools: ['EnterPlanMode', 'AskUserQuestion'],
    }, { inputContext: () => undefined, queryId: 'q-1' });
    const withoutHost = adaptOptions(
      { settingSources: [], onUserInput: async () => {} } as Parameters<typeof adaptOptions>[0],
      { disallowedTools: ['EnterPlanMode', 'AskUserQuestion'] },
    );

    expect(withHost.disallowedTools).toEqual(['EnterPlanMode', 'AskUserQuestion']);
    expect(withHost.canUseTool).toBeUndefined();
    expect(withoutHost.disallowedTools).toEqual(['EnterPlanMode', 'AskUserQuestion']);
    expect(withoutHost.canUseTool).toBeUndefined();
  });

  it('strips coordinator-private discovery at the Claude SDK boundary', () => {
    const env = {
      DISCLAUDE_BROWSER_RUNTIME: '/tmp/browser.sock', BU_CDP_URL: 'http://stale.invalid',
      BU_CDP_WS: 'ws://stale.invalid', PATH: '/ipc/bin:/usr/bin',
    };
    const result = adaptOptions({ settingSources: [], env });
    expect(result.env).toEqual({ ...browserAgentEnv(env), BASH_DEFAULT_TIMEOUT_MS: '600000', BASH_MAX_TIMEOUT_MS: '1800000', SLASH_COMMAND_TOOL_CHAR_BUDGET: SKILL_LISTING_CHAR_BUDGET });
    expect(result.env).not.toHaveProperty('BU_CDP_URL');
    expect(result.env).not.toHaveProperty('BU_CDP_WS');
  });

  it('should extract API key and base URL from env', () => {
    const env = {
      ANTHROPIC_API_KEY: 'sk-123',
      ANTHROPIC_BASE_URL: 'https://api.example.com',
      OTHER_VAR: 'value',
    };
    const result = adaptOptions({
      settingSources: ['user', 'project', 'local'],
      env,
    });

    expect(result.apiKey).toBe('sk-123');
    expect(result.apiBaseUrl).toBe('https://api.example.com');
    expect(result.env).toEqual({ ...browserAgentEnv(env), BASH_DEFAULT_TIMEOUT_MS: '600000', BASH_MAX_TIMEOUT_MS: '1800000', SLASH_COMMAND_TOOL_CHAR_BUDGET: SKILL_LISTING_CHAR_BUDGET });
  });

  it('should pass through env without extracting when no API key', () => {
    const result = adaptOptions({
      settingSources: ['user', 'project', 'local'],
      env: {
        OTHER_VAR: 'value',
      },
    });

    expect(result.apiKey).toBeUndefined();
    expect(result.apiBaseUrl).toBeUndefined();
  });

  it('keeps selected API credentials above loaded settings without losing other SDK settings', () => {
    const result = adaptOptions({
      settingSources: ['user', 'project', 'local'],
      teammateMode: 'in-process', autoCompactWindow: 100_000,
      env: { ANTHROPIC_API_KEY: 'selected-key', ANTHROPIC_BASE_URL: 'https://selected.example',
        ANTHROPIC_AUTH_TOKEN: 'global-bearer', CLAUDE_CODE_OAUTH_TOKEN: 'global-oauth', CUSTOM_VAR: 'kept' },
    });
    expect(result.env).not.toHaveProperty('ANTHROPIC_AUTH_TOKEN');
    expect(result.env).not.toHaveProperty('CLAUDE_CODE_OAUTH_TOKEN');
    expect(result.settings).toEqual({
      env: { ANTHROPIC_API_KEY: 'selected-key', ANTHROPIC_BASE_URL: 'https://selected.example',
        ANTHROPIC_AUTH_TOKEN: '', CLAUDE_CODE_OAUTH_TOKEN: '' },
      teammateMode: 'in-process', autoCompactEnabled: true, autoCompactWindow: 100_000,
    });
    expect(result.env).toHaveProperty('CUSTOM_VAR', 'kept');
  });

  it('injects the compiled model mapping into SDK settings alongside pinned credentials (Issue #5410)', () => {
    const result = adaptOptions({
      settingSources: ['user', 'project', 'local'],
      env: { ANTHROPIC_API_KEY: 'selected-key' },
      modelMapping: { 'claude-opus-5': 'kimi-k3.1-pro' },
    });
    expect(result.settings).toMatchObject({
      env: { ANTHROPIC_API_KEY: 'selected-key' },
      modelOverrides: { 'claude-opus-5': 'kimi-k3.1-pro' },
    });
  });

  it('builds SDK settings from the compiled model mapping without an API key (Issue #5410)', () => {
    const result = adaptOptions({
      settingSources: ['user', 'project', 'local'],
      modelMapping: { 'claude-opus-4-7': 'kimi-k3.1-pro' },
    });
    expect(result.settings).toEqual({ modelOverrides: { 'claude-opus-4-7': 'kimi-k3.1-pro' } });
  });

  it('sends the shared binding wire model with its compiled capability mapping (Issue #5679)', () => {
    const result = adaptOptions({
      settingSources: ['user', 'project', 'local'],
      model: 'group/hq-degrade',
      modelMapping: { 'claude-sonnet-4-5': 'group/hq-degrade' },
    });
    // The SDK query carries the wire model; the mapping only attaches the
    // Claude catalog entry, so Claude Code still sends group/hq-degrade.
    expect(result.model).toBe('group/hq-degrade');
    expect(result.settings).toEqual({
      modelOverrides: { 'claude-sonnet-4-5': 'group/hq-degrade' },
    });
  });

  it('should pass through stderr callback (Issue #2920)', () => {
    const stderrFn = (_data: string) => { /* test callback */ };
    const result = adaptOptions({
      settingSources: ['user', 'project', 'local'],
      stderr: stderrFn,
    });

    expect(result.stderr).toBe(stderrFn);
  });

  it('should not include stderr when not provided', () => {
    const result = adaptOptions({
      settingSources: ['user', 'project', 'local'],
    });

    expect(result.stderr).toBeUndefined();
  });

  it('should enable auto-compaction with an explicit context window', () => {
    const result = adaptOptions({
      settingSources: ['user', 'project', 'local'],
      autoCompactWindow: 100_000,
    });

    expect(result.settings).toEqual({
      autoCompactEnabled: true,
      autoCompactWindow: 100_000,
    });
  });

  it('leaves SDK compaction settings absent when unconfigured', () => {
    const result = adaptOptions({ settingSources: [], model: 'glm-5.3' });
    expect(result.settings).toBeUndefined();
  });

  it('disables SDK auto-compaction when the explicit threshold is zero', () => {
    expect(adaptOptions({ settingSources: [], autoCompactWindow: 0 }).settings)
      .toEqual({ autoCompactEnabled: false });
  });

  it('should pass through systemPrompt preset (Issue #2890)', () => {
    const result = adaptOptions({
      settingSources: ['user', 'project', 'local'],
      systemPrompt: { type: 'preset', preset: 'claude_code' },
    });

    expect(result.systemPrompt).toEqual({
      type: 'preset',
      preset: 'claude_code',
    });
  });

  it('should pass through systemPrompt with append (Issue #2890)', () => {
    const result = adaptOptions({
      settingSources: ['user', 'project', 'local'],
      systemPrompt: { type: 'preset', preset: 'claude_code', append: 'Extra instructions' },
    });

    expect(result.systemPrompt).toEqual({
      type: 'preset',
      preset: 'claude_code',
      append: 'Extra instructions',
    });
  });

  it('should pass through string systemPrompt (Issue #2890)', () => {
    const result = adaptOptions({
      settingSources: ['user', 'project', 'local'],
      systemPrompt: 'You are a helpful assistant.',
    });

    expect(result.systemPrompt).toBe('You are a helpful assistant.');
  });

  it('should not include systemPrompt when not provided', () => {
    const result = adaptOptions({
      settingSources: ['user', 'project', 'local'],
    });

    expect(result.systemPrompt).toBeUndefined();
  });

  it('owns Claude Code built-in defaults without a business query preset', () => {
    const result = adaptOptions({ settingSources: ['user', 'project', 'local'] });
    expect(result.tools).toEqual({ type: 'preset', preset: 'claude_code' });
    expect(result.mcpServers).toBeUndefined();
  });

});

describe('adaptInput', () => {
  it('should pass through string input', () => {
    const result = adaptInput('Hello world');
    expect(result).toBe('Hello world');
  });

  it('should convert UserInput array to SDK format', () => {
    const result = adaptInput([
      { role: 'user', content: 'Hello' },
      { role: 'user', content: [{ type: 'text', text: 'Image caption' }, { type: 'image', data: 'abc123', mimeType: 'image/png' }] },
    ]);

    expect(Array.isArray(result)).toBe(true);
    expect(result).toHaveLength(2);

    // First entry
    expect((result as unknown[])[0]).toEqual({
      type: 'user',
      message: { role: 'user', content: 'Hello' },
      parent_tool_use_id: null,
      session_id: '',
    });

    // Second entry
    expect((result as unknown[])[1]).toEqual({
      type: 'user',
      message: {
        role: 'user',
        content: [{ type: 'text', text: 'Image caption' }, { type: 'image', data: 'abc123', mimeType: 'image/png' }],
      },
      parent_tool_use_id: null,
      session_id: '',
    });
  });

  it('should handle empty UserInput array', () => {
    const result = adaptInput([]);
    expect(result).toEqual([]);
  });
});

it('forwards partial streaming so the progress watchdog can observe content', () => {
  expect(adaptOptions({ settingSources: [], includePartialMessages: true }).includePartialMessages).toBe(true);
  expect(adaptOptions({ settingSources: [], includePartialMessages: false }).includePartialMessages).toBe(false);
});

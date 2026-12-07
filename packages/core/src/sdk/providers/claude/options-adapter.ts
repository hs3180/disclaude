import { assertToolOptions } from '../../tools.js';
import { browserAgentEnv } from '../../../utils/browser-env.js';
/**
 * Claude SDK 选项适配器
 *
 * 将统一的 AgentQueryOptions 转换为 Claude SDK 特定的选项格式。
 */

import type { AgentQueryOptions, UserInput } from '../../types.js';
import type { AgentInputContext } from '../../user-input.js';
import type { ClaudeQueryOptions } from './provider.js';
import { createClaudeToolServer, claudeToolNames, CLAUDE_HOST_SERVER } from './tool-adapter.js';
import { createAskUserQuestionPermission } from './ask-user-question.js';
import * as path from 'node:path';
import { Config } from '../../../config/index.js';
import { installedDiagnosticsPlugin } from '../../../skills/diagnostics-plugin.js';

/** Default `SLASH_COMMAND_TOOL_CHAR_BUDGET` for the Claude subprocess (#5783); fits every builtin skill description with headroom. */
export const SKILL_LISTING_CHAR_BUDGET = '20000';

/**
 * 适配统一选项为 Claude SDK 选项
 *
 * @param options - 统一的查询选项
 * @param permissions - Claude 特有的工具权限
 * @param host - 查询宿主状态。提供且配置了 onUserInput 时，AskUserQuestion
 *   不再被禁用，而是经 canUseTool 桥接到宿主输入通道（T-057 / #5613）
 * @returns Claude SDK 选项对象
 */
export function adaptOptions(
  options: AgentQueryOptions,
  permissions: Pick<ClaudeQueryOptions, 'allowedTools' | 'disallowedTools'> = {},
  host?: {
    inputContext: () => AgentInputContext | undefined;
    sessionKey?: string;
    queryId: string;
  }
): Record<string, unknown> {
  assertToolOptions(options);
  const sdkOptions: Record<string, unknown> = {};
  // Claude launches its own subprocess; this is its final environment boundary.
  const environment = browserAgentEnv(options.env);
  // Native per-command Bash policy (#5515), never a query/Goal watchdog.
  // Explicit values (including empty strings) preserve native/operator control.
  environment.BASH_DEFAULT_TIMEOUT_MS ??= '600000';
  environment.BASH_MAX_TIMEOUT_MS ??= '1800000';
  // Skill listing budget (#5783): the harness caps the skill listing at
  // context tokens × 4 × skillListingBudgetFraction (0.01 → 8000 chars at a
  // 200k window) and drops descriptions from non-bundled skills first, so the
  // builtin local-plugin skills were listed by name only. Claude Code's own
  // bundled skills take ~5.3k of that budget and the builtin descriptions add
  // ~4.7k (~10.7k total); keep them all in the default budget. This is a
  // harness-internal switch: the regression in options-adapter.test.ts fails
  // when builtin descriptions outgrow it. Explicit values are preserved.
  environment.SLASH_COMMAND_TOOL_CHAR_BUDGET ??= SKILL_LISTING_CHAR_BUDGET;
  sdkOptions.env = environment;

  // 基本选项
  if (options.cwd) {
    sdkOptions.cwd = options.cwd;
  }

  if (options.model) {
    sdkOptions.model = options.model;
  }

  // 权限模式 - 直接传递，使用原始 SDK 格式
  if (options.permissionMode) {
    sdkOptions.permissionMode = options.permissionMode;
  }

  // System prompt 配置 (Issue #2890)
  if (options.systemPrompt) {
    sdkOptions.systemPrompt = options.systemPrompt;
  }

  // Issue #4224: load builtin skills + agents in place as a local plugin,
  // replacing the copy-on-start materialization. The plugin loads at
  // subprocess init (before any query()), so the first-message race is gone.
  // Path MUST be absolute (relative resolves against SDK cwd = workspace).
  const diagnostics = installedDiagnosticsPlugin(options.projectRoot ?? options.cwd ?? process.cwd());
  sdkOptions.plugins = [
    { type: 'local', path: path.resolve(Config.getBuiltinsDir()) },
    ...(diagnostics ? [{ type: 'local', path: diagnostics }] : []),
  ];

  if (options.includePartialMessages !== undefined) {
    sdkOptions.includePartialMessages = options.includePartialMessages;
  }

  // 设置来源（必填）
  sdkOptions.settingSources = options.settingSources;

  // Claude's built-in tool defaults are a Harness detail.
  sdkOptions.tools = { type: 'preset', preset: 'claude_code' };

  if (permissions.allowedTools) {
    sdkOptions.allowedTools = claudeToolNames(permissions.allowedTools, options.tools);
  }

  if (permissions.disallowedTools) {
    sdkOptions.disallowedTools = claudeToolNames(permissions.disallowedTools, options.tools);
  }

  // T-057 (#5613): with a host input channel (onUserInput → channel's
  // requestAgentInput, e.g. Feishu's interactive card), AskUserQuestion
  // becomes answerable — re-enable it and attach the permission bridge that
  // maps the tool call to an AgentInputRequest. Fail-closed inside the
  // bridge: without an input context the call is denied with guidance.
  if (options.onUserInput && host) {
    const disallowed = Array.isArray(sdkOptions.disallowedTools)
      ? (sdkOptions.disallowedTools as string[])
      : [];
    sdkOptions.disallowedTools = disallowed.filter((name) => name !== 'AskUserQuestion');
    sdkOptions.canUseTool = createAskUserQuestionPermission({
      onUserInput: options.onUserInput,
      inputContext: host.inputContext,
      sessionKey: host.sessionKey ?? 'claude',
      queryId: host.queryId,
    });
  }

  if (options.tools?.length) {
    sdkOptions.mcpServers = {
      [CLAUDE_HOST_SERVER]: createClaudeToolServer(options.tools, permissions),
    };
  }

  // 环境变量
  if (options.env) {
    if (options.env.ANTHROPIC_API_KEY) {
      sdkOptions.apiKey = options.env.ANTHROPIC_API_KEY;
      // File settings can overwrite the child environment. Pin only the
      // selected API service's credentials/endpoint in SDK flag settings;
      // other user, project and local settings continue to load normally.
      sdkOptions.settings = {
        env: {
          ANTHROPIC_API_KEY: options.env.ANTHROPIC_API_KEY,
          ANTHROPIC_AUTH_TOKEN: '',
          CLAUDE_CODE_OAUTH_TOKEN: '',
          ...(options.env.ANTHROPIC_BASE_URL ? { ANTHROPIC_BASE_URL: options.env.ANTHROPIC_BASE_URL } : {}),
        },
      };
      const env = sdkOptions.env as NodeJS.ProcessEnv;
      delete env.ANTHROPIC_AUTH_TOKEN;
      delete env.CLAUDE_CODE_OAUTH_TOKEN;
    }
    if (options.env.ANTHROPIC_BASE_URL) {
      sdkOptions.apiBaseUrl = options.env.ANTHROPIC_BASE_URL;
    }
  }

  // Issue #5410: gateway model IDs ride Claude Code's native model-override
  // settings key so the pinned catalog entry's window and capability
  // defaults apply to them.
  // Issue #5422 (r7): the compiled `modelMapping` arrives fully static — the
  // three-tier `agents.<name>.claude.modelMapping` declaration is completed
  // into the tier-alias-keyed mapping at config time, so the runtime needs
  // no alias resolution or catalog lookup. An empty mapping writes nothing.
  if (options.modelMapping && Object.keys(options.modelMapping).length) {
    sdkOptions.settings = {
      ...(sdkOptions.settings as object | undefined),
      modelOverrides: options.modelMapping,
    };
  }

  // stderr 回调（Issue #2920: 捕获 Claude Code 进程的 stderr 输出）
  if (options.stderr) {
    sdkOptions.stderr = options.stderr;
  }

  // Agent Teams mode (SDK 0.3.177+): pass teammateMode via SDK settings
  if (options.teammateMode) {
    sdkOptions.settings = { ...(sdkOptions.settings as object | undefined), teammateMode: options.teammateMode };
  }

  if (typeof options.autoCompactWindow === 'number') {
    sdkOptions.settings = {
      ...(sdkOptions.settings as object | undefined),
      autoCompactEnabled: options.autoCompactWindow > 0,
      ...(options.autoCompactWindow > 0 ? { autoCompactWindow: options.autoCompactWindow } : {}),
    };
  }

  return sdkOptions;
}

/**
 * 适配输入为 Claude SDK 格式
 *
 * @param input - 统一输入（字符串或 UserInput 数组）
 * @returns Claude SDK 格式的输入
 */
export function adaptInput(input: string | UserInput[]): unknown {
  if (typeof input === 'string') {
    return input;
  }

  // 转换 UserInput 数组为 SDK 格式
  return input.map(userInput => ({
    type: 'user',
    message: {
      role: 'user',
      content: userInput.content,
    },
    parent_tool_use_id: null,
    session_id: '',
  }));
}

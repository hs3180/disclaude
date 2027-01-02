#!/usr/bin/env node
/**
 * CLI entry point for @disclaude/service
 *
 * Usage:
 *   disclaude start [--config PATH]
 *
 * This starts the disclaude service with a REST channel for API access.
 * All configuration (port, host, etc.) is read from the config file.
 *
 * Issue #1594 Phase 3: Channel setup is fully config-driven via
 * ChannelLifecycleManager.createAndWireByType(). Adding a new channel
 * only requires a WiredChannelDescriptor + config entry — zero changes to cli.ts.
 *
 * @module service/cli-main
 */

import {
  loadConfigFile,
  setLoadedConfig,
  applyGlobalEnv,
  createDefaultRuntimeContext,
  createLogger,
  initLogger,
  flushLogger,
  Config,
  type DisclaudeConfigWithChannels,
  createControlHandler,
  type ControlHandlerContext,
  ProcessLock,
  ProjectManager,
  type SystemMessage,
  eventBus,
  channelCredentialErrors,
  resolveChannelCredential,
  resolveFeishuChannelCredential,
  isChannelDeclaration,
  resolveChannelDeclarations,
  ChatFailureRegistry,
  GoalStore,
  parseRuntimeProfileDeclaration,
  resolveSessionAgentRuntime,
  getProvider,
  TaskResultOutbox,
  TaskQuestionStore,
  type ChatType,
  type TaskQuestion,
  type TaskQuestionRecord,
} from '@disclaude/core';
import crypto from 'node:crypto';
import { SERVICE_VERSION } from './version.js';
import { DisclaudeService } from './service.js';
import { HttpApiServer } from './http-api-server.js';
import { ChatSessionPool } from './chat-session-pool.js';
import { AgentSelectionStore } from './agent-selection-store.js';
import { createFeishuMessageBuilderOptions } from './messaging/adapters/feishu-message-builder.js';
import { ChannelLifecycleManager } from './channel-lifecycle-manager.js';
// Issue #5745 Part 2: channel type catalog lives in the unified extension
// registry (built-ins pre-registered; runtime-registered types enumerate too).
import { channelTypeRegistry } from './channels/wired-descriptors.js';
import { applyChannelTypesForConfigDir } from './extensions/channel-type-apply.js';
// #5519: bounded DNS/connection readiness wait before the startup sequence
// reports the Feishu channel as available.
import { waitForStartupReadiness } from './channels/feishu/dns-readiness.js';
import { createChannelCallbacksFactory } from './utils/channel-handlers.js';
import { ServiceTurnRecoveryStore } from './service-turn-recovery.js';
import { BackgroundAgentTasks } from './agents/background-agent-tasks.js';
import { AgentTaskEntry } from './agents/agent-task-entry.js';
import { createTaskParentReporter } from './agents/background-task-parent.js';
import { GoalExecutionService } from './goals/goal-execution-service.js';
import { createGoalBoardTurnTools } from './goals/goal-board-tools.js';
import { attachTaskQuestionHost, createTaskQuestionHostPorts } from './goals/task-question-host.js';
import { createTaskQuestionHostHandlers } from './goals/task-question-rest.js';
import { AgentFactory, type AgentCreateOptions } from './agents/factory.js';
import { messageLogger } from './utils/message-logger.js';
import { queryChatHistory } from './history/history-query.js';
import { writeTaskReport } from './goals/task-report-inbox.js';
// T-089 rework (#5197): on-demand research doc comment watch control client.
import { runResearchWatchCli } from './research/watch-cli.js';
// #5745: `disclaude channel-type` CLI — persists external channel-type registrations.
import { runChannelTypeCommand } from './extensions/channel-type-cli.js';
// T-089 rework (#5197): service-side host of the watch session (dormant until
// `disclaude research watch start` arrives over REST).
import { ResearchCommentWatchService, createResearchCommentDelivery } from './research/watch-service.js';
import { DEFAULT_WECHAT_STATE_DIR } from './channels/wechat/state-store.js';
import { WeChatRegistry } from './channels/wechat/registry.js';
import { WeChatRegistrationRuntime } from './channels/wechat/runtime.js';
import net from 'node:net';
import path from 'node:path';
import { homedir } from 'node:os';
import { statSync, realpathSync } from 'node:fs';

const logger = createLogger('DisclaudeServiceCLI');

/**
 * Parse command line arguments.
 */
interface CliOptions {
  command: 'start' | 'help' | 'history' | 'board-report' | 'research' | 'channel-type';
  configPath?: string;
  /** Issue #3857 Phase 2: HTTP API port for external tool access */
  apiPort?: number;
  /** Issue #3857 Phase 2: API token for authenticating write routes */
  apiToken?: string;
  /** Issue #5603: arguments of `disclaude history query`. */
  historyQuery?: { chatId: string; days?: number; limit?: number; format: 'json' | 'text'; backfill?: boolean };
  /** Agent work proposals reported without injected tools: `disclaude board-report write`. */
  taskReport?: { write?: boolean; inbox?: string; kind?: string };
  /** T-089 rework (#5197): everything after `disclaude research` (watch subcommand owns its flags). */
  researchArgs?: string[];
  channelTypeArgs?: string[];
}

/** Generate a fresh in-memory credential for each startup unless explicitly configured. */
export function resolveStartupApiToken(explicitToken?: string): string {
  return explicitToken || crypto.randomBytes(32).toString('base64url');
}

/**
 * Issue #5789: publish the startup credential before any channel or session can
 * spawn an agent child. The bound address is only known after the HTTP API
 * listens (`publishChannelApiEnvironment` below); the token is known now, and a
 * child spawned without it keeps the gap for its whole lifetime.
 */
export function publishChannelApiToken(apiToken?: string, env: NodeJS.ProcessEnv = process.env): void {
  if (apiToken) {
    env.DISCLAUDE_API_TOKEN = apiToken;
  }
}

/** Publish the bound server's address and matching auth for managed child processes. */
export function publishChannelApiEnvironment(
  baseUrl: string,
  apiToken?: string,
  env: NodeJS.ProcessEnv = process.env
): void {
  env.DISCLAUDE_API_BASE_URL = baseUrl;
  if (apiToken) {
    env.DISCLAUDE_API_TOKEN = apiToken;
  } else {
    delete env.DISCLAUDE_API_TOKEN;
  }
}

/**
 * Issue #5775: lifecycle constraint for every entry that can start an agent.
 *
 * `BaseAgent.createSdkOptions()` → `buildSdkEnv()` snapshots `process.env` once
 * per SDK query. A query created before this process published its real REST
 * address keeps that incomplete environment for its whole lifetime: explicit
 * channel-CLI deliveries from the session fail before any request, while auto
 * replies still go out, so the breakage is silent to the user. Channels must
 * therefore not accept inbound work until the bound address and the matching
 * token of *this* service are published; startup fails loudly instead of
 * creating broken sessions. Never logs either value.
 */
export function assertChannelApiEnvironmentPublished(
  expectedToken: string | undefined,
  env: NodeJS.ProcessEnv = process.env
): void {
  if (!env.DISCLAUDE_API_BASE_URL) {
    throw new Error(
      'Refusing to start channels before this service published its REST address (#5775)'
    );
  }
  // publishChannelApiEnvironment() deletes the variable when no token is in
  // use, so "no token configured" means "no token published" — a value left
  // by a parent process or an earlier publish is not this service's credential.
  const published = env.DISCLAUDE_API_TOKEN;
  const matches = expectedToken ? published === expectedToken : published === undefined;
  if (!matches) {
    throw new Error(
      'Refusing to start channels: the published REST authorization does not match this service (#5775)'
    );
  }
}

/**
 * The startup order of `main()` as one named sequence (#5775):
 *   publishRest → assertPublished → startChannels → startScheduler.
 *
 * `main()` passes its real phases; startup-sequence.test.ts passes controlled
 * stand-ins to pin the lifecycle constraint without a channel, model or
 * credential. A failing `assertPublished` aborts startup before any channel
 * or scheduler accepts work.
 */
export interface StartupSequence {
  /** Listen on the real (possibly dynamic) REST port and publish it for managed children. */
  publishRest: () => Promise<void>;
  /** Refuse to continue unless what was published is this service's own context. */
  assertPublished: () => void;
  /** Start accepting inbound work; this is where the first SDK query can be created. */
  startChannels: () => Promise<void>;
  /** Enable deferred callbacks only now: they may spawn the channel CLI (#4870). */
  startScheduler: () => Promise<void>;
}

export async function runStartupSequence(sequence: StartupSequence): Promise<void> {
  await sequence.publishRest();
  sequence.assertPublished();
  await sequence.startChannels();
  await sequence.startScheduler();
}

export function parseArgs(args: string[]): CliOptions {
  const options: CliOptions = { command: 'help', apiPort: 0 };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];

    if (
      ['--mode', '--node-type', '--node-id'].some(
        (flag) => arg === flag || arg.startsWith(`${flag}=`)
      )
    ) {
      throw new Error(
        `Removed execution-role option: ${arg}. Use disclaude start and remove obsolete role flags.`
      );
    }

    if (arg === 'start') {
      options.command = 'start';
    } else if (arg === 'history') {
      // Issue #5603: read-only history queries run without starting the service.
      options.command = 'history';
    } else if (arg === 'board-report') {
      // Agent work/review proposals reach the host through the CLI, not
      // injected collector tools (#5560 review direction).
      options.command = 'board-report';
    } else if (arg === 'research') {
      // T-089 rework (#5197): on-demand research doc comment watch control.
      // The watch subcommand owns its own flags, so capture the rest verbatim
      // and stop parsing here.
      options.command = 'research';
      options.researchArgs = args.slice(i + 1);
      return options;
    } else if (arg === 'channel-type') {
      // #5745: runtime channel-type registration via the CLI. The subcommand
      // owns its own flags, so capture the rest verbatim (research precedent).
      options.command = 'channel-type';
      options.channelTypeArgs = args.slice(i + 1);
      return options;
    } else if (options.command === 'board-report' && arg === 'write') {
      options.taskReport = options.taskReport ?? {};
      options.taskReport.write = true;
    } else if (
      options.command === 'board-report' &&
      options.taskReport?.write &&
      arg === '--inbox'
    ) {
      const value = args[++i];
      if (value && !value.startsWith('-')) {
        options.taskReport.inbox = value;
      }
    } else if (
      options.command === 'board-report' &&
      options.taskReport?.write &&
      arg === '--kind'
    ) {
      const value = args[++i];
      if (value === 'artifacts' || value === 'review') {
        options.taskReport.kind = value;
      }
    } else if (options.command === 'history' && arg === 'query') {
      options.historyQuery = options.historyQuery ?? { chatId: '', format: 'json' };
    } else if (
      options.command === 'history' &&
      options.historyQuery !== undefined &&
      arg === '--chat'
    ) {
      const value = args[++i];
      if (value && !value.startsWith('-')) {
        options.historyQuery.chatId = value;
      }
    } else if (
      options.command === 'history' &&
      options.historyQuery !== undefined &&
      arg === '--days'
    ) {
      const value = args[++i];
      const days = value ? Number.parseInt(value, 10) : NaN;
      if (Number.isInteger(days) && days > 0) {
        options.historyQuery.days = days;
      }
    } else if (
      options.command === 'history' &&
      options.historyQuery !== undefined &&
      arg === '--limit'
    ) {
      const value = args[++i];
      const limit = value ? Number.parseInt(value, 10) : NaN;
      if (Number.isInteger(limit) && limit > 0) {
        options.historyQuery.limit = limit;
      }
    } else if (
      options.command === 'history' &&
      options.historyQuery !== undefined &&
      arg === '--format'
    ) {
      const value = args[++i];
      if (value === 'json' || value === 'text') {
        options.historyQuery.format = value;
      }
    } else if (
      options.command === 'history' &&
      options.historyQuery !== undefined &&
      arg === '--backfill'
    ) {
      // Issue #5771: merge messages the channel lists for the window that are
      // missing locally (sent before the bot joined / while it was down).
      options.historyQuery.backfill = true;
    } else if (arg === '--config' || arg === '-c') {
      const value = args[i + 1];
      if (value && !value.startsWith('-')) {
        options.configPath = value;
        i++;
      }
    } else if (arg === '--api-port') {
      const value = args[++i];
      if (value) {
        const port = parseInt(value, 10);
        // Port 0 delegates allocation to the OS, which is required when two
        // managed instances must start without coordinating fixed ports.
        if (!isNaN(port) && port >= 0 && port <= 65535) {
          options.apiPort = port;
        }
      }
    } else if (arg === '--api-token') {
      const value = args[++i];
      if (value) {
        options.apiToken = value;
      }
    } else if (arg === '--help') {
      options.command = 'help';
    }
  }

  return options;
}

/**
 * Print usage information.
 */
function printUsage(): void {
  console.log(`
disclaude - application service

Usage:
  disclaude start [options]
  disclaude history query --chat <chatId> [--days N] [--limit N] [--format json|text]
  disclaude research watch start|stop|status|add|remove [options]
  disclaude channel-type register|unregister|list [options]

Commands:
  start           Start disclaude
  history query   Read locally available chat history (read-only, structured JSON; Issue #5603)
  research watch  On-demand research document comment watching (#5197; 'research watch --help')
  channel-type    Register external channel types at runtime (#5745; 'channel-type --help')

Options:
  --config, -c PATH       Path to configuration file
  --api-port PORT         Enable HTTP API server (0 = OS-assigned port)
  --api-token TOKEN       Override the random per-startup token for write routes
  --help                  Show this help message

History query options:
  --chat chatId           Chat whose history to read (required)
  --days N                Days to look back (default: sessionRestore.historyDays, 7)
  --limit N               Return only the newest N messages across days
  --format json|text      Output format (default: json)

Configuration:
  All settings (port, host, etc.) are read from the config file.
  Default: ~/.disclaude/disclaude.config.yaml
  Use --config to override it explicitly.

Examples:
  disclaude start
  disclaude start --config /path/to/disclaude.config.yaml
  disclaude history query --chat oc_123 --days 3 --limit 50
`);
}

/**
 * Validate that the configured workspace dir exists and is a directory.
 *
 * Issue #4254: the workspace is a pre-configured, mounted, data-bearing path
 * (schedules/, .claude/logs/downloads). The service must NOT auto-create it —
 * auto-creation would mask config typos, Docker volume mount failures, and
 * wrong paths. Refusing to start forces ops to fix the config/mount first.
 *
 * A path that exists but is a file is also rejected: existsSync() alone would
 * let a file slip through and surface later as an opaque ENOTDIR downstream.
 *
 * Extracted as a pure function so the fail-fast branch is unit-testable
 * without driving main()/process.exit.
 */
export interface WorkspaceValidationResult {
  ok: boolean;
  /** Human-readable reason when ok is false. */
  reason?: string;
}

export function validateWorkspaceDir(workspaceDir: string): WorkspaceValidationResult {
  try {
    const stat = statSync(workspaceDir);
    if (!stat.isDirectory()) {
      return { ok: false, reason: `exists but is not a directory: ${workspaceDir}` };
    }
    return { ok: true };
  } catch {
    return { ok: false, reason: `does not exist: ${workspaceDir}` };
  }
}

/**
 * Agent work proposals (task artifacts, independent review verdicts) are
 * delivered through this CLI write, not an injected collector tool: the
 * reporting agent keeps its ordinary shell, the receipt is only a proposal,
 * and the owning host pins identity, settlement and persistence. Payload JSON
 * arrives on stdin so quoting can never corrupt it.
 */
async function runTaskReportCommand(
  options: CliOptions,
  readInput: () => Promise<string> = readStdinPayload
): Promise<void> {
  const report = options.taskReport;
  if (!report?.write || !report.inbox || !report.kind) {
    console.error(
      'Usage: disclaude board-report write --inbox <absolute-inbox-path> --kind artifacts|review  < payload.json'
    );
    process.exit(1);
  }
  if (!report.inbox.startsWith('/')) {
    console.error('Error: board-report --inbox must be an absolute path');
    process.exit(1);
  }
  let payloadText: string;
  try {
    payloadText = await readInput();
  } catch (error) {
    console.error(`Error: ${error instanceof Error ? error.message : 'board-report input failed'}`);
    process.exit(1);
  }
  let payload: unknown;
  try {
    payload = JSON.parse(payloadText);
  } catch {
    console.error('Error: board-report payload must be a single JSON object on stdin');
    process.exit(1);
  }
  try {
    const receipt = await writeTaskReport(
      report.inbox,
      report.kind as 'artifacts' | 'review',
      payload
    );
    console.log(JSON.stringify({ ok: true, receipt }));
  } catch (error) {
    console.error(`Error: ${error instanceof Error ? error.message : 'board-report failed'}`);
    process.exit(1);
  }
}
async function readStdinPayload(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk as Buffer);
  }
  const payload = Buffer.concat(chunks).toString('utf8');
  if (Buffer.byteLength(payload) > 128 * 1024) {
    throw new Error('board-report payload exceeds the receipt format');
  }
  return payload;
}

/**
 * Issue #5603: run `disclaude history query` without starting the service.
 *
 * Read-only and process-local: no logger init, no PID lock, no agent stack.
 * Output is structured JSON by default so agents (including built-in skills)
 * can consume it directly; `--format text` renders the same result for humans.
 */
async function runHistoryCommand(options: CliOptions): Promise<void> {
  if (!options.historyQuery) {
    console.error(
      'Usage: disclaude history query --chat <chatId> [--days N] [--limit N] [--backfill] [--format json|text]'
    );
    process.exit(1);
  }
  if (options.configPath) {
    const config = loadConfigFile(options.configPath);
    if (!config._fromFile) {
      console.error(`Error: Could not load configuration file: ${options.configPath}`);
      process.exit(1);
    }
    setLoadedConfig(config);
  }
  const query = options.historyQuery;
  if (!query.chatId) {
    console.error('Error: history query requires --chat <chatId>');
    process.exit(1);
  }
  const result = await queryChatHistory({
    chatId: query.chatId,
    days: query.days,
    limit: query.limit,
    ...(query.backfill ? { backfill: true } : {}),
  });
  if (query.format === 'text') {
    for (const day of result.days) {
      console.log(`--- ${day.date} ---`);
      for (const message of day.messages) {
        const who = message.direction === 'incoming' ? '👤' : '🤖';
        console.log(`${who} [${message.timestamp}] (${message.messageId})`);
        console.log(message.content);
      }
    }
    if (result.truncatedByLimit) {
      console.log('_(…older messages truncated by --limit; raise it or read the day files)_');
    }
    return;
  }
  // Single-line `{"ok":true,...}` on stdout so the unified CLI entry can route
  // it apart from startup log lines (same contract as the channel CLI).
  console.log(JSON.stringify({ ok: true, ...result }));
}

/**
 * Main entry point.
 */
export async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const options = parseArgs(args);

  if (options.command === 'help' || args.length === 0) {
    printUsage();
    process.exit(0);
  }

  if (options.command === 'history') {
    await runHistoryCommand(options);
    process.exit(0);
  }

  if (options.command === 'board-report') {
    await runTaskReportCommand(options);
    process.exit(0);
  }

  // T-089 rework (#5197): thin REST client against the running service's
  // watch session; no service startup, no logger/PID lock (like history).
  if (options.command === 'research') {
    const exitCode = await runResearchWatchCli(options.researchArgs ?? []);
    process.exit(exitCode);
  }

  // #5745: channel-type register/list/unregister — store operations with a
  // best-effort hot-notify of a running service (r2 S4b); no service
  // startup, no logger/PID lock (like history/research).
  if (options.command === 'channel-type') {
    const exitCode = await runChannelTypeCommand(options.channelTypeArgs ?? [], {
      configDir: Config.getWorkspaceDir(),
    });
    process.exit(exitCode);
  }

  options.apiToken = resolveStartupApiToken(options.apiToken);
  // Issue #5789: channels start listening before the HTTP API binds, so the
  // first session after a restart can spawn its agent child before the bound
  // address is published. The token does not depend on the address; publish it
  // now so no child is ever spawned without it.
  publishChannelApiToken(options.apiToken);

  // Initialize logger with file logging support.
  // When LOG_TO_FILE=true (set by launchd), writes to a single log file.
  // Issue #4777: `logging.rotate` now takes effect here — when enabled the file
  // is rolled by size/count via pino-roll (no more unbounded 49GB growth in
  // Docker, which has no system logrotate). Issue #4786: the stdout mirror
  // (LOG_TO_FILE=tee / LOG_MIRROR_STDOUT=true) is resolved from env here too.
  const loggingConfig = Config.getLoggingConfig();
  await initLogger({
    level: loggingConfig.level as import('@disclaude/core').LogLevel,
    rotate: loggingConfig.rotate,
  });

  // Issue #3417: Acquire process lock to prevent multiple concurrent instances.
  // When launchd restarts after a crash, the old process may still be exiting.
  // The PID file lock ensures only one instance runs at a time.
  //
  // Set LOCKFILE_PATH to empty string to disable (e.g., Docker where
  // restart policy handles singleton enforcement and stale lockfiles
  // can block startup after container restart due to PID reuse).
  const lockfilePath =
    process.env.LOCKFILE_PATH ??
    path.resolve(
      process.env.LOG_DIR ?? path.join(homedir(), 'Library/Logs/disclaude'),
      'disclaude.pid'
    );
  const processLock = lockfilePath.trim() ? new ProcessLock({ lockfilePath, logger }) : null;
  if (processLock && !processLock.acquire()) {
    console.error('Error: Another instance is already running. Exiting.');
    process.exit(1);
  }
  if (!processLock) {
    logger.info('PID lockfile disabled (LOCKFILE_PATH is empty)');
  }

  // Load configuration if provided
  if (options.configPath) {
    logger.info({ path: options.configPath }, 'Loading configuration file');
    const config = loadConfigFile(options.configPath);
    if (!config._fromFile) {
      logger.error({ path: options.configPath }, 'Failed to load configuration file');
      console.error(`Error: Could not load configuration file: ${options.configPath}`);
      processLock?.release();
      process.exit(1);
    }
    setLoadedConfig(config);
    logger.info({ path: config._source }, 'Configuration loaded successfully');
  }

  // Apply config env vars to process.env so main-process components can access them
  // Must be called AFTER setLoadedConfig() to ensure config is available
  applyGlobalEnv();

  // Set runtime context for agents (Issue #1839)
  // Provides dependency injection for BaseAgent methods (getGlobalEnv, getWorkspaceDir, etc.)
  // Without this, getGlobalEnv() returns {} and config env vars are silently dropped from SDK subprocess
  createDefaultRuntimeContext();

  // Get configuration values from config file
  const rawConfig = Config.getRawConfig() as DisclaudeConfigWithChannels;

  // Check if channels are configured
  const channelEntries = resolveChannelConfigs(rawConfig, Config);
  if (channelEntries.length === 0) {
    console.error('Error: At least one channel must be configured.');
    console.error('  - For Feishu: set feishu.appId and feishu.appSecret');
    console.error('  - For REST: set channels.rest.port, host, and fileStorageDir');
    processLock?.release();
    process.exit(1);
  }

  // Derive REST API host from REST channel config if available
  const restEntry = channelEntries.find((e) => e.type === 'rest');

  // Issue #3417: Pre-check REST port availability before binding.
  // If the old process hasn't fully exited yet, the port may still be in use.
  // Wait with retries to give the old process time to release the port.
  if (restEntry) {
    const restConf = restEntry.config as { port: number; host: string };
    const portReady = await waitForPortAvailable(restConf.port, restConf.host, {
      maxRetries: 10,
      intervalMs: 1000,
    });
    if (!portReady) {
      logger.error(
        { port: restConf.port, host: restConf.host },
        'Port is still in use after waiting. Another instance may be running.'
      );
      console.error(`Error: Port ${restConf.port} is still in use after waiting. Exiting.`);
      processLock?.release();
      process.exit(1);
    }
  }

  logger.info({ channels: channelEntries.map((e) => e.type) }, 'Starting disclaude service');

  // Create DisclaudeService
  const appIds = channelEntries
    .filter((entry) => entry.type === 'feishu')
    .map((entry) => String((entry.config as { appId?: string }).appId ?? ''))
    .sort();
  const callbackNamespace = crypto
    .createHash('sha256')
    .update(JSON.stringify(appIds))
    .digest('hex')
    .slice(0, 24);
  const service = new DisclaudeService({
    interactiveContextFile: path.join(
      Config.getWorkspaceDir(),
      '.disclaude',
      'interactive-context',
      `${callbackNamespace}.json`
    ),
  });

  // Get ChannelManager from DisclaudeService (Issue #1594)
  const channelManager = service.getChannelManager();

  // Get agent configuration from loaded config (validates API key is available)
  try {
    const agentConfig = Config.getAgentConfig();
    logger.info(
      {
        agentBackend: Config.AGENT_BACKEND ?? 'claude',
        apiProtocol: agentConfig.apiProtocol ?? 'native',
        model: agentConfig.model,
      },
      'Agent configuration loaded'
    );
  } catch (error) {
    logger.error({ err: error }, 'Failed to get agent configuration');
    console.error(
      `Error: 配置校验未通过，服务无法启动。\n${error instanceof Error ? error.message : 'Unknown configuration error'}\n` +
        '请检查 disclaude.config.yaml 中的 agents / llms / channels 配置及相关环境变量。'
    );
    processLock?.release();
    process.exit(1);
  }

  // Create AgentPool for disclaude service with Feishu message builder options
  // Issue #1499: Channel-specific options are injected here, not in worker-node
  // Issue #3519: Simplified ProjectManager — chatId → workingDir binding
  const workspaceDir = Config.getWorkspaceDir();

  // Issue #4254: fail-fast if the configured workspace dir doesn't exist or
  // isn't a directory. The workspace is a pre-configured, mounted, data-bearing
  // path (schedules/ .claude/logs/downloads). The service must NOT auto-create
  // it — that would mask config typos, Docker volume mount failures, and wrong
  // paths. Refuse to start so ops fix the config/mount before running.
  // processLock is released before exit, matching the other error exits below.
  const workspaceCheck = validateWorkspaceDir(workspaceDir);
  if (!workspaceCheck.ok) {
    console.error(`✘ Workspace directory ${workspaceCheck.reason}`);
    console.error(
      '  The service does not auto-create the workspace dir. Create it (or fix the config/mount) and restart.'
    );
    processLock?.release();
    process.exit(1);
  }

  const turnRecovery = new ServiceTurnRecoveryStore(
    path.join(workspaceDir, '.disclaude', 'service-turn-recovery.json')
  );
  try {
    const recoveredTurns = turnRecovery.initialize();
    if (recoveredTurns.length > 0) {
      logger.warn(
        { count: recoveredTurns.length },
        'Marked unfinished turns from the previous process for user-visible reconciliation (Issue #5273)'
      );
    }
  } catch (error) {
    logger.fatal(
      {
        err: error,
        journalPath: path.join(workspaceDir, '.disclaude', 'service-turn-recovery.json'),
      },
      'Cannot safely start with an invalid service turn recovery journal (Issue #5273)'
    );
    processLock?.release();
    process.exit(1);
  }

  const projectManager = new ProjectManager({
    workspaceDir,
  });
  logger.info({ workspaceDir }, 'ProjectManager initialized');

  // Issue #5400 (PR A): registry of each chat's most recent failure context,
  // recorded by ChatAgent for the /feedback entry (#5428).
  const failureRegistry = new ChatFailureRegistry();

  let agentSelections: AgentSelectionStore;
  try {
    agentSelections = new AgentSelectionStore(path.join(workspaceDir, '.disclaude', 'agent-selections.json'));
  } catch (error) {
    logger.fatal({ err: error, selectionPath: path.join(workspaceDir, '.disclaude', 'agent-selections.json') },
      'Cannot safely start with an invalid agent selection store (#5476)');
    processLock?.release();
    process.exit(1);
  }
  const configuredChannels = Config.getRawConfig().channels ?? {};
  const perAppAgent = (chatId: string): string | undefined => {
    const channelId = service.getChannelManager().resolveChannelForChatId(chatId)?.id;
    if (!channelId) { return undefined; }
    // Named declarations register as `<type>:<name>` channel ids (e.g.
    // `feishu:personal`); their `agent` default lives under the bare
    // declaration key in `channels` (#5254).
    const sep = channelId.indexOf(':');
    const namedKey = sep > 0 ? channelId.slice(sep + 1) : undefined;
    const exact = configuredChannels[channelId] as { agent?: unknown } | undefined;
    const named = namedKey !== undefined
      ? configuredChannels[namedKey] as { agent?: unknown } | undefined
      : undefined;
    const fallback = channelId === 'wechat' || channelId.startsWith('wechat:')
      ? configuredChannels.wechat as { agent?: unknown } | undefined
      : undefined;
    const value = exact?.agent ?? named?.agent ?? fallback?.agent;
    return typeof value === 'string' && value.trim() ? value : undefined;
  };
  const agentPool = new ChatSessionPool({
    agentRuntimes: Config.getAgentRuntimes(),
    agentSelections,
    defaultAgentRuntimeForChat: perAppAgent,
    turnRecovery,
    // Issue #5400: per-chat last-failure registry backing the /feedback entry.
    failureRecorder: (failure) => failureRegistry.record(failure),
    messageBuilderOptions: createFeishuMessageBuilderOptions(),
    cwdProvider: projectManager.createCwdProvider(),
    // Issue #4448 (direction #1): structured resolver alongside the plain
    // provider, so ChatAgent can warn the chat when the bound directory is
    // missing and the agent falls back to the workspace.
    cwdResolver: (chatId: string) => projectManager.resolveCwd(chatId),
  });
  // Issue #4169: Reclaim inactive agents (releasing their query handle, channel,
  // MCP connections, listeners) so the per-chatId pool doesn't grow unbounded.
  agentPool.startIdleSweep();

  // Create unified control handler context
  // Issue #3807: shutdown function placeholder, set after shutdown is defined below
  // eslint-disable-next-line prefer-const
  let shutdownFn: (() => Promise<void>) | undefined;
  const controlHandlerContext: ControlHandlerContext = {
    agentPool: {
      reset: (chatId: string, skipContext?: boolean) => {
        backgroundTasks.stopForParent(chatId);
        agentPool.reset(chatId, skipContext);
      },
      resetProjectSessions: (chatId: string) => agentPool.resetProjectSessions(chatId),
      isProjectBusy: (chatId: string) =>
        agentPool.isProjectBusy(chatId) ||
        backgroundTasks.isBusy(chatId) ||
        (goalExecution?.isBusy(chatId) ?? false),
      stop: (chatId: string) => {
        const childStopped = backgroundTasks.stopForParent(chatId),
          parentStopped = agentPool.stop(chatId);
        return parentStopped || childStopped;
      },
      // Issue #4587 (part 3): thread-scoped reset/stop for commands typed
      // inside a topic-group thread — the pool's part-2 slots, previously
      // reachable only from the message path.
      resetThread: (chatId, skipContext, threadRootId) => {
        backgroundTasks.stopForParent(chatId, threadRootId);
        agentPool.reset(chatId, skipContext, threadRootId);
      },
      stopThread: (chatId, threadRootId) => {
        const childStopped = backgroundTasks.stopForParent(chatId, threadRootId),
          parentStopped = agentPool.stop(chatId, threadRootId);
        return parentStopped || childStopped;
      },
      listAgentRuntimes: () => agentPool.listAgentRuntimes(),
      getActiveAgentRuntime: (chatId, threadRootId) =>
        agentPool.getActiveAgentRuntime(chatId, threadRootId),
      // Issue #4913: the creation-time declaration lives in the chat's saved
      // selection record, never on the active runtime object.
      getAgentSelectionSource: (chatId) =>
        agentSelections.get(chatId)?.declared ? 'creation' : undefined,
      switchAgentRuntime: (chatId, backend, model, threadRootId, actorId) =>
        agentPool.switchAgentRuntime(chatId, backend, model, threadRootId, actorId),
      // Issue #5255: orthogonal backend/model dimension switches.
      switchAgentBackend: (chatId, backend, threadRootId) =>
        agentPool.switchAgentBackend(chatId, backend, threadRootId),
      switchAgentModel: (chatId, model, threadRootId) =>
        agentPool.switchAgentModel(chatId, model, threadRootId),
      steer: (chatId, prompt, threadRootId) => agentPool.steer(chatId, prompt, threadRootId),
      canSteer: (chatId, threadRootId) => agentPool.canSteer(chatId, threadRootId),
    },
    debugGroups: {
      getDebugGroup: () => service.getDebugGroupService().getDebugGroup(),
      setDebugGroup: (chatId: string, name?: string) =>
        service.getDebugGroupService().setDebugGroup(chatId, name),
      clearDebugGroup: () => service.getDebugGroupService().clearDebugGroup(),
    },
    // Issue #5400: /feedback reads the chat's last failure from this registry
    // (recorded by ChatAgent); the Feishu descriptor setup adds the
    // confirmation-card hook on top of it.
    failureRegistry,
    serviceVersion: SERVICE_VERSION,
    projectManager,
    // Issue #3807: /restart command calls this to trigger graceful shutdown
    get shutdown() {
      return shutdownFn;
    },
    logger,
  };

  // Create unified control handler for all channels
  const controlHandler = createControlHandler(controlHandlerContext);

  // Shared context for both ChannelLifecycleManager and routerCallbacksFactory.
  // Issue #3801: Extract to avoid duplication and ensure consistent dependency injection.
  const channelSetupContext = {
    goalStore: new GoalStore(path.join(workspaceDir, '.disclaude', 'goals')),
    goalExecution: undefined as ControlHandlerContext['goalExecution'],
    agentPool,
    controlHandler,
    controlHandlerContext,
    logger,
    service,
  };

  // Issue #3329: Initialize InputMessageRouter for unified message routing.
  // Activates the MessageRouter so both the scheduler (SystemMessage) and
  // channels (UserMessage) route through the unified path.
  // Must be called before service.start() (which calls initScheduler)
  // and before ChannelLifecycleManager construction (which passes the router to channels).
  // Issue #3801: Use descriptor-driven callback creation instead of hardcoded channel.id checks.
  // Each WiredChannelDescriptor declares its own callback options (e.g., sendDoneSignal),
  // so the routerCallbacksFactory looks up the descriptor by channel type.
  // Issue #5745 Part 2: lookup goes through channelTypeRegistry (live — includes
  // runtime-registered channel types, not just built-ins).
  const routerCallbacksFactory = (chatId: string, threadRootId?: string) => {
    // Issue #3824: Use resolveChannelForChatId for ownership query fallback.
    // After restart, chatIdChannelMap is empty. resolveChannelForChatId queries
    // all channels via ownsChatId() to find the correct one.
    const channel = service.getChannelManager().resolveChannelForChatId(chatId);
    if (!channel) {
      throw new Error('No channel available for InputMessageRouter callbacks');
    }
    const channelType = channel.id.startsWith('wechat:')
      ? 'wechat'
      : channel.id.startsWith('feishu:')
        ? 'feishu'
        : channel.id;
    const descriptor = channelTypeRegistry.get(channelType);
    if (descriptor) {
      return descriptor.createCallbacks(channel, channelSetupContext)(chatId, threadRootId);
    }
    // Fallback for channels without a registered descriptor
    return createChannelCallbacksFactory(channel, logger)(chatId, threadRootId);
  };
  // #5212: the only Goal runtime host. Feishu-only human commands reach it;
  // the model-facing REST control endpoint never receives this capability.
  // Goal rounds and background subtasks share one runtime-resolution path:
  // the pool's selected runtime (name domain), then the configured
  // defaultHarness, then the agents default marker — anything unresolvable or
  // unavailable for the resolved backend is a hard error, never a silent
  // fallback to the global default agent.
  const resolveActiveRuntimeOptions = (
    source: { chatId: string; threadRootId?: string },
    unavailableMessage: string
  ): AgentCreateOptions => {
    const presets = Config.getAgentRuntimes();
    const selected = agentPool.getActiveAgentRuntime(source.chatId, source.threadRootId);
    const resolved = presets
      ? resolveSessionAgentRuntime(presets, selected?.name, Config.getRawConfig().defaultHarness)
      : undefined;
    if (resolved && !resolved.ok) {
      throw new Error(unavailableMessage);
    }
    const preset = resolved?.ok ? structuredClone(resolved.preset) : undefined;
    const options: AgentCreateOptions = {
      ...(preset ?? Config.getAgentConfig()),
      ...(preset ? { settings: preset } : {}),
      turnRecovery,
      failureRecorder: (failure: import('@disclaude/core').ChatFailureRecord) =>
        failureRegistry.record(failure),
      messageBuilderOptions: createFeishuMessageBuilderOptions(),
    };
    if (
      !getProvider(options.agentBackend, options.settings).getInfo(
        AgentFactory.resolveConfig(options)
      ).available
    ) {
      throw new Error(unavailableMessage);
    }
    return options;
  };
  const goalExecution = new GoalExecutionService({
    store: channelSetupContext.goalStore,
    projectManager,
    logger,
    // Goal rounds compose claimed Base tasks with independent native review;
    // children report through the disclaude CLI, not injected tools.
    createTurnTools: (scope) =>
      createGoalBoardTurnTools(scope, path.join(channelSetupContext.goalStore.directory, 'tasks')),
    isCommandAllowed: (command) =>
      service
        .getChannelManager()
        .resolveChannelForChatId(command.chatId)
        ?.id.startsWith('feishu') === true &&
      (!controlHandlerContext.isCommandAllowed || controlHandlerContext.isCommandAllowed(command)),
    callbacks: (source) => routerCallbacksFactory(source.chatId, source.threadRootId),
    runtimeOptions: (source) =>
      resolveActiveRuntimeOptions(source, 'Selected Goal runtime is unavailable'),
  });
  channelSetupContext.goalExecution = goalExecution;
  service.initInputMessageRouter(agentPool, routerCallbacksFactory);

  // Background task ownership for Feishu Codex app-server chats (#5576 redo
  // on the #5574 host module): no injected model face — the entry surface
  // follows the disclaude CLI + built-in skill pattern (#5603/#5611).
  const taskScopeAllowed = (source: {
    chatId: string;
    actorId: string;
    chatType?: ChatType;
    threadRootId?: string;
  }): boolean =>
    service.getChannelManager().resolveChannelForChatId(source.chatId)?.id.startsWith('feishu') ===
      true &&
    (!controlHandlerContext.isCommandAllowed ||
      controlHandlerContext.isCommandAllowed({
        type: 'steer',
        ...source,
        data: { prompt: 'run_agent_task' },
      }));
  const taskRuntimeOptions = (input: {
    chatId: string;
    threadRootId?: string;
  }): AgentCreateOptions =>
    resolveActiveRuntimeOptions(input, 'Selected subtask runtime is unavailable');
  const taskResults = new TaskResultOutbox(
    path.join(workspaceDir, '.disclaude', 'tasks', 'results')
  );
  const backgroundTasks: BackgroundAgentTasks = new BackgroundAgentTasks({
    outbox: taskResults,
    authorize: (input) => {
      const current = projectManager.resolveCwd(input.chatId);
      if (
        current.reason === 'bound-missing' ||
        realpathSync(current.boundWorkingDir ?? workspaceDir) !== input.projectRoot ||
        !taskScopeAllowed({
          chatId: input.chatId,
          actorId: input.senderOpenId,
          chatType: input.chatType,
          threadRootId: input.threadRootId,
        })
      ) {
        throw new Error('Background task Project or permission is no longer available');
      }
    },
    runtimeOptions: taskRuntimeOptions,
    callbacks: (input) => routerCallbacksFactory(input.chatId, input.threadRootId),
    wakeParent: createTaskParentReporter((report) =>
      agentPool.getOrCreateChatAgent(
        report.chatId,
        routerCallbacksFactory(report.chatId, report.threadRootId),
        report.threadRootId
      )
    ),
  });
  // Issue #5549: the standalone subtask entry (CLI `agent_task_*` + built-in skill)
  // reuses the F5 owner; identity comes from the chat's active verified turn.
  const agentTaskEntry = new AgentTaskEntry({ owner: backgroundTasks, projectManager });

  // Create ChannelLifecycleManager (Issue #1594 Phase 3)
  const lifecycleManager = new ChannelLifecycleManager(channelManager, {
    ...channelSetupContext,
    // Issue #3329: Pass InputMessageRouter so channels route through unified path
    inputMessageRouter: service.getInputMessageRouter(),
  });

  // #5745 r2 S3: cold-path apply of durably registered external channel types
  // (`disclaude channel-type register`) into channelTypeRegistry. Must run
  // before the enumeration below so config `channels.<name>: { type }` can
  // create instances of external types. Per-record error isolation lives in
  // applyChannelTypesForConfigDir: one bad module never blocks the remaining
  // records, the built-ins, or startup.
  await applyChannelTypesForConfigDir(Config.getWorkspaceDir(), {
    warn: (message) => logger.warn(message),
  });

  // Register all channel type descriptors (Issue #1594 Phase 3; Issue #5745 Part 2)
  // This enables config-driven creation via createAndWireByType().
  // Enumeration covers built-ins plus any channel type registered into
  // channelTypeRegistry before startup — adding a new channel no longer
  // requires touching this loop.
  for (const descriptor of channelTypeRegistry.descriptors()) {
    lifecycleManager.registerWiredDescriptor(descriptor);
  }

  // Create and wire channels from resolved config (Issue #1594 Phase 3)
  // Config-driven: cli.ts no longer hard-codes channel type checks.
  let wechatRuntime: WeChatRegistrationRuntime | undefined;
  for (const { type, config } of channelEntries) {
    if (type === 'wechat') {
      wechatRuntime = new WeChatRegistrationRuntime(
        new WeChatRegistry(String(config.stateDir)),
        lifecycleManager,
        service,
        {
          routeTag: config.routeTag as string | undefined,
        }
      );
    } else {
      await lifecycleManager.createAndWireByType(type, config);
    }
  }

  // Handle graceful shutdown
  let isShuttingDown = false;
  // Issue #3857 Phase 2: HTTP API server reference for shutdown
  let httpApiServer: HttpApiServer | undefined;
  // T-089 rework (#5197): watch session host; created with the HTTP API below.
  let researchCommentWatch: ResearchCommentWatchService | undefined;
  // #5519: cancels the bounded startup readiness wait when shutdown begins.
  const startupReadinessAbort = new AbortController();
  const shutdown = async (): Promise<void> => {
    if (isShuttingDown) {
      return;
    }
    isShuttingDown = true;
    startupReadinessAbort.abort();
    logger.info('Shutting down disclaude service...');

    try {
      // Drain owned background children (settled records persist) before the
      // pool and channels go away. The standalone entry closes first: it refuses
      // new tasks and settles the handles it owns (Issue #5549).
      await agentTaskEntry.close();
      await backgroundTasks.close();
      await goalExecution?.close();
      // T-089 (#5197): stop the research comment watch session loop.
      // Fire-and-forget like monitor shutdown: stop() clears the loop timer
      // synchronously; an in-flight delivery (awaiting an agent turn through
      // waitForCompletion) must not block service shutdown.
      void researchCommentWatch?.stop();
      await agentPool.shutdownForServiceRestart({ drainTimeoutMs: 10_000, noticeTimeoutMs: 2_000 });
      await httpApiServer?.stop();
      await wechatRuntime?.stop();
      await lifecycleManager.stopAll();
      await service.stop();
      // Issue #3417: Release process lock on shutdown so next instance can start immediately.
      processLock?.release();
      logger.info('disclaude service stopped');

      // Flush all buffered log entries to disk before exiting.
      // Without this, pino's async SonicBoom writes may be lost, causing
      // log truncation in production.
      await flushLogger();

      process.exit(0);
    } catch (error) {
      logger.error({ err: error }, 'Error during shutdown');
      // Best-effort flush even on error
      await flushLogger().catch(() => {});
      processLock?.release();
      process.exit(1);
    }
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  // Issue #3807: Wire shutdown to control handler context for /restart command
  shutdownFn = shutdown;

  // Issue #3494: Ensure process lock is released on uncaught exceptions.
  // Without this, a crash (e.g., logger "sonic boom is not ready yet") leaves
  // the PID file behind, blocking subsequent starts if the PID gets recycled.
  process.on('uncaughtException', async (error) => {
    logger.error({ err: error }, 'Uncaught exception');
    processLock?.release();
    await flushLogger().catch(() => {});
    process.exit(1);
  });

  try {
    // Start DisclaudeService
    await service.start({ deferScheduler: true });


    // The internal HTTP API is always enabled. Port 0 is the safe default so
    // concurrent instances never contend for a historical fixed port.
    if (options.apiPort !== undefined) {
      // #4608: bind explicitly to IPv4 loopback, NOT 'localhost'. A 'localhost'
      // bind can resolve ::1-first and end up IPv6-only, while undici fetch
      // (the REST API client) tries 127.0.0.1 first. REST API is loopback-only
      // by design, so the IPv4 pin is always
      // correct; mirror it client-side via DISCLAUDE_API_BASE_URL.
      const apiHost = '127.0.0.1';
      const apiPortReady =
        options.apiPort === 0 || (await isPortAvailable(options.apiPort, apiHost));
      if (!apiPortReady) {
        throw new Error(`API port ${options.apiPort} is already in use`);
      }
      httpApiServer = new HttpApiServer({
        port: options.apiPort,
        host: apiHost,
        apiToken: options.apiToken,
      });
      httpApiServer.setInstanceId(service.getInstanceId());
      const registrationRuntime = wechatRuntime;
      if (registrationRuntime) {
        httpApiServer.setWeChatRegistrationHealthProvider(() => registrationRuntime.getHealth());
      }
      httpApiServer.setBrowserIpcStatusProvider(() => service.getBrowserIpcStatus());
      // #5745 r2 S4: hot-apply endpoint — POST /api/channel-types/apply re-runs
      // the extensions-store apply against the same config dir as the cold
      // path above, so `disclaude channel-type register` from another process
      // reaches the running channelTypeRegistry without a restart.
      httpApiServer.setChannelTypeApplyHandler(() =>
        applyChannelTypesForConfigDir(Config.getWorkspaceDir(), {
          warn: (message) => logger.warn(message),
        })
      );
      httpApiServer.setChannelCapabilitiesProvider((chatId) =>
        service
          .getChannels()
          .filter((channel) => !chatId || channel.ownsChatId(chatId))
          .map((channel) => ({
            id: channel.id,
            name: channel.name,
            status: channel.status,
            healthy: channel.isHealthy(),
            capabilities: channel.getCapabilities(),
          }))
      );
      const feishuChannel = channelManager.get('feishu') as
        | {
            getDeliveryHealth?: () => import('./health-types.js').DeliveryHealth;
            getConnectionHealth?: () => { state: string; healthy: boolean };
          }
        | undefined;
      if (feishuChannel?.getConnectionHealth) {
        httpApiServer.setFeishuConnectionHealthProvider(
          () => feishuChannel.getConnectionHealth?.() ?? { state: 'stopped', healthy: false }
        );
      }
      httpApiServer.setDeliveryHealthProvider(
        () =>
          feishuChannel?.getDeliveryHealth?.() ?? {
            status: 'unknown',
            attempts: 0,
            successes: 0,
            failures: 0,
          }
      );

      // Issue #3857 Phase 2: Wire push handler to InputMessageRouter
      const router = service.getInputMessageRouter();
      if (router) {
        const routeSignal = async (
          prefix: string,
          chatId: string,
          message: string
        ): Promise<void> => {
          const systemMessage: SystemMessage = {
            id: `${prefix}-${crypto.randomUUID()}`,
            source: 'system',
            trigger: 'signal',
            chatId,
            payload: message,
            createdAt: new Date().toISOString(),
          };
          await router.route(systemMessage);
        };
        httpApiServer.setPushHandler(async (chatId: string, message: string) => {
          await routeSignal('http-push', chatId, message);
        });
        // Issue #4913: creation-time runtime declarations on the programmatic
        // entry go through the same pool path as /agent use — the admin slash
        // command and the REST/CLI entry share one authorization surface (the
        // loopback API token) and one persistence store.
        httpApiServer.setRuntimeProfileDeclarer((chatId, runtime, actorId, options) => {
          const declaration = parseRuntimeProfileDeclaration(runtime);
          if (!declaration) {
            return { ok: false, error: 'runtime must declare harness/model/reasoningEffort' };
          }
          const result = agentPool.declareChatRuntimeProfile(chatId, declaration, actorId, options);
          return result.ok
            ? { ok: true, active: result.active }
            : { ok: false, error: result.error };
        });
        // #5411: a consumed private input resumes the waiting task by itself,
        // through the same signal routing as /api/push. The payload carries
        // only ids/outcome — never the private value.
        // T-083 R5 (#5254): install on EVERY channel exposing the hook — see
        // installPrivateWorkflowNotifiers below.
        installPrivateWorkflowNotifiers(channelManager.getAll(), (chatId, message) =>
          routeSignal('private-input', chatId, message)
        );
      }

      // Issue #4279: wire REST /api/upload-file to the channel's uploadFile
      // capability (REST parity with the REST API method).
      httpApiServer.setUploadFileHandler((chatId, filePath, threadId) =>
        service.uploadFile(chatId, filePath, threadId)
      );

      // Issue #5788 ②: wire GET /api/pending-deliveries to whichever channel
      // keeps a "completed, pending delivery" ledger (today: WeChat). A channel
      // without one answers `undefined` → 404, never "nothing pending".
      httpApiServer.setPendingDeliveriesProvider((channelId, peer) => {
        const channel = service.getChannel(channelId);
        return channel?.listPendingDeliveries ? channel.listPendingDeliveries(peer) : undefined;
      });

      // Issue #4279: wire REST /api/send-message to the channel's sendMessage
      // capability (REST parity with the REST API method).
      httpApiServer.setSendMessageHandler((chatId, text, threadId, mentions) =>
        service.sendMessage(chatId, text, threadId, mentions)
      );

      // Issue #4279: wire REST /api/send-card to the channel's sendCard
      // capability (REST parity with the REST API method).
      httpApiServer.setPrivateWorkflowHandler(async (request) => {
        const { FeishuChannel } = await import('./channels/feishu-channel.js');
        const channel = service.getChannelManager().resolveChannelForChatId(request.chatId);
        if (!(channel instanceof FeishuChannel)) {
          throw new Error('Private workflows require Feishu');
        }
        return channel.requestPrivateWorkflow(request);
      });
      // Issue #5549: REST face of the standalone subtask entry (same entry the CLI uses).
      httpApiServer.setAgentTaskEntry(agentTaskEntry);

      // #5591 G1: REST entry for the ask half of a task question. The body's
      // identity is only a claim — the host binds it to the live Goal turn of
      // that chat/actor/Project before any card is raised; answers never
      // travel through REST (verified Feishu card callback only).
      httpApiServer.setTaskQuestionHandler(createTaskQuestionHostHandlers({
        goalExecution,
        resolveChannel: (chatId) => {
          const channel = channelManager.resolveChannelForChatId(chatId);
          return typeof (channel as { requestTaskQuestion?: unknown } | undefined)?.requestTaskQuestion === 'function'
            ? channel as unknown as { requestTaskQuestion(question: TaskQuestion): Promise<TaskQuestionRecord> }
            : undefined;
        },
      }));

      httpApiServer.setSendCardHandler((chatId, card, threadId, description) =>
        service.sendCard(chatId, card, threadId, description)
      );

      // Issue #4279: wire REST /api/send-interactive to the channel's
      // sendInteractive capability (builds+sends card, registers action prompts).
      httpApiServer.setSendInteractiveHandler((chatId, params) =>
        service.sendInteractive(chatId, params)
      );

      // Issue #4279: wire REST GET /api/temp-chats to the channel's
      // listTempChats capability (REST parity with the REST API method).
      httpApiServer.setListTempChatsHandler(() => service.listTempChats());

      // Issue #5603: wire REST GET /api/history/query to the shared read-only
      // history backend (same module as `disclaude history query`).
      httpApiServer.setHistoryQueryHandler((options) => queryChatHistory(options));

      // Issue #5763: wire REST GET /api/schedule/occurrences to the scheduler's
      // read-only occurrence ledger (task ID + original instant → recorded or
      // derived status). Read-only: nothing is re-executed or re-notified.
      httpApiServer.setOccurrenceQueryHandler(({ taskId, at }) => Promise.resolve(service.getScheduler()?.getOccurrence(taskId, at)));

      // T-089 rework (#5197, review 6677596913): wire the on-demand research
      // doc comment watch session. Constructing the host is inert — no monitor
      // and no timer exist until `disclaude research watch start` (or a direct
      // POST /api/research/watch/start) begins a session; when nobody watches,
      // the resident cost is one dormant object and five routes.
      researchCommentWatch = new ResearchCommentWatchService({
        watchDir: path.join(workspaceDir, '.disclaude', 'research-doc-watch'),
        deliver: createResearchCommentDelivery(() => service.getInputMessageRouter()),
      });
      httpApiServer.setResearchWatchController(researchCommentWatch);

      // Issue #4279: wire REST /api/upload-image to the channel's uploadImage
      // capability (REST parity with the REST API method).
      // T-083 R3 (#5254): forward the optional chat attribution so the upload
      // dispatches to the OWNING channel's credentials.
      httpApiServer.setUploadImageHandler((filePath, chatId) => service.uploadImage(filePath, chatId));

      // Issue #4281: wire REST /api/mark-chat-responded to the channel's
      // markChatResponded capability (temp-chat lifecycle; REST parity with
      // the REST API method).
      httpApiServer.setMarkChatRespondedHandler((chatId, response) =>
        service.markChatResponded(chatId, response)
      );

      // Issue #5504: wire REST /api/self-sent/:messageId to the shared
      // message-logger self-sent registry so session-side tools can suppress
      // echoes of their own user-identity sends.
      httpApiServer.setSelfSentRegistrar((messageId, channelName) => messageLogger.registerSelfSent(messageId, channelName));

    }

    // Issue #5775: the startup order is the lifecycle constraint. Everything
    // that can start an agent (channels) and every deferred callback source
    // (scheduler) only starts after the listening server published its real REST
    // address and this service's matching authorization — `BaseAgent.createSdkOptions()`
    // → `buildSdkEnv()` snapshots process.env once per SDK query, so a query
    // started earlier keeps an incomplete environment for its whole lifetime
    // (explicit deliveries fail before any request while auto replies still go
    // out). runStartupSequence() names the order so a test can pin it with
    // controlled stand-ins.
    await runStartupSequence({
      publishRest: async () => {
        if (options.apiPort === undefined) {
          return;
        }
        const server = httpApiServer;
        if (!server) {
          throw new Error('Internal HTTP API server was not created (#5775)');
        }
          await server.start();
          const address = server.getAddress();
          const actualPort = address?.port ?? options.apiPort;
          const baseUrl = `http://127.0.0.1:${actualPort}`;
          // Keep in-process managed clients on the address actually bound by the
          // server. A configured port of 0 is not a usable client address.
          publishChannelApiEnvironment(baseUrl, options.apiToken);
          console.log(`HTTP API server started on ${baseUrl}`);
    
          // Issue #4031: Subscribe InternalEventBus to HttpApiServer SSE broadcast.
          // When a topic group message arrives in Feishu, the event bus carries the
          // TopicGroupMessageEvent. Here we bridge it to the SSE stream so local
          // apps connected to GET /api/topic-stream receive real-time notifications.
          const unsubTopic = eventBus.on('feishu.topic.message', (evt) => {
            httpApiServer?.broadcastTopicEvent(evt);
          });
    
          // Clean up subscription on process shutdown to avoid dangling handlers
          const shutdownHttpApi = async (): Promise<void> => {
            unsubTopic();
            await httpApiServer?.stop();
          };
          process.on('SIGTERM', () => void shutdownHttpApi());
          process.on('SIGINT', () => void shutdownHttpApi());
      },
      assertPublished: () => {
        if (options.apiPort !== undefined) {
          assertChannelApiEnvironmentPublished(options.apiToken);
        }
      },
      startChannels: async () => {
        // Start all registered channels via ChannelLifecycleManager (Issue #1594 Phase 2)
        await wechatRuntime?.start();
        try {
          await lifecycleManager.startAll();
        } catch (error) {
          if (!wechatRuntime) {
            throw error;
          }
          logger.warn('No connected channel; WeChat registration remains available');
        }
        // #5591 G1: task questions reach Feishu cards through host ports bound to
        // the Goal service (no injected model tool). Channels have finished
        // doStart (its stale-card drain) above, so the ports attach once here;
        // the channel's own stop path drains them again.
        const taskQuestionAttached = attachTaskQuestionHost(channelManager.getAll(), createTaskQuestionHostPorts({
          store: new TaskQuestionStore(path.join(channelSetupContext.goalStore.directory, 'task-questions')),
          goalExecution,
        }));
        logger.info({ taskQuestionAttached }, 'Task question host ports attached to Feishu channels');

        // #5519: autostart can outrun DNS (launchd boots before the network
        // stack answers). startAll() is deliberately non-blocking, so wait —
        // bounded, cancellable, observable — for DNS and the first real Feishu
        // handshake before the startup sequence reports the channel available.
        // After the bound the wait gives up and the channel is reported with its
        // real state; the connection manager keeps retrying in the background,
        // so the connection still completes once the network recovers.
        const feishuStartupChannel = channelManager.get('feishu') as
          | { status?: string; getConnectionHealth?: () => { state: string; healthy: boolean } }
          | undefined;
        if (feishuStartupChannel?.status === 'running' && feishuStartupChannel.getConnectionHealth) {
          const readiness = await waitForStartupReadiness({
            host: 'open.feishu.cn',
            signal: startupReadinessAbort.signal,
            isConnectionReady: () => feishuStartupChannel.getConnectionHealth?.().healthy === true,
          });
          if (!readiness.ready) {
            logger.warn(
              {
                dnsReady: readiness.dnsReady,
                attempts: readiness.attempts,
                lastErrorCode: readiness.lastErrorCode,
                connectionState: feishuStartupChannel.getConnectionHealth().state,
              },
              'Feishu connection not ready within the startup bound; reporting unavailable and letting background retries finish it (#5519)'
            );
          }
        }
    
        // Channels are ready: report prior-process interruptions even if the
        // user sends no further message. Failed delivery stays pending for that
        // session's next available path; startup never replays model inputs.
        await turnRecovery.deliverPendingNotifications(
          async (chatId, content, threadRootId) => {
            const channel = channelManager.resolveChannelForChatId(chatId);
            if (!channel) {
              throw new Error('No available channel for interrupted request');
            }
            return await channel.sendMessage({
              chatId,
              type: 'text',
              text: content,
              threadId: threadRootId,
              threadRootId,
            });
          },
          { timeoutMs: 3_000 }
        );
    
        // Log startup info
        for (const { type, config } of channelEntries) {
          if (type === 'wechat') {
            continue;
          } // Registration is available even with no accounts.
          const channel = service.getChannel(String(config.id ?? type));
          if (channel?.status !== 'running') {
            logger.warn(
              { type, channelId: channel?.id, status: channel?.status },
              'Channel unavailable; other channels continue serving'
            );
            continue;
          }
          // #5519: only a channel with a live connection is reported as
          // available; a still-waiting Feishu channel reports its real state.
          const connectionHealth = (
            channel as { getConnectionHealth?: () => { state: string; healthy: boolean } }
          ).getConnectionHealth?.();
          if (connectionHealth && !connectionHealth.healthy) {
            logger.warn(
              { type, channelId: channel.id, connectionState: connectionHealth.state },
              'Channel started but its connection is not ready; messages queue until it connects (#5519)'
            );
            continue;
          }
          logger.info({ type }, `${type.charAt(0).toUpperCase() + type.slice(1)} Channel started`);
          if (type === 'rest') {
            const restConf = config as { port: number; host: string };
            console.log(`REST Channel started on http://${restConf.host}:${restConf.port}`);
          }
        }
    
        logger.info(
          { channels: channelManager.getStatusInfo() },
          'disclaude service started successfully'
        );
        if (restEntry) {
          const restConf = restEntry.config as { port: number; host: string };
          console.log(`disclaude service started on http://${restConf.host}:${restConf.port}`);
        } else {
          console.log(
            `disclaude service started (${
              service
                .getChannels()
                .map((channel) => channel.id)
                .join(', ') || 'no channels'
            })`
          );
        }
      },
      startScheduler: async () => {
        // Cron callbacks may spawn channel CLI immediately. Never enable them
        // before the listening server's real (possibly dynamic) address exists
        // (#4870) — and after channels are up so a first callback can deliver.
        await service.startDeferredScheduler();
      },
    });
  } catch (error) {
    await wechatRuntime?.stop().catch(() => {});
    await httpApiServer?.stop().catch(() => {});
    await service.stop().catch(() => {});
    logger.error({ err: error }, 'Failed to start disclaude service');
    console.error(
      'Failed to start disclaude service:',
      error instanceof Error ? error.message : String(error)
    );
    processLock?.release();
    process.exit(1);
  }
}

// ============================================================================
// Port Availability Check (Issue #3417)
// ============================================================================

/**
 * Options for waitForPortAvailable.
 */
interface PortCheckOptions {
  /** Maximum number of retries (default: 10) */
  maxRetries?: number;
  /** Delay between retries in ms (default: 1000) */
  intervalMs?: number;
}

/**
 * Check if a TCP port is available (not in use by another process).
 *
 * Attempts to create a temporary connection to the port. If the connection
 * is refused, the port is available. If it succeeds, something is listening.
 *
 * @returns `true` if port is available, `false` if still in use after all retries
 */
export async function waitForPortAvailable(
  port: number,
  host: string,
  options: PortCheckOptions = {}
): Promise<boolean> {
  const { maxRetries = 10, intervalMs = 1000 } = options;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const available = await isPortAvailable(port, host);
    if (available) {
      if (attempt > 0) {
        logger.info({ port, host, attempts: attempt }, 'Port is now available');
      }
      return true;
    }

    if (attempt < maxRetries) {
      logger.info(
        { port, host, attempt: attempt + 1, maxRetries },
        'Port is in use, waiting for old process to release...'
      );
      await sleep(intervalMs);
    }
  }

  return false;
}

/**
 * Check if a specific port is available on the given host.
 *
 * Uses a temporary net.Server to test if the port can be bound.
 * If binding succeeds, the port is available (server is immediately closed).
 * If binding fails with EADDRINUSE, the port is occupied.
 */
export function isPortAvailable(port: number, host: string): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EADDRINUSE' || err.code === 'EACCES') {
        resolve(false);
      } else {
        // Unexpected error — treat as available to avoid blocking startup
        logger.warn({ err, port, host }, 'Unexpected error checking port availability');
        resolve(true);
      }
    });
    server.once('listening', () => {
      server.close(() => resolve(true));
    });
    server.listen(port, host);
  });
}

/**
 * Simple sleep utility.
 */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ============================================================================
// Config Resolution Utilities
// ============================================================================

/**
 * Resolved channel configuration entry.
 * Each entry maps a channel type to its resolved config.
 */
interface ResolvedChannelConfig {
  type: string;
  config: Record<string, unknown>;
}

/**
 * Resolve channel configurations from the loaded config.
 *
 * Handles the current mixed config structure where:
 * - Named channel declarations live under `channels.<name>` with a `type`
 *   marker (`type: feishu` is the first supported type, #5254 rework)
 * - REST config lives under `channels.rest`
 * - Feishu config lives under top-level `feishu.appId/appSecret`
 *
 * LIMITATION: Legacy type sections still require per-type knowledge here.
 * Named declarations flow through the shared declaration layer
 * (`@disclaude/core` `resolveChannelDeclarations`) so future types — and a
 * future dynamic (non-YAML) declaration source — plug in without changing
 * this function's shape.
 *
 * WeChat uses credentials saved by `disclaude wechat login`, never a YAML token.
 *
 * Issue #1594 Phase 3: Centralizes config resolution so cli.ts can iterate
 * over results without hard-coded channel type checks.
 *
 * @param rawConfig - The raw config object
 * @param config - The Config singleton for accessing top-level getters
 * @returns Array of resolved channel configs
 */
export function resolveChannelConfigs(
  rawConfig: DisclaudeConfigWithChannels,
  config: typeof Config
): ResolvedChannelConfig[] {
  const entries: ResolvedChannelConfig[] = [];
  const errors = channelCredentialErrors(rawConfig);
  if (errors.length) {
    throw new Error(errors.join('; '));
  }

  // REST channel: configured under channels.rest
  const restChannelConfig = rawConfig.channels?.rest as
    | {
        port?: number;
        host?: string;
        fileStorageDir?: string;
        authToken?: string;
      }
    | undefined;
  if (
    rawConfig.channels?.rest?.enabled !== false &&
    restChannelConfig?.port &&
    restChannelConfig?.host &&
    restChannelConfig?.fileStorageDir
  ) {
    entries.push({
      type: 'rest',
      config: {
        port: restChannelConfig.port,
        host: restChannelConfig.host,
        fileStorageDir: restChannelConfig.fileStorageDir,
        ...(restChannelConfig.authToken !== undefined
          ? { authToken: resolveChannelCredential(rawConfig, 'rest', 'authToken') }
          : {}),
      },
    });
  }

  // Named channel declarations (`channels.<name>: { type: … }`). Feishu is
  // the first type instantiable as several named channels; every other type
  // fails explicitly so a typo'd type never silently drops a channel.
  const declarations = resolveChannelDeclarations(rawConfig);
  const unsupported = declarations.filter((declaration) => declaration.type !== 'feishu');
  const [unsupportedDeclaration] = unsupported;
  if (unsupportedDeclaration) {
    throw new Error(
      `channels.${unsupportedDeclaration.name}: type "${unsupportedDeclaration.type}" cannot be declared as a named channel yet; only feishu supports named channel declarations`
    );
  }

  // Feishu channel: each named declaration gets an independent channel ID
  // and credentials. The legacy single-app shape deliberately keeps its
  // original id and bare chat IDs.
  const feishuEnabled = rawConfig.channels?.feishu?.enabled !== false;
  const feishuDeclarations = declarations.filter(
    (declaration) => declaration.type === 'feishu' && declaration.config.enabled !== false
  );
  // Named declarations register independently of the legacy `channels.feishu.enabled`
  // switch: turning OFF the legacy single app (e.g. migrating to named multi-app
  // declarations) must not silently drop the named declarations. Previously the gate
  // was `feishuEnabled && feishuDeclarations.length`, so `enabled:false` + named
  // declarations fell into the legacy else-branch and produced ZERO channels with no
  // error. Now declarations win whenever present; the legacy single-app path only runs
  // when there are no named declarations.
  if (feishuDeclarations.length) {
    const seenAppIds = new Map<string, string>();
    for (const { name, config: declaration } of feishuDeclarations) {
      const appId = resolveFeishuChannelCredential(rawConfig, name, 'appId');
      const previous = seenAppIds.get(appId);
      if (previous) {
        throw new Error(`channels.${name}.appId duplicates channel ${previous}`);
      }
      seenAppIds.set(appId, name);
      entries.push({
        type: 'feishu',
        config: {
          id: `feishu:${name}`,
          channelName: name,
          appId,
          appSecret: resolveFeishuChannelCredential(rawConfig, name, 'appSecret'),
          streamingCard:
            typeof declaration.streamingCard === 'boolean'
              ? declaration.streamingCard
              : config.FEISHU_STREAMING_CARD,
        },
      });
    }
  } else {
    const feishuAppId = feishuEnabled ? config.FEISHU_APP_ID : '';
    const feishuAppSecret = feishuEnabled ? config.FEISHU_APP_SECRET : '';
    if (feishuEnabled && rawConfig.channels?.feishu) {
      if (!feishuAppId) {
        throw new Error('channels.feishu.appId is required');
      }
      if (!feishuAppSecret) {
        throw new Error(
          'channels.feishu.appSecret is required; use an external $VARIABLE reference'
        );
      }
    }
    if (feishuEnabled && feishuAppId && feishuAppSecret) {
      entries.push({
        type: 'feishu',
        config: {
          appId: feishuAppId,
          appSecret: feishuAppSecret,
          streamingCard: config.FEISHU_STREAMING_CARD,
        },
      });
    }
  }

  const wechat = rawConfig.channels?.wechat;
  if (wechat && wechat.enabled !== false) {
    if (wechat.enabled !== undefined && typeof wechat.enabled !== 'boolean') {
      throw new Error('channels.wechat.enabled must be boolean');
    }
    const unknown = Object.keys(wechat).filter(
      (key) => !['enabled', 'stateDir', 'routeTag'].includes(key)
    );
    if (unknown.length) {
      throw new Error(
        `Unsupported channels.wechat fields: ${unknown.join(', ')}; save credentials with disclaude wechat login`
      );
    }
    const stateDir = wechat.stateDir ?? DEFAULT_WECHAT_STATE_DIR;
    if (typeof stateDir !== 'string' || !path.isAbsolute(stateDir)) {
      throw new Error('channels.wechat.stateDir must be an absolute path');
    }
    if (
      wechat.routeTag !== undefined &&
      (typeof wechat.routeTag !== 'string' || /[\r\n]/.test(wechat.routeTag))
    ) {
      throw new Error('channels.wechat.routeTag must be a single-line string');
    }
    entries.push({
      type: 'wechat',
      config: { stateDir, ...(wechat.routeTag ? { routeTag: wechat.routeTag } : {}) },
    });
  }

  // Warn on unrecognized channel config keys (Issue #1594 review P2).
  // Named declarations (any key with a `type` marker) are a recognized kind.
  const knownChannelKeys = new Set(['rest', 'feishu', 'wechat']);
  for (const [key, entry] of Object.entries(rawConfig.channels ?? {})) {
    if (!knownChannelKeys.has(key) && !isChannelDeclaration(entry)) {
      logger.warn(
        { channelKey: key },
        `Unrecognized channel config key "channels.${key}" — this channel type is not supported`
      );
    }
  }

  return entries;
}

/**
 * T-083 R5 (#5254): install the #5411 private-input wake notifier on every
 * channel exposing the hook.
 *
 * `channelManager.get('feishu')` yields only the legacy single-app instance,
 * so with named multi-app Feishu declarations the waiting sessions of every
 * named channel would never be resumed. Each FeishuChannel re-prefixes the
 * bare chat id handed to the notifier with its own route (see
 * FeishuChannel.setPrivateWorkflowNotifier), so the signal lands in the right
 * named conversation; channels without the hook (REST, WeChat) are skipped.
 * Exported for direct testing.
 */
export function installPrivateWorkflowNotifiers(
  channels: ReadonlyArray<object>,
  route: (chatId: string, message: string) => Promise<void>
): void {
  for (const channel of channels) {
    // Call through the object so the method keeps its receiver.
    const hook = channel as {
      setPrivateWorkflowNotifier?: (
        notify: (chatId: string, message: string) => Promise<void>
      ) => void;
    };
    hook.setPrivateWorkflowNotifier?.((chatId, message) => route(chatId, message));
  }
}

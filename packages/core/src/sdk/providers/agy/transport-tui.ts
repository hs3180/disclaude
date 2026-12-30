/**
 * agy TUI transport (Issue #5807, stage 2/3).
 *
 * Drives the real local `agy` interactive TUI through a pty, mirroring
 * Magpie's community `agy-tui` plugin: agy starts in an isolated per-account
 * HOME, the prompt and attachment paths are pasted into its input box, Enter
 * submits, replies are streamed from agy's conversation SQLite store and read
 * finally from `transcript_full.jsonl`. agy approval prompts and
 * `ask_question` prompts are bridged to Feishu cards through
 * `onUserInput`; without an input surface the transport fails closed (deny or
 * fail the turn) and never waits forever.
 *
 * Host tools are exposed through disclaude's stdio MCP bridge (`mcp-bridge`)
 * under the `tools` server (agy sees `mcp_tools_<name>`).
 *
 * No real `agy` binary exists on the development host: argv/pty/screen
 * fidelity is tested against fake executables and fixtures, never verified
 * against Google's TUI here.
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { agyChildEnv, ensureAgyHome } from '../../../harness/agy.js';
import type { PermissionMode, UserInput } from '../../types.js';
import type { ToolDefinition } from '../../tools.js';
import {
  validateAgentInputAnswers,
  type AgentInputAnswers,
  type AgentInputContext,
  type AgentInputParams,
  type AgentInputQuestion,
  type AgentInputRequest,
} from '../../user-input.js';
import {
  AnsiScreen,
  analyzeScreen,
  choicesOf,
  isScreenAtRest,
  promptKind,
  type ApprovalPrompt,
  type ScreenChoice,
  type ScreenQuestion,
  type ScreenState,
} from './screen.js';
import {
  askQuestionsOfTranscript,
  finalOf,
  transcriptLineCount,
  transcriptPath,
  transcriptRows,
  toolCallsOfRow,
  toolIdentity,
  toolBatchOf,
} from './transcript.js';
import {
  callsAfter,
  conversationStoreExists,
  conversationWorkspace,
  lastStep,
  listConversationIds,
  liveReply,
  modelStepStatus,
  type UsageCursor,
} from './live.js';
import {
  cleanupAttachments,
  prepareAgyPrompt,
  PromptTooLargeError,
  AGY_MAX_PATHS_PER_PASTE,
  type PreparedPrompt,
} from './prompt.js';
import {
  attachmentPaste,
  attachedCount,
  declinedNote,
  optionFor,
  textPastes,
  agyTuiArgs,
  agyTuiSettings,
} from './tui-input.js';
import { ptyAvailable, spawnPty, type PtyProcess } from './pty.js';
import {
  eligibilityFailure,
  hasQuotaSignal,
  logQuotaFailure,
  noticeFailure,
  retryAbortFailure,
  retryQuotaFailure,
  screenTail,
  type AgyFailure,
} from './notices.js';
import { totalsOf, type UsageTotals } from './usage.js';
import {
  createSessionHome,
  startHostToolBridge,
  writeSessionMcpConfig,
  type BridgeToolEvent,
  type HostToolBridge,
} from './mcp-bridge.js';
import { MCP_SERVER, LEGACY_MCP_SERVERS, bareToolName } from './tool-names.js';
import { cloakUser, defuseSlashCommands } from './cloak.js';

export const TUI_START_MS = 90_000;
export const TUI_SUBMIT_MS = 60_000;
export const TUI_PASTE_SETTLE_MS = 300;
export const TUI_KEY_MS = 5_000;
export const TUI_IDLE_MS = 5_000;
export const TUI_STILL_MS = 10_000;
export const TUI_LIVE_POLL_MS = 100;
export const TUI_DEFAULT_TIMEOUT_MS = 15 * 60_000;
export const TUI_STREAM_IDLE_TIMEOUT_MS = 4 * 60_000;
export const TUI_CARD_TIMEOUT_MS = 15 * 60_000;
export const TUI_MAX_SPARES = 3;
export const TUI_SPARE_TTL_MS = 10 * 60_000;
const ELIGIBILITY_KEPT_MS = 8_000;
const PASTE_LINES = AGY_MAX_PATHS_PER_PASTE;

/** Unified event stream from the TUI transport (mapped to AgentMessage by provider). */
export type AgyTuiEvent =
  | { type: 'partial'; text: string; thinking: string }
  | {
      type: 'tool_use';
      id: string;
      name: string;
      input?: Record<string, unknown>;
      agyName?: string;
      native?: boolean;
    }
  | { type: 'tool_progress'; id: string; name: string; progress?: unknown }
  | {
      type: 'tool_result';
      id: string;
      name: string;
      output?: unknown;
      text?: string;
      isError?: boolean;
    }
  | { type: 'status'; message: string };

export interface AgyTuiTurnResult {
  outcome: 'success' | 'failed' | 'canceled';
  text: string;
  failure?: AgyFailure;
  conversationId?: string;
  lastStep?: number;
  transcriptLines?: number;
  usageTotals?: UsageTotals;
  usageCursor?: UsageCursor | null;
  /** Turn ended through the screen-untrusted (stuck busy) fallback. */
  drifted?: boolean;
  /** Whether the screen was trusted as the turn ended. */
  screenTrusted?: boolean;
  durationMs: number;
  declined?: string[];
}

export interface AgyTuiTurnOptions {
  binary: string;
  /** Isolated per-account agy HOME (token + conversations live here). */
  accountHome: string;
  cwd: string;
  prompt: UserInput | string;
  model?: string;
  /** Existing conversation to continue; null/undefined starts a fresh one. */
  conversationId?: string | null;
  tools?: readonly ToolDefinition[];
  env?: Record<string, string | undefined>;
  mode?: 'auto' | 'default';
  permissionMode?: PermissionMode;
  approvalPolicy?: 'ask' | 'allow' | 'deny';
  timeoutMs?: number;
  idleTimeoutMs?: number;
  turnStallMs?: number;
  idleMs?: number;
  pollMs?: number;
  submitTimeoutMs?: number;
  startTimeoutMs?: number;
  cardTimeoutMs?: number;
  eligibilityKeptMs?: number;
  signal?: AbortSignal;
  onUserInput?: (
    request: AgentInputRequest,
    context: AgentInputContext | undefined
  ) => Promise<void>;
  inputContext?: AgentInputContext;
  sessionKey?: string;
  turnId?: string;
  onEvent?: (event: AgyTuiEvent) => void;
  onActivity?: (type: string) => void;
  continuationContext?: string;
  replayHistory?: string;
  slashCommands?: readonly string[];
  sparePool?: AgyTuiSparePool;
  spareKey?: string;
  /** Test seam: override the `agy --help` probe / include-default flag. */
  helpText?: string;
  includeDefaultCustomizations?: boolean;
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

function failureOf(
  status: number,
  kind: string,
  message: string,
  extra: Partial<AgyFailure> = {}
): AgyFailure {
  return { status, kind, message, ...extra };
}

const CANCELED_FAILURE = (): AgyFailure => failureOf(499, 'interrupted', 'agy turn canceled');

class TurnAbort extends Error {
  constructor(readonly failure: AgyFailure) {
    super(failure.message);
    this.name = 'TurnAbort';
  }
}

const delay = (ms: number): Promise<void> =>
  new Promise((resolveDelay) => setTimeout(resolveDelay, Math.max(0, ms)));

function normalizeWorkspace(value: string | null): string | null {
  if (!value) {
    return null;
  }
  let text = value;
  if (/^file:\/\//i.test(text)) {
    try {
      text = fileURLToPath(text);
    } catch {
      return null;
    }
  }
  try {
    return resolve(text);
  } catch {
    return null;
  }
}

function sameWorkspace(uri: string | null, cwd: string): boolean {
  const ws = normalizeWorkspace(uri);
  if (!ws) {
    return false;
  }
  return ws === resolve(cwd);
}

/** Read online-visible workspace path at the time a conversation appears. */
function isHostToolName(name: string): boolean {
  const bare = bareToolName(name);
  if (name.startsWith(`mcp_${MCP_SERVER}_`) || bare.startsWith(`mcp_${MCP_SERVER}_`)) {
    return true;
  }
  for (const legacy of LEGACY_MCP_SERVERS) {
    if (name.startsWith(`mcp_${legacy}_`) || bare.startsWith(`mcp_${legacy}_`)) {
      return true;
    }
  }
  return false;
}

/** Write onboarding-complete flags so agy does not show first-run screens. */
export function settleAgyOnboarding(accountHome: string): void {
  const file = join(accountHome, '.gemini', 'antigravity-cli', 'cache', 'onboarding.json');
  let state: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      state = parsed as Record<string, unknown>;
    }
  } catch {
    /* absent or corrupt: rewrite */
  }
  if (state.consumerOnboardingComplete === true && state.onboardingComplete === true) {
    return;
  }
  const next = { ...state, consumerOnboardingComplete: true, onboardingComplete: true };
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(next, null, 2), { mode: 0o600 });
    renameSync(tmp, file);
  } catch {
    /* best effort */
  }
}

const helpCache = new Map<string, string>();

/** Probe `agy --help` once per binary (bounded), used for flag detection. */
export function probeAgyHelp(
  binary: string,
  env: Record<string, string | undefined>
): Promise<string> {
  const cached = helpCache.get(binary);
  if (cached !== undefined) {
    return Promise.resolve(cached);
  }
  return new Promise((resolveHelp) => {
    let done = false;
    const finish = (text: string): void => {
      if (done) {
        return;
      }
      done = true;
      helpCache.set(binary, text);
      resolveHelp(text);
    };
    try {
      execFile(
        binary,
        ['--help'],
        { env: env as NodeJS.ProcessEnv, timeout: 10_000, maxBuffer: 256 * 1024 },
        (_error, stdout, stderr) => {
          finish(`${stdout ?? ''}\n${stderr ?? ''}`.slice(0, 128 * 1024));
        }
      );
    } catch {
      finish('');
    }
  });
}

/** Test seam to clear the cached `--help` output. */
export function clearAgyHelpCache(): void {
  helpCache.clear();
}

interface LogMark {
  files: Map<string, number>;
}

function agyLogDir(accountHome: string): string {
  return join(accountHome, '.gemini', 'antigravity-cli', 'log');
}

/** Snapshot agy log file sizes before a turn so only new bytes are read. */
export function agyLogMarks(accountHome: string): LogMark {
  const files = new Map<string, number>();
  try {
    for (const name of readdirSync(agyLogDir(accountHome))) {
      try {
        files.set(name, statSync(join(agyLogDir(accountHome), name)).size);
      } catch {
        /* ignore */
      }
    }
  } catch {
    /* no log dir yet */
  }
  return { files };
}

/** Text appended to agy's logs since `marks` (bounded, newest files first). */
export function readAgyLogSince(accountHome: string, marks: LogMark, maxBytes = 64 * 1024): string {
  const dir = agyLogDir(accountHome);
  const additions: string[] = [];
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {
    return '';
  }
  for (const name of names) {
    const file = join(dir, name);
    let stat;
    try {
      stat = statSync(file);
    } catch {
      continue;
    }
    if (!stat.isFile()) {
      continue;
    }
    const from = marks.files.get(name) ?? 0;
    if (stat.size <= from) {
      continue;
    }
    const length = Math.min(stat.size - from, maxBytes);
    const start = Math.max(from, stat.size - length);
    let fd: number | undefined;
    try {
      fd = openSync(file, 'r');
      const buffer = Buffer.alloc(length);
      const read = readSync(fd, buffer, 0, length, start);
      additions.push(buffer.subarray(0, read).toString('utf8'));
    } catch {
      /* ignore unreadable log */
    } finally {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {
          /* ignore */
        }
      }
    }
  }
  return additions.join('\n').slice(-maxBytes);
}

function transcriptSignature(accountHome: string, id: string | null): string {
  if (!id) {
    return '';
  }
  try {
    const stat = statSync(transcriptPath(accountHome, id));
    return `${stat.size}:${Math.trunc(stat.mtimeMs)}`;
  } catch {
    return '';
  }
}

// ---------------------------------------------------------------------------
// Host tool bridge event mapping
// ---------------------------------------------------------------------------

function mapBridgeEvent(event: BridgeToolEvent): AgyTuiEvent {
  if (event.type === 'tool_use') {
    return {
      type: 'tool_use',
      id: event.id,
      name: event.name,
      input: event.input,
      ...(event.agyName ? { agyName: event.agyName } : {}),
      native: false,
    };
  }
  if (event.type === 'tool_progress') {
    return { type: 'tool_progress', id: event.id, name: event.name, progress: event.progress };
  }
  return {
    type: 'tool_result',
    id: event.id,
    name: event.name,
    output: event.output,
    ...(event.text !== undefined ? { text: event.text } : {}),
    ...(event.isError !== undefined ? { isError: event.isError } : {}),
  };
}

// ---------------------------------------------------------------------------
// One agy TUI process (pty + isolated session HOME + MCP bridge)
// ---------------------------------------------------------------------------

interface AgyTuiProcessInit {
  accountHome: string;
  cwd: string;
  conversationId: string | null;
  sessionHome: string;
  turnDir?: string;
  bridge?: HostToolBridge;
  proc: PtyProcess;
  ansi: AnsiScreen;
}

type ExitInfo = { code: number | null; signal: NodeJS.Signals | null; error?: Error };

export class AgyTuiProcess {
  readonly accountHome: string;
  readonly cwd: string;
  readonly conversationId: string | null;
  readonly sessionHome: string;
  readonly turnDir?: string;
  readonly bridge?: HostToolBridge;
  readonly proc: PtyProcess;
  private readonly ansi: AnsiScreen;
  private exitedFlag = false;
  private exitInfo: ExitInfo = { code: null, signal: null };
  private closing = false;
  private cleaned = false;
  /** Per-turn consumer of host-tool bridge events. */
  onToolEvent?: (event: AgyTuiEvent) => void;

  private constructor(init: AgyTuiProcessInit, exit: ExitInfo) {
    this.accountHome = init.accountHome;
    this.cwd = init.cwd;
    this.conversationId = init.conversationId;
    this.sessionHome = init.sessionHome;
    this.turnDir = init.turnDir;
    this.bridge = init.bridge;
    this.proc = init.proc;
    this.ansi = init.ansi;
    this.exitInfo = exit;
    this.exitedFlag = Boolean(exit.error) || exit.code !== null;
  }

  static async launch(options: {
    binary: string;
    accountHome: string;
    cwd: string;
    env: Record<string, string | undefined>;
    model?: string;
    mode?: 'auto' | 'default';
    tools?: readonly ToolDefinition[];
    conversationId?: string | null;
    inputContext?: AgentInputContext;
    signal?: AbortSignal;
    helpText?: string;
    includeDefaultCustomizations?: boolean;
  }): Promise<AgyTuiProcess> {
    const { accountHome } = options;
    ensureAgyHome(accountHome);
    settleAgyOnboarding(accountHome);
    const tools = options.tools ?? [];
    const conversationId = options.conversationId ?? null;
    let bridge: HostToolBridge | undefined;
    let turnDir: string | undefined;
    let sessionHome = accountHome;
    const instRef: { current?: AgyTuiProcess } = {};
    if (tools.length) {
      bridge = await startHostToolBridge({
        tools,
        home: accountHome,
        signal: options.signal,
        inputContext: options.inputContext,
        onEvent: (event) => {
          instRef.current?.onToolEvent?.(mapBridgeEvent(event));
        },
      });
      turnDir = join(
        accountHome,
        '.disclaude-agy',
        'turns',
        `turn-${randomBytes(4).toString('hex')}`
      );
      sessionHome = createSessionHome(accountHome, join(turnDir, 'home'));
      writeSessionMcpConfig(sessionHome, bridge.mcpConfig);
    }
    const help =
      options.helpText ??
      (await probeAgyHelp(options.binary, agyChildEnv(options.env, sessionHome)));
    const settings = agyTuiSettings({ cwd: options.cwd, allowTools: tools.length > 0 });
    const args = agyTuiArgs({
      settings,
      model: options.model,
      mode: options.mode ?? 'auto',
      conversationId: conversationId ?? undefined,
      includeDefaultCustomizations:
        options.includeDefaultCustomizations ?? help.includes('--include-default-customizations'),
    });
    const env = agyChildEnv(options.env, sessionHome);
    if (
      !Object.keys(options.env).some((key) => key.toUpperCase() === 'AGY_CLI_AUTO_COMPACT_OVERRIDE')
    ) {
      env.AGY_CLI_AUTO_COMPACT_OVERRIDE = '100%';
    }
    const ansi = new AnsiScreen(60, 240);
    const exit: ExitInfo = { code: null, signal: null };
    let proc: PtyProcess;
    try {
      proc = spawnPty({
        binary: options.binary,
        args,
        cwd: options.cwd,
        env,
        cols: 240,
        rows: 60,
        onData: (data) => {
          ansi.feed(data.toString('utf8'));
        },
        onExit: (info) => {
          exit.code = info.code;
          exit.signal = info.signal;
          if (info.error) {
            exit.error = info.error;
          }
          instRef.current?.markExit(info);
        },
      });
    } catch (error) {
      await bridge?.close().catch(() => undefined);
      if (turnDir) {
        rmSync(turnDir, { recursive: true, force: true });
      }
      throw error;
    }
    const created = new AgyTuiProcess(
      {
        accountHome,
        cwd: options.cwd,
        conversationId,
        sessionHome,
        ...(turnDir ? { turnDir } : {}),
        ...(bridge ? { bridge } : {}),
        proc,
        ansi,
      },
      exit
    );
    instRef.current = created;
    return created;
  }

  get live(): boolean {
    return !this.exitedFlag && !this.closing && !this.proc.exited;
  }

  get exited(): boolean {
    return this.exitedFlag || this.proc.exited;
  }

  get exit(): ExitInfo {
    return this.exitInfo;
  }

  screenText(): string {
    return this.ansi.snapshot();
  }

  write(data: string): void {
    if (this.live) {
      this.proc.write(data);
    }
  }

  private markExit(info: ExitInfo): void {
    this.exitedFlag = true;
    this.exitInfo = { ...this.exitInfo, ...info };
    void this.disposeResources();
  }

  private async disposeResources(): Promise<void> {
    if (this.cleaned) {
      return;
    }
    this.cleaned = true;
    try {
      await this.bridge?.close();
    } catch {
      /* ignore */
    }
    if (this.turnDir) {
      try {
        rmSync(this.turnDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  }

  /** Terminate the process and release its bridge/turn directory. */
  async close(): Promise<void> {
    if (this.closing && this.cleaned) {
      return;
    }
    this.closing = true;
    if (!this.exitedFlag) {
      try {
        this.proc.kill('SIGTERM');
      } catch {
        /* ignore */
      }
      await Promise.race([this.proc.exitPromise.catch(() => undefined), delay(1_500)]);
      if (!this.exitedFlag && !this.proc.exited) {
        try {
          this.proc.kill('SIGKILL');
        } catch {
          /* ignore */
        }
        await Promise.race([this.proc.exitPromise.catch(() => undefined), delay(500)]);
      }
    }
    this.exitedFlag = true;
    await this.disposeResources();
  }
}

// ---------------------------------------------------------------------------
// Spare pool (pre-started terminals, max 3 / 10 min)
// ---------------------------------------------------------------------------

export interface AgyTuiSpareKeyInput {
  binary: string;
  accountHome: string;
  cwd: string;
  model?: string;
  mode?: 'auto' | 'default';
  tools?: readonly ToolDefinition[];
  conversationId?: string | null;
}

/** Stable key for reusing an idle agy terminal (conversation-bound or fresh). */
export function agyTuiSpareKey(input: AgyTuiSpareKeyInput): string {
  const tools = (input.tools ?? []).map((tool) => [tool.name, tool.inputSchema]);
  return createHash('sha256')
    .update(
      JSON.stringify([
        input.binary,
        input.accountHome,
        input.cwd,
        input.model ?? '',
        input.mode ?? 'auto',
        tools,
        input.conversationId ?? null,
      ])
    )
    .digest('hex');
}

export class AgyTuiSparePool {
  private entries: Array<{ key: string; proc: AgyTuiProcess; timer: NodeJS.Timeout }> = [];

  constructor(
    readonly max: number = TUI_MAX_SPARES,
    readonly ttlMs: number = TUI_SPARE_TTL_MS
  ) {}

  private prune(): void {
    const live: typeof this.entries = [];
    for (const entry of this.entries) {
      if (entry.proc.live) {
        live.push(entry);
      } else {
        clearTimeout(entry.timer);
        void entry.proc.close();
      }
    }
    this.entries = live;
  }

  get size(): number {
    this.prune();
    return this.entries.length;
  }

  countKey(key: string): number {
    this.prune();
    return this.entries.filter((entry) => entry.key === key).length;
  }

  /** Take an idle terminal for `key` (null when absent or dead). */
  take(key: string): AgyTuiProcess | null {
    this.prune();
    const index = this.entries.findIndex((entry) => entry.key === key);
    if (index < 0) {
      return null;
    }
    const [entry] = this.entries.splice(index, 1);
    clearTimeout(entry.timer);
    if (!entry.proc.live) {
      void entry.proc.close();
      return null;
    }
    return entry.proc;
  }

  /** Keep `proc` idle under `key`, bounded by `max` and `ttlMs`. */
  leave(key: string, proc: AgyTuiProcess): void {
    this.prune();
    if (!proc.live || this.ttlMs <= 0 || this.max <= 0 || this.entries.length >= this.max) {
      void proc.close();
      return;
    }
    const timer = setTimeout(() => {
      const index = this.entries.findIndex((entry) => entry.proc === proc);
      if (index >= 0) {
        this.entries.splice(index, 1);
        void proc.close();
      }
    }, this.ttlMs);
    timer.unref?.();
    this.entries.push({ key, proc, timer });
  }

  /** Close every idle terminal. */
  async closeAll(): Promise<void> {
    const { entries } = this;
    this.entries = [];
    await Promise.all(
      entries.map(async (entry) => {
        clearTimeout(entry.timer);
        await entry.proc.close();
      })
    );
  }
}

/** Pre-start up to `count` fresh spare terminals for a configuration. */
export async function prewarmAgySpares(
  pool: AgyTuiSparePool,
  count: number,
  options: {
    binary: string;
    accountHome: string;
    cwd: string;
    env: Record<string, string | undefined>;
    model?: string;
    mode?: 'auto' | 'default';
    tools?: readonly ToolDefinition[];
    inputContext?: AgentInputContext;
    signal?: AbortSignal;
    helpText?: string;
  }
): Promise<void> {
  const target = Math.max(0, Math.min(pool.max, Math.trunc(count)));
  const key = agyTuiSpareKey({
    binary: options.binary,
    accountHome: options.accountHome,
    cwd: options.cwd,
    model: options.model,
    mode: options.mode,
    tools: options.tools,
    conversationId: null,
  });
  while (pool.countKey(key) < target && pool.size < pool.max) {
    try {
      const proc = await AgyTuiProcess.launch({ ...options, conversationId: null });
      pool.leave(key, proc);
    } catch {
      return;
    }
  }
}

// ---------------------------------------------------------------------------
// Host input cards (approvals / ask_question / trust)
// ---------------------------------------------------------------------------

interface CardOutcome {
  ok: boolean;
  answers?: AgentInputAnswers;
  reason?: 'unavailable' | 'delivery' | 'timeout' | 'cancelled' | 'invalid';
}

const APPROVAL_ALLOW = '允许';
const APPROVAL_DENY = '拒绝';
const TRUST_YES = '信任并继续';
const TRUST_NO = '退出';

async function askCard(options: {
  onUserInput?: AgyTuiTurnOptions['onUserInput'];
  inputContext?: AgentInputContext;
  sessionKey: string;
  turnId: string;
  timeoutMs: number;
  signal?: AbortSignal;
  itemId: string;
  questions: AgentInputQuestion[];
}): Promise<CardOutcome> {
  if (!options.onUserInput || !options.inputContext) {
    return { ok: false, reason: 'unavailable' };
  }
  if (options.signal?.aborted) {
    return { ok: false, reason: 'cancelled' };
  }
  const abort = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    abort.abort('expired');
  }, options.timeoutMs);
  const onAbort = (): void => abort.abort('cancelled');
  options.signal?.addEventListener('abort', onAbort, { once: true });
  let settled = false;
  let resolveAnswers: (answers: AgentInputAnswers) => void = () => undefined;
  const answered = new Promise<AgentInputAnswers>((resolveAnswer) => {
    resolveAnswers = resolveAnswer;
  });
  const params: AgentInputParams = {
    threadId: `agy:${options.sessionKey}`,
    turnId: options.turnId,
    itemId: options.itemId,
    isBlocking: true,
    questions: options.questions,
  };
  const request: AgentInputRequest = {
    ...params,
    kind: 'rpc',
    requestId: `${options.turnId}:${options.itemId}:${randomBytes(3).toString('hex')}`,
    signal: abort.signal,
    respond: (value) =>
      new Promise<void>((resolveRespond, rejectRespond) => {
        if (settled) {
          rejectRespond(new Error('User-input request is no longer active'));
          return;
        }
        try {
          const answers = validateAgentInputAnswers(params, value);
          settled = true;
          resolveAnswers(answers);
          resolveRespond();
        } catch (error) {
          rejectRespond(error instanceof Error ? error : new Error(String(error)));
        }
      }),
  };
  try {
    try {
      await options.onUserInput(request, options.inputContext);
    } catch {
      return { ok: false, reason: 'delivery' };
    }
    const race = await Promise.race([
      answered,
      new Promise<never>((_, reject) => {
        const fail = (): void => reject(new Error(timedOut ? 'expired' : 'cancelled'));
        if (abort.signal.aborted) {
          fail();
          return;
        }
        abort.signal.addEventListener('abort', fail, { once: true });
      }),
    ]).catch((error: unknown) => error as Error);
    if (race instanceof Error) {
      return { ok: false, reason: race.message === 'expired' ? 'timeout' : 'cancelled' };
    }
    return { ok: true, answers: race };
  } finally {
    if (!settled) {
      settled = true;
    }
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', onAbort);
  }
}

function buildApprovalQuestions(prompt: ApprovalPrompt): AgentInputQuestion[] {
  const subject = (prompt.subject || 'agy 请求执行工具').slice(0, 5_500);
  return [
    {
      id: 'approval',
      header: 'agy 工具审批',
      question: `agy 请求执行工具/操作：\n${subject}\n\n是否允许？`,
      isOther: false,
      isSecret: false,
      options: [
        { label: APPROVAL_ALLOW, description: '允许 agy 执行该操作' },
        { label: APPROVAL_DENY, description: '拒绝，让 agy 继续运行并记录拒绝' },
      ],
    },
  ];
}

function buildTrustQuestions(cwd: string): AgentInputQuestion[] {
  return [
    {
      id: 'trust',
      header: 'agy 文件夹信任',
      question: `agy 询问是否信任当前文件夹的内容：${cwd}\n是否信任并继续？`,
      isOther: false,
      isSecret: false,
      options: [
        { label: TRUST_YES, description: '信任该文件夹并继续本轮' },
        { label: TRUST_NO, description: '不信任并退出 agy（本轮失败）' },
      ],
    },
  ];
}

function buildQuestionQuestions(questions: ScreenQuestion[]): AgentInputQuestion[] {
  return questions.slice(0, 30).map((question, index) => {
    const options = [...new Set(question.options.map((o) => o.trim()).filter(Boolean))]
      .slice(0, 30)
      .map((label) => ({ label: label.slice(0, 300), description: '' }));
    return {
      id: `q${index + 1}`,
      header: `Question ${index + 1}`,
      question: (question.question.trim() || `Question ${index + 1}`).slice(0, 6_000),
      isOther: true,
      isSecret: false,
      options: options.length ? options : null,
    };
  });
}

// ---------------------------------------------------------------------------
// Screen pick / wait helpers
// ---------------------------------------------------------------------------

async function waitFor(
  what: string,
  predicate: () => boolean | Promise<boolean>,
  timeoutMs: number,
  signal?: AbortSignal,
  pollMs = 50
): Promise<void> {
  const deadline = Date.now() + Math.max(1, timeoutMs);
  for (;;) {
    if (signal?.aborted) {
      throw new TurnAbort(CANCELED_FAILURE());
    }
    if (await predicate()) {
      return;
    }
    if (Date.now() >= deadline) {
      throw failureOf(504, 'timeout_error', `agy: timed out waiting for ${what}`);
    }
    await delay(pollMs);
  }
}

async function pickChoice(
  proc: AgyTuiProcess,
  what: string,
  from: RegExp,
  want: (choice: ScreenChoice) => boolean,
  inclusive = false,
  signal?: AbortSignal,
  keyMs = TUI_KEY_MS
): Promise<ScreenChoice> {
  for (let attempt = 0; attempt < 16; attempt++) {
    if (signal?.aborted) {
      throw new TurnAbort(CANCELED_FAILURE());
    }
    const screen = proc.screenText();
    const choices = choicesOf(screen, from, inclusive);
    const to = choices.findIndex((choice) => want(choice));
    const at = choices.findIndex((choice) => choice.picked);
    if (to < 0 || at < 0) {
      throw failureOf(
        502,
        'api_error',
        `agy's ${what} shows no choice to pick:\n${screenTail(screen, 12)}`
      );
    }
    if (to === at) {
      proc.write('\r');
      return choices[to];
    }
    proc.write(to > at ? '\x1b[B' : '\x1b[A');
    try {
      await waitFor(
        what,
        () => choicesOf(proc.screenText(), from, inclusive).findIndex((c) => c.picked) !== at,
        keyMs,
        signal
      );
    } catch (error) {
      if (error instanceof TurnAbort) {
        throw error;
      }
      throw failureOf(
        502,
        'api_error',
        `agy's ${what}: the choice couldn't be reached:\n${screenTail(proc.screenText(), 12)}`
      );
    }
  }
  throw failureOf(
    502,
    'api_error',
    `agy's ${what}: the choice couldn't be reached:\n${screenTail(proc.screenText(), 12)}`
  );
}

// ---------------------------------------------------------------------------
// Turn runner
// ---------------------------------------------------------------------------

interface TurnContext {
  options: AgyTuiTurnOptions;
  proc: AgyTuiProcess;
  startedAt: number;
  activeId: string | null;
  fromLine: number;
  stepBase: number;
  storeBaselineKnown: boolean;
  declined: string[];
  cardCounter: number;
  signal?: AbortSignal;
  onEvent?: (event: AgyTuiEvent) => void;
  emit(type: string): void;
  ask(questions: AgentInputQuestion[], itemId: string): Promise<CardOutcome>;
  discoverConversation(excluded: Set<string>): void;
  bindBridgeTranscript(): void;
  usage(): { totals?: UsageTotals; cursor?: UsageCursor | null };
}

function createTurnContext(
  proc: AgyTuiProcess,
  options: AgyTuiTurnOptions,
  activeId: string | null
): TurnContext {
  const { accountHome } = options;
  const { cwd } = options;
  const sessionKey = options.sessionKey ?? `agy-session-${randomBytes(4).toString('hex')}`;
  const turnId = options.turnId ?? randomUUID();
  const fromLine = activeId ? transcriptLineCount(accountHome, activeId) : 0;
  const baseStep = activeId ? lastStep(accountHome, activeId) : null;
  const storeBaselineKnown = activeId
    ? baseStep !== null || !conversationStoreExists(accountHome, activeId)
    : true;
  const { signal } = options;
  const ctx: TurnContext = {
    options,
    proc,
    startedAt: Date.now(),
    activeId,
    fromLine,
    stepBase: baseStep ?? -1,
    storeBaselineKnown,
    declined: [],
    cardCounter: 0,
    signal,
    onEvent: options.onEvent,
    emit(type) {
      try {
        options.onActivity?.(`agy:tui:${type}`);
      } catch {
        /* host activity observer never breaks the turn */
      }
    },
    ask(questions, itemId) {
      ctx.cardCounter += 1;
      return askCard({
        onUserInput: options.onUserInput,
        inputContext: options.inputContext,
        sessionKey,
        turnId,
        timeoutMs: options.cardTimeoutMs ?? TUI_CARD_TIMEOUT_MS,
        signal,
        itemId: `${itemId}:${ctx.cardCounter}`,
        questions,
      });
    },
    discoverConversation(excludedIds) {
      if (ctx.activeId) {
        return;
      }
      const ids = listConversationIds(accountHome)
        .filter((id) => !excludedIds.has(id))
        .map((id) => {
          let mtime = 0;
          try {
            mtime = statSync(
              join(accountHome, '.gemini', 'antigravity-cli', 'conversations', `${id}.db`)
            ).mtimeMs;
          } catch {
            /* ignore */
          }
          return { id, mtime };
        })
        .sort((a, b) => b.mtime - a.mtime);
      for (const { id } of ids) {
        const uri = conversationWorkspace(accountHome, id);
        if (sameWorkspace(uri, cwd) || (!uri && excludedIds.size === 0)) {
          ctx.activeId = id;
          ctx.fromLine = 0;
          ctx.stepBase = -1;
          ctx.storeBaselineKnown = true;
          ctx.bindBridgeTranscript();
          ctx.emit('conversation');
          return;
        }
      }
    },
    bindBridgeTranscript() {
      const id = ctx.activeId;
      proc.bridge?.setTranscriptLookup(
        id
          ? (name) => {
              const batch = toolBatchOf(accountHome, id, ctx.stepBase);
              if (!batch) {
                return null;
              }
              const wanted = bareToolName(name);
              const match =
                batch.calls.find((call) => call.name === name) ??
                batch.calls.find((call) => bareToolName(call.name) === wanted) ??
                batch.calls.find((call) => bareToolName(call.name).endsWith(`_${wanted}`)) ??
                (batch.calls.length === 1 ? batch.calls[0] : undefined);
              return match?.args ?? null;
            }
          : undefined
      );
    },
    usage() {
      if (!ctx.activeId) {
        return {};
      }
      const all = callsAfter(accountHome, ctx.activeId, null);
      if (!all) {
        return {};
      }
      // Totals across the whole conversation; the provider diffs against the
      // record's previous cumulative totals.
      return { totals: totalsOf(all.calls), cursor: all.cursor };
    },
  };
  proc.onToolEvent = (event) => {
    try {
      options.onEvent?.(event);
    } catch {
      /* listener error must not kill the turn */
    }
  };
  ctx.bindBridgeTranscript();
  return ctx;
}

function failureResult(
  ctx: TurnContext,
  failure: AgyFailure,
  extra: Partial<AgyTuiTurnResult> = {}
): AgyTuiTurnResult {
  return {
    outcome: 'failed',
    text: '',
    failure,
    ...(ctx.activeId ? { conversationId: ctx.activeId } : {}),
    durationMs: Date.now() - ctx.startedAt,
    screenTrusted: true,
    ...extra,
  };
}

function canceledResult(ctx: TurnContext): AgyTuiTurnResult {
  return {
    outcome: 'canceled',
    text: '',
    failure: CANCELED_FAILURE(),
    ...(ctx.activeId ? { conversationId: ctx.activeId } : {}),
    durationMs: Date.now() - ctx.startedAt,
    screenTrusted: true,
  };
}

function successResult(ctx: TurnContext, text: string, drifted: boolean): AgyTuiTurnResult {
  const id = ctx.activeId;
  const usage = ctx.usage();
  let lastStepValue: number | undefined;
  let lines: number | undefined;
  if (id) {
    const step = lastStep(ctx.options.accountHome, id);
    lastStepValue = step ?? undefined;
    lines = transcriptLineCount(ctx.options.accountHome, id);
  }
  let finalText = text;
  if (ctx.declined.length) {
    const note = declinedNote(ctx.declined);
    finalText = finalText ? `${finalText}\n\n${note}` : note;
  }
  return {
    outcome: 'success',
    text: finalText,
    ...(id ? { conversationId: id } : {}),
    ...(lastStepValue !== undefined ? { lastStep: lastStepValue } : {}),
    ...(lines !== undefined ? { transcriptLines: lines } : {}),
    ...(usage.totals ? { usageTotals: usage.totals } : {}),
    ...(usage.cursor !== undefined ? { usageCursor: usage.cursor } : {}),
    drifted,
    screenTrusted: !drifted,
    durationMs: Date.now() - ctx.startedAt,
    ...(ctx.declined.length ? { declined: [...ctx.declined] } : {}),
  };
}

const STARTUP_ESC_INTERVAL_MS = 250;

/** Wait until agy shows its prompt, handling startup/trust/notice screens. */
async function waitForPrompt(ctx: TurnContext, deadlineMs: number): Promise<void> {
  const { proc, options } = ctx;
  const deadline = Date.now() + deadlineMs;
  const keptEligibilityMs = options.eligibilityKeptMs ?? ELIGIBILITY_KEPT_MS;
  let eligibilitySince = 0;
  let lastEsc = 0;
  for (;;) {
    if (ctx.signal?.aborted) {
      throw new TurnAbort(CANCELED_FAILURE());
    }
    if (proc.exited) {
      const detail = proc.exit.error?.message ?? '';
      throw failureOf(
        502,
        'api_error',
        `agy exited before its prompt appeared (code ${String(proc.exit.code)}${proc.exit.signal ? `, signal ${proc.exit.signal}` : ''})${detail ? `: ${detail.slice(-400)}` : ''}\n${screenTail(proc.screenText())}`
      );
    }
    const screen = proc.screenText();
    const state = analyzeScreen(screen);
    if (state.startupNotice) {
      if (Date.now() - lastEsc >= STARTUP_ESC_INTERVAL_MS) {
        proc.write('\x1b');
        lastEsc = Date.now();
      }
      await delay(50);
      continue;
    }
    if (state.promptKind === 'trust') {
      await handleTrust(ctx);
      continue;
    }
    if (state.promptKind === 'approval') {
      await handleApproval(ctx, state);
      continue;
    }
    if (state.promptKind === 'question') {
      throw failureOf(
        502,
        'api_error',
        `agy is asking a question before receiving a message:\n${screenTail(screen, 12)}`
      );
    }
    const tail = screenTail(screen);
    if (eligibilityFailure(tail)) {
      eligibilitySince ||= Date.now();
      if (Date.now() - eligibilitySince >= keptEligibilityMs) {
        throw new TurnAbort(eligibilityFailure(tail) as AgyFailure);
      }
      await delay(100);
      continue;
    }
    eligibilitySince = 0;
    if (state.ready && !state.busy && !state.sending && state.promptKind === '') {
      const notice = noticeFailure(tail, Date.now());
      if (notice) {
        throw new TurnAbort(notice);
      }
      return;
    }
    if (Date.now() >= deadline) {
      throw failureOf(
        504,
        'timeout_error',
        `agy did not show its prompt within ${Math.round(deadlineMs / 1000)}s:\n${snapshotTail(screen)}`
      );
    }
    await delay(50);
  }
}

function snapshotTail(screen: string): string {
  return screenTail(screen, 12);
}

async function handleTrust(ctx: TurnContext): Promise<void> {
  const { proc, options } = ctx;
  const policy = options.approvalPolicy ?? 'ask';
  let allow = policy === 'allow';
  if (policy === 'ask') {
    const result = await ctx.ask(buildTrustQuestions(options.cwd), 'trust');
    if (!result.ok) {
      if (result.reason === 'cancelled') {
        throw new TurnAbort(CANCELED_FAILURE());
      }
      // No input surface (or delivery failed/timeout): fail closed, explicit.
      allow = false;
    } else {
      allow = result.answers?.trust?.answers?.[0] === TRUST_YES;
    }
  }
  if (!allow) {
    throw new TurnAbort(
      failureOf(
        403,
        'permission_error',
        `agy asked to trust the contents of ${options.cwd} and it was not approved (${policy === 'ask' ? 'no interactive approval surface or declined' : 'approvalPolicy=deny'})`
      )
    );
  }
  const from = /Do you trust the contents of this project\?/;
  await pickChoice(
    proc,
    'trust',
    from,
    (choice) => /^Yes, I trust this folder/.test(choice.text),
    true,
    ctx.signal
  );
  await waitFor(
    'trust dialog to close',
    () => promptKind(proc.screenText()) !== 'trust',
    TUI_SUBMIT_MS,
    ctx.signal
  );
}

async function handleApproval(ctx: TurnContext, state: ScreenState): Promise<void> {
  const { proc, options } = ctx;
  const policy = options.approvalPolicy ?? 'ask';
  const prompt = state.approval;
  if (!prompt) {
    throw failureOf(
      502,
      'api_error',
      `agy approval prompt could not be parsed:\n${snapshotTail(proc.screenText())}`
    );
  }
  let allow = policy === 'allow';
  let statusNote = '';
  if (policy === 'ask') {
    const result = await ctx.ask(buildApprovalQuestions(prompt), 'approval');
    if (!result.ok) {
      if (result.reason === 'cancelled') {
        throw new TurnAbort(CANCELED_FAILURE());
      }
      // Fail closed as an explicit denial recorded in the reply; never wait
      // forever and never silently allow.
      allow = false;
      statusNote =
        result.reason === 'timeout'
          ? '（审批超时，已按拒绝处理）'
          : result.reason === 'unavailable'
            ? '（无可交互审批通道，已按拒绝处理）'
            : '（审批卡投递失败，已按拒绝处理）';
    } else {
      allow = result.answers?.approval?.answers?.[0] === APPROVAL_ALLOW;
    }
  }
  const from = /^[ \t>]*1\.\s+Yes\b/;
  await pickChoice(
    proc,
    'approval',
    from,
    (choice) => (allow ? /^Yes\b/.test(choice.text) : /^No,\s*(?:deny|cancel)\b/.test(choice.text)),
    true,
    ctx.signal
  );
  await waitFor(
    'approval to be answered',
    () => promptKind(proc.screenText()) !== 'approval',
    options.submitTimeoutMs ?? TUI_SUBMIT_MS,
    ctx.signal
  );
  if (!allow) {
    ctx.declined.push(statusNote ? `${prompt.subject} ${statusNote}` : prompt.subject);
  }
}

async function handleQuestion(ctx: TurnContext, state: ScreenState): Promise<void> {
  const { proc, options } = ctx;
  let { questions } = state;
  if (ctx.activeId) {
    const transcriptQuestions = askQuestionsOfTranscript(options.accountHome, ctx.activeId);
    if (transcriptQuestions?.length) {
      questions = transcriptQuestions;
    }
  }
  if (!questions.length) {
    throw failureOf(
      502,
      'api_error',
      `agy is asking a question that could not be parsed:\n${snapshotTail(proc.screenText())}`
    );
  }
  const card = await ctx.ask(buildQuestionQuestions(questions), 'question');
  if (!card.ok) {
    if (card.reason === 'cancelled') {
      throw new TurnAbort(CANCELED_FAILURE());
    }
    if (card.reason === 'timeout') {
      throw failureOf(
        504,
        'timeout_error',
        `timed out waiting for the user to answer agy's question: ${questions[0]?.question ?? ''}`
      );
    }
    throw failureOf(
      502,
      'api_error',
      `agy's ask_question needs an interactive input card, which is unavailable in this session: ${questions[0]?.question ?? ''}`
    );
  }
  const n = questions.length;
  const from = /^[ \t]*Question \d+\/\d+:/;
  for (let index = 1; index <= n; index++) {
    const at = new RegExp(`^[ \\t]*Question ${index}/${n}:`, 'm');
    await waitFor('question screen', () => at.test(proc.screenText()), TUI_KEY_MS, ctx.signal);
    const rawAnswer = card.answers?.[`q${index}`]?.answers?.[0] ?? '';
    const screen = proc.screenText();
    const choices = choicesOf(screen, from);
    const selected = optionFor(rawAnswer, choices);
    if (!selected) {
      throw failureOf(
        502,
        'api_error',
        `agy's question takes none of its options as the answer:\n${screenTail(screen, 12)}`
      );
    }
    await pickChoice(
      proc,
      'question',
      from,
      (choice) => choice.n === selected.n && choice.text === selected.text,
      false,
      ctx.signal
    );
    if (!/^Write-in/.test(selected.text)) {
      continue;
    }
    await waitFor(
      'write-in input',
      () => /Your answer:/.test(proc.screenText()),
      TUI_KEY_MS,
      ctx.signal
    );
    const written = defuseSlashCommands(cloakUser(rawAnswer));
    for (const paste of textPastes(written, options.cwd)) {
      proc.write(paste);
    }
    await delay(TUI_PASTE_SETTLE_MS);
    proc.write('\r');
  }
  await waitFor(
    'answer to its question',
    () => promptKind(proc.screenText()) !== 'question',
    options.submitTimeoutMs ?? TUI_SUBMIT_MS,
    ctx.signal
  );
  ctx.emit('question-answered');
}

/** One turn over a live agy TUI process (caller owns pool/cleanup). */
async function runTurnOnProcess(
  proc: AgyTuiProcess,
  options: AgyTuiTurnOptions,
  requestedConversationId: string | null,
  excludedIds: Set<string>
): Promise<AgyTuiTurnResult> {
  const { accountHome } = options;
  const { cwd } = options;
  const ctx = createTurnContext(proc, options, requestedConversationId);
  const pollMs = options.pollMs ?? TUI_LIVE_POLL_MS;
  const idleMs = options.idleMs ?? TUI_IDLE_MS;
  const turnStallMs = options.turnStallMs ?? TUI_STILL_MS;
  const timeoutMs = options.timeoutMs ?? TUI_DEFAULT_TIMEOUT_MS;
  const idleTimeoutMs = options.idleTimeoutMs ?? TUI_STREAM_IDLE_TIMEOUT_MS;
  const submitTimeoutMs = options.submitTimeoutMs ?? TUI_SUBMIT_MS;
  let prepared: PreparedPrompt | null = null;
  try {
    if (!ptyAvailable()) {
      return failureResult(
        ctx,
        failureOf(
          501,
          'not_implemented',
          'agy TUI transport needs a pty, which is unavailable on this platform; use transport: headless'
        )
      );
    }
    await waitForPrompt(ctx, options.startTimeoutMs ?? TUI_START_MS);

    // Prepare prompt (attachments staged, cloaked, slash-commands defused).
    try {
      prepared = prepareAgyPrompt(options.prompt, {
        cwd,
        ...(requestedConversationId ? {} : { continuationContext: options.continuationContext }),
        ...(requestedConversationId ? {} : { replayHistory: options.replayHistory }),
        ...(options.slashCommands ? { slashCommands: options.slashCommands } : {}),
      });
    } catch (error) {
      if (error instanceof PromptTooLargeError) {
        return failureResult(
          ctx,
          failureOf(413, 'request_too_large', error.message, { noRetry: true })
        );
      }
      throw error;
    }

    // Re-check the prompt is still at rest before typing.
    const stateBefore = analyzeScreen(proc.screenText());
    if (!isScreenAtRest(stateBefore)) {
      if (stateBefore.promptKind === 'trust') {
        await handleTrust(ctx);
      } else if (stateBefore.promptKind === 'approval') {
        await handleApproval(ctx, stateBefore);
      } else {
        throw failureOf(
          502,
          'api_error',
          `agy is not at its prompt before typing:\n${snapshotTail(proc.screenText())}`
        );
      }
    }

    const logMarks = agyLogMarks(accountHome);

    // Paste attachment paths first and wait for agy to show them attached.
    if (prepared.attachmentPastes.length) {
      let sent = 0;
      const total = prepared.attachments.length;
      for (let index = 0; index < prepared.attachmentPastes.length; index++) {
        const files = prepared.attachments.slice(
          index * PASTE_LINES,
          index * PASTE_LINES + PASTE_LINES
        );
        proc.write(attachmentPaste(files.map((attachment) => attachment.path)));
        sent = Math.min(total, sent + files.length);
        try {
          await waitFor(
            'attachment',
            () => attachedCount(proc.screenText()) >= sent,
            submitTimeoutMs,
            ctx.signal
          );
        } catch (error) {
          if (error instanceof TurnAbort) {
            throw error;
          }
          throw failureOf(
            502,
            'api_error',
            `agy didn't attach the ${total === 1 ? 'file' : `${total} files`} (it shows ${attachedCount(proc.screenText())})${screenTail(proc.screenText()) ? `:\n${screenTail(proc.screenText())}` : ''}`
          );
        }
      }
    }

    // Paste text chunks, settle, then submit with Enter.
    for (const chunk of prepared.chunks) {
      if (!chunk) {
        continue;
      }
      for (const paste of textPastes(chunk, cwd)) {
        proc.write(paste);
      }
    }
    await delay(TUI_PASTE_SETTLE_MS);
    proc.write('\r');
    ctx.emit('submitted');

    // Wait for agy to take the message: busy, transcript answer, or prompt.
    const startedDeadline = Date.now() + submitTimeoutMs;
    let started = false;
    let eligibilitySinceStart = 0;
    while (Date.now() < startedDeadline) {
      if (ctx.signal?.aborted) {
        throw new TurnAbort(CANCELED_FAILURE());
      }
      if (proc.exited) {
        throw failureOf(
          502,
          'api_error',
          `agy exited before taking the message (code ${String(proc.exit.code)})${screenTail(proc.screenText()) ? `:\n${snapshotTail(proc.screenText())}` : ''}`
        );
      }
      ctx.discoverConversation(excludedIds);
      const screen = proc.screenText();
      const state = analyzeScreen(screen);
      if (
        state.busy ||
        state.promptKind === 'approval' ||
        state.promptKind === 'question' ||
        state.promptKind === 'choice' ||
        (ctx.activeId &&
          (finalOf(accountHome, ctx.activeId, ctx.fromLine) ||
            transcriptLineCount(accountHome, ctx.activeId) > ctx.fromLine))
      ) {
        started = true;
        break;
      }
      if (state.ready && !state.busy && !state.sending) {
        const tail = screenTail(screen);
        const failure = noticeFailure(tail, Date.now());
        if (failure) {
          throw new TurnAbort(failure);
        }
        if (eligibilityFailure(tail)) {
          eligibilitySinceStart ||= Date.now();
          if (
            Date.now() - eligibilitySinceStart >=
            (options.eligibilityKeptMs ?? ELIGIBILITY_KEPT_MS)
          ) {
            throw new TurnAbort(eligibilityFailure(tail) as AgyFailure);
          }
        }
      }
      await delay(pollMs);
    }
    if (!started) {
      throw failureOf(
        504,
        'timeout_error',
        `agy did not take the message within ${Math.round(submitTimeoutMs / 1000)}s${screenTail(proc.screenText()) ? `:\n${snapshotTail(proc.screenText())}` : ''}`
      );
    }

    // ── Turn loop ────────────────────────────────────────────────────────
    const until = Date.now() + timeoutMs;
    const stepStartedAt = Date.now();
    let progressAt = Date.now();
    let idleSince = 0;
    let stableSig = '';
    let stableSince = Date.now();
    let logText = '';
    let lastLogRead = 0;
    let lastLiveRead = 0;
    let lastLiveText = '';
    let lastLiveThinking = '';
    let lastScreenForProgress = proc.screenText();
    let cursorLine = ctx.fromLine;
    const emittedNative = new Set<string>();
    const retryingPattern = /\bretrying in\s+\d/i;

    for (;;) {
      if (ctx.signal?.aborted) {
        throw new TurnAbort(CANCELED_FAILURE());
      }
      if (proc.exited) {
        throw failureOf(
          502,
          'api_error',
          `agy exited mid-turn (code ${String(proc.exit.code)}${proc.exit.signal ? `, signal ${proc.exit.signal}` : ''})${screenTail(proc.screenText()) ? `:\n${snapshotTail(proc.screenText())}` : ''}`
        );
      }
      const now = Date.now();
      if (now - lastLogRead >= 1_000) {
        lastLogRead = now;
        logText = readAgyLogSince(accountHome, logMarks);
      }
      ctx.discoverConversation(excludedIds);
      if (ctx.activeId && !ctx.storeBaselineKnown) {
        ctx.storeBaselineKnown = ctx.stepBase >= 0;
      }
      const screen = proc.screenText();
      const state = analyzeScreen(screen);
      const tail = screenTail(screen);
      const retrying = retryingPattern.test(screen);

      // Screen redraws while busy are model progress (spinner/working timer),
      // except upstream retry countdown frames.
      if (screen !== lastScreenForProgress) {
        lastScreenForProgress = screen;
        if (state.busy && !retrying) {
          progressAt = now;
        }
      }

      // Live partial from the conversation store.
      if (ctx.activeId && ctx.storeBaselineKnown && now - lastLiveRead >= 150) {
        lastLiveRead = now;
        const reply = liveReply(accountHome, ctx.activeId, ctx.stepBase);
        if (reply && (reply.text !== lastLiveText || reply.thinking !== lastLiveThinking)) {
          const grew =
            reply.text.length > lastLiveText.length ||
            reply.thinking.length > lastLiveThinking.length;
          lastLiveText = reply.text;
          lastLiveThinking = reply.thinking;
          if (reply.text || reply.thinking) {
            progressAt = now;
            idleSince = 0;
          }
          if (grew) {
            ctx.emit('partial');
            try {
              options.onEvent?.({ type: 'partial', text: reply.text, thinking: reply.thinking });
            } catch {
              /* ignore */
            }
          }
        }
      }

      // Native agy tool calls become visible as they reach the transcript.
      if (ctx.activeId) {
        const rows = transcriptRows(accountHome, ctx.activeId, cursorLine);
        if (rows.length) {
          cursorLine = transcriptLineCount(accountHome, ctx.activeId);
          for (const row of rows) {
            if (row.type !== 'PLANNER_RESPONSE' || !row.toolCalls.length) {
              continue;
            }
            for (const call of toolCallsOfRow(row)) {
              if (isHostToolName(call.name)) {
                continue;
              }
              const id = `${call.name}:${row.stepIndex ?? ''}:${toolIdentity(call.name, call.args)}`;
              if (emittedNative.has(id)) {
                continue;
              }
              emittedNative.add(id);
              ctx.emit('native-tool');
              try {
                options.onEvent?.({
                  type: 'tool_use',
                  id,
                  name: call.name,
                  input: call.args,
                  native: true,
                });
              } catch {
                /* ignore */
              }
            }
          }
        }
      }

      // agy's own prompts: approval / ask_question / trust / unexpected menu.
      if (state.promptKind === 'trust') {
        await handleTrust(ctx);
        progressAt = Date.now();
        idleSince = 0;
        continue;
      }
      if (state.promptKind === 'approval') {
        await handleApproval(ctx, state);
        progressAt = Date.now();
        idleSince = 0;
        continue;
      }
      if (state.promptKind === 'question') {
        await handleQuestion(ctx, state);
        progressAt = Date.now();
        idleSince = 0;
        continue;
      }
      if (state.promptKind === 'choice') {
        throw failureOf(
          502,
          'api_error',
          `agy is showing an unexpected interactive menu:\n${snapshotTail(screen)}`
        );
      }

      const atRest = isScreenAtRest(state);
      const final = ctx.activeId ? finalOf(accountHome, ctx.activeId, ctx.fromLine) : '';
      if (atRest) {
        idleSince ||= now;
        const failure = noticeFailure(tail, now) ?? logQuotaFailure(tail, logText, now);
        if (failure) {
          throw new TurnAbort(failure);
        }
        if (final) {
          return successResult(ctx, final, false);
        }
        if (ctx.declined.length && now - idleSince >= idleMs) {
          return successResult(ctx, '', false);
        }
        if (now - idleSince >= idleMs) {
          throw failureOf(502, 'api_error', `agy answered nothing${tail ? `:\n${tail}` : ''}`);
        }
      } else {
        idleSince = 0;
        // Upstream retry / quota failure from agy's fresh log.
        if (logText && (retrying || hasQuotaSignal(logText))) {
          const retryFailure = retryQuotaFailure(logText, retrying, now);
          if (retryFailure) {
            throw new TurnAbort(retryFailure);
          }
        }
        // Screen-untrusted fallback: screen and transcript frozen for
        // turnStallMs while the transcript already holds a completed answer.
        const sig = `${screen}\n${transcriptSignature(accountHome, ctx.activeId)}`;
        if (sig !== stableSig) {
          stableSig = sig;
          stableSince = now;
        } else if (now - stableSince >= turnStallMs) {
          const failure = noticeFailure(tail, now) ?? logQuotaFailure(tail, logText, now);
          if (failure) {
            throw new TurnAbort(failure);
          }
          if (ctx.activeId && final) {
            const storeStatus = modelStepStatus(accountHome, ctx.activeId, ctx.stepBase);
            const doneUnreadable =
              storeStatus === null || storeStatus.status === null || storeStatus.status === 3;
            if (doneUnreadable) {
              ctx.emit('screen-untrusted');
              return successResult(ctx, final, true);
            }
          }
        }
        // Stream idle: no progress for idleTimeoutMs.
        if (now - progressAt > idleTimeoutMs) {
          if (retrying || hasQuotaSignal(logText)) {
            const failure = retryAbortFailure(
              tail,
              logText,
              Math.round((now - stepStartedAt) / 1000),
              now
            );
            throw new TurnAbort(failure);
          }
          throw failureOf(
            504,
            'timeout_error',
            `agy produced no progress for ${Math.round((now - progressAt) / 1000)}s${tail ? `:\n${tail}` : ''}`
          );
        }
        if (now > until) {
          if (retrying || hasQuotaSignal(logText)) {
            const failure = retryAbortFailure(
              tail,
              logText,
              Math.round((now - stepStartedAt) / 1000),
              now
            );
            throw new TurnAbort(failure);
          }
          throw failureOf(
            504,
            'timeout_error',
            `agy turn timed out after ${Math.round((now - ctx.startedAt) / 1000)}s${tail ? `:\n${tail}` : ''}`
          );
        }
      }
      await delay(pollMs);
    }
  } catch (error) {
    if (error instanceof TurnAbort) {
      if (error.failure.status === 499) {
        return canceledResult(ctx);
      }
      return failureResult(ctx, error.failure);
    }
    if (
      error instanceof Error &&
      typeof (error as { status?: unknown }).status === 'number' &&
      'kind' in error
    ) {
      return failureResult(ctx, error as unknown as AgyFailure);
    }
    // Wait helpers throw plain AgyFailure objects via throw failureOf(...).
    if (error && typeof error === 'object' && 'status' in error && 'kind' in error) {
      return failureResult(ctx, error as AgyFailure);
    }
    if (ctx.signal?.aborted) {
      return canceledResult(ctx);
    }
    return failureResult(
      ctx,
      failureOf(502, 'api_error', error instanceof Error ? error.message : String(error))
    );
  } finally {
    if (prepared) {
      cleanupAttachments(prepared);
    }
    proc.onToolEvent = undefined;
  }
}

/**
 * Run one agy TUI turn: reuse an idle spare when available, otherwise launch a
 * fresh pty. Returns success/failed/canceled; hosts the approval/question card
 * bridge and transcript/store reading.
 */
export async function runAgyTuiTurn(options: AgyTuiTurnOptions): Promise<AgyTuiTurnResult> {
  if (!ptyAvailable()) {
    return {
      outcome: 'failed',
      text: '',
      failure: failureOf(
        501,
        'not_implemented',
        'agy TUI transport needs a pty (unsupported on this platform); use transport: headless'
      ),
      durationMs: 0,
      screenTrusted: true,
    };
  }
  const requestedConversationId = options.conversationId ?? null;
  const keyInput: AgyTuiSpareKeyInput = {
    binary: options.binary,
    accountHome: options.accountHome,
    cwd: options.cwd,
    ...(options.model ? { model: options.model } : {}),
    mode: options.mode ?? 'auto',
    ...(options.tools?.length ? { tools: options.tools } : {}),
    conversationId: requestedConversationId,
  };
  const key = options.spareKey ?? agyTuiSpareKey(keyInput);
  const pool = options.sparePool;
  let proc: AgyTuiProcess | null = pool?.take(key) ?? null;
  if (!proc) {
    try {
      proc = await AgyTuiProcess.launch({
        binary: options.binary,
        accountHome: options.accountHome,
        cwd: options.cwd,
        env: options.env ?? {},
        ...(options.model ? { model: options.model } : {}),
        mode: options.mode ?? 'auto',
        ...(options.tools?.length ? { tools: options.tools } : {}),
        conversationId: requestedConversationId,
        ...(options.inputContext ? { inputContext: options.inputContext } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
        ...(options.helpText !== undefined ? { helpText: options.helpText } : {}),
        ...(options.includeDefaultCustomizations !== undefined
          ? { includeDefaultCustomizations: options.includeDefaultCustomizations }
          : {}),
      });
    } catch (error) {
      return {
        outcome: 'failed',
        text: '',
        failure: failureOf(
          502,
          'api_error',
          `agy TUI failed to start: ${error instanceof Error ? error.message : String(error)}`
        ),
        durationMs: 0,
        screenTrusted: true,
      };
    }
  }
  const activeProc = proc;
  if (activeProc.bridge) {
    activeProc.bridge.setSignal(options.signal);
    activeProc.bridge.setInputContext(options.inputContext);
  }
  // Forget ids already present before typing (for fresh conversation discovery).
  const excludedIds = new Set(listConversationIds(options.accountHome));
  if (requestedConversationId) {
    excludedIds.add(requestedConversationId);
  }

  const result = await runTurnOnProcess(activeProc, options, requestedConversationId, excludedIds);
  const keepAlive =
    result.outcome === 'success' &&
    !result.drifted &&
    activeProc.live &&
    Boolean(pool) &&
    // A spare is only reusable if the process is still at its prompt.
    !analyzeScreen(activeProc.screenText()).busy;
  if (keepAlive && pool) {
    const nextKey = agyTuiSpareKey({
      ...keyInput,
      conversationId: result.conversationId ?? requestedConversationId,
    });
    pool.leave(nextKey, activeProc);
  } else {
    await activeProc.close();
  }
  return result;
}

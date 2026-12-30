/**
 * Antigravity CLI (`agy`) provider (Issue #5807).
 *
 * A sixth agent backend beside claude / pi / codex / dsh / miniswe. It drives
 * the user's real local `agy` TUI through a pty (policy (a): agy's own tools
 * stay enabled via `--mode auto`, disclaude's channel/host tools are exposed
 * through a stdio MCP server named `tools` so agy sees `mcp_tools_<name>`,
 * and agy approval prompts / `ask_question` become Feishu cards answered by
 * the host). Google sees native agy traffic because the actual agy client
 * talks to the backend.
 *
 * The headless `--input-format stream-json` transport is the fallback for
 * environments without a pty (or when `transport: headless` is configured).
 *
 * Key contracts (see docs/agy-backend.md):
 * - Continuation: a per-sessionKey record (agy conversation id + workspace +
 *   transcript cursor + reply hash + usage baseline) is persisted in the
 *   isolated HOME; a matching record resumes with `--conversation <id>`,
 *   anything else starts fresh with a bounded replay of the chat history.
 *   A replay above agy's 180 KB input budget is written into agy's own
 *   conversation SQLite store as steps and resumed with `--conversation` so
 *   only the newest message is typed.
 * - Usage: agy counters are cumulative per conversation; each turn reports
 *   only the delta against the previous baseline.
 * - Failures are terminal `result` messages with `terminatedReason`
 *   `turn_failed` (or `interrupted` for a cancel) and a detail carrying the
 *   reason, HTTP class and any quota recovery time.
 *
 * No real agy binary exists on the development host: pty/TUI fidelity is
 * tested against fixtures and fake executables, never verified against
 * Google's TUI here.
 */
import { execFile } from 'node:child_process';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createLogger } from '../../../utils/logger.js';
import { knownSecretValues } from '../../../config/channel-credentials.js';
import { sanitizeDiagnosticText } from '../../../utils/diagnostic-text.js';
import { agyChildEnv, agyIsolatedHome, findAgyBinary, hasAgyLogin, probeAgyModels, } from '../../../harness/agy.js';
import { assertToolOptions } from '../../tools.js';
import { ptyAvailable } from './pty.js';
import { AGY_INPUT_BUDGET_BYTES, buildReplayHistory, cleanupAttachments, prepareAgyPrompt, preparePromptText, PromptTooLargeError, splitByBytes, } from './prompt.js';
import { canSeedConversation, writeConversation } from './seed.js';
import { decideContinuation, forgetSessionRecord, loadSessionState, replyHash, saveSessionState, snapshotConversation, branchConversation, forkConversation, DEFAULT_KEEP_CONVERSATION_MS, DEFAULT_MAX_CONVERSATIONS, } from './session-store.js';
import { lastStep } from './live.js';
import { transcriptLineCount } from './transcript.js';
import { diffUsage, usageMetadata, ZERO_TOTALS } from './usage.js';
import { withRecovery } from './notices.js';
import { AgyHeadlessSession, AgyHeadlessTransportError, headlessFailure, usageTotalsFromHeadless, } from './transport-headless.js';
import { AgyTuiSparePool, agyTuiSpareKey, prewarmAgySpares, runAgyTuiTurn, TUI_MAX_SPARES, TUI_SPARE_TTL_MS, } from './transport-tui.js';
import { bareToolName } from './tool-names.js';
const logger = createLogger('AgyAgentProvider');
export const AGY_DEFAULT_TIMEOUT_MS = 15 * 60_000;
export const AGY_DEFAULT_IDLE_TIMEOUT_MS = 4 * 60_000;
export const AGY_DEFAULT_TURN_STALL_MS = 10_000;
export const AGY_DEFAULT_SPARE_COUNT = 1;
export const AGY_DEFAULT_SPARE_TTL_MS = TUI_SPARE_TTL_MS;
const BINARY_MISSING = (pathValue) => `AgyAgentProvider: agy executable not found on PATH "${pathValue}" — install it first with ` +
    '`disclaude harness install agy` (or the official installer), sign in with `disclaude harness login agy`, ' +
    'or set agents.<name>.agy.binary to an absolute path.';
/** Bounded replay transcript size in memory (like the miniswe provider). */
const MAX_TRANSCRIPT_TURNS = 6;
const MAX_TRANSCRIPT_CHARS = 16_000;
/**
 * Coalesce streaming text into bounded commentary progress messages. TUI
 * partials are cumulative (the whole current reply), headless deltas are
 * increments; both funnel through here so chat never receives a message per
 * token.
 */
class CommentaryCoalescer {
    intervalMs;
    minChars;
    lastFull = '';
    pending = '';
    lastFlush = 0;
    constructor(intervalMs = 1_500, minChars = 400) {
        this.intervalMs = intervalMs;
        this.minChars = minChars;
    }
    pushCumulative(text, now = Date.now()) {
        let delta = '';
        if (text.startsWith(this.lastFull)) {
            delta = text.slice(this.lastFull.length);
        }
        else if (text !== this.lastFull) {
            delta = text;
        }
        this.lastFull = text;
        return this.add(delta, now);
    }
    pushDelta(text, now = Date.now()) {
        return this.add(text, now);
    }
    add(delta, now) {
        if (!delta) {
            return null;
        }
        this.pending += delta;
        if (this.pending.length >= this.minChars || now - this.lastFlush >= this.intervalMs) {
            return this.flush(now);
        }
        return null;
    }
    flush(now = Date.now()) {
        const out = this.pending;
        this.pending = '';
        this.lastFlush = now;
        return out.trim() ? out : null;
    }
}
const defaultRunner = {
    run(command, args, options = {}) {
        return new Promise((res) => {
            execFile(command, [...args], {
                cwd: options.cwd,
                env: options.env,
                timeout: options.timeoutMs,
                maxBuffer: 8 * 1024 * 1024,
                windowsHide: true,
            }, (error, stdout, stderr) => {
                const codeValue = error?.code;
                const code = error ? (typeof codeValue === 'number' ? codeValue : 1) : 0;
                res({
                    code,
                    stdout: String(stdout ?? ''),
                    stderr: String(stderr ?? '') || (error ? error.message : ''),
                });
            });
        });
    },
};
/** One controlled failure produced by input/model validation before launch. */
function failureResult(failure, sessionId) {
    return {
        type: 'result',
        role: 'assistant',
        content: '',
        metadata: {
            terminatedReason: 'turn_failed',
            terminationDetail: failureDetail(failure),
            ...(sessionId ? { sessionId } : {}),
        },
    };
}
function failureDetail(failure) {
    const raw = failure.message || `${failure.kind} (${failure.status})`;
    const redacted = redactSecretValues(sanitizeDiagnosticText(raw));
    // notices.ts helpers often already appended "(resets at …)" — avoid doubling.
    const text = failure.resetsAt || failure.retryAfterSeconds
        ? /\(resets /i.test(redacted)
            ? redacted
            : withRecovery(redacted, failure)
        : redacted;
    return text.slice(0, 4_000);
}
function interruptedResult(sessionId) {
    return {
        type: 'result',
        role: 'assistant',
        content: '',
        metadata: {
            terminatedReason: 'interrupted',
            ...(sessionId ? { sessionId } : {}),
        },
    };
}
function redactSecretValues(text) {
    const values = knownSecretValues()
        .filter((value) => value.length >= 4)
        .sort((a, b) => b.length - a.length);
    let out = text;
    for (const value of values) {
        for (const form of [value, encodeURIComponent(value)]) {
            if (out.includes(form)) {
                out = out.split(form).join('[REDACTED]');
            }
        }
    }
    return out;
}
/** Extract the plain text of a disclaude UserInput (attachments stay blocks). */
function userInputText(input) {
    if (typeof input.content === 'string') {
        return input.content;
    }
    return input.content
        .filter((block) => block.type === 'text')
        .map((block) => block.text)
        .join('\n\n');
}
/** A stable failure for an oversized prompt or unseedable replay. */
function tooLargeFailure(error) {
    const message = error instanceof PromptTooLargeError
        ? `${error.message}; shorten the message or start a new conversation`
        : `agy could not accept the prompt: ${error instanceof Error ? error.message : String(error)}`;
    return { status: 413, kind: 'request_too_large', message, noRetry: true };
}
/** Steps for a seeded conversation DB from the replay context. */
function buildSeedSteps(continuationContext, transcript) {
    const steps = [];
    if (continuationContext) {
        for (const chunk of splitByBytes(continuationContext, AGY_INPUT_BUDGET_BYTES)) {
            if (chunk.trim()) {
                steps.push({ role: 'user', text: chunk });
            }
        }
    }
    for (const entry of transcript) {
        if (!entry.content.trim()) {
            continue;
        }
        for (const chunk of splitByBytes(entry.content, AGY_INPUT_BUDGET_BYTES)) {
            if (chunk.trim()) {
                steps.push({ role: entry.role === 'assistant' ? 'model' : 'user', text: chunk });
            }
        }
    }
    return steps;
}
export class AgyAgentProvider {
    name = 'agy';
    version = '0.6.7-agy-adapter';
    opts;
    env;
    runner;
    ptyCheck;
    runTui;
    now;
    sparePool;
    disposed = false;
    anonSessionCounter = 0;
    modelProbes = new Map();
    prewarmed = new Set();
    constructor(options = {}) {
        this.opts = options;
        this.env = options.env ?? process.env;
        this.runner = options.runner ?? defaultRunner;
        this.ptyCheck = options.ptyAvailable ?? ptyAvailable;
        this.runTui = options.runTuiTurn ?? runAgyTuiTurn;
        this.now = options.now ?? Date.now;
        const spareCount = this.clampSpareCount(options.spareCount);
        this.sparePool = new AgyTuiSparePool(Math.max(1, spareCount), options.spareTtlMs ?? TUI_SPARE_TTL_MS);
    }
    clampSpareCount(value) {
        if (value === undefined) {
            return AGY_DEFAULT_SPARE_COUNT;
        }
        const n = Math.trunc(value);
        if (!Number.isFinite(n) || n < 0) {
            return 0;
        }
        return Math.min(TUI_MAX_SPARES, n);
    }
    /** Effective isolated agy HOME (per-account token + conversations). */
    get accountHome() {
        return this.opts.home?.trim() || agyIsolatedHome(this.env);
    }
    // --------------------------------------------------------------------------
    // Provider information
    // --------------------------------------------------------------------------
    getInfo(target) {
        if (this.disposed) {
            return {
                name: this.name,
                version: this.version,
                available: false,
                unavailableReason: 'Provider has been disposed',
            };
        }
        const problems = [];
        const binary = findAgyBinary(this.env, this.opts.binary);
        if (!binary) {
            problems.push('agy executable not found — run `disclaude harness install agy` or set agents.<name>.agy.binary');
        }
        if (!hasAgyLogin(this.accountHome)) {
            problems.push(`Antigravity is not signed in — run \`disclaude harness login agy\` (isolated HOME: ${this.accountHome})`);
        }
        const configured = this.opts.transport ?? 'auto';
        if (configured === 'tui' && !this.ptyCheck()) {
            problems.push('transport "tui" requires a pty on this platform — use transport: headless');
        }
        if (configured === 'auto' && process.platform === 'win32' && !this.ptyCheck()) {
            // Auto falls back to headless on Windows; not a problem, kept explicit.
        }
        void target;
        const info = {
            name: this.name,
            version: this.version,
            available: problems.length === 0,
        };
        if (problems.length > 0) {
            info.unavailableReason = problems.join('; ');
        }
        return info;
    }
    /** Binary present (never throws) — actionable detail lives in getInfo(). */
    validateConfig() {
        if (this.disposed) {
            return false;
        }
        return findAgyBinary(this.env, this.opts.binary) !== undefined;
    }
    dispose() {
        if (this.disposed) {
            return;
        }
        this.disposed = true;
        this.modelProbes.clear();
        this.prewarmed.clear();
        void this.sparePool.closeAll();
    }
    /** Forget the remembered agy conversation for a session (/reset). */
    forgetSession(sessionKey) {
        try {
            forgetSessionRecord(this.accountHome, sessionKey);
        }
        catch {
            /* best effort */
        }
    }
    // --------------------------------------------------------------------------
    // Conversation snapshot / branch / fork helpers (stage 3)
    // --------------------------------------------------------------------------
    /** Snapshot the session's current agy conversation store + transcript. */
    snapshotSession(sessionKey, label) {
        const record = this.loadRecord(sessionKey);
        if (!record) {
            return {
                ok: false,
                label: label ?? '',
                conversationId: '',
                reason: 'no conversation for session',
            };
        }
        return snapshotConversation(this.accountHome, record.conversationId, label);
    }
    /** Branch the session's conversation into a new conversation id. */
    branchSession(sessionKey, options = {}) {
        const record = this.loadRecord(sessionKey);
        if (!record) {
            return { ok: false, reason: 'no conversation for session' };
        }
        return branchConversation(this.accountHome, record.conversationId, options);
    }
    /** Fork is the branch of the conversation at its current end. */
    forkSession(sessionKey, options = {}) {
        const record = this.loadRecord(sessionKey);
        if (!record) {
            return { ok: false, reason: 'no conversation for session' };
        }
        return forkConversation(this.accountHome, record.conversationId, options);
    }
    loadRecord(sessionKey) {
        const state = loadSessionState(this.accountHome);
        const now = this.now();
        const keepMs = this.keepMs();
        const record = state.sessions[sessionKey];
        if (!record || now - record.updatedAt > keepMs) {
            return null;
        }
        return record;
    }
    keepMs() {
        return this.opts.keepConversationMs ?? DEFAULT_KEEP_CONVERSATION_MS;
    }
    maxConversations() {
        return this.opts.maxConversations ?? DEFAULT_MAX_CONVERSATIONS;
    }
    // --------------------------------------------------------------------------
    // Query
    // --------------------------------------------------------------------------
    queryStream(input, options) {
        assertToolOptions(options);
        if (this.disposed) {
            throw new Error('Provider has been disposed');
        }
        const binary = findAgyBinary({ ...this.env, ...options.env }, this.opts.binary);
        if (!binary) {
            throw new Error(BINARY_MISSING(this.env.PATH ?? ''));
        }
        if (options.permissionMode !== undefined &&
            options.permissionMode !== 'default' &&
            options.permissionMode !== 'bypassPermissions') {
            throw new Error(`AgyAgentProvider: unknown permissionMode "${String(options.permissionMode)}" — refusing to start a run (fail closed).`);
        }
        const transport = this.pickTransport();
        if (transport === 'tui' && !this.ptyCheck()) {
            throw new Error('AgyAgentProvider: transport "tui" requires a pty on this platform; configure agents.<name>.agy.transport: headless');
        }
        const home = this.accountHome;
        const cwd = resolve(options.cwd ?? process.cwd());
        const mergedEnv = { ...this.env, ...options.env };
        const queryModel = options.model?.trim() || undefined;
        const mode = this.opts.mode ?? 'auto';
        const approvalPolicy = this.opts.approvalPolicy ?? 'ask';
        const sessionKey = options.sessionKey ?? `anon-agy-${++this.anonSessionCounter}`;
        const timeoutMs = this.opts.timeoutMs ?? AGY_DEFAULT_TIMEOUT_MS;
        const idleTimeoutMs = this.opts.idleTimeoutMs ?? AGY_DEFAULT_IDLE_TIMEOUT_MS;
        const turnStallMs = this.opts.turnStallMs ?? AGY_DEFAULT_TURN_STALL_MS;
        const tools = this.opts.mcpTools !== false && options.tools?.length ? options.tools : undefined;
        const spareCount = this.clampSpareCount(this.opts.spareCount);
        if (transport === 'tui' && spareCount > 0) {
            this.maybePrewarm({
                binary,
                accountHome: home,
                cwd,
                env: mergedEnv,
                ...(queryModel ? { model: queryModel } : {}),
                mode,
                ...(tools ? { tools } : {}),
                inputContext: undefined,
                count: spareCount,
            });
        }
        // Conversation replay state: closure-scoped like codex's chatId→thread map.
        const transcript = [];
        const pushTranscript = (entry) => {
            const clipped = entry.content.slice(0, MAX_TRANSCRIPT_CHARS);
            if (!clipped.trim()) {
                return;
            }
            transcript.push({ role: entry.role, content: clipped });
            let total = transcript.reduce((sum, item) => sum + item.content.length, 0);
            while (transcript.length > MAX_TRANSCRIPT_TURNS || total > MAX_TRANSCRIPT_CHARS) {
                const dropped = transcript.shift();
                if (!dropped) {
                    break;
                }
                total -= dropped.content.length;
            }
        };
        // Abort plumbing (miniswe/codex parity).
        let currentAbort = null;
        let cancelRequested = false;
        let onAbort = null;
        const requestAbort = () => {
            if (currentAbort && !currentAbort.signal.aborted) {
                currentAbort.abort();
            }
            else if (!currentAbort) {
                cancelRequested = true;
            }
            onAbort?.();
        };
        const adaptIterator = async function* () {
            const queue = [];
            const notify = [];
            let inputDone = false;
            let runActive = false;
            let aborted = false;
            let terminated = false;
            let currentAbortController = null;
            const wakeAll = () => {
                for (const wake of notify.splice(0)) {
                    wake();
                }
            };
            const push = (message, force = false) => {
                if (terminated || (aborted && !force)) {
                    return;
                }
                queue.push(message);
                wakeAll();
            };
            const observe = (type) => {
                try {
                    options.onActivity?.(`agy:${type}`);
                }
                catch {
                    /* host observer errors never break a turn */
                }
            };
            onAbort = () => {
                aborted = true;
                wakeAll();
            };
            // Lazily probe models once per binary+home, then validate the requested
            // model before launching any agy process.
            const validateModel = async () => {
                if (!queryModel) {
                    return null;
                }
                const probe = await this.probeModels(binary, home, mergedEnv);
                if (!probe.ok || probe.models.length === 0) {
                    // Probe unavailable: let agy itself validate at launch/turn time.
                    return null;
                }
                const wanted = queryModel.toLowerCase();
                const available = probe.models.some((model) => model.toLowerCase() === wanted || model.toLowerCase().endsWith(`/${wanted}`));
                if (available) {
                    return null;
                }
                return {
                    status: 400,
                    kind: 'invalid_request_error',
                    message: `agy model "${queryModel}" is not available for this account. Available models: ${probe.models.join(', ')}`,
                    noRetry: true,
                };
            };
            // Headless session reuse per conversation request.
            let headless = null;
            let headlessFor;
            const headlessKey = (conversationId) => conversationId === null || conversationId === undefined ? null : conversationId;
            const closeHeadless = async () => {
                const session = headless;
                headless = null;
                headlessFor = undefined;
                if (session) {
                    try {
                        await session.close();
                    }
                    catch {
                        /* ignore */
                    }
                }
            };
            const runTuiInput = async (value, turnId, preparedContext, signal) => {
                const coalescer = new CommentaryCoalescer();
                const emitTool = (event) => {
                    if (event.type === 'partial') {
                        const delta = coalescer.pushCumulative(event.text || (event.thinking ? `… ${event.thinking}` : ''), this.now());
                        if (delta) {
                            push({
                                type: 'text',
                                role: 'assistant',
                                content: redactSecretValues(sanitizeDiagnosticText(delta)),
                                metadata: { phase: 'commentary' },
                            });
                        }
                        return;
                    }
                    if (event.type === 'status') {
                        push({
                            type: 'status',
                            role: 'system',
                            content: redactSecretValues(sanitizeDiagnosticText(event.message)),
                        });
                        return;
                    }
                    const flush = coalescer.flush(this.now());
                    if (flush) {
                        push({
                            type: 'text',
                            role: 'assistant',
                            content: redactSecretValues(sanitizeDiagnosticText(flush)),
                            metadata: { phase: 'commentary' },
                        });
                    }
                    if (event.type === 'tool_use') {
                        const name = bareToolName(event.name);
                        push({
                            type: 'tool_use',
                            role: 'assistant',
                            content: event.input ? `${name} ${JSON.stringify(event.input)}` : name,
                            metadata: {
                                messageId: event.id,
                                toolName: name,
                                ...(event.input ? { toolInput: event.input } : {}),
                            },
                        });
                    }
                    else if (event.type === 'tool_progress') {
                        const name = bareToolName(event.name);
                        push({
                            type: 'tool_progress',
                            role: 'assistant',
                            content: event.progress ? `${name} ${JSON.stringify(event.progress)}` : name,
                            metadata: { messageId: event.id, toolName: name },
                        });
                    }
                    else if (event.type === 'tool_result') {
                        const name = bareToolName(event.name);
                        const outputText = typeof event.text === 'string'
                            ? event.text
                            : event.output !== undefined
                                ? typeof event.output === 'string'
                                    ? event.output
                                    : JSON.stringify(event.output)
                                : '';
                        push({
                            type: 'tool_result',
                            role: 'assistant',
                            content: redactSecretValues(sanitizeDiagnosticText(outputText.slice(0, 4_000))),
                            metadata: {
                                messageId: event.id,
                                toolName: name,
                                ...(event.output !== undefined ? { toolOutput: event.output } : {}),
                            },
                        });
                    }
                };
                const turnOptions = {
                    binary,
                    accountHome: home,
                    cwd,
                    prompt: value,
                    ...(queryModel ? { model: queryModel } : {}),
                    ...(preparedContext.conversationId
                        ? { conversationId: preparedContext.conversationId }
                        : {}),
                    ...(tools ? { tools } : {}),
                    env: mergedEnv,
                    mode,
                    ...(options.permissionMode ? { permissionMode: options.permissionMode } : {}),
                    approvalPolicy,
                    timeoutMs,
                    idleTimeoutMs,
                    turnStallMs,
                    signal,
                    ...(options.onUserInput ? { onUserInput: options.onUserInput } : {}),
                    ...(value.inputContext ? { inputContext: value.inputContext } : {}),
                    sessionKey,
                    turnId,
                    onEvent: emitTool,
                    onActivity: (type) => observe(`tui:${type}`),
                    ...(preparedContext.continuationContext
                        ? { continuationContext: preparedContext.continuationContext }
                        : {}),
                    ...(preparedContext.replayHistory
                        ? { replayHistory: preparedContext.replayHistory }
                        : {}),
                    sparePool: this.sparePool,
                };
                const result = await this.runTui(turnOptions);
                const flushed = coalescer.flush(this.now());
                if (flushed && result.outcome === 'success') {
                    push({
                        type: 'text',
                        role: 'assistant',
                        content: redactSecretValues(sanitizeDiagnosticText(flushed)),
                        metadata: { phase: 'commentary' },
                    });
                }
                return {
                    kind: result.outcome,
                    text: result.text,
                    failure: result.failure,
                    conversationId: result.conversationId,
                    lastStep: result.lastStep,
                    transcriptLines: result.transcriptLines,
                    usageTotals: result.usageTotals,
                    usageCursor: result.usageCursor,
                    durationMs: result.durationMs,
                };
            };
            const runHeadlessInput = async (value, conversationId, context, signal) => {
                const startedAt = this.now();
                let prepared;
                try {
                    prepared = prepareAgyPrompt(value, {
                        cwd,
                        ...(context.continuationContext
                            ? { continuationContext: context.continuationContext }
                            : {}),
                        ...(context.replayHistory ? { replayHistory: context.replayHistory } : {}),
                    });
                }
                catch (error) {
                    if (error instanceof PromptTooLargeError) {
                        return { kind: 'failed', text: '', failure: tooLargeFailure(error), durationMs: 0 };
                    }
                    throw error;
                }
                const files = {
                    cleanup: () => cleanupAttachments(prepared),
                };
                try {
                    let promptText = prepared.text;
                    if (prepared.attachments.length) {
                        promptText = `${promptText}\n\nAttached files (paths on this machine):\n${prepared.attachments
                            .map((attachment) => attachment.path)
                            .join('\n')}`;
                    }
                    if (!promptText.trim()) {
                        promptText = ' ';
                    }
                    const desired = headlessKey(conversationId);
                    if (!headless || headlessFor !== desired || !headless.isRunning) {
                        await closeHeadless();
                        headless = new AgyHeadlessSession({
                            binary,
                            cwd,
                            env: agyChildEnv(mergedEnv, home),
                            ...(queryModel ? { model: queryModel } : {}),
                            ...(desired ? { conversationId: desired } : {}),
                            mode,
                            ...(options.permissionMode === 'bypassPermissions' || approvalPolicy === 'allow'
                                ? { skipPermissions: true }
                                : {}),
                            timeoutMs,
                            ...(options.stderr ? { onStderr: options.stderr } : {}),
                            onActivity: (type) => observe(type),
                        });
                        headlessFor = desired;
                    }
                    const session = headless;
                    const coalescer = new CommentaryCoalescer();
                    let seenTools = 0;
                    const onAbort = () => {
                        session.cancel();
                    };
                    if (signal.aborted) {
                        onAbort();
                    }
                    else {
                        signal.addEventListener('abort', onAbort, { once: true });
                    }
                    try {
                        const result = await session.sendTurn(promptText, {
                            onTextDelta: (delta) => {
                                const out = coalescer.pushDelta(delta, this.now());
                                if (out) {
                                    push({
                                        type: 'text',
                                        role: 'assistant',
                                        content: redactSecretValues(sanitizeDiagnosticText(out)),
                                        metadata: { phase: 'commentary' },
                                    });
                                }
                            },
                            onStep: (step) => {
                                const flush = coalescer.flush(this.now());
                                if (flush) {
                                    push({
                                        type: 'text',
                                        role: 'assistant',
                                        content: redactSecretValues(sanitizeDiagnosticText(flush)),
                                        metadata: { phase: 'commentary' },
                                    });
                                }
                                const id = `headless-tool-${step.step_index ?? seenTools}`;
                                seenTools += 1;
                                const name = bareToolName(String(step.tool_name ?? 'tool'));
                                const info = step.tool_info ?? {};
                                push({
                                    type: 'tool_use',
                                    role: 'assistant',
                                    content: info.parameters ? `${name} ${JSON.stringify(info.parameters)}` : name,
                                    metadata: {
                                        messageId: id,
                                        toolName: name,
                                        ...(info.parameters ? { toolInput: info.parameters } : {}),
                                    },
                                });
                                const output = info.output ?? info.error?.message ?? '';
                                push({
                                    type: 'tool_result',
                                    role: 'assistant',
                                    content: redactSecretValues(sanitizeDiagnosticText(String(output).slice(0, 4_000))),
                                    metadata: {
                                        messageId: id,
                                        toolName: name,
                                        ...(info.output !== undefined ? { toolOutput: info.output } : {}),
                                    },
                                });
                            },
                        });
                        // A fresh session learns its conversation id from init/result;
                        // keep the reuse key in sync so the next turn in the same
                        // conversation stays on this process instead of respawning.
                        if (result.conversationId && (headlessFor === null || headlessFor === undefined)) {
                            headlessFor = result.conversationId;
                        }
                        const elapsed = this.now() - startedAt;
                        if (result.ok) {
                            const totals = result.usage
                                ? usageTotalsFromHeadless(result.usage, result.numTurns ?? 1)
                                : undefined;
                            return {
                                kind: 'success',
                                text: result.response,
                                conversationId: result.conversationId || conversationId || undefined,
                                usageTotals: totals,
                                durationMs: Math.round((result.durationSeconds ?? elapsed / 1000) * 1000),
                                numTurns: result.numTurns,
                            };
                        }
                        if (result.status === 'CANCELED' || result.status === 'INTERRUPTED') {
                            return {
                                kind: 'canceled',
                                text: '',
                                failure: headlessFailure(result),
                                conversationId: result.conversationId || conversationId || undefined,
                                durationMs: elapsed,
                            };
                        }
                        const failure = headlessFailure(result, { stderr: session.stderrText });
                        return {
                            kind: 'failed',
                            text: '',
                            failure,
                            conversationId: result.conversationId || conversationId || undefined,
                            durationMs: elapsed,
                        };
                    }
                    catch (error) {
                        const elapsed = this.now() - startedAt;
                        if (error instanceof AgyHeadlessTransportError) {
                            if (error.kind === 'canceled' || error.kind === 'closed') {
                                return {
                                    kind: 'canceled',
                                    text: '',
                                    failure: { status: 499, kind: 'interrupted', message: error.message },
                                    durationMs: elapsed,
                                };
                            }
                            const failure = headlessFailure({ status: 'ERROR', error: error.message }, { stderr: error.stderrTail, exitCode: error.exitCode, now: this.now() });
                            if (error.kind === 'timeout') {
                                failure.status = 504;
                                failure.kind = 'timeout_error';
                            }
                            return { kind: 'failed', text: '', failure, durationMs: elapsed };
                        }
                        const message = error instanceof Error ? error.message : String(error);
                        return {
                            kind: 'failed',
                            text: '',
                            failure: { status: 502, kind: 'api_error', message },
                            durationMs: elapsed,
                        };
                    }
                    finally {
                        signal.removeEventListener('abort', onAbort);
                    }
                }
                finally {
                    files.cleanup();
                }
            };
            const runInput = async (value) => {
                if (aborted || terminated) {
                    return;
                }
                const turnId = `agy-${randomUUID()}`;
                const abortController = new AbortController();
                currentAbort = abortController;
                currentAbortController = abortController;
                if (cancelRequested) {
                    abortController.abort();
                }
                runActive = true;
                const startedAt = this.now();
                try {
                    const modelFailure = await validateModel();
                    if (modelFailure) {
                        push(failureResult(modelFailure), true);
                        return;
                    }
                    if (abortController.signal.aborted || aborted) {
                        push(interruptedResult(), true);
                        return;
                    }
                    const state = loadSessionState(home);
                    const expectedReplyHash = (() => {
                        for (let index = transcript.length - 1; index >= 0; index--) {
                            const entry = transcript[index];
                            if (entry.role === 'assistant') {
                                return replyHash(entry.content);
                            }
                        }
                        return undefined;
                    })();
                    const decision = decideContinuation({
                        state,
                        sessionKey,
                        workspace: cwd,
                        home,
                        ...(queryModel ? { model: queryModel } : {}),
                        now: this.now(),
                        keepMs: this.keepMs(),
                        ...(expectedReplyHash ? { expectedReplyHash } : {}),
                    });
                    let conversationId = decision.mode === 'continue' ? decision.conversationId : null;
                    const previousTotals = decision.mode === 'continue' && decision.record.usageTotals
                        ? decision.record.usageTotals
                        : ZERO_TOTALS;
                    const previousCursor = decision.mode === 'continue' ? (decision.record.usageCursor ?? null) : null;
                    let continuationContext;
                    let replayHistory;
                    if (decision.mode === 'replay') {
                        ({ continuationContext } = value);
                        if (transcript.length) {
                            replayHistory = buildReplayHistory(transcript, 60_000);
                        }
                    }
                    // Seeding: a replay whose context pushes the prompt above 180 KB
                    // is written into agy's conversation store as steps; only the
                    // newest message is typed. The seeded conversation is resumed with
                    // --conversation like a native continuation.
                    let seeded = false;
                    const contextText = [continuationContext, replayHistory].filter(Boolean).join('\n\n');
                    if (decision.mode === 'replay' && contextText) {
                        let combinedBytes;
                        let overLimit = false;
                        try {
                            combinedBytes = preparePromptText(value, {
                                ...(continuationContext ? { continuationContext } : {}),
                                ...(replayHistory ? { replayHistory } : {}),
                            }).bytes;
                        }
                        catch (error) {
                            if (!(error instanceof PromptTooLargeError)) {
                                throw error;
                            }
                            combinedBytes =
                                error instanceof Error ? Number(/\d+/.exec(error.message)?.[0] ?? 0) : 0;
                            overLimit = true;
                        }
                        if ((overLimit || combinedBytes > AGY_INPUT_BUDGET_BYTES) && canSeedConversation()) {
                            const steps = buildSeedSteps(continuationContext, transcript);
                            let seedId = null;
                            try {
                                seedId = writeConversation(home, steps, { ws: cwd, now: this.now() });
                            }
                            catch (error) {
                                logger.warn({
                                    error: error instanceof Error ? error.message : String(error),
                                    steps: steps.length,
                                }, 'agy conversation seed failed');
                                seedId = null;
                            }
                            if (seedId) {
                                conversationId = seedId;
                                seeded = true;
                                continuationContext = undefined;
                                replayHistory = undefined;
                                observe('seed');
                                push({
                                    type: 'status',
                                    role: 'system',
                                    content: `已将较早的对话写入 agy 会话 ${seedId}（${steps.length} 步），仅发送最新消息。`,
                                    metadata: { transientStatus: true },
                                });
                            }
                        }
                    }
                    // Fresh prompt size guard before launch (seed case only types the
                    // newest input; prompt >192 KB can never fit).
                    if (conversationId && seeded) {
                        try {
                            preparePromptText(value);
                        }
                        catch (error) {
                            if (error instanceof PromptTooLargeError) {
                                push(failureResult(tooLargeFailure(error)), true);
                                return;
                            }
                            throw error;
                        }
                    }
                    else if (decision.mode === 'replay') {
                        // Validate now so the failure is a clean terminal result instead
                        // of an exception surfaced from inside a transport.
                        try {
                            preparePromptText(value, {
                                ...(continuationContext ? { continuationContext } : {}),
                                ...(replayHistory ? { replayHistory } : {}),
                            });
                        }
                        catch (error) {
                            if (error instanceof PromptTooLargeError) {
                                push(failureResult(tooLargeFailure(error)), true);
                                return;
                            }
                            throw error;
                        }
                    }
                    const contextForTurn = {
                        conversationId,
                        ...(continuationContext ? { continuationContext } : {}),
                        ...(replayHistory ? { replayHistory } : {}),
                    };
                    const outcome = transport === 'tui'
                        ? await runTuiInput(value, turnId, contextForTurn, abortController.signal)
                        : await runHeadlessInput(value, conversationId, contextForTurn, abortController.signal);
                    if (aborted || terminated) {
                        if (outcome.kind === 'canceled') {
                            push(interruptedResult(outcome.conversationId), true);
                        }
                        return;
                    }
                    if (outcome.kind === 'canceled') {
                        push(interruptedResult(outcome.conversationId), true);
                        return;
                    }
                    if (outcome.kind === 'failed') {
                        const failure = outcome.failure ?? {
                            status: 502,
                            kind: 'api_error',
                            message: 'agy turn failed without a reason',
                        };
                        push(failureResult(failure, outcome.conversationId), true);
                        return;
                    }
                    // Success: record the conversation for continuation and emit the
                    // final answer + result metadata (usage delta against baseline).
                    const finalConversationId = outcome.conversationId ?? conversationId ?? undefined;
                    const finalUsageTotals = outcome.usageTotals;
                    let lastStepValue = outcome.lastStep;
                    let transcriptLinesValue = outcome.transcriptLines;
                    if (finalConversationId &&
                        (lastStepValue === undefined || transcriptLinesValue === undefined)) {
                        lastStepValue = lastStepValue ?? lastStep(home, finalConversationId) ?? undefined;
                        transcriptLinesValue =
                            transcriptLinesValue ?? transcriptLineCount(home, finalConversationId);
                    }
                    const delta = finalUsageTotals !== undefined
                        ? diffUsage(previousTotals, finalUsageTotals)
                        : diffUsage(ZERO_TOTALS, ZERO_TOTALS);
                    // Update the session record + memory transcript.
                    pushTranscript({ role: 'user', content: userInputText(value) });
                    if (outcome.text) {
                        pushTranscript({ role: 'assistant', content: outcome.text });
                    }
                    if (finalConversationId) {
                        state.sessions[sessionKey] = {
                            conversationId: finalConversationId,
                            workspace: cwd,
                            updatedAt: this.now(),
                            lastStep: lastStepValue ?? -1,
                            transcriptLines: transcriptLinesValue ?? 0,
                            lastReplyHash: replyHash(outcome.text),
                            ...(queryModel ? { model: queryModel } : {}),
                            ...(finalUsageTotals !== undefined || hasUsage(previousTotals)
                                ? { usageTotals: { ...(finalUsageTotals ?? previousTotals) } }
                                : {}),
                            usageCursor: outcome.usageCursor ??
                                previousCursor,
                        };
                        saveSessionState(home, state, {
                            keepMs: this.keepMs(),
                            maxConversations: this.maxConversations(),
                            now: this.now(),
                        });
                    }
                    if (outcome.text) {
                        push({
                            type: 'text',
                            role: 'assistant',
                            content: redactSecretValues(outcome.text),
                            metadata: { phase: 'final_answer' },
                        });
                    }
                    const usageFields = delta.calls > 0 || delta.totalTokens > 0 ? usageMetadata(delta) : {};
                    push({
                        type: 'result',
                        role: 'assistant',
                        content: '',
                        metadata: {
                            ...(finalConversationId ? { sessionId: finalConversationId } : {}),
                            durationMs: outcome.durationMs ?? Math.max(0, this.now() - startedAt),
                            ...(delta.calls > 0 ? { numTurns: delta.calls } : {}),
                            ...usageFields,
                            stopReason: 'end_turn',
                        },
                    });
                    observe('turn-done');
                }
                finally {
                    if (currentAbort === abortController) {
                        currentAbort = null;
                    }
                    if (currentAbortController === abortController) {
                        currentAbortController = null;
                    }
                    runActive = false;
                    wakeAll();
                }
            };
            // Early-cancel latch before the consumer iterates.
            if (cancelRequested) {
                aborted = true;
                return;
            }
            // Input pump (miniswe parity): user inputs arrive over the session.
            const inputIterator = input[Symbol.asyncIterator]();
            void (async () => {
                try {
                    while (true) {
                        const { value, done } = await inputIterator.next();
                        if (done || terminated) {
                            return;
                        }
                        await runInput(value);
                        if (aborted) {
                            return;
                        }
                    }
                }
                finally {
                    inputDone = true;
                    wakeAll();
                }
            })().catch(() => {
                /* producer errors end the stream; never unhandled */
            });
            try {
                while (true) {
                    if (queue.length === 0) {
                        if (aborted || (inputDone && !runActive)) {
                            break;
                        }
                        await new Promise((resolveWake) => notify.push(resolveWake));
                        continue;
                    }
                    const message = queue.shift();
                    yield message;
                }
            }
            finally {
                terminated = true;
                if (currentAbort && !currentAbort.signal.aborted) {
                    currentAbort.abort();
                }
                void closeHeadless();
            }
        };
        const handle = {
            close: () => {
                requestAbort();
            },
            cancel: () => {
                requestAbort();
            },
            sessionId: undefined,
        };
        return {
            handle,
            iterator: adaptIterator.call(this),
        };
    }
    // --------------------------------------------------------------------------
    // Internals
    // --------------------------------------------------------------------------
    pickTransport() {
        const configured = this.opts.transport ?? 'auto';
        if (configured === 'headless') {
            return 'headless';
        }
        if (configured === 'tui') {
            return 'tui';
        }
        return this.ptyCheck() && process.platform !== 'win32' ? 'tui' : 'headless';
    }
    probeModels(binary, home, env) {
        const key = `${binary}|${home}`;
        let pending = this.modelProbes.get(key);
        if (!pending) {
            pending = probeAgyModels(this.runner, binary, agyChildEnv(env, home), {
                timeoutMs: 30_000,
            }).catch((error) => ({
                ok: false,
                models: [],
                raw: '',
                error: error instanceof Error ? error.message : String(error),
            }));
            this.modelProbes.set(key, pending);
        }
        return pending;
    }
    maybePrewarm(options) {
        const key = agyTuiSpareKey({
            binary: options.binary,
            accountHome: options.accountHome,
            cwd: options.cwd,
            ...(options.model ? { model: options.model } : {}),
            mode: options.mode ?? 'auto',
            ...(options.tools ? { tools: options.tools } : {}),
            conversationId: null,
        });
        if (this.prewarmed.has(key)) {
            return;
        }
        this.prewarmed.add(key);
        void prewarmAgySpares(this.sparePool, options.count, {
            binary: options.binary,
            accountHome: options.accountHome,
            cwd: options.cwd,
            env: options.env,
            ...(options.model ? { model: options.model } : {}),
            mode: options.mode ?? 'auto',
            ...(options.tools ? { tools: options.tools } : {}),
        }).catch((error) => {
            logger.debug({ error: error instanceof Error ? error.message : String(error) }, 'agy spare prewarm failed');
        });
    }
}
/** Whether a usage baseline carries any non-zero counter. */
function hasUsage(totals) {
    return (totals.calls > 0 ||
        totals.input > 0 ||
        totals.output > 0 ||
        totals.cacheRead > 0 ||
        totals.cacheWrite > 0 ||
        totals.reasoning > 0);
}

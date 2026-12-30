/**
 * agy headless stream-json transport (Issue #5807, stage 2 fallback).
 *
 * In environments without a pty (or when configured `transport: headless`)
 * agy runs as `agy --input-format stream-json --output-format stream-json`:
 * one `{"event":"user","message":{"content":…}}` line per prompt on stdin,
 * and NDJSON on stdout — one `init` event, any number of `step_update`
 * events (agent_response text deltas and tool steps), then a `result` event
 * per turn whose `status` is SUCCESS or a non-success terminal state
 * (ERROR / CANCELED / INTERRUPTED / INVALID / WAITING / RUNNING). Usage
 * counters in `result` are cumulative over the session, so callers diff
 * them with {@link CumulativeUsageTracker}.
 */
import { spawn as nodeSpawn } from 'node:child_process';
import { QUOTA_DETAIL, resetSeconds, withRecovery } from './notices.js';
/** Parse one NDJSON stdout line; returns null for blank/invalid lines. */
export function parseHeadlessLine(line) {
    const text = line.trim();
    if (!text || text[0] !== '{') {
        return null;
    }
    try {
        const parsed = JSON.parse(text);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            return parsed;
        }
    }
    catch {
        /* keep scanning: agy may log a stray non-JSON line */
    }
    return null;
}
/** Command-line arguments for a streaming headless agy session. */
export function agyHeadlessArgs(options = {}) {
    const args = ['--input-format', 'stream-json', '--output-format', 'stream-json'];
    if (options.model) {
        args.push('--model', options.model);
    }
    if (options.effort) {
        args.push('--effort', options.effort);
    }
    if (options.agent) {
        args.push('--agent', options.agent);
    }
    if (options.conversationId) {
        args.push('--conversation', options.conversationId);
    }
    if (options.mode) {
        args.push('--mode', options.mode);
    }
    if (options.skipPermissions) {
        args.push('--dangerously-skip-permissions');
    }
    if (options.printTimeoutSeconds && options.printTimeoutSeconds > 0) {
        args.push('--print-timeout', `${Math.ceil(options.printTimeoutSeconds)}s`);
    }
    return args;
}
/** Transport-level failure of a headless session (not a non-SUCCESS result event). */
export class AgyHeadlessTransportError extends Error {
    kind;
    exitCode;
    stderrTail;
    constructor(kind, message, exitCode = null, stderrTail = '') {
        super(message);
        this.name = 'AgyHeadlessTransportError';
        this.kind = kind;
        this.exitCode = exitCode;
        this.stderrTail = stderrTail;
    }
}
const DEFAULT_HEADLESS_TIMEOUT_MS = 15 * 60 * 1000;
const KILL_GRACE_MS = 1500;
/**
 * One agy headless streaming process, sending prompts one turn at a time.
 * A result event resolves the pending turn; process exit before a result,
 * a timeout or a cancel rejects it with {@link AgyHeadlessTransportError}.
 * After a cancel/exit the next turn spawns a fresh process (with
 * `--conversation <last id>` when known).
 */
export class AgyHeadlessSession {
    options;
    child = null;
    exited = false;
    closed = false;
    exitInfo = null;
    exitWaiters = [];
    stdoutBuffer = '';
    stderrTail = '';
    pending = null;
    conversationId;
    turnCount = 0;
    initSeen = false;
    constructor(options) {
        this.options = options;
        this.conversationId = options.conversationId;
    }
    /** Conversation id seen in init/result events (or the one resumed). */
    get sessionId() {
        return this.conversationId;
    }
    get isRunning() {
        return this.child !== null && !this.exited;
    }
    get stderrText() {
        return this.stderrTail;
    }
    ensureStarted() {
        if (this.closed) {
            throw new AgyHeadlessTransportError('closed', 'agy headless session is closed');
        }
        if (this.child && !this.exited) {
            return;
        }
        this.exited = false;
        this.exitInfo = null;
        this.stdoutBuffer = '';
        this.initSeen = false;
        const args = agyHeadlessArgs({
            model: this.options.model,
            conversationId: this.conversationId,
            mode: this.options.mode,
            effort: this.options.effort,
            agent: this.options.agent,
            skipPermissions: this.options.skipPermissions,
            printTimeoutSeconds: Math.ceil((this.options.timeoutMs ?? DEFAULT_HEADLESS_TIMEOUT_MS) / 1000),
        });
        const child = nodeSpawn(this.options.binary, args, {
            cwd: this.options.cwd,
            env: this.options.env,
            stdio: ['pipe', 'pipe', 'pipe'],
            windowsHide: true,
        });
        this.child = child;
        child.stdout.setEncoding('utf8');
        child.stderr.setEncoding('utf8');
        child.stdout.on('data', (chunk) => {
            this.onStdout(chunk);
        });
        child.stderr.on('data', (chunk) => {
            this.stderrTail = (this.stderrTail + chunk).slice(-8000);
            try {
                this.options.onStderr?.(chunk);
            }
            catch {
                /* observer errors never break the stream */
            }
        });
        child.stdin.on('error', () => {
            /* EPIPE when the child already exited */
        });
        child.on('error', (error) => {
            const transport = new AgyHeadlessTransportError('spawn', `failed to start agy: ${error.message}`, null, this.stderrTail);
            this.handleExit(null, null, transport);
        });
        child.on('close', (code, signal) => {
            this.handleExit(code, signal, null);
        });
    }
    handleExit(code, signal, error) {
        if (this.exited) {
            return;
        }
        this.exited = true;
        this.exitInfo = { code, signal };
        const waiters = this.exitWaiters.splice(0);
        for (const waiter of waiters) {
            waiter(this.exitInfo);
        }
        const { pending } = this;
        if (pending) {
            this.pending = null;
            if (pending.timer) {
                clearTimeout(pending.timer);
            }
            if (pending.killTimer) {
                clearTimeout(pending.killTimer);
            }
            const detail = this.stderrTail.trim().slice(-2000);
            const transport = error ??
                new AgyHeadlessTransportError('exit', `agy exited before a result event (exit ${code ?? 'null'}${signal ? `, signal ${signal}` : ''})${detail ? `: ${detail}` : ''}`, code, this.stderrTail);
            pending.reject(transport);
        }
    }
    onStdout(chunk) {
        this.stdoutBuffer += chunk;
        let newline = this.stdoutBuffer.indexOf('\n');
        while (newline >= 0) {
            const line = this.stdoutBuffer.slice(0, newline);
            this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1);
            this.handleLine(line);
            newline = this.stdoutBuffer.indexOf('\n');
        }
    }
    handleLine(line) {
        const event = parseHeadlessLine(line);
        if (!event) {
            return;
        }
        const type = typeof event.event === 'string' ? event.event : '';
        this.options.onActivity?.(`agy:${type || 'event'}`);
        if (type === 'init') {
            if (typeof event.conversation_id === 'string' && event.conversation_id) {
                this.conversationId = event.conversation_id;
            }
            if (!this.initSeen) {
                this.initSeen = true;
                try {
                    this.pending?.callbacks.onInit?.(event.init ?? {}, this.conversationId ?? '');
                }
                catch {
                    /* observer errors are ignored */
                }
            }
            return;
        }
        if (type === 'step_update') {
            const step = event.step_update ?? {};
            if (typeof step.conversation_id === 'string' && step.conversation_id) {
                this.conversationId = step.conversation_id;
            }
            const callbacks = this.pending?.callbacks;
            if (!callbacks) {
                return;
            }
            if (typeof step.text_delta === 'string' && step.text_delta) {
                try {
                    callbacks.onTextDelta?.(step.text_delta);
                }
                catch {
                    /* ignore */
                }
            }
            if (step.step_type === 'tool' && step.state === 'DONE') {
                try {
                    callbacks.onStep?.(step);
                }
                catch {
                    /* ignore */
                }
            }
            return;
        }
        if (type === 'result') {
            const payload = event.result ?? {};
            const conversationId = (typeof payload.conversation_id === 'string' && payload.conversation_id) ||
                this.conversationId ||
                '';
            if (conversationId) {
                this.conversationId = conversationId;
            }
            this.turnCount += 1;
            const status = typeof payload.status === 'string' ? payload.status : 'ERROR';
            const result = {
                conversationId,
                status,
                ok: status === 'SUCCESS',
                response: typeof payload.response === 'string' ? payload.response : '',
                ...(typeof payload.error === 'string' && payload.error ? { error: payload.error } : {}),
                ...(typeof payload.duration_seconds === 'number'
                    ? { durationSeconds: payload.duration_seconds }
                    : {}),
                ...(typeof payload.num_turns === 'number' ? { numTurns: payload.num_turns } : {}),
                ...(payload.usage ? { usage: payload.usage } : {}),
                ...(payload.structured_output !== undefined
                    ? { structuredOutput: payload.structured_output }
                    : {}),
            };
            const { pending } = this;
            if (!pending) {
                return;
            }
            this.pending = null;
            if (pending.timer) {
                clearTimeout(pending.timer);
            }
            if (pending.killTimer) {
                clearTimeout(pending.killTimer);
            }
            try {
                pending.callbacks.onResult?.(result);
            }
            catch {
                /* ignore */
            }
            pending.resolve(result);
        }
    }
    /** Send one prompt and wait for its `result` event. */
    sendTurn(prompt, callbacks = {}) {
        return new Promise((resolve, reject) => {
            try {
                this.ensureStarted();
            }
            catch (error) {
                reject(error instanceof Error ? error : new Error(String(error)));
                return;
            }
            if (this.pending) {
                reject(new Error('agy headless session already has a turn in flight'));
                return;
            }
            const { child } = this;
            if (!child || this.exited) {
                reject(new AgyHeadlessTransportError('exit', 'agy headless process is not running'));
                return;
            }
            const timeoutMs = this.options.timeoutMs ?? DEFAULT_HEADLESS_TIMEOUT_MS;
            const pending = { resolve, reject, callbacks };
            this.pending = pending;
            pending.timer = setTimeout(() => {
                if (this.pending !== pending) {
                    return;
                }
                this.pending = null;
                pending.reject(new AgyHeadlessTransportError('timeout', `agy produced no result within ${Math.round(timeoutMs / 1000)}s`, null, this.stderrTail));
                this.kill('SIGINT');
                pending.killTimer = setTimeout(() => this.kill('SIGKILL'), KILL_GRACE_MS);
            }, timeoutMs);
            const message = JSON.stringify({ event: 'user', message: { content: prompt } });
            try {
                child.stdin.write(`${message}\n`);
            }
            catch (error) {
                this.pending = null;
                if (pending.timer) {
                    clearTimeout(pending.timer);
                }
                reject(new AgyHeadlessTransportError('exit', `failed to write prompt to agy: ${error instanceof Error ? error.message : String(error)}`, null, this.stderrTail));
            }
        });
    }
    kill(signal) {
        const { child } = this;
        if (!child || this.exited) {
            return;
        }
        try {
            child.kill(signal);
        }
        catch {
            /* already gone */
        }
    }
    /** Cancel the active turn, killing the process (a later turn respawns). */
    cancel() {
        const { pending } = this;
        if (pending) {
            this.pending = null;
            if (pending.timer) {
                clearTimeout(pending.timer);
            }
            if (pending.killTimer) {
                clearTimeout(pending.killTimer);
            }
            pending.reject(new AgyHeadlessTransportError('canceled', 'agy turn canceled'));
        }
        this.kill('SIGINT');
        const { child } = this;
        if (child && !this.exited) {
            const timer = setTimeout(() => this.kill('SIGKILL'), KILL_GRACE_MS);
            timer.unref?.();
        }
    }
    /** Wait for the process to exit (killing it after a grace period). */
    waitForExit(timeoutMs) {
        if (!this.child || this.exited) {
            return Promise.resolve(true);
        }
        return new Promise((resolve) => {
            let settled = false;
            const timer = setTimeout(() => {
                if (settled) {
                    return;
                }
                settled = true;
                resolve(false);
            }, timeoutMs);
            this.exitWaiters.push(() => {
                if (settled) {
                    return;
                }
                settled = true;
                clearTimeout(timer);
                resolve(true);
            });
        });
    }
    /** Gracefully end the session (close stdin, then terminate). */
    async close() {
        if (this.closed) {
            return;
        }
        this.closed = true;
        const { pending } = this;
        if (pending) {
            this.pending = null;
            if (pending.timer) {
                clearTimeout(pending.timer);
            }
            if (pending.killTimer) {
                clearTimeout(pending.killTimer);
            }
            pending.reject(new AgyHeadlessTransportError('closed', 'agy headless session closed'));
        }
        const { child } = this;
        if (!child || this.exited) {
            return;
        }
        try {
            child.stdin.end();
        }
        catch {
            /* ignore */
        }
        const exited = await this.waitForExit(1200);
        if (!exited) {
            this.kill('SIGTERM');
            const exitedAfterTerm = await this.waitForExit(800);
            if (!exitedAfterTerm) {
                this.kill('SIGKILL');
                await this.waitForExit(500);
            }
        }
        this.child = null;
        this.exitInfo = null;
    }
}
/** Convert headless cumulative usage counters to {@link UsageTotals}. */
export function usageTotalsFromHeadless(usage, calls = 1) {
    const count = (value) => typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
    return {
        calls: Math.max(0, Math.floor(calls)),
        input: count(usage.input_tokens),
        output: count(usage.output_tokens),
        cacheRead: count(usage.cache_read_tokens),
        cacheWrite: 0,
        reasoning: count(usage.thinking_tokens),
    };
}
/** Classify a non-SUCCESS headless result (or transport error) as a failure. */
export function headlessFailure(result, options = {}) {
    const now = options.now ?? Date.now();
    const status = String(result.status || 'ERROR');
    const detail = (typeof result.error === 'string' && result.error.trim()) ||
        String(options.stderr ?? '').trim() ||
        '';
    const clipped = detail.slice(0, 800);
    if (status === 'CANCELED' || status === 'INTERRUPTED') {
        return {
            status: 499,
            kind: 'interrupted',
            message: `agy turn ${status.toLowerCase()}`,
        };
    }
    if (status === 'SUCCESS') {
        return { status: 200, kind: 'ok', message: '' };
    }
    if (/invalid model selection/i.test(detail)) {
        return {
            status: 400,
            kind: 'invalid_request_error',
            message: `agy rejected the model: ${clipped}`,
            noRetry: true,
        };
    }
    if (/authentication required|not authenticated|authentication expired|log ?in again/i.test(detail)) {
        return {
            status: 401,
            kind: 'authentication_error',
            message: `Antigravity authentication failed: ${clipped} — run \`disclaude harness login agy\` to sign in again`,
        };
    }
    if (QUOTA_DETAIL.test(detail) ||
        /\b(?:quota|usage limit|rate limit|resources? exhausted)\b/i.test(detail)) {
        const failure = {
            status: 429,
            kind: 'rate_limit_error',
            message: `Antigravity quota or rate limit reached: ${detail.slice(0, 800) || 'no detail'}`,
        };
        const reset = resetSeconds(detail, now);
        if (reset) {
            failure.retryAfterSeconds = reset;
            failure.resetsAt = now + reset * 1000;
            failure.headers = { 'Retry-After': String(reset) };
            failure.message = withRecovery(failure.message, failure);
        }
        else if (/\bRESOURCE_EXHAUSTED\b/i.test(detail) && !/\bQUOTA_EXHAUSTED\b/i.test(detail)) {
            failure.bare429 = true;
        }
        return failure;
    }
    if (/is answered by the CLI itself and is unavailable/i.test(detail)) {
        return {
            status: 400,
            kind: 'invalid_request_error',
            message: `agy rejected the prompt: ${clipped}`,
            noRetry: true,
        };
    }
    if (/timed? ?out|print-timeout/i.test(detail)) {
        return {
            status: 504,
            kind: 'timeout_error',
            message: `agy timed out: ${clipped || 'no result before the timeout'}`,
        };
    }
    if (/content block type|only supports? text|invalid json|missing.*event/i.test(detail)) {
        return {
            status: 400,
            kind: 'invalid_request_error',
            message: `agy rejected the input: ${clipped}`,
            noRetry: true,
        };
    }
    if (status === 'INVALID') {
        return {
            status: 500,
            kind: 'api_error',
            message: `agy reached an invalid state${clipped ? `: ${clipped}` : ''}`,
        };
    }
    if (status === 'WAITING' || status === 'RUNNING') {
        return {
            status: 500,
            kind: 'api_error',
            message: `agy ended without a terminal result (${status})${clipped ? `: ${clipped}` : ''}`,
        };
    }
    const code = options.exitCode;
    const httpStatus = code && code >= 400 && code < 600 ? code : 502;
    return {
        status: httpStatus,
        kind: 'api_error',
        message: `agy failed (${status}): ${clipped || 'no error message'}`,
    };
}

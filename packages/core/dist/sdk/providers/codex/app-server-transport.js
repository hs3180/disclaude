import { browserAgentEnv } from '../../../utils/browser-env.js';
import { CODEX_BROWSER_DISABLE_ARGS } from './browser-policy.js';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';
import { createLogger } from '../../../utils/logger.js';
import { readProcessGroupResources } from './process-resources.js';
import { captureDescendantGroups, signalDescendantGroups } from './owned-descendants.js';
import { parseAgentInputParams, validateAgentInputAnswers } from '../../user-input.js';
/** A received RPC error is distinct from a missing or timed-out response. */
export class CodexAppServerRpcError extends Error {
    code;
    constructor(code, message) {
        super(`Codex app-server error ${code}: ${message}`);
        this.code = code;
        this.name = 'CodexAppServerRpcError';
    }
}
export class CodexAppServerRequestTimeoutError extends Error {
    method;
    timeoutMs;
    constructor(method, timeoutMs = 30_000) {
        super(`codex app-server request timed out: ${method}`);
        this.method = method;
        this.timeoutMs = timeoutMs;
        this.name = 'CodexAppServerRequestTimeoutError';
    }
}
/**
 * #5801: consecutive `thread/resume` timeouts that make the provider stop
 * resuming the same thread for this process (see CODEX_RESUME_TIMEOUT_CAP).
 * The message is user-facing: it names the recovery action (/reset) so a dead
 * thread costs no further 30s wait per message.
 */
export class CodexThreadResumeAbandonedError extends Error {
    threadId;
    timeouts;
    timeoutMs;
    constructor(threadId, timeouts, timeoutMs = 30_000) {
        super(`codex app-server thread/resume abandoned: thread ${threadId} timed out ${timeouts} times in a row ` +
            `(${timeoutMs}ms each); this message was NOT sent and the thread is no longer resumed automatically. ` +
            '该会话的 Codex 旧线程无法恢复，已停止自动重试；请发送 /reset 新建会话后重发。');
        this.threadId = threadId;
        this.timeouts = timeouts;
        this.timeoutMs = timeoutMs;
        this.name = 'CodexThreadResumeAbandonedError';
    }
}
/** #5801: user-facing hint appended to a resume timeout; at the cap the thread is no longer resumed. */
export function codexThreadResumeTimeoutHint(timeouts, cap) {
    const recovery = timeouts >= cap ? '；该线程已不再自动恢复，请发送 /reset 新建会话后重发。' : '；若再次超时，请发送 /reset 新建会话后重发。';
    return `该会话的 Codex 旧线程恢复超时（第 ${timeouts}/${cap} 次）${recovery}`;
}
/**
 * Experimental persistent stdio transport for the Codex app-server protocol.
 * CodexAgentProvider selects it only when explicitly configured; `codex exec`
 * remains the compatibility default. Native skill-directory registration and
 * dynamic host-tool calls opt into the app-server's experimental API.
 */
export class CodexAppServerTransport {
    options;
    logger;
    child;
    lines;
    pending = new Map();
    exitPromise;
    resolveExit;
    stderrTail = '';
    nextId = 1;
    acceptingRequests = true;
    shutdownStarted = false;
    exitReported = false;
    cleanup;
    inputs = new Map();
    seenInputIds = new Set();
    dynamicCalls = new Map();
    seenDynamicCallIds = new Set();
    constructor(options = {}) {
        this.options = options;
        this.logger = createLogger('CodexAppServerTransport', Object.freeze({
            sessionKey: options.sessionKey, runId: randomUUID(), ...options.correlation,
        }));
        this.child = spawn(options.binary ?? 'codex', ['app-server', '--stdio', ...CODEX_BROWSER_DISABLE_ARGS,
            ...(options.configArgs ?? []),
            ...(options.onUserInput ? [
                '--enable', 'default_mode_request_user_input',
                // The feature flag alone exposes the protocol surface. Codex 0.155
                // also requires the experimental tool config for synchronous input.
                // Native async-question registration is separately model-catalog
                // controlled in 0.162. Keep these flags scoped to this child.
                '-c', 'tools.experimental_request_user_input={enabled=true}',
            ] : [])], {
            env: browserAgentEnv(options.env),
            stdio: ['pipe', 'pipe', 'pipe'],
            // A dedicated POSIX process group owns ordinary tool descendants too.
            detached: process.platform !== 'win32',
        });
        this.lines = createInterface({ input: this.child.stdout });
        this.lines.on('line', (line) => this.receive(line));
        this.exitPromise = new Promise((resolve) => {
            this.resolveExit = resolve;
        });
        this.child.stderr.on('data', (chunk) => {
            this.stderrTail = `${this.stderrTail}${String(chunk)}`.slice(-8192);
            this.logger.debug({ source: 'stderr', chunkLength: chunk.length }, 'Codex app-server diagnostic chunk');
        });
        this.child.stdin.on('error', (error) => this.failAll(error));
        this.child.once('error', (error) => {
            this.failAll(error);
            this.reportExit({ code: null, signal: null, stderrTail: this.stderrTail });
        });
        this.child.once('close', (code, signal) => {
            this.failAll(new Error(`codex app-server exited (code=${String(code)}, signal=${String(signal)})`));
            this.reportExit({ code, signal, stderrTail: this.stderrTail });
        });
        // Descendants can outlive a crashed parent, including with detached stdio.
        this.child.once('exit', (code, signal) => {
            this.failAll(new Error(`codex app-server exited (code=${String(code)}, signal=${String(signal)})`));
            void this.close();
        });
    }
    async initialize(clientName = 'disclaude', clientVersion = '0.5.0') {
        const result = await this.request('initialize', {
            clientInfo: { name: clientName, title: 'Disclaude', version: clientVersion },
            capabilities: this.options.experimentalApi || this.options.onUserInput || this.options.onDynamicToolCall ? { experimentalApi: true } : null,
        });
        this.notify('initialized');
        await this.reportResources('initialized');
        return result;
    }
    request(method, params, timeoutMs) {
        if (!this.acceptingRequests) {
            return Promise.reject(new Error('codex app-server transport is closed'));
        }
        const id = this.nextId++;
        return new Promise((resolve, reject) => {
            // #5505: carry the effective deadline on the typed error so upstream
            // failure reports state the timeout that actually elapsed.
            const effectiveTimeoutMs = timeoutMs ?? this.options.requestTimeoutMs ?? 30_000;
            const timer = setTimeout(() => {
                this.pending.delete(id);
                reject(new CodexAppServerRequestTimeoutError(method, effectiveTimeoutMs));
            }, effectiveTimeoutMs);
            timer.unref();
            this.pending.set(id, { resolve, reject, timer });
            this.write({ jsonrpc: '2.0', id, method, params });
        });
    }
    notify(method, params) {
        if (this.acceptingRequests) {
            this.write({ jsonrpc: '2.0', method, params });
        }
    }
    close() {
        if (this.shutdownStarted) {
            return this.cleanup ?? this.exitPromise;
        }
        this.shutdownStarted = true;
        this.acceptingRequests = false;
        this.lines.close();
        this.failAll(new Error('codex app-server transport closed'));
        this.cleanup = (async () => {
            let descendants = [];
            try {
                descendants = await captureDescendantGroups(this.child.pid ?? 0);
            }
            catch {
                this.logger.warn('Could not inspect app-server descendant groups before shutdown');
            }
            const signalDescendants = async (signal) => {
                try {
                    await signalDescendantGroups(descendants, signal);
                }
                catch {
                    this.logger.warn({ signal }, 'Could not signal verified app-server descendant groups');
                }
            };
            await signalDescendants('SIGTERM');
            const signalled = this.signalOwnedGroup('SIGTERM');
            if (signalled || descendants.length) {
                // Parent exit is not proof that its children exited. Await the grace
                // period before escalating the owned group, even after parent close.
                const deadline = Date.now() + (this.options.killGraceMs ?? 1_000);
                while ((this.groupAlive() || descendants.length > 0) && Date.now() < deadline) {
                    await new Promise(resolve => setTimeout(resolve, 25));
                }
                await signalDescendants('SIGKILL');
                if (this.groupAlive()) {
                    this.signalOwnedGroup('SIGKILL');
                }
            }
            const exit = await this.exitPromise;
            await this.reportResources('closed');
            return exit;
        })();
        return this.cleanup;
    }
    async reportResources(phase) {
        const resources = await readProcessGroupResources(this.child.pid ?? 0);
        this.logger.info({ sessionKey: this.options.sessionKey, phase, ...resources }, 'Codex owned process resources');
    }
    groupAlive() {
        if (!this.child.pid) {
            return false;
        }
        if (process.platform === 'win32') {
            return this.child.exitCode === null && this.child.signalCode === null;
        }
        try {
            process.kill(-this.child.pid, 0);
            return true;
        }
        catch (error) {
            return error.code !== 'ESRCH';
        }
    }
    signalOwnedGroup(signal) {
        if (!this.child.pid) {
            return false;
        }
        try {
            if (process.platform === 'win32') {
                return this.child.kill(signal);
            }
            process.kill(-this.child.pid, signal);
            return true;
        }
        catch (error) {
            if (error.code === 'ESRCH') {
                return false;
            }
            // macOS can report EPERM while a dying group's final member is reaped.
            // Keep teardown idempotent; record a real signaling failure for operators.
            this.logger.warn({ pid: this.child.pid, signal, code: error.code }, 'Could not signal owned app-server process group');
            return signal !== 'SIGKILL';
        }
    }
    getStderrTail() {
        return this.stderrTail;
    }
    cancelUserInputs(threadId, turnId) {
        for (const [id, input] of this.inputs) {
            if (input.params.threadId === threadId && input.params.turnId === turnId) {
                this.cancelInput(id, 'Turn interrupted');
            }
        }
    }
    write(message) {
        this.child.stdin.write(`${JSON.stringify(message)}\n`, (error) => {
            if (error) {
                this.failAll(error);
            }
        });
    }
    receive(line) {
        let message;
        try {
            const parsed = JSON.parse(line);
            if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
                return;
            }
            message = parsed;
        }
        catch {
            return;
        }
        this.logger.debug({ source: 'stdout', eventType: message.method ?? 'response', requestId: message.id }, 'Codex app-server event');
        if (message.id !== undefined && message.method) {
            if (message.method === 'item/tool/requestUserInput' && this.options.onUserInput) {
                this.receiveUserInput(message.id, message.params);
                return;
            }
            if (message.method === 'item/tool/call' && this.options.onDynamicToolCall) {
                this.receiveDynamicToolCall(message.id, message.params);
                return;
            }
            // Tool and approval requests require an explicit policy integration.
            // Rejecting is fail-closed; silently ignoring would hang the turn.
            this.write({
                jsonrpc: '2.0',
                id: message.id,
                error: { code: -32601, message: `Unsupported app-server request: ${message.method}` },
            });
            return;
        }
        if (message.id !== undefined) {
            const waiter = this.pending.get(message.id);
            if (!waiter) {
                return;
            }
            this.pending.delete(message.id);
            clearTimeout(waiter.timer);
            if (message.error) {
                waiter.reject(new CodexAppServerRpcError(message.error.code, message.error.message));
            }
            else {
                waiter.resolve(message.result);
            }
            return;
        }
        if (message.method) {
            const event = message.params;
            if (message.method === 'serverRequest/resolved' && event?.requestId !== undefined) {
                if (this.inputs.get(event.requestId)?.params.threadId === event.threadId) {
                    this.cancelInput(event.requestId, undefined, 'resolved');
                }
            }
            if (message.method === 'turn/completed' && event?.threadId && event.turn?.id) {
                for (const [id, input] of this.inputs) {
                    if (input.params.threadId === event.threadId && input.params.turnId === event.turn.id) {
                        this.cancelInput(id, undefined, 'turn-ended');
                    }
                }
                for (const [id, call] of this.dynamicCalls) {
                    if (call.threadId === event.threadId && call.turnId === event.turn.id) {
                        this.cancelDynamicToolCall(id, 'Turn ended before the host tool completed');
                    }
                }
            }
            try {
                this.options.onNotification?.(message.method, message.params);
            }
            catch (error) {
                this.failAll(error instanceof Error ? error : new Error(String(error)));
                void this.close();
            }
        }
    }
    failAll(error) {
        this.acceptingRequests = false;
        for (const id of this.inputs.keys()) {
            this.cancelInput(id, undefined, 'closed');
        }
        for (const call of this.dynamicCalls.values()) {
            call.abort.abort('closed');
        }
        this.dynamicCalls.clear();
        for (const waiter of this.pending.values()) {
            clearTimeout(waiter.timer);
            waiter.reject(error);
        }
        this.pending.clear();
    }
    cancelInput(id, replyError, reason = 'cancelled') {
        const input = this.inputs.get(id);
        if (!input) {
            return;
        }
        this.inputs.delete(id);
        clearTimeout(input.timer);
        input.abort.abort(reason);
        if (replyError && this.acceptingRequests && !input.writing) {
            this.write({ jsonrpc: '2.0', id, error: { code: -32800, message: replyError } });
        }
    }
    receiveDynamicToolCall(id, raw) {
        if (!this.acceptingRequests) {
            return;
        }
        if (this.seenDynamicCallIds.has(id)) {
            return;
        }
        if (this.dynamicCalls.size >= 1000 || this.seenDynamicCallIds.size >= 1000) {
            this.write({ jsonrpc: '2.0', id, result: this.dynamicToolFailure('Too many dynamic tool calls in this session') });
            return;
        }
        if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
            this.write({ jsonrpc: '2.0', id, error: { code: -32602, message: 'Unsupported dynamic tool request shape' } });
            return;
        }
        const params = raw;
        if (typeof params.callId !== 'string' || typeof params.threadId !== 'string' || typeof params.turnId !== 'string'
            || typeof params.tool !== 'string' || !('arguments' in params)
            || (params.namespace !== undefined && params.namespace !== null && typeof params.namespace !== 'string')) {
            this.write({ jsonrpc: '2.0', id, error: { code: -32602, message: 'Unsupported dynamic tool request shape' } });
            return;
        }
        this.seenDynamicCallIds.add(id);
        const pending = { threadId: params.threadId, turnId: params.turnId, abort: new AbortController(), writing: false };
        this.dynamicCalls.set(id, pending);
        const request = {
            requestId: id,
            callId: params.callId,
            threadId: params.threadId,
            turnId: params.turnId,
            ...(params.namespace !== undefined ? { namespace: params.namespace } : {}),
            tool: params.tool,
            arguments: params.arguments,
            signal: pending.abort.signal,
        };
        void Promise.resolve().then(() => this.options.onDynamicToolCall?.(request)).then(result => this.respondToDynamicToolCall(id, pending, result ?? this.dynamicToolFailure('Host tool handler returned no result')), error => this.respondToDynamicToolCall(id, pending, this.dynamicToolFailure(error instanceof Error ? error.message : String(error))));
    }
    respondToDynamicToolCall(id, pending, result) {
        if (this.dynamicCalls.get(id) !== pending || pending.writing || !this.acceptingRequests) {
            return;
        }
        pending.writing = true;
        this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`, error => {
            if (this.dynamicCalls.get(id) === pending) {
                this.dynamicCalls.delete(id);
            }
            if (error) {
                this.failAll(error);
            }
        });
    }
    cancelDynamicToolCall(id, message) {
        const pending = this.dynamicCalls.get(id);
        if (!pending) {
            return;
        }
        pending.abort.abort('turn-ended');
        this.respondToDynamicToolCall(id, pending, this.dynamicToolFailure(message));
    }
    dynamicToolFailure(message) {
        return { contentItems: [{ type: 'inputText', text: message }], success: false };
    }
    receiveUserInput(id, raw) {
        if (!this.acceptingRequests) {
            return;
        }
        // A duplicated server request must not create two actionable cards or replies.
        if (this.seenInputIds.has(id)) {
            return;
        }
        let params;
        try {
            if (!(typeof id === 'string' && id.length <= 200) && !Number.isSafeInteger(id)) {
                throw new Error('Invalid ID');
            }
            params = parseAgentInputParams(raw);
        }
        catch {
            this.write({ jsonrpc: '2.0', id, error: { code: -32602, message: 'Unsupported user-input request shape' } });
            return;
        }
        if (this.seenInputIds.size >= 1000) {
            this.write({ jsonrpc: '2.0', id, error: { code: -32603, message: 'Too many user-input requests in this session' } });
            return;
        }
        this.seenInputIds.add(id);
        const abort = new AbortController();
        const timer = setTimeout(() => this.cancelInput(id, 'User input expired without an answer', 'expired'), this.options.userInputTimeoutMs ?? 15 * 60_000);
        timer.unref();
        const pending = { params, abort, timer, writing: false };
        this.inputs.set(id, pending);
        const request = { ...params, requestId: id, signal: abort.signal, respond: async (value) => {
                if (this.inputs.get(id) !== pending || pending.writing || !this.acceptingRequests) {
                    throw new Error('User-input request is no longer active');
                }
                const answers = validateAgentInputAnswers(params, value);
                pending.writing = true;
                try {
                    await new Promise((resolve, reject) => {
                        this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, result: { answers } })}\n`, error => error ? reject(new Error('User-input response delivery failed')) : resolve());
                    });
                    clearTimeout(timer);
                    this.inputs.delete(id);
                    // #5404: serverRequest/resolved may be processed while this write's
                    // completion callback is still pending (the server typically resolves
                    // because our answer landed). The bytes WERE delivered, so a 'resolved'
                    // abort must not turn the successful write into a delivery failure.
                    if (abort.signal.aborted && abort.signal.reason !== 'resolved') {
                        throw new Error('User-input response delivery failed');
                    }
                }
                catch {
                    this.cancelInput(id, undefined, 'unavailable');
                    throw new Error('User-input response delivery failed');
                }
            } };
        // Keep the JSON-RPC reader free to process turn completion and cancellation.
        void Promise.resolve().then(() => {
            if (!abort.signal.aborted) {
                return this.options.onUserInput?.(request);
            }
            return undefined;
        }).catch(() => this.cancelInput(id, 'User-input channel unavailable', 'unavailable'));
    }
    reportExit(exit) {
        if (this.exitReported) {
            return;
        }
        this.exitReported = true;
        this.resolveExit(exit);
        try {
            this.options.onExit?.(exit);
        }
        catch {
            // Exit observers are diagnostic/lifecycle hooks; never escape an event handler.
        }
    }
}

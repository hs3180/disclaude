import { assertToolOptions } from '../../tools.js';
import { readStallPolicy } from '../stall-policy.js';
/**
 * Codex CLI Agent Provider (Issue #4629 skeleton + #4630 exec bridge +
 * #4628 sessions & auth).
 *
 * S1 (#4629): registry/config/validation — fail-fast environment checks
 * (binary on PATH, OAuth auth.json under CODEX_HOME).
 * S2 (#4630): queryStream — each user input spawns one `codex exec --json`
 * subprocess (codex-runner.ts) whose JSONL ThreadEvents are adapted
 * (exec-adapter.ts) onto the unified AgentMessage stream. The bridge mirrors
 * the pi queryStream architecture (#4386 part 3/5): queue+wake consumer
 * loop, detached input pump, and the shared no-content-progress stall
 * watchdog seam (#4550 pattern, env-tunable DISCLAUDE_STALL_TIMEOUT_MS).
 * S3 (#4628): multi-turn continuity + auth lifecycle. Session semantics:
 * ChatAgent keeps ONE queryStream per chatId and `/reset` closes its input
 * generator, so the chatId→session map IS this queryStream's closure state —
 * the thread_id of the last SUCCESSFUL turn (`resumeThreadId`) is replayed
 * as `codex exec resume <id>` on every follow-up turn; tearing the stream
 * down (reset, idle GC via ChatAgent's per-chatId agent cleanup) drops it,
 * and the next queryStream starts a fresh session. Rollout files live in
 * codex's own storage (~/.codex/sessions) — disclaude passes the id through
 * and never reads/GCs them. If codex reports the rollout gone
 * (isCodexResumeTargetMissing), the target is cleared so the next turn
 * self-heals into a fresh session instead of bricking the chat until /reset.
 *
 * Auth: codex owns credentials entirely (auth.json under CODEX_HOME, written
 * by the one-time interactive `codex login`) — disclaude stores nothing and
 * only detects failure signatures (isCodexAuthFailure: stdout error events +
 * stderr 401/token-expired) to tell the user to re-run `codex login`.
 *
 * S4 (#4631): permission gate → sandbox mapping. codex exec is headless
 * (no approval axis), so the disclaude permission policy maps onto the one
 * available axis — sandbox_mode — via sandbox-policy.ts: the normal Codex
 * policy → workspace-write, 'default' (ask) → read-only (fail closed), the
 * explicit `agent.fullAccess` switch → danger-full-access, and the
 * `agent.codexSandbox` override is honored. Mutation denylist entries cap at
 * read-only, and policies codex cannot honor (WebSearch deny) throw with a
 * clear error instead of silently violating policy.
 *
 * S5 (#4632): quota observability + limit degrade. Every turn.completed
 * usage lands in one structured info log (per-turn + process-wide
 * cumulative, getQuotaStats()); usage-limit failures (isCodexUsageLimit)
 * degrade to a friendly window-reset notice instead of raw exit noise, and
 * the failed turn latches nothing — the anchor survives, so the next
 * message after the window reset resumes the same conversation, no restart.
 */
import { accessSync, constants, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { createLogger } from '../../../utils/logger.js';
import { Config } from '../../../config/index.js';
import { isReasoningEffort, } from '../../../config/codex-settings.js';
import { withCodexSourceCitations } from './source-citations.js';
import { CodexExecRunner, } from './codex-runner.js';
import { resolveCodexSandboxPolicy } from './sandbox-policy.js';
import { CodexSessionGovernor } from './session-governor.js';
import { CodexWeeklyQuotaLedger } from './weekly-quota.js';
import { reserveLlmSession } from '../../llm-session-limit.js';
import { CodexAppServerLifecycle, CodexNoActiveTurnError } from './app-server-lifecycle.js';
import { LiveInputRejectedError } from '../../live-input.js';
import { CodexAppServerRequestTimeoutError, CodexAppServerRpcError, CodexThreadResumeAbandonedError, codexThreadResumeTimeoutHint, } from './app-server-transport.js';
import { createCodexDynamicToolRegistry } from './dynamic-tools.js';
import { AgentInputDeliveryError } from '../../user-input.js';
import { CodexAsyncUserInput, CodexAsyncInputDeliveryError } from './async-user-input.js';
import { adaptCodexEvent, classifyCodexEvent, isCodexAuthFailure, isCodexResumeTargetMissing, isCodexUsageLimit, isCodexWriterConflict, userInputText, } from './exec-adapter.js';
import { codexNativeSkillRoots } from './skill-sources.js';
import { CODEX_OVERLOAD_MAX_RETRIES, CODEX_OVERLOAD_MAX_WAIT_MS, codexOverloadRetryDelay, readCodexOverloadFailure, waitForCodexOverloadRetry, codexCapacityRecoveryDelay, readCodexCapacityRecoveryPolicy, codexWriterConflictRetryDelay, readCodexWriterConflictPolicy, isCodexCapacityFailure, alignCodexCapacityWait, recordCodexCapacityCooldown } from './overload-policy.js';
const logger = createLogger('CodexAgentProvider');
/**
 * Issue #5452: codex reports exactly this message when a single generation
 * hits the output cap ("Incomplete response returned, reason:
 * max_output_tokens") — in the production case with an abnormally swollen
 * tool input (353k chars, one placeholder repeated 8k times) after several
 * tool calls had already succeeded. Unlike an overload this is NEVER
 * retried: the turn already made progress and a replay would repeat
 * external side effects. Classification only swaps the failure receipt and
 * attaches bounded telemetry; the terminatedReason stays 'turn_failed' so
 * ChatAgent's existing failure accounting is untouched.
 */
const CODEX_OUTPUT_LIMIT_TEXT = /Incomplete response returned, reason:\s*max_output_tokens/i;
/**
 * #5801: consecutive `thread/resume` timeouts a session tolerates before the
 * provider stops resuming that thread and fails fast with a /reset hint.
 * Each timeout costs the user the full request timeout (30s); the issue
 * timeline was three identical waits for one dead thread. Two keeps a single
 * transient stall recoverable while bounding the wait; forgetSession (/reset)
 * and a successful resume both clear the count.
 */
export const CODEX_RESUME_TIMEOUT_CAP = 2;
function readCodexOutputLimitFailure(error) {
    const message = error && typeof error === 'object'
        ? error.message : undefined;
    return typeof message === 'string' && CODEX_OUTPUT_LIMIT_TEXT.test(message)
        ? { message }
        : undefined;
}
/**
 * Bounded, sanitized usage read for the output-limit telemetry (#5452):
 * finite numbers only; fields the backend does not expose stay absent —
 * the receipt must be able to say "unavailable", never invent values.
 */
function readCodexOutputLimitUsage(usage) {
    if (!usage || typeof usage !== 'object') {
        return undefined;
    }
    const source = usage;
    const finite = (value) => typeof value === 'number' && Number.isFinite(value) ? value : undefined;
    const mapped = {
        inputTokens: finite(source.input_tokens),
        cachedInputTokens: finite(source.cached_input_tokens),
        outputTokens: finite(source.output_tokens),
        reasoningOutputTokens: finite(source.reasoning_output_tokens),
    };
    return Object.values(mapped).some(value => value !== undefined) ? mapped : undefined;
}
/**
 * Bounded, sanitized last-tool probe (#5452): kind/status/input LENGTH only —
 * never the tool text itself (the swollen input is diagnostic by its size,
 * and full payloads/credentials must not reach logs or receipts).
 */
function describeToolItemForOutputLimit(item) {
    if (!item || typeof item !== 'object') {
        return undefined;
    }
    const source = item;
    const kind = typeof source.type === 'string' ? source.type : undefined;
    if (!kind) {
        return undefined;
    }
    const status = typeof source.status === 'string' ? source.status : undefined;
    const command = typeof source.command === 'string' ? source.command : undefined;
    const argumentsLength = source.arguments && typeof source.arguments === 'object'
        ? JSON.stringify(source.arguments).length : undefined;
    const inputLength = command !== undefined ? command.length : argumentsLength;
    return { kind, ...(status !== undefined ? { status } : {}), ...(inputLength !== undefined ? { inputLength } : {}) };
}
/**
 * #5468 recovery input: sent as the next turn on the SAME thread after an
 * explicit capacity failure that already produced output or tool calls. It is
 * a continuation instruction, never a replay of the original request — the
 * thread keeps the latest user requirements and results, and the model must
 * verify uncertain external operations instead of blindly repeating them.
 */
const CODEX_CAPACITY_RECOVERY_INSTRUCTION = '上一回合因模型容量暂时不足而中止。沿用本线程的最新用户要求和已有结果，继续尚未完成的工作。先核对未完成的工具或进程；已经成功的外部操作不要重复，结果不明的先查询确认。保留原有权限范围。';
/** Start a fresh thread before the next turn after a resume reaches this size. */
export const DEFAULT_MAX_RESUME_INPUT_TOKENS = 100_000;
/**
 * Actionable re-auth notice (#4628): codex's ChatGPT login expired/revoked —
 * only a human re-running the interactive `codex login` can fix it, so the
 * message says exactly that (disclaude never touches credentials itself).
 */
const REAUTH_NOTICE = '🔴 Codex 登录已失效（401 / 令牌过期）——请在运行 disclaude 的机器上执行 `codex login` 重新完成 Sign in with ChatGPT 授权，然后重发消息即可（当前消息未被处理）。';
/**
 * Notice when the resume target vanished on codex's side (#4628): the bridge
 * drops the dead thread id and the NEXT turn starts a fresh session.
 */
const RESUME_TARGET_GONE_NOTICE = '⚠️ Codex 会话记录已不存在（可能被清理），已自动切换新会话——请重发你的问题，将从全新上下文开始（无此前对话内容）。';
/**
 * Occupied-state notice (#5429): another live writer holds this thread's
 * writer lock. The bridge NEVER deletes the lock or signals the holder
 * (teardown touches only processes it spawned itself); it can only hold the
 * request, wait, and — once the bounded wait is spent — hand the original
 * error back so the human decides (close the other window, or resend later).
 */
const WRITER_CONFLICT_NOTICE = '🔒 Codex 会话正被另一个写入方占用（线程写入锁被其他窗口/进程持有，已自动等待仍未释放）。本次请求未被执行、对话上下文未受影响——请稍后重发，或先结束占用该会话的窗口。原始错误：';
/**
 * Friendly usage-limit degrade (#4632, S5): the ChatGPT plan's rolling
 * window (5h + weekly) is spent. Recovers WITHOUT a restart — the failed
 * turn latches nothing, the conversation anchor survives, and the next
 * message after the window reset resumes the same session.
 */
/**
 * Eviction notice (S7, #4634): LRU-governed teardown, delivered as a
 * result with terminatedReason 'evicted' so ChatAgent finishes cleanly and
 * does NOT auto-restart (the evicted chat re-registers lazily on its next
 * message and resumes the stashed thread).
 */
const USAGE_LIMIT_NOTICE = '📊 Codex 用量已达上限（ChatGPT 订阅的 5 小时/周滚动窗口限额）。无需重启——窗口重置后直接重发消息即可自动恢复，当前对话上下文会保留。';
/**
 * Issue #5338 / T-097: the two LLM access methods of the codex runtime.
 * `chatgpt` = the Codex CLI's own ChatGPT login + subscription quota (no API
 * key); `api` = a compatible API connection injected as an upstream Codex
 * `model_providers` entry. Failure surfaces stay method-specific — a missing
 * or rejected API credential is never reported as a ChatGPT login problem,
 * and vice versa.
 */
const LOGIN_MISSING_ERROR = 'CodexAgentProvider: llms.<name> uses via: chatgpt (the Codex-managed ChatGPT login), but no login was found — run `codex login` (Sign in with ChatGPT) on the machine running disclaude and resend; set CODEX_HOME if it is installed elsewhere. This binding has no API credential to fall back to.';
/** API-access counterpart of the 401 notice: a provider credential problem. */
const API_CREDENTIAL_NOTICE = '🔴 API 凭据被拒绝（401 / 未授权）——本接入方式使用 llms.<name>.api 的兼容 API 连接。请检查该 apiKey 引用的环境变量是否持有有效凭据、对应账号是否可用，然后重发消息（当前消息未被处理）。这与 Codex ChatGPT 登录无关，无需执行 codex login。';
/** API-access counterpart of the usage-limit degrade (quota lives at the provider, not the ChatGPT plan). */
const API_QUOTA_NOTICE = '📊 API 用量/额度受限（llms.<name>.api 指向的服务商限额）。无需重启——额度恢复后直接重发消息即可继续，当前对话上下文会保留。';
/**
 * Upstream Codex config keys the API access method drives (Issue #5338). The
 * `disclaude_api` id is namespaced so it cannot be confused with the CLI's
 * built-in provider ids or user config: disclaude's own config surface stays
 * `llms.<name>.via/api` and never reuses the upstream `model_provider` name.
 */
const CODEX_MODEL_PROVIDER_ID = 'disclaude_api';
/** Child-env variable the injected provider reads its credential from. */
const CODEX_API_KEY_ENV = 'DISCLAUDE_CODEX_API_KEY';
/**
 * Build the `-c key=value` overrides that point the Codex CLI at the bound
 * compatible API provider instead of the ChatGPT backend. Values are TOML —
 * strings stay quoted so URLs keep their shape.
 */
export function codexModelProviderArgs(api) {
    return [
        '-c',
        `model_provider="${CODEX_MODEL_PROVIDER_ID}"`,
        '-c',
        `model_providers.${CODEX_MODEL_PROVIDER_ID}.name="disclaude llms api binding"`,
        '-c',
        `model_providers.${CODEX_MODEL_PROVIDER_ID}.base_url="${api.baseUrl ?? ''}"`,
        '-c',
        `model_providers.${CODEX_MODEL_PROVIDER_ID}.env_key="${CODEX_API_KEY_ENV}"`,
        // The codex runtime speaks the OpenAI Responses wire API on API access;
        // config validation already rejects anthropic-protocol bindings.
        '-c',
        `model_providers.${CODEX_MODEL_PROVIDER_ID}.wire_api="responses"`,
    ];
}
/** Actionable binary-missing error (thrown synchronously by queryStream). */
const BINARY_MISSING = (pathValue) => `CodexAgentProvider: codex CLI binary not found on PATH "${pathValue}" — install it first: ` +
    '`npm install -g @openai/codex`, then complete `codex login` (Sign in with ChatGPT).';
/** The file Codex CLI writes after a successful `codex login` (OAuth). */
const AUTH_FILE = 'auth.json';
export class CodexAgentProvider {
    name = 'codex';
    version = '0.6.0-forget-session';
    env;
    model;
    modelSource;
    reasoningEffort;
    reasoningEffortSource;
    sandboxOverride;
    fullAccess;
    networkAccess;
    maxResumeInputTokens;
    builtinRoot;
    transportMode;
    /** #5505: app-server JSON-RPC timeout passthrough (default 30s). */
    appServerRequestTimeoutMs;
    appServerRoutes = new Map();
    appServerLifecycles = new Map();
    appServerStops = new Map();
    appServerThreadIds = new Map();
    /** #5801: consecutive thread/resume timeouts per sessionKey, for its current thread. */
    appServerResumeTimeouts = new Map();
    appServerDynamicToolSignatures = new Map();
    /** Cumulative quota counters (S5, #4632) — see CodexQuotaStats. */
    quota = {
        turnsCompleted: 0,
        inputTokens: 0,
        cachedInputTokens: 0,
        outputTokens: 0,
        reasoningOutputTokens: 0,
    };
    /**
     * Process-wide session/run governor (S7, #4634). The provider is a cached
     * singleton per process (factory), so its caps bound the whole process.
     */
    governor;
    llmGovernors = new Map();
    /**
     * Weekly-quota ledger + tiered fresh-session admission (#5607). Instance
     * state on the process-cached provider, mirroring quota/governor — every
     * chatId shares the same subscription windows.
     */
    weeklyQuota;
    sessionGovernor(options) {
        const limit = options.llmSessionLimit;
        if (!limit) {
            return this.governor;
        }
        let governor = this.llmGovernors.get(limit.name);
        if (!governor) {
            governor = new CodexSessionGovernor({ maxActiveSessions: limit.maxConcurrentSessions });
            this.llmGovernors.set(limit.name, governor);
        }
        return governor;
    }
    managesLlmSessionLimit(options) {
        return (options.codexRuntime ? options.codexRuntime.transport ?? 'exec' : this.transportMode) === 'app-server';
    }
    /**
     * Evicted-session thread stash (S7): sessionKey → thread_id, written ONLY
     * by the eviction hook. An evicted chat's next queryStream resumes its
     * codex conversation instead of losing context. Normal teardown (user
     * /reset, idle GC) deliberately does NOT stash — reset means reset.
     */
    threadStash = new Map();
    /** Anonymous-stream key counter (queryStream without options.sessionKey). */
    anonSessionCounter = 0;
    disposed = false;
    constructor(options = {}) {
        this.env = options.env ?? process.env;
        this.model = options.model ?? (Config.CODEX_MODEL || undefined);
        this.modelSource = options.modelSource ?? Config.CODEX_MODEL_SOURCE;
        this.reasoningEffort = options.reasoningEffort ?? Config.CODEX_REASONING_EFFORT;
        this.reasoningEffortSource = options.reasoningEffortSource ?? Config.CODEX_REASONING_EFFORT_SOURCE;
        this.sandboxOverride = options.sandboxOverride;
        this.fullAccess = options.fullAccess ?? false;
        this.networkAccess = options.networkAccess ?? true;
        this.maxResumeInputTokens = options.maxResumeInputTokens ?? DEFAULT_MAX_RESUME_INPUT_TOKENS;
        this.builtinRoot = options.builtinsDir ?? Config.getBuiltinsDir();
        this.transportMode = options.transport ?? 'exec';
        this.appServerRequestTimeoutMs = options.requestTimeoutMs;
        this.governor = new CodexSessionGovernor({
            maxActiveSessions: options.maxActiveSessions,
            maxConcurrentRuns: options.maxConcurrentRuns,
        });
        this.weeklyQuota = new CodexWeeklyQuotaLedger(options.weeklyQuota, options.quotaClock);
    }
    configureChat(hooks) {
        return {
            ...hooks,
            messageBuilderOptions: withCodexSourceCitations(hooks.messageBuilderOptions),
        };
    }
    // --------------------------------------------------------------------------
    // Provider information
    // --------------------------------------------------------------------------
    getInfo(config) {
        if (this.disposed) {
            return {
                name: this.name,
                version: this.version,
                available: false,
                unavailableReason: 'Provider has been disposed',
            };
        }
        const problems = [];
        if (!this.findCodexBinary()) {
            problems.push('codex CLI binary not found on PATH — install it first: `npm install -g @openai/codex` (https://developers.openai.com/codex/cli)');
        }
        // Issue #5338: auth.json is only the credential of the chatgpt access
        // method. An API binding (llms.<name>.via: api) carries its own
        // credential and must not be reported broken for a missing ChatGPT login.
        if (config?.llmVia !== 'api' && !this.hasAuth()) {
            problems.push('Codex ChatGPT login missing (OAuth not completed) — llms.<name>.via chatgpt needs it: run `codex login` (Sign in with ChatGPT); set CODEX_HOME if it is installed elsewhere. A via: api binding carries its own credential and needs no login');
        }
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
    /**
     * Cumulative quota counters for this process (Issue #4632, S5) —
     * turn/token consumption across every chatId, ready for /status wiring.
     * Returns a copy; the caller cannot mutate provider state.
     */
    getQuotaStats() {
        return { ...this.quota };
    }
    /**
     * Session/run governance snapshot for this process (Issue #4634, S7):
     * active sessions, running/queued exec children, eviction count, caps.
     * /status-ready; also the runtime admin surface via setGovernanceLimits.
     */
    getGovernanceStats() {
        const stats = this.governor.getStats();
        if (this.llmGovernors.size && !stats.activeSessions) {
            stats.maxActiveSessions = 0;
        }
        for (const governor of this.llmGovernors.values()) {
            const scoped = governor.getStats();
            stats.activeSessions += scoped.activeSessions;
            stats.evictedSessions += scoped.evictedSessions;
            stats.maxActiveSessions += scoped.maxActiveSessions;
        }
        return stats;
    }
    /** Runtime cap change (admin/test surface, Issue #4634). */
    setGovernanceLimits(limits) {
        this.governor.setLimits(limits);
    }
    /**
     * /status lines for the weekly-quota ledger (#5607 rework) — upstream
     * rate-limit window readings (used_percent vs window time progress),
     * admission mode/verdict, and any latched real-limit calibration.
     * Readings are upstream facts; only their freshness is process-local.
     * Optional interface capability; other providers do not implement it.
     */
    getStatusExtra() {
        return this.weeklyQuota.formatStatusLines();
    }
    /**
     * Forget a chat's provider-side session state (Issue #4644) — the optional
     * capability ChatAgent / the agent pool invoke on /reset.
     *
     * Clears BOTH:
     * - the governor registration, so the session can never be LRU-evicted
     *   later (the eviction hook would re-stash the anchor AFTER this clear —
     *   resurrecting the reset-away conversation, the #4644 window);
     * - the evicted-thread stash, so the chat's next stream starts a fresh
     *   codex conversation even when no stream was alive at reset time (the
     *   stream-teardown stash-clear only covers non-evicted streams).
     *
     * Idempotent; unknown keys are a no-op.
     */
    forgetSession(sessionKey) {
        this.appServerStops.get(sessionKey)?.();
        void this.appServerLifecycles.get(sessionKey)?.close();
        this.appServerLifecycles.delete(sessionKey);
        this.appServerThreadIds.delete(sessionKey);
        this.appServerResumeTimeouts.delete(sessionKey);
        this.appServerDynamicToolSignatures.delete(sessionKey);
        let hadRegistration = this.governor.forgetSession(sessionKey);
        for (const governor of this.llmGovernors.values()) {
            hadRegistration = governor.forgetSession(sessionKey) || hadRegistration;
        }
        const hadStash = this.threadStash.delete(sessionKey);
        if (hadRegistration || hadStash) {
            logger.info({ sessionKey, hadRegistration, hadStash }, 'codex session forgotten on reset — governor registration + evicted-thread stash cleared (Issue #4644)');
        }
    }
    // --------------------------------------------------------------------------
    // Query — Issue #4630 (S2): codex exec subprocess bridge
    // --------------------------------------------------------------------------
    queryStream(input, options) {
        assertToolOptions(options);
        if (this.disposed) {
            throw new Error('Provider has been disposed');
        }
        // Fail fast with an actionable message — same contract as pi's missing
        // streamFn check (#4386 part 3): the environment problem is knowable at
        // call time, so it must not surface as a cryptic mid-stream ENOENT.
        const binary = this.findCodexBinary();
        if (!binary) {
            throw new Error(BINARY_MISSING(this.env.PATH ?? ''));
        }
        // ── LLM access method (Issue #5338 / T-097) ─────────────────────────
        // `via: chatgpt` authenticates through the Codex CLI's own ChatGPT login
        // (auth.json under CODEX_HOME); `via: api` injects the bound compatible
        // API connection as an upstream model_providers entry instead. The two
        // planes never mix: an explicit chatgpt binding fails fast on a missing
        // login, an API binding fails fast on a missing endpoint/credential —
        // neither silently degrades into the other. Absent codexRuntime (direct
        // SDK callers, pre-binding tests) keeps the legacy ChatGPT-only shape.
        const runtimeVia = options.codexRuntime?.llmVia;
        if (runtimeVia === 'api' && !options.codexRuntime?.api) {
            throw new Error('CodexAgentProvider: llms.<name>.via api declares API access, but no compatible API connection reached the runtime — llms.<name>.api with protocol, baseUrl and credential reference is required; the binding is never silently served by the ChatGPT login');
        }
        const accessApi = runtimeVia === 'api'
            ? options.codexRuntime?.api
            : undefined;
        const accessVia = accessApi ? 'api' : 'chatgpt';
        if (runtimeVia === 'chatgpt' && !this.hasAuth()) {
            throw new Error(LOGIN_MISSING_ERROR);
        }
        if (accessApi) {
            if (!accessApi.baseUrl || !accessApi.baseUrl.trim()) {
                throw new Error('CodexAgentProvider: API access on the codex runtime requires llms.<name>.api.baseUrl (the upstream Codex model provider needs an endpoint); no ChatGPT fallback applies');
            }
            if (!accessApi.apiKey?.trim()) {
                throw new Error('CodexAgentProvider: the credential referenced by llms.<name>.api.apiKey is missing or empty — set it in the service environment; API access never falls back to the ChatGPT login');
            }
        }
        const modelProviderConfigArgs = accessApi ? codexModelProviderArgs(accessApi) : [];
        const queryModel = options.model?.trim();
        const queryEnvironmentModel = options.env?.CODEX_MODEL?.trim();
        const providerEnvironmentModel = this.env.CODEX_MODEL?.trim();
        const configuredModel = this.model;
        const selectedModel = queryModel || queryEnvironmentModel || providerEnvironmentModel || configuredModel;
        const codexModel = selectedModel || undefined;
        const modelSource = !codexModel
            ? 'codex-cli-default'
            : queryModel
                ? queryModel === configuredModel ? this.modelSource : 'AgentQueryOptions.model'
                : queryEnvironmentModel
                    ? 'query CODEX_MODEL'
                    : providerEnvironmentModel
                        ? 'environment'
                        : this.modelSource;
        const rawEffort = options.reasoningEffort ?? options.env?.CODEX_REASONING_EFFORT?.trim() ??
            this.env.CODEX_REASONING_EFFORT?.trim() ??
            (Object.hasOwn(options, 'reasoningEffort') ? undefined : this.reasoningEffort);
        if (rawEffort && !isReasoningEffort(rawEffort)) {
            throw new Error('Codex reasoning effort must be one of: minimal, low, medium, high, xhigh, max, ultra');
        }
        const requestedEffort = rawEffort;
        const reasoningEffortSource = !requestedEffort
            ? 'codex-cli-model-default'
            : options.reasoningEffort
                ? 'AgentQueryOptions.reasoningEffort'
                : options.env?.CODEX_REASONING_EFFORT?.trim()
                    ? 'query CODEX_REASONING_EFFORT'
                    : this.env.CODEX_REASONING_EFFORT?.trim()
                        ? 'environment'
                        : this.reasoningEffortSource;
        logger.info({
            model: codexModel ?? 'codex-cli-default',
            modelSource,
            reasoningEffort: requestedEffort ?? null,
            reasoningEffortSource,
        }, 'resolved Codex run model settings');
        // Permission gate → sandbox level (Issue #4631, S4): resolved once per
        // stream (options are constant across turns); throws synchronously with
        // an actionable message when the policy cannot be honored headlessly
        // (e.g. an invalid permissionMode) — same fail-fast contract as the
        // binary check above.
        const native = options.codexRuntime;
        const configuredFullAccess = native ? native.fullAccess ?? false : this.fullAccess;
        const networkAccess = native ? native.networkAccess ?? true : this.networkAccess;
        const sandboxDecision = resolveCodexSandboxPolicy(options, native ? native.sandbox : this.sandboxOverride, configuredFullAccess);
        logger.info({
            sandbox: sandboxDecision.sandbox,
            permissionMode: sandboxDecision.sandbox === 'danger-full-access' ? 'full-access' : 'sandboxed',
            reasons: sandboxDecision.reasons,
        }, 'codex sandbox policy resolved (Issue #4631): permission gate → codex exec sandbox');
        if (configuredFullAccess) {
            logger.warn({
                permissionMode: sandboxDecision.sandbox === 'danger-full-access' ? 'full-access' : 'sandboxed',
                sandbox: sandboxDecision.sandbox,
            }, sandboxDecision.sandbox === 'danger-full-access'
                ? 'Codex full-access mode is enabled by the selected agent.fullAccess=true; commands and workspace mutations are unrestricted'
                : 'Codex full-access was requested but the sandbox policy remains enforced');
        }
        if ((native ? native.transport ?? 'exec' : this.transportMode) === 'app-server') {
            return this.queryAppServer(input, options, sandboxDecision.sandbox, binary, codexModel, requestedEffort, accessVia, accessApi);
        }
        // Native skill discovery (#5520, following #5546): codex exec has NO
        // mechanism to register Disclaude-managed skill directories. Native extra
        // roots exist only on the app-server protocol (skills/extraRoots/set,
        // verified with Codex CLI 0.140.0-0.164.0; offline probes on 0.151.0 show
        // exec natively scans only <cwd>/.codex/skills and $CODEX_HOME/skills,
        // with no flag, env var or config override for extra roots). Fail fast
        // with the supported alternative — never inject a fabricated skills
        // manifest into the prompt. Same contract as the host-tools check below.
        if (codexNativeSkillRoots(options.projectRoot ?? options.cwd, this.builtinRoot).length) {
            throw new Error('Codex exec cannot natively load Disclaude skill directories: the CLI has no exec-side registration mechanism ' +
                '(native loading uses the app-server protocol skills/extraRoots/set, verified with Codex CLI 0.140.0-0.164.0). ' +
                'Set agents.<name>.codex.transport: app-server. No prompt manifest was injected and no model turn was submitted.');
        }
        if (options.tools?.length) {
            throw new Error('Codex host tools require agents.<name>.codex.transport: app-server; codex exec cannot dispatch host tools.');
        }
        const runner = new CodexExecRunner({
            binary,
            networkAccess,
        });
        // Captured at queryStream call time — the constructor-injected env the
        // binary was resolved from (tests: PATH fixtures; prod: process.env).
        const providerEnv = this.env;
        // Instance-level quota sink (S5, #4632): the bridge closures below are
        // `this: void`, so they aggregate through this captured reference.
        const quotaSink = this.quota;
        const resumeBudgetSink = {
            maxResumeInputTokens: this.maxResumeInputTokens,
            resumeFreshNextTurn: false,
        };
        // Same capture for the S7 governor + stash (this: void closures below).
        const governorSink = this.governor;
        // Same capture for the #5607 weekly-quota ledger (admission/calibration
        // bridges below are `this: void` too).
        const weeklyQuotaSink = this.weeklyQuota;
        const sessionGovernor = this.sessionGovernor(options);
        const stashSink = this.threadStash;
        // Abort plumbing (mirrors pi: early-cancel latch + late onAbort wake).
        let currentRun = null;
        let cancelRequested = false;
        const retryAbort = new AbortController();
        let onAbort = null;
        const requestAbort = () => {
            retryAbort.abort();
            if (currentRun) {
                currentRun.abort();
            }
            else {
                cancelRequested = true;
            }
            onAbort?.();
        };
        // thread.started → handle.sessionId (observed thread id, even on failed
        // runs). resumeThreadId below is the stricter S3 notion: the anchor of
        // the conversation, latched ONLY from a completed turn.
        let latestSessionId;
        // S3 (#4628): the thread_id the NEXT turn resumes into. This closure IS
        // the chatId→session map — ChatAgent owns one queryStream per chatId, so
        // tearing it down (/reset, idle GC) drops the map entry for free.
        // S7 exception: an EVICTED session's anchor is stashed (see below) so
        // the same chat resumes its conversation after eviction.
        let resumeThreadId;
        // ── Session governance (S7, #4634) ──────────────────────────────────
        // One queryStream = one codex session. Anonymous streams (no
        // options.sessionKey) get a unique key so they still count toward the
        // cap — only their LRU identity is unknown. The eviction hook runs in
        // the VICTIM's closure: stash its conversation anchor (consumed by this
        // chat's next queryStream) and abort via the same path as user cancel.
        const sessionKey = options.sessionKey ?? `anon-${++this.anonSessionCounter}`;
        // Anonymous streams (no options.sessionKey — one-shot runOnce queries)
        // never resume, so stashing their anchor would leak the map forever.
        const stashable = options.sessionKey !== undefined;
        let wasEvicted = false;
        const stashedThread = stashable ? this.threadStash.get(sessionKey) : undefined;
        this.threadStash.delete(sessionKey); // consume-on-read: /reset after an eviction-resume must not resurrect the old thread later
        resumeThreadId = stashedThread;
        const registration = sessionGovernor.registerSession(sessionKey, {
            evict: () => {
                wasEvicted = true;
                // Eviction can land after thread.started/output has been consumed but
                // before the child close path promotes latestSessionId to the normal
                // completed-turn resume anchor. Preserve the already-observed thread
                // for this explicit lifecycle interruption; otherwise the next stream
                // incorrectly starts fresh depending on readline/process-close timing.
                const evictionThreadId = resumeThreadId ?? latestSessionId;
                if (evictionThreadId && stashable) {
                    this.threadStash.set(sessionKey, evictionThreadId);
                }
                logger.warn({
                    sessionKey,
                    stashed: Boolean(evictionThreadId && stashable),
                    usedObservedThread: !resumeThreadId && Boolean(latestSessionId),
                }, 'codex session evicted (session cap reached) — thread anchor stashed; the chat resumes its conversation on the next message (Issue #4634)');
                requestAbort();
            },
        });
        if (registration.evictedKey) {
            logger.info({ evictedKey: registration.evictedKey, sessionKey }, 'codex session cap reached — evicted the idlest session (LRU, #4634)');
        }
        // Keep the automatic no-approval flag aligned with the effective policy:
        // a mutation denylist can intentionally cap a requested full-access mode
        // back to read-only, in which case Codex must retain its safety gate.
        const fullAccess = configuredFullAccess && sandboxDecision.sandbox === 'danger-full-access';
        const adaptIterator = async function* () {
            // ── Event bridge state (pi #4386 part 3 pattern) ──────────────────
            const queue = [];
            // Codex normally emits one completed event per item, but retries or
            // reconnects can replay a completed item. Do not send duplicate
            // assistant/tool content to the channel.
            const deliveredEventKeys = new Set();
            const notify = [];
            let inputDone = false;
            let runActive = false;
            let aborted = false;
            const wakeAll = () => {
                for (const wake of notify.splice(0)) {
                    wake();
                }
            };
            // ── Stall watchdog (#4630, reusing the #4550/#3706 seam) ──────────
            // Silence schedules an owned-process probe, not an unconditional kill.
            // A live model/tool wait survives; confirmed stopped/exited children
            // receive one terminal failure with the original input correlation.
            // Env knob DISCLAUDE_STALL_TIMEOUT_MS matches the Claude/pi bridges.
            const { timeoutMs: STALL_TIMEOUT_MS, graceMs: STALL_FORCE_CLOSE_GRACE_MS } = readStallPolicy({
                ...process.env, ...providerEnv, ...options.env,
            });
            // #5429: writer-lock conflict waits honor the same env merge as the
            // stall policy (tests tune it; ops can bound it per deployment).
            const writerConflictPolicy = readCodexWriterConflictPolicy({
                ...process.env, ...providerEnv, ...options.env,
            });
            let stalled = false;
            let stallWatchdog = null;
            let stallForceCloseTimer = null;
            let openToolItems = 0;
            let sawTurnTerminator = false;
            let sawTurnFailed = false;
            let lastEventAt = Date.now();
            let lastEventType = 'run.started';
            let eventRevision = 0;
            let probingRun;
            let activeCorrelation;
            let stallDetail;
            // S3 (#4628): completed-turn marker (vs. sawTurnTerminator, which
            // turn.failed also sets) + raw failure text for the detectors. The
            // adapter downgrades transient "Reconnecting..." errors to status,
            // so signature detection must read the RAW event text, not adapted
            // messages.
            let sawTurnCompleted = false;
            let runFailureText = '';
            let runDiagnostic = '';
            let runCanRetry = true;
            let overloadFailure;
            // #5452: output-cap classification mirrors the app-server path — the
            // same upstream message arrives as a JSONL turn.failed error here.
            let outputLimitFailure;
            let outputLimitLastTool;
            let deferredOverloadMessage;
            const armTimer = (fn, ms) => {
                const t = setTimeout(fn, ms);
                t.unref?.();
                return t;
            };
            const clearStallTimers = () => {
                if (stallWatchdog) {
                    clearTimeout(stallWatchdog);
                    stallWatchdog = null;
                }
                if (stallForceCloseTimer) {
                    clearTimeout(stallForceCloseTimer);
                    stallForceCloseTimer = null;
                }
            };
            const fireStallWatchdog = async () => {
                stallWatchdog = null;
                const inspectedRun = currentRun;
                if (!runActive || stalled || aborted || !inspectedRun) {
                    return;
                }
                if (probingRun === inspectedRun) {
                    stallWatchdog = armTimer(() => { void fireStallWatchdog(); }, STALL_TIMEOUT_MS);
                    return;
                }
                const observedRevision = eventRevision;
                probingRun = inspectedRun;
                const liveness = await inspectedRun.inspectLiveness();
                if (probingRun === inspectedRun) {
                    probingRun = undefined;
                }
                // Events, cancellation, completion or another run can win the probe.
                if (currentRun !== inspectedRun || !runActive || stalled || aborted
                    || eventRevision !== observedRevision || sawTurnTerminator) {
                    return;
                }
                const evidence = {
                    sessionKey, threadId: latestSessionId, ...activeCorrelation,
                    lastEventAt, lastEventType, quietMs: Date.now() - lastEventAt,
                    stallTimeoutMs: STALL_TIMEOUT_MS, openToolItems,
                    childPid: liveness.pid, liveness: liveness.state,
                };
                if (liveness.state === 'alive' || liveness.state === 'unknown') {
                    // A live process can be waiting on a model or child. A failed ps
                    // observation is not evidence of death either. Pool inactivity and
                    // explicit operator cancellation remain separate policies.
                    logger.info(evidence, 'codex exec quiet; liveness does not justify termination');
                    stallWatchdog = armTimer(() => { void fireStallWatchdog(); }, STALL_TIMEOUT_MS);
                    return;
                }
                stalled = true;
                stallDetail = `codex exec process is ${liveness.state}; ${JSON.stringify(evidence)}`;
                logger.error(evidence, 'codex exec liveness failure; terminating the owned run');
                inspectedRun.abort();
                stallForceCloseTimer = armTimer(() => {
                    stallForceCloseTimer = null;
                    onAbort?.();
                }, STALL_FORCE_CLOSE_GRACE_MS);
            };
            const touchStallWatchdog = () => {
                if (!runActive || stalled) {
                    return;
                }
                clearStallTimers();
                stallWatchdog = armTimer(() => { void fireStallWatchdog(); }, STALL_TIMEOUT_MS);
            };
            /** Push a bridge-synthesized message (post-run failure mapping). */
            const pushSynthetic = (message) => {
                if (stalled) {
                    return;
                }
                if (message.type === 'error') {
                    runDiagnostic = message.content.slice(-500);
                }
                queue.push(message);
                wakeAll();
            };
            const enqueue = (event) => {
                if (stalled || aborted) {
                    return;
                }
                try {
                    options.onActivity?.(`codex:exec:${event.type}`);
                }
                catch {
                    logger.debug({ sessionKey, eventType: event.type }, 'Host activity observer failed');
                }
                lastEventAt = Date.now();
                lastEventType = event.type;
                eventRevision++;
                if ((event.type === 'item.started' || event.type === 'item.updated' || event.type === 'item.completed')
                    && !['reasoning', 'error'].includes(event.item?.type)) {
                    // Include future/unknown item kinds, not only the tools we render.
                    runCanRetry = false;
                }
                const eventFailure = event.type === 'turn.failed' ? readCodexOverloadFailure(event.error)
                    : event.type === 'error' ? readCodexOverloadFailure({ message: event.message })
                        : event.type === 'item.completed' && event.item?.type === 'error' ? readCodexOverloadFailure(event.item) : undefined;
                if (event.type === 'turn.started') {
                    // Item IDs are scoped to a Codex turn; a resumed turn may reuse
                    // the same fixture/runtime ID, so dedupe only within one turn.
                    deliveredEventKeys.clear();
                }
                if (event.type === 'thread.started') {
                    latestSessionId = event.thread_id;
                }
                // Open-tool tracking for the watchdog exemption (cf. pi #4568 dir 2).
                if (event.type === 'item.started') {
                    const t = event.item?.type;
                    if (t === 'command_execution' || t === 'mcp_tool_call') {
                        openToolItems++;
                    }
                }
                else if (event.type === 'item.completed') {
                    const t = event.item?.type;
                    if (t === 'command_execution' || t === 'mcp_tool_call') {
                        openToolItems = Math.max(0, openToolItems - 1);
                    }
                }
                else if (event.type === 'token_count') {
                    // #5607 rework: the exec transport surfaces the plan's real
                    // rate-limit windows (used_percent/window_minutes/resets_at) on
                    // token_count events — the queryable quota ratio this ledger is
                    // built on. Whole-event feed: the extractor tolerates nesting.
                    weeklyQuotaSink.recordRateLimits(event, 'exec token_count');
                }
                else if (event.type === 'turn.completed' || event.type === 'turn.failed') {
                    sawTurnTerminator = true;
                    if (event.type === 'turn.completed') {
                        sawTurnCompleted = true;
                        if (event.usage) {
                            // ── Quota observability (S5, #4632) ───────────────────────
                            // Accumulate + log AT the event (no cross-closure state):
                            // one structured info line per completed turn with per-turn
                            // and process-wide cumulative fields (full-content logging
                            // guideline). No USD — a subscription has no per-call price.
                            const { usage } = event;
                            quotaSink.turnsCompleted += 1;
                            quotaSink.inputTokens += usage.input_tokens ?? 0;
                            quotaSink.cachedInputTokens += usage.cached_input_tokens ?? 0;
                            quotaSink.outputTokens += usage.output_tokens ?? 0;
                            quotaSink.reasoningOutputTokens += usage.reasoning_output_tokens ?? 0;
                            logger.info({
                                threadId: latestSessionId,
                                resumed: resumeThreadId !== undefined,
                                inputTokens: usage.input_tokens,
                                cachedInputTokens: usage.cached_input_tokens,
                                outputTokens: usage.output_tokens,
                                reasoningOutputTokens: usage.reasoning_output_tokens,
                                cumulative: { ...quotaSink },
                            }, 'codex quota usage (turn.completed)');
                            if (event.usage.input_tokens !== undefined &&
                                event.usage.input_tokens >= resumeBudgetSink.maxResumeInputTokens) {
                                resumeBudgetSink.resumeFreshNextTurn = true;
                                logger.warn({
                                    inputTokens: event.usage.input_tokens,
                                    maxResumeInputTokens: resumeBudgetSink.maxResumeInputTokens,
                                    threadId: latestSessionId,
                                }, 'codex resume input budget reached — next turn will start a fresh session');
                            }
                        }
                    }
                    else {
                        // turn.failed is a terminator for bookkeeping, but the TURN
                        // still needs a synthetic result (see runInput) — the adapter
                        // emits only an error for it, and ChatAgent resolves a turn
                        // exclusively on type==='result' (cf. #4378 error_max_* pitfall).
                        sawTurnFailed = true;
                    }
                }
                else if (event.type === 'error') {
                    runFailureText += `\n${event.message}`;
                    // Full-content logging (CLAUDE.md): the classification line below
                    // records only the event TYPE, so the actual failure reason reached
                    // the chat but never the logs. A codex-wide outage then looks like
                    // a bare `eventType: "error"` in Kibana — the upstream cause (e.g.
                    // "stream disconnected before completion: tls handshake eof") was
                    // only recoverable by re-running codex by hand. Log the message.
                    logger.warn({ threadId: latestSessionId, content: event.message }, 'codex error event');
                }
                if (event.type === 'turn.failed') {
                    overloadFailure = eventFailure;
                    outputLimitFailure = readCodexOutputLimitFailure(event.error);
                    const turnFailure = event.error?.message ?? '';
                    runFailureText += `\n${turnFailure}`;
                    logger.warn({ threadId: latestSessionId, content: turnFailure }, 'codex turn.failed event');
                }
                if ((event.type === 'item.started' || event.type === 'item.completed')
                    && ['command_execution', 'mcp_tool_call'].includes(event.item?.type ?? '')) {
                    outputLimitLastTool = describeToolItemForOutputLimit(event.item);
                }
                touchStallWatchdog();
                const presentation = classifyCodexEvent(event);
                logger.debug({ eventType: event.type, presentation }, 'codex JSONL event classified');
                const adapted = adaptCodexEvent(event);
                if (adapted) {
                    if (adapted.type === 'error') {
                        runDiagnostic = adapted.content.slice(-500);
                    }
                    if (adapted.type === 'error' && eventFailure) {
                        // Decide only after the child has exited and the whole attempt is
                        // known. A recoverable failure must not become a user terminal.
                        deferredOverloadMessage = adapted;
                        return;
                    }
                    if (adapted.type === 'error') {
                        runCanRetry = false;
                    }
                    const messageId = adapted.metadata?.messageId;
                    const eventKey = messageId ? `${adapted.type}:${messageId}` : undefined;
                    if (eventKey && deliveredEventKeys.has(eventKey)) {
                        logger.debug({ eventKey }, 'skipping duplicate Codex event');
                        wakeAll();
                        return;
                    }
                    if (eventKey) {
                        deliveredEventKeys.add(eventKey);
                    }
                    queue.push(adapted);
                }
                wakeAll();
            };
            onAbort = () => {
                aborted = true;
                wakeAll();
            };
            // ── Turn runner: one user input → one codex exec run ──────────────
            // First turn runs `codex exec … -- <prompt>`; every follow-up runs
            // `codex exec resume <thread_id> … -- <prompt>` (S3, #4628).
            // S7 (#4634): each run holds a global lease — at most
            // maxConcurrentRuns codex exec children process-wide; excess turns
            // queue FIFO across chats with a backpressure notice.
            const runInput = async (prompt, correlation, continuationContext) => {
                if (stalled || aborted || terminated) {
                    return;
                }
                // Item IDs are scoped to one exec invocation. Clear before every
                // run because older Codex versions (and test doubles) may omit
                // `turn.started` on resumed executions.
                deliveredEventKeys.clear();
                const resumeTarget = resumeBudgetSink.resumeFreshNextTurn ? undefined : resumeThreadId;
                if (resumeThreadId !== undefined && resumeTarget === undefined) {
                    resumeBudgetSink.resumeFreshNextTurn = false;
                    logger.info({
                        previousThreadId: resumeThreadId,
                        maxResumeInputTokens: resumeBudgetSink.maxResumeInputTokens,
                    }, 'starting fresh codex session after resume input budget was reached');
                }
                // #5607: weekly-quota admission sits at the fresh-session boundary
                // ONLY — a new codex conversation (new chat, /reset, budget-triggered
                // fresh) is the one place the plan's rolling windows can be protected
                // without touching work: resumed turns and running runs always pass.
                // Rework 1: the decision compares the upstream-observed quota usage
                // progress against the weekly window's time progress (reset-time
                // progress); observe mode records without blocking.
                if (resumeTarget === undefined) {
                    // Issue #5338: the weekly windows are a ChatGPT-plan property; an
                    // API binding has no subscription window to protect.
                    const admission = accessVia === 'chatgpt' ? weeklyQuotaSink.checkFreshSession() : undefined;
                    if (admission?.decision === 'block') {
                        logger.warn({ sessionKey, ...correlation, reason: admission.reason }, 'codex fresh session blocked (weekly-quota admission, #5607)');
                        pushSynthetic({ type: 'error', role: 'assistant', content: `⛔️ ${admission.reason}` });
                        pushSynthetic({ type: 'result', content: '', role: 'assistant' });
                        return;
                    }
                }
                let retryWaitedMs = 0;
                for (let retryAttempt = 0;; retryAttempt++) {
                    deliveredEventKeys.clear();
                    sessionGovernor.touchSession(sessionKey);
                    // Backpressure UX (#4634): announce the wait BEFORE it happens —
                    // never silence. (Also announce when merely joining the queue.)
                    // Issue #5713 (review round 2): facts only, no receipt wording —
                    // harness modules never build busy/interjection notices; the
                    // service layer's unified busy-input receipt renders this marker.
                    const pre = governorSink.getStats();
                    if (options.capacityAdmission !== 'reject' && (pre.runningRuns >= pre.maxConcurrentRuns || pre.queuedRuns > 0)) {
                        pushSynthetic({
                            type: 'status',
                            content: '',
                            role: 'system',
                            metadata: { queueWait: { running: pre.runningRuns, capacity: pre.maxConcurrentRuns, queued: pre.queuedRuns } },
                        });
                    }
                    const lease = await governorSink.acquireRun(options.capacityAdmission);
                    if (stalled || aborted || terminated) {
                        // Cancelled/finished while queued — don't spawn a zombie run.
                        lease.release();
                        return;
                    }
                    runActive = true;
                    sawTurnTerminator = false;
                    sawTurnFailed = false;
                    sawTurnCompleted = false;
                    runFailureText = '';
                    runDiagnostic = '';
                    activeCorrelation = correlation;
                    lastEventAt = Date.now();
                    lastEventType = 'run.started';
                    eventRevision++;
                    runCanRetry = true;
                    overloadFailure = undefined;
                    outputLimitFailure = undefined;
                    outputLimitLastTool = undefined;
                    deferredOverloadMessage = undefined;
                    touchStallWatchdog();
                    const contextualPrompt = resumeTarget === undefined && continuationContext
                        ? `${continuationContext}\n${prompt}` : prompt;
                    // #5520: the prompt is the bare user request — skills are never
                    // prefixed here; a transport that cannot register them natively
                    // fails fast at queryStream entry instead.
                    const { promise, handle } = runner.run({
                        prompt: contextualPrompt,
                        correlation,
                        resumeSessionId: resumeTarget,
                        sandboxMode: sandboxDecision.sandbox,
                        fullAccess,
                        cwd: options.cwd,
                        model: codexModel,
                        reasoningEffort: requestedEffort,
                        // Issue #5338: API access drives an upstream model_providers
                        // entry (config args + child-env credential); chatgpt access
                        // passes nothing and keeps the CLI's own login.
                        configArgs: modelProviderConfigArgs,
                        env: {
                            ...providerEnv,
                            ...options.env,
                            ...(accessApi ? { [CODEX_API_KEY_ENV]: accessApi.apiKey } : {}),
                        },
                        stderr: options.stderr,
                    }, enqueue);
                    currentRun = handle;
                    if (cancelRequested) {
                        // cancel()/close() arrived before this run started (early latch).
                        handle.abort();
                    }
                    try {
                        const result = await promise;
                        if (stalled || result.aborted) {
                            logger.info({ sessionKey, abortExitLatencyMs: result.abortExitLatencyMs }, 'codex run aborted; late events and retry paths suppressed');
                            // Stall terminator is synthesized by the consumer loop; a user
                            // abort ends the stream without a turn terminator (pi parity).
                            return;
                        }
                        // Failure-signature detection (#4628/#4632, review hardened):
                        // - gated on runFailed — a SUCCESSFUL turn (exit 0 + terminator)
                        //   must never be followed by a spurious 401/limit notice just
                        //   because stderr carries unrelated text (e.g. an MCP server's
                        //   own 401 noise, or retry-and-recover 429 lines codex leaves
                        //   on stderr);
                        // - per-surface: a conjunction must hit WITHIN the raw-events
                        //   text OR within stderr, not across the splice of the two.
                        const runFailed = sawTurnFailed ||
                            Boolean(result.spawnError) ||
                            result.timedOut ||
                            result.exitCode !== 0 ||
                            !sawTurnTerminator;
                        const failedOverload = overloadFailure;
                        const authFailed = runFailed &&
                            (isCodexAuthFailure(runFailureText) || isCodexAuthFailure(result.stderrTail));
                        const usageLimited = runFailed &&
                            (isCodexUsageLimit(runFailureText) || isCodexUsageLimit(result.stderrTail));
                        const resumeTargetGone = runFailed &&
                            resumeTarget !== undefined &&
                            (isCodexResumeTargetMissing(runFailureText) ||
                                isCodexResumeTargetMissing(result.stderrTail));
                        // #5429: writer-lock conflict — only when RESUMING a known thread
                        // (a fresh thread cannot contend for a writer lock), the run
                        // actually failed, and it failed its own way (a runner timeout or
                        // spawn error is an uncertain outcome, never a clean rejection).
                        // runCanRetry in the arm below additionally proves no productive
                        // item was delivered, so the prompt was rejected before any work
                        // and replaying it is exact, not a blind resend.
                        const writerConflictText = runFailed && resumeTarget !== undefined && !result.timedOut && !result.spawnError
                            ? (isCodexWriterConflict(runFailureText) ? runFailureText
                                : isCodexWriterConflict(result.stderrTail) ? result.stderrTail : undefined)
                            : undefined;
                        if (sawTurnFailed && failedOverload && runCanRetry && !result.timedOut && !result.spawnError) {
                            let delayMs = codexOverloadRetryDelay(failedOverload, retryAttempt, retryWaitedMs);
                            // #5494 review: capacity-class waits join the process-wide cooldown
                            // (throttles keep their own server-hinted pacing).
                            if (delayMs !== undefined && isCodexCapacityFailure(failedOverload)) {
                                delayMs = alignCodexCapacityWait(codexModel ?? '', delayMs);
                                if (retryWaitedMs + delayMs > CODEX_OVERLOAD_MAX_WAIT_MS) {
                                    delayMs = undefined;
                                }
                                else {
                                    recordCodexCapacityCooldown(codexModel ?? '', delayMs);
                                }
                            }
                            if (delayMs !== undefined) {
                                clearStallTimers();
                                logger.warn({ sessionKey, retryAttempt: retryAttempt + 1, delayMs, cause: failedOverload.message }, 'Retrying Codex overload before output or tools');
                                // #5408: distinguish a transient rate limit from a capacity overload in the user-visible wait notice.
                                const throttled = /\b429\b|too many requests|rate.?limit reached/i.test(failedOverload.message);
                                pushSynthetic({ type: 'status', role: 'system', content: `⏳ Codex ${throttled ? '触发临时限流（429）' : '服务暂时过载'}，将在 ${(delayMs / 1000).toFixed(1)} 秒后重试（${retryAttempt + 1}/${CODEX_OVERLOAD_MAX_RETRIES}）。` });
                                if (!await waitForCodexOverloadRetry(delayMs, retryAbort.signal)) {
                                    return;
                                }
                                retryWaitedMs += delayMs;
                                continue;
                            }
                        }
                        // #5429: occupied-session arm — the thread's writer lock is held
                        // by another live writer. Never delete the lock, never signal the
                        // holder (it is not our process); hold the ORIGINAL request and
                        // retry the same submission after a bounded, abortable wait. A
                        // user /stop aborts retryAbort, ends this turn without a late
                        // replay, and the loop-top stalled/aborted guard keeps the
                        // post-wait re-entry from spawning a zombie run.
                        if (writerConflictText !== undefined && runCanRetry) {
                            const delayMs = codexWriterConflictRetryDelay(retryAttempt, retryWaitedMs, writerConflictPolicy);
                            if (delayMs !== undefined) {
                                clearStallTimers();
                                logger.warn({ sessionKey, threadId: resumeTarget, retryAttempt: retryAttempt + 1, delayMs, cause: writerConflictText.trim().slice(-300) }, 'Codex thread writer lock held by another writer; holding the request and waiting to retry (#5429)');
                                pushSynthetic({ type: 'status', role: 'system', content: `⏳ Codex 会话正被另一个写入方占用（线程写入锁未释放），原请求已保留，将在 ${(delayMs / 1000).toFixed(1)} 秒后自动重试（${retryAttempt + 1}/${writerConflictPolicy.maxRetries}）。` });
                                if (!await waitForCodexOverloadRetry(delayMs, retryAbort.signal)) {
                                    return;
                                }
                                retryWaitedMs += delayMs;
                                continue;
                            }
                        }
                        if (runFailed && deferredOverloadMessage) {
                            pushSynthetic(deferredOverloadMessage);
                        }
                        if (authFailed) {
                            // Most actionable diagnosis wins: exit-code noise around a 401
                            // would bury the one thing the user can actually do. The notice
                            // names the failing access method (Issue #5338): the ChatGPT
                            // login vs the API credential are separate planes.
                            pushSynthetic({
                                type: 'error',
                                content: accessVia === 'api' ? API_CREDENTIAL_NOTICE : REAUTH_NOTICE,
                                role: 'assistant',
                            });
                        }
                        else if (usageLimited) {
                            // Friendly degrade (#4632): quote codex's own reset hint when
                            // present. Anchored to `try again (at|in)` — a bare "try
                            // again later" from unrelated stderr must not displace the
                            // real timestamp, and `[^.\n]+` after (at|in) tolerates
                            // decimals ("in 2.5 hours"). The failed turn latches nothing,
                            // so the conversation anchor survives into the next window —
                            // recovery needs no restart, only a resend after the reset.
                            const resetHint = /try again (?:at|in) [^.\n]+/i.exec(runFailureText)?.[0] ??
                                /try again (?:at|in) [^.\n]+/i.exec(result.stderrTail)?.[0];
                            // #5607: calibrate the weekly-quota ledger from the REAL limit
                            // hit — parse the reset hint into a deadline that gates new
                            // sessions until the window resets (estimate-independent).
                            // ChatGPT-plan windows only (Issue #5338).
                            if (accessVia === 'chatgpt') {
                                weeklyQuotaSink.recordLimitHit(`${runFailureText}\n${result.stderrTail}`);
                            }
                            pushSynthetic({
                                type: 'error',
                                content: resetHint
                                    ? `${accessVia === 'api' ? API_QUOTA_NOTICE : USAGE_LIMIT_NOTICE}\n上游提示: ${resetHint}`
                                    : accessVia === 'api' ? API_QUOTA_NOTICE : USAGE_LIMIT_NOTICE,
                                role: 'assistant',
                            });
                        }
                        else if (result.spawnError) {
                            pushSynthetic({
                                type: 'error',
                                content: `codex exec failed to spawn (${result.spawnError.message}). ` +
                                    'Is the codex CLI installed and on PATH?',
                                role: 'assistant',
                            });
                        }
                        else if (result.timedOut) {
                            pushSynthetic({
                                type: 'error',
                                content: 'codex exec was terminated by the runner timeout policy.',
                                role: 'assistant',
                            });
                        }
                        else if (resumeTargetGone) {
                            // Self-heal (#4628): the rollout vanished on codex's side —
                            // drop the dead id so the NEXT turn starts fresh instead of
                            // bricking this chat until /reset.
                            resumeThreadId = undefined;
                            logger.warn({ threadId: resumeTarget }, 'codex resume target missing (no rollout found); cleared — next turn starts a fresh session (Issue #4628)');
                            pushSynthetic({
                                type: 'error',
                                content: RESUME_TARGET_GONE_NOTICE,
                                role: 'assistant',
                            });
                        }
                        else if (writerConflictText !== undefined) {
                            // #5429: the bounded wait is spent and the holder still owns the
                            // lock. Surface the occupied state WITH codex's own wording —
                            // never delete the lock, never touch the holder.
                            pushSynthetic({
                                type: 'error',
                                content: `${WRITER_CONFLICT_NOTICE}${(isCodexWriterConflict(runFailureText) ? runFailureText : writerConflictText).trim().slice(-500)}`,
                                role: 'assistant',
                            });
                        }
                        else if (result.exitCode !== 0) {
                            pushSynthetic({
                                type: 'error',
                                content: `codex exec exited with code ${result.exitCode}${result.stderrTail ? `: ${result.stderrTail.trim().slice(-500)}` : ''}`,
                                role: 'assistant',
                            });
                        }
                        else if (!sawTurnTerminator) {
                            pushSynthetic({
                                type: 'error',
                                content: 'codex exec exited 0 without completing a turn (no turn.completed event) — ' +
                                    'possibly a CLI version mismatch; see exec-adapter.ts notes.',
                                role: 'assistant',
                            });
                        }
                        // Latch the resume anchor ONLY off a completed turn: thread.started
                        // fires even on a 401-failed run (verified 0.132.0), so a failed
                        // first turn must not become the conversation anchor; an already-
                        // latched conversation survives transient failures (retry resumes
                        // where it left off). turn.completed may carry a
                        // NEW thread_id if codex forks the thread on resume — latching
                        // latestSessionId handles both shapes.
                        if (sawTurnCompleted && latestSessionId) {
                            resumeThreadId = latestSessionId;
                        }
                        logger.debug({
                            resumed: resumeTarget !== undefined,
                            threadId: resumeThreadId,
                            authFailed,
                            resumeTargetGone,
                            exitCode: result.exitCode,
                        }, 'codex turn boundary (exec run finished)');
                        // A failed run still ends the TURN so ChatAgent's turn accounting
                        // completes (synthetic result mirrors turn.completed) — and the
                        // result carries terminatedReason:'turn_failed' so ChatAgent
                        // records FAILURE (like 'stall'), never a masked success; this
                        // also covers turn.failed, whose adapter output is error-only
                        // and would otherwise leave the turn unresolved forever (#4378
                        // error_max_* pitfall, flagged in the S2 review).
                        if (!sawTurnTerminator || sawTurnFailed) {
                            // Local const with an explicit cast, mirroring failedOverload
                            // above: closure-assigned lets defeat control-flow narrowing here.
                            const outputLimitDetail = outputLimitFailure;
                            pushSynthetic({
                                type: 'result',
                                content: '',
                                role: 'assistant',
                                ...(runFailed || sawTurnFailed
                                    ? { metadata: { terminatedReason: 'turn_failed',
                                            terminationDetail: `codex exec${outputLimitDetail ? ' (output limit)' : ''}: ${outputLimitDetail?.message || failedOverload?.message || runDiagnostic || 'run ended without a successful terminal event'}; ${JSON.stringify({ sessionKey, threadId: latestSessionId, ...activeCorrelation, lastEventAt, lastEventType, ...(outputLimitDetail && outputLimitLastTool ? { lastTool: outputLimitLastTool } : {}) })}`,
                                            // exec turn.failed carries no usage payload; the flag alone
                                            // still swaps the ChatAgent receipt (#5452).
                                            ...(outputLimitDetail
                                                ? { outputLimit: { ...(outputLimitLastTool ? { lastTool: outputLimitLastTool } : {}) } }
                                                : {}) } }
                                    : {}),
                            });
                        }
                        return;
                    }
                    finally {
                        // Release the run lease FIRST so the longest-queued run starts
                        // before this turn's post-processing finishes; touch AFTER so a
                        // session finishing a long run is never LRU-evicted as "idlest"
                        // based on its stale start timestamp (S7 review).
                        lease.release();
                        governorSink.touchSession(sessionKey);
                        currentRun = null;
                        runActive = false;
                        openToolItems = 0;
                        clearStallTimers();
                        wakeAll();
                    }
                }
            };
            // Early-cancel window (S2 review): handle.cancel()/close() called
            // between queryStream() returning and the first next() sees onAbort
            // === null — without this check the consumer would park forever
            // (pi parity: its bridge returns immediately for the same window).
            if (cancelRequested) {
                aborted = true;
                return;
            }
            // ── Input pump: user inputs arrive over the session lifetime ──────
            // Between turns it parks in inputIterator.next(); the input
            // generator ending (chat-agent closes its channel on /reset etc.) is
            // what winds the bridge down.
            let terminated = false;
            const inputIterator = input[Symbol.asyncIterator]();
            void (async () => {
                try {
                    while (true) {
                        const { value, done } = await inputIterator.next();
                        if (done || terminated) {
                            return;
                        }
                        await runInput(userInputText(value), value.correlation, value.continuationContext);
                        if (stalled || aborted) {
                            return;
                        }
                    }
                }
                finally {
                    inputDone = true;
                    wakeAll();
                }
            })().catch(() => {
                // Producer error in the input generator — end the session the same
                // way; never surface an unhandled rejection from the detached pump.
            });
            try {
                while (true) {
                    if (stalled && (aborted || !runActive)) {
                        break;
                    }
                    if (queue.length === 0) {
                        if (aborted || (inputDone && !runActive)) {
                            break;
                        }
                        await new Promise((resolve) => notify.push(resolve));
                        continue;
                    }
                    const message = queue.shift();
                    // Post-stall events from the dying process must not reach the
                    // consumer ahead of the stall terminator (pi part-5 review).
                    if (stalled) {
                        continue;
                    }
                    yield message;
                }
                if (stalled) {
                    yield {
                        type: 'result',
                        content: '⚠️ Codex 进程已停止或退出，本轮已中断。请先检查已有结果，再发送消息继续。',
                        role: 'system',
                        metadata: { terminatedReason: 'stall', terminationDetail: stallDetail },
                    };
                    return;
                }
                if (wasEvicted) {
                    // Governance teardown, not an error: a clean terminator with
                    // terminatedReason 'evicted' tells ChatAgent to finish WITHOUT
                    // auto-restarting — the victim re-registers on its next message
                    // (and resumes the stashed thread). Without this, the restart
                    // loop re-registered the SAME sessionKey while still at cap and
                    // cascaded evictions into the circuit breaker (S7 review high).
                    // The termination marker is intentionally content-free: LRU
                    // eviction is an internal lifecycle event, not user-facing
                    // progress. ChatAgent still receives the marker and can resolve
                    // the turn without restarting it.
                    yield {
                        type: 'result',
                        content: '',
                        role: 'system',
                        metadata: { terminatedReason: 'evicted' },
                    };
                    return;
                }
            }
            finally {
                // Teardown: kill any in-flight run; later inputs become no-ops.
                // Normal teardown unregisters the session WITHOUT stashing its
                // anchor — /reset means reset (stash happens only on eviction).
                terminated = true;
                currentRun?.abort();
                clearStallTimers();
                registration.unregister();
                if (!wasEvicted && stashable) {
                    // Normal teardown (user /reset, idle GC, stream end): drop any
                    // stash residue for this key so a later stream for the same
                    // chat never resumes a conversation the user reset away
                    // (S7 review — the eviction-window /reset hole).
                    stashSink.delete(sessionKey);
                }
            }
        };
        return {
            handle: {
                close: () => {
                    requestAbort();
                    registration.unregister();
                },
                cancel: () => {
                    requestAbort();
                    registration.unregister();
                },
                get sessionId() {
                    return latestSessionId;
                },
            },
            iterator: adaptIterator(),
        };
    }
    queryAppServer(input, options, sandbox, binary, codexModel, reasoningEffort, accessVia = 'chatgpt', accessApi) {
        const sessionGovernor = this.sessionGovernor(options);
        const dynamicToolRegistry = createCodexDynamicToolRegistry(options.tools);
        const dynamicToolSignature = dynamicToolRegistry.signature;
        let lifecycle;
        const sessionKey = options.sessionKey ?? `anon-app-${++this.anonSessionCounter}`;
        const queue = [];
        const wakeups = [];
        let threadId = this.appServerThreadIds.get(sessionKey);
        const registeredToolSignature = this.appServerDynamicToolSignatures.get(sessionKey);
        if (threadId && registeredToolSignature !== undefined && registeredToolSignature !== dynamicToolSignature) {
            throw new Error('Codex app-server thread already has a different host tool registry; reset the conversation before changing its tools.');
        }
        if (threadId && registeredToolSignature === undefined && dynamicToolRegistry.specs.length > 0) {
            throw new Error('Codex app-server cannot add host tools to an existing thread; reset the conversation to register them.');
        }
        let llmReservation = reserveLlmSession(options.llmSessionLimit, undefined, undefined, options.capacityAdmission);
        this.appServerStops.get(sessionKey)?.();
        let done = false;
        let stopped = false;
        let wasEvicted = false;
        const admissionAbort = new AbortController();
        let stopInput;
        const stopSignal = new Promise((resolveStop) => { stopInput = resolveStop; });
        let activeTurnId;
        let turnDone;
        let stallTimer;
        const pendingInputs = new Set();
        const hasPendingInput = () => [...pendingInputs].some(request => request.turnId === activeTurnId);
        const asyncInputs = new CodexAsyncUserInput(undefined, () => Promise.reject(new Error('Async answer has no host')));
        let asyncDeliveryFailure;
        let completingTurnId;
        let openToolItems = 0;
        let lastEventAt = Date.now();
        let lastEventType = 'turn/start';
        let eventRevision = 0;
        let activeCorrelation;
        let probingLifecycle;
        const { timeoutMs: stallTimeoutMs } = readStallPolicy({ ...process.env, ...this.env, ...options.env });
        const capacityRecoveryPolicy = readCodexCapacityRecoveryPolicy({ ...process.env, ...this.env, ...options.env });
        // #5429: same env merge for the writer-lock conflict waits.
        const writerConflictPolicy = readCodexWriterConflictPolicy({ ...process.env, ...this.env, ...options.env });
        let noteCapacityProgress = () => { };
        let turnCanRetry = true;
        // #5452: bounded probe of the latest tool item this turn (kind/status/input
        // length only) so an output-cap failure receipt can say what the last tool
        // step looked like without carrying its text anywhere.
        let outputLimitLastTool;
        let deferredTurnOverload;
        let deferredFailedTurnId;
        // #5429: a deterministic RPC rejection carrying the writer-lock conflict
        // family, caught in the attempt loop and decided by the wait gate below —
        // the ORIGINAL request is held, never silently dropped or blind-replayed.
        let writerConflictError;
        let interruptFlight;
        // #5505: RPC lifecycle stage of the current turn attempt, plus the
        // lifecycle's own commit-state verdict read while the attempt unwinds —
        // both feed the structured terminal failure the outer catch reports.
        let rpcStage;
        let turnCloseUncertain = false;
        const isToolItem = (type) => type === 'commandExecution' || type === 'mcpToolCall' || type === 'dynamicToolCall';
        const terminateStall = (detail, expectedTurnId) => {
            if (stopped || activeTurnId !== expectedTurnId) {
                return;
            }
            const stalledTurnId = expectedTurnId;
            const evidence = {
                sessionKey, threadId, turnId: stalledTurnId, ...activeCorrelation,
                lastEventAt, lastEventType, quietMs: Date.now() - lastEventAt,
                stallTimeoutMs, openToolItems, cause: detail,
            };
            logger.error(evidence, 'codex app-server liveness failure; settling the original turn');
            activeTurnId = undefined;
            openToolItems = 0;
            stopped = true;
            admissionAbort.abort();
            stopInput();
            void input.return?.(undefined);
            push({
                type: 'result',
                content: '⚠️ Codex 控制通道无响应或线程已失活，本轮已中断。请先检查已有结果，再发送消息继续。',
                role: 'system',
                metadata: {
                    messageId: stalledTurnId,
                    terminatedReason: 'stall',
                    terminationDetail: `codex app-server: ${detail}; ${JSON.stringify(evidence)}`,
                },
            });
            void lifecycle?.interrupt(sessionKey).catch((error) => {
                // The terminal result has already been emitted. The per-turn cleanup
                // may close the transport before the best-effort interrupt resolves;
                // that is expected teardown, not a second provider failure.
                logger.debug({ sessionKey, err: error }, 'Stalled app-server interrupt did not complete before teardown');
            });
            // Resolve the provider stream with the explicit terminal result. The
            // ChatAgent owns the user-visible failure and scheduler completion
            // semantics; rejecting here would tear down the whole session and turn
            // the real cause into "Session replaced".
            turnDone?.();
            turnDone = undefined;
        };
        const fireStall = async () => {
            stallTimer = undefined;
            const inspectedLifecycle = lifecycle;
            const inspectedTurnId = activeTurnId;
            if (stopped || !inspectedTurnId || !inspectedLifecycle) {
                return;
            }
            if (hasPendingInput() || openToolItems > 0 || completingTurnId === inspectedTurnId || probingLifecycle === inspectedLifecycle) {
                // Human-input deadlines and demonstrably running tools own their wait.
                armStall();
                return;
            }
            const observedRevision = eventRevision;
            probingLifecycle = inspectedLifecycle;
            const result = await inspectedLifecycle.probeActiveTurn(sessionKey, inspectedTurnId, Math.min(stallTimeoutMs, 5000));
            if (probingLifecycle === inspectedLifecycle) {
                probingLifecycle = undefined;
            }
            if (stopped || lifecycle !== inspectedLifecycle || activeTurnId !== inspectedTurnId) {
                return;
            }
            if (eventRevision !== observedRevision || hasPendingInput() || openToolItems > 0 || completingTurnId === inspectedTurnId) {
                armStall();
                return;
            }
            if (result.state === 'inactive' || result.state === 'unresponsive') {
                terminateStall(result.detail, inspectedTurnId);
                return;
            }
            logger.info({ sessionKey, threadId, turnId: inspectedTurnId, ...activeCorrelation,
                lastEventAt, lastEventType, quietMs: Date.now() - lastEventAt, probeState: result.state }, 'codex app-server quiet; runtime probe does not justify termination');
            armStall();
        };
        const armStall = () => {
            if (stallTimer) {
                clearTimeout(stallTimer);
            }
            if (hasPendingInput() || !activeTurnId || completingTurnId === activeTurnId) {
                return;
            }
            stallTimer = setTimeout(() => { void fireStall(); }, stallTimeoutMs);
            stallTimer.unref?.();
        };
        const earlyEvents = [];
        const deliveredItems = new Set();
        const wake = () => {
            for (const resolveWake of wakeups.splice(0)) {
                resolveWake();
            }
        };
        const push = (message) => {
            queue.push(message);
            wake();
        };
        const onNotification = (method, params) => {
            if (method === 'transport/exited') {
                // Native completion is authoritative while the independent channel sender settles.
                if (activeTurnId && completingTurnId === activeTurnId) {
                    return;
                }
                if (activeTurnId) {
                    terminateStall(params.error?.message ?? 'codex app-server process exited', activeTurnId);
                }
                return;
            }
            if (stopped) {
                return;
            }
            const event = params;
            const eventTurnId = event.turnId ?? event.turn?.id;
            const unsafeItem = ((method === 'item/started' || method === 'item/completed') &&
                !['reasoning', 'userMessage'].includes(event.item?.type ?? '')) ||
                (method.startsWith('item/') && !['item/started', 'item/completed'].includes(method) && !method.startsWith('item/reasoning'));
            if (!activeTurnId) {
                // Events already received after the terminal, before transport teardown,
                // can still prove the failed attempt performed work. Do not replay it.
                if (deferredTurnOverload && unsafeItem && (!eventTurnId || eventTurnId === deferredFailedTurnId)) {
                    turnCanRetry = false;
                }
                earlyEvents.push({ method, params });
                return;
            }
            if (eventTurnId !== activeTurnId) {
                return;
            }
            if (unsafeItem) {
                turnCanRetry = false;
            }
            if ((method === 'item/started' || method === 'item/completed') && isToolItem(event.item?.type)) {
                noteCapacityProgress();
            }
            // #5467: an async question this session cannot deliver interactively
            // degrades to a plain-text question. It is NOT a failure — the turn
            // completes normally and the user answers in-band as a new message
            // (whereas input/deliveryFailed below keeps marking the turn failed).
            if (method === 'input/deliveryDegraded') {
                const { degradedQuestion } = event;
                if (typeof degradedQuestion === 'string' && degradedQuestion) {
                    push({ type: 'text', role: 'assistant', content: degradedQuestion });
                }
                return;
            }
            if (method === 'input/deliveryFailed') {
                asyncDeliveryFailure ??= event.deliveryError ?? new CodexAsyncInputDeliveryError();
                push({ type: 'error', role: 'system', content: asyncDeliveryFailure.message });
                return;
            }
            if (method === 'item/completed' && event.item?.id) {
                const key = `${activeTurnId}:${event.item.id}`;
                if (deliveredItems.has(key)) {
                    return;
                }
                deliveredItems.add(key);
            }
            lastEventAt = Date.now();
            lastEventType = method;
            eventRevision++;
            try {
                options.onActivity?.(`codex:app-server:${method}`);
            }
            catch {
                logger.debug({ sessionKey, eventType: method }, 'Host activity observer failed');
            }
            if (method === 'item/started' && isToolItem(event.item?.type)) {
                openToolItems++;
            }
            else if (method === 'item/completed' && isToolItem(event.item?.type)) {
                openToolItems = Math.max(0, openToolItems - 1);
            }
            if ((method === 'item/started' || method === 'item/completed') && isToolItem(event.item?.type)) {
                outputLimitLastTool = describeToolItemForOutputLimit(event.item);
            }
            armStall();
            if (method === 'item/started' && event.item?.type === 'commandExecution') {
                push({
                    type: 'tool_use',
                    content: event.item.command ?? '',
                    role: 'assistant',
                    metadata: { messageId: event.item.id, toolName: 'commandExecution' },
                });
            }
            else if (method === 'item/completed' && event.item?.type === 'agentMessage' && event.item.text && !event.agentInputHandled) {
                push({
                    type: 'text',
                    content: event.item.text,
                    role: 'assistant',
                    metadata: {
                        messageId: event.item.id,
                        ...(event.item.phase === 'commentary' || event.item.phase === 'final_answer'
                            ? { phase: event.item.phase } : {}),
                    },
                });
            }
            else if (method === 'item/completed' && event.item?.type === 'commandExecution') {
                push({
                    type: 'tool_result',
                    content: event.item.aggregatedOutput ?? event.item.command ?? '',
                    role: 'assistant',
                    metadata: { messageId: event.item.id },
                });
            }
            else if (method === 'turn/completed') {
                const finishingTurn = activeTurnId;
                if (completingTurnId === finishingTurn) {
                    return;
                }
                completingTurnId = finishingTurn;
                if (stallTimer) {
                    clearTimeout(stallTimer);
                }
                // Native accepted:true and turn/completed prove no channel delivery.
                // Let the card sender finish before settling this host turn.
                void (async () => {
                    try {
                        await asyncInputs.waitForDelivery(threadId, finishingTurn);
                    }
                    catch (error) {
                        asyncDeliveryFailure ??= error;
                    }
                    asyncInputs.releaseDelivery(threadId, finishingTurn);
                    if (stopped || activeTurnId !== finishingTurn) {
                        return;
                    }
                    const status = event.turn?.status;
                    // #5607/#4632 parity: app-server previously never accumulated
                    // usage — only the exec transport fed the quota counters. A
                    // completed turn's usage payload (bounded read, finite fields
                    // only) lands in the process-wide counters, with the same one
                    // structured line per turn as exec.
                    if (status === 'completed' && event.turn?.usage) {
                        const usage = readCodexOutputLimitUsage(event.turn.usage);
                        if (usage) {
                            this.quota.turnsCompleted += 1;
                            this.quota.inputTokens += usage.inputTokens ?? 0;
                            this.quota.cachedInputTokens += usage.cachedInputTokens ?? 0;
                            this.quota.outputTokens += usage.outputTokens ?? 0;
                            this.quota.reasoningOutputTokens += usage.reasoningOutputTokens ?? 0;
                            logger.info({
                                threadId,
                                inputTokens: usage.inputTokens,
                                cachedInputTokens: usage.cachedInputTokens,
                                outputTokens: usage.outputTokens,
                                reasoningOutputTokens: usage.reasoningOutputTokens,
                                cumulative: { ...this.quota },
                            }, 'codex quota usage (turn/completed)');
                        }
                    }
                    // #5526: a locally failed question-card delivery must NOT rewrite a
                    // natively completed turn into a provider failure. The turn's work
                    // (and any already-delivered artifacts) stands; only the interaction
                    // failed. The failure rides the success result as structured
                    // metadata so the host can surface it as a local, traceable defect.
                    const nativeCompletedInputFailure = status === 'completed' && !!asyncDeliveryFailure;
                    const failed = status === 'failed' || (!!asyncDeliveryFailure && !nativeCompletedInputFailure);
                    const interrupted = status === 'interrupted' || status === 'cancelled';
                    const detail = [asyncDeliveryFailure?.message, event.turn?.error?.message].filter(Boolean).join('; ') || 'unknown error';
                    // #5468: classify capacity even after progress — the post-progress
                    // consumer is same-thread continuation, not the pre-work replay.
                    const overload = failed && !asyncDeliveryFailure
                        ? readCodexOverloadFailure(event.turn?.error) : undefined;
                    // #5452: classify the output-cap failure regardless of turnCanRetry —
                    // earlier tool calls having succeeded is precisely when the receipt
                    // must separate "already done" from "never ran". Never retried.
                    const outputLimit = failed && !asyncDeliveryFailure
                        ? readCodexOutputLimitFailure(event.turn?.error) : undefined;
                    if (overload) {
                        deferredTurnOverload = overload;
                        deferredFailedTurnId = finishingTurn;
                    }
                    else if (outputLimit) {
                        const telemetry = {
                            threadId, turnId: finishingTurn, ...activeCorrelation,
                            // Explicitly absent when the app-server event carries no usage —
                            // the log line then records the failure class without invented
                            // token numbers (#5452: "明确不可用" over fabricated fields).
                            usage: readCodexOutputLimitUsage(event.turn?.usage),
                            lastTool: outputLimitLastTool,
                        };
                        logger.info(telemetry, 'codex turn failed: output generation limit (max_output_tokens)');
                        push({
                            type: 'result',
                            content: `❌ Codex turn failed: ${detail}`,
                            role: 'assistant',
                            metadata: {
                                terminatedReason: 'turn_failed',
                                terminationDetail: `codex app-server turn failed (output limit): ${detail}; ${JSON.stringify(telemetry)}`,
                                messageId: finishingTurn,
                                outputLimit: {
                                    ...(telemetry.usage ? { usage: telemetry.usage } : {}),
                                    ...(outputLimitLastTool ? { lastTool: outputLimitLastTool } : {}),
                                },
                            },
                        });
                    }
                    else {
                        // #5607/#4632 parity: app-server had NO usage-limit branch — a
                        // spent plan window surfaced as a generic ❌ turn failure and
                        // calibrated nothing. Detect the native signature
                        // (codexErrorInfo 'usageLimitExceeded') or the text signature,
                        // calibrate the weekly-quota ledger (real evidence), and degrade
                        // with the friendly window-reset notice like exec does.
                        const failureText = event.turn?.error?.message ?? '';
                        const nativeCode = event.turn?.error?.codexErrorInfo;
                        if (failed && (nativeCode === 'usageLimitExceeded' || isCodexUsageLimit(failureText))) {
                            // ChatGPT-plan windows calibrate the ledger; API quota is a
                            // provider property and only swaps the notice (Issue #5338).
                            if (accessVia === 'chatgpt') {
                                this.weeklyQuota.recordLimitHit(failureText);
                            }
                            const resetHint = /try again (?:at|in) [^.\n]+/i.exec(failureText)?.[0];
                            const limitNotice = accessVia === 'api' ? API_QUOTA_NOTICE : USAGE_LIMIT_NOTICE;
                            push({
                                type: 'error',
                                role: 'assistant',
                                content: resetHint ? `${limitNotice}\n上游提示: ${resetHint}` : limitNotice,
                            });
                        }
                        push({
                            type: 'result',
                            content: failed ? `❌ Codex turn failed: ${detail}` : interrupted ? '⏹️ Codex turn interrupted' : '✅ Complete',
                            role: 'assistant',
                            ...(failed ? { metadata: { terminatedReason: 'turn_failed', terminationDetail: `codex app-server turn failed: ${detail}; ${JSON.stringify({ threadId, turnId: finishingTurn })}`, messageId: finishingTurn,
                                    ...(asyncDeliveryFailure ? { inputDeliveryFailure: { nativeCompleted: status === 'completed' },
                                        automaticReplayBlocked: 'async-input-delivery-failed' } : {}) } }
                                : interrupted ? { metadata: { terminatedReason: 'interrupted' } }
                                    // #5526: completed turn + failed card delivery = LOCAL failure.
                                    // No terminatedReason: the native terminal state (and delivered
                                    // artifacts) survive; the reason stays attached for the host.
                                    : nativeCompletedInputFailure ? { metadata: { messageId: finishingTurn,
                                            inputDeliveryFailure: { nativeCompleted: true, reason: detail },
                                            automaticReplayBlocked: 'async-input-delivery-failed' } } : {}),
                        });
                        if (nativeCompletedInputFailure) {
                            logger.warn({ threadId, turnId: finishingTurn, ...activeCorrelation,
                                event: 'async_input_delivery_failed', interactionStatus: 'delivery_failed',
                                nativeCompleted: true, reason: detail }, 'Codex turn completed but its async question card was not delivered (#5526)');
                        }
                    }
                    turnDone?.();
                    turnDone = undefined;
                    activeTurnId = undefined;
                })();
            }
        };
        const stopHandle = (reason) => {
            if (stopped || done) {
                return;
            }
            stopped = true;
            asyncInputs.close();
            admissionAbort.abort();
            if (!lifecycle) {
                llmReservation?.release();
            }
            stopInput();
            void input.return?.(undefined);
            // Issue #5186: a stop can land after the turn's terminal notification
            // (turn/completed cleared activeTurnId and idled the lifecycle) while
            // the per-turn finalizer is still awaiting lifecycle.close() — done is
            // not set yet, so this handle used to interrupt an idle session and
            // surface the no-active-turn guard rejection as a stream error after an
            // otherwise-successful turn (e.g. task-reset close racing teardown).
            // With no active turn there is nothing to interrupt: teardown continues
            // through the finalizer, and any concurrently started turn is interrupted
            // by the post-startTurn stopped check below.
            if (!activeTurnId) {
                logger.debug({ sessionKey, reason }, 'Codex stream stopped with no active turn; skipping interrupt');
            }
            else {
                interruptFlight = lifecycle?.interrupt(sessionKey).catch((error) => {
                    // A no-active-turn rejection on the teardown path means the turn
                    // completed concurrently; expected, not a provider failure.
                    if (error instanceof CodexNoActiveTurnError) {
                        logger.debug({ sessionKey, reason, operation: error.operation }, 'Codex stop raced turn completion; interrupt had no active turn');
                        return;
                    }
                    push({ type: 'error', content: error instanceof Error ? error.message : String(error), role: 'system' });
                });
            }
            turnDone?.(new Error(reason));
        };
        const stopSession = () => stopHandle('codex app-server session closed');
        this.appServerStops.set(sessionKey, stopSession);
        void (async () => {
            try {
                const inputIterator = input[Symbol.asyncIterator]();
                while (!stopped) {
                    const next = await Promise.race([
                        inputIterator.next(),
                        stopSignal.then(() => ({ done: true, value: undefined })),
                    ]);
                    if (next.done || stopped) {
                        break;
                    }
                    const toolInputContext = next.value.inputContext ? Object.freeze({ ...next.value.inputContext }) : undefined;
                    let retryWaitedMs = 0;
                    // #5514: charge recovery waits/unsuccessful requests cumulatively,
                    // while proven productive runs do not spend later recovery eligibility.
                    let capacityRecoveryAttempt = 0;
                    let capacityFirstFailureAt;
                    let capacityAcceptedAt;
                    let capacityHealthyFrom;
                    noteCapacityProgress = () => {
                        // A real tool/host interaction proves this accepted request resumed
                        // work. Status text, reasoning heartbeats and turn/start alone do not.
                        capacityHealthyFrom ??= capacityAcceptedAt;
                    };
                    let capacityRecoveryNext = false;
                    for (let retryAttempt = 0;; retryAttempt++) {
                        // #5607: weekly-quota admission at the fresh-thread boundary
                        // only. threadId is undefined exactly before this stream's first
                        // ensureThread (or after a pre-thread failure); capacity-recovery
                        // retries resume the SAME thread and are never gated, and a
                        // running turn is untouchable by design. Rework 1: the decision
                        // compares upstream-observed quota usage progress against the
                        // weekly window's time progress; observe mode never blocks.
                        if (!threadId) {
                            // Issue #5338: ChatGPT-plan weekly windows only; an API binding
                            // has no subscription window to protect.
                            const admission = accessVia === 'chatgpt' ? this.weeklyQuota.checkFreshSession() : undefined;
                            if (admission?.decision === 'block') {
                                logger.warn({ sessionKey, ...next.value.correlation, reason: admission.reason }, 'codex fresh session blocked (weekly-quota admission, #5607)');
                                push({ type: 'error', role: 'assistant', content: `⛔️ ${admission.reason}` });
                                push({ type: 'result', role: 'assistant', content: '' });
                                break;
                            }
                        }
                        turnCanRetry = true;
                        deferredTurnOverload = undefined;
                        deferredFailedTurnId = undefined;
                        writerConflictError = undefined;
                        outputLimitLastTool = undefined;
                        capacityAcceptedAt = undefined;
                        rpcStage = undefined;
                        earlyEvents.length = 0;
                        llmReservation ??= reserveLlmSession(options.llmSessionLimit, undefined, undefined, options.capacityAdmission);
                        if (llmReservation && !await Promise.race([
                            llmReservation.ready, stopSignal.then(() => false),
                        ])) {
                            break;
                        }
                        if (stopped) {
                            break;
                        }
                        const acquisition = this.governor.acquireRun(options.capacityAdmission);
                        const lease = await Promise.race([acquisition, stopSignal.then(() => undefined)]);
                        if (!lease) {
                            void acquisition.then((lateLease) => lateLease.release());
                            break;
                        }
                        let bindTurn;
                        const turnBinding = new Promise(resolve => { bindTurn = resolve; });
                        let registration;
                        const onDynamicToolCall = dynamicToolRegistry.specs.length > 0 ? async (request) => {
                            const boundTurn = await turnBinding;
                            if (!boundTurn || stopped || request.threadId !== threadId || request.turnId !== boundTurn
                                || activeTurnId !== boundTurn) {
                                throw new Error('Host tool request has no matching active Codex turn');
                            }
                            turnCanRetry = false;
                            noteCapacityProgress();
                            return dynamicToolRegistry.call(request, toolInputContext);
                        } : undefined;
                        try {
                            // App-server connections live for one attempt, not for the input
                            // stream. Run-slot waiters and completed chats own no connection.
                            registration = await sessionGovernor.acquireSession(sessionKey, {
                                evict: () => {
                                    wasEvicted = true;
                                    stopHandle('codex app-server session evicted');
                                },
                            }, admissionAbort.signal, options.capacityAdmission);
                            if (stopped) {
                                break;
                            }
                            // #5801: a thread whose resume timed out CODEX_RESUME_TIMEOUT_CAP
                            // times in a row is not resumed again — fail fast (no 30s wait, no
                            // app-server spawn) with a /reset hint instead of another stall.
                            const abandonedAfter = this.abandonedResume(sessionKey, threadId);
                            if (abandonedAfter) {
                                rpcStage = 'ensure-thread';
                                throw new CodexThreadResumeAbandonedError(threadId, abandonedAfter, this.appServerRequestTimeoutMs ?? 30_000);
                            }
                            activeCorrelation = next.value.correlation;
                            lastEventAt = Date.now();
                            lastEventType = 'turn/start';
                            eventRevision++;
                            lifecycle = this.createAppServerLifecycle(binary, sessionKey, next.value.correlation, options.onUserInput ? async (request) => {
                                const boundTurn = await turnBinding;
                                if (!boundTurn || stopped || request.signal.aborted || request.threadId !== threadId || request.turnId !== boundTurn
                                    || activeTurnId !== boundTurn || !options.onUserInput) {
                                    throw new Error('Input request has no active channel turn');
                                }
                                turnCanRetry = false;
                                noteCapacityProgress();
                                if (request.kind === 'async-message' && (!next.value.inputContext || !options.onAsyncUserInputAnswer
                                    || options.asyncUserInputCapable?.() === false)) {
                                    // #5467: same capability mismatch the prompt note announces —
                                    // reject as a structured "unsupported" error before host
                                    // wiring runs, so the question degrades to plain text
                                    // instead of surfacing a host rejection in the chat.
                                    throw new CodexAsyncInputDeliveryError('unsupported');
                                }
                                // Even a non-blocking question can leave the model idle while the
                                // user answers. Its own bounded input deadline governs that wait.
                                pendingInputs.add(request);
                                armStall();
                                let finished = false;
                                const finish = () => {
                                    if (finished) {
                                        return;
                                    }
                                    finished = true;
                                    pendingInputs.delete(request);
                                    request.signal.removeEventListener('abort', finish);
                                    if (!stopped && activeTurnId === boundTurn) {
                                        armStall();
                                    }
                                };
                                request.signal.addEventListener('abort', finish, { once: true });
                                try {
                                    await options.onUserInput({ ...request, respond: async (answers) => { await request.respond(answers); finish(); } }, next.value.inputContext);
                                }
                                catch (error) {
                                    // #5430: a host-side input rejection — e.g. a push-initialized
                                    // turn with no interactive input context, or a blocking card
                                    // whose delivery failed — is a LOCAL interaction failure.
                                    // Record it so a natively completed turn carries the #5526
                                    // structured inputDeliveryFailure metadata (terminal state
                                    // preserved, exactly one notice) instead of only cancelling
                                    // the RPC request with an unlabelled protocol error. Map to
                                    // the same bounded error the async path uses (#5467): raw
                                    // host/SDK error strings never reach model-visible metadata.
                                    // The rethrow keeps the transport's -32800 cancellation intact.
                                    asyncDeliveryFailure ??= error instanceof CodexAsyncInputDeliveryError ? error
                                        : error instanceof AgentInputDeliveryError ? new CodexAsyncInputDeliveryError('delivery-failed', error)
                                            : new CodexAsyncInputDeliveryError('delivery-failed');
                                    throw error;
                                }
                                push({ type: 'status', role: 'system', content: request.isBlocking ? '等待你回答卡片中的问题。' : '提问卡片已发送；可在有效期内补充回答。' });
                            } : undefined, onDynamicToolCall, asyncInputs, async (request, text) => {
                                const boundTurn = await turnBinding;
                                const context = next.value.inputContext;
                                if (!boundTurn || stopped || request.signal.aborted || request.threadId !== threadId
                                    || request.turnId !== boundTurn || !context || !options.onAsyncUserInputAnswer) {
                                    throw new Error('Async answer no longer belongs to this conversation');
                                }
                                if (activeTurnId === boundTurn && lifecycle?.snapshot(sessionKey)?.activeTurnId === boundTurn) {
                                    try {
                                        const acknowledgedTurn = await lifecycle.steer(sessionKey, text);
                                        if (acknowledgedTurn !== boundTurn) {
                                            throw new Error('Async answer acknowledgement changed turn');
                                        }
                                        return;
                                    }
                                    catch (error) {
                                        // Only this pre-RPC guard proves no answer was sent. A lost
                                        // acknowledgement must never fall through to a new input.
                                        if (!(error instanceof CodexNoActiveTurnError)) {
                                            throw error;
                                        }
                                    }
                                }
                                await options.onAsyncUserInputAnswer(request, text, context);
                            }, options.env, codexNativeSkillRoots(options.projectRoot ?? options.cwd, this.builtinRoot), accessApi);
                            const requestedThreadId = threadId;
                            rpcStage = 'ensure-thread';
                            try {
                                threadId = await lifecycle.ensureThread(sessionKey, {
                                    threadId,
                                    cwd: options.cwd,
                                    model: codexModel,
                                    sandbox,
                                    dynamicTools: dynamicToolRegistry.specs,
                                });
                            }
                            catch (error) {
                                // #5801: a resume timeout is remembered per thread so the next
                                // messages stop paying the same 30s; the error keeps its class
                                // (#5505) and only gains a user-facing hint below.
                                if (requestedThreadId && error instanceof CodexAppServerRequestTimeoutError && error.method === 'thread/resume') {
                                    this.appServerResumeTimeouts.set(sessionKey, {
                                        threadId: requestedThreadId, count: this.resumeTimeoutCount(sessionKey, requestedThreadId) + 1,
                                    });
                                }
                                throw error;
                            }
                            this.appServerResumeTimeouts.delete(sessionKey);
                            if (this.appServerLifecycles.get(sessionKey) === lifecycle) {
                                this.appServerThreadIds.set(sessionKey, threadId);
                                this.appServerDynamicToolSignatures.set(sessionKey, dynamicToolSignature);
                            }
                            if (stopped || this.disposed) {
                                break;
                            }
                            this.appServerRoutes.set(threadId, onNotification);
                            deliveredItems.clear();
                            asyncDeliveryFailure = undefined;
                            completingTurnId = undefined;
                            openToolItems = 0;
                            sessionGovernor.touchSession(sessionKey);
                            const currentInput = userInputText(next.value);
                            // #5468: a capacity-recovery turn continues the thread's latest
                            // state with the recovery instruction instead of replaying the
                            // original request (its requirements already live in the thread).
                            const userInput = capacityRecoveryNext
                                ? CODEX_CAPACITY_RECOVERY_INSTRUCTION
                                : next.value.continuationContext && (!requestedThreadId || requestedThreadId !== threadId)
                                    ? `${next.value.continuationContext}\n${currentInput}` : currentInput;
                            rpcStage = 'turn-start';
                            activeTurnId = await lifecycle.startTurn(sessionKey, 
                            // #5467: when wiring already proves this session cannot receive
                            // async question forms (no interactive channel, no input
                            // context, no answer host, or the per-turn capability probe
                            // reporting a once-mode/stale host session), say so up-front
                            // instead of letting the model discover it through a runtime
                            // rejection — codex >=0.162 registers the async question tool
                            // from the model catalog regardless of our enablement flags,
                            // so the prompt is the layer we control. Blocking questions
                            // are unaffected (they ride onUserInput only).
                            !options.onUserInput || !options.onAsyncUserInputAnswer || !next.value.inputContext
                                || options.asyncUserInputCapable?.() === false
                                ? `${userInput}\n\n[Session note] This conversation cannot receive asynchronous question forms. When you need clarification, ask the user directly in your reply text instead of using an async question tool.`
                                : userInput, {
                                sandbox,
                                networkAccess: options.codexRuntime ? options.codexRuntime.networkAccess ?? true : this.networkAccess,
                                cwd: options.cwd,
                                model: codexModel,
                                reasoningEffort,
                            });
                            bindTurn(activeTurnId);
                            // #5429: consume the recovery flag only once the turn was
                            // ACCEPTED. A writer-conflict rejection below must re-send the
                            // recovery instruction on retry, not replay the original input
                            // (its requirements already live in the thread).
                            capacityRecoveryNext = false;
                            rpcStage = 'turn-active';
                            if (capacityRecoveryAttempt > 0) {
                                capacityAcceptedAt = Date.now();
                            }
                            logger.debug({ sessionKey, threadId, turnId: activeTurnId }, 'Codex turn started');
                            // Keep the lifecycle anchor available to control/steer consumers,
                            // but provide no user-facing content for this internal status.
                            push({
                                type: 'status',
                                content: '',
                                role: 'system',
                                metadata: { messageId: activeTurnId, sessionId: threadId },
                            });
                            if (stopped) {
                                await lifecycle.interrupt(sessionKey).catch(() => { });
                                break;
                            }
                            const completed = new Promise((resolveTurn, rejectTurn) => {
                                turnDone = (error) => error ? rejectTurn(error) : resolveTurn();
                            });
                            armStall();
                            for (const event of earlyEvents.splice(0)) {
                                onNotification(event.method, event.params);
                            }
                            await completed;
                            sessionGovernor.touchSession(sessionKey);
                        }
                        catch (error) {
                            // #5429: a deterministic RPC error RESPONSE — the app-server
                            // received the call and explicitly rejected it, as opposed to
                            // #5505's timeout/process uncertainty — carrying the writer-lock
                            // conflict family is a wait-able occupied state: nothing was
                            // submitted, so holding the original request and retrying after
                            // a bounded wait does NOT violate the uncertain-submission
                            // no-replay contract. Everything else keeps today's escape to
                            // the stream-level failure handler.
                            if (error instanceof CodexAppServerRpcError && isCodexWriterConflict(error.message)) {
                                writerConflictError = error;
                            }
                            else {
                                throw error;
                            }
                        }
                        finally {
                            bindTurn(undefined);
                            // #5505: read the lifecycle's own verdict while it still owns the
                            // session map — `uncertain` means the submission may have reached
                            // Codex and must never be replayed silently.
                            turnCloseUncertain = lifecycle?.snapshot(sessionKey)?.state === 'uncertain';
                            try {
                                await interruptFlight;
                                if (threadId && this.appServerRoutes.get(threadId) === onNotification) {
                                    this.appServerRoutes.delete(threadId);
                                }
                                await lifecycle?.close();
                            }
                            finally {
                                if (this.appServerLifecycles.get(sessionKey) === lifecycle) {
                                    this.appServerLifecycles.delete(sessionKey);
                                }
                                lifecycle = undefined;
                                if (stallTimer) {
                                    clearTimeout(stallTimer);
                                }
                                openToolItems = 0;
                                // Closing the transport precedes FIFO admission; thread ids
                                // remain available to this stream and later resumptions.
                                registration?.unregister();
                                lease.release();
                                llmReservation?.release();
                                llmReservation = undefined;
                            }
                        }
                        // #5429: occupied-session gate — the writer lock is held by
                        // another live writer. Never delete the lock, never signal the
                        // holder; hold the ORIGINAL request, warn visibly, and replay the
                        // same submission after a bounded, abortable wait (the rejection
                        // proved nothing was submitted, so replay is exact). /stop aborts
                        // the wait and ends the stream — the held request never executes
                        // late. Budget spent → the ORIGINAL error surfaces below via the
                        // stream-level handler instead of a blind replay.
                        if (writerConflictError !== undefined) {
                            const conflict = writerConflictError;
                            writerConflictError = undefined;
                            const delayMs = codexWriterConflictRetryDelay(retryAttempt, retryWaitedMs, writerConflictPolicy);
                            if (delayMs === undefined || !turnCanRetry) {
                                throw conflict;
                            }
                            logger.warn({ sessionKey, threadId, stage: rpcStage, code: conflict.code, retryAttempt: retryAttempt + 1, delayMs, cause: conflict.message }, 'Codex thread writer lock held by another writer; holding the request and waiting to retry (#5429)');
                            push({ type: 'status', role: 'system', content: `⏳ Codex 会话正被另一个写入方占用（线程写入锁未释放），原请求已保留，将在 ${(delayMs / 1000).toFixed(1)} 秒后自动重试（${retryAttempt + 1}/${writerConflictPolicy.maxRetries}）。` });
                            if (!await waitForCodexOverloadRetry(delayMs, admissionAbort.signal)) {
                                break;
                            }
                            retryWaitedMs += delayMs;
                            continue;
                        }
                        if (stopped || !deferredTurnOverload) {
                            break;
                        }
                        const failure = deferredTurnOverload;
                        if (capacityHealthyFrom !== undefined && capacityFirstFailureAt !== undefined) {
                            // Exclude the proven-healthy accepted request, preserving every
                            // previous wait and failed recovery interval plus the attempt cap.
                            capacityFirstFailureAt += Math.max(0, Date.now() - capacityHealthyFrom);
                            capacityHealthyFrom = undefined;
                        }
                        // Once the logical input has made work, even an empty failed recovery
                        // must continue the thread rather than replay the original request.
                        const preWorkRetry = turnCanRetry && capacityRecoveryAttempt === 0;
                        let delayMs;
                        if (preWorkRetry) {
                            delayMs = codexOverloadRetryDelay(failure, retryAttempt, retryWaitedMs);
                        }
                        else {
                            // #5468: an explicit capacity failure after progress continues
                            // on the same thread (ensureThread re-resumes it) instead of
                            // settling; the next turn carries the recovery instruction.
                            capacityFirstFailureAt ??= Date.now();
                            delayMs = codexCapacityRecoveryDelay(failure, capacityRecoveryAttempt, capacityFirstFailureAt, capacityRecoveryPolicy);
                        }
                        // #5494 review: capacity-class waits join the process-wide cooldown
                        // — align past the shared deadline, re-fit the budget (an aligned
                        // wait that no longer fits gives up rather than hanging), then
                        // publish the final wait for other sessions to align behind.
                        if (delayMs !== undefined && isCodexCapacityFailure(failure)) {
                            delayMs = alignCodexCapacityWait(codexModel ?? '', delayMs);
                            const fitsBudget = preWorkRetry
                                ? retryWaitedMs + delayMs <= CODEX_OVERLOAD_MAX_WAIT_MS
                                : Date.now() + delayMs - capacityFirstFailureAt <= capacityRecoveryPolicy.budgetMs;
                            if (!fitsBudget) {
                                delayMs = undefined;
                            }
                            else {
                                recordCodexCapacityCooldown(codexModel ?? '', delayMs);
                            }
                        }
                        if (delayMs === undefined) {
                            const recoveryReason = !preWorkRetry && isCodexCapacityFailure(failure)
                                ? capacityRecoveryAttempt >= capacityRecoveryPolicy.maxAttempts
                                    ? 'capacity_recovery_attempt_limit' : 'capacity_recovery_budget_exhausted'
                                : undefined;
                            push({ type: 'result', role: 'assistant', content: `❌ Codex turn failed: ${failure.message}${capacityRecoveryAttempt ? `（已自动续接 ${capacityRecoveryAttempt} 次后仍容量不足）` : ''}`,
                                metadata: { terminatedReason: 'turn_failed', terminationDetail: `${failure.message}${capacityRecoveryAttempt ? `; capacityRecoveryAttempts=${capacityRecoveryAttempt}` : ''}${recoveryReason ? `; ${recoveryReason}; capacityRecoveryElapsedMs=${Math.max(0, Date.now() - capacityFirstFailureAt)}; capacityRecoveryBudgetMs=${capacityRecoveryPolicy.budgetMs}` : ''}` } });
                            break;
                        }
                        if (preWorkRetry) {
                            logger.warn({ sessionKey, retryAttempt: retryAttempt + 1, delayMs, cause: failure.message }, 'Retrying Codex overload before output or tools');
                            push({ type: 'status', role: 'system', content: `⏳ Codex 服务暂时过载，将在 ${(delayMs / 1000).toFixed(1)} 秒后重试（${retryAttempt + 1}/${CODEX_OVERLOAD_MAX_RETRIES}）。` });
                        }
                        else {
                            capacityRecoveryAttempt += 1;
                            capacityRecoveryNext = true;
                            const budgetRemainingMs = Math.max(0, capacityFirstFailureAt + capacityRecoveryPolicy.budgetMs - Date.now() - delayMs);
                            logger.warn({ sessionKey, threadId, turnId: deferredFailedTurnId, capacityRecoveryAttempt, delayMs, budgetRemainingMs, cause: failure.message }, 'Continuing Codex thread after capacity failure (#5468)');
                            push({ type: 'status', role: 'system', content: `⏳ 模型容量暂时不足，本会话已有进展已保留，将在 ${(delayMs / 1000).toFixed(1)} 秒后于同一会话内自动续接（第 ${capacityRecoveryAttempt}/${capacityRecoveryPolicy.maxAttempts} 次，剩余预算约 ${Math.round(budgetRemainingMs / 1000)} 秒）。` });
                        }
                        if (!await waitForCodexOverloadRetry(delayMs, admissionAbort.signal)) {
                            break;
                        }
                        retryWaitedMs += delayMs;
                    }
                }
            }
            catch (error) {
                // #5505: the typed failure must reach the consumer with its structure
                // (class, RPC method, stage, elapsed timeout, unknown submission
                // state) instead of degrading to a bare string the stream-end
                // settlement then overwrites with a generic iterator-ended report.
                const failure = error instanceof Error ? error : new Error(String(error));
                const rpcTimeout = error instanceof CodexAppServerRequestTimeoutError ? error : undefined;
                // #5801: the hint rides on the declared error text (the only channel
                // the ChatAgent failure notice prints verbatim), so the user learns
                // the /reset recovery on the first timeout, not after the third.
                const resumeTimeouts = rpcTimeout?.method === 'thread/resume' && rpcStage === 'ensure-thread'
                    ? this.resumeTimeoutCount(sessionKey, threadId) : 0;
                if (!stopped) {
                    logger.warn({
                        sessionKey,
                        stage: rpcStage,
                        errorKind: failure.name,
                        // #5429 (E6 gap): the root-cause text also belongs in the
                        // provider-level warn, not only the ChatAgent settlement —
                        // e.g. the writer-lock rejection wording stays searchable here.
                        message: failure.message,
                        ...(rpcTimeout ? { method: rpcTimeout.method, timeoutMs: rpcTimeout.timeoutMs } : {}),
                        ...(resumeTimeouts ? { resumeTimeouts, resumeTimeoutCap: CODEX_RESUME_TIMEOUT_CAP } : {}),
                        uncertainSubmission: turnCloseUncertain,
                        ...(failure.cause !== undefined ? { cause: failure.cause instanceof Error ? failure.cause.message : String(failure.cause) } : {}),
                    }, 'Codex app-server stream failed before a terminal result');
                    push({
                        type: 'error',
                        content: resumeTimeouts
                            ? `${failure.message} ${codexThreadResumeTimeoutHint(resumeTimeouts, CODEX_RESUME_TIMEOUT_CAP)}`
                            : failure.message,
                        role: 'system',
                        metadata: {
                            error: {
                                kind: failure.name,
                                ...(rpcTimeout ? { method: rpcTimeout.method, timeoutMs: rpcTimeout.timeoutMs } : {}),
                                ...(rpcStage ? { stage: rpcStage } : {}),
                                ...(turnCloseUncertain ? { uncertain: true } : {}),
                                ...(failure.cause !== undefined ? { cause: failure.cause instanceof Error ? failure.cause.message : String(failure.cause) } : {}),
                            },
                        },
                    });
                }
            }
            finally {
                asyncInputs.close();
                await interruptFlight;
                llmReservation?.release();
                if (stallTimer) {
                    clearTimeout(stallTimer);
                }
                if (wasEvicted) {
                    // Issue #4987: ChatAgent must end idle eviction without reconnecting.
                    push({ type: 'result', content: '', role: 'system', metadata: { terminatedReason: 'evicted' } });
                }
                if (this.appServerStops.get(sessionKey) === stopSession) {
                    this.appServerStops.delete(sessionKey);
                }
                if (threadId && this.appServerRoutes.get(threadId) === onNotification) {
                    this.appServerRoutes.delete(threadId);
                }
                done = true;
                wake();
            }
        })();
        const iterator = (async function* () {
            while (!done || queue.length > 0) {
                if (queue.length === 0) {
                    await new Promise((resolveWake) => wakeups.push(resolveWake));
                    continue;
                }
                yield queue.shift();
            }
        })();
        return {
            handle: {
                close: () => stopHandle('codex app-server stream closed'),
                cancel: () => stopHandle('codex app-server stream cancelled'),
                get capacityQueued() { return llmReservation?.queued ?? false; },
                get inputDelivery() { return llmReservation?.queued ? 'queued' : undefined; },
                interrupt: () => stopped
                    ? Promise.reject(new Error('codex app-server stream is closed'))
                    : lifecycle?.interrupt(sessionKey) ?? Promise.reject(new Error('No active app-server turn')),
                steer: async (text) => {
                    try {
                        if (stopped || !lifecycle) {
                            throw new CodexNoActiveTurnError('steer', lifecycle?.snapshot(sessionKey) ?? { sessionKey, state: 'idle' });
                        }
                        turnCanRetry = false;
                        return { turnId: await lifecycle.steer(sessionKey, text) };
                    }
                    catch (error) {
                        // Only explicit non-acceptance permits the host to enqueue once.
                        // Transport failures, internal errors and mismatched ACKs retain
                        // their original cause and unknown delivery outcome.
                        if (error instanceof CodexNoActiveTurnError ||
                            (error instanceof CodexAppServerRpcError && [-32600, -32601, -32602].includes(error.code))) {
                            throw new LiveInputRejectedError(error.message, { cause: error });
                        }
                        throw error;
                    }
                },
                get sessionId() {
                    return threadId;
                },
            },
            iterator,
        };
    }
    /** #5801: consecutive thread/resume timeouts recorded for sessionKey's thread; 0 when none or for another thread. */
    resumeTimeoutCount(sessionKey, threadId) {
        const record = this.appServerResumeTimeouts.get(sessionKey);
        return threadId && record?.threadId === threadId ? record.count : 0;
    }
    /** #5801: the timeout count when it has reached the cap (resume must be skipped), else undefined. */
    abandonedResume(sessionKey, threadId) {
        const count = this.resumeTimeoutCount(sessionKey, threadId);
        return count >= CODEX_RESUME_TIMEOUT_CAP ? count : undefined;
    }
    createAppServerLifecycle(binary, sessionKey, correlation, onUserInput, onDynamicToolCall, asyncInputs, onAsyncAnswer, environment, extraSkillRoots, accessApi) {
        const lifecycle = new CodexAppServerLifecycle({
            binary,
            sessionKey,
            correlation,
            extraSkillRoots,
            // Issue #5338: API access injects the model provider entry (config
            // args) and carries its credential in the child environment.
            ...(accessApi ? { configArgs: codexModelProviderArgs(accessApi) } : {}),
            ...(accessApi ? { env: { ...(environment ?? this.env), [CODEX_API_KEY_ENV]: accessApi.apiKey } } : {}),
            ...(this.appServerRequestTimeoutMs ? { requestTimeoutMs: this.appServerRequestTimeoutMs } : {}),
            onUserInput,
            onDynamicToolCall,
            asyncInputs,
            onAsyncAnswer,
            env: environment ?? this.env,
            onNotification: (method, params) => {
                // #5607 rework: the app-server surfaces the plan's real rate-limit
                // windows through account/thread-level notifications that carry no
                // turnId — the per-session router below would drop them. Feed the
                // weekly-quota ledger first (defensive extraction; anything without
                // window fields is a no-op), then route as before.
                if (method === 'account/rateLimits/updated' || method === 'thread/tokenUsage/updated') {
                    this.weeklyQuota.recordRateLimits(params, `app-server ${method}`);
                }
                const threadId = params?.threadId;
                if (threadId) {
                    this.appServerRoutes.get(threadId)?.(method, params);
                }
            },
            onExit: (exit) => {
                if (this.appServerLifecycles.get(sessionKey) !== lifecycle) {
                    return;
                }
                const error = new Error(`codex app-server exited (code=${String(exit.code)}, signal=${String(exit.signal)})`);
                const threadId = lifecycle.snapshot(sessionKey)?.threadId;
                if (threadId) {
                    this.appServerRoutes.get(threadId)?.('transport/exited', { error });
                }
            },
        });
        this.appServerLifecycles.set(sessionKey, lifecycle);
        return lifecycle;
    }
    // --------------------------------------------------------------------------
    // Environment checks (S1 fail-fast) + lifecycle
    // --------------------------------------------------------------------------
    /**
     * Check whether the codex CLI binary is on PATH and auth is present.
     * Returns `false` (never throws) — actionable detail in getInfo().
     */
    validateConfig() {
        if (this.disposed) {
            return false;
        }
        return this.findCodexBinary() !== undefined && this.hasAuth();
    }
    dispose() {
        this.disposed = true;
        for (const stop of this.appServerStops.values()) {
            stop();
        }
        this.appServerStops.clear();
        for (const lifecycle of this.appServerLifecycles.values()) {
            void lifecycle.close();
        }
        this.appServerLifecycles.clear();
        this.appServerThreadIds.clear();
        this.appServerResumeTimeouts.clear();
        this.appServerDynamicToolSignatures.clear();
    }
    // --------------------------------------------------------------------------
    // Internals
    // --------------------------------------------------------------------------
    /**
     * Resolve `codex` on PATH (first executable wins). Sync fs scan instead of
     * `codex --version` — the boolean contract is sync; executing the binary
     * happens in the S2 bridge where failures map onto stream errors.
     */
    findCodexBinary() {
        const pathValue = this.env.PATH ?? '';
        for (const dir of pathValue.split(delimiter)) {
            if (!dir) {
                continue;
            }
            const candidate = join(dir, this.binaryName());
            if (isExecutable(candidate)) {
                return candidate;
            }
        }
        return undefined;
    }
    /** Windows needs the .cmd shim; everywhere else the bare name. */
    binaryName() {
        return process.platform === 'win32' ? 'codex.cmd' : 'codex';
    }
    /**
     * Codex home directory: CODEX_HOME if set, else ~/.codex — mirroring the
     * CLI's own resolution so the check agrees with what codex exec reads.
     */
    codexHome() {
        return this.env.CODEX_HOME || join(homedir(), '.codex');
    }
    /** OAuth completed ⇔ auth.json exists under the codex home. */
    hasAuth() {
        return existsSync(join(this.codexHome(), AUTH_FILE));
    }
}
/** True when `p` exists and is executable (access throws otherwise). */
function isExecutable(p) {
    try {
        accessSync(p, constants.X_OK);
        return true;
    }
    catch {
        return false;
    }
}

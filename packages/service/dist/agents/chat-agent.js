/**
 * ChatAgent - Platform-agnostic direct chat abstraction with Streaming Input.
 *
 * Issue #644: Refactored to ensure complete isolation between chat sessions.
 * Each ChatAgent instance is bound to a single chatId at construction time.
 *
 * Issue #697: Extracted types and message builder to separate modules.
 *
 * Key Features:
 * - Streaming Input Mode: Uses SDK's streamInput() for real-time message delivery
 * - Single chatId binding: Each ChatAgent serves exactly one chatId
 * - Persistent Context: Session context persists until manual reset (/reset) or shutdown
 *
 * Architecture (Issue #644):
 * ```
 * AgentPool
 *     └── Map<chatId, ChatAgent>
 *             └── Each ChatAgent handles ONE chatId only
 *                     └── Single Query + Channel pair
 * ```
 *
 * Separation of Concerns:
 * - ConversationOrchestrator: Thread root and context tracking
 * - RestartManager: Restart policy and circuit breaker
 * - MessageBuilder: Enhanced content building (Issue #697)
 * - ChatAgent: Orchestration, callbacks, and main logic flow
 *
 * Extends BaseAgent to inherit:
 * - SDK configuration building
 * - Iterator timeout handling
 * - Provider diagnostics
 * - Error handling
 *
 * Issue #2717: Migrated from @disclaude/worker-node to @disclaude/service.
 * Agents live with the service that owns their lifecycle.
 */
import { addCompletionReaction } from './completion-reaction.js';
import { bindVerifiedInputContext } from './input-provenance.js';
import { admitVerifiedTurn, releaseVerifiedTurn } from './verified-turn.js';
import { compactNarrationPayloads } from './narration-compaction.js';
import { runWithDeliveryTaskId } from './delivery-task-context.js';
import { BaseAgent, MessageBuilder, MessageChannel, RestartManager, ConversationOrchestrator, EmptyTurnRetryPolicy, getErrorStderr, isStartupFailure, tagErrorCategory, sanitizeDiagnosticText, isEgressConnectivityFailure, StreamingReplyDriver, REACTIONS, TurnSupersededError, LiveInputRejectedError, } from "../../../core/dist/index.js";
import { getDebugGroupService } from '../services/debug-group-service.js';
import { HistoryManager } from './history-manager.js';
import crypto from 'node:crypto';
import { SERVICE_VERSION } from '../version.js';
import { appendFailureReportLink } from './failure-report-link.js';
// Issue #5762 (T-120): one-line brief for the narration-silent heartbeat.
import { buildHeartbeatBrief, labelForToolUse, normalizeHeartbeatDetail, } from './heartbeat-brief.js';
function sanitizeLifecycleReason(reason) {
    return String(reason).replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').slice(0, 240);
}
/**
 * Issue #4626: consecutive user-visible send failures tolerated before the
 * per-session delivery circuit opens. Transient channel trouble (5xx / network)
 * gets a small retry budget; 4xx opens the circuit immediately (see
 * {@link extractSendHttpStatus}).
 */
const MAX_CONSECUTIVE_SEND_FAILURES = 3;
const SEND_CIRCUIT_COOLDOWN_MS = 30_000;
/**
 * Issue #5470: bounded backlog of user-visible payloads skipped while the
 * delivery circuit is open. Oldest entries are dropped first — a recovered
 * channel re-sends the recent, actionable replies (a completed task's final
 * reply above all); ancient ones are long stale.
 */
const SEND_CIRCUIT_BACKLOG_MAX = 10;
/**
 * Issue #4626: best-effort HTTP status extraction from a channel send error.
 *
 * The Feishu/lark SDK surfaces axios-style errors where the status lives on
 * `.response.status` (see extractFeishuApiError in feishu-channel.ts for the
 * full body-shape normalization); other channels may set `.status` directly.
 * `undefined` means no status is known (network error / bare Error) — callers
 * treat that as transient.
 */
function extractSendHttpStatus(err) {
    if (!err || typeof err !== 'object') {
        return undefined;
    }
    const e = err;
    const status = e.response?.status ?? e.status ?? e.detail?.httpStatus ?? (e.authExpired === true ? 401 : undefined);
    return typeof status === 'number' && Number.isInteger(status) && status >= 100 && status < 600 ? status : undefined;
}
/** Feishu business error 230025 means content size, not an invalid target. */
function isOversizedFeishuMessageError(err) {
    if (!err || typeof err !== 'object') {
        return false;
    }
    const e = err;
    return Number(e.response?.data?.code ?? e.code) === 230025;
}
/**
 * Issue #4649 (review ③): bound on the turn-completion registry, mirroring
 * the pendingTurnAnchors bound — a parked/dead session with no iterator
 * draining must not grow either structure unboundedly.
 */
const MAX_TURN_COMPLETIONS = 50;
/** Issue #5394: coarse elapsed rendering for busy-queue notices. */
function formatElapsedForNotice(ms) {
    if (ms < 60_000) {
        return `${Math.max(1, Math.round(ms / 1_000))} 秒`;
    }
    const minutes = Math.floor(ms / 60_000);
    if (minutes < 60) {
        return `${minutes} 分钟`;
    }
    return `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分钟`;
}
/**
 * Issue #5654: narration-silence window for the platform-side progress
 * heartbeat. Backends like dsh/glm-5.3 run 400+ tool calls per turn with
 * almost no pre-tool text, so the #5377 narration pipeline gets no input and
 * the user cannot tell "working" from "hung" without poking the bot. The
 * heartbeat is platform text that only fires when BOTH hold: the model has
 * narrated nothing user-visible for this long, and tool calls actually ran
 * since the last heartbeat — so a narrating turn never sees one (#5377
 * semantics untouched), a stalled stream never claims activity, and the
 * reset-on-send silence clock bounds the rate to one per window.
 */
export const HEARTBEAT_SILENCE_MS = 5 * 60_000;
/**
 * Issue #5719 (T-102): the #5654 heartbeat is only evaluated when an SDK
 * event arrives (each `tool_use`). A long task that spends its whole runtime
 * inside ONE tool call — e.g. ~10-minute video generation — produces zero
 * events while the tool runs, so no evaluation ever happens and the user sees
 * no progress at all. The timer backstop below re-evaluates on a tick; it
 * deliberately requires 1.5× the event-path silence window so it can never
 * beat the next tool_use/result event to a heartbeat the event path would
 * have produced anyway (#5654 behavior unchanged for event-driven turns).
 */
export const HEARTBEAT_TIMER_SILENCE_MS = Math.round(HEARTBEAT_SILENCE_MS * 1.5);
/** Issue #5719 (T-102): evaluation cadence of the timer backstop. */
export const PROGRESS_HEARTBEAT_TICK_MS = 30_000;
// 2026-09-08: mid-stream 中断自动续跑(诊断见 ./docs 之外 —— ES 双侧证据:agent「同一
// tool use 后中断」= 续写调用在 200 已锁后静默,proxy 只能补「看似成功」的收尾)。
// MIDSTREAM_MARKER —— proxy(litellm custom_callbacks._MIDSTREAM_INTERRUPT_MARKER)在
// mid-stream 恢复补发的正文里带的标记;两端必须逐字节一致。下游收到它 = 本 turn 实际被
// 上游截断,而非一次正常完成的 turn(stop_reason 不可靠:SDK 在 tool_use→stall 双 turn
// 聚合后不回传 proxy 补发的 end_turn)。标记原样成为 assistant 正文到达本层。
const MIDSTREAM_MARKER = '[proxy:midstream-interrupted]';
// 续跑 nudge 的投递延迟:须大于该 deployment 的冷却 TTL(proxy 对 IdleWatchdog 死亡冷却
// deployment 180s 且 enable_pre_call_checks 会让冷却期内新请求直接失败),否则 nudge 撞在
// 冷却路上立刻报错。默认 200s ≈ cooldown 180s + margin。env 可调(运行时读取,测试可控)。
function midstreamRetryDelayMs() {
    const v = Number.parseInt(process.env.DISCLAUDE_MIDSTREAM_RETRY_DELAY_MS ?? '', 10);
    return Number.isFinite(v) && v >= 0 ? v : 200_000;
}
// #5505: rebuild a provider-declared stream failure as a real Error whose
// constructor name keeps the original class identity (e.g.
// CodexAppServerRequestTimeoutError), because classification reads
// constructor.name — a plain `new Error()` with a renamed `.name` would
// classify as UNKNOWN and lose the timeout category. Classes are cached per
// kind so the set stays bounded.
const declaredFailureClasses = new Map();
function declaredFailureError(kind, message) {
    const name = kind && kind.trim() ? kind : 'ProviderStreamError';
    let declaredClass = declaredFailureClasses.get(name);
    if (!declaredClass) {
        declaredClass = class extends Error {
        };
        Object.defineProperty(declaredClass, 'name', { value: name });
        declaredFailureClasses.set(name, declaredClass);
    }
    return new declaredClass(message);
}
/**
 * ChatAgent - Platform-agnostic direct chat abstraction with Streaming Input.
 *
 * Issue #644: Each ChatAgent instance is bound to a single chatId.
 * No session management needed - each ChatAgent = one chatId.
 */
export class ChatAgent extends BaseAgent {
    /** Agent type identifier (Issue #282) */
    type = 'chat';
    /** Agent name for logging */
    name = 'ChatAgent';
    /** The chatId this ChatAgent is bound to (Issue #644) */
    boundChatId;
    sdkSessionKey;
    /**
     * Callbacks for sending responses to the channel.
     * Updated per-message to support multi-channel routing (Issue #3776).
     */
    callbacks;
    // Issue #1916: Dynamic cwd resolution for project-scoped Agent context switching
    cwdProvider;
    // Issue #4448 (direction #1): structured cwd resolution — same inputs as
    // cwdProvider but distinguishes unbound from bound-missing, so the workspace
    // fallback can be surfaced to the user instead of only logger.warn.
    cwdResolver;
    // Issue #4448 (nit): the bound-missing target already warned to this chat
    // (per agent instance), so restart cycles don't re-announce the same missing
    // directory. Cleared when the binding resolves cleanly again.
    warnedMissingWorkingDir;
    // Single Query and Channel for this chatId (Issue #644: no longer using SessionManager)
    queryHandle;
    channel;
    isSessionActive = false;
    // Issue #3985: Track whether the agent is actively processing a user message.
    // Unlike isSessionActive (which stays true as long as the agent loop is open),
    // this flag is true only between receiving a user message and receiving the
    // corresponding `result` from the SDK. This allows the scheduler to distinguish
    // between "session exists but idle" and "actively processing a message".
    isProcessingMessage = false;
    // Start of the most recent turn, retained for activity diagnostics.
    turnStartedAtMsPrivate = 0;
    // Issue #5549: the verified human identity a chat is serving follows its
    // native turn. A turn's input context is stashed when the input is queued
    // and registered only when the iterator takes that input up
    // (consumeTurnAnchor), so a message merely queued behind a running turn
    // never replaces the running turn's identity; every path that ends the
    // turn clears it, so a settled turn is never attributed a later CLI call.
    verifiedTurnInputs = new Map();
    verifiedTurn;
    activeTurnMessageIdValue;
    /** Message identity of the turn currently consumed by the persistent iterator. */
    get activeTurnMessageId() { return this.activeTurnMessageIdValue; }
    set activeTurnMessageId(messageId) {
        this.activeTurnMessageIdValue = messageId;
        releaseVerifiedTurn(this.verifiedTurn);
        this.verifiedTurn = messageId === undefined ? undefined : admitVerifiedTurn(this.verifiedTurnInputs.get(messageId));
        if (messageId !== undefined) {
            this.verifiedTurnInputs.delete(messageId);
        }
    }
    // Issue #5394: busy-queue notice context. The running turn's trigger line
    // is captured at its (non-queued) push; its latest decision narration is
    // refreshed as the turn streams. Both feed the one-line summary queued
    // inputs receive instead of a fixed "still busy" string.
    activeTurnTriggerLine = '';
    activeTurnNarration = '';
    lastActivityAtPrivate = 0;
    lastActivityTypePrivate = 'created';
    backgroundTaskIds = new Set();
    queryExecutions = new Set();
    backgroundContinuationPending = false;
    workSettlementError;
    workSettlementWaiters = new Set();
    hasBackgroundTaskSnapshot = false;
    // Turn-sequence scoping for snapshot-vs-bookend conflicts: a snapshot taken
    // mid-turn stays authoritative until that turn's result settles, so a same-
    // turn terminal bookend (potentially stale/duplicate) must not clear it,
    // while a terminal notification in a later turn is newer information than
    // the snapshot and must be honored (#5330 killed-child release).
    turnSequence = 0;
    backgroundSnapshotTurnSeq = -1;
    releaseBackgroundIndicator;
    activityThreadRootId;
    // Provider stall (#3706, #5283): set when the provider's watchdog
    // terminated the stream. Checked at the iterator-end/restart decision point to
    // suppress the auto-restart (would immediately re-stall) while keeping context.
    stalledTerminated = false;
    // Issue #4442 (part 3): set when the provider terminated the stream with the
    // synthetic empty-stream result (200-OK-zero-content after in-request retries
    // exhausted). Same interception role as stalledTerminated: suppress the
    // unexpected-end auto-restart while keeping context — the failure is already
    // accounted via recordFailure('empty-stream') in the result branch.
    emptyStreamTerminated = false;
    // Issue #4391 (part 2 review): ChatAgent's own disposed marker. BaseAgent's
    // `initialized` is never set to true on any production path (only test mocks
    // force it), so a `!this.initialized` disposed-check would be dead in
    // production. Set synchronously at the top of dispose() so a replay timer
    // racing an in-flight dispose sees it.
    disposed = false;
    // Issue #4391 (part 2 review): bumped on every startAgentLoop() and reset().
    // Lets a processIterator invocation detect that its session was torn down
    // and superseded mid-flight (empty-turn reset+replay) — see the interception
    // next to the stalledTerminated check in processIterator.
    sessionGeneration = 0;
    stoppedQueryGenerations = new Set();
    stopReasons = new Map();
    // Issue #4626: user-visible delivery isolation state. A channel sendMessage
    // failure (invalid receive_id → 400, transient 5xx, network blip) used to
    // propagate out of the for-await loop in processIterator → "Iterator error"
    // → "Agent loop error" → session teardown, killing healthy in-flight work
    // (a scheduled audit ran 38 days silently dead on one typo'd chatId).
    // Delivery policy resets on every startAgentLoop(); an epoch rejects stale sends.
    consecutiveSendFailures = 0;
    sendCircuitOpen = false;
    sendCircuitRetryAt = 0;
    sendCircuitProbeInFlight = false;
    sendCircuitEpoch = 0;
    // Issue #5470: replies skipped by the open circuit are backlogged (bounded)
    // instead of dropped, and a timer probes recovery at the cooldown deadline —
    // without new agent output the circuit otherwise stayed open forever and the
    // completed task's final reply never reached the user.
    sendCircuitBacklog = [];
    sendCircuitRecoveryTimer;
    sendCircuitBacklogFlushInFlight = false;
    activeLifecycleContext;
    pendingLifecycleContexts = [];
    didDeliverUserVisibleThisTurn = false;
    // Issue #4391 (#4194 follow-up ②): empty-turn session-reset + bounded replay.
    // The policy locks eligibility (real-user messages only — synthetic sched-*/push_*
    // IDs are never replayed, they are not valid reply roots) and bounding (exactly
    // one retry per chat until a successful turn resets it). See
    // packages/core/src/agents/empty-turn-retry-policy.ts (part 1) and
    // docs/designs/empty-turn-session-reset-design.md.
    emptyTurnRetryPolicy = new EmptyTurnRetryPolicy();
    // Issue #4391: the params of the most recent processMessage() call (the turn
    // currently in flight once pushed). Stashed for EVERY message — synthetic
    // included — because eligibility is decided from its messageId by the policy
    // (a synthetic turn must not replay an older stashed real message either).
    lastTurnMessage;
    // Issue #4391: monotonically increasing sequence stamped on each
    // processMessage() call. A scheduled replay captures the seq at schedule time
    // and is dropped if a newer message arrived in between — the replay must
    // never clobber or reorder behind the user's newer input.
    messageSeq = 0;
    // 2026-09-08: mid-stream 上游中断的同会话自动续跑预算。语义 = 「每个健康间隙一次」:
    // recordSuccess 重新武装(置 true);本次续跑消耗后置 false → 同一健康间隙内再次中断
    // 只发 ❌ 不再续(防 ark 持续故障时空转)。once-mode(计划任务)turn 后 channel 即关,
    // 无人在看且续跑 nudge 会撞「消息未送达」噪音 → 这类一律发 ❌,由调度方决定重投。
    midstreamAutoRetryAvailable = true;
    // Issue #2926: AbortController for immediate stop/reset of running Agent loop
    abortController = null;
    // Managers for separated concerns
    conversationOrchestrator;
    restartManager;
    // Message builder (Issue #697)
    messageBuilder;
    // Stable guidance belongs once to an admitted query/capability context (#5019).
    // Rejected input must not consume it; new queries get it again.
    deliveredMessageContext;
    configureQueryOptions;
    // History loading (Issue #955, #1230, #3996) — extracted into HistoryManager (Issue #4125 part 2)
    historyManager;
    turnRecovery;
    /** Issue #5400: sink for the per-chat last-failure registry. */
    failureRecorder;
    /** Issue #5762 (T-120): `agent.progressHeartbeat.detail`, normalized at construction. */
    progressHeartbeatDetail;
    serviceClosing = false;
    restartInterruptionInProgress = false;
    recoveryRunIds = new Map();
    serviceRestartInterruptedGenerations = new Set();
    /**
     * Chat type for the current conversation (e.g., 'p2p', 'group', 'topic').
     * Updated on each processMessage() call. Issue #3641.
     */
    chatType;
    /**
     * Issue #4587 (part 1, review fix): FIFO of reply anchors for user messages
     * pushed onto the CURRENT session's channel but not yet consumed by an SDK
     * turn. Entry order = push order; `undefined` entries (plain-group /
     * synthetic messages) keep their slot so turn↔message pairing stays aligned.
     *
     * Why a queue and not a single field: one processIterator (session) serves
     * MANY turns. processMessage(B) runs synchronously even while A's turn is
     * mid-flight (no busy-gating on the user path), so any single mutable
     * "current anchor" field is overwritten by B before A's tail outputs are
     * emitted — re-introducing exactly the cross-thread hijack part 1 set out
     * to fix (A's reply landing in B's thread). The iterator instead consumes
     * one anchor per turn at the turn's first event (see processIterator), so
     * each turn replies into its own thread even with interleaved arrivals.
     *
     * Reset on startAgentLoop (fresh session) and reset(); bounded to avoid
     * unbounded growth if turns never drain (iterator parked/dead session).
     */
    pendingTurnAnchors = [];
    // Issue #4808: keep turn identity alongside the reply anchor so completion
    // settlement can target the message whose turn actually ended.
    pendingTurnMessageIds = [];
    busyMessageAdmissions = new Map();
    turnsWithLiveInput = new Set();
    // Issue #5464: EXPLICIT thread identity of each turn's starter message
    // (`replyRootId ?? threadRootId` — no sticky orchestrator fallback), keyed by
    // the starter's messageId. Busy-input steering compares the incoming
    // message's explicit identity against the RUNNING turn's recorded identity:
    // only same-topic follow-ups may steer; a thread-less main-session message
    // queues as its own task instead of being hijacked into a topic turn.
    // Bounded like busyMessageAdmissions; presence (`has`) distinguishes a
    // recorded main-session turn (`undefined` value) from an unknown owner
    // (legacy/injected paths), which keeps the pre-#5464 steer behavior.
    turnStartThreadKeys = new Map();
    // #5435: the DELIVERY anchor each turn's starter recorded (the value
    // enqueueTurnAnchor pushed to pendingTurnAnchors — explicit identity, or
    // the chat-level sticky root for a thread-less starter). Busy-input
    // receipts reuse it so a supplement's receipt lands in the topic the
    // running turn's own replies go to, instead of the bare main session.
    // The sticky root itself cannot be read at receipt time: every accepted
    // input (the supplement included) overwrites it with its own message id.
    turnStartAnchors = new Map();
    // #5758: busy-input supplements that arrived during the turn-start window —
    // after the next turn's admission but before its first SDK event assigned
    // activeTurnMessageId, when steer is not yet addressable and the supplement
    // would otherwise queue as its own turn (the model then re-asks the question
    // the supplement already answered). Each candidate IS the already-enqueued
    // FIFO row, so a non-accepted retry keeps the exact queued-turn status quo;
    // it gets exactly one steer retry when consumeTurnAnchor gives the turn
    // receive capability. Bounded like every other per-session accounting map.
    deferredLiveInputs = new Map();
    // Issue #3124: One-shot mode & task completion
    // When onceMode is true, processIterator closes the channel after the first
    // `result` message and resolves the completion promise, enabling blocking
    // one-shot execution via processMessage + taskComplete.
    onceMode = false;
    taskCompletionPromise;
    taskCompletionResolve;
    taskCompletionReject;
    // Issue #4063 / #4649 (review ③): per-MESSAGE turn-completion registry
    // (works in persistent mode, unlike taskComplete). One entry per accepted
    // channel push, keyed by messageId, insertion-ordered. See
    // createTurnCompletion for why this is a registry and not the pre-#4649
    // single slot.
    turnCompletions = new Map();
    constructor(config) {
        super(config);
        // Issue #644: Bind chatId at construction time
        this.boundChatId = config.chatId;
        this.sdkSessionKey = config.sdkSessionKey ?? config.chatId;
        this.callbacks = config.callbacks;
        this.turnRecovery = config.turnRecovery;
        this.failureRecorder = config.failureRecorder;
        this.cwdProvider = config.cwdProvider;
        // Issue #4448 (direction #1)
        this.cwdResolver = config.cwdResolver;
        // Initialize history manager (Issue #955, #1230, #3996)
        this.historyManager = new HistoryManager({
            chatId: this.boundChatId,
            logger: this.logger,
            callbacks: this.callbacks,
        });
        // Issue #3696: skip history loading when --no-context was used
        if (config.skipHistory) {
            this.historyManager.markSkipped();
        }
        // Initialize managers
        this.conversationOrchestrator = new ConversationOrchestrator({ logger: this.logger });
        this.restartManager = new RestartManager({
            logger: this.logger,
            maxRestarts: 3,
            initialBackoffMs: 5000, // Start with 5 seconds
            maxBackoffMs: 60000, // Max 1 minute
        });
        this.messageBuilder = new MessageBuilder(this.agentBackend === 'codex' ? {
            ...config.messageBuilderOptions,
            buildStableToolsSection: ctx => [
                config.messageBuilderOptions?.buildStableToolsSection?.(ctx),
                'For Codex Code Mode, "Script running with cell ID" means the execution and its pending tool call are still running. Resume that same cell with wait until it completes or fails before polling the same process again with write_stdin; do not abandon the cell and start a concurrent poll that can consume its final result.',
            ].filter(Boolean).join('\n'),
        } : config.messageBuilderOptions);
        this.configureQueryOptions = config.configureQueryOptions;
        this.progressHeartbeatDetail = normalizeHeartbeatDetail(config.progressHeartbeatDetail);
        this.logger.info({ chatId: this.boundChatId, skipHistory: config.skipHistory }, 'ChatAgent created for chatId');
    }
    /**
     * Update the callbacks used by this agent.
     *
     * Called by ChatSessionPool when an existing agent receives a message
     * from a different channel than the one that created it. This ensures
     * responses are routed to the correct channel.
     *
     * Issue #3776: Without this, REST Channel responses go to Feishu
     * (or whichever channel created the agent first), causing HTTP timeouts.
     *
     * **Concurrency safety**: When the agent is actively processing a query
     * (taskCompletionPromise is set), the update is deferred by queueing
     * a microtask that re-applies the new callbacks once the current query
     * completes. This prevents mid-query callback switching which could
     * route partial responses to the wrong channel.
     *
     * @param callbacks - New callbacks matching the current message's channel
     * @returns true if callbacks were applied immediately, false if deferred
     */
    updateCallbacks(callbacks) {
        if (!this.taskCompletionPromise) {
            // Agent is idle — safe to update immediately
            this.callbacks = callbacks;
            return true;
        }
        // Agent is busy — defer update until current query completes.
        // Use .then() to re-apply once the running task finishes, ensuring
        // the next query uses the new callbacks without disrupting the current one.
        this.logger.info({ chatId: this.boundChatId }, 'Agent is busy, deferring callback update until current query completes');
        const pendingCallbacks = callbacks;
        void this.taskCompletionPromise
            .catch(() => { }) // Swallow rejection — we only care about completion
            .then(() => {
            // Only apply if no newer update has already been applied
            if (this.callbacks !== pendingCallbacks) {
                this.callbacks = pendingCallbacks;
                this.logger.info({ chatId: this.boundChatId }, 'Deferred callback update applied after query completion');
            }
        });
        return false;
    }
    getAgentName() {
        return 'ChatAgent';
    }
    /**
     * Get the chatId this ChatAgent is bound to.
     */
    getChatId() {
        return this.boundChatId;
    }
    /**
     * Promise that resolves when the current task completes (Issue #3124).
     *
     * Set when a session is started via processMessage().
     * Resolves when the SDK returns a `result` message.
     * Rejects if an error occurs during processing.
     *
     * Consumers (e.g., ScheduleExecutor) can use this to await task completion:
     * ```typescript
     * agent.processMessage({ chatId, payload: prompt, messageId, senderOpenId: userId });
     * await agent.taskComplete;
     * ```
     */
    get taskComplete() {
        return this.taskCompletionPromise;
    }
    /**
     * Per-turn completion promise (Issue #4063).
     * Unlike taskComplete, resolves after each turn in persistent mode.
     *
     * Issue #4649 (review ③): returns the NEWEST pushed message's promise.
     * Under interleaving (another message pushed while this caller's message is
     * still queued) this can be a DIFFERENT message's promise — callers that
     * can interleave (Scheduler / Loop Runner via the pool handler) must use
     * turnCompleteFor(messageId) instead.
     */
    get turnComplete() {
        let newest;
        for (const entry of this.turnCompletions.values()) {
            newest = entry.promise;
        }
        return newest;
    }
    /**
     * Completion promise for ONE message's own turn (Issue #4649 review ③).
     *
     * Resolved when that message's turn succeeds; rejected when its turn reports
     * a provider failure or the session carrying it dies; rejected at push time
     * when the channel refused the message. Entries stay retrievable after settling
     * (until evicted by the bounded registry), so a caller grabbing the promise
     * right after processMessage() resolves can never miss it — the pre-#4649
     * single-slot getter returned undefined once the turn finished, which made
     * "already finished" indistinguishable from "never started".
     *
     * Undefined when this message never entered a turn (no session channel) or
     * its entry was evicted — callers must treat that as a failure, not success
     * (Issue #4649 review ⑤).
     */
    turnCompleteFor(messageId) {
        return this.turnCompletions.get(messageId)?.promise;
    }
    /** A completion entry can also represent refused input. This confirms only
     * actual channel/native admission, never successful execution or delivery.
     */
    hasAdmittedInput(messageId) {
        return this.turnCompletions.get(messageId)?.admitted === true;
    }
    /**
     * Issue #5399: the session's admission budget — inputs accepted but not yet
     * finished, counted by input identity (one unsettled completion each).
     */
    countUnsettledInputs() {
        let count = 0;
        for (const entry of this.turnCompletions.values()) {
            if (!entry.settled) {
                count++;
            }
        }
        return count;
    }
    /**
     * Register the per-message turn-completion entry for a channel push
     * (Issue #4063; per-message shape from #4649 review ③).
     *
     * Why a registry and not the pre-#4649 single slot: one processIterator
     * serves many interleaved turns, and the slot was written at PUSH time — a
     * message queued behind a running turn overwrote it. Completion settlement
     * therefore carries the current turn's messageId and targets that entry
     * directly, so every awaiter gets its OWN turn's real outcome.
     */
    createTurnCompletion(messageId) {
        // Same-messageId re-push (the empty-turn replay re-invokes processMessage
        // with the original params): replace. Map.set on an existing key keeps
        // its old insertion position, so delete first — the replay's turn runs
        // LAST and must be ordered accordingly.
        const previous = this.turnCompletions.get(messageId);
        if (previous && !previous.settled) {
            previous.settled = true;
            previous.settle(new TurnSupersededError());
        }
        this.turnCompletions.delete(messageId);
        let settle;
        const promise = new Promise((resolve, reject) => {
            settle = (error) => (error ? reject(error) : resolve());
        });
        const entry = { promise, settle, settled: false };
        let releaseIndicator;
        try {
            releaseIndicator = this.callbacks.beginProcessing?.(this.boundChatId, messageId);
        }
        catch {
            this.logger.warn({ messageId }, 'Could not start work indicator');
        }
        const release = () => {
            try {
                releaseIndicator?.();
            }
            catch {
                this.logger.warn({ messageId }, 'Could not release work indicator');
            }
        };
        void promise.then(release, release);
        // Prevent unhandled rejection when nobody awaits (ordinary user messages)
        promise.catch(() => { });
        this.turnCompletions.set(messageId, entry);
        // Bounded like pendingTurnAnchors: a parked/dead session with no iterator
        // draining must not grow this unboundedly. Only SETTLED entries are
        // receipts for late awaiters and may be retired; an unsettled entry is a
        // live input's only completion (#5399) — capacity is enforced at
        // admission, never by rejecting a turn whose execution may still run.
        while (this.turnCompletions.size > MAX_TURN_COMPLETIONS) {
            let oldestSettledKey;
            for (const [key, entry] of this.turnCompletions) {
                if (entry.settled) {
                    oldestSettledKey = key;
                    break;
                }
            }
            if (oldestSettledKey === undefined) {
                break;
            }
            this.turnCompletions.delete(oldestSettledKey);
        }
        return entry;
    }
    /**
     * Settle the completion for the turn that ended (Issue #4808). Call at each
     * turn end (result / stall / empty-stream / evicted terminations). Settled
     * entries stay registered for late awaiters until evicted by the bound.
     */
    resolveTurn(messageId, error, userVisible = this.didDeliverUserVisibleThisTurn) {
        if (!messageId) {
            this.logger.warn('Cannot settle turn completion without a messageId');
            return;
        }
        this.turnsWithLiveInput.delete(messageId);
        const entry = this.turnCompletions.get(messageId);
        if (entry && !entry.settled) {
            this.completeRecoveryInput(messageId);
            entry.userVisible = userVisible;
            entry.settled = true;
            entry.settle(error);
        }
    }
    /** Join only inputs the SDK result confirms were folded into this turn. */
    joinConsumedInputs(inputIds, ownerMessageId) {
        const owner = ownerMessageId ? this.turnCompletions.get(ownerMessageId) : undefined;
        if (!owner || !Array.isArray(inputIds)) {
            return;
        }
        for (const runId of new Set(inputIds.filter((id) => typeof id === 'string'))) {
            const contextIndex = this.pendingLifecycleContexts.findIndex(context => context.runId === runId);
            const context = this.pendingLifecycleContexts[contextIndex];
            if (!context) {
                continue;
            }
            const messageIndex = this.pendingTurnMessageIds.indexOf(context.sourceMessageId);
            const entry = this.turnCompletions.get(context.sourceMessageId);
            if (messageIndex < 0 || !entry || entry.settled) {
                continue;
            }
            this.pendingLifecycleContexts.splice(contextIndex, 1);
            this.pendingTurnMessageIds.splice(messageIndex, 1);
            this.pendingTurnAnchors.splice(messageIndex, 1);
            // A folded instruction changes the original input: never automatically
            // replay an apparently empty turn with unknown tool-side effects.
            this.turnsWithLiveInput.add(ownerMessageId);
            if (!entry.terminalObserverAttached) {
                entry.terminalObserverAttached = true;
                const finish = (error) => {
                    this.logger.info({ event: 'agent_turn', ...context,
                        state: error ? 'failed' : 'completed', user_visible: entry.userVisible ?? false,
                        consumedBySourceMessageId: ownerMessageId,
                        ...(error ? { errorMessage: sanitizeLifecycleReason(error.message),
                            diagnosticId: error.diagnosticId ?? crypto.randomUUID() } : {}),
                    }, 'Terminal outcome for input consumed by the original SDK turn');
                };
                void entry.promise.then(() => finish(), (error) => finish(error instanceof Error ? error : new Error(String(error))));
            }
            const settle = (error) => {
                if (!entry.settled && this.turnCompletions.get(context.sourceMessageId) === entry) {
                    this.resolveTurn(context.sourceMessageId, error, owner.userVisible ?? false);
                }
            };
            void owner.promise.then(() => settle(), (error) => settle(error instanceof Error ? error : new Error(String(error))));
        }
    }
    completeRecoveryInput(messageId) {
        const runId = this.recoveryRunIds.get(messageId);
        if (!runId) {
            return;
        }
        // If persisting the restart marker failed, preserve the previously
        // durable active record for startup reconciliation as well.
        if (this.restartInterruptionInProgress) {
            return;
        }
        try {
            this.turnRecovery?.completeTurn(runId);
            this.recoveryRunIds.delete(messageId);
        }
        catch (error) {
            this.logger.error({ err: error, runId, sourceMessageId: messageId }, 'Could not persist terminal turn cleanup');
        }
    }
    removePendingTurn(runId) {
        const index = this.pendingLifecycleContexts.findIndex(context => context.runId === runId);
        if (index >= 0) {
            this.pendingLifecycleContexts.splice(index, 1);
            this.pendingTurnMessageIds.splice(index, 1);
            this.pendingTurnAnchors.splice(index, 1);
        }
        if (this.activeLifecycleContext?.runId === runId && !this.isProcessingMessage) {
            this.activeLifecycleContext = undefined;
        }
    }
    reconcilePendingServiceRestartNotices(timeoutMs = 3_000) {
        if (!this.turnRecovery?.getPendingNotifications(this.sdkSessionKey).length) {
            return undefined;
        }
        return this.turnRecovery?.deliverPendingNotifications((chatId, content, threadRootId) => this.callbacks.sendMessage(chatId, content, threadRootId), { sessionKey: this.sdkSessionKey, timeoutMs });
    }
    /** Block new admissions while existing accepted inputs drain. */
    beginServiceShutdown() { this.serviceClosing = true; }
    /**
     * Reject every unsettled turn completion (Issue #4063; all-entries
     * semantics from #4649 review ③). Every call site is a whole-session death
     * (iterator error, startup failure, reset, dispose, session replacement):
     * queued messages' turns die with the session, so each awaiter gets the
     * error instead of hanging. A SINGLE message's failure must settle only its
     * own entry (see the channel-closed push path in processMessage).
     */
    rejectTurn(error) {
        this.busyMessageAdmissions.clear();
        this.turnsWithLiveInput.clear();
        this.deferredLiveInputs.clear();
        for (const [messageId, entry] of this.turnCompletions) {
            if (!entry.settled) {
                this.completeRecoveryInput(messageId);
                entry.userVisible = false;
                entry.settled = true;
                entry.settle(error);
            }
        }
    }
    /**
     * Check if this agent is currently busy processing a message.
     * Issue #3931: Used by scheduler to skip blocking tasks when agent is busy.
     * Issue #3985: Changed from isSessionActive to isProcessingMessage to correctly
     * distinguish between "session exists but idle" and "actively processing a message".
     * Previously, isSessionActive stayed true as long as the agent loop was open,
     * causing blocking tasks to be skipped even when the agent was idle between turns.
     *
     * @returns true if the agent is actively processing a message
     */
    get isBusy() {
        return this.isProcessingMessage;
    }
    /** Idle reclamation includes admitted/queued work and live background tasks. */
    get hasPendingWork() {
        return !this.disposed && (this.isBusy || (this.isSessionActive && (this.pendingTurnMessageIds.length > 0 || this.activeTurnMessageId !== undefined ||
            this.backgroundTaskIds.size > 0 || this.backgroundContinuationPending)));
    }
    /** Await callbacks and any explicitly reported native background continuation.
     * A completion bookend alone does not prove its resumed parent has finished.
     * Reset/stop/dispose or an ended query rejects rather than claiming success.
     */
    waitForWorkSettlement() {
        if (this.disposed) {
            return Promise.reject(new Error('Agent disposed before work settled'));
        }
        if (!this.hasPendingWork) {
            return this.workSettlementError ? Promise.reject(this.workSettlementError) : Promise.resolve();
        }
        return new Promise((resolve, reject) => {
            this.workSettlementWaiters.add({ generation: this.sessionGeneration, resolve, reject });
        });
    }
    /** After requesting disposal, await iterator exit and its in-flight callbacks.
     * A cancelled logical completion is not proof that those effects settled.
     */
    async waitForQueryExit() {
        while (this.queryExecutions.size) {
            await Promise.allSettled([...this.queryExecutions]);
        }
    }
    notifyWorkSettlement(error, queryEnded = false) {
        if (error) {
            this.workSettlementError ??= error;
        }
        for (const waiter of this.workSettlementWaiters) {
            const failure = this.workSettlementError ?? (waiter.generation !== this.sessionGeneration
                ? new Error('Agent session replaced before work settled') : undefined);
            if (!queryEnded && waiter.generation === this.sessionGeneration && this.hasPendingWork) {
                continue;
            }
            this.workSettlementWaiters.delete(waiter);
            if (failure) {
                waiter.reject(failure);
            }
            else {
                waiter.resolve();
            }
        }
    }
    clearBackgroundWork(error) {
        this.clearBackgroundTasks();
        this.backgroundContinuationPending = false;
        this.notifyWorkSettlement(error, true);
    }
    get activeBackgroundTaskCount() { return this.backgroundTaskIds.size; }
    get lastActivityAt() { return this.lastActivityAtPrivate; }
    get lastActivityType() { return this.lastActivityTypePrivate; }
    get pendingWorkContext() {
        const queued = !this.activeTurnMessageId && this.pendingLifecycleContexts.length > 0;
        return { ...(queued ? this.pendingLifecycleContexts[0] : this.activeLifecycleContext),
            threadRootId: queued ? this.pendingTurnAnchors[0] ?? undefined : this.activityThreadRootId };
    }
    noteActivity(type) {
        this.lastActivityAtPrivate = Date.now();
        this.lastActivityTypePrivate = type.slice(0, 80);
    }
    observeBackgroundTasks(metadata) {
        if (metadata?.backgroundTaskIds !== undefined) {
            this.hasBackgroundTaskSnapshot = true;
            this.backgroundSnapshotTurnSeq = this.turnSequence;
            this.backgroundTaskIds.clear();
            for (const id of metadata.backgroundTaskIds) {
                this.backgroundTaskIds.add(id);
            }
        }
        else if (metadata?.backgroundTask) {
            const { id, state } = metadata.backgroundTask;
            // #5330: a snapshot has no per-task state, so it lists killed children as
            // running. Terminal task_notification events must still be honored after
            // a snapshot — dropping them keeps a dead child "running" forever, which
            // holds the busy indicator, hasPendingWork and work settlement with no
            // error anywhere (30-minute fake hang). Late 'running' events stay
            // snapshot-guarded so a stale start cannot resurrect an evicted id.
            // Same-turn bookends after a snapshot are the exception: the snapshot is
            // the fresher full live-task list, so a mid-turn terminal bookend must
            // not override it (stale bookend); only once the turn has settled
            // (turnSequence advanced past the snapshot's turn) does the terminal
            // event become newer information and delete the id.
            if (state === 'running') {
                if (!this.hasBackgroundTaskSnapshot) {
                    this.backgroundTaskIds.add(id);
                }
            }
            else if (this.turnSequence > this.backgroundSnapshotTurnSeq) {
                this.backgroundTaskIds.delete(id);
            }
        }
        // #5330: a terminal task_notification clears the live id set, but the
        // pending continuation keeps latching until work settlement — a completed
        // child still owes a resumed parent turn (its bookend is not that turn),
        // and idle reclamation must retain the agent through it. Unlatching here
        // made the agent evictable between the child's terminal event and the
        // resumed turn, dropping retained real work; clearBackgroundWork() clears
        // the latch when the query settles, which is also where a silently killed
        // child (no resumed turn ever) releases the agent.
        if (this.backgroundTaskIds.size > 0) {
            this.backgroundContinuationPending = true;
        }
        this.updateBackgroundIndicator();
    }
    updateBackgroundIndicator() {
        if (this.backgroundTaskIds.size && !this.releaseBackgroundIndicator) {
            try {
                this.releaseBackgroundIndicator = this.callbacks.beginProcessing?.(this.boundChatId, `native-background:${this.sdkSessionKey}`);
            }
            catch {
                this.logger.warn('Could not start native background work indicator');
            }
        }
        else if (!this.backgroundTaskIds.size) {
            this.finishBackgroundIndicator();
        }
    }
    finishBackgroundIndicator() {
        try {
            this.releaseBackgroundIndicator?.();
        }
        catch {
            this.logger.warn('Could not release native background work indicator');
        }
        this.releaseBackgroundIndicator = undefined;
    }
    clearBackgroundTasks() {
        this.backgroundTaskIds.clear();
        this.finishBackgroundIndicator();
    }
    /**
     * When the most recent turn started (ms epoch), or 0 if no turn has
     * started yet.
     *
     * Note: the timestamp is set on turn start and never reset — once a turn
     * has run, idle agents still report that (stale) turn's start. Readers
     * must gate on `isBusy`/`hasPendingWork` for live-work semantics.
     *
     * @returns ms epoch of the most recent turn's start, or 0 if no turn has
     * started.
     */
    get turnStartedAtMs() {
        return this.turnStartedAtMsPrivate;
    }
    /**
     * Start the agent session (ChatAgent interface).
     *
     * Called once before processing any messages. For ChatAgent, this is a no-op
     * since sessions are created on-demand via processMessage().
     *
     * @returns Promise that resolves when started
     */
    start() {
        this.logger.debug({ chatId: this.boundChatId }, 'ChatAgent start() called - session is created on-demand');
        return Promise.resolve();
    }
    /**
     * Handle streaming user input and yield responses (ChatAgent interface).
     *
     * This method provides a unified interface for processing user messages
     * from an async generator and yielding AgentMessage responses.
     *
     * @param input - AsyncGenerator yielding UserInput messages
     * @yields AgentMessage responses
     */
    async *handleInput(input) {
        for await (const userInput of input) {
            const chatId = userInput.metadata?.chatId ?? 'default';
            const messageId = userInput.metadata?.parentMessageId ?? `msg-${Date.now()}`;
            const senderOpenId = userInput.metadata?.fileRefs?.[0]?.name;
            // Issue #644: Verify chatId matches bound chatId
            if (chatId !== this.boundChatId) {
                this.logger.warn({ boundChatId: this.boundChatId, receivedChatId: chatId }, 'Received message for different chatId, ignoring');
                continue;
            }
            // Track thread root
            this.conversationOrchestrator.setThreadRoot(chatId, messageId);
            // Start session if needed
            if (!this.isSessionActive) {
                void this.startAgentLoop();
            }
            // Get capabilities for message building
            const capabilities = this.callbacks.getCapabilities?.(chatId);
            // Build the user message using MessageBuilder (Issue #697)
            const enhancedContent = this.messageBuilder.buildEnhancedContent({
                text: userInput.content,
                messageId,
                senderOpenId,
            }, chatId, capabilities);
            const streamingMessage = {
                type: 'user',
                message: {
                    role: 'user',
                    content: enhancedContent,
                },
                parent_tool_use_id: null,
                session_id: '',
            };
            // Push message to channel (Issue #2007)
            // Attempt delivery with one retry on failure — channel may have been closed
            // between session start and this point due to an agent loop crash.
            if (!this.tryPushMessage(streamingMessage, chatId, messageId)) {
                // Don't retry if session was intentionally closed (e.g., /reset).
                // Retrying would re-create the session the user just terminated.
                if (!this.isSessionActive) {
                    this.logger.info({ chatId, messageId }, 'handleInput: session is not active, skipping retry');
                    yield {
                        content: '⚠️ 当前会话已重置，请直接发送新消息。',
                        role: 'assistant',
                        messageType: 'text',
                    };
                    continue;
                }
                // Close old query to prevent orphaned processIterator from sending
                // duplicate messages while the new session starts.
                // Issue #3378: Must use close() (not cancel()) to remove the exit listener
                // registered by ProcessTransport. cancel() only stops iteration but leaves
                // the exit listener, causing leaks on repeated retries.
                if (this.queryHandle) {
                    this.logger.info({ chatId }, 'handleInput: closing old queryHandle before retry');
                    this.queryHandle.close();
                    this.queryHandle = undefined;
                }
                if (this.channel) {
                    this.logger.info({ chatId }, 'handleInput: closing old channel before retry');
                    this.channel.close();
                    this.channel = undefined;
                }
                this.logger.warn({ chatId, messageId }, 'handleInput: first push failed, attempting session restart');
                try {
                    void this.startAgentLoop();
                }
                catch (restartErr) {
                    this.logger.error({ err: restartErr, chatId, messageId }, 'handleInput: session restart failed');
                }
                if (!this.tryPushMessage(streamingMessage, chatId, messageId)) {
                    this.logger.error({ chatId, messageId }, 'handleInput: retry also failed, yielding error');
                    yield {
                        content: '⚠️ 消息未能送达，会话已结束。请发送 /reset 重置会话后重试。',
                        role: 'assistant',
                        messageType: 'text',
                    };
                    continue;
                }
            }
            // Yield acknowledgment (internal diagnostic, not user-facing).
            // Uses 'notification' type so consumers can filter it from user messages.
            yield {
                content: '✓',
                role: 'assistant',
                messageType: 'notification',
            };
        }
    }
    /**
     * Execute a one-shot query (Issue #3124).
     *
     * This method uses the unified streaming path (processMessage + taskComplete)
     * instead of a separate code path. It:
     * 1. Enables once-mode on the agent
     * 2. Calls processMessage to start the session and push the message
     * 3. Awaits taskComplete which resolves when the SDK returns a result
     *
     * The once-mode flag causes processIterator to close the channel after
     * receiving the first `result` message, effectively making the session
     * one-shot.
     *
     * @param chatId - Platform-specific chat identifier (must match bound chatId)
     * @param text - User's message text
     * @param messageId - Unique message identifier
     * @param senderOpenId - Optional sender's open_id for @ mentions
     */
    async runOnce(chatId, text, messageId, senderOpenId) {
        // Issue #644: Verify chatId matches bound chatId
        if (chatId !== this.boundChatId) {
            this.logger.error({ boundChatId: this.boundChatId, receivedChatId: chatId }, 'runOnce called with wrong chatId');
            throw new Error(`ChatAgent bound to ${this.boundChatId} cannot execute for ${chatId}`);
        }
        this.logger.info({ chatId, messageId, textLength: text.length }, 'One-shot mode: executing via unified streaming path');
        // Enable once-mode: processIterator will close channel after first result
        this.onceMode = true;
        try {
            // Use processMessage to push the message through the unified streaming path.
            // The processIterator running in the background will handle the SDK responses
            // and resolve/reject the taskComplete promise.
            const effectiveMessageId = messageId ?? `once-${Date.now()}`;
            await this.processMessage({
                chatId,
                payload: text,
                messageId: effectiveMessageId,
                senderOpenId,
            });
            // A fast terminal can clear the session-wide promise before admission
            // returns. The retained per-message record still owns the real outcome.
            const completion = this.turnCompleteFor(effectiveMessageId);
            if (!completion) {
                throw new Error('One-shot request was not accepted into a turn');
            }
            await completion;
            this.logger.info({ chatId }, 'One-shot task completed normally');
        }
        finally {
            // Clean up once-mode state
            this.onceMode = false;
        }
    }
    /**
     * Issue #5394: one-line, length-capped summary of trigger text or decision
     * narration for busy-queue notices. Multi-user chats must not leak another
     * user's full message body: keep the first non-empty line, hard-capped.
     */
    summarizeForBusyNotice(text) {
        const firstLine = text.split('\n', 1)[0]?.trim() ?? '';
        const compact = firstLine.replace(/\s+/g, ' ');
        return compact.length > 60 ? `${compact.slice(0, 60)}…` : compact;
    }
    /**
     * Issue #5394: context appended to busy notices — what is running, for how
     * long, and how much is queued ahead of the just-admitted input. Prefers
     * the running turn's latest narration (reflects what happens now), falling
     * back to its trigger line; identical resolution on streaming and
     * non-streaming paths. No ETA is invented.
     */
    describeBusyQueue(queuedAhead) {
        const parts = [];
        const summary = this.activeTurnNarration || this.activeTurnTriggerLine;
        if (summary) {
            const elapsed = this.turnStartedAtMs > 0 ? Date.now() - this.turnStartedAtMs : 0;
            parts.push(`当前回合「${summary}」已运行 ${formatElapsedForNotice(elapsed)}`);
        }
        if (queuedAhead > 0) {
            parts.push(`前方还有 ${queuedAhead} 条排队`);
        }
        return parts.length > 0 ? `\n（${parts.join('，')}）` : '';
    }
    /**
     * Issue #5713 (review 6723047312): the one display contract every
     * busy-input receipt follows — the unified supplement hint is the ONLY
     * receipt source: an accurate admission line (queued behind session
     * capacity, supplement handed to the running turn, or queued behind the
     * running turn) + the attachment receipt + the #5394 running-turn context
     * block. Per-harness status lines are deliberately gone: Claude streaming
     * input and Codex steer both render the same supplement line from this
     * single builder, and no harness/adapter keeps a private hint string — a
     * backend that gains native interjection support joins this same shape
     * instead of adding its own wording. Backend run-capacity waits are part
     * of the same contract: providers surface `metadata.queueWait` facts on a
     * content-free status and this builder renders them as the
     * queued-capacity receipt. `queuedAhead` must already exclude
     * this input: an FIFO row passes depth-1 (its row was just pushed), while
     * a steered input never enters the FIFO and passes the depth as-is — a
     * supplement merged into the running turn never counts as its own queue
     * row either way.
     */
    buildBusyInputReceipt(status, queuedAhead, attachments) {
        const statusLine = status === 'queued-capacity'
            ? '⏳ 这条消息已接收并排队；模型会话容量释放后会自动处理，无需重新发送。'
            : status === 'supplement'
                ? '💬 这条补充信息已交给当前运行的回合，结果将随原回合一起交付；正在运行的工具会继续执行。'
                : '⏳ 这条消息已排队，将在当前回合结束后处理。';
        const attachmentReceipt = attachments?.length
            ? `（含 ${attachments.length} 个附件，将随这条输入一起处理）` : '';
        return statusLine + attachmentReceipt + this.describeBusyQueue(queuedAhead);
    }
    /**
     * Process a message with the AI agent.
     *
     * Returns after input admission, without waiting for the task to finish.
     * Busy steer waits for the backend ACK; ordinary input uses the channel.
     *
     * Issue #644: Only accepts messages for the bound chatId.
     * Issue #857: Triggers async complexity analysis for progress tracking.
     * Issue #1230: Attachs chat history on first message for new sessions.
     *
     * @param chatId - Platform-specific chat identifier (must match bound chatId)
     * @param text - User's message text
     * @param messageId - Unique message identifier
     * @param senderOpenId - Optional sender's open_id for @ mentions
     * @param attachments - Optional file attachments
     * Issue #3779: Converted to options object for type safety.
     */
    async processMessage(params) {
        const existing = this.busyMessageAdmissions.get(params.messageId);
        if (existing && params.chatId === this.boundChatId) {
            return existing;
        }
        const trackAdmission = params.chatId === this.boundChatId && this.isBusy &&
            typeof this.queryHandle?.steer === 'function';
        const admission = this.admitMessage(params);
        if (trackAdmission) {
            this.busyMessageAdmissions.set(params.messageId, admission);
            while (this.busyMessageAdmissions.size > MAX_TURN_COMPLETIONS) {
                const oldest = this.busyMessageAdmissions.keys().next().value;
                if (oldest !== undefined) {
                    this.busyMessageAdmissions.delete(oldest);
                }
            }
        }
        return await admission;
    }
    async admitMessage(params) {
        const { chatId, payload: text, messageId, senderOpenId, attachments, chatHistoryContext, pendingQuestionEligible, attachmentOnly, chatType, threadContext, threadRootId, replyRootId, } = params;
        // Issue #644: Verify chatId matches bound chatId
        if (chatId !== this.boundChatId) {
            this.logger.error({ boundChatId: this.boundChatId, receivedChatId: chatId }, 'processMessage called with wrong chatId - this should not happen');
            return;
        }
        // A previous process may have durably recorded an interrupted turn. Send
        // that outcome before accepting new work in this session; never replay the
        // old input because its tool-side effects are unknown.
        if (this.serviceClosing) {
            throw new Error('Service is shutting down; request was not accepted');
        }
        const restartNotice = this.reconcilePendingServiceRestartNotices();
        if (restartNotice) {
            await restartNotice;
        }
        if (this.serviceClosing) {
            throw new Error('Service is shutting down; request was not accepted');
        }
        // Issue #5399: one bounded admission budget per session, enforced BEFORE
        // any anchor, completion or channel accounting is touched. Every accepted
        // but unfinished input (running, awaiting admission, or already in the
        // channel) holds exactly one unsettled turn completion keyed by its
        // message ID, so the unsettled count IS the budget. A re-push of a
        // message that already holds an entry replaces it and needs no slot.
        // A live input is never evicted to make room — the next distinct input
        // is explicitly refused instead.
        if (!this.turnCompletions.has(messageId) && this.countUnsettledInputs() >= MAX_TURN_COMPLETIONS) {
            const error = new Error(`Busy-input budget is full (${MAX_TURN_COMPLETIONS} unfinished inputs); request was not accepted`);
            this.createTurnCompletion(messageId);
            this.resolveTurn(messageId, error);
            let userVisible = false;
            try {
                await this.callbacks.sendMessage(chatId, `⏳ 当前会话未完成的输入已达上限（${MAX_TURN_COMPLETIONS} 条），这条未接收。请等待现有输入结束后再发；正在运行的任务不受影响。`, threadRootId ?? messageId);
                userVisible = true;
            }
            catch (sendError) {
                this.logger.error({ err: sendError, chatId, messageId }, 'Failed to send busy-input capacity notice');
            }
            try {
                await this.callbacks.onDone?.(chatId, threadRootId ?? messageId);
            }
            catch (doneError) {
                this.logger.error({ err: doneError, chatId, messageId }, 'Failed to finish capacity-refused input');
            }
            this.logger.warn({ event: 'agent_turn', state: 'failed', chatId, messageId, traceId: `${chatId}:${messageId}`,
                diagnosticId: crypto.randomUUID(), errorMessage: error.message, user_visible: userVisible,
            }, 'Message refused because the busy-input admission budget is full');
            return;
        }
        // #5434: an attachment-only input (bare image/file upload, no user text
        // task) that the running request has already consumed must not resurface
        // as its own "what should I do with this?" Q&A turn. The consumption
        // marker is keyed by the input's source message id and is one-shot, so a
        // genuinely new user request (always a fresh message id) is never
        // affected. Suppression is silent by design — the user already received
        // the running request's delivery, another notice would be the very
        // disturbance #5434 reports.
        if (attachmentOnly && this.consumeSuppressedAttachmentInput(messageId)) {
            this.createTurnCompletion(messageId);
            this.resolveTurn(messageId);
            try {
                await this.callbacks.onDone?.(chatId, threadRootId ?? messageId);
            }
            catch (doneError) {
                this.logger.error({ err: doneError, chatId, messageId }, 'Failed to finish suppressed attachment-only input');
            }
            this.logger.info({ event: 'agent_turn', state: 'completed', chatId, messageId,
                activeTurnMessageId: this.activeTurnMessageId, traceId: `${chatId}:${messageId}`,
                runId: crypto.randomUUID(), user_visible: false,
            }, 'Attachment-only input already consumed by the running turn; duplicate Q&A turn suppressed (#5434)');
            return;
        }
        // #5240: capable backends receive ordinary busy input through steer.
        // Only unattempted or definitely rejected input falls back to the channel.
        const queuedBehindActiveTurn = this.isBusy;
        this.noteActivity('input');
        const liveInputEligible = this.isSessionActive && this.isBusy &&
            typeof this.queryHandle?.steer === 'function' && !!this.activeTurnMessageId &&
            this.turnCompletions.has(this.activeTurnMessageId);
        // #5464: thread ownership routes busy input. Only a message that belongs
        // to the running turn's topic (or the same thread-less main-session scope)
        // may steer into it; anything else queues as its own task with its own
        // delivery boundary instead of being hijacked into the old turn.
        const ownsActiveTurn = liveInputEligible && this.activeTurnOwnsInput(params);
        const potentialLiveInput = liveInputEligible && ownsActiveTurn;
        if (liveInputEligible && !ownsActiveTurn) {
            this.logger.info({ chatId, messageId, activeTurnMessageId: this.activeTurnMessageId,
                inputThreadKey: params.replyRootId !== undefined ? params.replyRootId ?? undefined : params.threadRootId,
                activeThreadKey: this.activeTurnMessageId !== undefined && this.turnStartThreadKeys.has(this.activeTurnMessageId)
                    ? this.turnStartThreadKeys.get(this.activeTurnMessageId) : 'unknown',
            }, 'Busy input belongs to a different task scope; queueing it as its own turn instead of steering (#5464)');
        }
        if (potentialLiveInput) {
            this.turnsWithLiveInput.add(this.activeTurnMessageId);
        }
        this.logger.info({
            chatId,
            messageId,
            textLength: text.length,
            hasAttachments: !!attachments,
            hasChatHistory: !!chatHistoryContext,
            hasPersistedHistory: !!this.historyManager.persistedHistoryContext,
            hasFirstMessageHistory: !!this.historyManager.firstMessageHistoryContext,
            chatType,
        }, 'processMessage called');
        const lifecycleContext = Object.freeze({
            chatId,
            traceId: `${chatId}:${messageId}`,
            runId: crypto.randomUUID(),
            sourceMessageId: messageId,
        });
        this.logger.info({ event: 'agent_turn', state: 'started', ...lifecycleContext, user_visible: false }, 'agent_turn');
        // Issue #3641: Store chat type for topic group detection
        if (chatType) {
            this.chatType = chatType;
        }
        // Issue #4391: stash the params of the message being processed so an empty
        // turn can replay the exact original input against a fresh session.
        // Stashed for synthetic messages too — eligibility is decided later from
        // the messageId by EmptyTurnRetryPolicy (synthetic turns never replay).
        this.messageSeq++;
        if (!potentialLiveInput) {
            this.lastTurnMessage = params;
        }
        // Track thread root
        if (replyRootId !== null) {
            this.conversationOrchestrator.setThreadRoot(chatId, replyRootId ?? messageId);
        }
        // Start session if needed
        if (!this.isSessionActive) {
            this.logger.info({ chatId }, 'No active session, starting agent loop');
            let startupNotice;
            try {
                startupNotice = this.startAgentLoop();
            }
            catch (error) {
                if (!(error instanceof Error && 'code' in error && error.code === 'LLM_SESSION_LIMIT')) {
                    throw error;
                }
                this.isSessionActive = false;
                this.createTurnCompletion(messageId);
                this.resolveTurn(messageId, error);
                let userVisible = false;
                try {
                    await this.callbacks.sendMessage(chatId, `⏳ ${error.message}`, threadRootId ?? messageId);
                    userVisible = true;
                }
                catch (sendError) {
                    this.logger.error({ err: sendError, chatId, messageId }, 'Failed to send LLM session limit notice');
                }
                try {
                    await this.callbacks.onDone?.(chatId, threadRootId ?? messageId);
                }
                catch (doneError) {
                    this.logger.error({ err: doneError, chatId, messageId }, 'Failed to finish rejected LLM session');
                }
                this.logger.warn({ event: 'agent_turn', state: 'failed', ...lifecycleContext,
                    diagnosticId: crypto.randomUUID(), errorMessage: error.message, user_visible: userVisible,
                }, 'Message rejected because the LLM session budget is full');
                return;
            }
            if (!this.isSessionActive) {
                const error = new Error('Message rejected because the bound project directory is unavailable');
                this.createTurnCompletion(messageId);
                this.resolveTurn(messageId, error);
                let userVisible = false;
                if (startupNotice) {
                    userVisible = await startupNotice;
                }
                else {
                    // Automatic restarts suppress the repeated full warning. A new
                    // rejected input still needs its own short outcome and completion.
                    try {
                        await this.callbacks.sendMessage(chatId, '⚠️ 项目绑定目录仍不可用，本次请求未执行。请 `/project reset` 或重新绑定已有目录。', threadRootId ?? messageId);
                        userVisible = true;
                    }
                    catch (err) {
                        this.logger.error({ err, chatId, messageId }, 'Failed to send missing-project rejection');
                    }
                }
                try {
                    await this.callbacks.onDone?.(chatId, threadRootId ?? messageId);
                }
                catch (err) {
                    this.logger.error({ err, chatId, messageId }, 'Failed to signal missing-project rejection completion');
                }
                this.logger.warn({ event: 'agent_turn', state: 'failed', ...lifecycleContext,
                    diagnosticId: crypto.randomUUID(), errorMessage: error.message, user_visible: userVisible,
                }, 'Message rejected because the bound project directory is unavailable');
                return;
            }
        }
        let anchorQueued = false;
        const enqueueTurnAnchor = () => {
            if (anchorQueued) {
                return;
            }
            anchorQueued = true;
            const turnAnchor = replyRootId !== undefined ? replyRootId : threadRootId ?? this.conversationOrchestrator.getThreadRoot(chatId);
            this.pendingTurnAnchors.push(turnAnchor);
            // #5435: retain the turn's own delivery anchor for busy-input receipts.
            this.turnStartAnchors.set(messageId, turnAnchor);
            while (this.turnStartAnchors.size > MAX_TURN_COMPLETIONS) {
                const oldest = this.turnStartAnchors.keys().next().value;
                if (oldest !== undefined) {
                    this.turnStartAnchors.delete(oldest);
                }
            }
            this.pendingTurnMessageIds.push(messageId);
            // Issue #5464: remember this turn starter's EXPLICIT thread identity so a
            // later busy input can tell whether it belongs to the running turn. The
            // anchor above may fall back to the chat-level sticky root; the steer
            // gate needs the marker the message actually carried.
            this.turnStartThreadKeys.set(messageId, replyRootId !== undefined ? replyRootId ?? undefined : threadRootId);
            while (this.turnStartThreadKeys.size > MAX_TURN_COMPLETIONS) {
                const oldest = this.turnStartThreadKeys.keys().next().value;
                if (oldest !== undefined) {
                    this.turnStartThreadKeys.delete(oldest);
                }
            }
            this.pendingLifecycleContexts.push(lifecycleContext);
            if (!queuedBehindActiveTurn) {
                this.activeLifecycleContext = lifecycleContext;
            }
            // Issue #5399: retire only rows whose input already reached a real
            // terminal state — a live input keeps its own context, message ID and
            // reply anchor until its true settlement. Anchors and message IDs stay
            // lockstep; lifecycle contexts are keyed by run ID and may drift
            // (joinConsumedInputs), so they carry their own bound. Admission is
            // budgeted at MAX_TURN_COMPLETIONS unsettled inputs, so live rows are
            // never trimmed away to make room.
            const rowIsSettled = (messageId) => {
                const entry = messageId !== undefined ? this.turnCompletions.get(messageId) : undefined;
                return !entry || entry.settled;
            };
            while (this.pendingTurnMessageIds.length > MAX_TURN_COMPLETIONS && rowIsSettled(this.pendingTurnMessageIds[0])) {
                this.pendingTurnMessageIds.shift();
                this.pendingTurnAnchors.shift();
            }
            while (this.pendingLifecycleContexts.length > MAX_TURN_COMPLETIONS &&
                rowIsSettled(this.pendingLifecycleContexts[0]?.sourceMessageId)) {
                this.pendingLifecycleContexts.shift();
            }
        };
        // Startup/status events can arrive while first-message history loads.
        // Preserve their original anchor; a possible steer must not reserve a
        // future turn's anchor before its submission outcome is known.
        if (!potentialLiveInput) {
            enqueueTurnAnchor();
        }
        const turnEntry = this.createTurnCompletion(messageId);
        const acceptedGeneration = this.sessionGeneration;
        try {
            this.turnRecovery?.startTurn({
                chatId,
                sessionKey: this.sdkSessionKey,
                traceId: lifecycleContext.traceId,
                runId: lifecycleContext.runId,
                sourceMessageId: messageId,
                threadRootId: threadRootId ?? this.conversationOrchestrator.getThreadRoot(chatId),
                startedAt: Date.now(),
            });
            this.recoveryRunIds.set(messageId, lifecycleContext.runId);
        }
        catch (error) {
            this.resolveTurn(messageId, error instanceof Error ? error : new Error(String(error)));
            this.removePendingTurn(lifecycleContext.runId);
            this.logger.error({ err: error, ...lifecycleContext }, 'Refusing to start an unjournaled turn (Issue #5273)');
            await this.deliverUserVisible(chatId, '⚠️ 请求未启动：服务无法保存安全恢复记录。请稍后重试。', threadRootId);
            return;
        }
        // Issue #1863: Wait for first message history to load before building content.
        // This fixes the race condition where processMessage() checks firstMessageHistoryContext
        // before the async loadFirstMessageHistory() in startAgentLoop() completes.
        if (!this.historyManager.firstMessageHistoryLoaded) {
            await this.historyManager.loadFirstMessageHistory();
        }
        // A confirmed stop already owns settlement, including its original cause.
        // Admission must not replace it with a generic interrupted-input failure.
        if (this.stoppedQueryGenerations.has(acceptedGeneration) && this.turnCompletions.has(messageId)) {
            return;
        }
        // Shutdown/reset may have interrupted this input while history was loading.
        if (this.disposed || this.sessionGeneration !== acceptedGeneration || this.abortController?.signal.aborted ||
            this.stoppedQueryGenerations.has(acceptedGeneration)) {
            this.resolveTurn(messageId, new TurnSupersededError());
            this.removePendingTurn(lifecycleContext.runId);
            return;
        }
        // One bounded snapshot per instance/recovery session (#4795). Explicit
        // receive-time history wins on the first message and consumes the stash too;
        // subsequent turns retain only cheap log-path hints, not repeated snapshots.
        const effectiveChatHistoryContext = this.historyManager.consumeFirstMessageContext(chatHistoryContext);
        // Get capabilities for message building
        const capabilities = this.callbacks.getCapabilities?.(chatId);
        const messageContext = JSON.stringify([this.sessionGeneration, this.chatType, capabilities]);
        // Other providers keep the concise instructions until their native
        // conversation-retention contract is known. Codex restores this memo on
        // a fresh thread; Claude retains it in its persistent SDK query.
        const canRetainContext = this.sdkProvider.name === 'claude' || this.sdkProvider.name === 'codex';
        const includeStableContext = !canRetainContext || this.deliveredMessageContext?.signature !== messageContext;
        // Build the user message using MessageBuilder (Issue #697)
        // Issue #955: Include persisted history context for session restoration
        const messageData = {
            text,
            includeStableContext,
            messageId,
            replyRootId,
            senderOpenId,
            attachments,
            chatHistoryContext: effectiveChatHistoryContext,
            pendingQuestionEligible,
            chatLogFilePaths: this.historyManager.chatLogFilePaths,
            chatType: this.chatType,
            threadContext,
            threadRootId: replyRootId === null ? undefined : replyRootId ?? threadRootId ?? this.conversationOrchestrator.getThreadRoot(chatId),
        };
        const enhancedContent = this.messageBuilder.buildEnhancedContent(messageData, chatId, capabilities);
        const stableContext = includeStableContext && !text.trimStart().startsWith('/')
            ? this.messageBuilder.buildStableContext(messageData, chatId, capabilities) : '';
        const userMessage = {
            type: 'user',
            correlation: lifecycleContext,
            ...(!includeStableContext && this.deliveredMessageContext
                ? { continuationContext: this.deliveredMessageContext.content } : {}),
            ...(senderOpenId ? { inputContext: bindVerifiedInputContext({ actorId: senderOpenId, chatId, sourceMessageId: messageId,
                    ...(replyRootId !== undefined ? { replyRootId } : {}),
                    threadRootId: replyRootId === null ? undefined : replyRootId ?? threadRootId ?? this.conversationOrchestrator.getThreadRoot(chatId) }, params.runtimeSource) } : {}),
            message: {
                role: 'user',
                content: enhancedContent,
            },
            parent_tool_use_id: null,
            session_id: '',
        };
        // Push message to channel
        if (this.channel) {
            if (this.isBusy && typeof this.queryHandle?.steer === 'function' &&
                await this.tryLiveInput(params, enhancedContent, lifecycleContext)) {
                return;
            }
            // Only a new channel input gets a new turn's FIFO anchor. A steer
            // belongs to the original turn and must not consume the next anchor.
            this.lastTurnMessage = params;
            enqueueTurnAnchor();
            // Issue #5549: this input starts a turn of its own — keep its verified
            // identity until the iterator takes it up (a steer stays in the running turn).
            if (userMessage.inputContext) {
                this.verifiedTurnInputs.delete(messageId);
                this.verifiedTurnInputs.set(messageId, userMessage.inputContext);
                while (this.verifiedTurnInputs.size > MAX_TURN_COMPLETIONS) {
                    const oldest = this.verifiedTurnInputs.keys().next().value;
                    if (oldest === undefined) {
                        break;
                    }
                    this.verifiedTurnInputs.delete(oldest);
                }
            }
            const busyBeforePush = queuedBehindActiveTurn && this.isBusy;
            // Issue #5470 remaining item ① (T-039): mark inputs that waited behind
            // a running turn; the pickup notice at consumeTurnAnchor reads this.
            turnEntry.queuedBehindTurn = busyBeforePush;
            // Issue #5394: a non-queued push starts the next turn — capture its
            // trigger line as the busy-notice summary baseline.
            if (!busyBeforePush) {
                this.activeTurnTriggerLine = this.summarizeForBusyNotice(text);
            }
            // Issue #3985: Mark as processing when a user message is pushed to the channel.
            if (!this.isProcessingMessage) {
                this.turnStartedAtMsPrivate = Date.now();
            }
            this.isProcessingMessage = true;
            // Issue #4063 / #4649 (review ③): register THIS message's completion
            // entry before the push so turnCompleteFor(messageId) can never miss
            // it. On push rejection only THIS entry is settled — rejectTurn()
            // settles ALL pending entries and would misattribute a channel close
            // to unrelated live turns' awaiters.
            const accepted = this.channel.push(userMessage);
            turnEntry.admitted = accepted;
            if (!accepted) {
                // Issue #2007: Channel is closed — message would be silently dropped.
                // Notify the user so they know the action was not processed.
                // Issue #3985: Reset isProcessingMessage since the message was not actually processed.
                // Issue #4063: Reject turn completion since message was not processed.
                this.isProcessingMessage = false;
                this.resolveTurn(messageId, new Error('Channel closed — message not processed'));
                this.removePendingTurn(lifecycleContext.runId);
                this.logger.warn({ chatId, messageId }, 'Message rejected: channel is closed');
                this.callbacks
                    .sendMessage(chatId, '⚠️ 消息未能送达，会话可能已结束。请发送 /reset 重置会话后重试。')
                    .catch((notifyErr) => {
                    this.logger.error({ err: notifyErr, chatId }, 'Failed to send channel-closed notification');
                });
                return;
            }
            // #5434 (queued variant): this attachment-only input is queued behind
            // the running turn (steer rejected or unavailable). Remember its
            // attachment identities so the FIFO dequeue guard can swallow the
            // queued copy if the running request turns out to have already
            // consumed the attachment — the issue's "排队图片回合再次识图反问".
            if (attachmentOnly && busyBeforePush) {
                const attachmentKeys = (attachments ?? [])
                    .map(attachment => this.attachmentConsumptionKey(attachment));
                if (attachmentKeys.length > 0) {
                    this.noteQueuedAttachmentInput(messageId, attachmentKeys);
                }
            }
            // #5758: a text supplement that arrived while the next turn is admitted
            // but has not yet produced its first SDK event cannot steer yet —
            // activeTurnMessageId is only assigned at that first event, so the
            // supplement queues as its own turn and the model re-asks the question
            // it already answered. Register it for exactly one deferred steer retry
            // at first-event capability (flushDeferredLiveInputs); the FIFO row
            // stays, so any failure mode is exactly the queued-turn status quo.
            if (busyBeforePush && !attachmentOnly && this.activeTurnMessageId === undefined &&
                typeof this.queryHandle?.steer === 'function' && !this.queryHandle?.capacityQueued &&
                this.pendingTurnMessageIds.length >= 2 && !this.deferredLiveInputs.has(messageId) &&
                this.pendingTurnOwnsDeferredInput(params)) {
                this.deferredLiveInputs.set(messageId, {
                    params, content: enhancedContent, lifecycleContext, generation: this.sessionGeneration,
                });
                while (this.deferredLiveInputs.size > MAX_TURN_COMPLETIONS) {
                    const oldest = this.deferredLiveInputs.keys().next().value;
                    if (oldest === undefined) {
                        break;
                    }
                    this.deferredLiveInputs.delete(oldest);
                }
                this.logger.info({ chatId, messageId,
                    queueHeadMessageId: this.pendingTurnMessageIds[0], generation: this.sessionGeneration,
                }, 'Supplement arrived during turn start; deferring one steer retry to first-event capability (#5758)');
            }
            if (!text.trimStart().startsWith('/')) {
                if (includeStableContext) {
                    this.deliveredMessageContext = {
                        signature: messageContext,
                        content: stableContext,
                    };
                }
            }
            if (this.queryHandle?.capacityQueued || busyBeforePush) {
                // Issue #5394/#5713: the shared busy-input receipt — admission line +
                // attachment receipt + the running turn's summary, elapsed time and
                // the queue depth ahead (this input's row was just pushed, so it is
                // excluded from the count). A streaming supplement (Claude) renders
                // the same unified supplement line as a steered one (Codex) — no
                // per-harness hint here.
                void this.callbacks.sendMessage(chatId, this.buildBusyInputReceipt(this.queryHandle?.capacityQueued ? 'queued-capacity'
                    : this.queryHandle?.inputDelivery === 'streaming' ? 'supplement' : 'queued-turn', Math.max(0, this.pendingTurnMessageIds.length - 1), attachments), threadRootId).catch((error) => {
                    this.logger.warn({ err: error, chatId, messageId }, 'Failed to send busy-input notice');
                });
            }
        }
        else {
            this.resolveTurn(messageId, new Error('No channel — message not processed'));
            this.removePendingTurn(lifecycleContext.runId);
            this.logger.error({ chatId, messageId }, 'No channel found after session creation');
            // Issue #1357: Notify user — message would otherwise be silently lost
            this.callbacks
                .sendMessage(chatId, '❌ 会话通道异常，请发送 /reset 重置会话后重试。')
                .catch((notifyErr) => {
                this.logger.error({ err: notifyErr, chatId }, 'Failed to send no-channel error notification');
            });
        }
    }
    /**
     * Issue #5464: does this busy input belong to the running turn's task scope?
     *
     * Deterministic signal — explicit thread markers only. The incoming message
     * owns the active turn when its `replyRootId`/`threadRootId` identity equals
     * the identity the turn's starter message carried (both `undefined` = the
     * same thread-less main-session scope, preserving #5240 immediate
     * supplements for p2p chats). The chat-level sticky thread root is
     * deliberately NOT consulted: every plain message overwrites it with its own
     * message id, so it cannot distinguish topic ownership.
     *
     * An owner whose identity was never recorded (injected/legacy paths, or
     * evicted after MAX_TURN_COMPLETIONS newer starters) fails open to the
     * pre-#5464 behavior — steer — because ownership is unknown, not different.
     */
    activeTurnOwnsInput(params) {
        const sourceMessageId = this.activeTurnMessageId;
        if (sourceMessageId === undefined || !this.turnStartThreadKeys.has(sourceMessageId)) {
            return true;
        }
        const inputKey = params.replyRootId !== undefined ? params.replyRootId ?? undefined : params.threadRootId;
        return inputKey === this.turnStartThreadKeys.get(sourceMessageId);
    }
    /**
     * #5758: same explicit-identity ownership rule as activeTurnOwnsInput, but
     * against the FIFO's head turn — the turn that will adopt the next anchor —
     * because the deferral window precedes activeTurnMessageId assignment.
     * Unknown head identity fails open to steer, matching #5464.
     */
    pendingTurnOwnsDeferredInput(params) {
        const [headMessageId] = this.pendingTurnMessageIds;
        if (headMessageId === undefined || !this.turnStartThreadKeys.has(headMessageId)) {
            return true;
        }
        const inputKey = params.replyRootId !== undefined ? params.replyRootId ?? undefined : params.threadRootId;
        return inputKey === this.turnStartThreadKeys.get(headMessageId);
    }
    /**
     * Issue #5434: identities of attachments/inputs that a running request has
     * already consumed (merged via a live-input steer into the running turn).
     * Entries are BOTH source message ids and attachment identity keys (see
     * attachmentConsumptionKey) — the queued variant of #5434 matches by
     * attachment identity because its queued copy sits in the channel FIFO
     * under the enqueueing message id. Bounded like every other per-session
     * accounting map — a session cannot accumulate more than
     * MAX_TURN_COMPLETIONS live inputs.
     */
    consumedAttachmentInputs = new Set();
    /**
     * Issue #5434 (queued variant): attachment identity keys of attachment-only
     * inputs queued behind the running turn (steer rejected/unavailable →
     * channel.push FIFO), keyed by their source message id at enqueue time.
     * Lets the FIFO dequeue guard reconcile a queued copy against consumption
     * markers before the backend dequeues it as an independent Q&A turn.
     */
    queuedAttachmentInputs = new Map();
    /** Stable identity of an attachment for #5434 consumption markers. */
    attachmentConsumptionKey(ref) {
        return ref.platformKey ?? ref.id;
    }
    /** Record an attachment-only input as consumed by the running turn (#5434). */
    markAttachmentInputConsumed(messageId) {
        this.consumedAttachmentInputs.add(messageId);
        while (this.consumedAttachmentInputs.size > MAX_TURN_COMPLETIONS) {
            const oldest = this.consumedAttachmentInputs.keys().next().value;
            if (oldest === undefined) {
                break;
            }
            this.consumedAttachmentInputs.delete(oldest);
        }
    }
    /** Record a queued attachment-only input's attachment keys at enqueue (#5434). */
    noteQueuedAttachmentInput(messageId, attachmentKeys) {
        this.queuedAttachmentInputs.set(messageId, attachmentKeys);
        while (this.queuedAttachmentInputs.size > MAX_TURN_COMPLETIONS) {
            const oldest = this.queuedAttachmentInputs.keys().next().value;
            if (oldest === undefined) {
                break;
            }
            this.queuedAttachmentInputs.delete(oldest);
        }
    }
    /**
     * One-shot suppression check (#5434): true exactly once for an input whose
     * attachments the running request already consumed. A re-sent or replayed
     * copy of the same source message is suppressed once; any later, genuinely
     * independent request arrives under a fresh message id and never matches.
     */
    consumeSuppressedAttachmentInput(messageId) {
        return this.consumedAttachmentInputs.delete(messageId);
    }
    /**
     * Issue #5434 (queued variant): guard the channel FIFO hand-off to the
     * backend. A queued attachment-only input whose attachments the running
     * request already consumed must never reach the backend — the FIFO dequeue
     * would otherwise form an independent "what should I do with this?" Q&A
     * turn after the running turn's delivery (the issue's 08:58 timeline:
     * steer rejected → channel.push enqueue → queued turn re-recognizes the
     * image and asks again). The dequeue path never re-enters admitMessage,
     * so the one-shot check there is unreachable for it; this guard is the
     * dequeue-side counterpart.
     */
    async *guardChannelFifo(stream) {
        for await (const message of stream) {
            if (await this.suppressConsumedQueuedAttachmentInput(message)) {
                continue;
            }
            yield message;
        }
    }
    /**
     * One-shot FIFO dequeue interception (#5434 queued variant): settle and
     * swallow a queued attachment-only input whose attachments were already
     * consumed by the running request. Fresh, unconsumed attachments and every
     * ordinary queued input pass through untouched; only inputs recorded at
     * enqueue time (attachmentOnly, queued behind a running turn) with a live
     * turn completion can ever be swallowed. Suppression is silent — the user
     * already received the running request's delivery.
     */
    async suppressConsumedQueuedAttachmentInput(message) {
        const { correlation } = message;
        const messageId = correlation?.sourceMessageId;
        if (!correlation || !messageId) {
            return false;
        }
        const attachmentKeys = this.queuedAttachmentInputs.get(messageId);
        this.queuedAttachmentInputs.delete(messageId);
        if (!attachmentKeys) {
            return false;
        }
        const consumedKey = attachmentKeys.find(key => this.consumedAttachmentInputs.has(key)) ??
            (this.consumedAttachmentInputs.has(messageId) ? messageId : undefined);
        // Only a still-live completion is reconciled here: after a session
        // replacement rejectTurn() already settled every queued row, and the
        // drain must behave exactly as it did before this guard existed.
        const entry = this.turnCompletions.get(messageId);
        if (!consumedKey || !entry || entry.settled) {
            return false;
        }
        if (consumedKey !== messageId) {
            this.consumedAttachmentInputs.delete(consumedKey);
        }
        this.consumeSuppressedAttachmentInput(messageId);
        const anchorIndex = this.pendingTurnMessageIds.indexOf(messageId);
        const anchor = anchorIndex >= 0 ? this.pendingTurnAnchors[anchorIndex] : undefined;
        this.removePendingTurn(correlation.runId);
        this.resolveTurn(messageId);
        this.completeRecoveryInput(messageId);
        try {
            await this.callbacks.onDone?.(correlation.chatId, anchor ?? messageId);
        }
        catch (doneError) {
            this.logger.error({ err: doneError, chatId: correlation.chatId, messageId }, 'Failed to finish suppressed queued attachment-only input (#5434)');
        }
        this.logger.info({ event: 'agent_turn', state: 'completed', ...correlation,
            activeTurnMessageId: this.activeTurnMessageId, user_visible: false,
        }, 'Queued attachment-only input already consumed by the running turn; duplicate Q&A turn suppressed at FIFO dequeue (#5434)');
        return true;
    }
    /** Confirm a busy input once, or fall back only after confirmed non-acceptance. */
    async tryLiveInput(params, content, lifecycleContext) {
        const handle = this.queryHandle;
        const steer = handle?.steer;
        const sourceMessageId = this.activeTurnMessageId;
        const owner = sourceMessageId ? this.turnCompletions.get(sourceMessageId) : undefined;
        if (!handle || !this.isBusy || typeof steer !== 'function' || !sourceMessageId || !owner ||
            // #5464: an input from a different task scope never steers — it keeps
            // its own execution and delivery boundary as a queued turn.
            !this.activeTurnOwnsInput(params)) {
            return false;
        }
        const inputEntry = this.turnCompletions.get(params.messageId) ?? this.createTurnCompletion(params.messageId);
        const settleInput = (error, userVisible = false) => {
            if (this.turnCompletions.get(params.messageId) === inputEntry) {
                this.resolveTurn(params.messageId, error, userVisible);
            }
        };
        let nativeTurnId;
        const observeTerminal = () => {
            if (inputEntry.terminalObserverAttached) {
                return;
            }
            inputEntry.terminalObserverAttached = true;
            const finish = (error) => {
                this.logger.info({ event: 'agent_turn', ...lifecycleContext,
                    state: error ? 'failed' : 'completed', user_visible: inputEntry.userVisible ?? false,
                    ownerSourceMessageId: sourceMessageId, nativeTurnId,
                    ...(error ? { errorMessage: sanitizeLifecycleReason(error.message),
                        diagnosticId: error.diagnosticId ?? crypto.randomUUID() } : {}),
                }, 'Terminal outcome for input handled by native steer');
            };
            void inputEntry.promise.then(() => finish(), (error) => finish(error instanceof Error ? error : new Error(String(error))));
        };
        const generation = this.sessionGeneration;
        const alreadyHadLiveInput = this.turnsWithLiveInput.has(sourceMessageId);
        this.turnsWithLiveInput.add(sourceMessageId);
        const superseded = () => this.sessionGeneration !== generation || this.disposed ||
            !!this.abortController?.signal.aborted || this.stoppedQueryGenerations.has(generation) ||
            (this.queryHandle !== handle && !owner.settled);
        const settleRejectedInput = (error) => {
            settleInput(error);
            observeTerminal();
        };
        // #5435: the busy-input receipt must land where the running turn's own
        // replies go, not in the bare main session. The input's explicit thread
        // identity (`replyRootId ?? threadRootId`) already matched the turn's
        // starter (activeTurnOwnsInput), so an explicit input anchor is exact.
        // A thread-less supplement instead reuses the owner turn's recorded
        // delivery anchor (turnStartAnchors) — the auto-opened topic its body
        // replies into. `replyRootId: null` stays an explicit "no reply root"
        // (main session); an owner whose anchor was never recorded (legacy or
        // evicted) fails open to the pre-#5435 main-session receipt.
        const noticeThreadRoot = params.replyRootId !== undefined
            ? params.replyRootId ?? undefined
            : params.threadRootId ?? (this.turnStartAnchors.has(sourceMessageId)
                ? this.turnStartAnchors.get(sourceMessageId) ?? undefined
                : undefined);
        const notify = async (text) => {
            try {
                await this.callbacks.sendMessage(params.chatId, text, noticeThreadRoot);
            }
            catch (error) {
                this.logger.warn({ err: error, chatId: params.chatId, messageId: params.messageId }, 'Busy-input notice failed');
            }
        };
        let acknowledgement;
        try {
            acknowledgement = await steer.call(handle, content);
            if (!acknowledgement?.turnId) {
                throw new Error('Backend omitted its steer acknowledgement');
            }
            nativeTurnId = acknowledgement.turnId;
        }
        catch (error) {
            if (superseded()) {
                settleRejectedInput(new TurnSupersededError());
                return true;
            }
            // Providers classify confirmed non-acceptance. All other failures may
            // have delivered the input, so the host must not submit it again.
            if (error instanceof LiveInputRejectedError) {
                if (!alreadyHadLiveInput) {
                    this.turnsWithLiveInput.delete(sourceMessageId);
                }
                this.logger.info({ chatId: params.chatId, messageId: params.messageId, sourceMessageId, generation }, 'Live input was not accepted; queueing input once');
                return false;
            }
            const diagnosticId = crypto.randomUUID();
            settleRejectedInput(Object.assign(new Error(`Busy input delivery is unconfirmed; diagnostic ID ${diagnosticId}`, { cause: error }), { diagnosticId }));
            this.logger.error({ err: error, chatId: params.chatId, messageId: params.messageId, sourceMessageId, generation, diagnosticId }, 'Steer outcome is unknown; refusing duplicate channel submission');
            void notify(`⚠️ 插话未收到后端确认，未自动重复发送。请先核对当前回合结果，再决定是否补充；诊断 ID: ${diagnosticId}。`);
            return true;
        }
        if (superseded()) {
            settleRejectedInput(new TurnSupersededError());
            return true;
        }
        inputEntry.admitted = true;
        observeTerminal();
        // #5434: the backend acknowledged this input for the running turn — its
        // attachments are now consumed by that request. If the same source
        // message is ever submitted again (redelivery/replay), it must not form
        // an independent attachment Q&A turn after this turn ends. The
        // attachment identity keys also cover the queued variant: a copy of the
        // same attachment sitting in the channel FIFO is reconciled at dequeue.
        if (params.attachmentOnly) {
            this.markAttachmentInputConsumed(params.messageId);
            for (const attachment of params.attachments ?? []) {
                this.markAttachmentInputConsumed(this.attachmentConsumptionKey(attachment));
            }
        }
        // Capture the original completion before the RPC. A late successful ACK
        // still belongs to that turn, even if another turn has since started.
        void owner.promise.then(() => {
            settleInput(undefined, owner.userVisible ?? false);
        }, (error) => {
            settleInput(error instanceof Error ? error : new Error(String(error)), owner.userVisible ?? false);
        });
        this.logger.info({ chatId: params.chatId, messageId: params.messageId, sourceMessageId,
            nativeTurnId: acknowledgement.turnId, generation }, 'Busy input acknowledged for its original turn');
        // Issue #5713 (review 6723047312): the interjection confirmation is a
        // busy-input receipt from the same single source as every other
        // supplement — the unified supplement line plus the shared running-turn
        // summary, elapsed time and queue depth; no harness-private confirmation
        // wording. The FIFO depth is passed as-is: this input was steered into
        // the running turn and never queued, so it must not count as its own
        // queue row.
        void notify(this.buildBusyInputReceipt('supplement', this.pendingTurnMessageIds.length, params.attachments));
        return true;
    }
    /**
     * #5758: retry the turn-start-window supplements exactly once, at the
     * moment the running turn first becomes steerable (consumeTurnAnchor just
     * assigned activeTurnMessageId on the turn's first SDK event — before the
     * model's text can start the clarification the supplement already answers).
     *
     * Every candidate is ALSO a queued FIFO row. A non-accepted retry
     * (LiveInputRejectedError) therefore keeps the exact status quo: the row
     * stays and runs as its own turn. An accepted or settled-unknown retry must
     * instead be removed from the FIFO and settled here — the #5434
     * dequeue-guard template — so the backend never dequeues a second copy of
     * an input that was already merged into the running turn. The user-visible
     * confirmation is the same unified #5713 supplement receipt tryLiveInput
     * already delivers; no second notice is sent here.
     */
    async flushDeferredLiveInputs() {
        if (this.deferredLiveInputs.size === 0) {
            return;
        }
        for (const [messageId, candidate] of [...this.deferredLiveInputs]) {
            // One shot per candidate: drop it before attempting, so a superseded
            // or failed attempt can never retrigger on a later anchor.
            this.deferredLiveInputs.delete(messageId);
            if (this.disposed || this.sessionGeneration !== candidate.generation ||
                this.stoppedQueryGenerations.has(candidate.generation) ||
                !!this.abortController?.signal.aborted || this.activeTurnMessageId === undefined) {
                continue;
            }
            const steered = await this.tryLiveInput(candidate.params, candidate.content, candidate.lifecycleContext);
            if (!steered) {
                continue;
            }
            const entry = this.turnCompletions.get(messageId);
            // Only a still-live completion is settled here: after a session
            // replacement rejectTurn() already settled every queued row, and the
            // FIFO row must simply not survive as a duplicate.
            if (entry && !entry.settled) {
                const anchorIndex = this.pendingTurnMessageIds.indexOf(messageId);
                const anchor = anchorIndex >= 0 ? this.pendingTurnAnchors[anchorIndex] : undefined;
                this.removePendingTurn(candidate.lifecycleContext.runId);
                this.resolveTurn(messageId);
                this.completeRecoveryInput(messageId);
                try {
                    await this.callbacks.onDone?.(candidate.lifecycleContext.chatId, anchor ?? messageId);
                }
                catch (doneError) {
                    this.logger.error({ err: doneError, chatId: candidate.lifecycleContext.chatId, messageId }, 'Failed to finish turn-start supplement steered into the running turn (#5758)');
                }
            }
            else {
                this.removePendingTurn(candidate.lifecycleContext.runId);
            }
            this.logger.info({ event: 'agent_turn', state: 'completed', ...candidate.lifecycleContext,
                activeTurnMessageId: this.activeTurnMessageId, user_visible: false,
            }, 'Turn-start supplement merged into the running turn at first-event capability (#5758)');
        }
    }
    /**
     * Attempt to push a message to the channel.
     *
     * Centralizes push logic and handles both "no channel" and "channel closed" cases.
     * Returns true if the message was accepted, false otherwise.
     *
     * @param message - The streaming user message to push
     * @param chatId - Chat ID for logging
     * @param messageId - Message ID for logging
     * @returns true if message was accepted by the channel
     */
    tryPushMessage(message, chatId, messageId) {
        if (!this.channel) {
            this.logger.error({ chatId, messageId }, 'tryPushMessage: no channel available');
            return false;
        }
        const accepted = this.channel.push(message);
        if (!accepted) {
            this.logger.warn({ chatId, messageId }, 'tryPushMessage: push rejected, channel is closed');
            return false;
        }
        return true;
    }
    /**
     * Start the Agent loop for this chatId.
     *
     * Creates a MessageChannel and Query, using the channel's generator for streaming input.
     * Issue #955: Triggers background loading of persisted chat history.
     * Issue #1230: Triggers background loading of chat history for first message.
     * Issue #3124: Sets up taskComplete promise.
     * Issue #4652: ChatAgent no longer creates or injects MCP servers. Channel
     * operations are exposed through the runtime-agnostic channel CLI Skill.
     */
    startAgentLoop() {
        if (this.disposed) {
            return;
        }
        const chatId = this.boundChatId;
        const startMs = Date.now(); // Issue #3292: timing for agent startup diagnostics
        this.logger.info({ chatId, timing: 'agent:startLoop', elapsedMs: 0 });
        // Issue #3378: Close any previous query/channel before starting a new one.
        // Each SDK query registers process.on("exit", handler) via ProcessTransport.
        // If the old handle is overwritten without close(), the exit listener leaks
        // and accumulates across restart cycles, eventually triggering
        // MaxListenersExceededWarning (11 exit listeners added to [process]).
        if (this.queryHandle) {
            this.logger.info({ chatId }, 'Closing previous query handle before starting new loop');
            this.queryHandle.close();
            this.queryHandle = undefined;
        }
        if (this.channel) {
            this.logger.info({ chatId }, 'Closing previous message channel before starting new loop');
            this.channel.close();
            this.channel = undefined;
        }
        // Issue #955: Trigger background loading of persisted history
        if (!this.historyManager.historyLoaded) {
            this.historyManager.loadPersistedHistory().catch((err) => {
                this.logger.error({ err, chatId }, 'Failed to load persisted history in background');
            });
        }
        // Issue #1230: Load chat history for first message context
        if (!this.historyManager.firstMessageHistoryLoaded && this.callbacks.getChatHistory) {
            this.historyManager.loadFirstMessageHistory().catch((err) => {
                this.logger.error({ err, chatId }, 'Failed to load first message history in background');
            });
        }
        // Build SDK options using BaseAgent's createSdkOptions
        // Issue #1916: Resolve cwd from CwdProvider if available (project-scoped context)
        // Issue #4448 (direction #1): when the structured resolver reports the
        // bound directory as missing, fail closed. Passing cwd: undefined would make
        // BaseAgent silently use the shared workspace and could write into the wrong
        // project. The plain cwdProvider cannot distinguish this from "unbound".
        // Nit: the resolver subsumes cwdProvider (same resolveCwd() underneath,
        // effectiveCwd is the plain provider's return value) — call it once and use
        // the result for both the cwd and the warning check, instead of running
        // resolveCwd() (existsSync + map lookup) twice per spawn.
        const resolution = this.cwdResolver?.(chatId);
        if (resolution?.reason === 'bound-missing' && resolution.boundWorkingDir) {
            this.isSessionActive = false;
            // Nit: startAgentLoop() re-runs on restart cycles (processIterator →
            // startAgentLoop once the previous query ends), which would re-announce
            // the same missing directory to a chat that already saw the warning.
            // Warn once per missing target per agent instance; a rebind (or the
            // directory reappearing then vanishing again) clears the fingerprint
            // and warns again, matching the "re-resolve on restart" semantics.
            if (this.warnedMissingWorkingDir !== resolution.boundWorkingDir) {
                this.warnedMissingWorkingDir = resolution.boundWorkingDir;
                return this.callbacks
                    .sendMessage(chatId, [
                    `⚠️ **项目绑定目录不存在或不可用**: \`${resolution.boundWorkingDir}\``,
                    '',
                    '本次消息已停止，**不会回退到工作空间根目录运行**。',
                    '请检查路径是否正确、是否存在且为目录，以及当前服务是否可以访问。',
                    ...(/\s@/.test(resolution.boundWorkingDir) ? ['若旧绑定含尾随 @mention，请先 `/project reset`，再绑定实际目录。'] : []),
                    '可用 `/project reset` 回到默认，或 `/project use <已存在目录>` 重新绑定。',
                ].join('\n'), this.conversationOrchestrator.getThreadRoot(chatId))
                    .then(() => true)
                    .catch((err) => {
                    this.logger.error({ err, chatId }, 'Failed to send bound-missing cwd rejection');
                    return false;
                });
            }
            return;
        }
        else if (this.warnedMissingWorkingDir !== undefined) {
            // Binding recovered (bound or unbound now) — allow a future
            // bound-missing for a different (or re-vanished) target to warn again.
            this.warnedMissingWorkingDir = undefined;
        }
        const projectCwd = resolution?.effectiveCwd ?? this.cwdProvider?.(chatId);
        const sdkOptions = this.createSdkOptions({
            cwd: projectCwd,
            // Keep resource discovery bound to the selected project even when a
            // provider uses a separate workspace as its execution cwd.
            projectRoot: resolution?.boundWorkingDir,
            // Issue #4634 (S7): chatId as session identity for concurrency
            // governance on backends that bound active sessions.
            sessionKey: this.sdkSessionKey,
        });
        const inputGeneration = this.sessionGeneration + 1;
        if (this.callbacks.requestAgentInput) {
            // #5467: capability must track the same per-turn conditions that reject
            // async questions at runtime (once-mode, superseded session generation)
            // so the provider can announce the incapability in the prompt up-front
            // instead of letting the model discover it through a rejection.
            sdkOptions.asyncUserInputCapable = () => !this.onceMode && this.sessionGeneration === inputGeneration;
            sdkOptions.onUserInput = async (request, context) => {
                if (!context || context.chatId !== chatId || !this.callbacks.requestAgentInput) {
                    throw new Error('This channel cannot answer SDK input requests');
                }
                if (request.kind === 'async-message' && (this.onceMode || this.sessionGeneration !== inputGeneration)) {
                    throw Object.assign(new Error('This channel cannot answer SDK input requests'), { code: 'AGENT_ASYNC_INPUT_UNSUPPORTED' });
                }
                await this.callbacks.requestAgentInput(request, context);
                if (this.activeLifecycleContext?.sourceMessageId === context.sourceMessageId) {
                    this.didDeliverUserVisibleThisTurn = true;
                }
            };
            sdkOptions.onAsyncUserInputAnswer = async (request, text, context) => {
                if (request.signal.aborted || context.chatId !== chatId || this.onceMode || !this.isSessionActive
                    || this.sessionGeneration !== inputGeneration) {
                    throw new Error('The originating conversation is no longer available');
                }
                // Use the existing synthetic prefix: this is new input, never a
                // replay or a platform message ID. Its original topic stays explicit.
                const messageId = `msg-async-${crypto.createHash('sha256').update(JSON.stringify([
                    request.threadId, request.turnId, request.itemId,
                ])).digest('hex')}`;
                if (this.turnCompletions.get(messageId)?.admitted) {
                    return;
                }
                await this.processMessage({ chatId, payload: text, messageId, senderOpenId: context.actorId,
                    ...(context.replyRootId !== undefined ? { replyRootId: context.replyRootId } : {}),
                    threadRootId: context.replyRootId === null ? undefined : context.replyRootId ?? context.threadRootId ?? context.sourceMessageId, chatType: this.chatType });
                if (this.sessionGeneration !== inputGeneration || this.turnCompletions.get(messageId)?.admitted !== true) {
                    throw new Error('Async answer was not admitted to its originating conversation');
                }
            };
        }
        this.logger.info({ chatId }, 'Starting SDK query with message channel');
        // Issue #2926: Create fresh AbortController for this agent loop
        this.abortController = new AbortController();
        // Issue #3124: Set up task completion promise
        this.taskCompletionPromise = new Promise((resolve, reject) => {
            this.taskCompletionResolve = resolve;
            this.taskCompletionReject = reject;
        });
        // Issue #3141: Prevent unhandled rejection when nobody awaits taskCompletionPromise.
        // In the regular streaming path (processMessage), executeOnce is not used, so
        // taskCompletionPromise is never awaited. When processIterator catches an error
        // and calls taskCompletionReject(), the rejected promise would cause an unhandled
        // rejection. The executeOnce flow still properly awaits the promise and will see
        // the rejection regardless of this no-op catch handler.
        this.taskCompletionPromise.catch(() => { });
        // Create message channel
        this.channel = new MessageChannel();
        this.deliveredMessageContext = undefined;
        // Create streaming query using channel's generator
        const queryOptions = this.configureQueryOptions?.(sdkOptions) ?? sdkOptions;
        // Invalidate old activity callbacks before creating the next query.
        const activityGeneration = ++this.sessionGeneration;
        this.clearBackgroundWork(new Error('Agent session replaced before work settled'));
        this.workSettlementError = undefined;
        this.hasBackgroundTaskSnapshot = false;
        this.backgroundSnapshotTurnSeq = -1;
        this.noteActivity('session-start');
        const existingActivityObserver = queryOptions.onActivity;
        queryOptions.onActivity = (type) => {
            if (this.disposed || this.sessionGeneration !== activityGeneration ||
                this.stoppedQueryGenerations.has(activityGeneration)) {
                return;
            }
            this.noteActivity(type);
            existingActivityObserver?.(type);
        };
        // #5434 (queued variant): the backend receives the channel FIFO through
        // the dequeue guard, which reconciles queued attachment-only inputs
        // against #5434 consumption markers before they can form a turn.
        const { handle, iterator } = this.createQueryStream(this.guardChannelFifo(this.channel.generator()), queryOptions);
        this.queryHandle = handle;
        this.isSessionActive = true;
        // Issue #4626: fresh session generation — re-arm user-visible delivery.
        // A restart after a transient channel outage deserves a clean retry, and
        // a permanently-invalid target re-trips the circuit on its first send
        // (one wasted attempt per session, bounded by construction).
        this.consecutiveSendFailures = 0;
        this.sendCircuitOpen = false;
        this.sendCircuitRetryAt = 0;
        this.sendCircuitProbeInFlight = false;
        this.sendCircuitEpoch++;
        // Issue #5470: fresh session — fresh delivery policy. Backlogged replies
        // from the old session are not replayed across a /reset boundary (the
        // user has re-engaged; stale final replies would only confuse).
        this.sendCircuitBacklog = [];
        this.sendCircuitBacklogFlushInFlight = false;
        this.clearSendCircuitRecoveryTimer();
        // Issue #4587 (part 1, review fix): fresh session — anchors queued for the
        // OLD session's channel are dead (that channel is closed above). Safe
        // because processMessage enqueues AFTER startAgentLoop() returns (see the
        // enqueue site), so a live anchor is never eaten here.
        this.pendingTurnAnchors = [];
        this.pendingTurnMessageIds = [];
        this.pendingLifecycleContexts = [];
        // Issue #4649 (review ③): fresh session — the OLD session's queued
        // messages will never get a turn (their channel is closed above), so
        // settle their completion entries instead of leaving awaiters hanging
        // until their own timeout. Safe by the same ordering argument as the
        // anchor clear: the current message's entry is registered only after
        // startAgentLoop() returns (see the push site in processMessage).
        this.rejectTurn(new Error('Session replaced — queued message never processed'));
        // Issue #3378: Log process exit listener count for leak monitoring.
        // SDK queries can register process.on("exit") handlers.
        // Normal range is 1-3; values > 8 indicate a leak.
        // #4813: only the provider's guarded per-query owner cleans SDK listeners.
        // A process-wide count cannot distinguish active queries or host listeners.
        const exitListenerCount = process.listenerCount('exit');
        this.logger.info({
            chatId,
            timing: 'agent:startLoop',
            elapsedMs: Date.now() - startMs,
            exitListenerCount,
            ok: true,
        });
        // Process SDK messages in background
        const queryExecution = this.processIterator(iterator).catch(async (err) => {
            if (this.sessionGeneration !== activityGeneration || this.disposed ||
                this.stoppedQueryGenerations.has(activityGeneration)) {
                return;
            }
            this.finishBackgroundIndicator();
            const diagnosticId = crypto.randomUUID();
            const detail = sanitizeDiagnosticText(err instanceof Error ? err.message : String(err));
            const safeError = Object.assign(new Error(detail), { diagnosticId, backend: this.agentBackend, provider: this.sdkProvider.name });
            const affected = new Map([
                { context: this.activeLifecycleContext, anchor: this.activityThreadRootId },
                ...this.pendingLifecycleContexts.map((context, index) => ({ context, anchor: this.pendingTurnAnchors[index] })),
            ].filter((entry) => !!entry.context && this.turnCompletions.get(entry.context.sourceMessageId)?.settled === false)
                .map(entry => [entry.context.sourceMessageId, entry]));
            const failures = [...affected.values()].map(({ context, anchor }) => this.createFailureContext(context, anchor, 'agent-loop-error', detail, diagnosticId));
            this.logger.error({
                chatId, diagnosticId, backend: this.agentBackend, provider: this.sdkProvider.name,
                errorMessage: detail,
                errorStack: err instanceof Error && err.stack ? sanitizeDiagnosticText(err.stack) : undefined,
            }, 'Agent loop error');
            this.isSessionActive = false;
            this.isProcessingMessage = false;
            this.rejectTurn(safeError);
            this.pendingLifecycleContexts = [];
            this.pendingTurnMessageIds = [];
            this.pendingTurnAnchors = [];
            this.activeTurnMessageId = undefined;
            this.deferredLiveInputs.clear();
            for (const transport of [this.channel, this.queryHandle]) {
                try {
                    transport?.close();
                }
                catch (closeError) {
                    this.logger.warn({ chatId, diagnosticId, errorMessage: sanitizeDiagnosticText(closeError instanceof Error ? closeError.message : String(closeError)) }, 'Failed to close the failed agent transport');
                }
            }
            this.channel = undefined;
            this.queryHandle = undefined;
            // Issue #3124: Reject completion promise on outer catch
            this.taskCompletionReject?.(safeError);
            this.clearTaskCompletion();
            // Issue #1357: Notify user about the critical failure.
            // This is the outer catch — if processIterator itself throws (not an inner
            // iteration error, which is already handled inside processIterator), the user
            // currently sees complete silence. Send a fallback notification.
            for (const failure of failures) {
                const delivered = await this.deliverUserVisible(chatId, `❌ 处理消息时发生严重错误，会话已中断。请先核对已执行的操作，再发送 /reset 重置会话。${this.agentConfigHint(chatId, detail)}\n${this.formatFailureDiagnostic(failure)}`, failure.threadRootId === 'none' ? undefined : failure.threadRootId);
                this.logger.error({ ...failure, event: 'agent_turn', state: 'failed', user_visible: delivered }, 'Agent loop terminal failure');
            }
        });
        this.queryExecutions.add(queryExecution);
        const release = () => { this.queryExecutions.delete(queryExecution); };
        void queryExecution.then(release, release);
    }
    /**
     * Issue #4626: send a user-visible message from the agent loop WITHOUT
     * letting a channel failure kill the agent session.
     *
     * Previously every awaited `callbacks.sendMessage` inside the for-await
     * loop (and in the catch-path error notices) could throw straight through
     * processIterator — one failed notice (e.g. Feishu 400 on a typo'd chatId)
     * tore down a session whose SDK stream was perfectly healthy. This wrapper
     * never throws:
     *
     * - success resets the consecutive-failure counter;
     * - a 4xx response except 408/429 (target rejected the message — invalid receive_id /
     *   chatId typo / no permission) opens the delivery circuit IMMEDIATELY:
     *   retrying or replaying cannot fix a bad target, so further sends to this
     *   chat are skipped for the rest of the session while the agent keeps
     *   working (history/logs still capture the output);
     * - 5xx / unknown (network) failures are counted; MAX_CONSECUTIVE_SEND_
     *   FAILURES in a row opens the circuit. After a 30s cooldown, one current
     *   message may probe recovery; concurrent probes are suppressed. HTTP
     *   408/429 are transient too. Skipped/uncertain old payloads are not replayed.
     *
     * When the circuit opens, an error-level log with `sendCircuitOpen: true`
     * is emitted (alertable via log search) and the debug group — the one
     * channel that may still be reachable — gets a fire-and-forget notice.
     *
     * @returns a Promise that always resolves (never rejects).
     */
    async deliverUserVisible(chatId, content, threadRoot, receipt) {
        const context = this.activeLifecycleContext ?? {
            traceId: `${chatId}:unknown`,
            runId: crypto.randomUUID(),
            sourceMessageId: 'unknown',
        };
        const attempt = this.consecutiveSendFailures + 1;
        const circuitEpoch = this.sendCircuitEpoch;
        const probe = this.sendCircuitOpen && !this.sendCircuitProbeInFlight && Date.now() >= this.sendCircuitRetryAt;
        const recordDeliveryEvent = (event, fields) => {
            // Keep event publication off the hot path: legacy callers and tests rely
            // on delivery failures being isolated without extra scheduling points.
            setImmediate(() => this.logger.info({
                event, chatId, target: chatId, attempt, user_visible: false, ...context, ...fields,
            }, event));
        };
        recordDeliveryEvent('delivery_attempt', {
            state: 'started',
            fallback: threadRoot ? 'thread_reply' : 'direct',
            circuitState: probe ? 'half-open' : this.sendCircuitOpen ? 'open' : 'closed',
        });
        if (this.sendCircuitOpen && !probe) {
            // Issue #5470: the skipped payload — potentially the final reply of an
            // already-completed task — is backlogged so a half-open probe can
            // re-send it once the channel recovers.
            this.queueSendCircuitBacklog(chatId, content, threadRoot);
            this.logger.debug({ chatId, contentLength: content.length, queuedBacklog: this.sendCircuitBacklog.length }, 'Send skipped: delivery circuit open for this session (Issue #4626); reply backlogged for half-open recovery (Issue #5470)');
            recordDeliveryEvent('delivery_final', {
                state: 'delivery_failed',
                circuitState: 'open',
                queuedBacklog: this.sendCircuitBacklog.length,
            });
            return false;
        }
        if (probe) {
            this.sendCircuitProbeInFlight = true;
        }
        try {
            // #5788: name the run that owes the peer this message, so a channel can
            // bind a refused attachment's pending-delivery record to the task.
            const sentMessageId = await runWithDeliveryTaskId(context.runId, () => this.callbacks.sendMessage(chatId, content, threadRoot));
            const messageId = typeof sentMessageId === 'string' ? sentMessageId : undefined;
            receipt?.(messageId);
            if (circuitEpoch === this.sendCircuitEpoch) {
                this.consecutiveSendFailures = 0;
                this.sendCircuitOpen = false;
                this.sendCircuitRetryAt = 0;
                this.sendCircuitProbeInFlight = false;
                if (probe) {
                    this.sendCircuitEpoch++;
                }
                this.didDeliverUserVisibleThisTurn = true;
                // Issue #5470: the circuit just closed (probe or fresh send) — the
                // channel is confirmed healthy, so backfill backlogged replies owed to
                // the user. Fire-and-forget; the flush re-uses this same wrapper.
                if (this.sendCircuitBacklog.length > 0 && !this.sendCircuitBacklogFlushInFlight) {
                    void this.probeSendCircuitRecovery();
                }
            }
            recordDeliveryEvent('delivery_final', {
                state: 'final',
                messageId,
                circuitState: this.sendCircuitOpen ? 'open' : 'closed',
                user_visible: true,
            });
            return true;
        }
        catch (err) {
            const httpStatus = extractSendHttpStatus(err);
            const isPermanentTargetError = httpStatus !== undefined &&
                httpStatus >= 400 &&
                httpStatus < 500 &&
                httpStatus !== 408 && httpStatus !== 429 &&
                !isOversizedFeishuMessageError(err);
            // An old send/probe may settle after a new circuit or session exists.
            // Its receipt is real, but it cannot change that newer delivery policy.
            if (circuitEpoch !== this.sendCircuitEpoch) {
                recordDeliveryEvent('delivery_final', { state: 'delivery_failed', errorCategory: isPermanentTargetError ? 'target' : 'transport',
                    circuitState: this.sendCircuitOpen ? 'open' : 'closed' });
                return false;
            }
            this.consecutiveSendFailures++;
            this.sendCircuitProbeInFlight = false;
            if (isPermanentTargetError || this.consecutiveSendFailures >= MAX_CONSECUTIVE_SEND_FAILURES) {
                this.sendCircuitOpen = true;
                this.sendCircuitRetryAt = isPermanentTargetError ? Number.POSITIVE_INFINITY : Date.now() + SEND_CIRCUIT_COOLDOWN_MS;
                this.sendCircuitEpoch++;
                // Publish after the current delivery microtask so consumers cannot
                // observe the circuit marker before the result event has settled.
                this.logger.error({
                    chatId,
                    err,
                    httpStatus,
                    consecutiveSendFailures: this.consecutiveSendFailures,
                    isPermanentTargetError,
                    sendCircuitOpen: true,
                }, `User-visible delivery circuit OPENED — agent output can no longer reach this chat (invalid target or repeated channel failures). The agent session stays alive; ${isPermanentTargetError ? 'fix the chatId / channel config, then /reset. ' : 'A current message may probe after the cooldown. '}(Issues #4626 / #5470)`);
                this.notifyDebugGroupOfDeliveryFailure(chatId, err, httpStatus, isPermanentTargetError);
            }
            else {
                this.logger.warn({
                    err,
                    chatId,
                    httpStatus,
                    consecutiveSendFailures: this.consecutiveSendFailures,
                }, 'sendMessage failed in agent loop — isolated, session continues (Issue #4626)');
            }
            recordDeliveryEvent('delivery_final', {
                state: 'delivery_failed',
                errorCategory: isPermanentTargetError ? 'target' : 'transport',
                errorCode: sanitizeLifecycleReason(err),
                fallback: 'none',
                circuitState: this.sendCircuitOpen ? 'open' : 'closed',
            });
            return false;
        }
    }
    /**
     * Issue #5470: queue a payload skipped by the open delivery circuit so the
     * final reply of a completed task is not silently lost, then arm the
     * cooldown recovery timer. Permanent-target circuits (retryAt = Infinity)
     * never arm the timer — retrying a rejected target is futile (Issue #4626).
     */
    queueSendCircuitBacklog(chatId, content, threadRoot) {
        this.sendCircuitBacklog.push({ chatId, content, threadRoot });
        if (this.sendCircuitBacklog.length > SEND_CIRCUIT_BACKLOG_MAX) {
            this.sendCircuitBacklog.splice(0, this.sendCircuitBacklog.length - SEND_CIRCUIT_BACKLOG_MAX);
        }
        this.scheduleSendCircuitRecoveryProbe();
    }
    clearSendCircuitRecoveryTimer() {
        if (this.sendCircuitRecoveryTimer) {
            clearTimeout(this.sendCircuitRecoveryTimer);
            this.sendCircuitRecoveryTimer = undefined;
        }
    }
    /**
     * Issue #5470: arm a timer that fires at the circuit cooldown deadline (or,
     * after a failed backfill send with the circuit still closed, after another
     * cooldown) and probes recovery with a real backlogged reply — no new agent
     * output required. Previously the circuit only recovered when the agent
     * happened to produce a next message, which for an idle completed task meant
     * "never" (user waits minutes-to-forever for the result).
     */
    scheduleSendCircuitRecoveryProbe() {
        if (this.disposed || this.sendCircuitRecoveryTimer || this.sendCircuitBacklog.length === 0) {
            return;
        }
        const delay = this.sendCircuitOpen ? this.sendCircuitRetryAt - Date.now() : SEND_CIRCUIT_COOLDOWN_MS;
        if (!Number.isFinite(delay)) {
            return;
        }
        this.logger.info({
            chatId: this.sendCircuitBacklog[0]?.chatId,
            sendCircuitOpen: this.sendCircuitOpen,
            retryInMs: Math.max(0, delay),
            queuedBacklog: this.sendCircuitBacklog.length,
            circuitState: 'half-open-scheduled',
        }, 'Delivery circuit open with backlogged replies — cooldown half-open probe scheduled (Issue #5470)');
        this.sendCircuitRecoveryTimer = setTimeout(() => {
            this.sendCircuitRecoveryTimer = undefined;
            void this.probeSendCircuitRecovery();
        }, Math.max(0, delay));
        this.sendCircuitRecoveryTimer.unref?.();
    }
    /**
     * Issue #5470 half-open recovery: one backlogged reply doubles as the probe.
     * Success closes the circuit (inside {@link deliverUserVisible}) and the
     * remaining backlog is re-sent through the same isolation wrapper — a fresh
     * failure re-opens the circuit and stops the flush with the rest still
     * queued for the next probe. Failure keeps the circuit open with a fresh
     * cooldown and re-queues the probed payload. Also entered directly when a
     * successful current-output probe closed the circuit with backlog pending.
     */
    async probeSendCircuitRecovery() {
        if (this.disposed || this.sendCircuitBacklog.length === 0 || this.sendCircuitBacklogFlushInFlight) {
            return;
        }
        this.sendCircuitBacklogFlushInFlight = true;
        try {
            if (this.sendCircuitOpen) {
                if (this.sendCircuitProbeInFlight || Date.now() < this.sendCircuitRetryAt) {
                    this.scheduleSendCircuitRecoveryProbe();
                    return;
                }
                const entry = this.sendCircuitBacklog.shift();
                if (!entry) {
                    return;
                }
                this.logger.info({ chatId: entry.chatId, contentLength: entry.content.length,
                    queuedBacklog: this.sendCircuitBacklog.length, circuitState: 'half-open' }, 'Half-open delivery-circuit probe: re-sending backlogged reply (Issue #5470)');
                const delivered = await this.deliverUserVisible(entry.chatId, entry.content, entry.threadRoot);
                if (!delivered) {
                    // deliverUserVisible kept the circuit open and reset the cooldown.
                    this.requeueSendCircuitBacklog(entry);
                    this.scheduleSendCircuitRecoveryProbe();
                    return;
                }
            }
            // Circuit closed (probe succeeded above, or a current-output probe just
            // closed it): backfill the rest. `deliverUserVisible` returning false
            // means a fresh failure re-opened (or is re-arming) the circuit — stop.
            let backfilled = 0;
            while (!this.disposed && !this.sendCircuitOpen && this.sendCircuitBacklog.length > 0) {
                const next = this.sendCircuitBacklog.shift();
                if (!next) {
                    break;
                }
                if (!(await this.deliverUserVisible(next.chatId, next.content, next.threadRoot))) {
                    this.requeueSendCircuitBacklog(next);
                    this.scheduleSendCircuitRecoveryProbe();
                    break;
                }
                backfilled++;
            }
            if (backfilled > 0) {
                this.logger.info({ chatId: this.sendCircuitBacklog[0]?.chatId, backfilled,
                    remainingBacklog: this.sendCircuitBacklog.length, circuitState: 'closed' }, 'Delivery circuit closed after half-open probe — backlogged replies re-sent (Issue #5470)');
            }
        }
        finally {
            this.sendCircuitBacklogFlushInFlight = false;
        }
    }
    requeueSendCircuitBacklog(entry) {
        this.sendCircuitBacklog.unshift(entry);
        if (this.sendCircuitBacklog.length > SEND_CIRCUIT_BACKLOG_MAX) {
            this.sendCircuitBacklog.pop();
        }
    }
    /**
     * Issue #5470: delivery-circuit snapshot for status queries / observability
     * — the response-waiting state (circuit open, next probe ETA, queued reply
     * backlog) must be visible, not silent.
     */
    deliveryCircuitStatus() {
        return {
            open: this.sendCircuitOpen,
            retryAtMs: this.sendCircuitRetryAt,
            queuedReplies: this.sendCircuitBacklog.length,
        };
    }
    /**
     * Issue #4626: when the delivery circuit opens, try to surface it on the
     * debug group — the only destination that may still be reachable (the
     * failing chat obviously cannot be notified about itself). Fire-and-forget:
     * a missing debug group or a failing forward must never propagate.
     */
    notifyDebugGroupOfDeliveryFailure(chatId, err, httpStatus, isPermanentTargetError) {
        let debugChatId;
        try {
            const debugGroup = getDebugGroupService().getDebugGroup();
            // Never forward back into the chat that just failed.
            debugChatId = debugGroup && debugGroup.chatId !== chatId ? debugGroup.chatId : undefined;
        }
        catch {
            // Debug group service unavailable — the error-level structured log
            // above is the remaining alert channel.
        }
        if (!debugChatId) {
            return;
        }
        const reason = isPermanentTargetError
            ? `HTTP ${httpStatus} — 目标疑似无效（chatId 配置错误？）`
            : '连续投递失败';
        const message = `🚫 [投递熔断] Agent 输出无法送达 chat ${chatId}（${reason}），会话保持存活。` +
            `错误: ${err instanceof Error ? err.message : String(err)} (Issue #4626)`;
        void this.callbacks.sendMessage(debugChatId, message).catch((fwdErr) => {
            this.logger.debug({ err: fwdErr, debugChatId }, 'Failed to forward delivery-circuit notice to debug group (Issue #4626)');
        });
    }
    /**
     * Clear task completion state (Issue #3124).
     */
    clearTaskCompletion() {
        this.taskCompletionPromise = undefined;
        this.taskCompletionResolve = undefined;
        this.taskCompletionReject = undefined;
    }
    createFailureContext(context, anchor, failureClass, detail, diagnosticId, sessionId = this.queryHandle?.sessionId) {
        const failure = { ...context, chatId: this.boundChatId, diagnosticId, sessionId: sessionId ?? 'unavailable',
            threadRootId: anchor ?? 'none', backend: this.agentBackend, provider: this.sdkProvider.name,
            logPath: `${sanitizeDiagnosticText(process.env.LOG_DIR ?? './logs')}/disclaude-combined*.log`,
            failureClass, timestamp: new Date().toISOString(), detail: sanitizeDiagnosticText(detail) };
        // Issue #5400: every user-visible failure context also feeds the per-chat
        // last-failure registry behind /feedback. The recorder must never break the
        // failure path itself.
        try {
            this.failureRecorder?.({
                chatId: failure.chatId, diagnosticId: failure.diagnosticId, failureClass: failure.failureClass,
                detail: failure.detail, timestamp: failure.timestamp, backend: failure.backend, provider: failure.provider,
                sessionId: failure.sessionId, threadRootId: failure.threadRootId, sourceMessageId: failure.sourceMessageId,
            });
        }
        catch { /* recording is best-effort diagnostics */ }
        return failure;
    }
    formatFailureDiagnostic(failure) {
        const diagnostic = `诊断 ID: ${failure.diagnosticId}\nRun ID: ${failure.runId ?? 'unavailable'}\n会话 ID: ${failure.sessionId}\n消息 ID: ${failure.sourceMessageId ?? 'unavailable'}\n` +
            `Chat ID: ${failure.chatId}；Thread: ${failure.threadRootId}\nUTC: ${failure.timestamp}；Backend: ${failure.backend ?? failure.provider}；分类: ${failure.failureClass}\n` +
            `错误: ${failure.detail}\n日志: ${failure.logPath}（或服务 stderr），按诊断 ID 检索。`;
        return appendFailureReportLink(diagnostic, failure, SERVICE_VERSION, this.callbacks.getCapabilities?.(this.boundChatId)?.supportsMarkdown === true);
    }
    /**
     * #4914 (T-088): one-line pointer at the native config card, appended to a
     * terminal failure notice when the failure names the selected model as the
     * problem AND the channel offers a real preset choice. All gating policy
     * (failure classification, preset count, card availability) lives in the
     * channel wiring (`suggestAgentConfig`); unclassified failures and channels
     * without the card produce no line, so unrelated errors stay untouched.
     * Best-effort by contract: a broken hint must never make error handling
     * itself fail.
     */
    agentConfigHint(chatId, failureText) {
        try {
            const hint = this.callbacks.suggestAgentConfig?.(chatId, failureText);
            return hint ? `\n${hint}` : '';
        }
        catch {
            return '';
        }
    }
    /**
     * Process the SDK iterator for this chatId.
     *
     * IMPORTANT: This method preserves conversation context by NOT clearing the session
     * when the iterator ends unexpectedly. Only explicit close (reset)
     * clears the session.
     *
     * If the iterator ends without explicit close, we use RestartManager to:
     * - Limit consecutive restarts (max 3 by default)
     * - Apply exponential backoff between restarts
     * - Open circuit breaker after max restarts exceeded
     *
     */
    // Issue #4320: use the canonical IteratorYieldResult['parsed'] (exported from
    // @disclaude/core) instead of a hand-written shape — the two had already
    // drifted (this copy omitted sessionId and made content optional), and every
    // value here is produced by BaseAgent.convertToLegacyFormat which already
    // returns IteratorYieldResult['parsed']. One source of truth, no drift.
    async processIterator(iterator) {
        const chatId = this.boundChatId;
        // Issue #4391 (part 2 review): the session generation this invocation
        // belongs to. If the bump happens while this iterator is still parked
        // (endEmptyTurnSession → replay's startAgentLoop), this invocation was
        // superseded mid-flight and must exit as an intercepted teardown below,
        // not as an "unexpected end".
        const myGeneration = this.sessionGeneration;
        const diagnosticId = crypto.randomUUID();
        let iteratorError = null;
        let unexpectedTerminated = false;
        let interruptedTurnCount = 0;
        let interruptedLifecycleContext;
        let backendInterrupted = false;
        let evictedTerminated = false;
        let messageCount = 0;
        const startTime = Date.now(); // Issue #2920: 追踪启动时间
        // Issue #3003: Timing diagnostics for request pipeline
        let firstMessageMs;
        let lastToolCallMs;
        let toolCallCount = 0;
        // Issue #5654: per-turn heartbeat + side-effect receipt accounting. The
        // silence clock starts at the turn's first event and is reset by every
        // user-visible progress delivery (commentary, narration, buffered
        // assistant flush, heartbeat itself); the platform heartbeat only ever
        // fires inside that silence, so model-narrated turns are untouched.
        let turnLastProgressAtMs = Date.now();
        let turnToolsSinceHeartbeat = 0;
        let turnHeartbeatsSent = 0;
        // Issue #5719 (T-102): tool calls whose tool_result has not arrived yet.
        // While this is > 0 the turn is blocked inside a tool wait — the timer
        // backstop's only proof that silence means "working", not "parked".
        let turnPendingToolResults = 0;
        let heartbeatSendInFlight = false;
        const turnToolUsage = new Map();
        // Issue #5762 (T-120): input of the heartbeat brief — tool notes and
        // usage since the LAST heartbeat (window-scoped, reset on send), plus the
        // outstanding call the timer backstop may be parked in (#5719).
        const windowToolNotes = [];
        const windowToolUsage = new Map();
        let pendingToolNote;
        let pendingToolStartedAtMs = 0;
        // Issue #4194: count substantive user-visible output sent this turn
        // (excludes the ✅ Complete result marker) so empty turns are detectable.
        let userVisibleOutputCount = 0;
        let turnResultText = '';
        let turnResultTruncated = false;
        const bufferAssistantText = this.callbacks.finalReplyOnly === true ||
            this.chatType === 'group' || this.chatType === 'topic';
        let pendingAssistantChunks = [];
        // 2026-09-08: 本轮是否收到 proxy 的 mid-stream 中断标记(带 MIDSTREAM_MARKER 的
        // assistant 正文)。turn 收尾 accounting 用;与其它 per-turn 计数一起清零。
        let sawMidstreamInterrupt = false;
        // Issue #4587 (part 1, review fix): per-turn reply anchor, consumed from
        // the pendingTurnAnchors FIFO. The original part-1 shape read the live
        // currentThreadRootId at each output site; processMessage(B) overwrites it
        // while A's iterator is still draining, so A's tail outputs anchored to
        // B's thread — the exact cross-thread hijack the PR set out to fix. Here
        // the anchor is frozen for the whole turn at the turn's FIRST event
        // (loop head below), and re-armed after each result so the next turn
        // (next queued message) picks up its own anchor.
        let turnAnchorConsumed = false;
        let turnHasTerminal = false;
        // Issue #5409: this turn's provider failure (if any) looked like an
        // egress/connectivity problem — drives the failure hint and suppresses
        // the same-window empty-turn replay.
        let turnFailedWithConnectivityIssue = false;
        let currentTurnAnchor;
        let currentTurnMessageId;
        let currentTurnLifecycleContext;
        let finalDeliveryId;
        let turnDeliveryFailed = false;
        let turnHadError = false;
        // #5505: a provider-declared terminal failure (`error` message with
        // `metadata.error`) kept as the stream's real error for settlement.
        let streamTerminalError;
        const consumeTurnAnchor = () => {
            if (!turnAnchorConsumed && this.pendingTurnMessageIds.length > 0) {
                turnAnchorConsumed = true;
                turnHasTerminal = false;
                currentTurnAnchor = this.pendingTurnAnchors.shift();
                currentTurnMessageId = this.pendingTurnMessageIds.shift();
                currentTurnLifecycleContext = this.pendingLifecycleContexts.shift();
                this.activeLifecycleContext = currentTurnLifecycleContext;
                this.didDeliverUserVisibleThisTurn = false;
                finalDeliveryId = undefined;
                turnDeliveryFailed = false;
                turnHadError = false;
                turnResultText = '';
                turnResultTruncated = false;
                this.activeTurnMessageId = currentTurnMessageId;
                this.activityThreadRootId = currentTurnAnchor ?? undefined;
                // #5758: this turn just gained receive capability — its first SDK
                // event adopted the FIFO anchor and activeTurnMessageId now names the
                // steerable owner. Retry the turn-start-window supplements once each,
                // before the model's text events can begin the clarification they
                // already answered. No-op unless a supplement was registered.
                void this.flushDeferredLiveInputs();
                // Issue #5470 remaining item ① (T-039): the moment a QUEUED input is
                // actually taken up by the next turn is user-visible. During long
                // waits the sender otherwise cannot tell whether their input was
                // consumed — the queue notice (#5394) covers admission only, and the
                // model reply may arrive much later.
                const consumedEntry = currentTurnMessageId !== undefined
                    ? this.turnCompletions.get(currentTurnMessageId) : undefined;
                if (consumedEntry?.queuedBehindTurn && !consumedEntry.consumptionNotified) {
                    consumedEntry.consumptionNotified = true;
                    // Issue #5719 (T-102): through the accounting wrapper so a lost
                    // consumption notice is a recorded failed delivery, not silence.
                    void deliverProgress('queued-input', '▶️ 已取用你排队的这条输入，开始处理。', currentTurnAnchor === null ? undefined : currentTurnAnchor ?? undefined);
                }
                if (!this.isProcessingMessage) {
                    this.turnStartedAtMsPrivate = Date.now();
                }
                this.isProcessingMessage = true;
                // Issue #5394: narration belongs to the turn that produced it — a
                // fresh turn's busy notices start from its own trigger line.
                this.activeTurnNarration = '';
                // Issue #5654: restart heartbeat/receipt accounting for the new
                // turn; the silence window counts from its first event.
                turnLastProgressAtMs = Date.now();
                turnToolsSinceHeartbeat = 0;
                turnPendingToolResults = 0;
                turnToolUsage.clear();
                windowToolNotes.length = 0;
                windowToolUsage.clear();
                pendingToolNote = undefined;
                turnFailedWithConnectivityIssue = false;
            }
            return currentTurnAnchor ?? undefined;
        };
        // Issue #4587 (part 1, review fix): resolve this turn's reply anchor once.
        const resolveReplyThreadRoot = () => {
            consumeTurnAnchor();
            return currentTurnAnchor === null ? undefined : currentTurnAnchor ?? this.conversationOrchestrator.getThreadRoot(chatId);
        };
        const failureContext = (context, anchor, failureClass, detail, sessionId = this.queryHandle?.sessionId) => this.createFailureContext(context, anchor, failureClass, detail, diagnosticId, sessionId);
        // Issue #5654: any user-visible progress resets the heartbeat silence
        // clock — commentary, decision narration, a flushed buffered reply, or a
        // heartbeat itself. Only genuine silence can trigger the platform heartbeat.
        const noteUserVisibleProgress = () => { turnLastProgressAtMs = Date.now(); };
        /**
         * Issue #5719 (T-102): best-effort progress delivery with correlatable,
         * sanitized accounting. Progress messages (commentary, decision
         * narration, queued-input notices, liveness heartbeats) previously called
         * callbacks.sendMessage directly: a send failure was swallowed at debug
         * level with no receipt, so a channel that rejected every progress send
         * looked identical to a healthy one — the user got zero progress for a
         * 10-minute task while the agent context showed narration at every stage
         * and nothing proved which link broke.
         *
         * Layers recorded per delivery (correlated via the active lifecycle
         * context; payload itself never logged — kind + length only, #4774):
         * - model_output: the SDK event that produced the text (existing
         *   'Tool call received' / 'SDK message received' logs);
         * - send_attempt: recorded here before the channel call;
         * - platform_result: the channel outcome — `sent` + messageId, or
         *   `failed` + httpStatus/errorCode. A failure is recorded as failed,
         *   never silently treated as delivered (and never fails the turn, #5288);
         * - phone_receipt: NEVER claimed from server logs. A platform ACK proves
         *   the platform accepted the send, not that the phone displayed it;
         *   `phoneReceipt: 'unverifiable_server_side'` marks that boundary — only
         *   the user's reply can confirm receipt.
         */
        const deliverProgress = async (kind, text, threadRoot, send = (cid, content, root) => this.callbacks.sendMessage(cid, content, root)) => {
            // chatId is set only AFTER the spread: the lifecycle context carries
            // its own correlation chatId, and the progress target must stay this
            // chat even if that field ever diverged (duplicate-key TS2783 otherwise).
            const base = {
                event: 'progress_delivery', kind,
                turnMessageId: this.activeTurnMessageId, contentLength: text.length,
                phoneReceipt: 'unverifiable_server_side',
                ...(this.activeLifecycleContext ?? { traceId: `${chatId}:unknown` }),
                chatId,
            };
            this.logger.info({ ...base, state: 'send_attempt' }, 'Progress send attempt');
            try {
                const sentMessageId = await send(chatId, text, threadRoot);
                this.logger.info({ ...base, state: 'platform_result', outcome: 'sent', messageId: typeof sentMessageId === 'string' ? sentMessageId : undefined }, 'Progress platform result: sent');
                return true;
            }
            catch (error) {
                // Best-effort contract (#5288) unchanged: the turn keeps running. The
                // failure is now accounted at info level instead of vanishing at debug.
                this.logger.info({ ...base, state: 'platform_result', outcome: 'failed', httpStatus: extractSendHttpStatus(error),
                    errorCode: sanitizeDiagnosticText(error instanceof Error ? error.message : String(error)).slice(0, 200) }, 'Progress platform result: failed — recorded, not treated as delivered; turn continues');
                return false;
            }
        };
        /**
         * Issue #5654: compact digest of this turn's tool activity for failure
         * receipts. When a turn dies (context overflow, provider failure, stall),
         * its already-performed side effects (created issues, modified files, …)
         * must not vanish with the lost final reply: name the tool mix so the
         * user knows what to verify. Bounded to tool names + counts — never tool
         * inputs or outputs (#4774 keeps traces internal; payloads may be
         * sensitive), never model claims.
         */
        const formatSideEffectReceipt = () => {
            if (toolCallCount === 0 || turnToolUsage.size === 0) {
                return '';
            }
            const ranked = [...turnToolUsage.entries()].sort((a, b) => b[1] - a[1]);
            const shown = ranked.slice(0, 6).map(([name, count]) => `${name}×${count}`).join('、');
            const rest = ranked.length - Math.min(ranked.length, 6);
            const suffix = rest > 0 ? ` 等 ${ranked.length} 种` : '';
            return `\n📋 本轮已执行 ${toolCallCount} 次工具调用（${shown}${suffix}），这些操作已实际发生；请据此核对产物（如已创建的 issue、已修改的文件），系统不会自动重放。`;
        };
        /**
         * Issue #5654: platform-side progress heartbeat for narration-silent
         * turns (dsh/glm-5.3 ran 50+ min / 455 tool calls with zero mid-turn
         * messages). Checked on each tool call — the only proof of liveness that
         * does not depend on model behavior. Fires when nothing user-visible was
         * narrated for HEARTBEAT_SILENCE_MS AND tools ran since the last
         * heartbeat; resets both clocks (delivered or not) so a broken channel
         * cannot produce a retry burst. Delivery follows the commentary contract
         * (#5288): isolated, best-effort, never fails the turn; excluded from
         * turnResultText and finalReplyOnly workflows; never stored into
         * activeTurnNarration (#5394 keeps resolving model wording only).
         *
         * Issue #5719 (T-102): `trigger === 'timer'` is the backstop evaluation.
         * The event path only runs when an SDK event arrives, so a turn blocked
         * inside ONE long tool call (video generation, ~10 min, zero events) was
         * never evaluated at all — exactly the zero-progress report. The timer
         * path requires HEARTBEAT_TIMER_SILENCE_MS (1.5×) and accepts an
         * outstanding tool wait (turnPendingToolResults > 0) as liveness proof,
         * because during a tool wait no new tool_use event can ever arrive.
         */
        const maybeSendProgressHeartbeat = async (trigger = 'event') => {
            if (this.callbacks.finalReplyOnly === true) {
                return;
            }
            // Timer backstop runs outside the event loop: only a live turn may emit
            // liveness. Between queued turns (iterator parked awaiting the next
            // input) the silence clock is stale, not a signal.
            if (trigger === 'timer' && !this.isProcessingMessage) {
                return;
            }
            if (heartbeatSendInFlight) {
                return;
            }
            const now = Date.now();
            const silenceMs = now - turnLastProgressAtMs;
            const silenceWindowMs = trigger === 'timer' ? HEARTBEAT_TIMER_SILENCE_MS : HEARTBEAT_SILENCE_MS;
            const livenessProven = trigger === 'event'
                ? turnToolsSinceHeartbeat > 0
                : turnToolsSinceHeartbeat > 0 || turnPendingToolResults > 0;
            if (silenceMs < silenceWindowMs || !livenessProven) {
                return;
            }
            heartbeatSendInFlight = true;
            let toolsSinceLast = 0;
            let elapsedMs = 0;
            // Issue #5762 (T-120): kind + length only — never the brief text (#4774).
            let briefSource = 'none';
            let briefLength = 0;
            try {
                toolsSinceLast = turnToolsSinceHeartbeat;
                const summary = this.activeTurnNarration || this.activeTurnTriggerLine;
                elapsedMs = this.turnStartedAtMs > 0 ? now - this.turnStartedAtMs : now - startTime;
                const activityText = toolsSinceLast > 0
                    ? `期间完成 ${toolsSinceLast} 次工具调用（累计 ${toolCallCount} 次）。`
                    : `仍在等待当前工具返回（本轮累计 ${toolCallCount} 次工具调用）。`;
                // Issue #5762 (T-120): one bounded line of "what is it doing" from
                // already-held tool metadata — no model call, no raw tool input. On the
                // timer backstop with no completed call it names the awaited tool.
                const waitingNote = toolsSinceLast === 0 ? pendingToolNote : undefined;
                const brief = buildHeartbeatBrief(this.progressHeartbeatDetail, {
                    notes: windowToolNotes,
                    usage: windowToolUsage,
                    ...(waitingNote
                        ? {
                            waiting: {
                                toolName: waitingNote.toolName,
                                label: waitingNote.label,
                                source: waitingNote.source,
                                elapsedText: formatElapsedForNotice(now - pendingToolStartedAtMs),
                            },
                        }
                        : {}),
                });
                briefSource = brief.source;
                briefLength = brief.length;
                const text = `⏳ 本轮仍在执行：${summary ? `「${summary}」` : '当前任务'}已运行 ${formatElapsedForNotice(elapsedMs)}，` +
                    `最近 ${formatElapsedForNotice(silenceMs)} 无模型播报，${activityText}` +
                    `${brief.line ? `\n${brief.line}\n` : ''}无需干预，结果产出后会自动回复。`;
                // Issue #5719 (T-102): through the accounting wrapper — an undelivered
                // heartbeat is a recorded failed attempt, never a silent "delivered".
                await deliverProgress('heartbeat', text, resolveReplyThreadRoot());
            }
            finally {
                // Reset both clocks (delivered or not) so a broken channel cannot
                // produce a retry burst (#5654 semantics preserved).
                turnLastProgressAtMs = Date.now();
                windowToolNotes.length = 0;
                windowToolUsage.clear();
                turnToolsSinceHeartbeat = 0;
                turnHeartbeatsSent++;
                heartbeatSendInFlight = false;
            }
            this.logger.info({ chatId, trigger, heartbeatIndex: turnHeartbeatsSent, silenceMs, toolsSinceLast,
                toolCallCount, elapsedMs, pendingToolResults: turnPendingToolResults, briefSource, briefLength }, 'Narration-silent progress heartbeat sent (#5654/#5719)');
        };
        /**
         * Issue #5719 (T-102): the timer backstop. A 30s tick re-evaluates the
         * heartbeat while processIterator is parked in `await iterator.next()`
         * inside a long tool wait — the only liveness signal that does not depend
         * on SDK events arriving. Stale generations/disposed agents no-op; the
         * overlap guard inside maybeSendProgressHeartbeat keeps sends serialized.
         */
        const progressHeartbeatTimer = setInterval(() => {
            if (this.disposed || this.sessionGeneration !== myGeneration ||
                this.stoppedQueryGenerations.has(myGeneration)) {
                return;
            }
            void maybeSendProgressHeartbeat('timer');
        }, PROGRESS_HEARTBEAT_TICK_MS);
        progressHeartbeatTimer.unref?.();
        const finishUnexpectedTurns = async (error, startupCategory) => {
            if (this.sessionGeneration !== myGeneration || this.stoppedQueryGenerations.has(myGeneration)) {
                return;
            }
            const sessionId = this.queryHandle?.sessionId;
            const safeError = Object.assign(new Error(sanitizeDiagnosticText(error.message)), {
                name: error.name, diagnosticId, backend: this.agentBackend, provider: this.sdkProvider.name,
            });
            // An iterator can end before its first event or between queued turns.
            // Never attribute that failure to the preceding completed request.
            if (!turnHasTerminal && !currentTurnLifecycleContext) {
                consumeTurnAnchor();
            }
            const affected = [
                ...(!turnHasTerminal && currentTurnLifecycleContext
                    ? [{ context: currentTurnLifecycleContext, anchor: currentTurnAnchor }] : []),
                ...this.pendingLifecycleContexts.map((context, index) => ({ context, anchor: this.pendingTurnAnchors[index] })),
            ];
            unexpectedTerminated = true;
            interruptedTurnCount = affected.length;
            interruptedLifecycleContext = affected[0]?.context;
            this.isSessionActive = false;
            this.isProcessingMessage = false;
            this.channel?.close();
            this.queryHandle?.close();
            this.channel = undefined;
            this.queryHandle = undefined;
            this.rejectTurn(safeError);
            this.taskCompletionReject?.(safeError);
            this.clearTaskCompletion();
            this.pendingLifecycleContexts = [];
            this.pendingTurnMessageIds = [];
            this.pendingTurnAnchors = [];
            this.activeTurnMessageId = undefined;
            this.deferredLiveInputs.clear();
            const classification = tagErrorCategory(error);
            for (const { context, anchor } of affected) {
                const failure = failureContext(context, anchor, startupCategory ? 'startup-failure'
                    : iteratorError ? 'iterator-error' : 'iterator-ended', error.message, sessionId);
                const prefix = startupCategory ? `❌ Agent 启动失败（${startupCategory}）。` : '❌ 本次请求中断，结果可能不完整。';
                // Issue #5654: an interrupted turn keeps its receipt — the tool mix
                // already executed survives the lost final reply (e.g. a context
                // overflow after side effects were performed).
                const sideEffects = startupCategory ? '' : formatSideEffectReceipt();
                const guidance = startupCategory ? '请检查配置、权限和运行环境，修复后发送 /reset。' :
                    '请先核对已经执行的操作，再决定是否重新提交或发送消息继续；系统没有自动重放工具。';
                // #4914 (T-088): a startup/stream failure naming the selected model
                // (not found / no access) adds the native config entry inline.
                const notice = `${prefix}${sideEffects}\n${guidance}${this.agentConfigHint(chatId, error.message)}\n${this.formatFailureDiagnostic(failure)}`;
                const delivered = await this.deliverUserVisible(chatId, notice, anchor ?? undefined);
                this.logger.warn({ ...failure, event: 'agent_turn',
                    state: startupCategory ? 'failed' : 'interrupted',
                    interruptionCause: iteratorError ? 'iterator_error' : 'iterator_ended',
                    errorCategory: classification.category, transient: classification.transient,
                    errorMessage: failure.detail, user_visible: delivered,
                }, 'Terminal outcome for request whose iterator ended without a result (#5288)');
            }
            turnHasTerminal = true;
            if (affected.length > 0 && this.sessionGeneration === myGeneration) {
                await this.callbacks.onDone?.(chatId, affected[0]?.anchor ?? undefined);
            }
        };
        const flushPendingAssistant = async (partial = false) => {
            if (pendingAssistantChunks.length === 0) {
                return;
            }
            const content = pendingAssistantChunks.join('');
            pendingAssistantChunks = [];
            const delivered = await this.deliverUserVisible(chatId, partial ? `⚠️ 中断前的部分回复（本轮未确认完成）：\n\n${content}` : content, resolveReplyThreadRoot(), partial ? undefined : (id) => { finalDeliveryId = id; });
            if (!delivered) {
                finalDeliveryId = undefined;
                turnDeliveryFailed = true;
            }
            else {
                // Issue #5654: a flushed buffered reply is user-visible progress.
                noteUserVisibleProgress();
            }
            userVisibleOutputCount++;
        };
        // Issue #4399 (#4208 P2-b): streaming-card state machine. Only constructed
        // when the channel advertises supportsStreaming AND provides all three
        // streaming callbacks; otherwise `streamDriver` is null. The
        // driver owns the reply-never-lost guarantee (start-decline / flush-failure
        // → sendMessage fallback) and is finalized on every turn-exit path below.
        // Issue #4510 (part 2): the p2p-first gray rollout is built-in, not a
        // config option — streaming cards are only constructed for single chats;
        // group/topic turns skip the driver and buffer assistant rounds until
        // a final answer or result confirms delivery (#5239).
        // `this.chatType` is set by processMessage (#3641, with #4401/#4428 topic
        // normalization), so an unset value degrades to non-streaming
        // (fail-safe: unknown type → no card).
        const streamCapabilities = this.callbacks.getCapabilities?.(chatId);
        const { startStreaming, streamText, finalizeStreaming } = this.callbacks;
        let streamTextDelivered = false;
        const streamDriver = !!streamCapabilities?.supportsStreaming &&
            this.chatType === 'p2p' &&
            !!startStreaming &&
            !!streamText &&
            !!finalizeStreaming
            ? new StreamingReplyDriver({
                chatId,
                parentMessageId: resolveReplyThreadRoot() ?? undefined,
                startStreaming: (cid) => {
                    streamTextDelivered = false;
                    return startStreaming(cid, resolveReplyThreadRoot());
                },
                streamText: async (id, content) => {
                    streamTextDelivered = false;
                    await streamText(id, content);
                    streamTextDelivered = Boolean(content.trim());
                },
                finalizeStreaming: async (id) => {
                    const receipt = await finalizeStreaming(id);
                    finalDeliveryId = typeof receipt === 'string' ? receipt : undefined;
                    // A buffered push or an empty finish does not prove delivery.
                    // Successful channels may return void instead of a message ID.
                    if (this.sessionGeneration === myGeneration && streamTextDelivered) {
                        this.didDeliverUserVisibleThisTurn = true;
                    }
                },
                sendMessage: async (cid, content, threadRoot) => {
                    const receipt = await this.callbacks.sendMessage(cid, content, threadRoot);
                    finalDeliveryId = typeof receipt === 'string' ? receipt : undefined;
                    if (this.sessionGeneration === myGeneration && content.trim()) {
                        this.didDeliverUserVisibleThisTurn = true;
                    }
                },
                logger: this.logger,
            })
            : null;
        try {
            for await (const { parsed } of iterator) {
                // Issue #2926: Check abort signal at the start of each iteration.
                // When /stop or /reset is received, we break immediately instead of
                // continuing to process buffered SDK messages.
                if (this.sessionGeneration !== myGeneration || this.abortController?.signal.aborted) {
                    this.logger.info({ chatId, messageCount, type: parsed.type }, 'Aborting processIterator: stop/reset signal received');
                    break;
                }
                // Issue #4587 (part 1, review fix): this event's turn adopts its
                // anchor from the FIFO on the turn's FIRST event. Harmless no-op for
                // the leading system/status events of a turn (they don't reply), and
                // it guarantees the anchor is frozen before any text/result of the
                // turn is dispatched, even when an interleaved processMessage pushed
                // a second anchor mid-turn.
                this.noteActivity(`sdk:${typeof parsed.metadata?.systemSubtype === 'string' ? parsed.metadata.systemSubtype : parsed.type}`);
                this.observeBackgroundTasks(parsed.metadata);
                if (parsed.metadata?.backgroundTaskIds !== undefined || parsed.metadata?.backgroundTask) {
                    continue;
                }
                consumeTurnAnchor();
                if (parsed.type === 'error') {
                    turnHadError = true;
                    // #5505: a provider-declared stream failure carries the structured
                    // cause (class/method/uncertain submission). Keep the first one as
                    // the authoritative error so the stream-end settlement reports the
                    // real timeout instead of a generic iterator-ended fallback.
                    const declared = parsed.metadata?.error;
                    if (declared !== undefined && declared !== null && !streamTerminalError) {
                        const kind = typeof declared === 'object' && typeof declared.kind === 'string'
                            ? declared.kind : undefined;
                        streamTerminalError = declaredFailureError(kind, parsed.content || kind || 'Provider stream failed');
                    }
                }
                messageCount++;
                // Issue #3003: Track Time-To-First-Token (TTFT)
                if (!firstMessageMs) {
                    firstMessageMs = Date.now();
                    this.logger.info({ chatId, ttftMs: firstMessageMs - startTime, type: parsed.type }, 'First SDK message received (TTFT)');
                }
                // A completed public commentary item is its own message, as in the
                // Codex stream. It never joins a final card or structured result.
                if (parsed.type === 'text' && parsed.metadata?.phase === 'commentary') {
                    if (this.callbacks.finalReplyOnly !== true && parsed.content) {
                        try {
                            // Oversized payloads embedded in progress text fold to a
                            // one-line summary; ordinary narration passes through intact.
                            const commentary = compactNarrationPayloads(parsed.content);
                            if (commentary.compacted) {
                                this.logger.debug({ chatId, foldedBlocks: commentary.foldedBlocks, foldedLines: commentary.foldedLines }, 'Compacted commentary payload');
                            }
                            // Issue #5719 (T-102): through the accounting wrapper — a failed
                            // commentary send is recorded, never treated as delivered, and
                            // still cannot fail the turn (#5288).
                            if (await deliverProgress('commentary', commentary.text, resolveReplyThreadRoot())) {
                                // Issue #5654: commentary is user-visible progress.
                                noteUserVisibleProgress();
                            }
                        }
                        catch (error) {
                            // Progress cannot fail or complete the turn.
                            this.logger.debug({ error, chatId }, 'Public commentary delivery failed');
                        }
                    }
                    continue;
                }
                // Issue #3003: Track tool call timing
                if (parsed.type === 'tool_use') {
                    // #5377: text immediately preceding a tool call is the round's
                    // decision narration — the necessary intermediate decision process
                    // users should see while work advances. Buffered chats (group /
                    // topic) used to drop it here; deliver it live instead. This is the
                    // model's own wording, never a raw tool trace, and it is not an
                    // answer: delivery cannot fail the turn (#5288 stays intact), the
                    // narration is excluded from turnResultText, and finalReplyOnly
                    // workflows remain final-only.
                    const coNarrated = typeof parsed.metadata?.narration === 'string' && parsed.metadata.narration.length > 0
                        ? parsed.metadata.narration
                        : '';
                    if (coNarrated) {
                        pendingAssistantChunks.push(coNarrated);
                    }
                    if (this.callbacks.finalReplyOnly === true) {
                        // Structured workflows consume the terminal answer only.
                        pendingAssistantChunks = [];
                    }
                    else if (pendingAssistantChunks.length > 0) {
                        const rawNarration = pendingAssistantChunks.join('');
                        pendingAssistantChunks = [];
                        // Same payload-folding policy as commentary: narration is the
                        // model's wording, but gateways can embed raw tool payloads
                        // (whole JSON arguments, full outputs) in it.
                        const narration = compactNarrationPayloads(rawNarration);
                        if (narration.compacted) {
                            this.logger.debug({ chatId, foldedBlocks: narration.foldedBlocks, foldedLines: narration.foldedLines }, 'Compacted narration payload');
                        }
                        const narrationRoot = resolveReplyThreadRoot();
                        // Issue #5719 (T-102): accounting wrapper (see deliverProgress);
                        // the streaming-driver variant keeps its own send fallbacks.
                        await deliverProgress('narration', narration.text, narrationRoot, streamDriver
                            ? (_cid, content, root) => streamDriver.pushText(content, root)
                            : undefined);
                        // Issue #5394: keep the freshest narration as the running turn's
                        // busy-notice summary. Set AFTER delivery — resolving the reply
                        // root consumes the turn anchor, which clears the per-turn
                        // narration slot for a turn's first output.
                        this.activeTurnNarration = this.summarizeForBusyNotice(narration.text);
                        // Issue #5654: narration is user-visible progress; it resets the
                        // heartbeat silence clock (the heartbeat below stays dormant for
                        // narrating turns).
                        noteUserVisibleProgress();
                    }
                    // Text preceding another tool call is intermediate commentary, not
                    // the terminal answer consumed by structured internal workflows.
                    turnResultText = '';
                    turnResultTruncated = false;
                    toolCallCount++;
                    // Issue #5654: record the turn's tool mix for failure receipts and
                    // probe the narration-silence heartbeat — the only liveness signal
                    // that does not depend on model behavior.
                    const heartbeatToolName = typeof parsed.metadata?.toolName === 'string' && parsed.metadata.toolName
                        ? parsed.metadata.toolName : 'tool';
                    turnToolUsage.set(heartbeatToolName, (turnToolUsage.get(heartbeatToolName) ?? 0) + 1);
                    turnToolsSinceHeartbeat++;
                    // Issue #5719 (T-102): this tool call is now outstanding — the
                    // timer backstop's liveness proof while its result is pending.
                    turnPendingToolResults++;
                    // Issue #5762 (T-120): window-scoped metadata for the heartbeat
                    // brief — whitelisted label fields only, never the raw input.
                    const toolNote = { toolName: heartbeatToolName };
                    const labelled = labelForToolUse(heartbeatToolName, parsed.metadata?.toolInput);
                    if (labelled) {
                        toolNote.label = labelled.label;
                        toolNote.source = labelled.source;
                    }
                    if (windowToolNotes.length >= 12) {
                        windowToolNotes.shift();
                    }
                    windowToolNotes.push(toolNote);
                    windowToolUsage.set(heartbeatToolName, (windowToolUsage.get(heartbeatToolName) ?? 0) + 1);
                    pendingToolNote = toolNote;
                    pendingToolStartedAtMs = Date.now();
                    await maybeSendProgressHeartbeat();
                    const now = Date.now();
                    const sinceLastTool = lastToolCallMs ? now - lastToolCallMs : undefined;
                    lastToolCallMs = now;
                    this.logger.info({ chatId, toolCallCount, sinceLastToolMs: sinceLastTool, elapsedMs: now - startTime }, 'Tool call received');
                }
                this.logger.debug({ chatId, messageCount, type: parsed.type }, 'SDK message received');
                // Issue #5719 (T-102): the wait this tool call started has ended —
                // settle the outstanding count that authorizes timer heartbeats.
                if (parsed.type === 'tool_result') {
                    turnPendingToolResults = Math.max(0, turnPendingToolResults - 1);
                    // Issue #5762 (T-120): nothing is awaited once the last call settles.
                    if (turnPendingToolResults === 0) {
                        pendingToolNote = undefined;
                    }
                }
                // A backend-confirmed interruption is a control outcome. Reuse the
                // explicit-stop settlement path, before result text or success/retry
                // accounting can turn partial output into a completed task.
                if (parsed.type === 'result' && parsed.terminatedReason === 'interrupted') {
                    backendInterrupted = true;
                    this.stoppedQueryGenerations.add(myGeneration);
                    if (this.sessionGeneration === myGeneration) {
                        this.queryHandle?.close();
                    }
                    break;
                }
                // Issue #5713 (review round 2): a provider's run-capacity wait marker
                // (content-free status + metadata.queueWait facts) renders through the
                // unified busy-input receipt — the ONE construction point for every
                // busy/interjection notice. Harness modules report facts only; a
                // backend that gains a run governor joins this same display contract
                // instead of adding its own wording. `queued` already excludes this
                // input (its row has not joined the waiter list yet). Delivery goes
                // through the #5719 accounting wrapper like every progress notice.
                if (parsed.type === 'status') {
                    const wait = parsed.metadata?.queueWait;
                    if (wait) {
                        this.logger.info({ chatId, queueWait: wait }, 'Backend run-capacity wait; unified busy-input receipt follows');
                        void deliverProgress('queued-input', this.buildBusyInputReceipt('queued-capacity', wait.queued), resolveReplyThreadRoot());
                    }
                }
                // Send message content to callback
                // Issue #3641: In topic group threads, filter intermediate messages
                // (tool_use, tool_result, tool_progress) to reduce noise.
                // Issue #3809: Forward intermediate messages to debug group.
                // #5505: a provider-declared terminal failure settles once through the
                // unexpected-turn notice carrying its diagnostic; its bare text is not
                // also delivered as chat progress (that was the duplicate first notice).
                const declaredStreamFailure = parsed.type === 'error' && parsed.metadata?.error !== undefined;
                if (parsed.content && !declaredStreamFailure && parsed.terminatedReason !== 'turn_failed' && parsed.terminatedReason !== 'stall') {
                    // 瞬态进度占位("🤔 Thinking..." / "🔄 Compacting…")同样
                    // 属于内部进度,不能当用户消息发。SDK 每个请求都发一次 requesting,
                    // 群聊没有流式卡片(见下方 streamDriver 仅在 p2p 构建),每步都会单蹦
                    // 一条 —— 一个多步任务足以把群刷屏。诊断仍可经 debug 群 / 日志获取,
                    // 语义型 status(如 "Please sign in again.")不设该标记,照常
                    // 投递。
                    const isIntermediateMessage = parsed.type === 'tool_use' ||
                        parsed.type === 'tool_result' ||
                        parsed.type === 'tool_progress' ||
                        parsed.metadata?.transientStatus === true;
                    // #4774: tool traces are internal for every harness and chat type.
                    // Preserve debug forwarding and accounting without publishing raw
                    // commands/results as ordinary user-facing progress.
                    // Issue #3809: Forward intermediate process messages to debug group.
                    // This surfaces tool_use/tool_result/tool_progress events that are
                    // normally hidden from the user, giving visibility into agent internals.
                    // Fire-and-forget: non-blocking, errors are logged but not awaited.
                    if (isIntermediateMessage) {
                        const debugGroup = getDebugGroupService().getDebugGroup();
                        if (debugGroup && debugGroup.chatId !== chatId) {
                            const prefix = `[${parsed.type}]`;
                            const debugContent = `${prefix} ${parsed.content}`;
                            this.callbacks.sendMessage(debugGroup.chatId, debugContent).catch((err) => {
                                this.logger.debug({ err, debugChatId: debugGroup.chatId, type: parsed.type }, 'Failed to forward debug message');
                            });
                        }
                    }
                    if (isIntermediateMessage) {
                        this.logger.debug({ chatId, messageCount, type: parsed.type, provider: this.sdkProvider.name }, 'Filtered tool trace from user chat');
                    }
                    else if (parsed.terminatedReason !== 'evicted') {
                        const threadRoot = resolveReplyThreadRoot();
                        // Capture as a local so the marker check stays type-safe after the
                        // awaited sendMessage (which defeats parsed.content narrowing).
                        const visibleContent = parsed.content;
                        // Issue #4399: route assistant text through the streaming driver
                        // (PATCHes one in-place card) when the channel supports streaming;
                        // everything else (result markers, system notices, tool output in
                        // non-topic chats) still uses sendMessage. The driver degrades to
                        // sendMessage itself if streaming is declined/broken, so this never
                        // changes whether the reply is delivered — only whether it streams.
                        // (type === 'text' is exclusively assistant reply text — status /
                        // thinking messages are type 'status', tool events are tool_use/….)
                        const isAssistantReplyText = parsed.type === 'text' && !parsed.metadata?.systemSubtype;
                        // 2026-09-08: proxy mid-stream 中断恢复正文自带 MIDSTREAM_MARKER。识别后:
                        // (a) 只把 marker 之前的真实正文投给用户 —— marker+英文提示是跨层识别用的
                        //     机器标记,不下发;
                        // (b) 置 sawMidstreamInterrupt,供 turn 收尾决策(自动续跑 / ❌);
                        // (c) 本 turn 的「✅ Complete」假成功摘要在同层整条吞掉 —— turn 并未完成。
                        // marker 是 proxy 补发的独立 text 块,随 assistant 正文原样到达、不横跨两条
                        // 消息,故单条 content.includes 判定稳定。
                        let toDeliver = visibleContent;
                        if (visibleContent.includes(MIDSTREAM_MARKER)) {
                            sawMidstreamInterrupt = true;
                            const markerIdx = visibleContent.indexOf(MIDSTREAM_MARKER);
                            toDeliver = visibleContent.slice(0, markerIdx).trim();
                        }
                        const suppressFakeComplete = visibleContent.startsWith('✅ Complete') && sawMidstreamInterrupt;
                        if (suppressFakeComplete) {
                            toDeliver = '';
                            this.logger.info({ chatId, messageCount }, 'Mid-stream interruption: suppressing fake ✅ Complete summary ' +
                                '(turn did not complete; auto-continue or ❌ follows)');
                        }
                        if (parsed.type === 'result' && visibleContent.startsWith('✅ Complete')) {
                            toDeliver = '';
                        }
                        // Preserve terminal text for structured results independently of
                        // the channel's delivery timing; commentary is excluded.
                        if (this.callbacks.onTurnResult && isAssistantReplyText && toDeliver && parsed.metadata?.phase !== 'commentary') {
                            const nextText = turnResultText + toDeliver;
                            turnResultTruncated ||= nextText.length > 65_536;
                            turnResultText = nextText.slice(0, 65_536);
                        }
                        let delivered = false;
                        const bufferAssistant = bufferAssistantText && isAssistantReplyText;
                        if (toDeliver) {
                            if (bufferAssistant) {
                                pendingAssistantChunks.push(toDeliver);
                                if (parsed.metadata?.phase === 'final_answer') {
                                    await flushPendingAssistant();
                                }
                            }
                            else if (streamDriver && isAssistantReplyText) {
                                delivered = await streamDriver.pushText(toDeliver, threadRoot);
                            }
                            else {
                                // Issue #4626: route through the isolation wrapper — a channel
                                // failure here must degrade delivery, never kill the loop. (The
                                // streaming driver above already swallows its own fallback
                                // failures; this path had no such protection.)
                                delivered = await this.deliverUserVisible(chatId, toDeliver, threadRoot, isAssistantReplyText ? (id) => { finalDeliveryId = id; } : undefined);
                            }
                            if (isAssistantReplyText && !bufferAssistant && !delivered) {
                                finalDeliveryId = undefined;
                                turnDeliveryFailed = true;
                            }
                        }
                        // Preserve attempted-output accounting for empty-turn recovery;
                        // delivery failures independently prevent a completion reaction.
                        if (toDeliver && !bufferAssistant && !visibleContent.startsWith('✅ Complete')) {
                            userVisibleOutputCount++;
                        }
                    }
                }
                // Check for completion
                if (parsed.type === 'result') {
                    this.joinConsumedInputs(parsed.metadata?.consumedInputIds, currentTurnMessageId);
                    const inputDeliveryFailure = parsed.metadata?.inputDeliveryFailure;
                    // #5526: when the native turn completed, a failed question-card
                    // delivery is a LOCAL interaction failure — the turn's terminal
                    // state and its already-delivered artifacts stand. This covers both
                    // the provider's success-tagged metadata and legacy turn_failed
                    // results that carry nativeCompleted (older providers).
                    const inputDeliveryLocalFailure = inputDeliveryFailure?.nativeCompleted === true;
                    // A completed native reply is not truncated merely because a local
                    // input card failed. Keep execution and interaction distinct.
                    await flushPendingAssistant(inputDeliveryFailure?.nativeCompleted
                        ? Boolean(parsed.upstreamApiError || sawMidstreamInterrupt)
                        : Boolean(parsed.terminatedReason || parsed.upstreamApiError || turnHadError || sawMidstreamInterrupt));
                    if (streamDriver && !(await streamDriver.finish(resolveReplyThreadRoot()))) {
                        turnDeliveryFailed = true;
                        finalDeliveryId = undefined;
                        this.logger.error({ chatId, turnMessageId: currentTurnMessageId, ...this.activeLifecycleContext }, 'Streaming terminal delivery failed after fallback');
                    }
                    if (inputDeliveryLocalFailure) {
                        // Exactly one notice: the turn completed and its delivered outputs
                        // remain valid; only the question never reached the user. The
                        // structured context (failureClass input-delivery-failed + reason)
                        // keeps the cause — e.g. a missing reply anchor on a push-initialized
                        // conversation (#5430) — traceable via /feedback and the diagnostic ID.
                        this.restartManager.recordFailure(chatId, 'input-delivery');
                        const failure = failureContext(this.activeLifecycleContext, resolveReplyThreadRoot(), 'input-delivery-failed', parsed.terminationDetail || inputDeliveryFailure?.reason || 'Async question was not delivered', parsed.sessionId ?? this.queryHandle?.sessionId);
                        const delivered = await this.deliverUserVisible(chatId, `⚠️ 本轮异步提问未能确认送达，交互尚未完成。模型已结束本轮执行，本轮已送达的产出仍然有效；如仍需回答，请直接在本会话发消息，系统不会自动重放原任务。\n${this.formatFailureDiagnostic(failure)}`, resolveReplyThreadRoot());
                        this.logger.warn({ ...failure, event: 'agent_input_delivery_failure', interactionStatus: 'delivery_failed',
                            nativeCompleted: true, reason: inputDeliveryFailure?.reason ?? parsed.terminationDetail, user_visible: delivered }, 'Async input card delivery failed; native turn completed, terminal state preserved (#5526)');
                    }
                    // A provider can emit an empty synthetic result after a failed process.
                    // Handle this before the normal success/empty-turn accounting so it
                    // always has a user-visible terminal outcome.
                    if (parsed.terminatedReason === 'turn_failed' && !inputDeliveryLocalFailure) {
                        // Issue #5452: an output-cap failure (max_output_tokens) after
                        // in-turn progress is NOT a service/credential problem — the
                        // generic "check model service, credentials, timeout" advice is
                        // wrong for it. Swap in a receipt that separates what already
                        // happened (tool calls, possibly a swollen unfinished last step)
                        // from the missing final answer, and points at same-session
                        // continuation without auto-replay. Bounded telemetry only: the
                        // provider guarantees kind/status/length, never tool text.
                        const outputLimit = parsed.metadata?.outputLimit;
                        this.restartManager.recordFailure(chatId, outputLimit ? 'output-limit' : inputDeliveryFailure ? 'input-delivery' : 'turn_failed');
                        const failureDetail = parsed.terminationDetail || parsed.content || 'Provider turn failed';
                        // Issue #5409: a connectivity-class failure (routing discovery,
                        // socket errors, dead egress) is environmental — hint at the
                        // network path instead of model service/credentials, and mark it
                        // so the empty-turn replay below does not burn itself against
                        // the same dead window seconds later.
                        turnFailedWithConnectivityIssue = !outputLimit && isEgressConnectivityFailure(failureDetail);
                        const failure = failureContext(this.activeLifecycleContext, resolveReplyThreadRoot(), outputLimit ? 'provider-output-limit' : inputDeliveryFailure ? 'input-delivery-failed' : 'provider-turn-failed', failureDetail, parsed.sessionId ?? this.queryHandle?.sessionId);
                        const lastTool = outputLimit?.lastTool;
                        const outputLimitReceipt = outputLimit
                            ? `❌ 本轮 ${failure.provider} 因模型输出生成上限（max_output_tokens）中断，最终回复没有生成。\n` +
                                `本轮已执行 ${toolCallCount} 次工具调用${lastTool
                                    ? `，失败前最后的工具项为 ${lastTool.kind}${lastTool.status ? `（状态 ${lastTool.status}）` : ''}${lastTool.inputLength ? `，输入约 ${lastTool.inputLength} 字符` : ''}`
                                    : ''}。这些操作已经发生，系统不会自动重放；此前的产物尚未经过最终验证，最后一步也可能未执行成功——请先核对本轮已执行的修改与产物。\n` +
                                '确认后直接在本会话发消息继续即可（沿用原会话上下文，无需重发整个任务）。'
                            : inputDeliveryFailure
                                ? `⚠️ 本轮异步提问未能确认送达，交互尚未完成。${inputDeliveryFailure.nativeCompleted ? '模型已结束本轮执行。' : '本轮执行尚未确认完成。'}` +
                                    '请查看已发送的内容，并核对已有操作和产物；系统不会自动重放原任务。'
                                : `❌ 本轮 ${failure.provider} 执行失败。${turnFailedWithConnectivityIssue
                                    ? '请先核对已执行的操作；该失败特征指向出口网络（代理、DNS 或海外连通性），可先检查本机/路由器的代理与外网连通性，恢复后重试。'
                                    : '请先核对已执行的操作，再检查模型服务、凭据和超时配置。'}`;
                        const delivered = await this.deliverUserVisible(chatId, 
                        // Issue #5654: the non-output-limit failure branches carry the
                        // side-effect receipt (the output-limit branch already itemizes
                        // its tool activity above). #4914: a model-class failure adds
                        // the native config entry inline — the moment the user actually
                        // wants to switch models.
                        `${outputLimitReceipt}${outputLimit ? '' : formatSideEffectReceipt()}${this.agentConfigHint(chatId, failureDetail)}\n${this.formatFailureDiagnostic(failure)}`, resolveReplyThreadRoot());
                        this.logger.error({ ...failure, event: 'agent_turn_failure', user_visible: delivered,
                            ...(inputDeliveryFailure ? { interactionStatus: 'delivery_failed', nativeCompleted: inputDeliveryFailure.nativeCompleted } : {}),
                        }, 'Provider turn failed');
                    }
                    // Provider watchdog/process loss is a terminal failure, including
                    // when the provider supplies no notice. Keep its message/diagnostic
                    // association in both the native reply and the scheduled-task error.
                    if (parsed.terminatedReason === 'stall') {
                        this.stalledTerminated = true;
                        const lifecycleContext = this.activeLifecycleContext;
                        const failure = failureContext(lifecycleContext, resolveReplyThreadRoot(), 'provider-stall', parsed.terminationDetail ?? 'Provider stall watchdog terminated the turn', parsed.sessionId ?? this.queryHandle?.sessionId);
                        const providerNotice = sanitizeDiagnosticText(parsed.content?.trim() || `⚠️ ${this.sdkProvider.name} 响应已中断，结果可能不完整。`);
                        const delivered = await this.deliverUserVisible(chatId, 
                        // Issue #5654: a stalled turn keeps its side-effect receipt.
                        `${providerNotice}${formatSideEffectReceipt()}\n请先核对已经执行的操作，再决定是否继续；系统没有自动重放工具。\n${this.formatFailureDiagnostic(failure)}`, resolveReplyThreadRoot());
                        if (!turnHasTerminal) {
                            this.logger.warn({ ...failure, messageCount, terminationDetail: failure.detail,
                                event: 'agent_turn', state: 'failed', user_visible: delivered }, 'Provider stall: watchdog terminated the stream; recording failure, resolving turn');
                        }
                        turnHasTerminal = true;
                        this.restartManager.recordFailure(chatId, 'stall');
                        this.isProcessingMessage = false;
                        const stallError = Object.assign(new Error(sanitizeDiagnosticText(parsed.terminationDetail ?? 'Provider stall watchdog terminated the turn')), lifecycleContext, { backend: this.agentBackend, provider: this.sdkProvider.name, diagnosticId });
                        stallError.name = 'ProviderStallError';
                        this.resolveTurn(currentTurnMessageId, stallError);
                        await this.callbacks.onTurnResult?.({ success: false, text: turnResultText, truncated: turnResultTruncated });
                        if (this.callbacks.onDone) {
                            const threadRoot = resolveReplyThreadRoot();
                            await this.callbacks.onDone(chatId, threadRoot);
                        }
                        if (this.onceMode) {
                            this.isSessionActive = false;
                            this.channel?.close();
                            this.taskCompletionReject?.(stallError);
                            this.clearTaskCompletion();
                        }
                        continue;
                    }
                    // Issue #4442 (part 3): provider exhausted the in-request retries on
                    // an empty stream (200-OK-zero-content) and synthesized a terminal
                    // result. Same interception shape as the provider-stall branch above: the
                    // generic content-send block already delivered the ❌ notice
                    // (parsed.content carries EMPTY_STREAM_TERMINATE_NOTICE), so here we
                    // only do control flow — record failure (chronic empty streams trip
                    // the circuit), resolve the turn, and skip the normal recordSuccess
                    // path. The session is NOT torn down here: the ChatAgent-level
                    // one-shot empty-turn reset+replay (#4391) and the session-reset
                    // advice in the ⚠️ #4258 notice remain the recovery levers above
                    // this provider-level retry.
                    if (parsed.terminatedReason === 'empty-stream') {
                        this.emptyStreamTerminated = true;
                        this.logger.warn({ chatId, messageCount }, 'Empty stream: turn terminated by provider after in-request retries exhausted ' +
                            '(Issue #4442); recording failure, resolving turn');
                        this.restartManager.recordFailure(chatId, 'empty-stream');
                        this.isProcessingMessage = false;
                        this.resolveTurn(currentTurnMessageId);
                        if (this.callbacks.onDone) {
                            const threadRoot = resolveReplyThreadRoot();
                            await this.callbacks.onDone(chatId, threadRoot);
                        }
                        if (this.onceMode) {
                            this.isSessionActive = false;
                            this.channel?.close();
                            this.taskCompletionResolve?.();
                            this.clearTaskCompletion();
                        }
                        continue;
                    }
                    if (parsed.terminatedReason === 'evicted') {
                        // Issue #4634 (S7 review): LRU eviction is GOVERNANCE, not an
                        // error — finish the turn cleanly and DO NOT auto-restart:
                        // re-registering the same sessionKey while still at cap would
                        // evict the next victim and cascade evictions into the circuit
                        // breaker. The evicted chat lazily re-registers on its next
                        // message and resumes its saved provider session.
                        this.logger.info({ chatId, messageCount }, 'SDK session evicted (concurrency cap) — ending stream without auto-restart (Issue #4634)');
                        evictedTerminated = true;
                        this.isSessionActive = false;
                        this.isProcessingMessage = false;
                        this.activeTurnMessageId = undefined;
                        this.deferredLiveInputs.clear();
                        this.resolveTurn(currentTurnMessageId);
                        if (this.callbacks.onDone) {
                            const threadRoot = this.conversationOrchestrator.getThreadRoot(chatId);
                            await this.callbacks.onDone(chatId, threadRoot);
                        }
                        if (this.onceMode && this.sessionGeneration === myGeneration) {
                            this.channel?.close();
                            this.taskCompletionResolve?.();
                            this.clearTaskCompletion();
                        }
                        break;
                    }
                    // Issue #3003: Log timing summary on completion
                    const completionMs = Date.now() - startTime;
                    this.logger.info({
                        chatId,
                        content: parsed.content,
                        completionMs,
                        ttftMs: firstMessageMs ? firstMessageMs - startTime : undefined,
                        toolCallCount,
                        messageCount,
                        // Issue #4320: surface why the turn ended (end_turn / max_tokens / tool_use / ...).
                        stopReason: parsed.metadata?.stopReason,
                        // Issue #4320 (part 2): turn-level observability — round-trips and
                        // end-to-end / API-only duration, so a premature end_turn (few
                        // round-trips, low duration_api_ms) is diagnosable at a glance.
                        numTurns: parsed.metadata?.numTurns,
                        durationMs: parsed.metadata?.durationMs,
                        durationApiMs: parsed.metadata?.durationApiMs,
                    }, 'Result received, turn complete');
                    // Issue #3706: Warn when turn completes with zero tool calls and Agent Teams enabled.
                    // This pattern indicates the model may not support tool_use blocks properly.
                    if (toolCallCount === 0 && this.isAgentTeamsEnabled()) {
                        this.logger.warn({
                            chatId,
                            messageCount,
                            completionMs,
                            model: this.model,
                            provider: this.apiProtocol,
                        }, 'Turn completed with 0 tool calls while Agent Teams is enabled. ' +
                            'If team workers are stuck in idle loops, the model may not support ' +
                            'tool_use blocks (common with non-Anthropic models via ' +
                            'Anthropic-compatible API). See Issue #3706.');
                    }
                    // Issue #4194: detect empty turns — SDK returned a result with no
                    // user-visible output and no tool calls, so the bot appears to ignore
                    // the user while the turn is marked successful.
                    // Issue #4258 (part 1): notify the user instead of silently reporting
                    // only ✅ Complete — the smallest safe corrective action endorsed by
                    // #4258.
                    // Issue #4258 (part 2 / ③): mark the empty turn as failed rather than
                    // successful (see the recordSuccess/recordFailure branch below).
                    // Reset/retry (②) is still a larger follow-up that needs session-
                    // lifecycle design. See issues #4194 / #4258.
                    // Capture the verdict before the per-turn counters are reset further
                    // down, so the success-vs-failure decision can branch on it.
                    const isEmptyTurn = userVisibleOutputCount === 0 && toolCallCount === 0 && !inputDeliveryFailure;
                    // Issue #4322: provider tags a success result with upstreamApiError when
                    // the captured stderr shows the SDK gave up on an upstream API error
                    // (overloaded_error / 5xx) but still emitted subtype=success. Such a turn
                    // produced no reliable work product, so it must be reported as failed,
                    // not masked as ✅ Complete.
                    const upstreamApiError = parsed.upstreamApiError === true;
                    // Tools may already have changed external state. A missing reply is
                    // a terminal failure, never an empty-turn reset/replay opportunity.
                    // An acknowledged input card is itself a visible delivery.
                    const missingToolReply = toolCallCount > 0 && userVisibleOutputCount === 0 &&
                        !this.didDeliverUserVisibleThisTurn && !parsed.terminatedReason &&
                        !upstreamApiError && !sawMidstreamInterrupt && !turnHadError && !turnDeliveryFailed;
                    let missingToolReplyError;
                    if (missingToolReply) {
                        missingToolReplyError = new Error('Provider ended after tools with no user-visible reply');
                        missingToolReplyError.name = 'ProviderMissingReplyError';
                        const context = currentTurnLifecycleContext;
                        const delivered = await this.deliverUserVisible(chatId, `❌ 本轮工具调用后未收到最终回复，结果可能不完整。消息 ID: ${context?.sourceMessageId ?? currentTurnMessageId}。诊断 ID: ${diagnosticId}。请先核对已执行的操作，再决定是否继续；系统不会自动重放工具。`, resolveReplyThreadRoot());
                        if (!turnHasTerminal) {
                            this.logger.warn({ event: 'agent_turn', state: 'failed', ...context, diagnosticId,
                                failureCause: 'missing_tool_reply', toolCallCount, user_visible: delivered,
                            }, 'Terminal outcome for tool-only turn with no visible reply (#5288)');
                        }
                    }
                    // Issue #4391 (#4194 follow-up ②): on a real-user empty turn, decide
                    // whether to consume this chat's single reset+replay attempt. The
                    // policy returns false for synthetic IDs (sched-*/push_* — not valid
                    // reply roots, #4259) and for chats that already used their one
                    // retry (bounded to 1, cannot loop). When retrying, the ⚠️ notice
                    // below is suppressed — we are actively recovering, not giving up
                    // (no double-notify, design §4.5). The turn is still counted by
                    // recordFailure('empty-turn') below so the restartManager circuit
                    // keeps accounting chronic empty turns. A turn whose emptiness comes
                    // from an upstream API error (#4322) is not retried here — that is
                    // transient upstream trouble, not a corrupted session, and already
                    // has its own ❌ notice + failure accounting.
                    const turnMessage = this.lastTurnMessage;
                    // 2026-09-08: mid-stream 中断 turn(带 MIDSTREAM_MARKER)不归 empty-turn 管 ——
                    // 若它同时「零可见输出」会被误当成空会话 self-heal(会话健康,是上游截断),且会与
                    // 下面 mid-stream 的续跑/❌ 双触发。这里排开,交给下方专门分支。
                    const willRetryEmptyTurn = isEmptyTurn &&
                        !parsed.automaticReplayBlocked && !inputDeliveryFailure &&
                        !this.turnsWithLiveInput.has(currentTurnMessageId ?? '') &&
                        !upstreamApiError &&
                        !sawMidstreamInterrupt &&
                        !turnFailedWithConnectivityIssue &&
                        !!turnMessage &&
                        this.emptyTurnRetryPolicy.canRetry(chatId, turnMessage.messageId, true);
                    if (willRetryEmptyTurn) {
                        this.emptyTurnRetryPolicy.markRetried(chatId);
                    }
                    // Issue #4322 edge case: when a turn is empty BECAUSE of an upstream
                    // API error, the more specific ❌ upstream notice below (with the
                    // upstream request_id and the correct "transient overload — retry
                    // shortly" diagnosis) takes precedence. Skip the generic ⚠️ empty-turn
                    // notice here, whose "session may be invalid, try resetting" advice is
                    // wrong for a transient upstream overload and would otherwise
                    // double-notify. The upstream warn/notice still fires below.
                    // Issue #4391: also suppressed when the turn is being retried — the
                    // reset+replay below IS the "try again"; telling the user to resend
                    // would be wrong (and noisy) while recovery is already in flight.
                    // Issue #5409: a connectivity-class provider failure already got
                    // its ❌ notice with the egress hint. The generic ⚠️ advice below
                    // ("session may be invalid, try resetting") is wrong for a dead
                    // egress and would double-notify.
                    if (turnFailedWithConnectivityIssue && isEmptyTurn) {
                        this.logger.warn({ chatId, messageId: currentTurnMessageId, diagnosticId }, 'Empty turn follows a connectivity-class provider failure (#5409): ' +
                            'empty-turn replay and generic empty-turn notice skipped — egress is likely down');
                    }
                    if (isEmptyTurn && !inputDeliveryFailure && !upstreamApiError && !sawMidstreamInterrupt && !willRetryEmptyTurn && !turnFailedWithConnectivityIssue) {
                        this.logger.warn({
                            chatId,
                            messageCount,
                            toolCallCount,
                            userVisibleOutputCount,
                            model: this.model,
                            provider: this.apiProtocol,
                        }, 'Empty turn completed with no user-visible output and no tool calls (Issue #4194). ' +
                            'Turn was marked successful but the user saw no reply; consider session reset.');
                        // Issue #4747: this is the terminal user-visible outcome for an
                        // empty turn. Await the same isolated delivery wrapper used by
                        // normal output so a rejected notification is recorded and
                        // cannot be mistaken for successful delivery.
                        const emptyTurnThreadRoot = resolveReplyThreadRoot();
                        await this.deliverUserVisible(chatId, parsed.automaticReplayBlocked
                            ? '⚠️ 本轮未产生任何可见输出，执行状态尚未确认。系统不会自动重放原输入；请先核对已有操作和结果，再决定是否继续。'
                            : '⚠️ 本轮未产生任何可见输出，会话可能已失效。请重新发送消息触发重试；若持续无响应，请尝试重置会话。', emptyTurnThreadRoot);
                    }
                    // Issue #4391 (#4194 follow-up ②): schedule the deferred reset+replay
                    // for a real-user empty turn that was granted its single retry. This
                    // is the self-heal: the empty turn's root cause is typically a stale
                    // / corrupted persistent session, so the replay runs against a FRESH
                    // session, not the broken one (that is what distinguishes this from
                    // #4314's in-place transient replay).
                    //
                    // Timing: processIterator is still unwinding this turn's result
                    // (resolveTurn / onDone run below), and resetting the session right
                    // here would close the very channel this iterator is consuming
                    // mid-loop. So the replay is deferred via setTimeout(0): after this
                    // iteration ends, the loop parks on the channel generator's wait,
                    // and only then does the scheduled callback tear the session down
                    // (endEmptyTurnSession) and re-invoke processMessage with the
                    // ORIGINAL params. processMessage sees !isSessionActive and calls
                    // startAgentLoop() — a fresh SDK query with a fresh channel — so the
                    // replay never re-enters this iterator. v1 replayed only the single
                    // message (no fresh history re-injection, design §4.1 — the replay
                    // still carried the session-start persistedHistoryContext snapshot);
                    // the deferred callback now also re-stashes recent chat history so
                    // the replayed message — the fresh session's first — carries a FRESH
                    // context snapshot (the §6 history re-injection follow-up, see the
                    // callback body).
                    //
                    // Seq guard: if a NEWER message arrives before the timer fires (the
                    // user resend, or anything else), the replay is dropped — it must
                    // never clobber or run behind fresher input.
                    if (willRetryEmptyTurn && turnMessage) {
                        const replaySeq = this.messageSeq;
                        const replayParams = turnMessage;
                        this.logger.warn({ chatId, messageId: turnMessage.messageId, replaySeq }, 'Empty turn on a real-user message (Issue #4391): scheduling one-shot ' +
                            'session reset + replay of the original input');
                        setTimeout(() => {
                            // Async for the §6 history re-injection await below (the await
                            // yields to the event loop; guards are re-checked after it).
                            (async () => {
                                // Issue #4391 (part 2 review): the disposed check is
                                // ChatAgent's own `disposed` flag, NOT `!this.initialized` —
                                // BaseAgent.initialized has no production path setting it
                                // true, so that reading was always true in production (only
                                // test mocks force it), silently disabling the replay.
                                if (this.disposed || this.messageSeq !== replaySeq) {
                                    this.logger.info({
                                        chatId,
                                        replaySeq,
                                        currentSeq: this.messageSeq,
                                        disposed: this.disposed,
                                    }, 'Empty-turn replay skipped (agent disposed or a newer message arrived) (Issue #4391)');
                                    return;
                                }
                                // Issue #4391 (§6 history re-injection): re-stash recent chat
                                // history BEFORE the teardown so the replayed message — the
                                // fresh session's first — picks it up via the existing
                                // consume-once first-message path in processMessage(). Without
                                // this the fresh session's first message carries only the
                                // session-start persistedHistoryContext snapshot: turns logged
                                // after that snapshot are lost, exactly while recovering from
                                // a stale session (long-lived chats lose the most). Best-effort:
                                // on failure reloadFirstMessageHistory() logs and returns false,
                                // and the replay proceeds on the stale snapshot (v1 behavior) —
                                // re-injection must never block recovery.
                                const reInjected = await this.historyManager.reloadFirstMessageHistory();
                                // Re-check the guards AFTER the await: the fetch yields the
                                // event loop, so a newer message (or dispose) may have landed
                                // while re-injection was in flight. Without this second check
                                // the teardown below would clobber that fresher input — the
                                // exact hazard the seq guard exists to prevent. If we bail
                                // here, the teardown never ran, so the newer message went into
                                // the still-active OLD session — and it will consume the
                                // re-stashed context on its next processMessage (the consume
                                // runs on every message; the once-semantics come from the
                                // stash being filled once). That is benign — the newer message
                                // gets a fresh history snapshot attached — and the disposed
                                // sub-case is trivially safe (no processMessage can follow).
                                if (this.disposed || this.messageSeq !== replaySeq) {
                                    this.logger.info({
                                        chatId,
                                        replaySeq,
                                        currentSeq: this.messageSeq,
                                        disposed: this.disposed,
                                    }, 'Empty-turn replay skipped after history re-injection ' +
                                        '(agent disposed or a newer message arrived) (Issue #4391)');
                                    return;
                                }
                                // Issue #4391 (§6 review follow-up): processMessage prefers an
                                // incoming chatHistoryContext param over the consume-once
                                // stash. Trigger-mode @mentions — the primary empty-turn
                                // scenario this recovery targets — carry a receive-time
                                // snapshot param, so replaying the original params unchanged
                                // would leave the fresh stash unconsumed (and leaking onto a
                                // later param-less message). When re-injection succeeded,
                                // replay a COPY of the params with the stale param stripped so
                                // the fresh fetch wins. Copy, never mutate: replayParams is
                                // lastTurnMessage by reference. On a failed fetch keep the
                                // param (v1 behavior — the snapshot beats context-less).
                                const effectiveReplayParams = reInjected
                                    ? (() => {
                                        const { chatHistoryContext: _staleSnapshot, ...rest } = replayParams;
                                        return rest;
                                    })()
                                    : replayParams;
                                if (reInjected) {
                                    this.logger.info({ chatId, messageId: replayParams.messageId }, 'Re-injected chat history into empty-turn replay context ' +
                                        '(stale receive-time snapshot param dropped) (Issue #4391)');
                                    // The single snapshot is consumed by the replay. Log paths
                                    // survive independently; no second persisted stash is sent.
                                }
                                // Session-only teardown: close query+channel, keep this agent
                                // (history, restartManager accounting, thread roots) intact.
                                this.endEmptyTurnSession();
                                void this.processMessage(effectiveReplayParams).catch((replayErr) => {
                                    this.logger.error({ err: replayErr, chatId }, 'Empty-turn replay processMessage failed (Issue #4391)');
                                });
                            })().catch((schedErr) => {
                                this.logger.error({ err: schedErr, chatId }, 'Empty-turn replay scheduling callback failed (Issue #4391)');
                            });
                        }, 0);
                    }
                    // Issue #4322: a turn killed by an upstream API error (overloaded_error
                    // / 5xx) is reported honestly instead of masked as ✅ Complete. The SDK
                    // surfaces the failure only to stderr while still emitting a success
                    // result; the provider tagged it (metadata.upstreamApiError). Send a
                    // user-visible ❌ Failed notice — including the upstream request_id from
                    // the stderr tail when available — and record the failure below so the
                    // restart circuit can account for chronic upstream issues. Fire-and-
                    // forget for the same reason as the empty-turn notice above.
                    if (upstreamApiError) {
                        this.logger.warn({
                            chatId,
                            messageCount,
                            toolCallCount,
                            userVisibleOutputCount,
                            model: this.model,
                            provider: this.apiProtocol,
                            stopReason: parsed.metadata?.stopReason,
                            // upstreamApiErrorStderr lives at the top level of `parsed`
                            // (hoisted by convertToLegacyFormat), NOT inside parsed.metadata
                            // (which only carries tool/cost/token/stopReason fields).
                            upstreamApiErrorStderr: parsed.upstreamApiErrorStderr,
                        }, 'Turn ended via upstream API error but SDK emitted subtype=success result (Issue #4322). ' +
                            'Reporting as failed instead of ✅ Complete.');
                        try {
                            const upstreamThreadRoot = resolveReplyThreadRoot();
                            // Surface the upstream request_id from the stderr tail if present,
                            // so the failure is actionable (Issue #4322 direction 3).
                            const stderrTail = (parsed.upstreamApiErrorStderr ?? '').trim();
                            const requestIdMatch = stderrTail.match(/request_id["'\s:=]+([A-Za-z0-9]{16,})/);
                            const requestId = requestIdMatch ? requestIdMatch[1] : undefined;
                            const noticeLines = [
                                '❌ 本轮被上游 API 错误（overloaded_error / 5xx）中断，未正常完成，请稍后重试。',
                            ];
                            // #4914 (T-088): a stderr tail naming the model (not found / no
                            // access / at capacity) adds the native config entry inline.
                            const configHint = this.agentConfigHint(chatId, stderrTail).trim();
                            if (configHint) {
                                noticeLines.push(configHint);
                            }
                            if (requestId) {
                                noticeLines.push(`upstream request_id: ${requestId}`);
                            }
                            await this.deliverUserVisible(chatId, noticeLines.join('\n'), upstreamThreadRoot);
                        }
                        catch (notifyErr) {
                            this.logger.warn({ err: notifyErr, chatId }, 'Failed to send upstream-API-error notice (Issue #4322)');
                        }
                    }
                    // 2026-09-08: proxy mid-stream 中断(mid-stream 静默后 proxy 补的恢复正文带
                    // MIDSTREAM_MARKER)。200 已锁,proxy 只能补「看似成功」的收尾 —— 这里把它识别回
                    // 真实失败:会话健康 → 静默自动续跑一次(deployment 冷却过后再投,见
                    // MIDSTREAM_RETRY_DELAY_MS);不可续(预算耗尽 / once-mode 计划任务 / 会话已关)
                    // → 发 ❌。绝不落 recordSuccess,杜绝「假 ✅ Complete」。stopReason 不判(marker 才
                    // 权威)。与 #4322 upstreamApiError 互斥(那边已发 ❌ + 记 upstream-api-error)。
                    const midstreamInterrupted = sawMidstreamInterrupt && !upstreamApiError;
                    if (midstreamInterrupted) {
                        const willAutoContinue = this.midstreamAutoRetryAvailable &&
                            !this.onceMode &&
                            this.isSessionActive &&
                            !this.disposed;
                        if (willAutoContinue) {
                            this.midstreamAutoRetryAvailable = false;
                            const autoRetryDelayMs = midstreamRetryDelayMs();
                            this.logger.warn({ chatId, messageCount, stopReason: parsed.metadata?.stopReason }, 'Mid-stream interruption: auto-continuing this session once after ' +
                                `${autoRetryDelayMs}ms (bounded; deployment cooldown respected)`);
                            const autoReplaySeq = this.messageSeq;
                            const autoThreadRootId = this.lastTurnMessage?.threadRootId;
                            setTimeout(() => {
                                // 与 #4391 同款 seq+disposed 守卫:期间来了更新的用户消息或已 dispose 则
                                // 丢弃 —— 自动续跑绝不能插到用户新输入后面或复活已关会话。
                                if (this.disposed || this.messageSeq !== autoReplaySeq) {
                                    this.logger.info({ chatId, autoReplaySeq, currentSeq: this.messageSeq }, 'Mid-stream auto-continue dropped (agent disposed or a newer message arrived)');
                                    return;
                                }
                                const nudge = {
                                    chatId,
                                    messageId: `auto-midstream-${Date.now()}`,
                                    payload: '（上一轮上游响应中断，输出不完整。）请继续完成刚才的任务。',
                                    threadRootId: autoThreadRootId,
                                };
                                void this.processMessage(nudge).catch((err) => {
                                    this.logger.error({ err, chatId }, 'Mid-stream auto-continue processMessage failed');
                                });
                            }, autoRetryDelayMs);
                        }
                        else {
                            this.logger.warn({ chatId, messageCount, onceMode: this.onceMode }, 'Mid-stream interruption but cannot auto-continue ' +
                                '(retry budget exhausted / once-mode / session closed): reporting ❌');
                            try {
                                const midstreamThreadRoot = resolveReplyThreadRoot();
                                await this.deliverUserVisible(chatId, '❌ 本轮被上游中断（响应中途停滞），输出不完整，任务可能未完成。请重新发送消息重试。', midstreamThreadRoot);
                            }
                            catch (notifyErr) {
                                this.logger.warn({ err: notifyErr, chatId }, 'Failed to send mid-stream-interruption notice');
                            }
                        }
                    }
                    // Issue #4194: reset per-turn detection counters now that this turn's
                    // checks are done, so the empty-turn warn above can fire on turn 2+.
                    // processIterator runs once per persistent session (startAgentLoop is
                    // only invoked when !isSessionActive); without this reset, toolCallCount
                    // and userVisibleOutputCount accumulate across turns — after turn 1
                    // produces any output/tools the empty-turn check can never be true
                    // again, which is exactly the follow-up-turn scenario #4194 reports.
                    // messageCount / startTime / firstMessageMs stay session-scoped: they
                    // feed isStartupFailure() (packages/core/.../provider.ts) and the
                    // "entire agent loop" timing summary below, both documented as
                    // loop-level metrics — resetting them would misclassify mid-session
                    // transient errors as startup/config failures.
                    toolCallCount = 0;
                    lastToolCallMs = undefined;
                    userVisibleOutputCount = 0;
                    sawMidstreamInterrupt = false;
                    // Issue #4258 (part 2 / ③): an empty turn is a failure symptom, not
                    // a success. recordSuccess would reset the restart failure counter,
                    // so a chronically-broken session (only empty turns) could never
                    // accumulate toward the circuit threshold and would appear
                    // permanently unresponsive (#4194). recordFailure records the
                    // failure and trips the circuit after maxRestarts, but — per its
                    // contract (packages/core/.../restart-manager.ts) — does NOT trigger
                    // an actual restart, so this is bounded and safe. Mirrors the provider
                    // stall handling above (recordFailure('stall')). Reset/retry (②)
                    // remains a larger follow-up needing session-lifecycle design.
                    // Record the most specific failure cause. When a turn is BOTH empty
                    // and tagged upstreamApiError, prefer 'upstream-api-error' so the
                    // recorded reason matches the ❌ notice surfaced above. recordFailure
                    // only logs the label and bumps the failure count — the branch order
                    // does not change circuit behavior (counting is reason-agnostic).
                    if (upstreamApiError) {
                        // Issue #4322: a turn killed by an upstream API error is a failure
                        // symptom, not a success — record it so chronic upstream issues can
                        // trip the restart circuit. Same bounded, non-restarting contract as
                        // empty-turn / stall above. Turn-level retry is #4314's follow-up.
                        this.restartManager.recordFailure(chatId, 'upstream-api-error');
                    }
                    else if (midstreamInterrupted && parsed.terminatedReason !== 'turn_failed') {
                        // 2026-09-08: mid-stream 中断 turn(无论自动续跑与否)一律计入失败 —— 续跑成功
                        // 会由下一 turn 的 recordSuccess 重置电路计数;中断本身不重置。与 #4322 同款
                        // bounded、non-restarting 契约。
                        this.restartManager.recordFailure(chatId, 'midstream-interrupt');
                    }
                    else if (missingToolReply) {
                        this.restartManager.recordFailure(chatId, 'missing-tool-reply');
                    }
                    else if (isEmptyTurn && parsed.terminatedReason !== 'turn_failed') {
                        this.restartManager.recordFailure(chatId, 'empty-turn');
                    }
                    else if (parsed.terminatedReason !== 'turn_failed' && !inputDeliveryLocalFailure) {
                        // Record success to reset restart state
                        this.restartManager.recordSuccess(chatId);
                        // Issue #4391: a non-empty turn means the session is healthy —
                        // re-arm the empty-turn retry for this chat (both when the retried
                        // replay succeeded and when an ordinary turn just produced output).
                        this.emptyTurnRetryPolicy.reset(chatId);
                        // 2026-09-08: 真成功 = 健康间隙复位 → 重新武装 mid-stream 自动续跑预算
                        // (语义「每个健康间隙续一次」)。
                        this.midstreamAutoRetryAvailable = true;
                    }
                    const { addReaction } = this.callbacks;
                    if (!isEmptyTurn && !upstreamApiError && !midstreamInterrupted &&
                        !parsed.terminatedReason && !turnHadError && !turnDeliveryFailed &&
                        finalDeliveryId && addReaction) {
                        const messageId = finalDeliveryId;
                        finalDeliveryId = undefined;
                        const outcome = await addCompletionReaction(() => addReaction(messageId, REACTIONS.COMPLETE), () => this.sessionGeneration === myGeneration && !this.abortController?.signal.aborted);
                        this.logger.debug({ chatId, messageId, outcome }, 'Completion reaction outcome');
                    }
                    // Native background output can finish after its input already settled.
                    // Keep delivery/callbacks, but only a newly adopted input gets a terminal.
                    if (!turnHasTerminal && !missingToolReply) {
                        this.logger.info({
                            event: 'agent_turn', state: parsed.terminatedReason === 'turn_failed' && !inputDeliveryLocalFailure ? 'failed' : 'completed',
                            chatId, user_visible: this.didDeliverUserVisibleThisTurn,
                            circuitState: this.sendCircuitOpen ? 'open' : 'closed', ...this.activeLifecycleContext,
                            ...(parsed.terminatedReason === 'turn_failed' && !inputDeliveryLocalFailure ? { diagnosticId } : {}),
                            ...(inputDeliveryLocalFailure ? { interactionStatus: 'delivery_failed', nativeCompleted: true } : {}),
                        }, 'agent_turn');
                    }
                    turnHasTerminal = true;
                    // Issue #3985: Mark as not processing after receiving result.
                    // The agent is now idle between turns — blocking tasks can execute.
                    this.isProcessingMessage = false;
                    // Issue #4063: Resolve per-turn completion promise (works in persistent mode).
                    // #5526: a locally failed question card does not fail the turn —
                    // turnError stays undefined so the native completion stands.
                    const turnError = parsed.terminatedReason === 'turn_failed' && !inputDeliveryLocalFailure
                        ? Object.assign(new Error(sanitizeDiagnosticText(parsed.terminationDetail || parsed.content || 'Provider turn failed')), this.activeLifecycleContext, { name: 'ProviderTurnFailedError', backend: this.agentBackend, provider: this.sdkProvider.name, diagnosticId })
                        : missingToolReplyError;
                    this.resolveTurn(currentTurnMessageId, turnError);
                    const turnSucceeded = !isEmptyTurn && !missingToolReply && !upstreamApiError && !midstreamInterrupted &&
                        (!parsed.terminatedReason || inputDeliveryLocalFailure) && !turnHadError && !turnDeliveryFailed && !turnResultTruncated;
                    if (this.callbacks.onTurnResult) {
                        await this.callbacks.onTurnResult({
                            success: turnSucceeded,
                            text: turnResultText,
                            truncated: turnResultTruncated,
                        });
                    }
                    if (this.sessionGeneration === myGeneration && this.callbacks.onDone) {
                        const threadRoot = resolveReplyThreadRoot();
                        await this.callbacks.onDone(chatId, threadRoot);
                    }
                    // Issue #4587 (part 1, review fix): turn boundary — re-arm the FIFO
                    // consumption so the NEXT queued message's anchor (possibly another
                    // thread's, pushed while this turn was draining) is adopted at the
                    // next turn's first event. currentTurnAnchor keeps this turn's value
                    // for the tail paths below (onDone above already ran; error paths
                    // after a result are not expected but read the frozen value).
                    turnAnchorConsumed = false;
                    if (this.sessionGeneration === myGeneration) {
                        turnResultText = '';
                        turnResultTruncated = false;
                        this.activeTurnMessageId = undefined;
                        this.deferredLiveInputs.clear();
                        // Turn boundary: events after this point belong to a later turn,
                        // so a terminal task_notification here outranks any snapshot the
                        // settled turn observed (#5330 same-turn bookend scoping).
                        this.turnSequence++;
                        const backgroundError = this.backgroundContinuationPending && !turnSucceeded
                            ? turnError ?? new Error('Native background continuation did not complete successfully') : undefined;
                        if (this.backgroundTaskIds.size === 0) {
                            this.backgroundContinuationPending = false;
                        }
                        this.notifyWorkSettlement(backgroundError);
                    }
                    // Issue #3124: In once-mode, close channel after result to end the iterator.
                    // This enables blocking one-shot execution via processMessage + taskComplete.
                    if (this.onceMode) {
                        this.logger.info({ chatId }, 'Once-mode: closing channel after result');
                        this.isSessionActive = false;
                        this.channel?.close();
                        if (turnError) {
                            this.taskCompletionReject?.(turnError);
                        }
                        else {
                            this.taskCompletionResolve?.();
                        }
                        this.clearTaskCompletion();
                    }
                }
            }
        }
        catch (error) {
            if (!this.stoppedQueryGenerations.has(myGeneration)) {
                iteratorError = error;
                const elapsedMs = Date.now() - startTime; // Issue #2920: 计算耗时
                // Issue #3003: Log detailed timing on iterator error
                this.logger.error({
                    diagnosticId,
                    ...((!turnHasTerminal ? currentTurnLifecycleContext : undefined) ?? this.pendingLifecycleContexts[0]),
                    chatId,
                    messageCount,
                    elapsedMs,
                    ttftMs: firstMessageMs ? firstMessageMs - startTime : undefined,
                    toolCallCount,
                    errorMessage: sanitizeDiagnosticText(iteratorError.message),
                    errorStack: iteratorError.stack ? sanitizeDiagnosticText(iteratorError.stack) : undefined,
                    errorName: iteratorError.constructor.name,
                    errorCause: iteratorError.cause === undefined ? undefined : sanitizeDiagnosticText(iteratorError.cause instanceof Error ? iteratorError.cause.message : String(iteratorError.cause)),
                }, 'Iterator error');
                // Issue #2920: 检测启动阶段失败
                // 启动失败的特征：没有收到任何 SDK 消息且耗时很短。
                // 根因通常是配置错误（MCP 配置无效、API Key 过期等），
                // 重试无法解决，直接向用户展示具体错误。
                const classification = tagErrorCategory(iteratorError);
                if (isStartupFailure(messageCount, elapsedMs) && !classification.transient && classification.category !== 'UNKNOWN') {
                    const rawStderr = getErrorStderr(iteratorError);
                    const stderr = rawStderr ? sanitizeDiagnosticText(rawStderr) : undefined;
                    this.logger.error({
                        chatId,
                        messageCount,
                        elapsedMs,
                        stderr,
                        diagnosticId,
                    }, 'Startup failure detected — skipping retry/circuit-breaker');
                    await finishUnexpectedTurns(iteratorError, classification.category);
                    return; // 直接返回，不进入重启逻辑
                }
                await finishUnexpectedTurns(iteratorError);
            }
        }
        finally {
            // Issue #5719 (T-102): the timer backstop dies with this iterator.
            clearInterval(progressHeartbeatTimer);
            // Preserve unconfirmed output as partial only for this live generation.
            // Stop/reset/dispose must not publish a stale buffered reply.
            if (this.sessionGeneration === myGeneration && !this.disposed &&
                !this.abortController?.signal.aborted && !this.stoppedQueryGenerations.has(myGeneration)) {
                await flushPendingAssistant(true);
            }
            // Issue #4399 (#4208 P2-b): finalize the in-place streaming card on every
            // turn-exit path (normal result, stall, abort, iterator error). No-op
            // when streaming never started or the channel doesn't stream — the
            // driver's finish() is idempotent and only acts in the streaming state.
            if (streamDriver) {
                const finishThreadRoot = currentTurnAnchor === null ? undefined : currentTurnAnchor ?? this.conversationOrchestrator.getThreadRoot(chatId);
                const terminalDelivered = await streamDriver.finish(finishThreadRoot);
                if (!terminalDelivered) {
                    this.logger.error({ chatId, turnMessageId: currentTurnMessageId, ...this.activeLifecycleContext }, 'Streaming terminal delivery failed after fallback');
                }
            }
            if (this.sessionGeneration === myGeneration) {
                this.finishBackgroundIndicator();
                this.notifyWorkSettlement(iteratorError ?? (this.hasPendingWork
                    ? new Error('Agent query ended before work settled') : undefined), true);
            }
        }
        // A user stop or backend interruption is terminal, not an unknown failure.
        // Keep the generation check so late teardown cannot finish a replacement
        // session's REST request or turn-completion promises.
        if (this.stoppedQueryGenerations.delete(myGeneration)) {
            const stopReason = this.stopReasons.get(myGeneration);
            this.stopReasons.delete(myGeneration);
            const interruptedByServiceRestart = this.serviceRestartInterruptedGenerations.delete(myGeneration);
            if (this.sessionGeneration === myGeneration) {
                const threadRoot = resolveReplyThreadRoot();
                // Snapshot before rejecting waiters or awaiting the notice: a new
                // input may replace the active context while delivery is pending.
                // Settled inputs (including a completed turn with background work)
                // already have a terminal and must not be recorded again.
                const interruptedContexts = new Map([this.activeLifecycleContext, ...this.pendingLifecycleContexts]
                    .filter((context) => !!context && this.turnCompletions.get(context.sourceMessageId)?.settled === false)
                    .map(context => [context.sourceMessageId, context]));
                const error = new Error(stopReason ? `Agent turn stopped by activity policy: ${stopReason}`
                    : backendInterrupted ? 'Agent turn interrupted by backend' : 'Agent turn cancelled by stop');
                this.rejectTurn(error);
                this.taskCompletionReject?.(error);
                this.clearTaskCompletion();
                // Release the stopped session before notification can yield. Explicit
                // follow-ups must start a new query, not enter the closed old channel.
                this.channel?.close();
                this.isSessionActive = false;
                this.isProcessingMessage = false;
                this.activeTurnMessageId = undefined;
                this.deferredLiveInputs.clear();
                if (!interruptedByServiceRestart) {
                    const delivered = await this.deliverUserVisible(chatId, stopReason ?? '⏹️ 本轮已停止。', threadRoot);
                    for (const context of interruptedContexts.values()) {
                        this.logger.warn({
                            ...context, diagnosticId, event: 'agent_turn', state: 'interrupted',
                            interruptionCause: stopReason ? 'activity_policy' : backendInterrupted ? 'backend_interrupted' : 'user_stop',
                            stopReason, errorMessage: error.message,
                            user_visible: delivered && context.sourceMessageId === currentTurnMessageId,
                        }, 'Terminal outcome for stopped request');
                    }
                }
                if (this.sessionGeneration !== myGeneration) {
                    return;
                }
                await this.callbacks.onDone?.(chatId, threadRoot);
            }
            return;
        }
        if (evictedTerminated) {
            // LRU eviction is a terminal governance outcome, not an unexpected
            // provider failure. Release only this generation's now-finished query;
            // a new user message may already have started a replacement session from
            // the saved provider session while onDone/stream finalization was pending.
            if (this.sessionGeneration === myGeneration) {
                this.queryHandle?.close();
                this.queryHandle = undefined;
                this.channel?.close();
                this.channel = undefined;
                this.isSessionActive = false;
                this.isProcessingMessage = false;
                this.activeTurnMessageId = undefined;
                this.deferredLiveInputs.clear();
            }
            this.logger.info({ chatId, messageCount, myGeneration, currentGeneration: this.sessionGeneration }, 'SDK session eviction ended cleanly; suppressing reconnect and automatic restart (Issue #5015)');
            return;
        }
        // Check if this was an explicit close (reset cleared the session)
        const wasExplicitClose = !this.isSessionActive && !unexpectedTerminated;
        // Provider watchdog terminated the stream (#3706, #5283).
        // isSessionActive is still true here (we didn't flip it), so wasExplicitClose
        // is false — intercept BEFORE the "unexpected end" warn + auto-restart path
        // (a restart would immediately re-stall). Flip isSessionActive=false so the
        // next user message starts a fresh turn, while preserving conversation context.
        if (this.stalledTerminated) {
            this.stalledTerminated = false;
            this.isSessionActive = false;
            this.isProcessingMessage = false;
            this.logger.info({ chatId, messageCount, backend: this.agentBackend, provider: this.sdkProvider.name }, 'Provider stall: terminated turn ended; suppressing auto-restart, context preserved');
            return;
        }
        // Issue #4442 (part 3): the provider's synthetic empty-stream result ended
        // the turn — same interception as the stall path above. recordFailure was
        // already recorded in the result branch; an auto-restart here would just
        // re-run the turn without a user prompt. Flip isSessionActive so the next
        // user message starts a fresh turn, context preserved.
        if (this.emptyStreamTerminated) {
            this.emptyStreamTerminated = false;
            this.isSessionActive = false;
            this.isProcessingMessage = false;
            this.logger.info({ chatId, messageCount }, 'Empty stream: terminated turn ended; suppressing auto-restart, context preserved (Issue #4442)');
            return;
        }
        // Issue #4391 (part 2 review): this invocation's session was torn down by
        // the empty-turn reset+replay. Timing: endEmptyTurnSession() closes this
        // iterator's query+channel, then the same timer callback synchronously
        // runs the replay's processMessage → startAgentLoop(), which re-sets
        // isSessionActive=true — BEFORE this parked iterator wakes from the close.
        // So the wasExplicitClose read above races and can be false even though
        // the teardown was deliberate; falling through would misroute this exit
        // into the unexpected-end / auto-restart path (false ⚠️ reconnect or 🚫
        // circuit-breaker notice per empty turn, plus clobbering the replay's
        // fresh session). Detect it structurally — the generation bumped past
        // myGeneration — and exit silently, the same interception shape as the
        // Provider-stall stalledTerminated path above. Touch no session state: the
        // replay's loop already owns it (isSessionActive, isProcessingMessage,
        // queryHandle, channel).
        if (this.sessionGeneration !== myGeneration && !wasExplicitClose) {
            this.logger.info({ chatId, messageCount, myGeneration, currentGeneration: this.sessionGeneration }, 'Empty-turn reset+replay: superseded session iterator ended; suppressing unexpected-end path (Issue #4391)');
            return;
        }
        // #5505: an error-only stream that ends normally settles with its real
        // provider failure — the timing summary, terminal settlement and restart
        // decision below must all see it. The generic iterator-ended fallback
        // stays reserved for endings with neither an error nor a result.
        if (!iteratorError && streamTerminalError) {
            iteratorError = streamTerminalError;
        }
        // Issue #3003: Log timing summary for the entire agent loop
        if (!wasExplicitClose) {
            const loopElapsedMs = Date.now() - startTime;
            this.logger.warn({
                chatId,
                loopElapsedMs,
                messageCount,
                ttftMs: firstMessageMs ? firstMessageMs - startTime : undefined,
                toolCallCount,
                hadError: !!iteratorError,
            }, 'Agent loop ended unexpectedly — timing summary');
        }
        if (wasExplicitClose) {
            this.logger.info({ chatId }, 'Agent loop completed (explicit close)');
            return;
        }
        // #5505: `!iteratorError` used to double as "not settled yet", but the
        // promotion above can now set it for a normally-ended stream; settle when
        // no settlement has run yet (unexpectedTerminated guards the thrown path,
        // which settles inside its own catch).
        if (!unexpectedTerminated && this.hasPendingWork) {
            await finishUnexpectedTurns(iteratorError ?? new Error('Agent iterator ended without a terminal result'));
        }
        if (this.sessionGeneration !== myGeneration) {
            return;
        }
        // Iterator ended without explicit close - this is unexpected
        this.isSessionActive = false;
        this.isProcessingMessage = false;
        // A disposed owner must not reconnect after asynchronous failure delivery.
        if (this.disposed) {
            return;
        }
        // Issue #3124: In once-mode, resolve completion and skip restart logic.
        // The channel was closed by the result handler or an error occurred.
        if (this.onceMode) {
            this.taskCompletionResolve?.();
            this.clearTaskCompletion();
            return;
        }
        // Iterator ended without explicit close - determine error message for restart logic
        const errorMessage = sanitizeDiagnosticText(iteratorError?.message ?? 'Unknown error');
        // Classify the restart-triggering error before touching RestartManager.
        // Persistent configuration, validation, and permission errors already have
        // a user-visible diagnostic from the iterator catch above. They are a
        // terminal outcome for this session: a retry cannot repair them and must
        // neither consume restart state nor turn that diagnostic into a misleading
        // circuit-breaker or reconnect message.
        // Classify once via tagErrorCategory (returns {category, transient} from a
        // single pass + tags the error for downstream L1/L2 layers) rather than
        // calling classifyError() + isTransient() separately, which would classify
        // twice. Logged at `warn` to match the sibling timing-summary log above.
        if (iteratorError) {
            const { category, transient } = tagErrorCategory(iteratorError);
            this.logger.warn({
                chatId,
                diagnosticId,
                errorCategory: category,
                transient,
                errorMessage,
            }, 'Agent loop ended unexpectedly; classified error for restart decision (Issue #4192 L0)');
            // Keep the bounded recovery contract for opaque and operational
            // categories with ambiguous retry semantics. Only errors whose category
            // is explicitly a user-correctable, persistent failure are terminal.
            const terminalRuntimeCategory = category === 'CONFIGURATION' ||
                category === 'VALIDATION' ||
                category === 'PERMISSION';
            if (!transient && terminalRuntimeCategory) {
                this.logger.info({ chatId, errorCategory: category, errorMessage }, 'Non-transient runtime error: terminating session without restart (Issue #4989)');
                return;
            }
        }
        // Issue #4314 (L2): pass the original (L0-tagged) error so RestartManager
        // reads the authoritative transient verdict from the tag instead of
        // re-classifying the bare message string (which loses the constructor name).
        const decision = this.restartManager.shouldRestart(chatId, errorMessage, iteratorError);
        if (!decision.allowed) {
            // Circuit breaker opened - notify user and stop
            this.logger.error({ chatId, diagnosticId, ...interruptedLifecycleContext, reason: decision.reason, restartCount: decision.restartCount }, decision.reason === 'replay_unsafe' ? 'Automatic replay blocked by provider policy' : 'Restart blocked by circuit breaker');
            // Notify user that circuit breaker opened
            {
                const threadRoot = resolveReplyThreadRoot();
                const blockMessage = decision.reason === 'replay_unsafe'
                    ? `🚫 执行结果尚未确认，已停止自动重放。请先核对已有操作和结果，再决定是否继续。诊断 ID: ${diagnosticId}`
                    : decision.reason === 'non_transient'
                        ? `🚫 会话已暂停。请检查配置与权限，修复后发送 /reset。诊断 ID: ${diagnosticId}`
                        : `🚫 自动恢复次数已用完，会话已暂停。请核对上次操作后发送 /reset。诊断 ID: ${diagnosticId}`;
                // Issue #4626: isolated delivery — a failing channel here must not
                // throw processIterator into the outer "Agent loop error" handler.
                if (interruptedTurnCount === 0) {
                    await this.deliverUserVisible(chatId, blockMessage, threadRoot);
                }
            }
            return;
        }
        // Restart allowed - apply backoff
        this.logger.warn({ chatId, diagnosticId, ...interruptedLifecycleContext, error: errorMessage, restartCount: decision.restartCount, waitMs: decision.waitMs }, 'Agent loop ended unexpectedly, attempting restart with backoff');
        // Wait for backoff period
        if (decision.waitMs && decision.waitMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, decision.waitMs));
        }
        // A reset/stop/new request during backoff owns the replacement session.
        if (this.disposed || this.sessionGeneration !== myGeneration || this.isSessionActive || this.stoppedQueryGenerations.has(myGeneration)) {
            return;
        }
        const threadRoot = resolveReplyThreadRoot();
        const restartMessage = `⚠️ 会话正在重新连接，后续消息可继续处理。上次请求不会自动重放。诊断 ID: ${diagnosticId}`;
        // Issue #4626: isolated delivery (same rationale as the notices above).
        if (interruptedTurnCount === 0) {
            await this.deliverUserVisible(chatId, restartMessage, threadRoot);
        }
        // Restart the agent loop to preserve context for future messages
        if (this.disposed || this.sessionGeneration !== myGeneration || this.isSessionActive || this.stoppedQueryGenerations.has(myGeneration)) {
            return;
        }
        void this.startAgentLoop();
        this.logger.info({ chatId, diagnosticId }, 'Agent loop restarted');
    }
    /**
     * Issue #4391 (#4194 follow-up ②): session-only teardown for the empty-turn
     * reset+replay. Closes the current query + channel and marks the session
     * inactive so the NEXT processMessage() starts a fresh SDK session — the
     * replay runs against a clean session instead of the corrupted one.
     *
     * Deliberately narrower than `reset()`: history context, the restartManager
     * accounting and the thread root survive, and
     * the still-running processIterator is NOT aborted (its channel closes, so
     * its generator drains and the iterator ends as a superseded session —
     * intercepted via the sessionGeneration check in processIterator, because
     * the replay's startAgentLoop() re-sets isSessionActive=true before the
     * parked iterator wakes, so the wasExplicitClose read alone would race;
     * same interception shape as the provider-stall path, `stalledTerminated`).
     * startAgentLoop() rebuilds everything it needs on the replay.
     */
    endEmptyTurnSession() {
        const chatId = this.boundChatId;
        this.logger.info({ chatId }, 'Ending session for empty-turn reset+replay (Issue #4391)');
        // Mark inactive BEFORE closing so the iterator end is read as an explicit
        // close (wasExplicitClose), not an unexpected loop end that would trigger
        // the auto-restart path below.
        this.isSessionActive = false;
        this.isProcessingMessage = false;
        if (this.queryHandle) {
            this.queryHandle.close();
            this.queryHandle = undefined;
        }
        if (this.channel) {
            this.channel.close();
            this.channel = undefined;
        }
    }
    /**
     * Reset the agent session (ChatAgent interface).
     *
     * Clears conversation history and state for this ChatAgent's bound chatId.
     * By default, does NOT reload history context after reset, giving a clean session.
     *
     * @param chatId - Optional chat ID (must match bound chatId if provided)
     * @param keepContext - If true, reloads history context after reset (default: false, uses config)
     */
    reset(chatId, keepContext) {
        // Issue #644: If chatId is provided, it must match bound chatId
        if (chatId && chatId !== this.boundChatId) {
            this.logger.warn({ boundChatId: this.boundChatId, requestedChatId: chatId }, 'Reset called for different chatId, ignoring');
            return;
        }
        this.logger.info({ chatId: this.boundChatId, keepContext }, 'Resetting ChatAgent session');
        // Issue #2926: Abort the running agent loop first so processIterator
        // breaks out of its for-await loop immediately, rather than continuing
        // to process buffered SDK messages.
        if (this.abortController) {
            this.abortController.abort();
            this.abortController = null;
        }
        // Mark session as inactive BEFORE closing to signal explicit close
        this.isSessionActive = false;
        this.isProcessingMessage = false;
        this.clearBackgroundWork(new Error('Agent reset before work settled'));
        this.activityThreadRootId = undefined;
        // Close channel and query
        if (this.channel) {
            this.channel.close();
            this.channel = undefined;
        }
        if (this.queryHandle) {
            this.queryHandle.close();
            this.queryHandle = undefined;
        }
        // Issue #4644: forget provider-side session state as well. Stream
        // teardown alone cannot cover it: a backend can stash an EVICTED
        // chat's thread anchor (so its next message resumes the conversation),
        // and eviction teardown deliberately keeps that stash — so a /reset while
        // the chat has no live stream (the eviction drain window, or after the
        // pool already disposed the agent) would otherwise resurrect the
        // conversation the user reset away. Providers without this optional
        // capability stay untouched.
        this.sdkProvider.forgetSession?.(this.sdkSessionKey);
        // Clear conversation context
        this.conversationOrchestrator.deleteThreadRoot(this.boundChatId);
        // Reset restart state
        this.restartManager.reset(this.boundChatId);
        // Clear persisted & first-message history context (Issue #955, #1230)
        this.historyManager.reset();
        // Issue #3124: Clear once-mode and task completion state
        this.onceMode = false;
        this.stalledTerminated = false; // Issue #3706: clear stall flag
        this.emptyStreamTerminated = false; // Issue #4442: clear empty-stream flag
        // Issue #4391 (part 2 review): a reset also supersedes any still-draining
        // iterator from the previous session (defense-in-depth alongside the
        // isSessionActive=false set above, which already reads as explicit close).
        this.sessionGeneration++;
        this.clearTaskCompletion();
        // Issue #4587 (part 1, review fix): drop pending turn anchors too — the
        // aborted iterator's finally block may still emit its error notice, and it
        // must not reply into a pre-reset thread; queued messages are gone with
        // the session.
        this.pendingTurnAnchors = [];
        this.pendingTurnMessageIds = [];
        this.pendingLifecycleContexts = [];
        // Issue #4063: Clear per-turn completion state
        this.rejectTurn(new Error('Agent reset'));
        // Issue #1213: Reload history only if explicitly requested via keepContext
        if (keepContext) {
            this.logger.info({ chatId: this.boundChatId }, 'Reloading history context after reset');
            this.historyManager.loadPersistedHistory().catch((err) => {
                this.logger.error({ err, chatId: this.boundChatId }, 'Failed to reload history after reset');
                // Issue #1357: Notify user that context preservation failed
                this.callbacks
                    .sendMessage(this.boundChatId, '⚠️ 重置后加载历史记录失败，当前会话无历史上下文。')
                    .catch(() => { });
            });
        }
    }
    /**
     * Get the number of active sessions (always 0 or 1 for bound ChatAgent).
     */
    getActiveSessionCount() {
        return this.isSessionActive ? 1 : 0;
    }
    /**
     * Check if this ChatAgent has an active session.
     */
    hasActiveSession() {
        return this.isSessionActive;
    }
    /**
     * Stop the current query without resetting the session.
     * Issue #1349: /stop command
     *
     * Unlike reset(), this only interrupts the current streaming response
     * while preserving the session state and conversation context.
     * The user can continue the conversation after stopping.
     *
     * @param chatId - Optional chat ID (must match bound chatId if provided)
     * @param reason - Activity-policy notice delivered through the original turn's channel
     * @returns true if a query was stopped, false if no active query
     */
    stop(chatId, reason) {
        // Issue #644: If chatId is provided, it must match bound chatId
        if (chatId && chatId !== this.boundChatId) {
            this.logger.warn({ boundChatId: this.boundChatId, requestedChatId: chatId }, 'Stop called for different chatId, ignoring');
            return false;
        }
        // Check if there's an active query to stop
        if (!this.queryHandle) {
            this.logger.debug({ chatId: this.boundChatId }, 'No active query to stop');
            return false;
        }
        this.logger.info({ chatId: this.boundChatId }, 'Stopping current query');
        this.stoppedQueryGenerations.add(this.sessionGeneration);
        if (reason) {
            this.stopReasons.set(this.sessionGeneration, reason);
        }
        // Issue #2926: Abort the running iterator so processIterator breaks
        // immediately instead of continuing to process buffered messages.
        if (this.abortController) {
            this.abortController.abort();
            // Note: A new AbortController will be created when the agent loop
            // restarts (via processIterator → startAgentLoop).
        }
        // Issue #3378: Close the current query (not cancel) to remove the exit listener
        // registered by ProcessTransport. cancel() only stops iteration but leaves
        // the exit listener registered, causing leaks when the agent loop restarts
        // (which creates a new ProcessTransport with a new exit listener).
        if (this.channel) {
            this.logger.info({ chatId: this.boundChatId }, 'stop: closing channel');
            this.channel.close();
            this.channel = undefined;
        }
        this.queryHandle.close();
        this.queryHandle = undefined;
        this.clearBackgroundWork(new Error('Agent stopped before work settled'));
        // Note: We do NOT set isSessionActive to false here.
        // processIterator settles the cancelled turn and ends this native query.
        // The next user message starts a fresh query through startAgentLoop().
        return true;
    }
    /** Persist, notify, and stop a turn that outlived the service drain window. */
    async interruptForServiceRestart(noticeTimeoutMs = 2_000) {
        if (!this.hasPendingWork) {
            return;
        }
        this.restartInterruptionInProgress = true;
        const generation = this.sessionGeneration;
        let interrupted = [];
        try {
            interrupted = this.turnRecovery?.interruptSession(this.sdkSessionKey) ?? [];
        }
        catch (error) {
            this.logger.error({ err: error, chatId: this.boundChatId, sessionKey: this.sdkSessionKey }, 'Could not persist service-restart interruption state (Issue #5273)');
        }
        for (const turn of interrupted) {
            this.logger.warn({
                event: 'agent_turn',
                state: turn.state,
                interruptionCause: turn.interruptionCause,
                user_visible: false,
                chatId: turn.chatId,
                sessionKey: turn.sessionKey,
                traceId: turn.traceId,
                runId: turn.runId,
                sourceMessageId: turn.sourceMessageId,
            }, 'Agent turn interrupted by service restart after bounded drain (Issue #5273)');
        }
        // Mark before closing the iterator so its terminal path suppresses the
        // ordinary /stop notice and preserves this distinct restart outcome.
        this.serviceClosing = true;
        this.serviceRestartInterruptedGenerations.add(generation);
        const error = new Error('Agent turn interrupted by service restart');
        this.rejectTurn(error);
        this.taskCompletionReject?.(error);
        this.clearTaskCompletion();
        this.stoppedQueryGenerations.add(generation);
        // These inputs are no longer eligible to run in this process. Their
        // durable journal entries carry the IDs into startup reconciliation.
        this.pendingTurnAnchors = [];
        this.pendingTurnMessageIds = [];
        this.pendingLifecycleContexts = [];
        this.abortController?.abort();
        try {
            this.channel?.close();
        }
        catch (error) {
            this.logger.warn({ err: error, chatId: this.boundChatId }, 'Could not close channel during service restart');
        }
        this.channel = undefined;
        try {
            this.queryHandle?.close();
        }
        catch (error) {
            this.logger.warn({ err: error, chatId: this.boundChatId }, 'Could not close query during service restart');
        }
        this.queryHandle = undefined;
        if (this.turnRecovery) {
            await this.reconcilePendingServiceRestartNotices(noticeTimeoutMs);
        }
    }
    /** Apply an instruction to the currently executing native turn after backend acknowledgement. */
    canSteer() {
        return this.isBusy && !!this.activeTurnMessageId &&
            typeof this.queryHandle?.steer === 'function';
    }
    async steer(prompt) {
        const handle = this.queryHandle;
        const turnMessageId = this.activeTurnMessageId;
        if (!handle || !this.isBusy || !turnMessageId) {
            return { ok: false, error: 'No active turn to steer. The instruction was not queued.' };
        }
        if (typeof handle.steer !== 'function') {
            return {
                ok: false,
                error: handle.inputDelivery === 'streaming'
                    ? 'This session accepts ordinary messages through its live input stream. Send the instruction as a normal message; running tools continue.'
                    : 'Immediate steer is unsupported by this backend. The instruction was not queued.',
            };
        }
        const generation = this.sessionGeneration;
        try {
            const acknowledgement = await handle.steer(prompt);
            if (this.queryHandle !== handle ||
                this.sessionGeneration !== generation ||
                this.activeTurnMessageId !== turnMessageId ||
                !this.isBusy) {
                return { ok: false, error: 'The active turn changed before steer was acknowledged.' };
            }
            return { ok: true, turnId: acknowledgement.turnId };
        }
        catch (error) {
            return {
                ok: false,
                error: `Steer was rejected by the active backend: ${error instanceof Error ? error.message : String(error)}`,
            };
        }
    }
    /**
     * Dispose of resources held by this agent.
     *
     * Implements Disposable interface (Issue #328).
     */
    dispose() {
        // Issue #4391 (part 2 review): mark disposed synchronously first, so a
        // replay timer firing mid-dispose (or right after) sees the flag.
        this.disposed = true;
        // Issue #5470: stop the pending half-open recovery probe timer.
        this.clearSendCircuitRecoveryTimer();
        this.clearBackgroundWork(new Error('Agent disposed before work settled'));
        // Issue #3745: Synchronously close queryHandle and channel to prevent
        // exit listener leaks. The previous fire-and-forget pattern (dispose →
        // shutdown() without await) meant shutdown()'s `await Promise.resolve()`
        // deferred the close() calls to the next microtask. If a new agent was
        // created immediately after dispose() (e.g., scheduled task via InputMessageRouter),
        // the old exit listener was still registered when the new snapshot was
        // taken, making the cleanup blind to it.
        if (this.queryHandle) {
            this.queryHandle.close();
            this.queryHandle = undefined;
        }
        if (this.channel) {
            this.channel.close();
            this.channel = undefined;
        }
        // Issue #4063: Reject per-turn completion on dispose (agent eviction during turn)
        this.rejectTurn(new Error('Agent disposed'));
        // Fire-and-forget the rest of shutdown (abort, clear state, etc.)
        this.shutdown().catch((err) => {
            this.logger.error({ err }, 'Error during dispose shutdown');
        });
        // Call super.dispose() to mark as disposed
        super.dispose();
    }
    /**
     * Cleanup resources on shutdown.
     */
    async shutdown() {
        this.logger.info({ chatId: this.boundChatId }, 'Shutting down ChatAgent');
        // Mark session as inactive
        this.isSessionActive = false;
        this.isProcessingMessage = false;
        this.clearBackgroundWork(new Error('Agent shut down before work settled'));
        // Issue #2926: Abort any running agent loop
        if (this.abortController) {
            this.abortController.abort();
            this.abortController = null;
        }
        // Close channel and query (may already be closed by dispose() — that's fine,
        // close() is idempotent since queryHandle/channel are set to undefined first)
        if (this.channel) {
            this.channel.close();
            this.channel = undefined;
        }
        if (this.queryHandle) {
            this.queryHandle.close();
            this.queryHandle = undefined;
        }
        // Clear conversation context
        this.conversationOrchestrator.clearAll();
        // Clear restart states
        this.restartManager.clearAll();
        this.logger.info({ chatId: this.boundChatId }, 'ChatAgent shutdown complete');
        // Yield to satisfy require-await lint rule; shutdown is intentionally synchronous
        // to ensure immediate cleanup (Issue #3745).
        await Promise.resolve();
    }
}

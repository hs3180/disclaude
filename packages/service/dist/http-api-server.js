import { isPrivateWorkflowRequest } from './channels/feishu/private-workflows.js';
import { AgentTaskEntryError } from './agents/agent-task-entry.js';
import { isTaskQuestionAskRequest, TaskQuestionRequestError } from './goals/task-question-rest.js';
/**
 * HTTP API Server for disclaude service.
 *
 * Provides a lightweight HTTP server for external tools (CLI, scripts) to
 * interact with disclaude service through the Channel API boundary.
 *
 * Phase 2 of Issue #3857: disclaude service HTTP API.
 *
 * Endpoints:
 * - `GET /api/status` — Basic health/status check
 * - `GET /api/health/detailed` — Process and opt-in dependency diagnostics
 * - `GET /api/ping` — Liveness probe (`{ pong: true }`); REST parity with REST API `ping` (#4279)
 * - `GET /api/temp-chats` — List tracked temporary chats (REST parity with REST API listTempChats; #4279)
 * - `POST /api/push` — Push message to agent (equivalent to push_to_agent)
 * - `POST /api/upload-file` — Upload a local file to a chat by filePath (REST parity with REST API uploadFile; #4279)
 * - `GET /api/pending-deliveries` — List a channel's generated-but-refused attachments with their delivery status (#5788)
 * - `POST /api/send-message` — Send a text message to a chat (REST parity with REST API sendMessage; #4279)
 * - `POST /api/send-card` — Send a Feishu card to a chat (REST parity with REST API sendCard; #4279)
 * - `POST /api/send-interactive` — Send an interactive card (buttons) to a chat (REST parity with REST API sendInteractive; #4279)
 * - `POST /api/upload-image` — Upload a local image by filePath, returns image_key for card embedding (REST parity with REST API uploadImage; #4279)
 * - `POST /api/mark-chat-responded` — Mark a temp chat as responded (REST parity with REST API markChatResponded; #4281)
 * - `POST /api/self-sent/:messageId` — Register a just-sent user-identity message id so its echo is filtered (#5504)
 *
 * Authentication:
 * - When `apiToken` is configured, non-GET routes require `Authorization: Bearer <token>`
 * - GET routes remain unauthenticated for health checks
 *
 * @module service/http-api-server
 */
import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { AppError, createLogger } from "../../core/dist/index.js";
import { SERVICE_VERSION } from './version.js';
import { channelError } from './channel-error.js';
const logger = createLogger('HttpApiServer');
/** Issue #5549: agent task entry error code → HTTP status. `rejected` is the owner's
 * refusal (Project/permission gone, duplicate operation) — a request the current state
 * cannot satisfy; `closing` is the service draining, so retryable later. */
const AGENT_TASK_ERROR_STATUS = {
    'invalid-request': 400,
    'project-unavailable': 400,
    'directory-unavailable': 400,
    'directory-outside-project': 400,
    rejected: 400,
    'no-verified-turn': 403,
    'not-found': 404,
    closing: 503,
};
/** Issue #5549: the `{chatId, id[, wait]}` body for result/stop. Like `start`, these
 * endpoints accept no identity field: an unknown key is refused, not ignored. */
function agentTaskTarget(body, allowWait) {
    const allowed = allowWait ? new Set(['chatId', 'id', 'wait']) : new Set(['chatId', 'id']);
    const extra = Object.keys(body).filter(key => !allowed.has(key));
    if (extra.length) {
        return { error: `Agent task request must not carry ${extra.join(', ')}: identity is supplied by the service` };
    }
    if (typeof body.chatId !== 'string' || !body.chatId.trim()) {
        return { error: 'chatId is required' };
    }
    if (typeof body.id !== 'string' || !body.id.trim()) {
        return { error: 'id is required' };
    }
    if (body.wait !== undefined && (typeof body.wait !== 'number' || !Number.isFinite(body.wait) || body.wait < 0)) {
        return { error: 'wait must be a non-negative number of seconds' };
    }
    return { chatId: body.chatId, id: body.id, ...(body.wait === undefined ? {} : { wait: body.wait }) };
}
/**
 * Issue #5630: how long a remembered same-key upload success is replayed to
 * retries (covers a retry window well beyond the client's chain-aware upload
 * deadline). Provisional value.
 */
const UPLOAD_FILE_IDEMPOTENCY_TTL_MS = 10 * 60_000;
/** Issue #5630: bound on remembered upload outcomes (insertion-order eviction). */
const UPLOAD_FILE_IDEMPOTENCY_MAX_ENTRIES = 128;
/** True when the remembered/joined request matches the incoming one exactly. */
const sameUploadRequest = (a, b) => a.chatId === b.chatId && a.filePath === b.filePath && a.threadId === b.threadId;
/**
 * HTTP API Server — lightweight HTTP interface for disclaude service.
 *
 * Uses Node.js built-in `http` module (no external dependencies).
 * Supports simple pattern-based routing with named parameters.
 *
 * @example
 * ```typescript
 * const server = new HttpApiServer({ port: 19200 });
 * server.start();
 * // GET http://localhost:19200/api/status → { status: "ok", ... }
 * ```
 */
export class HttpApiServer {
    config;
    routes = [];
    server = null;
    startTime = 0;
    instanceId;
    pushHandler;
    /** Issue #4913: creation-time runtime profile validation/binding. */
    runtimeProfileDeclarer;
    uploadFileHandler;
    /** Issue #5630: in-flight uploads keyed by idempotencyKey (same-key retries join one delivery). */
    uploadFileInFlight = new Map();
    /** Issue #5630: recently-succeeded uploads keyed by idempotencyKey (replayed, never re-sent). */
    uploadFileMemo = new Map();
    sendMessageHandler;
    sendCardHandler;
    privateWorkflowHandler;
    setPrivateWorkflowHandler(handler) {
        this.privateWorkflowHandler = handler;
    }
    /** Issue #5549: the standalone subtask entry (CLI `agent_task_*` + built-in skill). */
    agentTaskEntry;
    setAgentTaskEntry(entry) {
        this.agentTaskEntry = entry;
    }
    /** #5591 G1: task question ask entry (binds to a live Goal turn host-side). */
    taskQuestionHandler;
    setTaskQuestionHandler(handlers) {
        this.taskQuestionHandler = handlers;
    }
    sendInteractiveHandler;
    listTempChatsHandler;
    /** Issue #5603: structured read-only chat history provider. */
    historyQueryHandler;
    /** Issue #5763: read-only occurrence ledger lookup (`GET /api/schedule/occurrences`). */
    occurrenceQueryHandler;
    /** T-089 rework (#5197): research doc comment watch session controller. */
    researchWatchController;
    uploadImageHandler;
    markChatRespondedHandler;
    selfSentRegistrar;
    deliveryHealthProvider;
    feishuConnectionHealthProvider;
    setFeishuConnectionHealthProvider(provider) {
        this.feishuConnectionHealthProvider = provider;
    }
    wechatRegistrationHealthProvider;
    browserIpcStatusProvider;
    channelCapabilitiesProvider;
    /** Issue #5788 ②: backs GET /api/pending-deliveries. */
    pendingDeliveriesProvider;
    setChannelCapabilitiesProvider(provider) {
        this.channelCapabilitiesProvider = provider;
    }
    /** Set the reader for GET /api/pending-deliveries (Issue #5788 ②). */
    setPendingDeliveriesProvider(provider) {
        this.pendingDeliveriesProvider = provider;
    }
    /** Connected SSE clients for topic notifications (Issue #4031) */
    sseClients = new Set();
    /** Heartbeat interval timer for SSE keepalive */
    sseHeartbeat = null;
    constructor(config) {
        this.config = { host: 'localhost', ...config };
        this.setupRoutes();
    }
    /**
     * Set the node identifier for status responses.
     */
    setInstanceId(instanceId) {
        this.instanceId = instanceId;
    }
    /** Supply channel delivery counters without making health checks send a message. */
    setDeliveryHealthProvider(provider) {
        this.deliveryHealthProvider = provider;
    }
    setWeChatRegistrationHealthProvider(provider) {
        this.wechatRegistrationHealthProvider = provider;
    }
    /** Supply local browser IPC lifecycle state without probing another service. */
    setBrowserIpcStatusProvider(provider) {
        this.browserIpcStatusProvider = provider;
    }
    /**
     * Return the address actually assigned by Node after the server starts.
     *
     * A configured port of 0 asks the OS for a free port; callers must use this
     * value instead of the requested port when handing the REST endpoint to a
     * managed client.
     */
    getAddress() {
        const address = this.server?.address();
        if (!address || typeof address === 'string') {
            return undefined;
        }
        return { host: address.address, port: address.port };
    }
    /**
     * Set the push handler for POST /api/push.
     *
     * The handler receives a chatId and message string, and routes them
     * to the appropriate agent via InputMessageRouter.
     */
    setPushHandler(handler) {
        this.pushHandler = handler;
    }
    /**
     * Set the runtime profile declarer (#4913): validates a creation-time
     * declaration (explicit harness/model/reasoningEffort) against the
     * configured enabled catalog and durably binds it to the chat. Used by
     * POST /api/push before the first prompt is routed and by the validate-only
     * POST /api/agent-runtime probe that group-creation scripts call BEFORE the
     * group exists.
     */
    setRuntimeProfileDeclarer(declarer) {
        this.runtimeProfileDeclarer = declarer;
    }
    /**
     * Set the handler for POST /api/upload-file (Issue #4279).
     */
    setUploadFileHandler(handler) {
        this.uploadFileHandler = handler;
    }
    /**
     * Set the handler for POST /api/send-message (Issue #4279).
     */
    setSendMessageHandler(handler) {
        this.sendMessageHandler = handler;
    }
    /**
     * Set the handler for POST /api/send-card (Issue #4279).
     */
    setSendCardHandler(handler) {
        this.sendCardHandler = handler;
    }
    /**
     * Set the handler for POST /api/send-interactive (Issue #4279).
     */
    setSendInteractiveHandler(handler) {
        this.sendInteractiveHandler = handler;
    }
    /**
     * Set the handler for GET /api/temp-chats (Issue #4279).
     */
    setListTempChatsHandler(handler) {
        this.listTempChatsHandler = handler;
    }
    /**
     * Set the handler for POST /api/upload-image (Issue #4279).
     */
    setUploadImageHandler(handler) {
        this.uploadImageHandler = handler;
    }
    /**
     * Set the handler for POST /api/mark-chat-responded (Issue #4281).
     */
    setMarkChatRespondedHandler(handler) {
        this.markChatRespondedHandler = handler;
    }
    /**
     * Set the registrar for POST /api/self-sent/:messageId (#5504).
     */
    setSelfSentRegistrar(registrar) {
        this.selfSentRegistrar = registrar;
    }
    /**
     * Broadcast a topic group message event to all connected SSE clients.
     *
     * Issue #4031: Local apps connect via GET /api/topic-stream to receive
     * real-time topic group message notifications.
     *
     * @param event - The topic group message event to broadcast
     */
    broadcastTopicEvent(event) {
        if (this.sseClients.size === 0) {
            return;
        }
        const data = JSON.stringify(event);
        const deadClients = [];
        for (const client of this.sseClients) {
            if (client.writableEnded) {
                deadClients.push(client);
                continue;
            }
            try {
                client.write(`data: ${data}\n\n`);
            }
            catch {
                deadClients.push(client);
            }
        }
        for (const client of deadClients) {
            this.sseClients.delete(client);
        }
    }
    /**
     * Start periodic heartbeat to keep SSE connections alive through proxies.
     *
     * Sends a comment frame every 15s. Idempotent — only starts once.
     */
    startSseHeartbeat() {
        if (this.sseHeartbeat) {
            return;
        }
        this.sseHeartbeat = setInterval(() => {
            if (this.sseClients.size === 0) {
                return;
            }
            const deadClients = [];
            for (const client of this.sseClients) {
                if (client.writableEnded) {
                    deadClients.push(client);
                    continue;
                }
                try {
                    client.write(': ping\n\n');
                }
                catch {
                    deadClients.push(client);
                }
            }
            for (const client of deadClients) {
                this.sseClients.delete(client);
            }
        }, 15_000);
    }
    /**
     * Stop the SSE heartbeat timer.
     */
    stopSseHeartbeat() {
        if (this.sseHeartbeat) {
            clearInterval(this.sseHeartbeat);
            this.sseHeartbeat = null;
        }
    }
    /**
     * Start the HTTP server.
     */
    async start() {
        if (this.server) {
            logger.warn('HTTP API server already running');
            return;
        }
        this.startTime = Date.now();
        await new Promise((resolve, reject) => {
            this.server = createServer((req, res) => {
                void this.handleRequest(req, res);
            });
            let listening = false;
            this.server.once('error', (err) => {
                if (!listening) {
                    if (err.code === 'EADDRINUSE') {
                        logger.error({ port: this.config.port }, 'Port already in use');
                    }
                    reject(err);
                }
            });
            this.server.listen(this.config.port, this.config.host, () => {
                listening = true;
                logger.info({ port: this.config.port, host: this.config.host }, 'HTTP API server listening');
                resolve();
            });
        });
    }
    /**
     * Stop the HTTP server.
     */
    async stop() {
        if (!this.server) {
            return;
        }
        // Close all SSE connections (Issue #4031)
        this.stopSseHeartbeat();
        for (const client of this.sseClients) {
            try {
                client.end();
            }
            catch {
                /* best effort */
            }
        }
        this.sseClients.clear();
        const serverToClose = this.server;
        this.server = null;
        await new Promise((resolve, reject) => {
            serverToClose.close((err) => {
                if (err) {
                    reject(err);
                }
                else {
                    logger.info('HTTP API server stopped');
                    resolve();
                }
            });
        });
    }
    /**
     * Whether the server is currently running.
     */
    get isRunning() {
        return this.server !== null;
    }
    /**
     * Register a route.
     */
    addRoute(method, pattern, handler, authRequired) {
        // Convert pattern like "/api/status" or "/api/chat/:chatId" to regex
        const paramNames = [];
        const regexStr = pattern.replace(/:(\w+)/g, (_, name) => {
            paramNames.push(name);
            return '([^/]+)';
        });
        const regex = new RegExp(`^${regexStr}$`);
        this.routes.push({ method, pattern: regex, paramNames, handler, ...(authRequired ? { authRequired } : {}) });
    }
    /**
     * Set up default routes.
     */
    setupRoutes() {
        this.addRoute('POST', '/api/channel-capabilities', this.handleChannelCapabilities.bind(this));
        this.addRoute('GET', '/api/status', this.handleStatus.bind(this));
        this.addRoute('GET', '/api/health/detailed', this.handleDetailedHealth.bind(this));
        // Issue #4279: REST parity with REST API uploadFile.
        this.addRoute('POST', '/api/upload-file', this.handleUploadFile.bind(this));
        // Issue #5788 ②: query a channel's "completed, pending delivery" ledger.
        this.addRoute('GET', '/api/pending-deliveries', this.handlePendingDeliveries.bind(this));
        // Issue #4168 (Phase 1, #4279): REST parity with the REST API `ping` method —
        // a token-exempt (GET) health-check endpoint.
        this.addRoute('GET', '/api/ping', this.handlePing.bind(this));
        // Issue #4279: REST parity with REST API sendMessage.
        this.addRoute('POST', '/api/send-message', this.handleSendMessage.bind(this));
        // Issue #4279: REST parity with REST API sendCard.
        this.addRoute('POST', '/api/private-workflows', this.handlePrivateWorkflow.bind(this));
        // Issue #5549: standalone subtask entry (CLI `agent_task_*` + built-in skill).
        // The body names only the chat; actor/source/thread come from the service's own
        // record of that chat's active verified human turn, so no identity field is read here.
        this.addRoute('POST', '/api/agent-tasks', this.handleAgentTaskStart.bind(this));
        this.addRoute('POST', '/api/agent-tasks/result', this.handleAgentTaskResult.bind(this));
        this.addRoute('POST', '/api/agent-tasks/stop', this.handleAgentTaskStop.bind(this));
        this.addRoute('POST', '/api/task-questions', this.handleTaskQuestion.bind(this));
        this.addRoute('POST', '/api/send-card', this.handleSendCard.bind(this));
        // Issue #4279: REST parity with REST API sendInteractive.
        this.addRoute('POST', '/api/send-interactive', this.handleSendInteractive.bind(this));
        // Issue #4279: REST parity with REST API listTempChats.
        this.addRoute('GET', '/api/temp-chats', this.handleListTempChats.bind(this));
        // Issue #4279: REST parity with REST API uploadImage.
        this.addRoute('POST', '/api/upload-image', this.handleUploadImage.bind(this));
        // Issue #4281: REST parity with REST API markChatResponded (temp-chat lifecycle).
        this.addRoute('POST', '/api/mark-chat-responded', this.handleMarkChatResponded.bind(this));
        // Issue #5504: register a just-sent user-identity message id so its echo
        // event is filtered instead of looping back into the agent.
        this.addRoute('POST', '/api/self-sent/:messageId', this.handleSelfSent.bind(this));
        this.addRoute('POST', '/api/push', this.handlePush.bind(this));
        this.addRoute('POST', '/api/agent-runtime', this.handleAgentRuntime.bind(this));
        // Issue #4031: SSE endpoint for topic group message notifications
        this.addRoute('GET', '/api/topic-stream', this.handleTopicStream.bind(this));
        // Issue #5603: read-only structured chat history for agents (CLI parity).
        // GET but authRequired: the payload is conversation content, not a health check.
        this.addRoute('GET', '/api/history/query', this.handleHistoryQuery.bind(this), true);
        this.addRoute('GET', '/api/schedule/occurrences', this.handleScheduleOccurrenceQuery.bind(this), true);
        // T-089 rework (#5197): on-demand research doc comment watch session
        // (`disclaude research watch start|stop|status|add|remove`). The mutating
        // routes are POSTs (token-gated); status is GET but authRequired because it
        // exposes registrations and checkpoint payloads, like history query.
        this.addRoute('POST', '/api/research/watch/start', this.handleResearchWatchStart.bind(this));
        this.addRoute('POST', '/api/research/watch/stop', this.handleResearchWatchStop.bind(this));
        this.addRoute('GET', '/api/research/watch/status', this.handleResearchWatchStatus.bind(this), true);
        this.addRoute('POST', '/api/research/watch/register', this.handleResearchWatchRegister.bind(this));
        this.addRoute('POST', '/api/research/watch/unregister', this.handleResearchWatchUnregister.bind(this));
    }
    /** Issue #5603: structured read-only chat history provider. */
    setHistoryQueryHandler(handler) {
        this.historyQueryHandler = handler;
    }
    /** Issue #5763: set the read-only schedule occurrence lookup backend. */
    setOccurrenceQueryHandler(handler) {
        this.occurrenceQueryHandler = handler;
    }
    /** T-089 rework (#5197): set the research doc comment watch session controller. */
    setResearchWatchController(controller) {
        this.researchWatchController = controller;
    }
    /**
     * Issue #5763: `GET /api/schedule/occurrences?taskId=<id>&at=<ISO instant>` —
     * read-only lookup of ONE scheduled occurrence by task ID and original
     * scheduled instant (an offset-carrying ISO such as `2026-11-25T08:00:00+08:00`
     * is accepted). `occurrence` is `null` when the ledger cannot answer (not
     * wired, or this lifetime recorded no start); an unrecorded instant is
     * reported as the derived `pending` / `missed` / `unknown` classification —
     * never a fabricated result. Nothing is re-executed or re-notified.
     */
    async handleScheduleOccurrenceQuery(req, res) {
        if (!this.occurrenceQueryHandler) {
            this.sendJson(res, 503, { ok: false, message: 'schedule occurrence handler not configured' });
            return;
        }
        const url = new URL(req.url ?? '/', `http://${req.headers.host}`);
        const taskId = url.searchParams.get('taskId')?.trim();
        const at = url.searchParams.get('at')?.trim();
        if (!taskId || !at) {
            this.sendJson(res, 400, { ok: false, message: 'taskId and at query parameters are required' });
            return;
        }
        if (Number.isNaN(Date.parse(at))) {
            this.sendJson(res, 400, { ok: false, message: 'at must be an ISO instant, e.g. 2026-11-25T08:00:00+08:00' });
            return;
        }
        try {
            const occurrence = await this.occurrenceQueryHandler({ taskId, at });
            this.sendJson(res, 200, { ok: true, occurrence: occurrence ?? null });
        }
        catch (err) {
            logger.error({ err }, 'schedule occurrence query handler error');
            this.sendJson(res, 500, { ok: false, message: err instanceof Error ? err.message : 'schedule occurrence query failed' });
        }
    }
    async handleHistoryQuery(req, res) {
        if (!this.historyQueryHandler) {
            this.sendJson(res, 503, { ok: false, message: 'history query handler not configured' });
            return;
        }
        const url = new URL(req.url ?? '/', `http://${req.headers.host}`);
        const chatId = url.searchParams.get('chat')?.trim();
        if (!chatId) {
            this.sendJson(res, 400, { ok: false, message: 'chat query parameter is required' });
            return;
        }
        const days = Number.parseInt(url.searchParams.get('days') ?? '', 10);
        const limit = Number.parseInt(url.searchParams.get('limit') ?? '', 10);
        // Issue #5771: `backfill=1` asks for the channel-listed messages missing locally.
        const backfill = url.searchParams.get('backfill');
        try {
            const result = await this.historyQueryHandler({
                chatId,
                ...(Number.isInteger(days) && days > 0 ? { days } : {}),
                ...(Number.isInteger(limit) && limit > 0 ? { limit } : {}),
                ...(backfill === '1' || backfill === 'true' ? { backfill: true } : {}),
            });
            this.sendJson(res, 200, { ok: true, ...result });
        }
        catch (err) {
            logger.error({ err }, 'history query handler error');
            this.sendJson(res, 500, { ok: false, message: err instanceof Error ? err.message : 'history query failed' });
        }
    }
    /**
     * T-089 rework (#5197): POST /api/research/watch/start — start (or confirm)
     * the on-demand watch session. Optional body `{ intervalSec?: number }`
     * (seconds; the monitor clamps the ms interval). Never auto-invoked: this
     * route (via the `disclaude research watch start` CLI) is the only trigger.
     */
    async handleResearchWatchStart(req, res) {
        if (!this.researchWatchController) {
            this.sendJson(res, 503, { ok: false, message: 'research watch controller not configured' });
            return;
        }
        const body = await this.readOptionalJsonObject(req, res);
        if (!body) {
            return;
        }
        let pollIntervalMs;
        const { intervalSec } = body;
        if (intervalSec !== undefined) {
            if (typeof intervalSec !== 'number' || !Number.isFinite(intervalSec) || intervalSec <= 0) {
                this.sendJson(res, 400, { ok: false, message: 'intervalSec must be a positive number of seconds' });
                return;
            }
            pollIntervalMs = intervalSec * 1000;
        }
        try {
            const result = await this.researchWatchController.start({ ...(pollIntervalMs !== undefined ? { pollIntervalMs } : {}) });
            this.sendJson(res, 200, { ok: true, started: result.started, watch: result.status });
        }
        catch (err) {
            logger.error({ err }, 'research watch start failed');
            this.sendJson(res, 500, { ok: false, message: err instanceof Error ? err.message : 'research watch start failed' });
        }
    }
    /** T-089 rework (#5197): POST /api/research/watch/stop — stop the session. */
    async handleResearchWatchStop(_req, res) {
        if (!this.researchWatchController) {
            this.sendJson(res, 503, { ok: false, message: 'research watch controller not configured' });
            return;
        }
        try {
            const status = await this.researchWatchController.stop();
            this.sendJson(res, 200, { ok: true, watch: status });
        }
        catch (err) {
            logger.error({ err }, 'research watch stop failed');
            this.sendJson(res, 500, { ok: false, message: err instanceof Error ? err.message : 'research watch stop failed' });
        }
    }
    /** T-089 rework (#5197): GET /api/research/watch/status — session + checkpoint report. */
    async handleResearchWatchStatus(_req, res) {
        if (!this.researchWatchController) {
            this.sendJson(res, 503, { ok: false, message: 'research watch controller not configured' });
            return;
        }
        try {
            const status = await this.researchWatchController.status();
            this.sendJson(res, 200, { ok: true, watch: status });
        }
        catch (err) {
            logger.error({ err }, 'research watch status failed');
            this.sendJson(res, 500, { ok: false, message: err instanceof Error ? err.message : 'research watch status failed' });
        }
    }
    /**
     * T-089 rework (#5197): POST /api/research/watch/register — upsert the
     * document → Project association. Explicit opt-in only: unregistered
     * documents are never polled.
     */
    async handleResearchWatchRegister(req, res) {
        if (!this.researchWatchController) {
            this.sendJson(res, 503, { ok: false, message: 'research watch controller not configured' });
            return;
        }
        const body = await this.readOptionalJsonObject(req, res);
        if (!body) {
            return;
        }
        const record = body;
        if (typeof record.docToken !== 'string' || !record.docToken.trim()) {
            this.sendJson(res, 400, { ok: false, message: 'Required fields: docToken (string), chatId (string)' });
            return;
        }
        if (typeof record.chatId !== 'string' || !record.chatId.trim()) {
            this.sendJson(res, 400, { ok: false, message: 'Required fields: docToken (string), chatId (string)' });
            return;
        }
        for (const key of ['docType', 'projectName', 'registeredBy', 'identity']) {
            if (record[key] !== undefined && typeof record[key] !== 'string') {
                this.sendJson(res, 400, { ok: false, message: `${key} must be a string when present` });
                return;
            }
        }
        try {
            const result = await this.researchWatchController.register({
                docToken: record.docToken,
                chatId: record.chatId,
                ...(record.docType !== undefined ? { docType: record.docType } : {}),
                ...(record.projectName !== undefined ? { projectName: record.projectName } : {}),
                ...(record.registeredBy !== undefined ? { registeredBy: record.registeredBy } : {}),
                ...(record.identity !== undefined ? { identity: record.identity } : {}),
            });
            if (!result.ok) {
                this.sendJson(res, 400, { ok: false, message: result.error });
                return;
            }
            this.sendJson(res, 200, { ok: true, registration: result.data });
        }
        catch (err) {
            logger.error({ err }, 'research watch register failed');
            this.sendJson(res, 500, { ok: false, message: err instanceof Error ? err.message : 'research watch register failed' });
        }
    }
    /** T-089 rework (#5197): POST /api/research/watch/unregister — drop an association. */
    async handleResearchWatchUnregister(req, res) {
        if (!this.researchWatchController) {
            this.sendJson(res, 503, { ok: false, message: 'research watch controller not configured' });
            return;
        }
        const body = await this.readOptionalJsonObject(req, res);
        if (!body) {
            return;
        }
        const { docToken } = body;
        if (typeof docToken !== 'string' || !docToken.trim()) {
            this.sendJson(res, 400, { ok: false, message: 'Required field: docToken (string)' });
            return;
        }
        try {
            const result = await this.researchWatchController.unregister(docToken);
            this.sendJson(res, 200, { ok: true, removed: result.removed });
        }
        catch (err) {
            logger.error({ err }, 'research watch unregister failed');
            this.sendJson(res, 500, { ok: false, message: err instanceof Error ? err.message : 'research watch unregister failed' });
        }
    }
    /**
     * Read a request body that may legitimately be absent/empty. Responds with
     * the error itself and returns undefined when the body is unusable; returns
     * `{}` for an empty body so callers can treat both alike.
     */
    async readOptionalJsonObject(req, res) {
        let body;
        try {
            body = await readBody(req);
        }
        catch {
            this.sendJson(res, 413, { ok: false, message: 'Request body too large (max 1 MB)' });
            return undefined;
        }
        const trimmed = body.trim();
        if (trimmed.length === 0) {
            return {};
        }
        try {
            const parsed = JSON.parse(trimmed);
            if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
                throw new Error('not an object');
            }
            return parsed;
        }
        catch {
            this.sendJson(res, 400, { ok: false, message: 'Request body must be a JSON object' });
            return undefined;
        }
    }
    async handleChannelCapabilities(req, res) {
        if (!this.channelCapabilitiesProvider) {
            this.sendJson(res, 503, { ok: false, message: 'Channel capability discovery is unavailable' });
            return;
        }
        let body;
        try {
            body = JSON.parse(await readBody(req));
        }
        catch {
            this.sendJson(res, 400, { ok: false, message: 'Expected a JSON object with optional chatId' });
            return;
        }
        if (!body || typeof body !== 'object' || Array.isArray(body) || (body.chatId !== undefined && typeof body.chatId !== 'string')) {
            this.sendJson(res, 400, { ok: false, message: 'chatId must be a string' });
            return;
        }
        this.sendJson(res, 200, { ok: true, channels: this.channelCapabilitiesProvider(body.chatId) });
    }
    /**
     * Handle an incoming HTTP request.
     */
    async handleRequest(req, res) {
        const url = new URL(req.url ?? '/', `http://${req.headers.host}`);
        const path = url.pathname;
        for (const route of this.routes) {
            if (req.method !== route.method) {
                continue;
            }
            const match = path.match(route.pattern);
            if (!match) {
                continue;
            }
            // API Token authentication for write routes (Issue #3857 Phase 2)
            // GET routes (health check) are unauthenticated; all other routes require
            // Bearer token. Issue #5603: routes flagged authRequired carry sensitive
            // read payloads (chat history) and are token-gated despite being GET.
            if (this.config.apiToken && (req.method !== 'GET' || route.authRequired)) {
                const authHeader = req.headers.authorization;
                const expected = `Bearer ${this.config.apiToken}`;
                const authBuf = Buffer.from(authHeader ?? '');
                const expectedBuf = Buffer.from(expected);
                if (authBuf.length !== expectedBuf.length || !timingSafeEqual(authBuf, expectedBuf)) {
                    this.sendJson(res, 401, {
                        error: 'Unauthorized',
                        message: 'Invalid or missing API token',
                    });
                    return;
                }
            }
            // Extract named parameters
            const params = {};
            for (let i = 0; i < route.paramNames.length; i++) {
                params[route.paramNames[i]] = match[i + 1];
            }
            try {
                await route.handler(req, res, params);
            }
            catch (err) {
                logger.error({ err, path }, 'Route handler error');
                this.sendJson(res, 500, { error: 'Internal server error' });
            }
            return;
        }
        this.sendJson(res, 404, { error: 'Not found' });
    }
    /**
     * GET /api/status handler.
     */
    handleStatus(_req, res, _params) {
        const response = {
            status: 'ok',
            timestamp: new Date().toISOString(),
            instanceId: this.instanceId,
            uptime: Math.floor((Date.now() - this.startTime) / 1000),
            version: SERVICE_VERSION,
            ...(this.browserIpcStatusProvider ? { browserIpc: this.browserIpcStatusProvider() } : {}),
        };
        this.sendJson(res, 200, response);
        return Promise.resolve();
    }
    /**
     * GET /api/ping handler.
     *
     * Issue #4168 (Phase 1, #4279): REST health-check endpoint. The response
     * payload mirrors the REST API `ping` method's payload (`{ pong: true }`); the REST API
     * envelope (`{ success: true, payload: ... }`) is dropped because HTTP 200
     * already signals success. GET routes are token-exempt (see the apiToken
     * check), so it works like /api/status for liveness probes.
     */
    handlePing(_req, res, _params) {
        this.sendJson(res, 200, { pong: true });
        return Promise.resolve();
    }
    /** GET /api/health/detailed — local process and delivery diagnostics. */
    handleDetailedHealth(_req, res, _params) {
        const delivery = this.deliveryHealthProvider?.() ?? {
            status: 'unknown',
            attempts: 0,
            successes: 0,
            failures: 0,
        };
        const wechatRegistration = this.wechatRegistrationHealthProvider?.();
        const feishuConnection = this.feishuConnectionHealthProvider?.();
        const status = delivery.status === 'degraded' || (wechatRegistration && wechatRegistration.status !== 'healthy')
            || (feishuConnection && !feishuConnection.healthy) ? 'degraded' : 'healthy';
        const response = {
            status,
            timestamp: new Date().toISOString(),
            process: { status: 'healthy', pid: process.pid, uptime: process.uptime() },
            delivery,
            ...(wechatRegistration ? { wechatRegistration } : {}),
            ...(feishuConnection ? { feishuConnection } : {}),
        };
        this.sendJson(res, status === 'healthy' ? 200 : 503, response);
        return Promise.resolve();
    }
    /**
     * GET /api/temp-chats handler (Issue #4279).
     *
     * Returns the list of tracked temporary chats (Issue #1703). Channel-agnostic
     * (no chatId). Single-process semantics — queries the local store; cross-
     * process aggregation is a future concern (Phase-0 decision 2) and would not
     * change this endpoint's contract. GET route → token-exempt (like /api/status).
     * Response: `{ ok: true, success, chats: [...] }`.
     */
    async handleListTempChats(_req, res, _params) {
        if (!this.listTempChatsHandler) {
            this.sendJson(res, 503, { ok: false, message: 'listTempChats handler not configured' });
            return;
        }
        try {
            const result = await this.listTempChatsHandler();
            this.sendJson(res, 200, { ok: true, ...result });
        }
        catch (err) {
            logger.error({ err }, 'listTempChats handler error');
            const msg = err instanceof Error ? err.message : 'listTempChats failed';
            this.sendJson(res, 500, { ok: false, message: msg });
        }
    }
    /**
     * POST /api/push handler.
     *
     * Accepts `{ chatId: string, message: string }` and routes the message
     * to the agent via the configured PushHandler.
     */
    async handlePush(req, res, _params) {
        if (!this.pushHandler) {
            this.sendJson(res, 503, { ok: false, message: 'Push handler not configured' });
            return;
        }
        let body;
        try {
            body = await readBody(req);
        }
        catch {
            this.sendJson(res, 413, { ok: false, message: 'Request body too large (max 1 MB)' });
            return;
        }
        let parsed;
        try {
            parsed = JSON.parse(body);
        }
        catch {
            this.sendJson(res, 400, { ok: false, message: 'Invalid JSON body' });
            return;
        }
        if (typeof parsed !== 'object' ||
            parsed === null ||
            typeof parsed.chatId !== 'string' ||
            typeof parsed.message !== 'string') {
            this.sendJson(res, 400, {
                ok: false,
                message: 'Required fields: chatId (string), message (string)',
            });
            return;
        }
        const { chatId, message, runtime } = parsed;
        if (!chatId || !message) {
            this.sendJson(res, 400, { ok: false, message: 'chatId and message must be non-empty' });
            return;
        }
        // Issue #4913: bind the declared runtime BEFORE routing the first prompt,
        // so the chat's first turn already runs on the selected runtime. A failed
        // resolution rejects the push — no prompt is delivered on a fallback.
        let profile;
        if (runtime !== undefined) {
            if (!this.runtimeProfileDeclarer) {
                this.sendJson(res, 503, { ok: false, message: 'Runtime profiles are not available on this node' });
                return;
            }
            try {
                profile = await this.runtimeProfileDeclarer(chatId, runtime, 'http-push');
            }
            catch (error) {
                this.sendJson(res, 400, { ok: false, message: error instanceof Error ? error.message : 'Invalid runtime declaration' });
                return;
            }
            if (!profile.ok) {
                this.sendJson(res, 422, { ok: false, message: profile.error });
                return;
            }
        }
        try {
            await this.pushHandler(chatId, message);
            this.sendJson(res, 200, {
                ok: true,
                message: 'Push accepted',
                ...(profile?.ok ? { profile: profile.active } : {}),
            });
        }
        catch (err) {
            logger.error({ err, chatId }, 'Push handler error');
            const msg = err instanceof Error ? err.message : 'Push failed';
            this.sendJson(res, 500, { ok: false, message: msg });
        }
    }
    /**
     * POST /api/agent-runtime — validate-only probe (Issue #4913).
     *
     * Group-creation scripts call this BEFORE the group exists so an
     * incompatible or unsupported declaration aborts creation with an
     * actionable error instead of producing a half-configured active group.
     * Body: { runtime: { harness, model, reasoningEffort } }.
     */
    async handleAgentRuntime(req, res, _params) {
        if (!this.runtimeProfileDeclarer) {
            this.sendJson(res, 503, { ok: false, message: 'Runtime profiles are not available on this node' });
            return;
        }
        let parsed;
        try {
            parsed = JSON.parse(await readBody(req));
        }
        catch {
            this.sendJson(res, 400, { ok: false, message: 'Invalid JSON body' });
            return;
        }
        if (parsed.runtime === undefined) {
            this.sendJson(res, 400, { ok: false, message: 'Required field: runtime' });
            return;
        }
        try {
            const result = await this.runtimeProfileDeclarer(typeof parsed.chatId === 'string' && parsed.chatId ? parsed.chatId : 'validate-only', parsed.runtime, 'agent-runtime-validate', { persist: false });
            this.sendJson(res, result.ok ? 200 : 422, result.ok ? { ok: true, profile: result.active } : { ok: false, message: result.error });
        }
        catch (error) {
            this.sendJson(res, 400, { ok: false, message: error instanceof Error ? error.message : 'Invalid runtime declaration' });
        }
    }
    /**
     * POST /api/upload-file handler (Issue #4279).
     *
     * Accepts `{ chatId, filePath, threadId? }` and delegates to the channel's
     * uploadFile capability (reads the local file and uploads it). Uses a local
     * filePath rather than multipart because the REST face is localhost-bound —
     * the channel CLI and disclaude service are co-located, so the file is
     * already readable on the host (exact REST API parity, no transfer needed).
     * Response: `{ ok: true, success, fileKey?, fileType?, fileName?, fileSize? }`.
     */
    /**
     * Issue #5788 ②: GET /api/pending-deliveries?channelId=<id>[&peer=<peer>]
     * lists what the channel recorded as generated-but-refused, so a caller can
     * tell "not yet delivered" from "delivered". Read-only: it never re-sends.
     * `channelId` is required (a peer id is only meaningful inside one channel);
     * an unsupported channel is 404, a missing reader is 503.
     */
    async handlePendingDeliveries(req, res) {
        const query = new URL(req.url ?? '/', `http://${req.headers.host}`).searchParams;
        const channelId = query.get('channelId')?.trim() || '';
        const peer = query.get('peer')?.trim() || undefined;
        if (!channelId) {
            this.sendJson(res, 400, { ok: false, code: 'channel_required', message: 'channelId query parameter is required' });
            return;
        }
        if (!this.pendingDeliveriesProvider) {
            this.sendJson(res, 503, { ok: false, message: 'Pending-delivery lookup is unavailable' });
            return;
        }
        try {
            const deliveries = await this.pendingDeliveriesProvider(channelId, peer);
            if (deliveries === undefined) {
                this.sendJson(res, 404, { ok: false, code: 'channel_unsupported', channelId, message: `Channel "${channelId}" has no pending-delivery ledger` });
                return;
            }
            this.sendJson(res, 200, { ok: true, channelId, deliveries });
        }
        catch (err) {
            logger.error({ err, channelId }, 'pending-deliveries handler error');
            const msg = err instanceof Error ? err.message : 'pending-deliveries lookup failed';
            this.sendJson(res, 500, { ok: false, message: msg });
        }
    }
    async handleUploadFile(req, res, _params) {
        if (!this.uploadFileHandler) {
            this.sendJson(res, 503, { ok: false, message: 'uploadFile handler not configured' });
            return;
        }
        let body;
        try {
            body = await readBody(req);
        }
        catch {
            this.sendJson(res, 413, { ok: false, message: 'Request body too large (max 1 MB)' });
            return;
        }
        let parsed;
        try {
            parsed = JSON.parse(body);
        }
        catch {
            this.sendJson(res, 400, { ok: false, message: 'Invalid JSON body' });
            return;
        }
        if (typeof parsed !== 'object' ||
            parsed === null ||
            typeof parsed.chatId !== 'string' ||
            typeof parsed.filePath !== 'string') {
            this.sendJson(res, 400, {
                ok: false,
                message: 'Required fields: chatId (string), filePath (string)',
            });
            return;
        }
        const raw = parsed;
        // Reject empty chatId/filePath early — symmetric with handlePush/handleSendMessage.
        // Without this, an empty filePath would fall through to the handler and throw a
        // messy ENOENT 500 instead of a clean 400.
        if (!raw.chatId || !raw.filePath) {
            this.sendJson(res, 400, { ok: false, message: 'chatId and filePath must be non-empty' });
            return;
        }
        const threadId = typeof raw.threadId === 'string' ? raw.threadId : undefined;
        // Issue #5630: optional retry-dedup key — see runUploadFile for semantics.
        const idempotencyKey = typeof raw.idempotencyKey === 'string' && raw.idempotencyKey.trim()
            ? raw.idempotencyKey.trim()
            : undefined;
        try {
            const result = await this.runUploadFile(idempotencyKey, raw.chatId, raw.filePath, threadId);
            this.sendJson(res, 200, { ok: true, ...result });
        }
        catch (err) {
            // Issue #5788 ①: a channel's LOCAL attachment-ceiling rejection is a
            // structured 4xx (413), not a 500. The file never reached the platform,
            // so the caller gets the published limit and the actual size and can
            // tell the user "too large" instead of retrying a "server failure".
            if (err instanceof AppError && err.context?.code === 'attachment_too_large') {
                const { limitBytes, actualBytes, channel } = err.context;
                logger.warn({ chatId: raw.chatId, limitBytes, actualBytes, channel }, 'uploadFile rejected: attachment too large');
                this.sendJson(res, 413, {
                    ok: false,
                    code: 'attachment_too_large',
                    message: err.message,
                    userMessage: err.userMessage,
                    limitBytes,
                    actualBytes,
                    channel,
                });
                return;
            }
            logger.error({ err, chatId: raw.chatId }, 'uploadFile handler error');
            const msg = err instanceof Error ? err.message : 'uploadFile failed';
            this.sendJson(res, 500, { ok: false, message: msg });
        }
    }
    /**
     * Issue #5630: run the upload handler with retry-safe idempotency semantics.
     *
     * The client deadline can expire while the upload+send chain is still running
     * server-side; a blind retry then double-delivers. When the request carries
     * an idempotencyKey (scoped to the exact chatId/filePath/threadId):
     * - a same-key request still in flight is joined — one delivery, one outcome;
     * - a recently-succeeded same-key request is replayed from the memo — the
     *   retry gets the remembered result (including messageId), zero re-sends;
     * - failures are never memoized, so a same-key retry after a genuine failure
     *   re-executes normally.
     * This deduplicates at the service boundary only; it does not assume any
     * idempotency from the Feishu API. In-memory: a service restart forgets.
     */
    async runUploadFile(idempotencyKey, chatId, filePath, threadId) {
        const handler = this.uploadFileHandler;
        if (!handler) {
            throw new Error('uploadFile handler not configured');
        }
        if (!idempotencyKey) {
            return await handler(chatId, filePath, threadId);
        }
        const identity = { chatId, filePath, threadId };
        const memo = this.uploadFileMemo.get(idempotencyKey);
        if (memo && memo.expiresAt > Date.now() && sameUploadRequest(memo, identity)) {
            logger.info({ idempotencyKey, chatId, messageId: memo.result.messageId }, 'uploadFile idempotent replay: returning remembered success without re-sending');
            return memo.result;
        }
        this.uploadFileMemo.delete(idempotencyKey);
        const inFlight = this.uploadFileInFlight.get(idempotencyKey);
        if (inFlight && sameUploadRequest(inFlight, identity)) {
            logger.info({ idempotencyKey, chatId }, 'uploadFile idempotent join: same-key upload still in flight');
            return await inFlight.run;
        }
        const run = (async () => {
            try {
                const result = await handler(chatId, filePath, threadId);
                this.rememberUploadResult(idempotencyKey, identity, result);
                return result;
            }
            finally {
                this.uploadFileInFlight.delete(idempotencyKey);
            }
        })();
        this.uploadFileInFlight.set(idempotencyKey, { ...identity, run });
        return await run;
    }
    /** Memoize a successful same-key upload for the idempotency window (Issue #5630). */
    rememberUploadResult(idempotencyKey, identity, result) {
        const now = Date.now();
        for (const [key, entry] of this.uploadFileMemo) {
            if (entry.expiresAt <= now) {
                this.uploadFileMemo.delete(key);
            }
        }
        while (this.uploadFileMemo.size >= UPLOAD_FILE_IDEMPOTENCY_MAX_ENTRIES) {
            const oldest = this.uploadFileMemo.keys().next().value;
            if (oldest === undefined) {
                break;
            }
            this.uploadFileMemo.delete(oldest);
        }
        this.uploadFileMemo.set(idempotencyKey, {
            ...identity,
            expiresAt: now + UPLOAD_FILE_IDEMPOTENCY_TTL_MS,
            result,
        });
    }
    /**
     * POST /api/send-message handler (Issue #4279).
     *
     * Accepts `{ chatId, text, threadId?, mentions? }` and delegates to the
     * channel's sendMessage capability. Mirrors the REST API sendMessage method
     * (payload aligned with ChannelApiRequestPayloads). Response: `{ success, messageId? }`.
     */
    async handleSendMessage(req, res, _params) {
        if (!this.sendMessageHandler) {
            this.sendJson(res, 503, { ok: false, message: 'sendMessage handler not configured' });
            return;
        }
        let body;
        try {
            body = await readBody(req);
        }
        catch {
            this.sendJson(res, 413, { ok: false, message: 'Request body too large (max 1 MB)' });
            return;
        }
        let parsed;
        try {
            parsed = JSON.parse(body);
        }
        catch {
            this.sendJson(res, 400, { ok: false, message: 'Invalid JSON body' });
            return;
        }
        if (typeof parsed !== 'object' ||
            parsed === null ||
            typeof parsed.chatId !== 'string' ||
            typeof parsed.text !== 'string') {
            this.sendJson(res, 400, {
                ok: false,
                message: 'Required fields: chatId (string), text (string)',
            });
            return;
        }
        const raw = parsed;
        // Reject empty chatId/text early — symmetric with handlePush. Without this,
        // the channel would return a messy 500 on empty input instead of a clean 400.
        if (!raw.chatId || !raw.text) {
            this.sendJson(res, 400, { ok: false, message: 'chatId and text must be non-empty' });
            return;
        }
        const threadId = typeof raw.threadId === 'string' ? raw.threadId : undefined;
        // Validate mentions element shape (each must be { openId: string }). REST is
        // the trust boundary, so harden here even though the REST API path casts unchecked.
        const mentions = normalizeMentions(raw.mentions);
        if (mentions === null) {
            this.sendJson(res, 400, {
                ok: false,
                message: 'mentions must be an array of { openId: string; name?: string }',
            });
            return;
        }
        try {
            const result = await this.sendMessageHandler(raw.chatId, raw.text, threadId, mentions);
            this.sendJson(res, 200, { ok: true, ...result });
        }
        catch (err) {
            const failure = channelError(err, [this.config.apiToken ?? '']);
            logger.error({ ...failure.body, chatId: raw.chatId }, 'sendMessage handler error');
            this.sendJson(res, failure.status, failure.body);
        }
    }
    /**
     * POST /api/send-card handler (Issue #4279).
     *
     * Accepts `{ chatId, card, threadId?, description? }` and delegates to the
     * channel's sendCard capability. Mirrors the REST API sendCard method (payload
     * aligned with ChannelApiRequestPayloads). `card` is a Feishu card JSON object.
     * Response: `{ ok: true, success: true }`.
     */
    async handlePrivateWorkflow(req, res) {
        // This endpoint selects executable code. Never expose it in unauthenticated API mode.
        if (!this.config.apiToken) {
            this.sendJson(res, 503, { ok: false, message: 'Private workflows require API authentication' });
            return;
        }
        if (!this.privateWorkflowHandler) {
            this.sendJson(res, 503, { ok: false, message: 'Private workflows unavailable' });
            return;
        }
        let body;
        try {
            body = JSON.parse(await readBody(req));
        }
        catch {
            this.sendJson(res, 400, { ok: false, message: 'Invalid private workflow request' });
            return;
        }
        if (!isPrivateWorkflowRequest(body)) {
            this.sendJson(res, 400, { ok: false, message: 'Invalid private workflow request' });
            return;
        }
        try {
            this.sendJson(res, 200, { ok: true, ...await this.privateWorkflowHandler(body) });
        }
        catch {
            this.sendJson(res, 500, { ok: false, message: 'Private workflow request failed' });
        }
    }
    /**
     * Issue #5549: POST /api/agent-tasks — start a subtask under the chat's active
     * verified turn. The body is passed to the entry unchanged: the entry, not the
     * transport, is where identity fields are refused, so REST and CLI share one rule.
     */
    async handleAgentTaskStart(req, res) {
        // Starts executable work with the identity of a verified human turn: never in unauthenticated API mode.
        if (!this.config.apiToken) {
            this.sendJson(res, 503, { ok: false, message: 'Agent tasks require API authentication' });
            return;
        }
        const entry = this.agentTaskEntry;
        if (!entry) {
            this.sendJson(res, 503, { ok: false, message: 'Agent tasks unavailable' });
            return;
        }
        const body = await this.readOptionalJsonObject(req, res);
        if (!body) {
            return;
        }
        await this.answerAgentTask(res, () => entry.start(body));
    }
    /** Issue #5549: POST /api/agent-tasks/result — `{chatId, id, wait?}`; running until the native turn settles. */
    async handleAgentTaskResult(req, res) {
        if (!this.config.apiToken) {
            this.sendJson(res, 503, { ok: false, message: 'Agent tasks require API authentication' });
            return;
        }
        const entry = this.agentTaskEntry;
        if (!entry) {
            this.sendJson(res, 503, { ok: false, message: 'Agent tasks unavailable' });
            return;
        }
        const body = await this.readOptionalJsonObject(req, res);
        if (!body) {
            return;
        }
        const target = agentTaskTarget(body, true);
        if ('error' in target) {
            this.sendJson(res, 400, { ok: false, code: 'invalid-request', message: target.error });
            return;
        }
        const { chatId, id } = target;
        await this.answerAgentTask(res, () => entry.result(id, chatId, target.wait === undefined ? {} : { wait: target.wait }));
    }
    /** Issue #5549: POST /api/agent-tasks/stop — `{chatId, id}`; stops only that task. */
    async handleAgentTaskStop(req, res) {
        if (!this.config.apiToken) {
            this.sendJson(res, 503, { ok: false, message: 'Agent tasks require API authentication' });
            return;
        }
        const entry = this.agentTaskEntry;
        if (!entry) {
            this.sendJson(res, 503, { ok: false, message: 'Agent tasks unavailable' });
            return;
        }
        const body = await this.readOptionalJsonObject(req, res);
        if (!body) {
            return;
        }
        const target = agentTaskTarget(body, false);
        if ('error' in target) {
            this.sendJson(res, 400, { ok: false, code: 'invalid-request', message: target.error });
            return;
        }
        await this.answerAgentTask(res, () => Promise.resolve(entry.stop(target.id, target.chatId)));
    }
    /** Issue #5549: entry error code → HTTP status. Only code+message leave the service;
     * entry messages name nothing outside the request. */
    async answerAgentTask(res, run) {
        try {
            this.sendJson(res, 200, { ok: true, ...await run() });
        }
        catch (err) {
            if (err instanceof AgentTaskEntryError) {
                this.sendJson(res, AGENT_TASK_ERROR_STATUS[err.code], { ok: false, code: err.code, message: err.message });
                return;
            }
            logger.error({ err }, 'agent task request failed');
            this.sendJson(res, 500, { ok: false, code: 'internal', message: 'Agent task request failed' });
        }
    }
    /**
     * POST /api/task-questions handler (#5591 G1) — the ask half only; answers
     * arrive solely through the verified Feishu card callback. The body's
     * identity fields are a claim the host checks against live Goal bindings,
     * so this route selects who is asked and never runs unauthenticated. Only
     * the host's own admission verdict (409/503 with a constant reason) is
     * reflected; channel and SDK failures stay opaque.
     */
    async handleTaskQuestion(req, res) {
        if (!this.config.apiToken) {
            this.sendJson(res, 503, { ok: false, message: 'Task questions require API authentication' });
            return;
        }
        if (!this.taskQuestionHandler) {
            this.sendJson(res, 503, { ok: false, message: 'Task questions unavailable' });
            return;
        }
        let body;
        try {
            body = JSON.parse(await readBody(req));
        }
        catch {
            this.sendJson(res, 400, { ok: false, message: 'Invalid task question request' });
            return;
        }
        if (!isTaskQuestionAskRequest(body)) {
            this.sendJson(res, 400, { ok: false, message: 'Invalid task question request' });
            return;
        }
        try {
            this.sendJson(res, 200, { ok: true, record: await this.taskQuestionHandler.ask(body) });
        }
        catch (error) {
            if (error instanceof TaskQuestionRequestError) {
                this.sendJson(res, error.status, { ok: false, reason: error.reason, message: error.message });
                return;
            }
            this.sendJson(res, 500, { ok: false, message: 'Task question request failed' });
        }
    }
    async handleSendCard(req, res, _params) {
        if (!this.sendCardHandler) {
            this.sendJson(res, 503, { ok: false, message: 'sendCard handler not configured' });
            return;
        }
        let body;
        try {
            body = await readBody(req);
        }
        catch {
            this.sendJson(res, 413, { ok: false, message: 'Request body too large (max 1 MB)' });
            return;
        }
        let parsed;
        try {
            parsed = JSON.parse(body);
        }
        catch {
            this.sendJson(res, 400, { ok: false, message: 'Invalid JSON body' });
            return;
        }
        if (typeof parsed !== 'object' ||
            parsed === null ||
            typeof parsed.chatId !== 'string' ||
            typeof parsed.card !== 'object' ||
            parsed.card === null) {
            this.sendJson(res, 400, {
                ok: false,
                message: 'Required fields: chatId (string), card (object)',
            });
            return;
        }
        const raw = parsed;
        const threadId = typeof raw.threadId === 'string' ? raw.threadId : undefined;
        const description = typeof raw.description === 'string' ? raw.description : undefined;
        try {
            const result = await this.sendCardHandler(raw.chatId, raw.card, threadId, description);
            this.sendJson(res, 200, { ok: true, ...result });
        }
        catch (err) {
            logger.error({ err, chatId: raw.chatId }, 'sendCard handler error');
            const msg = err instanceof Error ? err.message : 'sendCard failed';
            this.sendJson(res, 500, { ok: false, message: msg });
        }
    }
    /**
     * POST /api/send-interactive handler (Issue #4279).
     *
     * Accepts `{ chatId, question, options, title?, context?, threadId?, threadRootId?, idempotencyKey?, actionPrompts? }`
     * and delegates to the channel's sendInteractive capability (which builds+sends
     * the card and registers action prompts). Mirrors the REST API sendInteractive method.
     * Response: `{ ok: true, success, messageId? }`.
     */
    async handleSendInteractive(req, res, _params) {
        if (!this.sendInteractiveHandler) {
            this.sendJson(res, 503, { ok: false, message: 'sendInteractive handler not configured' });
            return;
        }
        let body;
        try {
            body = await readBody(req);
        }
        catch {
            this.sendJson(res, 413, { ok: false, message: 'Request body too large (max 1 MB)' });
            return;
        }
        let parsed;
        try {
            parsed = JSON.parse(body);
        }
        catch {
            this.sendJson(res, 400, { ok: false, message: 'Invalid JSON body' });
            return;
        }
        const raw = parsed;
        if (typeof raw !== 'object' ||
            raw === null ||
            typeof raw.chatId !== 'string' ||
            typeof raw.question !== 'string' ||
            !Array.isArray(raw.options) ||
            raw.options.length === 0) {
            this.sendJson(res, 400, {
                ok: false,
                message: 'Required: chatId (string), question (string), options (non-empty array)',
            });
            return;
        }
        const params = {
            question: raw.question,
            options: raw.options,
            ...(typeof raw.title === 'string' ? { title: raw.title } : {}),
            ...(typeof raw.context === 'string' ? { context: raw.context } : {}),
            ...(typeof raw.threadId === 'string' ? { threadId: raw.threadId } : {}),
            ...(typeof raw.threadRootId === 'string' && raw.threadRootId.trim() ? { threadRootId: raw.threadRootId } : {}),
            ...(typeof raw.idempotencyKey === 'string' && raw.idempotencyKey.trim() ? { idempotencyKey: raw.idempotencyKey } : {}),
            ...(raw.actionPrompts &&
                typeof raw.actionPrompts === 'object' &&
                !Array.isArray(raw.actionPrompts)
                ? { actionPrompts: raw.actionPrompts }
                : {}),
        };
        try {
            const result = await this.sendInteractiveHandler(raw.chatId, params);
            this.sendJson(res, 200, { ok: true, ...result });
        }
        catch (err) {
            const failure = channelError(err, [this.config.apiToken ?? '']);
            logger.error({ ...failure.body, chatId: raw.chatId }, 'sendInteractive handler error');
            this.sendJson(res, failure.status, failure.body);
        }
    }
    /**
     * GET /api/topic-stream — SSE endpoint for topic group message notifications.
     *
     * Issue #4031: Local apps connect to this endpoint to receive real-time
     * topic group message notifications via Server-Sent Events (SSE).
     * This replaces the originally planned WebSocket approach since the
     * WebSocketServerService was removed in Issue #2717.
     *
     * SSE is one-directional (server → client), which is exactly what's needed
     * for push notifications. No external dependencies required.
     */
    handleTopicStream(_req, res, _params) {
        // SSE requires HTTP/1.1 — set appropriate headers
        res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive',
            'X-Accel-Buffering': 'no',
        });
        // Send initial comment to establish connection
        res.write(': connected\n\n');
        // Track this client for broadcasting
        this.sseClients.add(res);
        this.startSseHeartbeat();
        logger.info({ clients: this.sseClients.size }, 'SSE client connected for topic notifications');
        // Remove client on disconnect
        res.on('close', () => {
            this.sseClients.delete(res);
            logger.info({ clients: this.sseClients.size }, 'SSE client disconnected from topic notifications');
        });
        return Promise.resolve();
    }
    /**
     * POST /api/upload-image handler (Issue #4279).
     *
     * Accepts `{ filePath, chatId? }` and delegates to the channel's uploadImage
     * capability (reads the local image and returns a Feishu image_key for card
     * embedding). Uses a local filePath (see handleUploadFile rationale: the
     * REST face is localhost-bound, co-located, exact REST API parity).
     * T-083 R3 (#5254): `chatId` (optional) carries the conversation/channel
     * attribution; with multiple Feishu apps configured the request uploads via
     * the owning channel's credentials instead of an arbitrary app.
     * Response: `{ ok: true, success, imageKey? }`.
     */
    async handleUploadImage(req, res, _params) {
        if (!this.uploadImageHandler) {
            this.sendJson(res, 503, { ok: false, message: 'uploadImage handler not configured' });
            return;
        }
        let body;
        try {
            body = await readBody(req);
        }
        catch {
            this.sendJson(res, 413, { ok: false, message: 'Request body too large (max 1 MB)' });
            return;
        }
        let parsed;
        try {
            parsed = JSON.parse(body);
        }
        catch {
            this.sendJson(res, 400, { ok: false, message: 'Invalid JSON body' });
            return;
        }
        if (typeof parsed !== 'object' ||
            parsed === null ||
            typeof parsed.filePath !== 'string') {
            this.sendJson(res, 400, { ok: false, message: 'Required field: filePath (string)' });
            return;
        }
        const raw = parsed;
        // Reject empty filePath early — symmetric with handlePush/handleSendMessage/handleUploadFile.
        // Without this, an empty filePath would fall through to the handler and throw a
        // messy ENOENT 500 instead of a clean 400.
        if (!raw.filePath) {
            this.sendJson(res, 400, { ok: false, message: 'filePath must be non-empty' });
            return;
        }
        // T-083 R3: optional chat attribution; type-check so a malformed value is a
        // clean 400 instead of a handler-side 500.
        const { chatId } = raw;
        if (chatId !== undefined && (typeof chatId !== 'string' || !chatId)) {
            this.sendJson(res, 400, { ok: false, message: 'chatId must be a non-empty string when provided' });
            return;
        }
        try {
            const result = await this.uploadImageHandler(raw.filePath, chatId);
            this.sendJson(res, 200, { ok: true, ...result });
        }
        catch (err) {
            logger.error({ err }, 'uploadImage handler error');
            const msg = err instanceof Error ? err.message : 'uploadImage failed';
            this.sendJson(res, 500, { ok: false, message: msg });
        }
    }
    /**
     * POST /api/mark-chat-responded handler (Issue #4281).
     *
     * Accepts `{ chatId, response: { selectedValue, responder, repliedAt } }` and
     * delegates to the channel's markChatResponded capability (temp-chat lifecycle,
     * Issue #1703). Mirrors the REST API markChatResponded method. Response:
     * `{ ok: true, success }`.
     */
    async handleMarkChatResponded(req, res, _params) {
        if (!this.markChatRespondedHandler) {
            this.sendJson(res, 503, { ok: false, message: 'markChatResponded handler not configured' });
            return;
        }
        let body;
        try {
            body = await readBody(req);
        }
        catch {
            this.sendJson(res, 413, { ok: false, message: 'Request body too large (max 1 MB)' });
            return;
        }
        let parsed;
        try {
            parsed = JSON.parse(body);
        }
        catch {
            this.sendJson(res, 400, { ok: false, message: 'Invalid JSON body' });
            return;
        }
        const raw = parsed;
        if (typeof raw !== 'object' || raw === null || typeof raw.chatId !== 'string' || !raw.chatId) {
            this.sendJson(res, 400, { ok: false, message: 'Required: chatId (non-empty string)' });
            return;
        }
        // REST is the trust boundary: validate the response payload shape that the
        // REST API path casts unchecked (mirror of normalizeMentions' rationale, #4279).
        const r = raw.response;
        if (typeof r !== 'object' ||
            r === null ||
            Array.isArray(r) ||
            typeof r.selectedValue !== 'string' ||
            typeof r.responder !== 'string' ||
            typeof r.repliedAt !== 'string') {
            this.sendJson(res, 400, {
                ok: false,
                message: 'Required: response { selectedValue (string), responder (string), repliedAt (string) }',
            });
            return;
        }
        try {
            const result = await this.markChatRespondedHandler(raw.chatId, {
                selectedValue: r.selectedValue,
                responder: r.responder,
                repliedAt: r.repliedAt,
            });
            this.sendJson(res, 200, { ok: true, ...result });
        }
        catch (err) {
            logger.error({ err, chatId: raw.chatId }, 'markChatResponded handler error');
            const msg = err instanceof Error ? err.message : 'markChatResponded failed';
            this.sendJson(res, 500, { ok: false, message: msg });
        }
    }
    /**
     * POST /api/self-sent/:messageId handler (#5504).
     *
     * Session-side tools that send with user identity (their own Feishu
     * credentials, not our bot app) register the message_id returned by their
     * send call right after it resolves. The Feishu echo of such a send arrives
     * as a sender_type='user' im.message.receive event, which the inbound
     * filters would otherwise feed back to the agent as a new user turn.
     * Registration should win that race: the echo is generated only after
     * Feishu processes the send, so a registration issued immediately after
     * the send response lands first in practice.
     */
    handleSelfSent(req, res, params) {
        if (!this.selfSentRegistrar) {
            this.sendJson(res, 503, { ok: false, message: 'Self-sent registrar not configured' });
            return Promise.resolve();
        }
        const messageId = params.messageId?.trim();
        if (!messageId) {
            this.sendJson(res, 400, { ok: false, message: 'Required: messageId path parameter' });
            return Promise.resolve();
        }
        // T-106: optional `?channel=<name>` scopes the registration to a named channel
        // so the echo is only filtered on the owning channel in multi-app deployments.
        // Omitting it preserves the legacy bare-id (single-app) behavior.
        const channelName = new URL(req.url ?? '/', `http://${req.headers.host}`).searchParams.get('channel')?.trim() || undefined;
        try {
            this.selfSentRegistrar(messageId, channelName);
            logger.debug({ messageId, channelName }, 'Registered self-sent message id');
            this.sendJson(res, 200, { ok: true, messageId });
        }
        catch (err) {
            logger.error({ err, messageId }, 'Self-sent registration error');
            this.sendJson(res, 500, { ok: false, message: 'Self-sent registration failed' });
        }
        return Promise.resolve();
    }
    /**
     * Send a JSON response.
     */
    sendJson(res, statusCode, body) {
        const json = JSON.stringify(body);
        res.writeHead(statusCode, {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(json),
        });
        res.end(json);
    }
}
/** Maximum request body size (1 MB). */
const MAX_BODY_SIZE = 1024 * 1024;
/**
 * Read the full request body from an IncomingMessage.
 *
 * Rejects if the body exceeds MAX_BODY_SIZE to prevent memory issues.
 */
function readBody(req) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let totalSize = 0;
        let tooLarge = false;
        req.on('data', (chunk) => {
            if (tooLarge) {
                return;
            }
            totalSize += chunk.length;
            if (totalSize > MAX_BODY_SIZE) {
                tooLarge = true;
                reject(new Error('Request body too large'));
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => {
            if (!tooLarge) {
                resolve(Buffer.concat(chunks).toString('utf-8'));
            }
        });
        req.on('error', reject);
    });
}
/**
 * Normalize the optional `mentions` field of POST /api/send-message.
 *
 * Returns:
 * - `undefined` when the field is absent (no mentions).
 * - the typed array when every element is `{ openId: string; name?: string }`.
 * - `null` when the field is present but malformed (caller responds 400).
 *
 * REST is the trust boundary, so this validates element shape even though the
 * REST API path casts `mentions` unchecked (Issue #4279).
 */
function normalizeMentions(raw) {
    if (raw === undefined) {
        return undefined;
    }
    if (!Array.isArray(raw)) {
        return null;
    }
    for (const m of raw) {
        if (typeof m !== 'object' ||
            m === null ||
            typeof m.openId !== 'string') {
            return null;
        }
    }
    return raw;
}

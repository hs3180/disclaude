/** HTTP client for DisclaudeService channel endpoints. Requires an explicit base URL and uses an optional bearer token for authenticated requests. */
import { createLogger } from '../utils/logger.js';
const logger = createLogger('ChannelApiClient');
/**
 * Validate the explicit DisclaudeService REST address shared by all clients.
 * Credentials are deliberately rejected in URLs so diagnostics and debug logs
 * cannot disclose them; bearer authentication uses the separate token option.
 */
export function normalizeChannelApiBaseUrl(value) {
    const raw = value.trim();
    if (!raw) {
        throw new Error('DisclaudeService REST address is required; pass --base-url or set DISCLAUDE_API_BASE_URL');
    }
    let url;
    try {
        url = new URL(raw);
    }
    catch {
        throw new Error(`Invalid DisclaudeService REST address: ${JSON.stringify(raw)}`);
    }
    if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password) {
        throw new Error('DisclaudeService REST address must be an absolute http(s) URL without credentials');
    }
    if (url.pathname !== '/' || url.search || url.hash) {
        throw new Error('DisclaudeService REST address must not include a path, query, or fragment');
    }
    return url.origin;
}
/** Default request timeout (30s), matching the REST API client default. */
const DEFAULT_TIMEOUT_MS = 30_000;
/**
 * Default deadline for upload routes (uploadFile/uploadImage) — Issue #5630.
 *
 * One upload request covers the FULL delivery chain server-side — Feishu
 * im.file/im.image create (upload) plus im.message create/reply (message
 * construction) — under a single REST roundtrip. The generic 30s deadline cut
 * that chain mid-flight (#5630: a 1.8MB PNG and a 551KB JPEG both timed out at
 * 30s with no delivery conclusion), so uploads get a chain-aware default.
 * Provisional value; per-call `timeoutMs` overrides it. Which phase is slow
 * (upload vs message create) is not yet measured — see server-side phase logs.
 */
export const DEFAULT_UPLOAD_TIMEOUT_MS = 120_000;
/**
 * Default response shape: strip the `ok` REST envelope (REST responses are
 * `{ ok: true, ...ChannelApiResponsePayload }`; REST API payloads are just the inner fields).
 */
const stripOk = (body) => {
    const { ok: _ok, ...rest } = body;
    return rest;
};
/**
 * `CHANNEL_API_REQUEST_FAILED` with the server's structured diagnostic fields
 * preserved alongside the message string (#5616). The message is byte-for-byte
 * the previous contract, so prefix-based classification keeps working.
 */
export class ChannelApiRequestError extends Error {
    failure;
    constructor(message, failure) {
        super(message);
        this.name = 'ChannelApiRequestError';
        this.failure = failure;
    }
}
/**
 * A request whose delivery outcome cannot be verified (Issue #5782): the
 * request left the client but no usable receipt came back — an unparseable
 * response body, a timeout, or a transport failure that cannot prove the
 * request was never accepted. The message keeps the `CHANNEL_API_*` prefix
 * contract byte-for-byte, so prefix-based classification is unchanged; the
 * class only carries the delivery conclusion for callers that must not
 * blindly retry.
 */
export class ChannelApiDeliveryUnknownError extends Error {
    /** Machine-readable conclusion: the delivery may or may not have happened. */
    deliveryStatus = 'unknown';
    constructor(message) {
        super(message);
        this.name = 'ChannelApiDeliveryUnknownError';
    }
}
/**
 * Transport failure codes that prove the request never reached the service
 * (connection refused, DNS failure, connect timeout, unreachable network).
 * Any other transport failure — a socket reset, a truncated response, a bare
 * `fetch failed` — may have happened after the request was sent (Issue #5782).
 */
const TRANSPORT_NEVER_REACHED_CODES = new Set([
    'ECONNREFUSED',
    'ENOTFOUND',
    'EAI_AGAIN',
    'EHOSTUNREACH',
    'ENETUNREACH',
    'UND_ERR_CONNECT_TIMEOUT',
]);
/** Default success: HTTP ok AND the REST `{ ok: true }` envelope. */
const defaultSuccess = (json, res) => res.ok && json.ok === true;
/**
 * Route table: REST API method → REST endpoint. Covers the 9 REST API methods:
 * - 8 channel methods + ping → #4279 Phase 1 endpoints (strip-ok shaping).
 * - pushToAgent → /api/push (REST {ok,message} → REST API {success}).
 */
const ROUTES = {
    // Channel methods (Issue #4279 Phase 1 endpoints). 8/9 routes are on `main`:
    // ping/sendMessage/sendCard/uploadFile/uploadImage/sendInteractive/tempChats
    // (PRs #4341/#4343/#4344/#4347/#4346/#4345/#4348) and markChatResponded
    // (Issue #4281 — port of the closed-unmerged PR #4342 blueprint).
    // ping returns `{ pong: true }` (no `ok` envelope) — see handlePing server-side.
    ping: { method: 'GET', path: '/api/ping', success: (json, res) => res.ok && json.pong === true },
    sendMessage: { method: 'POST', path: '/api/send-message' },
    sendCard: { method: 'POST', path: '/api/send-card' },
    requestPrivateInput: { method: 'POST', path: '/api/private-workflows' },
    // Issue #5549: standalone subtask entry. `agentTaskResult` may wait (up to an hour)
    // for the native turn to settle, so its caller passes an explicit timeoutMs.
    agentTaskStart: { method: 'POST', path: '/api/agent-tasks' },
    agentTaskResult: { method: 'POST', path: '/api/agent-tasks/result' },
    agentTaskStop: { method: 'POST', path: '/api/agent-tasks/stop' },
    // #5591 G1: the ask half of a task question; answers never travel through REST.
    askTaskQuestion: { method: 'POST', path: '/api/task-questions' },
    uploadFile: { method: 'POST', path: '/api/upload-file', timeoutMs: DEFAULT_UPLOAD_TIMEOUT_MS },
    uploadImage: { method: 'POST', path: '/api/upload-image', timeoutMs: DEFAULT_UPLOAD_TIMEOUT_MS },
    sendInteractive: { method: 'POST', path: '/api/send-interactive' },
    listTempChats: { method: 'GET', path: '/api/temp-chats' },
    markChatResponded: { method: 'POST', path: '/api/mark-chat-responded' },
    // pushToAgent → /api/push (REST returns {ok, message, profile?}; REST API expects {success})
    // Issue #4913: the bound runtime profile rides the response so creation-time
    // callers can confirm the first turn's runtime.
    pushToAgent: {
        method: 'POST',
        path: '/api/push',
        shape: (b) => ({ success: b.ok === true, ...(b.profile ? { profile: b.profile } : {}) }),
    },
};
export class ChannelApiClient {
    baseUrl;
    apiToken;
    constructor(opts) {
        this.baseUrl = normalizeChannelApiBaseUrl(opts.baseUrl);
        this.apiToken = opts.apiToken;
    }
    /**
     * Send a channel-method request via REST. Returns the REST API response payload
     * (the REST `{ ok, ...payload }` body with the `ok` envelope stripped).
     *
     * @param type - One of the CHANNEL_ROUTES keys (ping/sendMessage/...).
     * @param payload - The REST API request payload (sent as the JSON body for POST).
     * @param options - Optional timeoutMs.
     * @returns The response payload (e.g. `{ success: true, messageId: '...' }`).
     */
    async requestChannel(type, payload, options) {
        const route = ROUTES[type];
        if (!route) {
            throw new Error(`ChannelApiClient: unsupported method '${type}'`);
        }
        const path = route.pathBuilder ? route.pathBuilder(payload ?? {}) : (route.path ?? '');
        const url = `${this.baseUrl}${path}`;
        const headers = {};
        const init = { method: route.method, headers };
        if (route.method === 'POST') {
            headers['content-type'] = 'application/json';
            if (this.apiToken) {
                headers.authorization = `Bearer ${this.apiToken}`;
            }
            init.body = JSON.stringify(payload ?? {});
        }
        // Explicit per-call timeout > per-route default (upload chains, #5630) > 30s generic.
        const timeoutMs = options?.timeoutMs ?? route.timeoutMs ?? DEFAULT_TIMEOUT_MS;
        if (timeoutMs > 0) {
            init.signal = AbortSignal.timeout(timeoutMs);
        }
        logger.debug({ type, url, method: route.method }, 'ChannelApiClient request');
        let res;
        try {
            res = await fetch(url, init);
        }
        catch (err) {
            // Map REST transport failures onto the REST API error-prefix contract so the
            // shared `classifyError` (client-methods) tags them correctly:
            //   timeout        → CHANNEL_API_TIMEOUT        (→ "请求超时，稍后重试")
            //   conn refused…  → CHANNEL_API_NOT_AVAILABLE  (→ "disclaude service 未运行")
            // The method name is preserved in the message for debuggability.
            const msg = err instanceof Error ? err.message : String(err);
            const isTimeout = err instanceof Error &&
                (err.name === 'TimeoutError' || err.name === 'AbortError');
            const code = isTimeout ? 'CHANNEL_API_TIMEOUT' : 'CHANNEL_API_NOT_AVAILABLE';
            const message = `${code}: REST ${type} (${msg})`;
            // Issue #5782: a timeout, or a transport failure that cannot prove the
            // request never reached the service, leaves the delivery outcome unknown.
            const causeCode = err?.cause?.code;
            const neverReached = !isTimeout && typeof causeCode === 'string' && TRANSPORT_NEVER_REACHED_CODES.has(causeCode);
            throw neverReached ? new Error(message) : new ChannelApiDeliveryUnknownError(message);
        }
        let json;
        try {
            json = (await res.json());
        }
        catch {
            const message = `CHANNEL_API_REQUEST_FAILED: REST ${type} (invalid JSON response, status ${res.status})`;
            // Issue #5782: a 2xx/5xx body that is not JSON means the request was
            // accepted by the transport but its receipt is unusable — the service
            // may already have delivered. 3xx/4xx (except 408) are rejections
            // issued before any delivery, so they stay plain failures.
            const rejectedBeforeDelivery = res.status >= 300 && res.status < 500 && res.status !== 408;
            throw rejectedBeforeDelivery ? new Error(message) : new ChannelApiDeliveryUnknownError(message);
        }
        if (!(route.success ?? defaultSuccess)(json, res)) {
            const msg = json.message ?? `${type} failed (HTTP ${res.status})`;
            // #5616: keep the failure body's safe structured fields on the thrown
            // error so CLI layers can surface them without parsing the message.
            const failure = {
                ...(typeof json.diagnosticId === 'string' ? { diagnosticId: json.diagnosticId } : {}),
                ...(typeof json.upstreamStatus === 'number' ? { upstreamStatus: json.upstreamStatus } : {}),
                ...(typeof json.upstreamCode === 'number' ? { upstreamCode: json.upstreamCode } : {}),
                ...(json.diagnostics && typeof json.diagnostics === 'object' ? { diagnostics: json.diagnostics } : {}),
            };
            throw new ChannelApiRequestError(`CHANNEL_API_REQUEST_FAILED: REST ${type} (HTTP ${res.status}: ${msg})`, failure);
        }
        // Apply per-route response shaping (default: strip the `ok` envelope).
        return (route.shape ?? stripOk)(json);
    }
    /** Send a typed request to a channel endpoint. */
    async request(type, payload, options) {
        return await this.requestChannel(type, payload, options);
    }
    /** Probe HTTP liveness with GET /api/ping; this does not verify POST authorization. */
    async isAvailable() {
        try {
            const res = await fetch(`${this.baseUrl}/api/ping`, {
                method: 'GET',
                signal: AbortSignal.timeout(5000),
            });
            if (!res.ok) {
                return false;
            }
            const json = (await res.json());
            return json.pong === true;
        }
        catch (err) {
            logger.debug({ err }, 'ChannelApiClient health probe failed');
            return false;
        }
    }
}

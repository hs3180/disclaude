/**
 * Tests for HttpApiServer.
 *
 * Issue #3857 Phase 2: HTTP API server for disclaude service.
 *
 * These are pure unit tests: request handling is exercised by driving the
 * server's request handler directly with mock request/response objects. No
 * real TCP socket is bound, so the suite is independent of `localhost`
 * IPv4/IPv6 resolution order and never contends for ports (see Issue #4142
 * review: binding a real socket made these tests flaky).
 *
 * Only the `lifecycle` group binds a real socket (on 127.0.0.1, port 0) to
 * verify start()/stop()/isRunning(); it makes no HTTP roundtrips.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Readable } from 'node:stream';
import { EventEmitter } from 'node:events';
import { HttpApiServer, type StatusResponse, type PushResponse } from './http-api-server.js';
import { AgentTaskEntryError, type AgentTaskEntryErrorCode } from './agents/agent-task-entry.js';
import { TaskQuestionRequestError } from './goals/task-question-rest.js';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { AppError, ErrorCategory, ErrorSeverity, type TopicGroupMessageEvent } from '@disclaude/core';

/** Options for building a mock request. */
interface MockRequestOptions {
  method?: string;
  url?: string;
  headers?: Record<string, string>;
  body?: string;
}

/**
 * Mock IncomingMessage. Extends Readable so the body (if any) is delivered
 * naturally to any `on('data')` consumer (e.g. readBody), exactly like a real
 * request stream.
 */
class MockRequest extends Readable {
  readonly method: string;
  readonly url: string;
  readonly headers: Record<string, string>;

  constructor(opts: MockRequestOptions = {}) {
    super();
    this.method = opts.method ?? 'GET';
    this.url = opts.url ?? '/';
    this.headers = { host: '127.0.0.1', ...(opts.headers ?? {}) };
    if (opts.body !== undefined) {
      this.push(Buffer.from(opts.body));
    }
    this.push(null);
  }

  _read(): void {
    // No-op: pushes in the constructor drive the stream.
  }
}

/**
 * Mock ServerResponse. Captures the status code, headers, and body that the
 * handler writes, so tests can assert on them without a real socket.
 */
class MockResponse extends EventEmitter {
  statusCode = 200;
  readonly headers: Record<string, string> = {};
  private readonly chunks: Buffer[] = [];
  writableEnded = false;

  writeHead(status: number, headers?: Record<string, unknown>): void {
    this.statusCode = status;
    if (headers) {
      for (const [key, value] of Object.entries(headers)) {
        this.headers[key.toLowerCase()] = String(value);
      }
    }
  }

  setHeader(key: string, value: unknown): void {
    this.headers[key.toLowerCase()] = String(value);
  }

  write(chunk: unknown): boolean {
    if (this.writableEnded) {
      return false;
    }
    this.chunks.push(Buffer.from(typeof chunk === 'string' ? chunk : String(chunk)));
    return true;
  }

  end(chunk?: unknown): void {
    if (chunk !== undefined) {
      this.chunks.push(Buffer.from(typeof chunk === 'string' ? chunk : String(chunk)));
    }
    this.writableEnded = true;
    this.emit('finish');
  }

  get body(): string {
    return Buffer.concat(this.chunks).toString('utf-8');
  }
}

/** Drive the (private) request handler with a mock request and capture the response. */
async function dispatch(
  server: HttpApiServer,
  opts: MockRequestOptions
): Promise<{ statusCode: number; headers: Record<string, string>; body: string }> {
  const req = new MockRequest(opts) as unknown as IncomingMessage;
  const res = new MockResponse() as unknown as ServerResponse;
  // handleRequest is private; access it for unit testing without a socket.
  await (
    server as unknown as {
      handleRequest: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
    }
  ).handleRequest(req, res);
  const mockRes = res as unknown as MockResponse;
  return { statusCode: mockRes.statusCode, headers: mockRes.headers, body: mockRes.body };
}

describe('HttpApiServer', () => {
  let server: HttpApiServer;

  beforeEach(() => {
    server = new HttpApiServer({ port: 0, host: '127.0.0.1' });
    server.setInstanceId('test-node-1');
    // start() sets startTime; since we never start() here, seed it so uptime
    // assertions are meaningful.
    (server as unknown as { startTime: number }).startTime = Date.now() - 5000;
  });

  afterEach(() => {
    // If any test opened an SSE stream, its keepalive heartbeat interval is
    // running; stop it so it cannot keep the process alive (stop() is a no-op
    // when start() was never called).
    (server as unknown as { stopSseHeartbeat: () => void }).stopSseHeartbeat();
  });

  describe('POST /api/private-workflows', () => {
    const request = { chatId: 'chat', actorId: 'actor', sourceMessageId: 'source', workflow: {
      title: 'Task action', description: 'Agent-selected workflow', command: '/agent/consumer', args: ['task'],
    } };
    it('requires configured authentication and delegates a runtime workflow without config registration', async () => {
      const handler = vi.fn().mockResolvedValue({ actionId: 'one-use' });
      server.setPrivateWorkflowHandler(handler);
      const options = { method: 'POST', url: '/api/private-workflows', body: JSON.stringify(request) };
      expect((await dispatch(server, options)).statusCode).toBe(503);
      server = new HttpApiServer({ port: 0, apiToken: 'agent-token' });
      server.setPrivateWorkflowHandler(handler);
      expect((await dispatch(server, options)).statusCode).toBe(401);
      expect(handler).not.toHaveBeenCalled();
      const response = await dispatch(server, { ...options, headers: { authorization: 'Bearer agent-token' } });
      expect(response.statusCode).toBe(200);
      expect(handler).toHaveBeenCalledExactlyOnceWith(request);
      expect(JSON.parse(response.body)).toEqual({ ok: true, actionId: 'one-use' });
    });
    it('rejects malformed definitions and never reflects consumer failures', async () => {
      server = new HttpApiServer({ port: 0, apiToken: 'agent-token' });
      const handler = vi.fn().mockRejectedValue(new Error('synthetic-sensitive-error'));
      server.setPrivateWorkflowHandler(handler);
      const options = { method: 'POST', url: '/api/private-workflows', headers: { authorization: 'Bearer agent-token' } };
      expect((await dispatch(server, { ...options, body: JSON.stringify({ ...request, workflow: {} }) })).statusCode).toBe(400);
      expect(handler).not.toHaveBeenCalled();
      const response = await dispatch(server, { ...options, body: JSON.stringify(request) });
      expect(response.statusCode).toBe(500);
      expect(response.body).not.toContain('synthetic-sensitive-error');
    });
  });

  describe('POST /api/agent-tasks* (Issue #5549)', () => {
    const auth = { authorization: 'Bearer agent-token' };
    const start = { chatId: 'chat', task: 'summarize the notes', workingDirectory: 'notes', operationId: 'op-1' };
    const wired = () => {
      const entry = { start: vi.fn(), result: vi.fn(), stop: vi.fn() };
      server = new HttpApiServer({ port: 0, apiToken: 'agent-token' });
      server.setAgentTaskEntry(entry);
      return entry;
    };
    const codeOf = (body: string): string | undefined => (JSON.parse(body) as { code?: string }).code;

    it('starts executable work only with configured authentication, a wired entry and a bearer token', async () => {
      const entry = { start: vi.fn(), result: vi.fn(), stop: vi.fn() };
      server.setAgentTaskEntry(entry);
      const options = { method: 'POST', url: '/api/agent-tasks', headers: auth, body: JSON.stringify(start) };
      expect((await dispatch(server, options)).statusCode).toBe(503);
      server = new HttpApiServer({ port: 0, apiToken: 'agent-token' });
      expect((await dispatch(server, options)).statusCode).toBe(503);
      server.setAgentTaskEntry(entry);
      expect((await dispatch(server, { ...options, headers: {} })).statusCode).toBe(401);
      expect(entry.start).not.toHaveBeenCalled();
      // The body reaches the entry unchanged: identity keys are refused there, once, for REST and CLI alike.
      entry.start.mockResolvedValue({ id: 'task-1', state: 'running' });
      const response = await dispatch(server, options);
      expect(response.statusCode).toBe(200);
      expect(entry.start).toHaveBeenCalledExactlyOnceWith(start);
      expect(JSON.parse(response.body)).toEqual({ ok: true, id: 'task-1', state: 'running' });
    });

    it('refuses a body that is not a JSON object before reaching the entry', async () => {
      const entry = wired();
      const options = { method: 'POST', url: '/api/agent-tasks', headers: auth };
      expect((await dispatch(server, { ...options, body: '[]' })).statusCode).toBe(400);
      expect((await dispatch(server, { ...options, body: '"task"' })).statusCode).toBe(400);
      expect(entry.start).not.toHaveBeenCalled();
    });

    it('maps entry refusals to 400/403/404/503 with code+message and never reflects other failures', async () => {
      const entry = wired();
      const options = { method: 'POST', url: '/api/agent-tasks', headers: auth, body: JSON.stringify(start) };
      const cases: Array<[AgentTaskEntryErrorCode, number]> = [
        ['invalid-request', 400], ['project-unavailable', 400], ['directory-unavailable', 400],
        ['directory-outside-project', 400], ['rejected', 400], ['no-verified-turn', 403],
        ['not-found', 404], ['closing', 503],
      ];
      for (const [code, status] of cases) {
        entry.start.mockRejectedValueOnce(new AgentTaskEntryError(code, `refused: ${code}`));
        const response = await dispatch(server, options);
        expect(response.statusCode).toBe(status);
        expect(JSON.parse(response.body)).toEqual({ ok: false, code, message: `refused: ${code}` });
      }
      entry.start.mockRejectedValueOnce(new Error('synthetic-sensitive-error'));
      const response = await dispatch(server, options);
      expect(response.statusCode).toBe(500);
      expect(JSON.parse(response.body)).toEqual({ ok: false, code: 'internal', message: 'Agent task request failed' });
      expect(response.body).not.toContain('synthetic-sensitive-error');
    });

    it('result takes {chatId, id, wait?} only, forwards wait when given, and answers as the entry reports', async () => {
      const entry = wired();
      const options = { method: 'POST', url: '/api/agent-tasks/result', headers: auth };
      const refused = [
        { id: 'task-1' }, { chatId: 'chat' }, { chatId: 'chat', id: 'task-1', wait: -1 },
        { chatId: 'chat', id: 'task-1', wait: '5' }, { chatId: 'chat', id: 'task-1', actorId: 'forged' },
      ];
      for (const body of refused) {
        const response = await dispatch(server, { ...options, body: JSON.stringify(body) });
        expect(response.statusCode).toBe(400);
        expect(codeOf(response.body)).toBe('invalid-request');
      }
      expect(entry.result).not.toHaveBeenCalled();
      entry.result.mockResolvedValueOnce({ id: 'task-1', state: 'running' });
      expect(JSON.parse((await dispatch(server, { ...options, body: JSON.stringify({ chatId: 'chat', id: 'task-1' }) })).body))
        .toEqual({ ok: true, id: 'task-1', state: 'running' });
      expect(entry.result).toHaveBeenLastCalledWith('task-1', 'chat', {});
      const settled = { id: 'task-1', state: 'settled', outcome: 'succeeded', truncated: true, text: 'partial' };
      entry.result.mockResolvedValueOnce(settled);
      expect(JSON.parse((await dispatch(server, { ...options, body: JSON.stringify({ chatId: 'chat', id: 'task-1', wait: 2.5 }) })).body))
        .toEqual({ ok: true, ...settled });
      expect(entry.result).toHaveBeenLastCalledWith('task-1', 'chat', { wait: 2.5 });
      entry.result.mockRejectedValueOnce(new AgentTaskEntryError('not-found', 'no such task for this chat'));
      expect((await dispatch(server, { ...options, body: JSON.stringify({ chatId: 'other', id: 'task-1' }) })).statusCode).toBe(404);
    });

    it('stop takes {chatId, id} only and returns the entry verdict', async () => {
      const entry = wired();
      const options = { method: 'POST', url: '/api/agent-tasks/stop', headers: auth };
      expect((await dispatch(server, { ...options, body: JSON.stringify({ chatId: 'chat', id: 'task-1', wait: 1 }) })).statusCode).toBe(400);
      expect((await dispatch(server, { ...options, body: JSON.stringify({ id: 'task-1' }) })).statusCode).toBe(400);
      expect(entry.stop).not.toHaveBeenCalled();
      entry.stop.mockReturnValueOnce({ id: 'task-1', stopped: true });
      const response = await dispatch(server, { ...options, body: JSON.stringify({ chatId: 'chat', id: 'task-1' }) });
      expect(JSON.parse(response.body)).toEqual({ ok: true, id: 'task-1', stopped: true });
      expect(entry.stop).toHaveBeenCalledExactlyOnceWith('task-1', 'chat');
    });
  });

  describe('POST /api/task-questions (#5591 G1)', () => {
    const request = { chatId: 'chat', actorId: 'actor', projectRoot: '/tmp/project', sourceMessageId: 'om-source', question: 'Which dataset?' };
    const record = { version: 1, revision: 2, question: { ...request, id: 'host-generated', taskKey: 'goal-1' }, cancelled: false, delivery: 'delivered', wake: 'none', updatedAt: '2026-11-27T22:00:00.000Z' };
    it('requires configured authentication and delegates only a well-formed ask to the host', async () => {
      const ask = vi.fn().mockResolvedValue(record);
      const handlers = { ask };
      server.setTaskQuestionHandler(handlers);
      const options = { method: 'POST', url: '/api/task-questions', body: JSON.stringify(request) };
      const auth = { headers: { authorization: 'Bearer agent-token' } };
      expect((await dispatch(server, options)).statusCode).toBe(503);
      server = new HttpApiServer({ port: 0, apiToken: 'agent-token' });
      expect((await dispatch(server, { ...options, ...auth })).statusCode).toBe(503);
      server.setTaskQuestionHandler(handlers);
      expect((await dispatch(server, options)).statusCode).toBe(401);
      expect(ask).not.toHaveBeenCalled();
      const response = await dispatch(server, { ...options, ...auth });
      expect(response.statusCode).toBe(200);
      expect(ask).toHaveBeenCalledExactlyOnceWith(request);
      expect(JSON.parse(response.body)).toEqual({ ok: true, record });
    });
    it('rejects malformed or unverifiable bodies and reflects only the host admission verdict', async () => {
      server = new HttpApiServer({ port: 0, apiToken: 'agent-token' });
      const ask = vi.fn().mockRejectedValue(new Error('synthetic-sensitive-error'));
      server.setTaskQuestionHandler({ ask });
      const options = { method: 'POST', url: '/api/task-questions', headers: { authorization: 'Bearer agent-token' } };
      expect((await dispatch(server, { ...options, body: '{not json' })).statusCode).toBe(400);
      expect((await dispatch(server, { ...options, body: JSON.stringify({ ...request, actorId: undefined }) })).statusCode).toBe(400);
      expect((await dispatch(server, { ...options, body: JSON.stringify({ ...request, projectRoot: 'relative' }) })).statusCode).toBe(400);
      expect(ask).not.toHaveBeenCalled();
      const response = await dispatch(server, { ...options, body: JSON.stringify(request) });
      expect(response.statusCode).toBe(500);
      expect(response.body).not.toContain('synthetic-sensitive-error');
      ask.mockRejectedValueOnce(new TaskQuestionRequestError(409, 'rejected', 'No live Goal turn of this user and Project admits this task question'));
      const rejected = await dispatch(server, { ...options, body: JSON.stringify(request) });
      expect(rejected.statusCode).toBe(409);
      expect(JSON.parse(rejected.body)).toEqual({ ok: false, reason: 'rejected', message: 'No live Goal turn of this user and Project admits this task question' });
    });
  });

  describe('GET /api/status', () => {
    it('should return status ok', async () => {
      const { statusCode, body } = await dispatch(server, { method: 'GET', url: '/api/status' });
      expect(statusCode).toBe(200);

      const data = JSON.parse(body) as StatusResponse;
      expect(data.status).toBe('ok');
      expect(data.timestamp).toBeDefined();
      expect(data.instanceId).toBe('test-node-1');
      expect(data.uptime).toBeGreaterThanOrEqual(0);
      expect(data.version).toBeDefined();
    });

    it('includes the browser IPC lifecycle owned by the service', async () => {
      server.setBrowserIpcStatusProvider(() => ({ status: 'ready', pid: 7342 }));
      const { body } = await dispatch(server, { method: 'GET', url: '/api/status' });
      expect(JSON.parse(body)).toMatchObject({ browserIpc: { status: 'ready', pid: 7342 } });
      server.setBrowserIpcStatusProvider(() => ({ status: 'unavailable' }));
      const failed = await dispatch(server, { method: 'GET', url: '/api/status' });
      expect(JSON.parse(failed.body)).toMatchObject({ browserIpc: { status: 'unavailable' } });
    });

    it('should return JSON content type', async () => {
      const { headers } = await dispatch(server, { method: 'GET', url: '/api/status' });
      expect(headers['content-type']).toContain('application/json');
    });

    it('should increase uptime over time', async () => {
      // Drive the uptime clock with fake timers instead of a real 1100ms wall-
      // clock wait. uptime = floor((Date.now() - startTime) / 1000), so
      // advancing the fake clock past a second boundary increments it
      // deterministically — no host-load-dependent sleep (Issue #4394 test hygiene).
      vi.useFakeTimers();
      try {
        const { body: body1 } = await dispatch(server, { method: 'GET', url: '/api/status' });
        const data1 = JSON.parse(body1) as StatusResponse;

        vi.advanceTimersByTime(1100);

        const { body: body2 } = await dispatch(server, { method: 'GET', url: '/api/status' });
        const data2 = JSON.parse(body2) as StatusResponse;

        // 1100 > 1000 advances past exactly one second boundary, and startTime
        // is seeded 5000 ms before the fake clock starts, so the increment is
        // deterministically +1 (verifies the increase, not just non-decrease).
        expect(data2.uptime).toBe(data1.uptime + 1);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('GET /api/health/detailed (Issue #4718)', () => {
    it.each(['waiting_dns', 'connecting', 'reconnecting', 'stopped'])('reports %s as unready even after a successful outbound send (#5519)', async state => {
      server.setDeliveryHealthProvider(() => ({ status: 'healthy', attempts: 1, successes: 1, failures: 0 }));
      const connection = { state, healthy: false };
      server.setFeishuConnectionHealthProvider(() => ({ ...connection }));
      const unready = await dispatch(server, { method: 'GET', url: '/api/health/detailed' });
      expect(unready.statusCode).toBe(503);
      expect(JSON.parse(unready.body)).toMatchObject({ status: 'degraded', process: { status: 'healthy' },
        delivery: { status: 'healthy' }, feishuConnection: { state, healthy: false } });
      expect((await dispatch(server, { method: 'GET', url: '/api/ping' })).statusCode).toBe(200);
      expect((await dispatch(server, { method: 'GET', url: '/api/status' })).statusCode).toBe(200);
      connection.state = 'connected'; connection.healthy = true;
      const ready = await dispatch(server, { method: 'GET', url: '/api/health/detailed' });
      expect(ready.statusCode).toBe(200);
      expect(JSON.parse(ready.body)).toMatchObject({ feishuConnection: { state: 'connected', healthy: true } });
      server.setDeliveryHealthProvider(() => ({ status: 'degraded', attempts: 2, successes: 1, failures: 1 }));
      expect((await dispatch(server, { method: 'GET', url: '/api/health/detailed' })).statusCode).toBe(503);
    });

    it('reports unavailable registration while liveness remains available, then reflects recovery', async () => {
      server.setWeChatRegistrationHealthProvider(() => ({ status: 'degraded', reason: 'registry_unavailable' }));
      const degraded = await dispatch(server, { method: 'GET', url: '/api/health/detailed' });
      expect(degraded.statusCode).toBe(503);
      expect(JSON.parse(degraded.body)).toMatchObject({ process: { status: 'healthy' }, wechatRegistration: { status: 'degraded', reason: 'registry_unavailable' } });
      expect((await dispatch(server, { method: 'GET', url: '/api/status' })).statusCode).toBe(200);
      server.setWeChatRegistrationHealthProvider(() => ({ status: 'healthy' }));
      expect((await dispatch(server, { method: 'GET', url: '/api/health/detailed' })).statusCode).toBe(200);
    });

    it('reports the local process and delivery health without external probes', async () => {
      const { statusCode, body } = await dispatch(server, {
        method: 'GET',
        url: '/api/health/detailed',
      });
      const data = JSON.parse(body) as {
        status: string;
        process: { status: string; pid: number };
      };

      expect(statusCode).toBe(200);
      expect(data.status).toBe('healthy');
      expect(data.process.status).toBe('healthy');
      expect(data.process.pid).toBe(process.pid);
      expect(data).not.toHaveProperty('probes');
    });
  });

  describe('POST /api/upload-file (Issue #4279)', () => {
    const validBody = JSON.stringify({
      chatId: 'oc_test',
      filePath: '/tmp/report.pdf',
      threadId: 'om_root',
    });

    it('should delegate to the handler and return upload metadata', async () => {
      const mockHandler = vi.fn().mockResolvedValue({
        success: true,
        fileKey: 'file_v3_001',
        fileType: 'pdf',
        fileName: 'report.pdf',
        fileSize: 12345,
      });
      server.setUploadFileHandler(mockHandler);

      const { statusCode, body } = await dispatch(server, {
        method: 'POST',
        url: '/api/upload-file',
        headers: { 'content-type': 'application/json' },
        body: validBody,
      });

      expect(statusCode).toBe(200);
      const data = JSON.parse(body) as {
        ok?: boolean;
        success?: boolean;
        fileKey?: string;
        fileSize?: number;
      };
      expect(data.ok).toBe(true);
      expect(data.success).toBe(true);
      expect(data.fileKey).toBe('file_v3_001');
      expect(data.fileSize).toBe(12345);
      expect(mockHandler).toHaveBeenCalledWith('oc_test', '/tmp/report.pdf', 'om_root');
    });

    it('should return 503 when handler is not configured', async () => {
      const { statusCode } = await dispatch(server, {
        method: 'POST',
        url: '/api/upload-file',
        headers: { 'content-type': 'application/json' },
        body: validBody,
      });
      expect(statusCode).toBe(503);
    });

    it('should return 400 when filePath is missing', async () => {
      server.setUploadFileHandler(vi.fn());
      const { statusCode } = await dispatch(server, {
        method: 'POST',
        url: '/api/upload-file',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chatId: 'oc_test' }),
      });
      expect(statusCode).toBe(400);
    });

    it('should return 400 when chatId or filePath is empty', async () => {
      server.setUploadFileHandler(vi.fn());
      const { statusCode } = await dispatch(server, {
        method: 'POST',
        url: '/api/upload-file',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chatId: '', filePath: '' }),
      });
      expect(statusCode).toBe(400);
    });

    it('should return 500 when the handler throws', async () => {
      server.setUploadFileHandler(vi.fn().mockRejectedValue(new Error('file not found')));
      const { statusCode, body } = await dispatch(server, {
        method: 'POST',
        url: '/api/upload-file',
        headers: { 'content-type': 'application/json' },
        body: validBody,
      });
      expect(statusCode).toBe(500);
      expect(JSON.parse(body).message).toContain('file not found');
    });

    // Issue #5788 ①: a channel that rejects an oversize attachment LOCALLY
    // (before any platform call) must surface as a structured 413 carrying the
    // published ceiling — not as a generic 500 the caller would retry.
    it('should return 413 with the published limit when the channel rejects an oversize attachment (#5788)', async () => {
      const limitBytes = 20 * 1024 * 1024;
      server.setUploadFileHandler(vi.fn().mockRejectedValue(new AppError(
        'WeChat file exceeds the 20 MiB (20971520 bytes) attachment limit',
        ErrorCategory.VALIDATION,
        ErrorSeverity.WARN,
        {
          userMessage: `附件超过微信 20 MiB 上限(${limitBytes + 1} 字节),未发送`,
          context: { code: 'attachment_too_large', limitBytes, actualBytes: limitBytes + 1, channel: 'wechat' },
        },
      )));

      const { statusCode, body } = await dispatch(server, {
        method: 'POST',
        url: '/api/upload-file',
        headers: { 'content-type': 'application/json' },
        body: validBody,
      });

      expect(statusCode).toBe(413);
      const data = JSON.parse(body) as {
        ok: boolean;
        code: string;
        message: string;
        userMessage?: string;
        limitBytes: number;
        actualBytes: number;
        channel: string;
      };
      expect(data.ok).toBe(false);
      expect(data.code).toBe('attachment_too_large');
      expect(data.message).toContain('20 MiB');
      expect(data.userMessage).toContain('20 MiB');
      expect(data.limitBytes).toBe(limitBytes);
      expect(data.actualBytes).toBe(limitBytes + 1);
      expect(data.channel).toBe('wechat');
    });

    it('should keep 500 for AppErrors that are not the attachment ceiling (#5788)', async () => {
      server.setUploadFileHandler(vi.fn().mockRejectedValue(new AppError('cdn unreachable', ErrorCategory.UNKNOWN)));
      const { statusCode, body } = await dispatch(server, {
        method: 'POST',
        url: '/api/upload-file',
        headers: { 'content-type': 'application/json' },
        body: validBody,
      });
      expect(statusCode).toBe(500);
      expect(JSON.parse(body).message).toContain('cdn unreachable');
    });

    // Issue #5788 ②: the "completed, pending delivery" ledger is queryable, so a
    // caller can tell a refused attachment ("pending") from a delivered one.
    // "No ledger for this channel" (404) must never read as "nothing pending" (200 []).
    describe('GET /api/pending-deliveries', () => {
      const entry = {
        id: 'p-1', peer: 'peer-a', filePath: '/tmp/out.mp4', sha256: 'a'.repeat(64), fileName: 'out.mp4',
        kind: 'video' as const, bytes: 21 * 1024 * 1024, classification: 'platform_rejected' as const, apiCode: -2,
        diagnosticId: 'diag-1', createdAt: '2026-12-08T09:00:00.000Z', attempts: 0, status: 'pending' as const,
      };

      it('should list a channel ledger with the peer filter passed through (#5788)', async () => {
        const provider = vi.fn().mockResolvedValue([entry]);
        server.setPendingDeliveriesProvider(provider);
        const { statusCode, body } = await dispatch(server, { method: 'GET', url: '/api/pending-deliveries?channelId=wechat&peer=peer-a' });
        expect(statusCode).toBe(200);
        expect(provider).toHaveBeenCalledWith('wechat', 'peer-a');
        const data = JSON.parse(body) as { ok: boolean; channelId: string; deliveries: typeof entry[] };
        expect(data.ok).toBe(true);
        expect(data.channelId).toBe('wechat');
        expect(data.deliveries).toEqual([entry]);
        expect(data.deliveries[0].status).toBe('pending');
      });

      it('should distinguish an empty ledger (200 []) from a channel without one (404) (#5788)', async () => {
        server.setPendingDeliveriesProvider(vi.fn().mockResolvedValue([]));
        const empty = await dispatch(server, { method: 'GET', url: '/api/pending-deliveries?channelId=wechat' });
        expect(empty.statusCode).toBe(200);
        expect(JSON.parse(empty.body)).toEqual({ ok: true, channelId: 'wechat', deliveries: [] });

        server.setPendingDeliveriesProvider(vi.fn().mockResolvedValue(undefined));
        const unsupported = await dispatch(server, { method: 'GET', url: '/api/pending-deliveries?channelId=feishu:main' });
        expect(unsupported.statusCode).toBe(404);
        const data = JSON.parse(unsupported.body) as { ok: boolean; code: string; channelId: string };
        expect(data.ok).toBe(false);
        expect(data.code).toBe('channel_unsupported');
        expect(data.channelId).toBe('feishu:main');
      });

      it('should reject a request without channelId (400) and without a reader (503) (#5788)', async () => {
        const missing = await dispatch(server, { method: 'GET', url: '/api/pending-deliveries' });
        expect(missing.statusCode).toBe(400);
        expect(JSON.parse(missing.body).code).toBe('channel_required');

        server.setPendingDeliveriesProvider(vi.fn());
        (server as unknown as { pendingDeliveriesProvider?: unknown }).pendingDeliveriesProvider = undefined;
        const unavailable = await dispatch(server, { method: 'GET', url: '/api/pending-deliveries?channelId=wechat' });
        expect(unavailable.statusCode).toBe(503);
      });

      it('should surface a ledger read failure as 500 without inventing a delivery state (#5788)', async () => {
        server.setPendingDeliveriesProvider(vi.fn().mockRejectedValue(new Error('Cannot read WeChat pending-delivery.json')));
        const { statusCode, body } = await dispatch(server, { method: 'GET', url: '/api/pending-deliveries?channelId=wechat' });
        expect(statusCode).toBe(500);
        expect(JSON.parse(body)).toEqual({ ok: false, message: 'Cannot read WeChat pending-delivery.json' });
      });
    });

    it('should include messageId in the response when the handler confirms delivery (#5630)', async () => {
      const mockHandler = vi.fn().mockResolvedValue({
        success: true,
        fileKey: 'file_v3_001',
        fileType: 'pdf',
        fileName: 'report.pdf',
        fileSize: 12345,
        messageId: 'om_777',
      });
      server.setUploadFileHandler(mockHandler);

      const { statusCode, body } = await dispatch(server, {
        method: 'POST',
        url: '/api/upload-file',
        headers: { 'content-type': 'application/json' },
        body: validBody,
      });

      expect(statusCode).toBe(200);
      expect(JSON.parse(body).messageId).toBe('om_777');
    });

    // Issue #5630: retry-safe uploads. A client deadline can expire while the
    // upload+send chain is still running server-side; same-key retries must not
    // start a second delivery.
    describe('idempotencyKey (Issue #5630)', () => {
      const post = (server: HttpApiServer, payload: Record<string, unknown>) =>
        dispatch(server, {
          method: 'POST',
          url: '/api/upload-file',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        });

      it('joins a concurrent same-key retry into the in-flight upload (one handler call)', async () => {
        let release: (value: { success: boolean; fileKey: string; fileType: string; fileName: string; fileSize: number; messageId: string }) => void;
        const gate = new Promise<{ success: boolean; fileKey: string; fileType: string; fileName: string; fileSize: number; messageId: string }>(resolve => {
          release = resolve;
        });
        const mockHandler = vi.fn().mockImplementation(() => gate);
        server.setUploadFileHandler(mockHandler);
        const payload = { chatId: 'oc_test', filePath: '/tmp/report.pdf', threadId: 'om_root', idempotencyKey: 'idem-A' };

        const first = post(server, payload);
        // Wait until the first request is actually inside the handler, then
        // fire the same-key retry while the upload is still in flight.
        await vi.waitFor(() => expect(mockHandler).toHaveBeenCalledTimes(1));
        const second = post(server, payload);
        release!({
          success: true, fileKey: 'file_v3_002', fileType: 'pdf', fileName: 'report.pdf', fileSize: 12345, messageId: 'om_1',
        });

        const [a, b] = await Promise.all([first, second]);
        expect(mockHandler).toHaveBeenCalledTimes(1);
        expect(a.statusCode).toBe(200);
        expect(b.statusCode).toBe(200);
        expect(JSON.parse(a.body).messageId).toBe('om_1');
        expect(JSON.parse(b.body).messageId).toBe('om_1');
      });

      it('replays a remembered same-key success without re-invoking the handler', async () => {
        const mockHandler = vi.fn().mockResolvedValue({
          success: true, fileKey: 'file_v3_003', fileType: 'pdf', fileName: 'report.pdf', fileSize: 12345, messageId: 'om_2',
        });
        server.setUploadFileHandler(mockHandler);
        const payload = { chatId: 'oc_test', filePath: '/tmp/report.pdf', idempotencyKey: 'idem-B' };

        const first = await post(server, payload);
        const second = await post(server, payload);

        expect(first.statusCode).toBe(200);
        expect(second.statusCode).toBe(200);
        expect(mockHandler).toHaveBeenCalledTimes(1);
        expect(JSON.parse(second.body).messageId).toBe('om_2');
      });

      it('re-executes a same-key retry after a failed first attempt (failures are not memoized)', async () => {
        const mockHandler = vi.fn()
          .mockRejectedValueOnce(new Error('feishu unavailable'))
          .mockResolvedValueOnce({
            success: true, fileKey: 'file_v3_004', fileType: 'pdf', fileName: 'report.pdf', fileSize: 12345, messageId: 'om_3',
          });
        server.setUploadFileHandler(mockHandler);
        const payload = { chatId: 'oc_test', filePath: '/tmp/report.pdf', idempotencyKey: 'idem-C' };

        const first = await post(server, payload);
        const second = await post(server, payload);

        expect(first.statusCode).toBe(500);
        expect(second.statusCode).toBe(200);
        expect(mockHandler).toHaveBeenCalledTimes(2);
        expect(JSON.parse(second.body).messageId).toBe('om_3');
      });

      it('runs different keys and different targets independently', async () => {
        const mockHandler = vi.fn().mockResolvedValue({
          success: true, fileKey: 'file_v3_005', fileType: 'pdf', fileName: 'report.pdf', fileSize: 12345, messageId: 'om_4',
        });
        server.setUploadFileHandler(mockHandler);

        await post(server, { chatId: 'oc_test', filePath: '/tmp/report.pdf', idempotencyKey: 'idem-D' });
        await post(server, { chatId: 'oc_test', filePath: '/tmp/report.pdf', idempotencyKey: 'idem-E' });
        // Same key but a different target file is a different operation — no replay.
        await post(server, { chatId: 'oc_test', filePath: '/tmp/other.pdf', idempotencyKey: 'idem-D' });

        expect(mockHandler).toHaveBeenCalledTimes(3);
      });

      it('treats a missing or blank key as a plain non-idempotent upload', async () => {
        const mockHandler = vi.fn().mockResolvedValue({
          success: true, fileKey: 'file_v3_006', fileType: 'pdf', fileName: 'report.pdf', fileSize: 12345,
        });
        server.setUploadFileHandler(mockHandler);

        await post(server, { chatId: 'oc_test', filePath: '/tmp/report.pdf' });
        await post(server, { chatId: 'oc_test', filePath: '/tmp/report.pdf', idempotencyKey: '   ' });

        expect(mockHandler).toHaveBeenCalledTimes(2);
      });
    });
  });

  describe('POST /api/upload-image (Issue #4279)', () => {
    const validBody = JSON.stringify({ filePath: '/tmp/img.png' });

    it('should delegate to the handler and return imageKey', async () => {
      const mockHandler = vi.fn().mockResolvedValue({ success: true, imageKey: 'img_v3_001' });
      server.setUploadImageHandler(mockHandler);

      const { statusCode, body } = await dispatch(server, {
        method: 'POST',
        url: '/api/upload-image',
        headers: { 'content-type': 'application/json' },
        body: validBody,
      });

      expect(statusCode).toBe(200);
      const data = JSON.parse(body) as { ok?: boolean; success?: boolean; imageKey?: string };
      expect(data.ok).toBe(true);
      expect(data.success).toBe(true);
      expect(data.imageKey).toBe('img_v3_001');
      // T-083 R3: chatId stays optional; absent → undefined second arg.
      expect(mockHandler).toHaveBeenCalledWith('/tmp/img.png', undefined);
    });

    it('should forward the chat attribution to the handler (T-083 R3)', async () => {
      const mockHandler = vi.fn().mockResolvedValue({ success: true, imageKey: 'img_v3_002' });
      server.setUploadImageHandler(mockHandler);

      const { statusCode } = await dispatch(server, {
        method: 'POST',
        url: '/api/upload-image',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ filePath: '/tmp/img.png', chatId: 'feishu:work:oc_1' }),
      });

      expect(statusCode).toBe(200);
      expect(mockHandler).toHaveBeenCalledWith('/tmp/img.png', 'feishu:work:oc_1');
    });

    it.each([
      ['non-string', 42],
      ['empty', ''],
    ])('should return 400 when chatId is %s', async (_label, chatId) => {
      const mockHandler = vi.fn();
      server.setUploadImageHandler(mockHandler);
      const { statusCode, body } = await dispatch(server, {
        method: 'POST',
        url: '/api/upload-image',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ filePath: '/tmp/img.png', chatId }),
      });
      expect(statusCode).toBe(400);
      expect(JSON.parse(body).message).toContain('chatId');
      expect(mockHandler).not.toHaveBeenCalled();
    });

    it('should return 503 when handler is not configured', async () => {
      const { statusCode } = await dispatch(server, {
        method: 'POST',
        url: '/api/upload-image',
        headers: { 'content-type': 'application/json' },
        body: validBody,
      });
      expect(statusCode).toBe(503);
    });

    it('should return 400 when filePath is missing', async () => {
      server.setUploadImageHandler(vi.fn());
      const { statusCode } = await dispatch(server, {
        method: 'POST',
        url: '/api/upload-image',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      expect(statusCode).toBe(400);
    });

    it('should return 400 when filePath is an empty string', async () => {
      const mockHandler = vi.fn();
      server.setUploadImageHandler(mockHandler);
      const { statusCode, body } = await dispatch(server, {
        method: 'POST',
        url: '/api/upload-image',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ filePath: '' }),
      });
      expect(statusCode).toBe(400);
      expect(JSON.parse(body).message).toContain('non-empty');
      // Empty filePath must not fall through to the handler (avoids messy ENOENT 500).
      expect(mockHandler).not.toHaveBeenCalled();
    });

    it('should return 500 when the handler throws', async () => {
      server.setUploadImageHandler(vi.fn().mockRejectedValue(new Error('image too large')));
      const { statusCode, body } = await dispatch(server, {
        method: 'POST',
        url: '/api/upload-image',
        headers: { 'content-type': 'application/json' },
        body: validBody,
      });
      expect(statusCode).toBe(500);
      expect(JSON.parse(body).message).toContain('image too large');
    });
  });

  describe('GET /api/ping (Issue #4279)', () => {
    it('should return pong ok', async () => {
      const { statusCode, body } = await dispatch(server, { method: 'GET', url: '/api/ping' });
      expect(statusCode).toBe(200);

      const data = JSON.parse(body) as { pong: boolean };
      expect(data.pong).toBe(true);
    });

    it('should return JSON content type', async () => {
      const { headers } = await dispatch(server, { method: 'GET', url: '/api/ping' });
      expect(headers['content-type']).toContain('application/json');
    });
  });

  describe('POST /api/send-message (Issue #4279)', () => {
    it.each(['/api/send-message', '/api/send-interactive'])('preserves safe provider rejection details for %s', async url => {
      const error = Object.assign(new Error('Request failed with status code 400'), {
        config: { headers: { Authorization: 'Bearer private-config-secret' } },
        response: { status: 400, data: { code: 99991663, msg: 'chat id is invalid; access_token=private-body-secret',
          secret: 'private-extra-field' } },
      });
      const handler = vi.fn().mockRejectedValue(error);
      if (url === '/api/send-message') {server.setSendMessageHandler(handler);}
      else {server.setSendInteractiveHandler(handler);}
      const { statusCode, body } = await dispatch(server, { method: 'POST', url,
        body: JSON.stringify({ chatId: 'oc_invalid', text: 'probe', question: 'probe', options: [{ text: 'ok', value: 'ok' }] }) });
      expect(statusCode).toBe(400);
      expect(JSON.parse(body)).toMatchObject({ ok: false, upstreamStatus: 400, upstreamCode: 99991663,
        diagnosticId: expect.any(String), message: expect.stringContaining('chat id is invalid') });
      for (const secret of ['private-config-secret', 'private-body-secret', 'private-extra-field']) {expect(body).not.toContain(secret);}
    });
    it('should delegate to the handler and return success + messageId', async () => {
      const mockHandler = vi.fn().mockResolvedValue({ success: true, messageId: 'om_123' });
      server.setSendMessageHandler(mockHandler);

      const { statusCode, body } = await dispatch(server, {
        method: 'POST',
        url: '/api/send-message',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          chatId: 'oc_test',
          text: 'hi',
          threadId: 'om_root',
          mentions: [{ openId: 'ou_a' }],
        }),
      });

      expect(statusCode).toBe(200);
      const data = JSON.parse(body) as { ok?: boolean; success?: boolean; messageId?: string };
      expect(data.ok).toBe(true);
      expect(data.success).toBe(true);
      expect(data.messageId).toBe('om_123');
      expect(mockHandler).toHaveBeenCalledWith('oc_test', 'hi', 'om_root', [{ openId: 'ou_a' }]);
    });

    it('should return 503 when handler is not configured', async () => {
      const { statusCode } = await dispatch(server, {
        method: 'POST',
        url: '/api/send-message',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chatId: 'oc_test', text: 'hi' }),
      });
      expect(statusCode).toBe(503);
    });

    it('should return 400 when text is missing', async () => {
      server.setSendMessageHandler(vi.fn());
      const { statusCode } = await dispatch(server, {
        method: 'POST',
        url: '/api/send-message',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chatId: 'oc_test' }),
      });
      expect(statusCode).toBe(400);
    });

    it('should return 400 when chatId is missing', async () => {
      server.setSendMessageHandler(vi.fn());
      const { statusCode } = await dispatch(server, {
        method: 'POST',
        url: '/api/send-message',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'hi' }),
      });
      expect(statusCode).toBe(400);
    });

    it('should return 400 when chatId or text is empty', async () => {
      server.setSendMessageHandler(vi.fn());
      const { statusCode } = await dispatch(server, {
        method: 'POST',
        url: '/api/send-message',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chatId: '', text: '' }),
      });
      expect(statusCode).toBe(400);
    });

    it('should return 400 when a mention is malformed', async () => {
      server.setSendMessageHandler(vi.fn());
      const { statusCode } = await dispatch(server, {
        method: 'POST',
        url: '/api/send-message',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chatId: 'oc_test', text: 'hi', mentions: [{ name: 'no-open-id' }] }),
      });
      expect(statusCode).toBe(400);
    });

    it('should return 500 when the handler throws', async () => {
      server.setSendMessageHandler(vi.fn().mockRejectedValue(new Error('channel offline')));
      const { statusCode, body } = await dispatch(server, {
        method: 'POST',
        url: '/api/send-message',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chatId: 'oc_test', text: 'hi' }),
      });
      expect(statusCode).toBe(500);
      expect(JSON.parse(body).message).toContain('channel offline');
    });
  });

  describe('POST /api/send-card (Issue #4279)', () => {
    const card = { config: { wide_screen_mode: true }, elements: [] };
    const validBody = JSON.stringify({
      chatId: 'oc_test',
      card,
      threadId: 'om_root',
      description: 'hi',
    });

    it('should delegate to the handler and return success', async () => {
      const mockHandler = vi.fn().mockResolvedValue({ success: true });
      server.setSendCardHandler(mockHandler);

      const { statusCode, body } = await dispatch(server, {
        method: 'POST',
        url: '/api/send-card',
        headers: { 'content-type': 'application/json' },
        body: validBody,
      });

      expect(statusCode).toBe(200);
      const data = JSON.parse(body) as { ok?: boolean; success?: boolean };
      expect(data.ok).toBe(true);
      expect(data.success).toBe(true);
      expect(mockHandler).toHaveBeenCalledWith('oc_test', card, 'om_root', 'hi');
    });

    it('should return 503 when handler is not configured', async () => {
      const { statusCode } = await dispatch(server, {
        method: 'POST',
        url: '/api/send-card',
        headers: { 'content-type': 'application/json' },
        body: validBody,
      });
      expect(statusCode).toBe(503);
    });

    it('should return 400 when card is missing', async () => {
      server.setSendCardHandler(vi.fn());
      const { statusCode } = await dispatch(server, {
        method: 'POST',
        url: '/api/send-card',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chatId: 'oc_test' }),
      });
      expect(statusCode).toBe(400);
    });

    it('should return 400 when chatId is missing', async () => {
      server.setSendCardHandler(vi.fn());
      const { statusCode } = await dispatch(server, {
        method: 'POST',
        url: '/api/send-card',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ card }),
      });
      expect(statusCode).toBe(400);
    });

    it('should return 500 when the handler throws', async () => {
      server.setSendCardHandler(vi.fn().mockRejectedValue(new Error('card rejected')));
      const { statusCode, body } = await dispatch(server, {
        method: 'POST',
        url: '/api/send-card',
        headers: { 'content-type': 'application/json' },
        body: validBody,
      });
      expect(statusCode).toBe(500);
      expect(JSON.parse(body).message).toContain('card rejected');
    });
  });

  describe('POST /api/send-interactive (Issue #4279)', () => {
    const validBody = JSON.stringify({
      chatId: 'oc_test',
      question: 'approve?',
      options: [{ text: '✅ Approve', value: 'approve', type: 'primary' }],
      title: 'Review',
      threadRootId: 'om_topic_root',
      idempotencyKey: 'codex-followup:om_source',
      actionPrompts: { approve: 'approved' },
    });

    it('should delegate to the handler and return success + messageId', async () => {
      const mockHandler = vi.fn().mockResolvedValue({ success: true, messageId: 'om_123' });
      server.setSendInteractiveHandler(mockHandler);

      const { statusCode, body } = await dispatch(server, {
        method: 'POST',
        url: '/api/send-interactive',
        headers: { 'content-type': 'application/json' },
        body: validBody,
      });

      expect(statusCode).toBe(200);
      const data = JSON.parse(body) as { ok?: boolean; success?: boolean; messageId?: string };
      expect(data.ok).toBe(true);
      expect(data.success).toBe(true);
      expect(data.messageId).toBe('om_123');
      expect(mockHandler).toHaveBeenCalledTimes(1);
      expect(mockHandler.mock.calls[0]![0]).toBe('oc_test');
      expect(mockHandler.mock.calls[0]![1].question).toBe('approve?');
      expect(mockHandler.mock.calls[0]![1].threadRootId).toBe('om_topic_root');
      expect(mockHandler.mock.calls[0]![1].idempotencyKey).toBe('codex-followup:om_source');
    });

    it('should return 503 when handler is not configured', async () => {
      const { statusCode } = await dispatch(server, {
        method: 'POST',
        url: '/api/send-interactive',
        headers: { 'content-type': 'application/json' },
        body: validBody,
      });
      expect(statusCode).toBe(503);
    });

    it('should return 400 when options is missing/empty', async () => {
      server.setSendInteractiveHandler(vi.fn());
      const { statusCode } = await dispatch(server, {
        method: 'POST',
        url: '/api/send-interactive',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chatId: 'oc_test', question: 'q', options: [] }),
      });
      expect(statusCode).toBe(400);
    });

    it('should return 500 when the handler throws', async () => {
      server.setSendInteractiveHandler(vi.fn().mockRejectedValue(new Error('not supported')));
      const { statusCode, body } = await dispatch(server, {
        method: 'POST',
        url: '/api/send-interactive',
        headers: { 'content-type': 'application/json' },
        body: validBody,
      });
      expect(statusCode).toBe(500);
      expect(JSON.parse(body).message).toContain('not supported');
    });

    it('should drop actionPrompts when it is an array (typeof object, but not a record)', async () => {
      // `typeof [] === 'object'`; the shallow check must not let arrays through.
      const mockHandler = vi.fn().mockResolvedValue({ success: true, messageId: 'om_arr' });
      server.setSendInteractiveHandler(mockHandler);
      const { statusCode } = await dispatch(server, {
        method: 'POST',
        url: '/api/send-interactive',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          chatId: 'oc_test',
          question: 'q',
          options: [{ text: '✅', value: 'ok' }],
          actionPrompts: [['approve', 'x']],
        }),
      });
      expect(statusCode).toBe(200);
      const forwarded = mockHandler.mock.calls[0]![1] as { actionPrompts?: unknown };
      expect(forwarded.actionPrompts).toBeUndefined();
    });
  });

  describe('GET /api/temp-chats (Issue #4279)', () => {
    it('should delegate to the handler and return the chat list', async () => {
      const mockHandler = vi.fn().mockResolvedValue({
        success: true,
        chats: [
          {
            chatId: 'oc_t1',
            createdAt: '2026-07-16T00:00:00Z',
            expiresAt: '2026-07-16T01:00:00Z',
            responded: false,
          },
        ],
      });
      server.setListTempChatsHandler(mockHandler);

      const { statusCode, body } = await dispatch(server, {
        method: 'GET',
        url: '/api/temp-chats',
      });

      expect(statusCode).toBe(200);
      const data = JSON.parse(body) as {
        ok?: boolean;
        success?: boolean;
        chats?: Array<{ chatId: string }>;
      };
      expect(data.ok).toBe(true);
      expect(data.success).toBe(true);
      expect(data.chats).toHaveLength(1);
      expect(data.chats![0].chatId).toBe('oc_t1');
    });

    it('should return 503 when handler is not configured', async () => {
      const { statusCode } = await dispatch(server, { method: 'GET', url: '/api/temp-chats' });
      expect(statusCode).toBe(503);
    });

    it('should return 500 when the handler throws', async () => {
      server.setListTempChatsHandler(vi.fn().mockRejectedValue(new Error('store offline')));
      const { statusCode, body } = await dispatch(server, {
        method: 'GET',
        url: '/api/temp-chats',
      });
      expect(statusCode).toBe(500);
      expect(JSON.parse(body).message).toContain('store offline');
    });
  });

  describe('POST /api/mark-chat-responded (Issue #4281)', () => {
    const validBody = JSON.stringify({
      chatId: 'oc_t1',
      response: {
        selectedValue: 'approve',
        responder: 'ou_user',
        repliedAt: '2026-08-23T00:00:00Z',
      },
    });

    it('should delegate to the handler and return success', async () => {
      const mockHandler = vi.fn().mockResolvedValue({ success: true });
      server.setMarkChatRespondedHandler(mockHandler);

      const { statusCode, body } = await dispatch(server, {
        method: 'POST',
        url: '/api/mark-chat-responded',
        headers: { 'content-type': 'application/json' },
        body: validBody,
      });

      expect(statusCode).toBe(200);
      const data = JSON.parse(body) as { ok?: boolean; success?: boolean };
      expect(data.ok).toBe(true);
      expect(data.success).toBe(true);
      expect(mockHandler).toHaveBeenCalledTimes(1);
      expect(mockHandler.mock.calls[0]![0]).toBe('oc_t1');
      expect(mockHandler.mock.calls[0]![1]).toEqual({
        selectedValue: 'approve',
        responder: 'ou_user',
        repliedAt: '2026-08-23T00:00:00Z',
      });
    });

    it('should return 503 when handler is not configured', async () => {
      const { statusCode } = await dispatch(server, {
        method: 'POST',
        url: '/api/mark-chat-responded',
        headers: { 'content-type': 'application/json' },
        body: validBody,
      });
      expect(statusCode).toBe(503);
    });

    it('should return 400 when response payload is malformed (missing field)', async () => {
      server.setMarkChatRespondedHandler(vi.fn());
      const { statusCode, body } = await dispatch(server, {
        method: 'POST',
        url: '/api/mark-chat-responded',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chatId: 'oc_t1', response: { selectedValue: 'x', responder: 'y' } }),
      });
      expect(statusCode).toBe(400);
      expect(JSON.parse(body).message).toContain('repliedAt');
    });

    it('should return 400 when chatId is missing or empty', async () => {
      server.setMarkChatRespondedHandler(vi.fn());
      const missing = await dispatch(server, {
        method: 'POST',
        url: '/api/mark-chat-responded',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ response: { selectedValue: 'x', responder: 'y', repliedAt: 'z' } }),
      });
      expect(missing.statusCode).toBe(400);

      const empty = await dispatch(server, {
        method: 'POST',
        url: '/api/mark-chat-responded',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          chatId: '',
          response: { selectedValue: 'x', responder: 'y', repliedAt: 'z' },
        }),
      });
      expect(empty.statusCode).toBe(400);
    });

    it('should return 500 when the handler throws', async () => {
      server.setMarkChatRespondedHandler(
        vi.fn().mockRejectedValue(new Error('not supported by this channel'))
      );
      const { statusCode, body } = await dispatch(server, {
        method: 'POST',
        url: '/api/mark-chat-responded',
        headers: { 'content-type': 'application/json' },
        body: validBody,
      });
      expect(statusCode).toBe(500);
      expect(JSON.parse(body).message).toContain('not supported');
    });
  });

  describe('POST /api/self-sent/:messageId (Issue #5504)', () => {
    it('registers the path-parameter message id via the registrar', async () => {
      const registrar = vi.fn();
      server.setSelfSentRegistrar(registrar);

      const { statusCode, body } = await dispatch(server, {
        method: 'POST',
        url: '/api/self-sent/om_abc123',
      });

      expect(statusCode).toBe(200);
      expect(JSON.parse(body)).toEqual({ ok: true, messageId: 'om_abc123' });
      expect(registrar).toHaveBeenCalledExactlyOnceWith('om_abc123', undefined);
    });

    it('passes the optional ?channel= ownership param through to the registrar (T-106)', async () => {
      const registrar = vi.fn();
      server.setSelfSentRegistrar(registrar);

      const { statusCode } = await dispatch(server, {
        method: 'POST',
        url: '/api/self-sent/om_multi1?channel=work',
      });

      expect(statusCode).toBe(200);
      expect(registrar).toHaveBeenCalledExactlyOnceWith('om_multi1', 'work');
    });

    it('should return 503 when the registrar is not configured', async () => {
      const { statusCode } = await dispatch(server, {
        method: 'POST',
        url: '/api/self-sent/om_abc123',
      });
      expect(statusCode).toBe(503);
    });

    it('requires the Bearer token when apiToken is configured', async () => {
      const registrar = vi.fn();
      server = new HttpApiServer({ port: 0, apiToken: 'agent-token' });
      server.setSelfSentRegistrar(registrar);

      const unauthorized = await dispatch(server, {
        method: 'POST',
        url: '/api/self-sent/om_secret1',
      });
      expect(unauthorized.statusCode).toBe(401);
      expect(registrar).not.toHaveBeenCalled();

      const authorized = await dispatch(server, {
        method: 'POST',
        url: '/api/self-sent/om_secret1',
        headers: { authorization: 'Bearer agent-token' },
      });
      expect(authorized.statusCode).toBe(200);
      expect(registrar).toHaveBeenCalledExactlyOnceWith('om_secret1', undefined);
    });
  });

  describe('unknown routes', () => {
    it('should return 404 for unknown paths', async () => {
      const { statusCode, body } = await dispatch(server, { method: 'GET', url: '/unknown' });
      expect(statusCode).toBe(404);

      const data = JSON.parse(body) as { error: string };
      expect(data.error).toBe('Not found');
    });

    it('should return 404 for unknown API paths', async () => {
      const { statusCode } = await dispatch(server, { method: 'GET', url: '/api/unknown' });
      expect(statusCode).toBe(404);
    });
  });

  describe('HTTP method matching', () => {
    it('should return 404 for POST to GET-only route', async () => {
      const { statusCode } = await dispatch(server, { method: 'POST', url: '/api/status' });
      expect(statusCode).toBe(404);
    });
  });

  describe('POST /api/push', () => {
    it('should return 503 when push handler is not configured', async () => {
      // No pushHandler set on this server.
      const { statusCode, body } = await dispatch(server, {
        method: 'POST',
        url: '/api/push',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chatId: 'oc_test', message: 'hello' }),
      });

      expect(statusCode).toBe(503);
      const data = JSON.parse(body) as PushResponse;
      expect(data.ok).toBe(false);
      expect(data.message).toContain('not configured');
    });

    it('should accept push and call handler', async () => {
      const mockHandler = vi.fn().mockResolvedValue(undefined);
      server.setPushHandler(mockHandler);

      const { statusCode, body } = await dispatch(server, {
        method: 'POST',
        url: '/api/push',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chatId: 'oc_test', message: 'hello world' }),
      });

      expect(statusCode).toBe(200);
      const data = JSON.parse(body) as PushResponse;
      expect(data.ok).toBe(true);
      expect(data.message).toBe('Push accepted');
      expect(mockHandler).toHaveBeenCalledWith('oc_test', 'hello world');
    });

    it('should return 400 for invalid JSON', async () => {
      server.setPushHandler(vi.fn());

      const { statusCode, body } = await dispatch(server, {
        method: 'POST',
        url: '/api/push',
        headers: { 'content-type': 'application/json' },
        body: 'not json',
      });

      expect(statusCode).toBe(400);
      const data = JSON.parse(body) as PushResponse;
      expect(data.ok).toBe(false);
      expect(data.message).toContain('Invalid JSON');
    });

    it('should return 400 for missing chatId', async () => {
      server.setPushHandler(vi.fn());

      const { statusCode, body } = await dispatch(server, {
        method: 'POST',
        url: '/api/push',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ message: 'hello' }),
      });

      expect(statusCode).toBe(400);
      const data = JSON.parse(body) as PushResponse;
      expect(data.ok).toBe(false);
      expect(data.message).toContain('Required fields');
    });

    it('should return 400 for missing message', async () => {
      server.setPushHandler(vi.fn());

      const { statusCode, body } = await dispatch(server, {
        method: 'POST',
        url: '/api/push',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chatId: 'oc_test' }),
      });

      expect(statusCode).toBe(400);
      const data = JSON.parse(body) as PushResponse;
      expect(data.ok).toBe(false);
      expect(data.message).toContain('Required fields');
    });

    it('should return 500 when handler throws', async () => {
      server.setPushHandler(() => Promise.reject(new Error('Agent not found')));

      const { statusCode, body } = await dispatch(server, {
        method: 'POST',
        url: '/api/push',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chatId: 'oc_test', message: 'hello' }),
      });

      expect(statusCode).toBe(500);
      const data = JSON.parse(body) as PushResponse;
      expect(data.ok).toBe(false);
      expect(data.message).toContain('Agent not found');
    });

    it('should return 400 for empty chatId', async () => {
      server.setPushHandler(vi.fn());

      const { statusCode, body } = await dispatch(server, {
        method: 'POST',
        url: '/api/push',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chatId: '', message: 'hello' }),
      });

      expect(statusCode).toBe(400);
      const data = JSON.parse(body) as PushResponse;
      expect(data.ok).toBe(false);
      expect(data.message).toContain('non-empty');
    });

    it('should return 400 for empty message', async () => {
      server.setPushHandler(vi.fn());

      const { statusCode, body } = await dispatch(server, {
        method: 'POST',
        url: '/api/push',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chatId: 'oc_test', message: '' }),
      });

      expect(statusCode).toBe(400);
      const data = JSON.parse(body) as PushResponse;
      expect(data.ok).toBe(false);
      expect(data.message).toContain('non-empty');
    });

    it('should return 413 for oversized body', async () => {
      server.setPushHandler(vi.fn());

      const { statusCode, body } = await dispatch(server, {
        method: 'POST',
        url: '/api/push',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chatId: 'oc_test', message: 'x'.repeat(1024 * 1024 + 1) }),
      });

      expect(statusCode).toBe(413);
      const data = JSON.parse(body) as PushResponse;
      expect(data.ok).toBe(false);
      expect(data.message).toContain('too large');
    });
  });

  describe('POST /api/push runtime binding + POST /api/agent-runtime (#4913)', () => {
    const activeProfile = { agentBackend: 'codex', model: 'gpt-5.2-codex', reasoningEffort: 'high' };

    it('binds the declared runtime BEFORE routing the first prompt and echoes the profile', async () => {
      const pushHandler = vi.fn().mockResolvedValue(undefined);
      server.setPushHandler(pushHandler);
      const declarer = vi.fn().mockResolvedValue({ ok: true, active: activeProfile });
      server.setRuntimeProfileDeclarer(declarer);

      const { statusCode, body } = await dispatch(server, {
        method: 'POST',
        url: '/api/push',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chatId: 'oc_new_group', message: 'first prompt', runtime: { harness: 'codex', model: 'gpt-5.2-codex', reasoningEffort: 'high' } }),
      });

      expect(statusCode).toBe(200);
      const data = JSON.parse(body) as { ok: boolean; profile?: typeof activeProfile };
      expect(data.ok).toBe(true);
      expect(data.profile).toEqual(activeProfile);
      // Binding precedes prompt delivery.
      expect(declarer).toHaveBeenCalledExactlyOnceWith('oc_new_group', { harness: 'codex', model: 'gpt-5.2-codex', reasoningEffort: 'high' }, 'http-push');
      expect(pushHandler).toHaveBeenCalledExactlyOnceWith('oc_new_group', 'first prompt');
      const [declarerOrder] = declarer.mock.invocationCallOrder;
      const [pushOrder] = pushHandler.mock.invocationCallOrder;
      expect(declarerOrder).toBeLessThan(pushOrder);
    });

    it('rejects the push without delivering the prompt when resolution fails (422)', async () => {
      const pushHandler = vi.fn().mockResolvedValue(undefined);
      server.setPushHandler(pushHandler);
      server.setRuntimeProfileDeclarer(
        vi.fn().mockResolvedValue({ ok: false, error: 'unknown harness: grok' })
      );

      const { statusCode, body } = await dispatch(server, {
        method: 'POST',
        url: '/api/push',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chatId: 'oc_new_group', message: 'first prompt', runtime: { harness: 'grok' } }),
      });

      expect(statusCode).toBe(422);
      const data = JSON.parse(body) as { ok: boolean; message: string };
      expect(data.ok).toBe(false);
      expect(data.message).toContain('unknown harness');
      expect(pushHandler).not.toHaveBeenCalled();
    });

    it('returns 503 for a runtime declaration when no declarer is configured', async () => {
      server.setPushHandler(vi.fn().mockResolvedValue(undefined));

      const { statusCode } = await dispatch(server, {
        method: 'POST',
        url: '/api/push',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chatId: 'oc_test', message: 'hi', runtime: { harness: 'codex', model: 'gpt-5.2-codex' } }),
      });
      expect(statusCode).toBe(503);
    });

    it('validates a declaration via POST /api/agent-runtime without persisting (200 + profile)', async () => {
      const declarer = vi.fn().mockResolvedValue({ ok: true, active: activeProfile });
      server.setRuntimeProfileDeclarer(declarer);

      const { statusCode, body } = await dispatch(server, {
        method: 'POST',
        url: '/api/agent-runtime',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chatId: 'oc_probe', runtime: { harness: 'codex', model: 'gpt-5.2-codex', reasoningEffort: 'high' } }),
      });

      expect(statusCode).toBe(200);
      const data = JSON.parse(body) as { ok: boolean; profile?: typeof activeProfile };
      expect(data.ok).toBe(true);
      expect(data.profile).toEqual(activeProfile);
      // Validate-only: persist=false is passed through.
      expect(declarer).toHaveBeenCalledExactlyOnceWith('oc_probe', { harness: 'codex', model: 'gpt-5.2-codex', reasoningEffort: 'high' }, 'agent-runtime-validate', { persist: false });
    });

    it('answers 422 with the actionable error for an incompatible /api/agent-runtime declaration', async () => {
      server.setRuntimeProfileDeclarer(
        vi.fn().mockResolvedValue({ ok: false, error: 'reasoning effort is not supported by harness claude (supported: codex)' })
      );

      const { statusCode, body } = await dispatch(server, {
        method: 'POST',
        url: '/api/agent-runtime',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ runtime: { harness: 'claude', model: 'sonnet', reasoningEffort: 'high' } }),
      });

      expect(statusCode).toBe(422);
      const data = JSON.parse(body) as { ok: boolean; message: string };
      expect(data.ok).toBe(false);
      expect(data.message).toContain('not supported');
    });

    it('returns 400 when /api/agent-runtime body lacks the runtime field', async () => {
      server.setRuntimeProfileDeclarer(vi.fn());

      const { statusCode, body } = await dispatch(server, {
        method: 'POST',
        url: '/api/agent-runtime',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chatId: 'oc_x' }),
      });

      expect(statusCode).toBe(400);
      const data = JSON.parse(body) as { ok: boolean; message: string };
      expect(data.message).toContain('Required field: runtime');
    });
  });

  describe('API Token authentication (Issue #3857)', () => {
    const testToken = 'test-secret-token-123';
    let authServer: HttpApiServer;

    beforeEach(() => {
      authServer = new HttpApiServer({ port: 0, host: '127.0.0.1', apiToken: testToken });
      authServer.setPushHandler(vi.fn().mockResolvedValue(undefined));
    });

    afterEach(() => {
      (authServer as unknown as { stopSseHeartbeat: () => void }).stopSseHeartbeat();
    });

    it('should allow GET /api/status without token', async () => {
      const { statusCode } = await dispatch(authServer, { method: 'GET', url: '/api/status' });
      expect(statusCode).toBe(200);
    });

    it('should reject POST /api/push without token', async () => {
      const { statusCode, body } = await dispatch(authServer, {
        method: 'POST',
        url: '/api/push',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chatId: 'oc_test', message: 'hello' }),
      });

      expect(statusCode).toBe(401);
      const data = JSON.parse(body) as { error: string };
      expect(data.error).toBe('Unauthorized');
    });

    it('should reject POST /api/push with wrong token', async () => {
      const { statusCode } = await dispatch(authServer, {
        method: 'POST',
        url: '/api/push',
        headers: { 'content-type': 'application/json', authorization: 'Bearer wrong-token' },
        body: JSON.stringify({ chatId: 'oc_test', message: 'hello' }),
      });

      expect(statusCode).toBe(401);
    });

    it('should accept POST /api/push with correct token', async () => {
      const { statusCode, body } = await dispatch(authServer, {
        method: 'POST',
        url: '/api/push',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${testToken}` },
        body: JSON.stringify({ chatId: 'oc_test', message: 'hello' }),
      });

      expect(statusCode).toBe(200);
      const data = JSON.parse(body) as PushResponse;
      expect(data.ok).toBe(true);
    });
  });

  describe('GET /api/topic-stream (SSE) — Issue #4031', () => {
    it('should return SSE headers on connect', async () => {
      const { statusCode, headers } = await dispatch(server, {
        method: 'GET',
        url: '/api/topic-stream',
      });

      expect(statusCode).toBe(200);
      expect(headers['content-type']).toBe('text/event-stream');
      expect(headers['cache-control']).toBe('no-cache');
      expect(headers['x-accel-buffering']).toBe('no');
    });

    it('should send initial comment on connect', async () => {
      const { body } = await dispatch(server, { method: 'GET', url: '/api/topic-stream' });
      expect(body).toContain(': connected');
    });

    it('should broadcast TopicGroupMessageEvent to connected SSE client', async () => {
      // Connect a mock SSE client (registers it in the server's sseClients).
      const res = new MockResponse();
      const req = new MockRequest({
        method: 'GET',
        url: '/api/topic-stream',
      }) as unknown as IncomingMessage;
      await (
        server as unknown as {
          handleRequest: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
        }
      ).handleRequest(req, res as unknown as ServerResponse);

      const event: TopicGroupMessageEvent = {
        type: 'topic_group_message',
        chatId: 'oc_test_chat',
        rootId: 'om_root',
        threadId: 'om_thread',
        sender: { name: 'TestUser' },
        content: 'Hello from topic',
        isReply: false,
        timestamp: new Date().toISOString(),
      };

      server.broadcastTopicEvent(event);

      const { body } = res;
      expect(body).toContain('data: ');
      const dataLine = body.split('\n').find((line) => line.startsWith('data: '));
      expect(dataLine).toBeDefined();
      const parsed = JSON.parse((dataLine as string).slice(6)) as TopicGroupMessageEvent;
      expect(parsed.type).toBe('topic_group_message');
      expect(parsed.chatId).toBe('oc_test_chat');
      expect(parsed.content).toBe('Hello from topic');
    });

    it('should handle no connected clients gracefully', () => {
      // No SSE client connected on this fresh server.
      expect(() => {
        server.broadcastTopicEvent({
          type: 'topic_group_message',
          chatId: 'oc_test',
          rootId: 'om_root',
          threadId: 'om_thread',
          sender: {},
          content: 'test',
          isReply: false,
          timestamp: new Date().toISOString(),
        });
      }).not.toThrow();
    });
  });

  describe('lifecycle', () => {
    // These verify start()/stop()/isRunning() and necessarily bind a real
    // socket — but on 127.0.0.1 with an OS-assigned port (port 0) and without
    // making any HTTP roundtrip, so they are deterministic and port-conflict
    // free regardless of localhost IPv4/IPv6 ordering.
    let lifecycleServer: HttpApiServer;

    beforeEach(async () => {
      lifecycleServer = new HttpApiServer({ port: 0, host: '127.0.0.1' });
      lifecycleServer.setInstanceId('test-lifecycle');
      await lifecycleServer.start();
    });

    afterEach(async () => {
      await lifecycleServer.stop();
    });

    it('should report running after start', () => {
      expect(lifecycleServer.isRunning).toBe(true);
    });

    it('should expose the OS-assigned port after starting with port 0', () => {
      const address = lifecycleServer.getAddress();
      expect(address?.host).toBe('127.0.0.1');
      expect(address?.port).toBeGreaterThan(0);
    });

    it('should handle start when already running', async () => {
      // Already started in beforeEach — calling start again should be a no-op.
      await lifecycleServer.start();
      expect(lifecycleServer.isRunning).toBe(true);
    });

    it('should report not running after stop', async () => {
      await lifecycleServer.stop();
      expect(lifecycleServer.isRunning).toBe(false);
    });

    it('should handle stop when already stopped', async () => {
      await lifecycleServer.stop();
      // Stopping again should be a no-op.
      await lifecycleServer.stop();
      expect(lifecycleServer.isRunning).toBe(false);
    });
  });

  describe('GET /api/schedule/occurrences (Issue #5763)', () => {
    it('validates taskId/at, forwards them and returns the record — or null when the ledger cannot answer', async () => {
      const record = { taskId: 'morning-report', scheduledFor: '2026-11-25T00:00:00.000Z', status: 'missed', delivery: 'not-applicable' };
      const handler = vi.fn().mockResolvedValueOnce(record).mockResolvedValueOnce(undefined);
      server.setOccurrenceQueryHandler(handler);
      expect((await dispatch(server, { method: 'GET', url: '/api/schedule/occurrences?taskId=morning-report' })).statusCode).toBe(400);
      expect((await dispatch(server, { method: 'GET', url: '/api/schedule/occurrences?taskId=morning-report&at=yesterday' })).statusCode).toBe(400);
      expect(handler).not.toHaveBeenCalled();
      const response = await dispatch(server, { method: 'GET', url: '/api/schedule/occurrences?taskId=morning-report&at=2026-11-25T08:00:00%2B08:00' });
      expect(response.statusCode).toBe(200);
      expect(handler).toHaveBeenCalledExactlyOnceWith({ taskId: 'morning-report', at: '2026-11-25T08:00:00+08:00' });
      expect(JSON.parse(response.body)).toEqual({ ok: true, occurrence: record });
      // Ledger cannot answer (not wired / no start evidence) → explicit null, never an invented status.
      const absent = await dispatch(server, { method: 'GET', url: '/api/schedule/occurrences?taskId=morning-report&at=2026-11-25T00:00:00Z' });
      expect(JSON.parse(absent.body)).toEqual({ ok: true, occurrence: null });
      server = new HttpApiServer({ port: 0, host: '127.0.0.1' });
      expect((await dispatch(server, { method: 'GET', url: '/api/schedule/occurrences?taskId=morning-report&at=2026-11-25T00:00:00Z' })).statusCode).toBe(503);
    });
    it('is token-gated (schedule outcome data, not a health check)', async () => {
      server = new HttpApiServer({ port: 0, apiToken: 'agent-token' });
      const handler = vi.fn().mockResolvedValue(undefined);
      server.setOccurrenceQueryHandler(handler);
      expect((await dispatch(server, { method: 'GET', url: '/api/schedule/occurrences?taskId=t&at=2026-11-25T00:00:00Z' })).statusCode).toBe(401);
      expect(handler).not.toHaveBeenCalled();
    });
  });

  describe('GET /api/history/query (Issue #5603)', () => {
    it('requires the provider, validates params and forwards the query', async () => {
      const handler = vi.fn().mockResolvedValue({ chatId: 'chat-1', days: [], totalMessages: 0, truncatedByLimit: false });
      server.setHistoryQueryHandler(handler);
      // Missing chat parameter is rejected before touching the provider.
      expect((await dispatch(server, { method: 'GET', url: '/api/history/query' })).statusCode).toBe(400);
      expect(handler).not.toHaveBeenCalled();
      const response = await dispatch(server, { method: 'GET', url: '/api/history/query?chat=chat-1&days=3&limit=10&junk=x' });
      expect(response.statusCode).toBe(200);
      expect(handler).toHaveBeenCalledExactlyOnceWith({ chatId: 'chat-1', days: 3, limit: 10 });
      expect(JSON.parse(response.body)).toEqual({ ok: true, chatId: 'chat-1', days: [], totalMessages: 0, truncatedByLimit: false });
      // Non-numeric or non-positive days/limit are dropped rather than failing.
      await dispatch(server, { method: 'GET', url: '/api/history/query?chat=chat-1&days=-2&limit=abc' });
      expect(handler).toHaveBeenLastCalledWith({ chatId: 'chat-1' });
      // No provider wired → 503, matching the channel-capabilities contract.
      server = new HttpApiServer({ port: 0, host: '127.0.0.1' });
      expect((await dispatch(server, { method: 'GET', url: '/api/history/query?chat=chat-1' })).statusCode).toBe(503);
    });
    it('is token-gated despite being a GET route (conversation content, not a health check)', async () => {
      server = new HttpApiServer({ port: 0, apiToken: 'agent-token' });
      const handler = vi.fn().mockResolvedValue({ chatId: 'chat-1', days: [], totalMessages: 0, truncatedByLimit: false });
      server.setHistoryQueryHandler(handler);
      expect((await dispatch(server, { method: 'GET', url: '/api/history/query?chat=chat-1' })).statusCode).toBe(401);
      expect(handler).not.toHaveBeenCalled();
      const response = await dispatch(server, { method: 'GET', url: '/api/history/query?chat=chat-1', headers: { authorization: 'Bearer agent-token' } });
      expect(response.statusCode).toBe(200);
      // A plain GET health route on the same server stays token-exempt.
      expect((await dispatch(server, { method: 'GET', url: '/api/ping' })).statusCode).toBe(200);
    });
  });

  describe('POST /api/channel-types/apply (#5745 r2 S4)', () => {
    it('answers 503 when unwired, delegates to the apply handler, and tolerates empty bodies', async () => {
      expect((await dispatch(server, { method: 'POST', url: '/api/channel-types/apply' })).statusCode).toBe(503);

      const handler = vi.fn().mockResolvedValue({
        applied: ['demo'],
        failed: [{ type: 'broken', reason: 'module not found' }],
      });
      server.setChannelTypeApplyHandler(handler);
      const response = await dispatch(server, { method: 'POST', url: '/api/channel-types/apply' });
      expect(response.statusCode).toBe(200);
      // Partial failure stays a completed apply: the split is reported, not failed wholesale.
      expect(JSON.parse(response.body)).toEqual({
        ok: true,
        applied: ['demo'],
        failed: [{ type: 'broken', reason: 'module not found' }],
      });
      expect(handler).toHaveBeenCalledExactlyOnceWith();
      // The endpoint takes no parameters; an explicit empty object body is fine, a non-object is not.
      expect((await dispatch(server, { method: 'POST', url: '/api/channel-types/apply', body: JSON.stringify({}) })).statusCode).toBe(200);
      expect((await dispatch(server, { method: 'POST', url: '/api/channel-types/apply', body: JSON.stringify([1]) })).statusCode).toBe(400);
      expect((await dispatch(server, { method: 'POST', url: '/api/channel-types/apply', body: 'not json' })).statusCode).toBe(400);
    });

    it('is token-gated as a state-changing POST route', async () => {
      server = new HttpApiServer({ port: 0, apiToken: 'agent-token' });
      const handler = vi.fn().mockResolvedValue({ applied: [], failed: [] });
      server.setChannelTypeApplyHandler(handler);
      expect((await dispatch(server, { method: 'POST', url: '/api/channel-types/apply' })).statusCode).toBe(401);
      expect(handler).not.toHaveBeenCalled();
      const response = await dispatch(server, { method: 'POST', url: '/api/channel-types/apply', headers: { authorization: 'Bearer agent-token' } });
      expect(response.statusCode).toBe(200);
    });

    it('maps a throwing handler to a 500 with the failure message', async () => {
      server.setChannelTypeApplyHandler(vi.fn().mockRejectedValue(new Error('registry locked')));
      const response = await dispatch(server, { method: 'POST', url: '/api/channel-types/apply' });
      expect(response.statusCode).toBe(500);
      expect(JSON.parse(response.body).message).toContain('registry locked');
    });
  });

  describe('research watch routes (T-089 rework, #5197)', () => {
    const statusPayload = { running: false, registrations: [], docs: {}, recentErrors: [] };
    function controller(overrides: Partial<import('./research/watch-service.js').ResearchCommentWatchService> = {}) {
      return {
        start: vi.fn().mockResolvedValue({ started: true, status: statusPayload }),
        stop: vi.fn().mockResolvedValue(statusPayload),
        status: vi.fn().mockResolvedValue(statusPayload),
        register: vi.fn().mockResolvedValue({ ok: true, data: { docToken: 'doxcnA', docType: 'docx', chatId: 'oc_c', registeredAt: '2026-11-06T00:00:00.000Z', identity: 'user' } }),
        unregister: vi.fn().mockResolvedValue({ removed: true }),
        ...overrides,
      };
    }

    it('start/stop delegate to the controller; unwired servers answer 503', async () => {
      expect((await dispatch(server, { method: 'POST', url: '/api/research/watch/start' })).statusCode).toBe(503);
      expect((await dispatch(server, { method: 'POST', url: '/api/research/watch/stop' })).statusCode).toBe(503);
      expect((await dispatch(server, { method: 'GET', url: '/api/research/watch/status' })).statusCode).toBe(503);
      expect((await dispatch(server, { method: 'POST', url: '/api/research/watch/register' })).statusCode).toBe(503);
      expect((await dispatch(server, { method: 'POST', url: '/api/research/watch/unregister' })).statusCode).toBe(503);

      const ctl = controller();
      server.setResearchWatchController(ctl);
      const started = await dispatch(server, { method: 'POST', url: '/api/research/watch/start', body: JSON.stringify({ intervalSec: 300 }) });
      expect(started.statusCode).toBe(200);
      expect(JSON.parse(started.body)).toEqual({ ok: true, started: true, watch: statusPayload });
      expect(ctl.start).toHaveBeenCalledExactlyOnceWith({ pollIntervalMs: 300_000 });

      const stopped = await dispatch(server, { method: 'POST', url: '/api/research/watch/stop' });
      expect(stopped.statusCode).toBe(200);
      expect(JSON.parse(stopped.body)).toEqual({ ok: true, watch: statusPayload });
      // Empty/absent bodies are valid for start/stop.
      expect(ctl.stop).toHaveBeenCalledExactlyOnceWith();
    });

    it('start validates intervalSec and rejects non-object bodies', async () => {
      server.setResearchWatchController(controller());
      expect((await dispatch(server, { method: 'POST', url: '/api/research/watch/start', body: JSON.stringify({ intervalSec: 0 }) })).statusCode).toBe(400);
      expect((await dispatch(server, { method: 'POST', url: '/api/research/watch/start', body: JSON.stringify([1]) })).statusCode).toBe(400);
      expect((await dispatch(server, { method: 'POST', url: '/api/research/watch/start', body: 'not json' })).statusCode).toBe(400);
    });

    it('status is token-gated despite being GET (registrations + checkpoint payload)', async () => {
      server = new HttpApiServer({ port: 0, apiToken: 'agent-token' });
      const ctl = controller();
      server.setResearchWatchController(ctl);
      expect((await dispatch(server, { method: 'GET', url: '/api/research/watch/status' })).statusCode).toBe(401);
      expect(ctl.status).not.toHaveBeenCalled();
      const response = await dispatch(server, { method: 'GET', url: '/api/research/watch/status', headers: { authorization: 'Bearer agent-token' } });
      expect(response.statusCode).toBe(200);
      expect(JSON.parse(response.body)).toEqual({ ok: true, watch: statusPayload });
    });

    it('register validates required fields and forwards optional ones', async () => {
      const ctl = controller();
      server.setResearchWatchController(ctl);
      expect((await dispatch(server, { method: 'POST', url: '/api/research/watch/register', body: JSON.stringify({ chatId: 'oc_c' }) })).statusCode).toBe(400);
      expect((await dispatch(server, { method: 'POST', url: '/api/research/watch/register', body: JSON.stringify({ docToken: 'doxcnA', chatId: 7 }) })).statusCode).toBe(400);
      expect((await dispatch(server, { method: 'POST', url: '/api/research/watch/register', body: JSON.stringify({ docToken: 'doxcnA', chatId: 'oc_c', projectName: 3 }) })).statusCode).toBe(400);
      expect(ctl.register).not.toHaveBeenCalled();

      const response = await dispatch(server, {
        method: 'POST',
        url: '/api/research/watch/register',
        body: JSON.stringify({ docToken: 'doxcnA', chatId: 'oc_c', docType: 'docx', projectName: 'P', registeredBy: 'ou_u', identity: 'user' }),
      });
      expect(response.statusCode).toBe(200);
      expect(ctl.register).toHaveBeenCalledExactlyOnceWith({ docToken: 'doxcnA', chatId: 'oc_c', docType: 'docx', projectName: 'P', registeredBy: 'ou_u', identity: 'user' });
      expect(JSON.parse(response.body).ok).toBe(true);
    });

    it('register maps a registry refusal to a 400 with its message', async () => {
      server.setResearchWatchController(controller({
        register: vi.fn().mockResolvedValue({ ok: false, error: '监控登记数已达上限 128,先取消不需要的文档' }),
      } as Partial<import('./research/watch-service.js').ResearchCommentWatchService>));
      const response = await dispatch(server, { method: 'POST', url: '/api/research/watch/register', body: JSON.stringify({ docToken: 'doxcnA', chatId: 'oc_c' }) });
      expect(response.statusCode).toBe(400);
      expect(JSON.parse(response.body).message).toContain('已达上限');
    });

    it('unregister requires docToken and forwards removals', async () => {
      const ctl = controller();
      server.setResearchWatchController(ctl);
      expect((await dispatch(server, { method: 'POST', url: '/api/research/watch/unregister', body: JSON.stringify({}) })).statusCode).toBe(400);
      const response = await dispatch(server, { method: 'POST', url: '/api/research/watch/unregister', body: JSON.stringify({ docToken: 'doxcnA' }) });
      expect(response.statusCode).toBe(200);
      expect(ctl.unregister).toHaveBeenCalledExactlyOnceWith('doxcnA');
      expect(JSON.parse(response.body)).toEqual({ ok: true, removed: true });
    });
  });
});

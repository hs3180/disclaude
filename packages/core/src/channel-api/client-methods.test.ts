/**
 * Tests for client-methods — the REST API convenience methods.
 *
 * These functions (sendMessage, sendCard, uploadFile, etc.) are the primary
 * API that Channel CLI tools use to communicate with DisclaudeService.
 * Coverage includes:
 * - Happy path: delegates to client.request with correct type + payload
 * - Error path: catches errors, classifies them, returns {success:false}
 */

import { describe, it, expect, vi } from 'vitest';
import type { ChannelApiRequestType, ChannelApiRequestPayloads, ChannelApiResponsePayloads } from './protocol.js';
import type { ChannelApiClientLike } from './client-methods.js';

function createMockClient(
  responses: Partial<Record<string, unknown>>,
): ChannelApiClientLike {
  const request: ChannelApiClientLike['request'] = <T extends ChannelApiRequestType>(
    type: T,
    _payload: ChannelApiRequestPayloads[T],
    _options?: { timeoutMs?: number },
  ): Promise<ChannelApiResponsePayloads[T]> => {
    const r = responses[type];
    if (r instanceof Error) { return Promise.reject(r); }
    return Promise.resolve(r as ChannelApiResponsePayloads[T]);
  };
  // Vitest's Mock wrapper cannot preserve a generic method signature, though
  // the implementation itself satisfies the full ChannelApiClientLike method.
  return {
    request: vi.fn(request) as unknown as ChannelApiClientLike['request'],
  };
}

describe('client-methods', () => {
  describe('sendMessage', () => {
    it('should delegate to client.request with correct payload', async () => {
      const client = createMockClient({ sendMessage: { success: true, messageId: 'om_1' } });
      const { sendMessage } = await import('./client-methods.js');

      const result = await sendMessage(client, 'oc_test', 'hello', 'om_thread', [{ openId: 'ou_a' }]);

      expect(result).toEqual({ success: true, messageId: 'om_1' });
      expect(client.request).toHaveBeenCalledWith('sendMessage', {
        chatId: 'oc_test', text: 'hello', threadId: 'om_thread', mentions: [{ openId: 'ou_a' }],
      });
    });

    it('should return error result on failure', async () => {
      const client = createMockClient({ sendMessage: new Error('REST API down') });
      const { sendMessage } = await import('./client-methods.js');

      const result = await sendMessage(client, 'oc_test', 'hi');

      expect(result.success).toBe(false);
      expect(result.error).toContain('REST API down');
    });

    // Issue #5782: failures carry a machine-readable delivery conclusion.
    it('marks a failure without a verifiable receipt as unknown', async () => {
      const { ChannelApiDeliveryUnknownError } = await import('./client.js');
      const client = createMockClient({
        sendMessage: new ChannelApiDeliveryUnknownError('CHANNEL_API_REQUEST_FAILED: REST sendMessage (invalid JSON response, status 200)'),
      });
      const { sendMessage } = await import('./client-methods.js');

      const result = await sendMessage(client, 'oc_test', 'hi');

      expect(result).toMatchObject({ success: false, errorType: 'channel_api_request_failed', deliveryStatus: 'unknown' });
      expect(result.failure).toBeUndefined();
    });

    it('marks a plain failure and an explicit server rejection as not sent', async () => {
      const { ChannelApiRequestError } = await import('./client.js');
      const { sendMessage } = await import('./client-methods.js');

      const plain = await sendMessage(createMockClient({ sendMessage: new Error('REST API down') }), 'oc_test', 'hi');
      const rejected = await sendMessage(
        createMockClient({ sendMessage: new ChannelApiRequestError('CHANNEL_API_REQUEST_FAILED: REST sendMessage (HTTP 400: chat id is invalid)', { diagnosticId: 'd1' }) }),
        'oc_test',
        'hi',
      );

      expect(plain.deliveryStatus).toBe('not_sent');
      expect(rejected).toMatchObject({ success: false, deliveryStatus: 'not_sent', failure: { diagnosticId: 'd1' } });
    });

    it('keeps a channel-reported unknown outcome unknown', async () => {
      const { ChannelApiRequestError } = await import('./client.js');
      const { sendMessage } = await import('./client-methods.js');
      const client = createMockClient({
        sendMessage: new ChannelApiRequestError('CHANNEL_API_REQUEST_FAILED: REST sendMessage (HTTP 500: outcome unknown)', {
          diagnostics: { errorKind: 'delivery-outcome-unknown' },
        }),
      });

      const result = await sendMessage(client, 'oc_test', 'hi');

      expect(result).toMatchObject({
        success: false,
        deliveryStatus: 'unknown',
        failure: { diagnostics: { errorKind: 'delivery-outcome-unknown' } },
      });
    });
  });

  describe('sendCard', () => {
    it('should delegate with card payload', async () => {
      const client = createMockClient({ sendCard: { success: true, messageId: 'om_2' } });
      const { sendCard } = await import('./client-methods.js');
      const card = { config: {}, elements: [] };

      const result = await sendCard(client, 'oc_test', card as never, 'om_root', 'desc');

      expect(result).toEqual({ success: true, messageId: 'om_2' });
      expect(client.request).toHaveBeenCalledWith('sendCard', {
        chatId: 'oc_test', card, threadId: 'om_root', description: 'desc',
      });
    });
  });

  describe('uploadFile', () => {
    it('should delegate with filePath payload', async () => {
      const client = createMockClient({ uploadFile: { success: true, fileKey: 'fk_1', fileType: 'pdf', fileName: 'a.pdf', fileSize: 42 } });
      const { uploadFile } = await import('./client-methods.js');

      const result = await uploadFile(client, 'oc_test', '/tmp/a.pdf', 'om_root');

      expect(result).toEqual({ success: true, fileKey: 'fk_1', fileType: 'pdf', fileName: 'a.pdf', fileSize: 42 });
    });

    it('should pass idempotencyKey and timeoutMs through and keep messageId (#5630)', async () => {
      const client = createMockClient({
        uploadFile: { success: true, fileKey: 'fk_1', fileType: 'pdf', fileName: 'a.pdf', fileSize: 42, messageId: 'om_9' },
      });
      const { uploadFile } = await import('./client-methods.js');

      const result = await uploadFile(client, 'oc_test', '/tmp/a.pdf', 'om_root', {
        idempotencyKey: 'idem-1', timeoutMs: 60_000,
      });

      expect(result).toEqual({
        success: true, fileKey: 'fk_1', fileType: 'pdf', fileName: 'a.pdf', fileSize: 42, messageId: 'om_9',
      });
      expect(client.request).toHaveBeenCalledWith(
        'uploadFile',
        { chatId: 'oc_test', filePath: '/tmp/a.pdf', threadId: 'om_root', idempotencyKey: 'idem-1' },
        { timeoutMs: 60_000 },
      );
    });

    it('should flag a timeout as outcomeUnknown and echo the idempotency key (#5630)', async () => {
      const client = createMockClient({
        uploadFile: new Error('CHANNEL_API_TIMEOUT: REST uploadFile (The operation was aborted due to timeout)'),
      });
      const { uploadFile } = await import('./client-methods.js');

      const result = await uploadFile(client, 'oc_test', '/tmp/a.pdf', undefined, { idempotencyKey: 'idem-2' });

      expect(result.success).toBe(false);
      expect(result.errorType).toBe('channel_api_timeout');
      expect(result.outcomeUnknown).toBe(true);
      expect(result.idempotencyKey).toBe('idem-2');
    });

    it('should not flag definite (non-timeout) failures as outcomeUnknown (#5630)', async () => {
      const client = createMockClient({
        uploadFile: new Error('CHANNEL_API_REQUEST_FAILED: REST uploadFile (HTTP 500: handler error)'),
      });
      const { uploadFile } = await import('./client-methods.js');

      const result = await uploadFile(client, 'oc_test', '/tmp/a.pdf', undefined, { idempotencyKey: 'idem-3' });

      expect(result.success).toBe(false);
      expect(result.errorType).toBe('channel_api_request_failed');
      expect(result.outcomeUnknown).toBeUndefined();
      expect(result.idempotencyKey).toBeUndefined();
    });
  });

  describe('uploadImage', () => {
    it('should delegate with filePath payload', async () => {
      const client = createMockClient({ uploadImage: { success: true, imageKey: 'img_1' } });
      const { uploadImage } = await import('./client-methods.js');

      const result = await uploadImage(client, '/tmp/img.png');

      expect(result).toEqual({ success: true, imageKey: 'img_1' });
      expect(client.request).toHaveBeenCalledWith('uploadImage', {
        filePath: '/tmp/img.png',
        chatId: undefined,
      });
    });

    it('should carry the chat attribution in the payload (T-083 R3)', async () => {
      const client = createMockClient({ uploadImage: { success: true, imageKey: 'img_2' } });
      const { uploadImage } = await import('./client-methods.js');

      const result = await uploadImage(client, '/tmp/img.png', 'feishu:work:oc_1');

      expect(result).toEqual({ success: true, imageKey: 'img_2' });
      expect(client.request).toHaveBeenCalledWith('uploadImage', {
        filePath: '/tmp/img.png',
        chatId: 'feishu:work:oc_1',
      });
    });
  });

  describe('pushToAgent', () => {
    it('should delegate with chatId + message payload', async () => {
      const client = createMockClient({ pushToAgent: { success: true } });
      const { pushToAgent } = await import('./client-methods.js');

      const result = await pushToAgent(client, 'oc_test', 'do something');

      expect(result).toEqual({ success: true });
      expect(client.request).toHaveBeenCalledWith('pushToAgent', {
        chatId: 'oc_test', message: 'do something', waitForCompletion: undefined,
      }, { timeoutMs: undefined });
    });
  });

  describe('listTempChats', () => {
    it('should delegate and return chats array', async () => {
      const client = createMockClient({
        listTempChats: { success: true, chats: [{ chatId: 'oc_t1', createdAt: '', expiresAt: '', responded: false }] },
      });
      const { listTempChats } = await import('./client-methods.js');

      const result = await listTempChats(client);

      expect(result.success).toBe(true);
      expect(result.chats).toHaveLength(1);
    });
  });

  describe('markChatResponded', () => {
    it('should delegate with response payload', async () => {
      const client = createMockClient({ markChatResponded: { success: true } });
      const { markChatResponded } = await import('./client-methods.js');

      const result = await markChatResponded(client, 'oc_test', {
        selectedValue: 'approve', responder: 'ou_a', repliedAt: '2026-07-16T00:00:00Z',
      });

      expect(result).toEqual({ success: true });
    });
  });

  describe('sendInteractive', () => {
    it('should delegate with chatId merged into raw card params', async () => {
      const client = createMockClient({ sendInteractive: { success: true, messageId: 'om_3' } });
      const { sendInteractive } = await import('./client-methods.js');
      const params = {
        question: 'Approve?',
        options: [
          { text: 'Yes', value: 'yes', type: 'primary' as const },
          { text: 'No', value: 'no', type: 'danger' as const },
        ],
        title: 'Review',
        context: 'PR #4355',
        threadId: 'om_thread',
        threadRootId: 'om_topic_root',
        idempotencyKey: 'followup:om_source',
        actionPrompts: { yes: 'User approved', no: 'User declined' },
      };

      const result = await sendInteractive(client, 'oc_test', params);

      expect(result).toEqual({ success: true, messageId: 'om_3' });
      expect(client.request).toHaveBeenCalledWith('sendInteractive', {
        chatId: 'oc_test',
        ...params,
      });
    });
  });

  describe('classifyError', () => {
    // classifyError is internal; exercise it through the public error path.
    it('classifies CHANNEL_API_NOT_AVAILABLE prefix as channel_api_unavailable', async () => {
      const client = createMockClient({ sendMessage: new Error('CHANNEL_API_NOT_AVAILABLE: HTTP connection refused') });
      const { sendMessage } = await import('./client-methods.js');

      const result = await sendMessage(client, 'oc_test', 'hi');

      expect(result.success).toBe(false);
      expect(result.errorType).toBe('channel_api_unavailable');
    });

    it('classifies CHANNEL_API_TIMEOUT prefix as channel_api_timeout', async () => {
      const client = createMockClient({ sendMessage: new Error('CHANNEL_API_TIMEOUT: request timed out after 5000ms') });
      const { sendMessage } = await import('./client-methods.js');

      const result = await sendMessage(client, 'oc_test', 'hi');

      expect(result.success).toBe(false);
      expect(result.errorType).toBe('channel_api_timeout');
    });

    it('defaults to channel_api_request_failed for generic errors', async () => {
      const client = createMockClient({ sendMessage: new Error('unexpected payload shape') });
      const { sendMessage } = await import('./client-methods.js');

      const result = await sendMessage(client, 'oc_test', 'hi');

      expect(result.success).toBe(false);
      expect(result.errorType).toBe('channel_api_request_failed');
    });
  });
});

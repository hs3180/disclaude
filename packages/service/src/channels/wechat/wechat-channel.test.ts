/**
 * Tests for WeChatChannel.
 *
 * @see Issue #1473 - WeChat Channel MVP
 * @see Issue #1554 - WeChat Channel Dynamic Registration (Phase 1)
 * @see Issue #1556 - WeChat Channel Feature Enhancement (Phase 3.1, Phase 3.2)
 */

 

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { writeFileSync, unlinkSync, mkdtempSync, rmSync, truncateSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { WeChatChannel } from './wechat-channel.js';
import { WeChatMessageListener, type MessageProcessor } from './message-listener.js';
import { WeChatApiError } from './api-client.js';

// Mock the API client
const mockSendText = vi.fn().mockResolvedValue(undefined);
const mockSendTyping = vi.fn().mockResolvedValue(undefined);
const mockSetToken = vi.fn();
const mockHasToken = vi.fn().mockReturnValue(true);
const mockGetUpdates = vi.fn().mockResolvedValue([]);

vi.mock('./api-client.js', () => ({
  WeChatApiError: class WeChatApiError extends Error {
    readonly authExpired: boolean;
    readonly detail: { errmsg?: string; diagnosticId?: string } | undefined;
    constructor(readonly code: number, detail?: { errmsg?: string; diagnosticId?: string }) {
      super(`WeChat API error [${code}]`);
      this.name = 'WeChatApiError';
      this.authExpired = code === -14 || code === 401;
      this.detail = detail;
    }
  },
  WeChatApiClient: vi.fn(class {
    sendText = mockSendText;
    sendTyping = mockSendTyping;
    setToken = mockSetToken;
    hasToken = mockHasToken;
    getUpdates = mockGetUpdates;
  }),
}));

// Mock the auth module
vi.mock('./auth.js', () => ({
  WeChatAuth: vi.fn(class {
    authenticate = vi.fn().mockResolvedValue({
      success: true,
      token: 'mock-bot-token',
      botId: 'mock-bot-id',
      userId: 'mock-user-id',
    });
    isAuthenticating = vi.fn().mockReturnValue(false);
    abort = vi.fn();
  }),
}));

// Partial core mock (Issue #5719): real classes stay, but the module-level
// channel logger becomes a spy so attachment-delivery ledger rows are
// assertable (same pattern as message-listener.test.ts).
const mockLogger = vi.hoisted(() => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  trace: vi.fn(),
}));
vi.mock('@disclaude/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@disclaude/core')>()),
  createLogger: vi.fn(() => mockLogger),
}));

// Mock the message listener module
const mockStart = vi.fn();
const mockStop = vi.fn().mockResolvedValue(undefined);
const mockIsListening = vi.fn().mockReturnValue(true);

vi.mock('./message-listener.js', () => ({
  WeChatMessageListener: vi.fn(class {
    start = mockStart;
    stop = mockStop;
    isListening = mockIsListening;
    isHealthy = mockIsListening;
    applyAuthProbe = vi.fn();
  }),
  MessageProcessor: undefined,
}));

// Issue #5803: chat-log writes go through spies (same pattern as
// feishu/message-handler.test.ts) so no real <workspace>/chat file is touched.
const mockChatLog = vi.hoisted(() => ({
  init: vi.fn().mockResolvedValue(undefined),
  logIncomingMessage: vi.fn().mockResolvedValue(undefined),
  logOutgoingMessage: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../utils/message-logger.js', () => ({
  messageLogger: {
    init: mockChatLog.init,
    logIncomingMessage: mockChatLog.logIncomingMessage,
    logOutgoingMessage: mockChatLog.logOutgoingMessage,
    isMessageProcessed: () => false,
    claimMessage: () => true,
    releaseMessage: () => undefined,
    isSelfSentMessage: () => false,
  },
}));

function readyChannel(): WeChatChannel {
  const channel = new WeChatChannel({ token: 'test-token' });
  const contexts = (channel as any).contexts as Map<string, string>;
  contexts.set('chat-1', 'ctx-chat');
  contexts.set('user-123', 'ctx-image');
  contexts.set('user-456', 'ctx-file');
  return channel;
}

describe('WeChatChannel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockHasToken.mockReturnValue(true);
    mockSendText.mockResolvedValue(undefined);
    mockGetUpdates.mockResolvedValue([]);
    mockIsListening.mockReturnValue(true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('constructor', () => {
    it('should create channel with default base URL', () => {
      const channel = new WeChatChannel();
      expect(channel.id).toBeDefined();
      expect(channel.name).toBe('WeChat');
    });

    it('should create channel with custom config', () => {
      const channel = new WeChatChannel({
        baseUrl: 'https://custom.api.com',
        token: 'test-token',
        routeTag: 'test-route',
      });
      expect(channel.id).toBeDefined();
      expect(channel.name).toBe('WeChat');
    });

    it('should create channel with empty config', () => {
      const channel = new WeChatChannel({});
      expect(channel.id).toBeDefined();
    });
  });

  describe('getCapabilities', () => {
    it('should return current capabilities', () => {
      const channel = new WeChatChannel();
      const caps = channel.getCapabilities();
      expect(caps).toEqual({
        supportsCard: false,
        supportsThread: false,
        supportsFile: true,
        supportsMarkdown: false,
        supportsMention: false,
        supportsUpdate: false,
        supportsStreaming: false,
        supportedChannelTools: ['send_text', 'send_file'],
        nativeVideoFormats: ['mp4'],
        maxAttachmentBytes: 20 * 1024 * 1024,
      });
    });

    // Issue #5788 ①: the ceiling is public and an over-limit file fails as a
    // structured LOCAL validation error (code + limits), not an opaque send
    // failure — and no platform call is attempted.
    it('should reject an over-limit file locally with attachment_too_large', async () => {
      const channel = readyChannel();
      const uploadMedia = vi.fn();
      (channel as any).client = { uploadMedia, hasToken: mockHasToken };
      const tmpFile = '/tmp/wechat-test-oversize.mp4';
      writeFileSync(tmpFile, '');
      truncateSync(tmpFile, 20 * 1024 * 1024 + 1);
      try {
        const error = await (channel as any).doSendMessage({ chatId: 'user-123', type: 'file', filePath: tmpFile })
          .then(() => undefined, (e: unknown) => e) as { name: string; category: string; context?: Record<string, unknown>; userMessage?: string };
        expect(error.name).toBe('AppError');
        expect(error.category).toBe('VALIDATION');
        expect(error.context).toMatchObject({ code: 'attachment_too_large', limitBytes: 20 * 1024 * 1024, actualBytes: 20 * 1024 * 1024 + 1 });
        expect(error.userMessage).toContain('20 MiB');
        expect(uploadMedia).not.toHaveBeenCalled();
      } finally {
        unlinkSync(tmpFile);
      }
    });
  });

  describe('doSendMessage', () => {
    it('should throw if client is not initialized', async () => {
      const channel = new WeChatChannel();
      await expect(
        (channel as any).doSendMessage({ chatId: 'test', type: 'text', text: 'hello' })
      ).rejects.toThrow('WeChat client not initialized');
    });

    it('should send text messages via API client', async () => {
      const channel = readyChannel();
      (channel as any).client = { sendText: mockSendText, hasToken: mockHasToken };

      await (channel as any).doSendMessage({
        chatId: 'chat-1',
        type: 'text',
        text: 'Hello WeChat!',
      });

      expect(mockSendText).toHaveBeenCalledWith({
        to: 'chat-1',
        content: 'Hello WeChat!',
        contextToken: 'ctx-chat',
      });
    });

    // Issue #5803: outgoing iLink turns must land in the shared chat log, keyed by
    // the routed chatId (not the bare peer) so `history query` can read them back.
    it('logs each sent text part to the chat log under the routed chatId (#5803)', async () => {
      const channel = readyChannel();
      (channel as any).client = { sendText: mockSendText.mockResolvedValueOnce('wx-mid-1'), hasToken: mockHasToken };

      await (channel as any).doSendMessage({ chatId: 'chat-1', type: 'text', text: 'Hello WeChat!' });

      expect(mockChatLog.logOutgoingMessage).toHaveBeenCalledTimes(1);
      expect(mockChatLog.logOutgoingMessage).toHaveBeenCalledWith('wx-mid-1', 'chat-1', 'Hello WeChat!', 'text', undefined, `${channel.id}:wx-mid-1`);
    });

    it('logs one chat-log entry per 4000-byte text part (#5803)', async () => {
      const channel = readyChannel();
      mockSendText.mockResolvedValueOnce('wx-mid-1').mockResolvedValueOnce('wx-mid-2');
      (channel as any).client = { sendText: mockSendText, hasToken: mockHasToken };
      // 2000 CJK code points = 6000 bytes → two parts under the local 4000-byte policy.
      const text = '中'.repeat(2000);

      await (channel as any).doSendMessage({ chatId: 'chat-1', type: 'text', text });

      expect(mockSendText).toHaveBeenCalledTimes(2);
      expect(mockChatLog.logOutgoingMessage).toHaveBeenCalledTimes(2);
      expect(mockChatLog.logOutgoingMessage.mock.calls.map((call: unknown[]) => [call[0], call[1], (call[2] as string).length])).toEqual([
        ['wx-mid-1', 'chat-1', 1333], ['wx-mid-2', 'chat-1', 667],
      ]);
    });

    it('uses the saved context token instead of a generic parent message ID', async () => {
      const channel = readyChannel();
      (channel as any).client = { sendText: mockSendText, hasToken: mockHasToken };

      await (channel as any).doSendMessage({
        chatId: 'chat-1',
        type: 'text',
        text: 'Hello in thread',
        threadId: 'thread-123',
      });

      expect(mockSendText).toHaveBeenCalledWith({
        to: 'chat-1',
        content: 'Hello in thread',
        contextToken: 'ctx-chat',
      });
    });

    it('rejects cards without an explicit human-readable description', async () => {
      const channel = readyChannel();
      (channel as any).client = { sendText: mockSendText };
      await expect((channel as any).doSendMessage({ chatId: 'chat-1', type: 'card', card: { internal: 'data' } })).rejects.toThrow('Unsupported');
      expect(mockSendText).not.toHaveBeenCalled();
    });

    it('can deliver an internal card callback description as plain text', async () => {
      const channel = readyChannel();
      (channel as any).client = { sendText: mockSendText };
      await (channel as any).doSendMessage({ chatId: 'chat-1', type: 'card', card: { internal: 'data' }, description: 'Readable answer' });
      expect(mockSendText).toHaveBeenCalledWith({ to: 'chat-1', content: 'Readable answer', contextToken: 'ctx-chat' });
    });

    it('splits long Unicode replies and exposes partial failure without resending successful parts', async () => {
      const channel = readyChannel();
      (channel as any).client = { sendText: mockSendText };
      const text = '🙂'.repeat(2001);
      await (channel as any).doSendMessage({ chatId: 'chat-1', type: 'text', text });
      const parts = mockSendText.mock.calls.map(([request]) => request.content);
      expect(parts).toHaveLength(3);
      expect(parts.join('')).toBe(text);
      expect(parts.every(part => Buffer.byteLength(part) <= 4000)).toBe(true);
      mockSendText.mockClear().mockResolvedValueOnce('first-id').mockRejectedValueOnce(new Error('network failure'));
      await expect((channel as any).doSendMessage({ chatId: 'chat-1', type: 'text', text })).rejects.toThrow('partial');
      expect(mockSendText).toHaveBeenCalledTimes(2);
    });

    it('frames an explicit -2 rejection as not-sent with next steps, without retrying (#5478)', async () => {
      const registrationId = '1b0c2c93-e587-46c8-8ef9-0da14210c8ed';
      const channel = new WeChatChannel({ token: 'test-token', registrationId });
      (channel as any).contexts.set('chat-1@im.wechat', 'ctx-chat');
      (channel as any).client = { sendText: mockSendText, hasToken: mockHasToken };
      const rejection = new WeChatApiError(-2, { endpoint: '/ilink/bot/sendmessage', errmsg: 'prepare failed', diagnosticId: 'ab12cd34' });
      mockSendText.mockRejectedValueOnce(rejection);
      const failure = await (channel as any).doSendMessage({ chatId: `wechat:${registrationId}:chat-1@im.wechat`, type: 'text', text: 'hello' }).catch((error: any) => error);
      expect(failure.message).toContain('NOT sent');
      expect(failure.message).toContain('code -2');
      expect(failure.message).toContain('server said: prepare failed');
      expect(failure.message).toContain('delivery rejection, not a confirmed login');
      expect(failure.message).toContain(`disclaude wechat login --id ${registrationId} --force`);
      expect(failure.message).toContain('[diag ab12cd34]');
      expect(failure.cause).toBe(rejection);
      expect(mockSendText).toHaveBeenCalledTimes(1); // bounded: no automatic retry or type switch
    });

    it('frames an expired login as a login problem, never as a delivery rejection (#5478)', async () => {
      const channel = readyChannel();
      (channel as any).client = { sendText: mockSendText, hasToken: mockHasToken };
      const rejection = new WeChatApiError(-14, { endpoint: '/ilink/bot/sendmessage' });
      mockSendText.mockRejectedValueOnce(rejection);
      const failure = await (channel as any).doSendMessage({ chatId: 'chat-1', type: 'text', text: 'hello' }).catch((error: any) => error);
      expect(failure.message).toContain('login expired');
      expect(failure.message).toContain('disclaude wechat login');
      expect(failure.message).not.toContain('delivery rejection');
      expect(failure.cause).toBe(rejection);
    });

    it('keeps unknown-outcome failures verbatim instead of claiming a rejection (#5478)', async () => {
      const channel = readyChannel();
      (channel as any).client = { sendText: mockSendText, hasToken: mockHasToken };
      const unknown = new Error('WeChat delivery outcome unknown after timeout, network or response failure; verify in WeChat before retrying');
      mockSendText.mockRejectedValueOnce(unknown);
      await expect((channel as any).doSendMessage({ chatId: 'chat-1', type: 'text', text: 'hello' })).rejects.toBe(unknown);
    });

    it('should not send empty text messages', async () => {
      const channel = readyChannel();
      (channel as any).client = { sendText: mockSendText, hasToken: mockHasToken };

      await expect((channel as any).doSendMessage({
        chatId: 'chat-1', type: 'text', text: '',
      })).rejects.toThrow('Unsupported or empty');

      expect(mockSendText).not.toHaveBeenCalled();
    });

    it('should ignore unsupported message types', async () => {
      const channel = readyChannel();
      (channel as any).client = { sendText: mockSendText, hasToken: mockHasToken };

      await expect((channel as any).doSendMessage({
        chatId: 'chat-1', type: 'unknown',
      })).rejects.toThrow('Unsupported or empty');

      expect(mockSendText).not.toHaveBeenCalled();
    });

    it('should ignore done signal type', async () => {
      const channel = readyChannel();
      (channel as any).client = { sendText: mockSendText, hasToken: mockHasToken };

      await (channel as any).doSendMessage({
        chatId: 'chat-1',
        type: 'done',
      });

      expect(mockSendText).not.toHaveBeenCalled();
    });
  });

  describe('checkHealth', () => {
    it('should return true when client has token and listener is active', () => {
      const channel = readyChannel();
      (channel as any).client = { hasToken: mockHasToken };
      (channel as any).messageListener = { isListening: mockIsListening, isHealthy: mockIsListening };
      mockHasToken.mockReturnValue(true);
      mockIsListening.mockReturnValue(true);
      expect((channel as any).checkHealth()).toBe(true);
    });

    it('should return false when client has no token', () => {
      const channel = readyChannel();
      (channel as any).client = { hasToken: mockHasToken };
      (channel as any).messageListener = { isListening: mockIsListening, isHealthy: mockIsListening };
      mockHasToken.mockReturnValue(false);
      expect((channel as any).checkHealth()).toBe(false);
    });

    it('should return false when message listener is not active', () => {
      const channel = readyChannel();
      (channel as any).client = { hasToken: mockHasToken };
      (channel as any).messageListener = { isListening: mockIsListening, isHealthy: mockIsListening };
      mockHasToken.mockReturnValue(true);
      mockIsListening.mockReturnValue(false);
      expect((channel as any).checkHealth()).toBe(false);
    });

    it('should return false when client is not initialized', () => {
      const channel = new WeChatChannel();
      expect((channel as any).checkHealth()).toBe(false);
    });
  });

  describe('getApiClient', () => {
    it('should return undefined when not started', () => {
      const channel = new WeChatChannel();
      expect(channel.getApiClient()).toBeUndefined();
    });
  });

  describe('getMessageListener (Issue #1556)', () => {
    it('should return undefined when not started', () => {
      const channel = new WeChatChannel();
      expect(channel.getMessageListener()).toBeUndefined();
    });
  });

  describe('doStop (Issue #1556)', () => {
    it('should stop message listener on stop', async () => {
      const channel = readyChannel();
      const mockListener = { stop: vi.fn().mockResolvedValue(undefined) };
      (channel as any).messageListener = mockListener;

      await (channel as any).doStop();

      expect(mockListener.stop).toHaveBeenCalledTimes(1);
      expect((channel as any).messageListener).toBeUndefined();
    });
  });

  // Issue #5803: the processor built in start() must write iLink turns to the
  // shared chat log (the read side was already wired in WECHAT_WIRED_DESCRIPTOR).
  describe('chat log wiring (Issue #5803)', () => {
    async function startAndCaptureProcessor(config: Record<string, unknown>): Promise<{ channel: WeChatChannel; processor: MessageProcessor }> {
      const channel = new WeChatChannel(config as any);
      await channel.start();
      const { calls } = vi.mocked(WeChatMessageListener).mock;
      return { channel, processor: calls[calls.length - 1][1] as MessageProcessor };
    }

    it('inits the message logger and logs an incoming turn for a token-only account', async () => {
      const { channel, processor } = await startAndCaptureProcessor({ token: 'test-token' });
      try {
        await processor({ messageId: 'wx-in-1', chatId: 'peer@im.wechat', userId: 'peer@im.wechat', content: '你好', messageType: 'text', timestamp: 1700000000000 });
        expect(mockChatLog.init).toHaveBeenCalled();
        expect(mockChatLog.logIncomingMessage).toHaveBeenCalledWith('wx-in-1', 'peer@im.wechat', 'peer@im.wechat', '你好', 'text', 1700000000000);
      } finally { await channel.stop(); }
    });

    it('logs a registered account under the routed chatId/messageId the agent sees (#5803, #5600)', async () => {
      const { WeChatStateStore } = await import('./state-store.js');
      const root = mkdtempSync(join(tmpdir(), 'wechat-chatlog-'));
      const accountDir = join(root, 'accounts', '22222222-2222-4222-8222-222222222222');
      // A registered account starts from its saved login (same fixture as peer-identity.test.ts).
      const stateStore = new WeChatStateStore(accountDir);
      await stateStore.saveCredentials({ token: 'tok', botId: 'bot-1', userId: 'operator-1', baseUrl: 'https://ilinkai.weixin.qq.com', savedAt: new Date().toISOString() });
      await stateStore.saveSession({ botId: 'bot-1', cursor: '', seenMessageIds: [], contexts: { 'peer@im.wechat': 'ctx-1' } });
      const { channel, processor } = await startAndCaptureProcessor({ registrationId: '22222222-2222-4222-8222-222222222222', stateDir: accountDir });
      try {
        await processor({ messageId: 'wx-in-2', chatId: 'peer@im.wechat', userId: 'peer@im.wechat', content: '在吗', messageType: 'text', timestamp: 1 });
        expect(mockChatLog.logIncomingMessage).toHaveBeenCalledWith(`${channel.id}:wx-in-2`, 'peer@im.wechat', `${channel.id}:peer@im.wechat`, '在吗', 'text', 1);
      } finally { await channel.stop(); rmSync(root, { recursive: true, force: true }); }
    });
  });

  // Typing now uses actual processor/ChatAgent/transport integration in typing-lifecycle.test.ts.

  describe('file sending via CDN (Issue #1556 Phase 3.2)', () => {
    it('should upload and send image file', async () => {
      const channel = readyChannel();

      const mockUploadMedia = vi.fn().mockResolvedValue({
        media: { encrypt_query_param: 'image-ref' }, size: 13, encryptedSize: 16,
      });
      const mockSendImage = vi.fn().mockResolvedValue(undefined);

      (channel as any).client = {
        uploadMedia: mockUploadMedia,
        sendImage: mockSendImage,
        hasToken: mockHasToken,
      };

      // Create a temp file
      const { writeFileSync, unlinkSync } = await import('node:fs');
      const tmpFile = '/tmp/wechat-test-image.png';
      writeFileSync(tmpFile, Buffer.from('fake-png-data'));

      try {
        await (channel as any).doSendMessage({
          chatId: 'user-123',
          type: 'file',
          filePath: tmpFile,
        });

        expect(mockUploadMedia).toHaveBeenCalledWith(
          expect.objectContaining({ fileName: 'wechat-test-image.png' }),
        );
        expect(mockSendImage).toHaveBeenCalledWith({
          to: 'user-123',
          uploaded: { media: { encrypt_query_param: 'image-ref' }, size: 13, encryptedSize: 16 },
          contextToken: 'ctx-image',
        });
      } finally {
        unlinkSync(tmpFile);
      }
    });

    it('should upload and send non-image file', async () => {
      const channel = readyChannel();

      const mockUploadMedia = vi.fn().mockResolvedValue({
        media: { encrypt_query_param: 'file-ref' }, size: 13, encryptedSize: 16,
      });
      const mockSendFile = vi.fn().mockResolvedValue(undefined);

      (channel as any).client = {
        uploadMedia: mockUploadMedia,
        sendFile: mockSendFile,
        hasToken: mockHasToken,
      };

      const { writeFileSync, unlinkSync } = await import('node:fs');
      const tmpFile = '/tmp/wechat-test-doc.pdf';
      writeFileSync(tmpFile, Buffer.from('fake-pdf-data'));

      try {
        await (channel as any).doSendMessage({
          chatId: 'user-456',
          type: 'file',
          filePath: tmpFile,
          threadId: 'thread-abc',
        });

        expect(mockUploadMedia).toHaveBeenCalledWith(
          expect.objectContaining({ fileName: 'wechat-test-doc.pdf' }),
        );
        expect(mockSendFile).toHaveBeenCalledWith({
          to: 'user-456',
          uploaded: { media: { encrypt_query_param: 'file-ref' }, size: 13, encryptedSize: 16 },
          fileName: 'wechat-test-doc.pdf',
          contextToken: 'ctx-file',
        });
      } finally {
        unlinkSync(tmpFile);
      }
    });

    it('should not send file when filePath is missing', async () => {
      const channel = readyChannel();
      const mockUploadMedia = vi.fn();
      (channel as any).client = {
        uploadMedia: mockUploadMedia,
        hasToken: mockHasToken,
      };

      await expect((channel as any).doSendMessage({
        chatId: 'chat-1', type: 'file',
      })).rejects.toThrow('Unsupported or empty');

      expect(mockUploadMedia).not.toHaveBeenCalled();
    });
  });
});

describe('attachment delivery ledger (Issue #5719 / T-102)', () => {
  beforeEach(() => {
    // Outside describe('WeChatChannel'), so ledger rows must be cleared here.
    vi.clearAllMocks();
    mockHasToken.mockReturnValue(true);
  });
  const ledgerRows = (level: 'info' | 'warn') =>
    mockLogger[level].mock.calls.map(([record]: any[]) => record)
      .filter((record: any) => record?.event === 'attachment_delivery');
  const writeTmp = (name: string, data: string) => {
    const file = `/tmp/wechat-t102-${name}`;
    writeFileSync(file, Buffer.from(data));
    return file;
  };

  it('accounts upload and platform send separately on success — generation ≠ delivery, phone receipt never claimed', async () => {
    const channel = readyChannel();
    const mockSendVideo = vi.fn().mockResolvedValue('vid-msg-1');
    (channel as any).client = {
      uploadMedia: vi.fn().mockResolvedValue({
        media: { encrypt_query_param: 'SECRET-CDN-KEY' }, size: 13, encryptedSize: 16,
      }),
      sendVideo: mockSendVideo,
      hasToken: mockHasToken,
    };
    const tmpFile = writeTmp('ok.mp4', 'fake-mp4-data');
    try {
      await (channel as any).doSendMessage({ chatId: 'user-123', type: 'file', filePath: tmpFile });
      const rows = ledgerRows('info');
      expect(rows.some((r: any) => r.stage === 'attempt')).toBe(true);
      expect(rows.some((r: any) => r.stage === 'upload_result' && r.outcome === 'uploaded')).toBe(true);
      expect(rows.some((r: any) => r.stage === 'send_result' && r.outcome === 'sent' && r.messageId === 'vid-msg-1')).toBe(true);
      // 脱敏 (#5719 验收⑤): every ledger row is peer-hashed, never carries
      // the raw peer id or CDN key material, and marks the phone-receipt
      // boundary a server log cannot cross.
      for (const row of [...rows, ...ledgerRows('warn')]) {
        expect(row.peerHash).toMatch(/^[0-9a-f]{12}$/);
        expect(row.phoneReceipt).toBe('unverifiable_server_side');
        const serialized = JSON.stringify(row);
        expect(serialized).not.toContain('user-123');
        expect(serialized).not.toContain('SECRET-CDN-KEY');
      }
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it('records a CDN upload failure as upload_result/failed and rethrows — a generated artifact is not a delivered one', async () => {
    const channel = readyChannel();
    const mockSendVideo = vi.fn();
    (channel as any).client = {
      uploadMedia: vi.fn().mockRejectedValue(new Error('stage=upload, reason=timeout')),
      sendVideo: mockSendVideo,
      hasToken: mockHasToken,
    };
    const tmpFile = writeTmp('fail-upload.mp4', 'fake-mp4-data');
    try {
      await expect((channel as any).doSendMessage({
        chatId: 'user-123', type: 'file', filePath: tmpFile,
      })).rejects.toThrow('stage=upload');
      // The platform send was never attempted.
      expect(mockSendVideo).not.toHaveBeenCalled();
      const failed = ledgerRows('warn').filter((r: any) => r.outcome === 'failed');
      expect(failed).toHaveLength(1);
      expect(failed[0].stage).toBe('upload_result');
      expect(failed[0].errorClass).toBe('Error');
    } finally {
      unlinkSync(tmpFile);
    }
  });

  it('records a platform send failure after a good upload as send_result/failed and rethrows', async () => {
    const channel = readyChannel();
    (channel as any).client = {
      uploadMedia: vi.fn().mockResolvedValue({
        media: { encrypt_query_param: 'cdn-ref' }, size: 13, encryptedSize: 16,
      }),
      sendVideo: vi.fn().mockRejectedValue(new Error('stage=send, reason=timeout')),
      hasToken: mockHasToken,
    };
    const tmpFile = writeTmp('fail-send.mp4', 'fake-mp4-data');
    try {
      await expect((channel as any).doSendMessage({
        chatId: 'user-123', type: 'file', filePath: tmpFile,
      })).rejects.toThrow('stage=send');
      // The upload stage succeeded and is accounted as such — the failure is
      // isolated to the platform send, not conflated with the upload.
      expect(ledgerRows('info').some((r: any) => r.stage === 'upload_result' && r.outcome === 'uploaded')).toBe(true);
      const failed = ledgerRows('warn').filter((r: any) => r.outcome === 'failed');
      expect(failed).toHaveLength(1);
      expect(failed[0].stage).toBe('send_result');
    } finally {
      unlinkSync(tmpFile);
    }
  });
});

describe('completed-pending-delivery ledger (Issue #5788 / T-140)', () => {
  let stateDir: string;
  const tmpFiles: string[] = [];
  const readyWithState = () => {
    const channel = new WeChatChannel({ token: 'test-token', stateDir });
    (channel as any).contexts.set('user-123', 'ctx-video');
    return channel;
  };
  const refusedClient = (sendVideo = vi.fn().mockRejectedValue(new WeChatApiError(-2, { errmsg: 'prepare failed', diagnosticId: 'diag-7' })),
    sendText = vi.fn().mockResolvedValue(undefined)) => ({
    uploadMedia: vi.fn().mockResolvedValue({ media: { encrypt_query_param: 'cdn' }, size: 13, encryptedSize: 16 }),
    sendVideo, sendText, hasToken: mockHasToken,
  });
  const writeTmp = (name: string, data: string) => {
    const file = join(stateDir, name); writeFileSync(file, Buffer.from(data)); tmpFiles.push(file); return file;
  };
  beforeEach(() => {
    vi.clearAllMocks(); mockHasToken.mockReturnValue(true);
    stateDir = mkdtempSync(join(tmpdir(), 'wechat-t140-'));
  });
  afterEach(() => { for (const f of tmpFiles.splice(0)) { try { unlinkSync(f); } catch { /* removed by test */ } } rmSync(stateDir, { recursive: true, force: true }); });

  it('records a platform -2 refusal at send as pending (path+sha256+peer+classification+diag), then rethrows', async () => {
    const channel = readyWithState();
    (channel as any).client = refusedClient();
    const file = writeTmp('clip.mp4', 'fake-mp4-body');
    await expect((channel as any).doSendMessage({ chatId: 'user-123', type: 'file', filePath: file })).rejects.toThrow('WeChat message NOT sent');
    const pending = await channel.listPendingDeliveries('user-123');
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({ peer: 'user-123', filePath: file, fileName: 'clip.mp4', kind: 'video', bytes: 13,
      classification: 'platform_rejected', apiCode: -2, diagnosticId: 'diag-7', attempts: 0, status: 'pending' });
    expect(pending[0].sha256).toBe(createHash('sha256').update('fake-mp4-body').digest('hex'));
    // Ledger rows stay peer-hashed (#5719 redaction rule).
    const rows = mockLogger.info.mock.calls.map(([r]: any[]) => r).filter((r: any) => r?.event === 'attachment_resend');
    expect(rows.some((r: any) => r.stage === 'pending_recorded' && r.classification === 'platform_rejected')).toBe(true);
    for (const row of rows) { expect(JSON.stringify(row)).not.toContain('user-123'); }
  });

  it('an expired login at send is never recorded as pending — re-login, not re-send', async () => {
    const channel = readyWithState();
    (channel as any).client = refusedClient(vi.fn().mockRejectedValue(new WeChatApiError(-14)));
    const file = writeTmp('auth.mp4', 'fake-mp4-body');
    await expect((channel as any).doSendMessage({ chatId: 'user-123', type: 'file', filePath: file })).rejects.toThrow('login expired');
    expect(await channel.listPendingDeliveries('user-123')).toHaveLength(0);
  });

  it('a new peer message re-sends a refused artifact exactly once, then a short notice; restart cannot duplicate it', async () => {
    const channel = readyWithState();
    (channel as any).client = refusedClient();
    const file = writeTmp('resend.mp4', 'fake-mp4-body');
    await expect((channel as any).doSendMessage({ chatId: 'user-123', type: 'file', filePath: file })).rejects.toThrow('NOT sent');
    // Peer sends a new message → fresh context → bounded re-send.
    const sendVideo = vi.fn().mockResolvedValue('re-1');
    const client = { ...refusedClient(sendVideo) };
    (channel as any).client = client;
    expect(await channel.resendPendingForPeer('user-123')).toEqual({ resent: 1, exhausted: 0, stale: 0, skipped: 0 });
    expect(client.uploadMedia).toHaveBeenCalledTimes(1);
    expect(sendVideo).toHaveBeenCalledTimes(1);
    expect(sendVideo.mock.calls[0][0]).toMatchObject({ to: 'user-123', contextToken: 'ctx-video' });
    expect(client.sendText).toHaveBeenCalledTimes(1);
    expect(client.sendText.mock.calls[0][0].content).toContain('resend.mp4');
    expect((await channel.listPendingDeliveries('user-123'))).toHaveLength(0);
    // Same process: nothing left to send. New process (restart, same state dir): the delivered
    // terminal state is on disk, so a repeat inbound still cannot re-send.
    expect(await channel.resendPendingForPeer('user-123')).toEqual({ resent: 0, exhausted: 0, stale: 0, skipped: 0 });
    const restarted = readyWithState(); (restarted as any).client = client;
    expect(await restarted.resendPendingForPeer('user-123')).toEqual({ resent: 0, exhausted: 0, stale: 0, skipped: 0 });
    expect(sendVideo).toHaveBeenCalledTimes(1);
  });

  it('refused progress/heartbeat text is folded into the entry and restated as ONE merged summary — never replayed (#5788 ③)', async () => {
    const channel = readyWithState();
    const refuse = () => new WeChatApiError(-2, { errmsg: 'prepare failed', diagnosticId: 'diag-7' });
    (channel as any).client = refusedClient(vi.fn().mockRejectedValue(refuse()), vi.fn().mockRejectedValue(refuse()));
    // Progress and heartbeat text refused (-2), then the artifact refused — same turn.
    await expect((channel as any).doSendMessage({ chatId: 'user-123', type: 'text', text: 'progress: rendering 60%', taskId: 'run-42' })).rejects.toThrow('NOT sent');
    await expect((channel as any).doSendMessage({ chatId: 'user-123', type: 'text', text: 'heartbeat: still working on the video', taskId: 'run-42' })).rejects.toThrow('NOT sent');
    const file = writeTmp('summary.mp4', 'fake-mp4-body');
    await expect((channel as any).doSendMessage({ chatId: 'user-123', type: 'file', filePath: file })).rejects.toThrow('NOT sent');
    const [entry] = await channel.listPendingDeliveries('user-123');
    expect(entry.progressSummary).toEqual({ missed: 2, last: 'heartbeat: still working on the video' });
    // ② task binding: the artifact was sent without its own task, so the entry names the run whose progress the peer missed.
    expect(entry.taskId).toBe('run-42');
    // New peer message → re-send → exactly ONE summary naming the file and the missed progress.
    const client = { ...refusedClient(vi.fn().mockResolvedValue('re-1')) };
    (channel as any).client = client;
    expect(await channel.resendPendingForPeer('user-123')).toEqual({ resent: 1, exhausted: 0, stale: 0, skipped: 0 });
    expect(client.sendText).toHaveBeenCalledTimes(1);
    const [[{ content }]] = client.sendText.mock.calls;
    expect(content).toContain('summary.mp4');
    expect(content).toContain('2 earlier progress updates');
    expect(content).toContain('heartbeat: still working on the video');
    expect(content).not.toContain('rendering 60%');
    // The tally was consumed with the entry: a later refusal starts from zero.
    (channel as any).client = refusedClient();
    const again = writeTmp('again.mp4', 'fake-mp4-body-2');
    await expect((channel as any).doSendMessage({ chatId: 'user-123', type: 'file', filePath: again })).rejects.toThrow('NOT sent');
    expect((await channel.listPendingDeliveries('user-123'))[0].progressSummary).toBeUndefined();
  });

  it('a refused attachment is bound to its task — the attachment\'s own when stated, else nothing is invented (#5788 ②)', async () => {
    const channel = readyWithState();
    (channel as any).client = refusedClient();
    const stated = writeTmp('stated.mp4', 'fake-mp4-body');
    await expect((channel as any).doSendMessage({ chatId: 'user-123', type: 'file', filePath: stated, taskId: 'run-7' })).rejects.toThrow('NOT sent');
    const bare = writeTmp('bare.mp4', 'fake-mp4-body');
    await expect((channel as any).doSendMessage({ chatId: 'user-123', type: 'file', filePath: bare })).rejects.toThrow('NOT sent');
    // Newest entry first; the second send named no task and invented none.
    const pending = await channel.listPendingDeliveries('user-123');
    expect(pending.map((e: any) => e.taskId)).toEqual(['run-7', undefined]);
    // The binding survives the restart path (ledger round-trip).
    const restarted = readyWithState();
    expect((await restarted.listPendingDeliveries('user-123')).map((e: any) => e.taskId)).toEqual(['run-7', undefined]);
  });

  it('a successful text delivery clears the missed-progress tally; two re-sent files share ONE summary that also states what expired', async () => {
    const channel = readyWithState();
    const refuse = () => new WeChatApiError(-2, { errmsg: 'prepare failed' });
    (channel as any).client = refusedClient(vi.fn().mockRejectedValue(refuse()), vi.fn().mockRejectedValue(refuse()));
    await expect((channel as any).doSendMessage({ chatId: 'user-123', type: 'text', text: 'stale progress' })).rejects.toThrow('NOT sent');
    // The next text reaches the peer → the earlier miss is no longer "missed".
    (channel as any).client = refusedClient(vi.fn().mockRejectedValue(refuse()));
    await (channel as any).doSendMessage({ chatId: 'user-123', type: 'text', text: 'progress: ok' });
    const a = writeTmp('a.mp4', 'fake-mp4-a'); const b = writeTmp('b.mp4', 'fake-mp4-b'); const c = writeTmp('c.mp4', 'fake-mp4-c');
    for (const f of [a, b, c]) { await expect((channel as any).doSendMessage({ chatId: 'user-123', type: 'file', filePath: f })).rejects.toThrow('NOT sent'); }
    const pending = await channel.listPendingDeliveries('user-123');
    expect(pending.map((e: any) => e.fileName).sort()).toEqual(['a.mp4', 'b.mp4', 'c.mp4']);
    expect(pending.every((e: any) => e.progressSummary === undefined)).toBe(true);
    writeFileSync(c, Buffer.from('tampered'));
    const client = { ...refusedClient(vi.fn().mockResolvedValue('re-2')) };
    (channel as any).client = client;
    expect(await channel.resendPendingForPeer('user-123')).toEqual({ resent: 2, exhausted: 0, stale: 1, skipped: 0 });
    expect(client.sendText).toHaveBeenCalledTimes(1);
    const [[{ content }]] = client.sendText.mock.calls;
    expect(content).toContain('a.mp4, b.mp4');
    expect(content).toContain('1 earlier attachment could not be re-sent');
    expect(content).not.toContain('stale progress');
  });

  it('an artifact whose content changed since the refusal is marked stale and is not sent', async () => {
    const channel = readyWithState();
    (channel as any).client = refusedClient();
    const file = writeTmp('stale.mp4', 'original-body');
    await expect((channel as any).doSendMessage({ chatId: 'user-123', type: 'file', filePath: file })).rejects.toThrow();
    writeFileSync(file, Buffer.from('tampered-body'));
    const client = { ...refusedClient(vi.fn().mockResolvedValue('x')) };
    (channel as any).client = client;
    expect(await channel.resendPendingForPeer('user-123')).toEqual({ resent: 0, exhausted: 0, stale: 1, skipped: 0 });
    expect(client.uploadMedia).not.toHaveBeenCalled();
    expect(await channel.listPendingDeliveries('user-123')).toHaveLength(0);
  });

  it('a failed or unknown re-send outcome exhausts the entry — never retried automatically', async () => {
    const channel = readyWithState();
    (channel as any).client = refusedClient();
    const file = writeTmp('exh.mp4', 'fake-mp4-body');
    await expect((channel as any).doSendMessage({ chatId: 'user-123', type: 'file', filePath: file })).rejects.toThrow();
    const sendVideo = vi.fn().mockRejectedValue(new Error('stage=send, reason=timeout'));
    const client = { ...refusedClient(sendVideo) };
    (channel as any).client = client;
    expect(await channel.resendPendingForPeer('user-123')).toEqual({ resent: 0, exhausted: 1, stale: 0, skipped: 0 });
    expect(await channel.resendPendingForPeer('user-123')).toEqual({ resent: 0, exhausted: 0, stale: 0, skipped: 0 });
    expect(sendVideo).toHaveBeenCalledTimes(1);
    expect(client.sendText).not.toHaveBeenCalled();
    const { WeChatPendingDeliveryStore } = await import('./pending-delivery.js');
    const [entry] = await new WeChatPendingDeliveryStore(stateDir).load();
    expect(entry.status).toBe('exhausted');
    expect(entry.attempts).toBe(1);
    expect(entry.lastError).toContain('timeout');
  });

  it('a failed ledger write never masks the delivery rejection', async () => {
    const channel = readyWithState();
    (channel as any).client = refusedClient();
    const file = writeTmp('ledger.mp4', 'fake-mp4-body');
    writeFileSync(join(stateDir, 'pending-delivery.json'), '{not json');
    await expect((channel as any).doSendMessage({ chatId: 'user-123', type: 'file', filePath: file })).rejects.toThrow('WeChat message NOT sent');
    expect(mockLogger.warn.mock.calls.some(([r]: any[]) => r?.stage === 'pending_delivery_record')).toBe(true);
  });
});

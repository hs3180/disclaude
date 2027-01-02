/**
 * Tests for Feishu-specific channel sections with MessageBuilder.
 *
 * Issue #1492: Tests for Feishu-specific channel sections used with
 * the core MessageBuilder.
 * Issue #1499: Moved from @disclaude/worker-node to @disclaude/service.
 *
 * Issue #3679: Updated buildAttachmentExtra tests — removed MCP tool guidance.
 * Issue #955: Tests for persisted history context in session restoration.
 * Issue #962: Tests for output format guidance to prevent raw JSON in responses.
 */

 

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { MessageBuilder, DEFAULT_CHANNEL_CAPABILITIES, type MessageData, type ChannelCapabilities } from '@disclaude/core';
import { createFeishuMessageBuilderOptions } from './feishu-message-builder.js';
import { runningChannelCliInvocation } from '../channel-cli-invocation.js';

/** Helper to create capabilities with specific supportedChannelTools */
const withTools = (tools: string[]): ChannelCapabilities => ({
  ...DEFAULT_CHANNEL_CAPABILITIES,
  supportedChannelTools: tools,
});


describe('MessageBuilder with Feishu sections', () => {
  let messageBuilder: MessageBuilder;
  const channelCli = runningChannelCliInvocation();

  beforeEach(() => {
    messageBuilder = new MessageBuilder(createFeishuMessageBuilderOptions());
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  describe('buildEnhancedContent with Feishu header', () => {
    it('provides one tool/metadata block and keeps the current reply attribution on follow-ups', () => {
      const data = { text: 'JSON only', messageId: 'current-message', senderOpenId: 'current-sender' };
      const initial = messageBuilder.buildEnhancedContent(data, 'current-chat', withTools(['send_text', 'send_interactive']));
      expect(initial.match(/^## Tools$/gm)).toHaveLength(1);
      expect(initial.match(/\*\*Chat ID:\*\*/g)).toHaveLength(1);
      expect(initial.match(/\*\*Message ID:\*\*/g)).toHaveLength(1);
      expect(initial).not.toContain('parentMessageId:');
      expect(initial).not.toContain('--options');
      const followUp = messageBuilder.buildEnhancedContent({ ...data, includeStableContext: false }, 'current-chat');
      expect(followUp).not.toContain('## Tools');
      expect(followUp).not.toContain('Shared Runtime Environment');
      expect(followUp).toContain('<at user_id="current-sender">');
      expect(followUp).toContain('Keep the answer outside </at>');
      expect(followUp).toContain('current-message');
      expect(followUp).toContain('JSON only');
    });

    // Issue #5772: the Tools section's "only for a delivery requested" wording
    // read as a veto on the proactive next-step card that the Next Steps section
    // asks for, so agents listed the options in prose. The card is an allowed
    // delivery and the two sections must say so consistently.
    it('allows the proactive next-step candidate card alongside the delivery restriction (#5772)', () => {
      const result = messageBuilder.buildEnhancedContent({ text: '交付完成', messageId: 'current-message' }, 'current-chat', withTools(['send_text', 'send_interactive']));
      const nextStepsAt = result.indexOf('## Next Steps After Response');
      expect(nextStepsAt).toBeGreaterThan(0);
      const tools = result.slice(0, nextStepsAt);
      expect(tools).toContain('only for a delivery requested in addition to this reply');
      expect(tools).toContain('candidate card described under Next Steps After Response is such a delivery');
      expect(result.slice(nextStepsAt)).toContain('one candidate card with one button per option');
      // A channel without send_interactive keeps the restriction and gets no card offer.
      const noCards = messageBuilder.buildEnhancedContent({ text: '交付完成', messageId: 'current-message' }, 'current-chat', withTools(['send_text']));
      expect(noCards).toContain('only for a delivery requested in addition to this reply');
      expect(noCards).not.toContain('one button per option');
    });

    it('should include Feishu platform header', () => {
      const result = messageBuilder.buildEnhancedContent({
        text: 'Hello',
        messageId: 'msg-123',
      }, 'chat-123');

      expect(result).toContain('You are responding in a Feishu chat.');
    });

    it('uses WeChat identity and advertises native MP4 with the received peer target', () => {
      const result = messageBuilder.buildEnhancedContent({ text: 'send video', messageId: 'request' }, 'user@im.wechat', {
        ...withTools(['send_text', 'send_file']), nativeVideoFormats: ['mp4'], supportsMention: false,
      });
      expect(result).toContain('You are responding in a WeChat chat.');
      expect(result).toContain('send_file delivers mp4 as native video');
      expect(result).toContain('user@im.wechat');
      expect(result).not.toContain('<at user_id=');
    });
  });

  describe('buildEnhancedContent with persistedHistoryContext (Issue #955)', () => {
    it('should include persisted history section when provided', () => {
      const result = messageBuilder.buildEnhancedContent({
        text: 'Hello',
        messageId: 'msg-123',
        persistedHistoryContext: 'Previous conversation content here...',
      }, 'chat-123');

      expect(result).toContain('Previous Session Context');
      expect(result).toContain('service was recently restarted');
      expect(result).toContain('Previous conversation content here...');
    });

    it('should not include persisted history section when not provided', () => {
      const result = messageBuilder.buildEnhancedContent({
        text: 'Hello',
        messageId: 'msg-123',
      }, 'chat-123');

      expect(result).not.toContain('Previous Session Context');
    });

    it('should include both persisted history and chat history when both are provided', () => {
      const result = messageBuilder.buildEnhancedContent({
        text: 'Hello',
        messageId: 'msg-123',
        persistedHistoryContext: 'Persisted history...',
        chatHistoryContext: 'Chat history from passive mode...',
      }, 'chat-123');

      expect(result).toContain('Previous Session Context');
      expect(result).toContain('Persisted history...');
      expect(result).toContain('Recent Chat History');
      expect(result).toContain('Chat history from passive mode...');
    });

    it('should not include persisted history for skill commands', () => {
      const result = messageBuilder.buildEnhancedContent({
        text: '/reset',
        messageId: 'msg-123',
        persistedHistoryContext: 'Previous conversation...',
      }, 'chat-123');

      expect(result).not.toContain('Previous Session Context');
      expect(result).toContain('/reset');
    });
  });

  describe('buildAttachmentExtra - image attachment info (Issue #3679)', () => {
    it('should include image attachment info for image attachments', () => {
      const imageAttachment = [{
        id: 'test-id',
        fileName: 'test.png',
        mimeType: 'image/png',
        size: 1024,
        localPath: '/tmp/test.png',
        source: 'user' as const,
        createdAt: Date.now(),
      }];

      const builder = new MessageBuilder(createFeishuMessageBuilderOptions());
      const result = builder.buildEnhancedContent({
        text: 'Hello',
        messageId: 'msg-123',
        attachments: imageAttachment,
      } as MessageData, 'chat-123');

      // Issue #3679: Simple image attachment info, no MCP tool guidance
      expect(result).toContain('Images listed above');
      expect(result).toContain('test.png');
      expect(result).toContain('/tmp/test.png');
      expect(result.match(/\/tmp\/test\.png/g)).toHaveLength(1);
      expect(result).toContain('Read tool');
      // Should NOT contain old MCP tool guidance
      expect(result).not.toContain('mcp__4_5v_mcp__analyze_image');
      expect(result).not.toContain('MUST analyze the image content');
      expect(result).not.toContain('Analysis Workflow');
    });

    it('should list multiple image attachments', () => {
      const imageAttachments = [
        {
          id: 'id-1',
          fileName: 'photo1.jpg',
          mimeType: 'image/jpeg',
          size: 2048,
          localPath: '/tmp/photo1.jpg',
          source: 'user' as const,
          createdAt: Date.now(),
        },
        {
          id: 'id-2',
          fileName: 'photo2.png',
          mimeType: 'image/png',
          size: 3072,
          localPath: '/tmp/photo2.png',
          source: 'user' as const,
          createdAt: Date.now(),
        },
      ];

      const builder = new MessageBuilder(createFeishuMessageBuilderOptions());
      const result = builder.buildEnhancedContent({
        text: 'Hello',
        messageId: 'msg-123',
        attachments: imageAttachments,
      } as MessageData, 'chat-123');

      expect(result.match(/MIME type: image\//g)).toHaveLength(2);
      expect(result).toContain('photo1.jpg');
      expect(result).toContain('photo2.png');
    });

    it('should not include image info for non-image attachments', () => {
      const textAttachment = [{
        id: 'test-id',
        fileName: 'test.txt',
        mimeType: 'text/plain',
        size: 1024,
        localPath: '/tmp/test.txt',
        source: 'user' as const,
        createdAt: Date.now(),
      }];

      const builder = new MessageBuilder(createFeishuMessageBuilderOptions());
      const result = builder.buildEnhancedContent({
        text: 'Hello',
        messageId: 'msg-123',
        attachments: textAttachment,
      } as MessageData, 'chat-123');

      expect(result).not.toContain('Image Attachments');
    });

    it('should not include image info when no attachments', () => {
      const builder = new MessageBuilder(createFeishuMessageBuilderOptions());
      const result = builder.buildEnhancedContent({
        text: 'Hello',
        messageId: 'msg-123',
      }, 'chat-123');

      expect(result).not.toContain('Image Attachments');
    });
  });

  describe('buildToolsSection - channel CLI Skill commands', () => {
    it('should include the send_text CLI command', () => {
      const result = messageBuilder.buildEnhancedContent({
        text: 'Hello',
        messageId: 'msg-123',
      }, 'chat-123', withTools(['send_text']));

      expect(result).toContain('`send_text`');
      expect(result).toContain('chat-123');
    });

    it('should include send_card when available', () => {
      const result = messageBuilder.buildEnhancedContent({
        text: 'Hello',
        messageId: 'msg-123',
      }, 'chat-123', withTools(['send_text', 'send_card']));

      expect(result).toContain('`send_card`');
    });

    it('should omit send_card help when legacy capabilities disable cards', () => {
      const result = messageBuilder.buildEnhancedContent({
        text: 'Hello',
        messageId: 'msg-123',
      }, 'chat-123', {
        ...DEFAULT_CHANNEL_CAPABILITIES,
        supportedChannelTools: undefined,
        supportsCard: false,
      });
      expect(result).not.toContain('`send_card`');
    });

    it('should include send_interactive when available', () => {
      const result = messageBuilder.buildEnhancedContent({
        text: 'Hello',
        messageId: 'msg-123',
      }, 'chat-123', withTools(['send_text', 'send_interactive']));

      expect(result).toContain('`send_interactive`');
    });

    it('should explain automatic final delivery and CLI use for extra messages', () => {
      const result = messageBuilder.buildEnhancedContent({
        text: 'Hello',
        messageId: 'msg-123',
      }, 'chat-123', withTools(['send_text']));

      expect(result).toContain(`${channelCli} help`);
      expect(result).toContain('ChatAgent delivers your final reply automatically');
    });

    it('should include the send_file CLI command when available', () => {
      const result = messageBuilder.buildEnhancedContent({
        text: 'Hello',
        messageId: 'msg-123',
      }, 'chat-123', withTools(['send_text', 'send_file']));

      expect(result).toContain('`send_file`');
    });

    it('should not include send_file when not in supportedChannelTools', () => {
      const result = messageBuilder.buildEnhancedContent({
        text: 'Hello',
        messageId: 'msg-123',
      }, 'chat-123', withTools(['send_text']));

      expect(result).toContain('send_file is NOT supported');
    });
  });

  describe('buildOutputFormatGuidance (Issue #962)', () => {
    it('should include output format guidance in regular messages', () => {
      const result = messageBuilder.buildEnhancedContent({
        text: 'Hello',
        messageId: 'msg-123',
      }, 'chat-123');

      expect(result).toContain('Output Format Requirements');
      expect(result).toContain('including raw JSON or code-only output');
    });

    it('should include correct and wrong format examples', () => {
      const result = messageBuilder.buildEnhancedContent({
        text: 'Hello',
        messageId: 'msg-123',
      }, 'chat-123');

      expect(result).not.toContain('✅ Correct Format');
      expect(result).not.toContain('❌ Wrong Format');
    });

    it('should not include output format guidance for skill commands', () => {
      const result = messageBuilder.buildEnhancedContent({
        text: '/reset',
        messageId: 'msg-123',
      }, 'chat-123');

      expect(result).not.toContain('Output Format Requirements');
    });
  });

  describe('Feishu @ mention section', () => {
    it('should include mention section when senderOpenId is provided', () => {
      const result = messageBuilder.buildEnhancedContent({
        text: 'Hello',
        messageId: 'msg-123',
        senderOpenId: 'user-456',
      }, 'chat-123');

      expect(result).toContain('@ Mention the User');
      expect(result).toContain('user-456');
    });

    it('should not include mention section when senderOpenId is not provided', () => {
      const result = messageBuilder.buildEnhancedContent({
        text: 'Hello',
        messageId: 'msg-123',
      }, 'chat-123');

      expect(result).not.toContain('@ Mention the User');
    });

    it('should not include mention section when supportsMention is false', () => {
      const result = messageBuilder.buildEnhancedContent({
        text: 'Hello',
        messageId: 'msg-123',
        senderOpenId: 'user-456',
      }, 'chat-123', { ...DEFAULT_CHANNEL_CAPABILITIES, supportsMention: false });

      expect(result).not.toContain('@ Mention the User');
    });
  });
});

// Issue #4705: the appended canonical CLI help must respect the same
// capability gate as the tool list above it, or the prompt contradicts itself.
describe('channel CLI guidance capability gating', () => {
  const build = (capabilities: Partial<ChannelCapabilities>): string =>
    new MessageBuilder(createFeishuMessageBuilderOptions()).buildEnhancedContent(
      { text: 'Question', messageId: 'm1' }, 'oc_owned_chat',
      { ...DEFAULT_CHANNEL_CAPABILITIES, ...capabilities },
    );

  it('explains TUI visibility and gives a usable artifact delivery path', () => {
    const out = build({ supportsFile: true, supportedChannelTools: ['send_file'] });
    expect(out).toContain('cannot see or interact with the Codex TUI');
    expect(out).toContain('Host-local paths and file:// links are not accessible');
    expect(out).toContain('send a chat attachment with send_file and check its successful CLI result');
    expect(out).toContain('content preview');
    expect(out).toContain('Report any delivery failure explicitly');
    expect(out.match(/cannot see or interact with the Codex TUI/g)).toHaveLength(1);
  });

  it('uses final-reply previews when attachment delivery is unavailable', () => {
    const out = build({ supportsFile: false, supportedChannelTools: [] });
    expect(out).toContain('include a useful content preview in your final reply');
    expect(out).toContain('attachments are unavailable on this channel');
    expect(out).not.toContain('send a chat attachment with send_file');
  });

  it('does not advertise send_file when the channel says it is unsupported', () => {
    const out = build({ supportsFile: false, supportedChannelTools: ['send_text'] });
    expect(out).toContain('send_file is NOT supported');
    expect(out).not.toMatch(/Supported commands:.*send_file/);
    expect(out).toMatch(/Supported commands:.*send_text/);
  });

  it('advertises the full vocabulary when every tool is supported', () => {
    const out = build({
      supportsFile: true,
      supportedChannelTools: ['send_text', 'send_card', 'send_interactive', 'send_file'],
    });
    expect(out).toMatch(/Supported commands:.*send_file/);
    expect(out).not.toContain('send_file is NOT supported');
  });

  it('honors an explicit empty channel-CLI command list even when format capabilities are true', () => {
    const out = build({ supportsFile: true, supportsCard: true, supportedChannelTools: [] });
    expect(out).not.toMatch(/Supported commands:.*(?:send_file|send_card|send_interactive|send_text)/);
    expect(out).not.toContain('request_private_input');
    expect(out).not.toContain('--thread-root');
  });

  it('derives the same conservative send commands for stable and dynamic guidance when no list is supplied', () => {
    const out = build({ supportsFile: false, supportsCard: false, supportedChannelTools: undefined });
    expect(out).not.toMatch(/Supported commands:.*(?:send_file|send_card|send_interactive)/);
    expect(out).not.toContain('`disclaude channel send_interactive`');
    expect(out).toMatch(/Supported commands:.*send_text/);
  });

  it('narrows CLI guidance to explicitly supported commands without enabling unrelated format flags', () => {
    const out = build({ supportsFile: true, supportsCard: true, supportedChannelTools: ['send_text'] });
    expect(out).not.toMatch(/Supported commands:.*(?:send_file|send_card|send_interactive)/);
    expect(out).toMatch(/Supported commands:.*send_text/);
  });
});

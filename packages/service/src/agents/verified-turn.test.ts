import { afterEach, describe, expect, it } from 'vitest';
import type { AgentInputContext, IncomingMessage } from '@disclaude/core';
import { bindVerifiedInputContext, getIncomingInputSource, registerFeishuInputSource } from './input-provenance.js';
import { admitVerifiedTurn, readActiveVerifiedTurn, releaseVerifiedTurn, type ActiveVerifiedTurn } from './verified-turn.js';

const admitted: ActiveVerifiedTurn[] = [];
afterEach(() => { for (const turn of admitted.splice(0)) { releaseVerifiedTurn(turn); } });

function verified(chatId: string, actorId = 'ou-user', threadRootId?: string): AgentInputContext {
  const message: IncomingMessage = { messageId: `${chatId}-${actorId}-om`, chatId, userId: actorId,
    content: 'run it', messageType: 'text', ...(threadRootId ? { metadata: { threadRootId } } : {}) };
  const context: AgentInputContext = { chatId, actorId, sourceMessageId: message.messageId,
    ...(threadRootId ? { threadRootId } : {}) };
  registerFeishuInputSource(message, 'om-platform-source', 'user');
  return bindVerifiedInputContext(context, getIncomingInputSource(message));
}

describe('active verified turn registry', () => {
  it('attributes a chat to the turn admitted from in-process provenance', () => {
    admitted.push(admitVerifiedTurn(verified('oc-chat', 'ou-alice', 'om-topic'))!);
    expect(readActiveVerifiedTurn('oc-chat')).toEqual({ channel: 'feishu', chatId: 'oc-chat', actorId: 'ou-alice',
      inputMessageId: 'oc-chat-ou-alice-om', sourceMessageId: 'om-platform-source', threadRootId: 'om-topic' });
    expect(readActiveVerifiedTurn('oc-other')).toBeUndefined();
  });

  it('registers nothing for a context a request body or transcript could produce', () => {
    expect(admitVerifiedTurn(undefined)).toBeUndefined();
    expect(admitVerifiedTurn({ chatId: 'oc-chat', actorId: 'ou-user', sourceMessageId: 'x' })).toBeUndefined();
    const bound = verified('oc-chat');
    expect(admitVerifiedTurn(JSON.parse(JSON.stringify(bound)))).toBeUndefined();
    expect(admitVerifiedTurn({ ...bound, actorId: 'ou-forged' })).toBeUndefined();
    expect(readActiveVerifiedTurn('oc-chat')).toBeUndefined();
  });

  it('keeps a chat on its latest turn and ignores a stale release', () => {
    const first = admitVerifiedTurn(verified('oc-chat', 'ou-alice'))!;
    const second = admitVerifiedTurn(verified('oc-chat', 'ou-bob'))!;
    admitted.push(second);
    expect(readActiveVerifiedTurn('oc-chat')?.actorId).toBe('ou-bob');
    releaseVerifiedTurn(first);
    expect(readActiveVerifiedTurn('oc-chat')?.actorId).toBe('ou-bob');
    releaseVerifiedTurn(second);
    expect(readActiveVerifiedTurn('oc-chat')).toBeUndefined();
    releaseVerifiedTurn(undefined);
  });

  it('hands out frozen facts', () => {
    admitted.push(admitVerifiedTurn(verified('oc-chat'))!);
    const facts = readActiveVerifiedTurn('oc-chat')!;
    expect(Object.isFrozen(facts)).toBe(true);
  });
});

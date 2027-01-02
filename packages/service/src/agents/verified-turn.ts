import type { AgentInputContext } from '@disclaude/core';
import { readVerifiedInputSource, type VerifiedFeishuInput } from './input-provenance.js';

/** The verified human turn a chat is serving right now. Provenance only:
 * callers still enforce permissions and Project scope (Issue #5549). */
export interface ActiveVerifiedTurn {
  readonly facts: Readonly<VerifiedFeishuInput>;
}

// Process-local, keyed by chat: a ChatAgent serves one turn per chat, so a
// CLI call that names the chat is attributed to the turn that chat is serving.
// REST pushes, scheduled turns and replayed messages carry no in-process
// provenance and never register here.
const activeTurns = new Map<string, ActiveVerifiedTurn>();

/** Register the verified human turn behind `context` when it carries
 * in-process provenance. Call at native turn admission: a message merely
 * queued behind a running turn must not replace that turn's identity. */
export function admitVerifiedTurn(
  context: Readonly<AgentInputContext> | undefined,
): ActiveVerifiedTurn | undefined {
  const facts = readVerifiedInputSource(context);
  if (!facts) { return undefined; }
  const turn: ActiveVerifiedTurn = Object.freeze({ facts });
  activeTurns.set(facts.chatId, turn);
  return turn;
}

/** Clear `turn` only while it is still the chat's active turn; a later
 * admission for the same chat is left in place. */
export function releaseVerifiedTurn(turn: ActiveVerifiedTurn | undefined): void {
  if (turn && activeTurns.get(turn.facts.chatId) === turn) {
    activeTurns.delete(turn.facts.chatId);
  }
}

/** Identity of a chat's active verified turn, or undefined when that chat is
 * not serving a verified human turn (nothing a request body can supply). */
export function readActiveVerifiedTurn(chatId: string): Readonly<VerifiedFeishuInput> | undefined {
  return activeTurns.get(chatId)?.facts;
}

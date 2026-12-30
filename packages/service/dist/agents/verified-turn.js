import { readVerifiedInputSource } from './input-provenance.js';
// Process-local, keyed by chat: a ChatAgent serves one turn per chat, so a
// CLI call that names the chat is attributed to the turn that chat is serving.
// REST pushes, scheduled turns and replayed messages carry no in-process
// provenance and never register here.
const activeTurns = new Map();
/** Register the verified human turn behind `context` when it carries
 * in-process provenance. Call at native turn admission: a message merely
 * queued behind a running turn must not replace that turn's identity. */
export function admitVerifiedTurn(context) {
    const facts = readVerifiedInputSource(context);
    if (!facts) {
        return undefined;
    }
    const turn = Object.freeze({ facts });
    activeTurns.set(facts.chatId, turn);
    return turn;
}
/** Clear `turn` only while it is still the chat's active turn; a later
 * admission for the same chat is left in place. */
export function releaseVerifiedTurn(turn) {
    if (turn && activeTurns.get(turn.facts.chatId) === turn) {
        activeTurns.delete(turn.facts.chatId);
    }
}
/** Identity of a chat's active verified turn, or undefined when that chat is
 * not serving a verified human turn (nothing a request body can supply). */
export function readActiveVerifiedTurn(chatId) {
    return activeTurns.get(chatId)?.facts;
}

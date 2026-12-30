/**
 * agy conversation session state (Issue #5807, stage 2/3).
 *
 * Disclaude remembers which agy conversation (`--conversation <id>`) serves
 * each sessionKey, plus the workspace, last step index, transcript length,
 * reply hash and cumulative usage baseline. On the next turn:
 *
 *  - a fresh matching record continues the same agy conversation (no history
 *    re-sent);
 *  - anything else (no record, TTL expiry, workspace mismatch, model mismatch,
 *    conversation/transcript missing or shorter than remembered, or a reply
 *    that does not match what was stored) falls back to a new conversation
 *    whose prompt carries a bounded replay of the session history.
 *
 * The map survives service restarts (JSON on disk, LRU-capped at
 * `maxConversations` and expiring after `keepConversationMs`, default 24h/32).
 * Snapshots and branches copy the SQLite conversation store and transcript so
 * a fork starts with the same history without touching the original.
 */
import { createHash, randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync, } from 'node:fs';
import { dirname, join } from 'node:path';
import { conversationDb, conversationStoreExists, copyStore, listConversationIds, } from './live.js';
import { readTranscriptLines, transcriptExists, transcriptPath } from './transcript.js';
export const DEFAULT_KEEP_CONVERSATION_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_MAX_CONVERSATIONS = 32;
export function emptySessionState() {
    return { version: 1, sessions: {} };
}
/** Where the session map lives for an isolated agy home. */
export function sessionStateFile(home) {
    return join(home, '.disclaude-agy-sessions.json');
}
/** Hash of a reply for the continuation integrity check. */
export function replyHash(reply) {
    return createHash('sha256')
        .update(String(reply ?? ''))
        .digest('hex')
        .slice(0, 32);
}
/** Load the persisted map, returning an empty one when absent or corrupt. */
export function loadSessionState(home) {
    const file = sessionStateFile(home);
    try {
        const parsed = JSON.parse(readFileSync(file, 'utf8'));
        if (!parsed || typeof parsed !== 'object') {
            return emptySessionState();
        }
        const raw = parsed.sessions;
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
            return emptySessionState();
        }
        const sessions = {};
        for (const [key, value] of Object.entries(raw)) {
            if (!value || typeof value !== 'object') {
                continue;
            }
            const record = value;
            if (typeof record.conversationId !== 'string' ||
                !record.conversationId ||
                typeof record.workspace !== 'string' ||
                typeof record.updatedAt !== 'number') {
                continue;
            }
            sessions[key] = {
                conversationId: record.conversationId,
                workspace: record.workspace,
                updatedAt: record.updatedAt,
                lastStep: typeof record.lastStep === 'number' ? record.lastStep : -1,
                transcriptLines: typeof record.transcriptLines === 'number' ? record.transcriptLines : 0,
                lastReplyHash: typeof record.lastReplyHash === 'string' ? record.lastReplyHash : '',
                ...(typeof record.model === 'string' && record.model ? { model: record.model } : {}),
                ...(record.usageTotals && typeof record.usageTotals === 'object'
                    ? { usageTotals: record.usageTotals }
                    : {}),
                ...(record.usageCursor ? { usageCursor: record.usageCursor } : {}),
            };
        }
        return { version: 1, sessions };
    }
    catch {
        return emptySessionState();
    }
}
/** Prune expired and least-recently-used records, then write atomically. */
export function pruneSessions(state, options = {}) {
    const now = options.now ?? Date.now();
    const keepMs = options.keepMs ?? DEFAULT_KEEP_CONVERSATION_MS;
    const max = Math.max(1, options.maxConversations ?? DEFAULT_MAX_CONVERSATIONS);
    const entries = Object.entries(state.sessions)
        .filter(([, record]) => now - record.updatedAt <= keepMs)
        .sort((a, b) => b[1].updatedAt - a[1].updatedAt)
        .slice(0, max);
    return { version: 1, sessions: Object.fromEntries(entries) };
}
export function saveSessionState(home, state, options = {}) {
    const pruned = pruneSessions(state, options);
    const file = sessionStateFile(home);
    try {
        mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
        const temp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
        writeFileSync(temp, `${JSON.stringify(pruned, null, 2)}\n`, { mode: 0o600 });
        renameSync(temp, file);
    }
    catch {
        /* best effort: the next turn simply replays instead of continuing */
    }
    return pruned;
}
/** Look up a session's live record, excluding expired entries. */
export function getSessionRecord(state, sessionKey, options = {}) {
    const record = state.sessions[sessionKey];
    if (!record) {
        return null;
    }
    const now = options.now ?? Date.now();
    const keepMs = options.keepMs ?? DEFAULT_KEEP_CONVERSATION_MS;
    if (now - record.updatedAt > keepMs) {
        return null;
    }
    return record;
}
/**
 * Decide whether the next turn continues the remembered agy conversation or
 * starts a new one with a full replay. Never throws: any doubt means replay.
 */
export function decideContinuation(input) {
    const now = input.now ?? Date.now();
    const keepMs = input.keepMs ?? DEFAULT_KEEP_CONVERSATION_MS;
    const raw = input.state.sessions[input.sessionKey];
    if (!raw) {
        return { mode: 'replay', reason: 'no-record' };
    }
    if (now - raw.updatedAt > keepMs) {
        delete input.state.sessions[input.sessionKey];
        return { mode: 'replay', reason: 'expired', previousConversationId: raw.conversationId };
    }
    if (raw.workspace !== input.workspace) {
        return {
            mode: 'replay',
            reason: 'workspace-mismatch',
            previousConversationId: raw.conversationId,
        };
    }
    if (raw.model && input.model && raw.model !== input.model) {
        return { mode: 'replay', reason: 'model-mismatch', previousConversationId: raw.conversationId };
    }
    if (!conversationStoreExists(input.home, raw.conversationId)) {
        return {
            mode: 'replay',
            reason: 'conversation-missing',
            previousConversationId: raw.conversationId,
        };
    }
    if (!transcriptExists(input.home, raw.conversationId)) {
        return {
            mode: 'replay',
            reason: 'transcript-missing',
            previousConversationId: raw.conversationId,
        };
    }
    if (readTranscriptLines(input.home, raw.conversationId).length < raw.transcriptLines) {
        return {
            mode: 'replay',
            reason: 'transcript-shorter',
            previousConversationId: raw.conversationId,
        };
    }
    if (input.expectedReplyHash &&
        raw.lastReplyHash &&
        input.expectedReplyHash !== raw.lastReplyHash) {
        return { mode: 'replay', reason: 'reply-mismatch', previousConversationId: raw.conversationId };
    }
    return { mode: 'continue', reason: 'matched', conversationId: raw.conversationId, record: raw };
}
/** Update a session's record after a completed turn (caller saves the file). */
export function recordSessionTurn(state, sessionKey, input) {
    state.sessions[sessionKey] = {
        conversationId: input.conversationId,
        workspace: input.workspace,
        updatedAt: input.now ?? Date.now(),
        lastStep: Number.isInteger(input.lastStep) ? input.lastStep : -1,
        transcriptLines: Math.max(0, Math.trunc(input.transcriptLines)),
        lastReplyHash: replyHash(input.lastReply),
        ...(input.model ? { model: input.model } : {}),
        ...(input.usageTotals ? { usageTotals: { ...input.usageTotals } } : {}),
        ...(input.usageCursor !== undefined ? { usageCursor: input.usageCursor } : {}),
    };
    return state;
}
/** Delete a session's record (called by forgetSession / reset). */
export function forgetSessionRecord(home, sessionKey) {
    const state = loadSessionState(home);
    if (!state.sessions[sessionKey]) {
        return false;
    }
    delete state.sessions[sessionKey];
    saveSessionState(home, state);
    return true;
}
/** List remembered conversation ids, newest first. */
export function rememberedConversationIds(state) {
    return [...new Set(Object.values(state.sessions).map((record) => record.conversationId))];
}
/** Remove all session records and any orphaned conversation stores they owned. */
export function clearSessionState(home, options = {}) {
    const state = loadSessionState(home);
    if (options.deleteStores) {
        const owned = new Set(rememberedConversationIds(state));
        for (const id of owned) {
            const file = conversationDb(home, id);
            if (file) {
                rmSync(file, { force: true });
                rmSync(`${file}-wal`, { force: true });
                rmSync(`${file}-shm`, { force: true });
            }
            const transcript = transcriptPath(home, id);
            rmSync(transcript, { force: true });
        }
    }
    rmSync(sessionStateFile(home), { force: true });
}
export function snapshotsDir(home) {
    return join(home, '.gemini', 'antigravity-cli', 'conversations', '.disclaude-snapshots');
}
function safeLabel(label) {
    return String(label ?? '')
        .replace(/[^A-Za-z0-9._-]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 64);
}
/**
 * Snapshot a conversation: consistent store copy plus transcript copy under
 * `<home>/.../conversations/.disclaude-snapshots/`.
 */
export function snapshotConversation(home, conversationId, label) {
    const name = safeLabel(label || `snapshot-${Date.now()}`);
    const source = conversationDb(home, conversationId);
    if (!source || !existsSync(source)) {
        return { ok: false, label: name, conversationId, reason: 'conversation store not found' };
    }
    const dir = join(snapshotsDir(home), name);
    const dbPath = join(dir, `${conversationId}.db`);
    if (!copyStore(source, dbPath)) {
        return { ok: false, label: name, conversationId, reason: 'store copy failed' };
    }
    const sourceTranscript = transcriptPath(home, conversationId);
    const savedTranscript = join(dir, `${conversationId}.transcript_full.jsonl`);
    let transcriptSaved;
    if (existsSync(sourceTranscript)) {
        try {
            mkdirSync(dir, { recursive: true, mode: 0o700 });
            copyFileSync(sourceTranscript, savedTranscript);
            transcriptSaved = savedTranscript;
        }
        catch {
            /* store snapshot still usable on its own */
        }
    }
    return {
        ok: true,
        label: name,
        conversationId,
        dbPath,
        ...(transcriptSaved ? { transcriptPath: transcriptSaved } : {}),
    };
}
function generatedConversationId() {
    // agy ids are UUID-like; any filename-safe unique id works for --conversation
    return `dc-${randomBytes(12).toString('hex')}`;
}
/**
 * Branch/fork a conversation: copy its store (and transcript) to a new id the
 * next agy `--conversation` invocation can resume. The source is untouched.
 */
export function branchConversation(home, sourceId, options = {}) {
    const source = conversationDb(home, sourceId);
    if (!source || !existsSync(source)) {
        return { ok: false, reason: 'source conversation not found' };
    }
    const newId = options.newId && /^[A-Za-z0-9._-]+$/.test(options.newId)
        ? options.newId
        : generatedConversationId();
    if (newId === sourceId) {
        return { ok: false, reason: 'branch id must differ from the source' };
    }
    const dest = conversationDb(home, newId);
    if (!dest) {
        return { ok: false, reason: 'invalid branch id' };
    }
    if (existsSync(dest)) {
        return { ok: false, reason: 'branch conversation already exists' };
    }
    if (!copyStore(source, dest)) {
        return { ok: false, reason: 'store copy failed' };
    }
    const sourceTranscript = transcriptPath(home, sourceId);
    if (existsSync(sourceTranscript)) {
        const lines = readTranscriptLines(home, sourceId);
        const kept = typeof options.transcriptLines === 'number'
            ? lines.slice(0, Math.max(0, Math.trunc(options.transcriptLines)))
            : lines;
        const destTranscript = transcriptPath(home, newId);
        try {
            mkdirSync(dirname(destTranscript), { recursive: true, mode: 0o700 });
            writeFileSync(destTranscript, kept.join('\n') + (kept.length ? '\n' : ''), { mode: 0o600 });
        }
        catch {
            rmSync(dest, { force: true });
            return { ok: false, reason: 'transcript copy failed' };
        }
    }
    return { ok: true, conversationId: newId };
}
/** Fork is the branch of a conversation at its current end. */
export const forkConversation = (home, sourceId, options = {}) => branchConversation(home, sourceId, options);
/** Conversation ids known to the store, useful for tests and diagnostics. */
export function knownConversationIds(home) {
    return listConversationIds(home);
}

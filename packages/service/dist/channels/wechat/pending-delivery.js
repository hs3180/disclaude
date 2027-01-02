import * as fs from 'node:fs/promises';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
export function sha256File(data) {
    return createHash('sha256').update(data).digest('hex');
}
/**
 * #5788: the ONE status summary sent after a re-send trigger. Stale progress is
 * a count + last line here, never replayed one by one; entries that could not
 * be re-sent in this trigger are stated so the peer is not left guessing.
 */
export function buildPendingDeliverySummary(delivered, missed, lastMissed, expired) {
    const parts = [`Earlier attachment now delivered: ${delivered.join(', ')}`];
    if (missed > 0) {
        parts.push(`${missed} earlier progress update${missed === 1 ? '' : 's'} for this task could not be delivered${lastMissed ? `; the last was: ${lastMissed}` : ''}`);
    }
    if (expired.stale > 0) {
        parts.push(`${expired.stale} earlier attachment${expired.stale === 1 ? '' : 's'} could not be re-sent (missing or changed since refusal)`);
    }
    if (expired.exhausted > 0) {
        parts.push(`${expired.exhausted} earlier attachment${expired.exhausted === 1 ? '' : 's'} failed again and will not be retried automatically`);
    }
    return parts.join('. ');
}
const KINDS = new Set(['image', 'video', 'file']);
const CLASSIFICATIONS = new Set(['platform_rejected', 'send_failed', 'unknown']);
const STATUSES = new Set(['pending', 'delivered', 'exhausted', 'stale']);
function parseProgressSummary(raw) {
    if (!raw || typeof raw !== 'object') {
        return undefined;
    }
    const s = raw;
    if (typeof s.missed !== 'number' || !(s.missed > 0)) {
        return undefined;
    }
    return { missed: Math.floor(s.missed), ...(typeof s.last === 'string' && s.last ? { last: s.last.slice(0, 160) } : {}) };
}
/** Defensive parse of a hand-edited or partially written ledger; anything malformed is dropped, not trusted. */
export function parsePendingDeliveries(raw) {
    if (!Array.isArray(raw)) {
        return [];
    }
    const out = [];
    for (const item of raw) {
        if (!item || typeof item !== 'object') {
            continue;
        }
        const e = item;
        if (typeof e.id !== 'string' || typeof e.peer !== 'string' || typeof e.filePath !== 'string' || typeof e.sha256 !== 'string'
            || typeof e.fileName !== 'string' || typeof e.bytes !== 'number' || typeof e.createdAt !== 'string') {
            continue;
        }
        if (!KINDS.has(String(e.kind)) || !CLASSIFICATIONS.has(String(e.classification)) || !STATUSES.has(String(e.status))) {
            continue;
        }
        const progressSummary = parseProgressSummary(e.progressSummary);
        out.push({
            id: e.id, peer: e.peer, filePath: e.filePath, sha256: e.sha256, fileName: e.fileName,
            kind: e.kind, bytes: e.bytes,
            classification: e.classification,
            ...(typeof e.apiCode === 'number' ? { apiCode: e.apiCode } : {}),
            ...(typeof e.diagnosticId === 'string' ? { diagnosticId: e.diagnosticId } : {}),
            ...(typeof e.taskId === 'string' ? { taskId: e.taskId } : {}),
            ...(progressSummary ? { progressSummary } : {}),
            createdAt: e.createdAt,
            attempts: typeof e.attempts === 'number' && e.attempts >= 0 ? e.attempts : 0,
            status: e.status,
            ...(typeof e.lastAttemptAt === 'string' ? { lastAttemptAt: e.lastAttemptAt } : {}),
            ...(typeof e.lastError === 'string' ? { lastError: e.lastError.slice(0, 300) } : {}),
        });
    }
    return out;
}
/** Owner-only, atomic JSON file. The directory must belong to one account (same rule as the session store). */
export class WeChatPendingDeliveryStore {
    dir;
    /** Terminal entries are pruned oldest-first so the ledger cannot grow without bound. */
    static MAX_ENTRIES = 200;
    constructor(dir) {
        this.dir = dir;
    }
    get file() { return join(this.dir, 'pending-delivery.json'); }
    async load() {
        let text;
        try {
            const { file } = this;
            const stat = await fs.lstat(file);
            if (!stat.isFile() || stat.size > 4 * 1024 * 1024) {
                throw new Error('invalid file');
            }
            await fs.chmod(file, 0o600);
            text = await fs.readFile(file, 'utf8');
        }
        catch (error) {
            if (error.code === 'ENOENT') {
                return [];
            }
            throw new Error('Cannot read WeChat pending-delivery.json; repair or remove the state file', { cause: error });
        }
        try {
            return parsePendingDeliveries(JSON.parse(text));
        }
        catch (error) {
            throw new Error('Cannot read WeChat pending-delivery.json; repair or remove the state file', { cause: error });
        }
    }
    async save(entries) {
        await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
        const kept = this.prune(entries);
        const tmp = `${this.file}.${process.pid}.tmp`;
        await fs.writeFile(tmp, JSON.stringify(kept), { mode: 0o600 });
        await fs.rename(tmp, this.file);
    }
    prune(entries) {
        if (entries.length <= WeChatPendingDeliveryStore.MAX_ENTRIES) {
            return entries;
        }
        const terminal = (e) => e.status !== 'pending';
        const drop = entries.filter(terminal).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
        const dropIds = new Set(drop.slice(0, entries.length - WeChatPendingDeliveryStore.MAX_ENTRIES).map((e) => e.id));
        return entries.filter((e) => !dropIds.has(e.id));
    }
    async record(input) {
        const now = new Date().toISOString();
        const entry = { ...input, id: randomUUID(), createdAt: now, attempts: 0, status: 'pending' };
        const entries = await this.load();
        // Same artifact for the same peer already waiting → refresh, don't duplicate (#5630 spirit).
        const existing = entries.findIndex((e) => e.status === 'pending' && e.peer === input.peer && e.sha256 === input.sha256 && e.filePath === input.filePath);
        if (existing >= 0) {
            entries[existing] = { ...entries[existing], ...input, id: entries[existing].id, createdAt: entries[existing].createdAt };
        }
        else {
            entries.push(entry);
        }
        await this.save(entries);
        return existing >= 0 ? entries[existing] : entry;
    }
    async update(id, patch) {
        const entries = await this.load();
        const idx = entries.findIndex((e) => e.id === id);
        if (idx < 0) {
            return undefined;
        }
        entries[idx] = { ...entries[idx], ...patch, id };
        await this.save(entries);
        return entries[idx];
    }
    /** Queryable "completed, pending delivery" view for one peer (or every peer). */
    async pending(peer) {
        return (await this.load()).filter((e) => e.status === 'pending' && (peer === undefined || e.peer === peer));
    }
}

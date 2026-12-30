import * as fs from 'node:fs/promises';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

/**
 * #5788 (T-140): the durable "completed, pending delivery" ledger for WeChat
 * attachments the platform explicitly refused. A generated artifact whose
 * platform send was rejected is NOT delivered — and until now it was also
 * nowhere: the next peer message could not re-send it because nothing on disk
 * remembered it. Each entry binds the peer reply context to the artifact
 * (path + SHA-256 + size), the refusal classification and its diagnostic id.
 *
 * Resend is bounded to ONE attempt per entry (`attempts` is persisted BEFORE
 * the attempt, so a crash mid-send can never turn into a duplicate after
 * restart). An unknown outcome is recorded, never auto-retried. Nothing here
 * ever claims delivery: `delivered` means the platform accepted the send,
 * which is exactly the `phoneReceipt: 'unverifiable_server_side'` boundary of
 * the #5719 ledger.
 */
export type WeChatPendingDeliveryKind = 'image' | 'video' | 'file';
/** `platform_rejected` = explicit -2 refusal; `send_failed` = other API error at send; `unknown` = non-API throw (timeout/abort). */
export type WeChatPendingDeliveryClassification = 'platform_rejected' | 'send_failed' | 'unknown';
export type WeChatPendingDeliveryStatus = 'pending' | 'delivered' | 'exhausted' | 'stale';

export interface WeChatPendingDelivery {
  id: string;
  /** Raw peer id — stored only in this account's owner-only state dir, like reply contexts. */
  peer: string;
  filePath: string;
  sha256: string;
  fileName: string;
  kind: WeChatPendingDeliveryKind;
  bytes: number;
  classification: WeChatPendingDeliveryClassification;
  apiCode?: number;
  diagnosticId?: string;
  /** Task/run that produced the artifact, when the caller knows it. */
  taskId?: string;
  createdAt: string;
  /** Bounded re-send: a new peer message attempts each entry at most once. */
  attempts: number;
  status: WeChatPendingDeliveryStatus;
  lastAttemptAt?: string;
  lastError?: string;
}

export type WeChatPendingDeliveryInput = Pick<WeChatPendingDelivery, 'peer' | 'filePath' | 'sha256' | 'fileName' | 'kind' | 'bytes' | 'classification'>
  & Pick<WeChatPendingDelivery, 'apiCode' | 'diagnosticId' | 'taskId'>;

export function sha256File(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

const KINDS: ReadonlySet<string> = new Set(['image', 'video', 'file']);
const CLASSIFICATIONS: ReadonlySet<string> = new Set(['platform_rejected', 'send_failed', 'unknown']);
const STATUSES: ReadonlySet<string> = new Set(['pending', 'delivered', 'exhausted', 'stale']);

/** Defensive parse of a hand-edited or partially written ledger; anything malformed is dropped, not trusted. */
export function parsePendingDeliveries(raw: unknown): WeChatPendingDelivery[] {
  if (!Array.isArray(raw)) { return []; }
  const out: WeChatPendingDelivery[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') { continue; }
    const e = item as Record<string, unknown>;
    if (typeof e.id !== 'string' || typeof e.peer !== 'string' || typeof e.filePath !== 'string' || typeof e.sha256 !== 'string'
      || typeof e.fileName !== 'string' || typeof e.bytes !== 'number' || typeof e.createdAt !== 'string') { continue; }
    if (!KINDS.has(String(e.kind)) || !CLASSIFICATIONS.has(String(e.classification)) || !STATUSES.has(String(e.status))) { continue; }
    out.push({
      id: e.id, peer: e.peer, filePath: e.filePath, sha256: e.sha256, fileName: e.fileName,
      kind: e.kind as WeChatPendingDeliveryKind, bytes: e.bytes,
      classification: e.classification as WeChatPendingDeliveryClassification,
      ...(typeof e.apiCode === 'number' ? { apiCode: e.apiCode } : {}),
      ...(typeof e.diagnosticId === 'string' ? { diagnosticId: e.diagnosticId } : {}),
      ...(typeof e.taskId === 'string' ? { taskId: e.taskId } : {}),
      createdAt: e.createdAt,
      attempts: typeof e.attempts === 'number' && e.attempts >= 0 ? e.attempts : 0,
      status: e.status as WeChatPendingDeliveryStatus,
      ...(typeof e.lastAttemptAt === 'string' ? { lastAttemptAt: e.lastAttemptAt } : {}),
      ...(typeof e.lastError === 'string' ? { lastError: e.lastError.slice(0, 300) } : {}),
    });
  }
  return out;
}

/** Owner-only, atomic JSON file. The directory must belong to one account (same rule as the session store). */
export class WeChatPendingDeliveryStore {
  /** Terminal entries are pruned oldest-first so the ledger cannot grow without bound. */
  static readonly MAX_ENTRIES = 200;
  constructor(readonly dir: string) {}

  private get file(): string { return join(this.dir, 'pending-delivery.json'); }

  async load(): Promise<WeChatPendingDelivery[]> {
    let text: string;
    try {
      const { file } = this;
      const stat = await fs.lstat(file);
      if (!stat.isFile() || stat.size > 4 * 1024 * 1024) { throw new Error('invalid file'); }
      await fs.chmod(file, 0o600);
      text = await fs.readFile(file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') { return []; }
      throw new Error('Cannot read WeChat pending-delivery.json; repair or remove the state file', { cause: error });
    }
    try { return parsePendingDeliveries(JSON.parse(text)); } catch (error) {
      throw new Error('Cannot read WeChat pending-delivery.json; repair or remove the state file', { cause: error });
    }
  }

  async save(entries: WeChatPendingDelivery[]): Promise<void> {
    await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
    const kept = this.prune(entries);
    const tmp = `${this.file}.${process.pid}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(kept), { mode: 0o600 });
    await fs.rename(tmp, this.file);
  }

  private prune(entries: WeChatPendingDelivery[]): WeChatPendingDelivery[] {
    if (entries.length <= WeChatPendingDeliveryStore.MAX_ENTRIES) { return entries; }
    const terminal = (e: WeChatPendingDelivery) => e.status !== 'pending';
    const drop = entries.filter(terminal).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const dropIds = new Set(drop.slice(0, entries.length - WeChatPendingDeliveryStore.MAX_ENTRIES).map((e) => e.id));
    return entries.filter((e) => !dropIds.has(e.id));
  }

  async record(input: WeChatPendingDeliveryInput): Promise<WeChatPendingDelivery> {
    const now = new Date().toISOString();
    const entry: WeChatPendingDelivery = { ...input, id: randomUUID(), createdAt: now, attempts: 0, status: 'pending' };
    const entries = await this.load();
    // Same artifact for the same peer already waiting → refresh, don't duplicate (#5630 spirit).
    const existing = entries.findIndex((e) => e.status === 'pending' && e.peer === input.peer && e.sha256 === input.sha256 && e.filePath === input.filePath);
    if (existing >= 0) { entries[existing] = { ...entries[existing], ...input, id: entries[existing].id, createdAt: entries[existing].createdAt }; }
    else { entries.push(entry); }
    await this.save(entries);
    return existing >= 0 ? entries[existing] : entry;
  }

  async update(id: string, patch: Partial<Omit<WeChatPendingDelivery, 'id' | 'peer' | 'sha256'>>): Promise<WeChatPendingDelivery | undefined> {
    const entries = await this.load();
    const idx = entries.findIndex((e) => e.id === id);
    if (idx < 0) { return undefined; }
    entries[idx] = { ...entries[idx], ...patch, id };
    await this.save(entries);
    return entries[idx];
  }

  /** Queryable "completed, pending delivery" view for one peer (or every peer). */
  async pending(peer?: string): Promise<WeChatPendingDelivery[]> {
    return (await this.load()).filter((e) => e.status === 'pending' && (peer === undefined || e.peer === peer));
  }
}

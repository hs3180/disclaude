/**
 * FixedTextDeliveryStore - File-backed occurrence reservations for the
 * fixed-text outbound lane (Issue #5777).
 *
 * A fixed-text schedule is delivered at most once per occurrence. An
 * occurrence is identified by the task ID and the normalized scheduled time
 * (the wall-clock minute in the schedule's timezone, with its UTC offset), so
 * a duplicate tick, a hot reload or a process restart cannot produce a second
 * send of the same reminder, while every later occurrence stays independent.
 *
 * Storage location: workspace/schedules/.outbound/{task-id}.json — one file
 * per task holding the most recent {@link MAX_RECORDS_PER_TASK} records.
 * Every write is temp-file + rename, so a crash never leaves a half-written
 * file behind.
 *
 * Recovery (deliberately conservative): a record still `reserved` when a
 * process loads the store was left by a process that died while (or right
 * after) sending. Whether that body reached the transport is unknown, so the
 * record is settled as `uncertain` and the occurrence is never resent.
 *
 * A reservation whose record cannot be persisted is NOT granted: without a
 * recoverable record the next restart could turn the same occurrence into a
 * second send. The caller must then leave the body unattempted.
 *
 * @module @disclaude/core/scheduling
 */

import * as fsPromises from 'fs/promises';
import * as path from 'path';
import { randomUUID } from 'node:crypto';
import { createLogger } from '../utils/logger.js';

const logger = createLogger('FixedTextDeliveryStore');

/** Records kept per task; the oldest settled ones are pruned on write. */
const MAX_RECORDS_PER_TASK = 64;

export type SettledDeliveryState = 'accepted' | 'rejected' | 'uncertain' | 'unattempted';
export type FixedTextDeliveryState = 'reserved' | SettledDeliveryState;

const SETTLED_STATES: readonly SettledDeliveryState[] = ['accepted', 'rejected', 'uncertain', 'unattempted'];
const VALID_STATES: readonly FixedTextDeliveryState[] = ['reserved', ...SETTLED_STATES];

/** Persisted record of one fixed-text occurrence. */
export interface FixedTextDeliveryRecord {
  /** `<taskId>@<scheduled minute with UTC offset>` */
  occurrenceKey: string;
  taskId: string;
  state: FixedTextDeliveryState;
  /** ISO time of the reservation, taken before the transport call. */
  reservedAt: string;
  /** ISO time of the final state; absent while reserved. */
  settledAt?: string;
  /** Transport message id, when the transport returned one. */
  messageId?: string;
  /** Short machine-readable detail (rejection name, failure reason). */
  detail?: string;
}

export type ReservationResult =
  /** Granted: this caller owns the occurrence and may attempt the body. */
  | { kind: 'reserved' }
  /** Another delivery of the same occurrence is in flight in this process. */
  | { kind: 'in-progress' }
  /** The occurrence already has a final record; it is never attempted again. */
  | { kind: 'already-settled'; state: SettledDeliveryState }
  /** The record could not be persisted; the body must stay unattempted. */
  | { kind: 'persist-failed' };

export interface FixedTextDeliveryStoreOptions {
  /** Directory for the per-task record files */
  dir: string;
}

interface TaskDeliveryFile {
  taskId: string;
  deliveries: FixedTextDeliveryRecord[];
}

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

/**
 * Wall-clock minute of `date` in `timeZone`, with that zone's UTC offset at
 * that instant. Falls back to UTC when the zone is not understood by the
 * runtime (the instant stays unambiguous; only its label changes).
 */
function zonedMinute(date: Date, timeZone: string): { wall: string; offset: string } {
  let year: number;
  let month: number;
  let day: number;
  let hour: number;
  let minute: number;
  let second: number;
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    }).formatToParts(date);
    const read = (type: string): number => Number(parts.find((part) => part.type === type)?.value);
    year = read('year');
    month = read('month');
    day = read('day');
    hour = read('hour');
    minute = read('minute');
    second = read('second');
  } catch {
    return timeZone === 'UTC' ? { wall: 'invalid', offset: '+00:00' } : zonedMinute(date, 'UTC');
  }
  const asUtc = Date.UTC(year, month - 1, day, hour, minute, second);
  const wholeSeconds = Math.floor(date.getTime() / 1000) * 1000;
  const offsetMinutes = Math.round((asUtc - wholeSeconds) / 60000);
  const sign = offsetMinutes < 0 ? '-' : '+';
  const abs = Math.abs(offsetMinutes);
  return {
    wall: `${year}-${pad(month)}-${pad(day)}T${pad(hour)}:${pad(minute)}`,
    offset: `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`,
  };
}

/**
 * Normalize a scheduled time into an occurrence key: the wall-clock minute in
 * the schedule's timezone with its UTC offset, e.g.
 * `standup@2026-12-05T06:40+08:00`. Two ticks of the same minute normalize to
 * the same key; the next minute is a different, independent occurrence.
 */
export function formatFixedTextOccurrence(taskId: string, scheduledFor: Date, timeZone: string): string {
  const { wall, offset } = zonedMinute(scheduledFor, timeZone);
  return `${taskId}@${wall}${offset}`;
}

/** Most recent first, never dropping an in-flight reservation. */
function prune(deliveries: FixedTextDeliveryRecord[]): FixedTextDeliveryRecord[] {
  const sorted = [...deliveries].sort((a, b) => b.reservedAt.localeCompare(a.reservedAt));
  return sorted.filter((record, index) => record.state === 'reserved' || index < MAX_RECORDS_PER_TASK);
}

/**
 * FixedTextDeliveryStore - at-most-once record of fixed-text occurrences.
 *
 * Usage (see the Scheduler's `deliveryStore` option for the production wiring):
 * ```typescript
 * const store = new FixedTextDeliveryStore({ dir: './workspace/schedules/.outbound' });
 * const reservation = await store.reserve('task-id', 'task-id@2026-12-05T06:40+08:00');
 * if (reservation.kind === 'reserved') { /* attempt the body, then settle *\/ }
 * await store.settle('task-id', key, 'accepted', { messageId: 'om_1' });
 * ```
 */
export class FixedTextDeliveryStore {
  private readonly dir: string;
  /** In-memory records, source of truth after lazy initialization */
  private readonly files = new Map<string, TaskDeliveryFile>();
  /** Whether records have been loaded from disk */
  private initialized = false;
  /** Shared first load so concurrent reservations recover records exactly once. */
  private initPromise: Promise<void> | null = null;

  constructor(options: FixedTextDeliveryStoreOptions) {
    this.dir = options.dir;
    logger.info({ dir: this.dir }, 'FixedTextDeliveryStore initialized');
  }

  private ensureInitialized(): Promise<void> {
    if (this.initialized) { return Promise.resolve(); }
    this.initPromise ??= this.doInitialize();
    return this.initPromise;
  }

  private async doInitialize(): Promise<void> {
    try {
      await fsPromises.mkdir(this.dir, { recursive: true });
      await this.loadAllRecords();
    } catch (error) {
      logger.error({ err: error }, 'Failed to initialize FixedTextDeliveryStore (continuing memory-only)');
    }
    this.initialized = true;
  }

  /**
   * Load every per-task file. Records still `reserved` belong to a previous
   * process lifetime: settle them as `uncertain` (never resent) and persist
   * that before any new reservation can be granted.
   */
  private async loadAllRecords(): Promise<void> {
    let files: string[];
    try {
      files = await fsPromises.readdir(this.dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        logger.error({ err: error }, 'Error reading FixedTextDeliveryStore directory');
      }
      return;
    }

    const recoveredAt = new Date().toISOString();
    for (const file of files.filter((name) => name.endsWith('.json'))) {
      const filePath = path.join(this.dir, file);
      try {
        const parsed = JSON.parse(await fsPromises.readFile(filePath, 'utf-8')) as TaskDeliveryFile;
        if (typeof parsed.taskId !== 'string' || !Array.isArray(parsed.deliveries)) {
          throw new Error('malformed record file');
        }
        for (const record of parsed.deliveries) {
          if (typeof record.occurrenceKey !== 'string' || !VALID_STATES.includes(record.state)) {
            throw new Error('malformed delivery record');
          }
        }
        this.files.set(parsed.taskId, { taskId: parsed.taskId, deliveries: parsed.deliveries });
      } catch {
        // A corrupt file must not wedge the store, but dropping it also loses
        // the at-most-once guard, so say so.
        await fsPromises.unlink(filePath).catch(() => {});
        logger.warn({ file }, 'Dropped unreadable fixed-text delivery record file');
      }
    }

    for (const taskFile of this.files.values()) {
      const interrupted = taskFile.deliveries.filter((record) => record.state === 'reserved');
      if (interrupted.length === 0) { continue; }
      for (const record of interrupted) {
        record.state = 'uncertain';
        record.settledAt = recoveredAt;
        record.detail = 'recovered-after-restart';
      }
      logger.warn(
        { taskId: taskFile.taskId, occurrences: interrupted.map((record) => record.occurrenceKey) },
        'Fixed-text deliveries interrupted by a previous process were marked uncertain and will not be resent',
      );
      await this.persist(taskFile);
    }
  }

  private fileFor(taskId: string): TaskDeliveryFile {
    let taskFile = this.files.get(taskId);
    if (!taskFile) {
      taskFile = { taskId, deliveries: [] };
      this.files.set(taskId, taskFile);
    }
    return taskFile;
  }

  /** Sanitized file path for a task (same scheme as TaskFailureStore). */
  private getFilePath(taskId: string): string {
    const safeId = taskId.replace(/[^a-zA-Z0-9_-]/g, '_');
    return path.join(this.dir, `${safeId}.json`);
  }

  /** Atomic write (temp file + rename). Returns false after logging a failure. */
  private async persist(taskFile: TaskDeliveryFile): Promise<boolean> {
    taskFile.deliveries = prune(taskFile.deliveries);
    const target = this.getFilePath(taskFile.taskId);
    const temp = `${target}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await fsPromises.writeFile(temp, JSON.stringify(taskFile, null, 2), 'utf-8');
      await fsPromises.rename(temp, target);
      return true;
    } catch (error) {
      logger.error({ err: error, taskId: taskFile.taskId }, 'Failed to persist fixed-text delivery record');
      await fsPromises.unlink(temp).catch(() => {});
      return false;
    }
  }

  /**
   * Reserve one occurrence before its transport call. The reservation is
   * granted only once its record is on disk.
   */
  async reserve(taskId: string, occurrenceKey: string, now: Date = new Date()): Promise<ReservationResult> {
    await this.ensureInitialized();
    const taskFile = this.fileFor(taskId);
    const existing = taskFile.deliveries.find((record) => record.occurrenceKey === occurrenceKey);
    if (existing) {
      return existing.state === 'reserved'
        ? { kind: 'in-progress' }
        : { kind: 'already-settled', state: existing.state };
    }

    taskFile.deliveries.push({ occurrenceKey, taskId, state: 'reserved', reservedAt: now.toISOString() });
    if (!(await this.persist(taskFile))) {
      taskFile.deliveries = taskFile.deliveries.filter((record) => record.occurrenceKey !== occurrenceKey);
      return { kind: 'persist-failed' };
    }
    return { kind: 'reserved' };
  }

  /**
   * Give a reserved occurrence its final state. Never throws. If the final
   * state cannot be written, the record stays `reserved` on disk and the next
   * start settles it as `uncertain` — still never resent.
   */
  async settle(
    taskId: string,
    occurrenceKey: string,
    state: SettledDeliveryState,
    detail: { messageId?: string; reason?: string } = {},
    now: Date = new Date(),
  ): Promise<void> {
    await this.ensureInitialized();
    const record = this.fileFor(taskId).deliveries.find((entry) => entry.occurrenceKey === occurrenceKey);
    if (!record || record.state !== 'reserved') { return; }
    record.state = state;
    record.settledAt = now.toISOString();
    if (typeof detail.messageId === 'string' && detail.messageId.length > 0) {
      record.messageId = detail.messageId;
    }
    if (detail.reason) {
      record.detail = detail.reason.slice(0, 200);
    }
    await this.persist(this.fileFor(taskId));
  }

  /** Read-only snapshot of a task's records, most recent first. */
  async list(taskId: string): Promise<FixedTextDeliveryRecord[]> {
    await this.ensureInitialized();
    return prune(this.fileFor(taskId).deliveries.map((record) => ({ ...record })));
  }
}

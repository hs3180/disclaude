/**
 * Tests for FixedTextDeliveryStore (Issue #5777).
 *
 * Verifies the at-most-once occurrence reservations of the fixed-text
 * outbound lane: occurrence key normalization, grant-only-after-persist,
 * restart recovery (`reserved` → `uncertain`, never resent), non-throwing
 * settlement and bounded record files.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fsPromises from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import {
  FixedTextDeliveryStore,
  formatFixedTextOccurrence,
  type FixedTextDeliveryRecord,
} from './fixed-text-delivery-store.js';

describe('formatFixedTextOccurrence (Issue #5777)', () => {
  it('should key an occurrence by task ID and the normalized minute with its UTC offset', () => {
    const scheduled = new Date('2026-12-04T22:40:30Z');
    expect(formatFixedTextOccurrence('standup', scheduled, 'Asia/Shanghai')).toBe('standup@2026-12-05T06:40+08:00');
    expect(formatFixedTextOccurrence('standup', scheduled, 'UTC')).toBe('standup@2026-12-04T22:40+00:00');
    expect(formatFixedTextOccurrence('standup', scheduled, 'Asia/Kolkata')).toBe('standup@2026-12-05T04:10+05:30');
    expect(formatFixedTextOccurrence('standup', scheduled, 'America/New_York')).toBe('standup@2026-12-04T17:40-05:00');
  });

  it('should fold the same minute together and keep the next minute independent', () => {
    const timeZone = 'Asia/Shanghai';
    const first = formatFixedTextOccurrence('task', new Date('2026-12-04T22:40:00Z'), timeZone);
    expect(formatFixedTextOccurrence('task', new Date('2026-12-04T22:40:59Z'), timeZone)).toBe(first);
    expect(formatFixedTextOccurrence('task', new Date('2026-12-04T22:41:00Z'), timeZone)).not.toBe(first);
    // Different schedules never share an occurrence.
    expect(formatFixedTextOccurrence('other', new Date('2026-12-04T22:40:59Z'), timeZone)).not.toBe(first);
  });

  it('should use 00 for midnight and fall back to UTC for an unknown zone', () => {
    const midnight = new Date('2026-12-04T16:00:00Z'); // 00:00 on 12-05 in Asia/Shanghai
    expect(formatFixedTextOccurrence('task', midnight, 'Asia/Shanghai')).toBe('task@2026-12-05T00:00+08:00');
    expect(formatFixedTextOccurrence('task', midnight, 'Mars/Olympus_Mons')).toBe('task@2026-12-04T16:00+00:00');
  });
});

describe('FixedTextDeliveryStore (Issue #5777)', () => {
  const KEY = 'fixed-1@2026-12-05T06:40+08:00';
  const NEXT_KEY = 'fixed-1@2026-12-05T06:41+08:00';
  let dir: string;

  beforeEach(async () => {
    dir = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'fixed-text-store-'));
  });

  afterEach(async () => {
    await fsPromises.rm(dir, { recursive: true, force: true });
    await fsPromises.rm(`${dir}-moved`, { recursive: true, force: true });
  });

  const readRecords = async (storeDir: string): Promise<FixedTextDeliveryRecord[]> => {
    const parsed = JSON.parse(await fsPromises.readFile(path.join(storeDir, 'fixed-1.json'), 'utf-8')) as {
      deliveries: FixedTextDeliveryRecord[];
    };
    return parsed.deliveries;
  };

  it('should grant a reservation once, report its state and settle it durably', async () => {
    const store = new FixedTextDeliveryStore({ dir });
    expect(await store.reserve('fixed-1', KEY)).toEqual({ kind: 'reserved' });
    expect(await store.reserve('fixed-1', KEY)).toEqual({ kind: 'in-progress' });
    // Every later occurrence stays independent.
    expect(await store.reserve('fixed-1', NEXT_KEY)).toEqual({ kind: 'reserved' });

    await store.settle('fixed-1', KEY, 'accepted', { messageId: 'om_1' });
    expect(await store.reserve('fixed-1', KEY)).toEqual({ kind: 'already-settled', state: 'accepted' });
    // Settling twice, or settling an unknown occurrence, is a no-op.
    await store.settle('fixed-1', KEY, 'rejected', { reason: 'Error' });
    await store.settle('fixed-1', 'fixed-1@2026-12-05T06:39+08:00', 'accepted');
    const records = await store.list('fixed-1');
    expect(records.map((record) => [record.occurrenceKey, record.state, record.messageId])).toEqual([
      [NEXT_KEY, 'reserved', undefined],
      [KEY, 'accepted', 'om_1'],
    ]);

    // A restart reads the same records and never grants the occurrence again.
    const restarted = new FixedTextDeliveryStore({ dir });
    expect(await restarted.reserve('fixed-1', KEY)).toEqual({ kind: 'already-settled', state: 'accepted' });
  });

  it('should mark a reservation interrupted by a restart as uncertain and never resend it', async () => {
    const store = new FixedTextDeliveryStore({ dir });
    expect(await store.reserve('fixed-1', KEY)).toEqual({ kind: 'reserved' });
    // The process dies here: the record on disk is still `reserved`.
    expect((await readRecords(dir)).map((record) => record.state)).toEqual(['reserved']);

    const restarted = new FixedTextDeliveryStore({ dir });
    expect(await restarted.reserve('fixed-1', KEY)).toEqual({ kind: 'already-settled', state: 'uncertain' });
    expect(await restarted.list('fixed-1')).toEqual([
      expect.objectContaining({ occurrenceKey: KEY, state: 'uncertain', detail: 'recovered-after-restart' }),
    ]);
    // The recovered state is persisted for the next start.
    expect((await readRecords(dir)).map((record) => record.state)).toEqual(['uncertain']);
  });

  it('should not grant a reservation whose record cannot be persisted', async () => {
    // The store directory is a regular file: creating it and writing into it fail.
    const blocked = path.join(dir, 'blocked');
    await fsPromises.writeFile(blocked, 'not a directory', 'utf-8');
    const store = new FixedTextDeliveryStore({ dir: blocked });

    expect(await store.reserve('fixed-1', KEY)).toEqual({ kind: 'persist-failed' });
    // The failed reservation is not kept, so a retry is reported as a new
    // attempt (and fails the same way) rather than "in progress".
    expect(await store.reserve('fixed-1', KEY)).toEqual({ kind: 'persist-failed' });
    // No temp file is left behind.
    expect(await fsPromises.readdir(dir)).toEqual(['blocked']);
  });

  it('should not throw when the final state cannot be written, leaving the occurrence reserved for recovery', async () => {
    const store = new FixedTextDeliveryStore({ dir });
    expect(await store.reserve('fixed-1', KEY)).toEqual({ kind: 'reserved' });
    // The volume becomes unwritable between the reservation and its settlement.
    const moved = `${dir}-moved`;
    await fsPromises.rename(dir, moved);
    await fsPromises.writeFile(dir, 'not a directory', 'utf-8');

    await expect(store.settle('fixed-1', KEY, 'accepted', { messageId: 'om_1' })).resolves.toBeUndefined();

    // The record on disk is still `reserved`, so the next start settles it as
    // uncertain instead of granting the occurrence again.
    const restarted = new FixedTextDeliveryStore({ dir: moved });
    expect(await restarted.reserve('fixed-1', KEY)).toEqual({ kind: 'already-settled', state: 'uncertain' });
  });

  it('should prune the oldest settled records but never an in-flight reservation', async () => {
    const store = new FixedTextDeliveryStore({ dir });
    const base = Date.parse('2026-12-04T22:40:00Z');
    const occurrenceAt = (offsetMinutes: number): string =>
      formatFixedTextOccurrence('fixed-1', new Date(base + offsetMinutes * 60000), 'UTC');
    const inFlightKey = occurrenceAt(0);
    expect(await store.reserve('fixed-1', inFlightKey, new Date(base))).toEqual({ kind: 'reserved' });
    for (let index = 1; index <= 70; index += 1) {
      const key = occurrenceAt(index);
      const at = new Date(base + index * 60000);
      expect(await store.reserve('fixed-1', key, at)).toEqual({ kind: 'reserved' });
      await store.settle('fixed-1', key, 'accepted', {}, at);
    }

    const records = await store.list('fixed-1');
    // 64 kept records + the in-flight reservation, newest settled first.
    expect(records).toHaveLength(65);
    expect(records[0]).toMatchObject({ occurrenceKey: occurrenceAt(70), state: 'accepted' });
    expect(records[63]).toMatchObject({ occurrenceKey: occurrenceAt(7), state: 'accepted' });
    expect(records[64]).toMatchObject({ occurrenceKey: inFlightKey, state: 'reserved' });
    const onDisk = await readRecords(dir);
    expect(onDisk).toHaveLength(65);
    expect(onDisk.some((record) => record.state === 'reserved')).toBe(true);
  });

  it('should drop a corrupt record file without wedging the store', async () => {
    const corrupt = path.join(dir, 'broken.json');
    await fsPromises.writeFile(corrupt, '{not json', 'utf-8');
    const store = new FixedTextDeliveryStore({ dir });

    expect(await store.reserve('fixed-1', KEY)).toEqual({ kind: 'reserved' });
    await expect(fsPromises.access(corrupt)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('should sanitize the record file name of a task ID', async () => {
    const store = new FixedTextDeliveryStore({ dir });
    expect(await store.reserve('team/standup: daily', KEY)).toEqual({ kind: 'reserved' });
    expect(await fsPromises.readdir(dir)).toEqual(['team_standup__daily.json']);
  });
});

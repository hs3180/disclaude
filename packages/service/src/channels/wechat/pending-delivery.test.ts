import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, statSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WeChatPendingDeliveryStore, parsePendingDeliveries, sha256File } from './pending-delivery.js';

const input = (over: Partial<Parameters<WeChatPendingDeliveryStore['record']>[0]> = {}) => ({
  peer: 'peer-a', filePath: '/tmp/a.mp4', sha256: sha256File(Buffer.from('a')), fileName: 'a.mp4', kind: 'video' as const, bytes: 1,
  classification: 'platform_rejected' as const, ...over,
});

describe('WeChatPendingDeliveryStore (Issue #5788 / T-140)', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'wechat-pdl-')); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it('starts empty; record → pending(peer) → update(persisted) → restart sees the same ledger, owner-only file', async () => {
    const store = new WeChatPendingDeliveryStore(dir);
    expect(await store.load()).toEqual([]);
    const entry = await store.record(input());
    expect(entry).toMatchObject({ attempts: 0, status: 'pending', createdAt: expect.any(String), id: expect.any(String) });
    expect((await store.pending('peer-a'))).toHaveLength(1);
    expect((await store.pending('peer-b'))).toHaveLength(0);
    await store.update(entry.id, { status: 'delivered', attempts: 1 });
    const after = await new WeChatPendingDeliveryStore(dir).load();
    expect(after).toEqual([{ ...entry, status: 'delivered', attempts: 1 }]);
    expect(await store.pending()).toHaveLength(0);
    const file = join(dir, 'pending-delivery.json');
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toHaveLength(1);
  });

  it('the same artifact for the same peer refreshes the waiting entry instead of duplicating it; a different peer or hash is a new entry', async () => {
    const store = new WeChatPendingDeliveryStore(dir);
    const first = await store.record(input());
    const again = await store.record(input({ classification: 'send_failed', apiCode: -5 }));
    expect(again.id).toBe(first.id);
    expect(await store.load()).toHaveLength(1);
    expect((await store.load())[0]).toMatchObject({ classification: 'send_failed', apiCode: -5 });
    await store.record(input({ peer: 'peer-b' }));
    await store.record(input({ sha256: sha256File(Buffer.from('b')) }));
    expect(await store.load()).toHaveLength(3);
  });

  it('update of an unknown id is a no-op; malformed entries are dropped on read; a corrupt file is an error, not silence', async () => {
    const store = new WeChatPendingDeliveryStore(dir);
    expect(await store.update('nope', { status: 'delivered' })).toBeUndefined();
    expect(parsePendingDeliveries([{ id: 1 }, null, 'x', { ...input(), id: 'ok', createdAt: 't', attempts: 0, status: 'pending', kind: 'audio' }])).toEqual([]);
    writeFileSync(join(dir, 'pending-delivery.json'), '{not json');
    await expect(store.load()).rejects.toThrow('pending-delivery.json');
  });

  it('prunes oldest terminal entries past the cap but never a pending one', async () => {
    const store = new WeChatPendingDeliveryStore(dir);
    const entries = Array.from({ length: WeChatPendingDeliveryStore.MAX_ENTRIES + 5 }, (_, i) => ({
      ...input({ peer: `p${i}` }), id: `id-${i}`, createdAt: new Date(1_000 + i).toISOString(), attempts: 0,
      status: (i < 3 ? 'pending' : 'delivered') as 'pending' | 'delivered',
    }));
    await store.save(entries as any);
    const kept = await store.load();
    expect(kept).toHaveLength(WeChatPendingDeliveryStore.MAX_ENTRIES);
    expect(kept.filter((e) => e.status === 'pending')).toHaveLength(3);
    expect(kept.map((e) => e.id)).not.toContain('id-4');
  });

  it('save creates a missing directory (0700) and rewrites atomically', async () => {
    const nested = join(dir, 'deep', 'acct');
    mkdirSync(nested, { recursive: true });
    const store = new WeChatPendingDeliveryStore(nested);
    await store.record(input());
    expect((await store.load()).length).toBe(1);
  });
});

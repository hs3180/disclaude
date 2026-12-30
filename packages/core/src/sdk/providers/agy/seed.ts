/**
 * agy conversation seed writer (Issue #5807, stage 3).
 *
 * agy refuses inputs above 192 KB in one typed message, but rebuilds a
 * conversation it is started with (`--conversation`) from the steps in its
 * SQLite store: user steps (each ≤192 KB; a long message becomes several in a
 * row) and model steps, sent to the backend as the turns they were. When a
 * disclaude chat replay is too long for one prompt, this module writes the
 * earlier turns into a conversation store and only the newest message is
 * typed.
 *
 * Layout mirrors agy 1.5.20+ (`conversations/<id>.db`, `PRAGMA user_version
 * = 1`, `steps` step_type 14 user / 15 model with status 3 DONE, protobuf
 * payloads). Fidelity against a real agy runtime is tested only against
 * fixtures in this deployment (no agy binary on the host).
 */

import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const require = createRequire(import.meta.url);

export const SEED_USER_STEP = 14;
export const SEED_MODEL_STEP = 15;
const STEP_DONE = 3;

/** A field of a protobuf message: [fieldNumber, value]; value is varint, string/bytes, or nested message array. */
export type ProtoField = [number, number | bigint | string | Buffer | ProtoMessage | undefined];
export type ProtoMessage = ProtoField[];

function varint(value: number | bigint): Buffer {
  const out: number[] = [];
  let v = BigInt(value);
  do {
    let byte = Number(v & 0x7fn);
    v >>= 7n;
    if (v) {
      byte |= 0x80;
    }
    out.push(byte);
  } while (v);
  return Buffer.from(out);
}

/** Encode a minimal protobuf message (varint / length-delimited fields only). */
export function encodeProto(message: ProtoMessage): Buffer {
  const parts: Buffer[] = [];
  for (const [field, value] of message) {
    if (value === undefined || value === null) {
      continue;
    }
    if (typeof value === 'number' || typeof value === 'bigint') {
      parts.push(varint((field << 3) | 0), varint(value));
      continue;
    }
    const bytes = Array.isArray(value)
      ? encodeProto(value as ProtoMessage)
      : Buffer.isBuffer(value)
        ? value
        : Buffer.from(String(value));
    parts.push(varint((field << 3) | 2), varint(bytes.length), bytes);
  }
  return Buffer.concat(parts);
}

const stamp = (ms: number): ProtoMessage => [
  [1, Math.floor(ms / 1000)],
  [2, (ms % 1000) * 1_000_000],
];
const randomHex = (): string => randomUUID().replace(/-/g, '');

/** Folder as the file URI agy stores a conversation's workspace under. */
export function workspaceUri(dir: string, win = process.platform === 'win32'): string {
  const esc = (p: string): string =>
    p.replace(/[%#?]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  if (!win) {
    return `file://${esc(dir)}`;
  }
  const p = dir
    .replace(/^\\\\[?.]\\(?:UNC\\)?/i, (m) => (/UNC/i.test(m) ? '\\\\' : ''))
    .replace(/\\/g, '/');
  if (p.startsWith('//')) {
    return `file:${esc(p)}`;
  }
  return `file:///${esc(p.replace(/^\/+/, ''))}`;
}

interface SqliteStatement {
  run(...params: unknown[]): unknown;
}
interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}
type SqliteOpener = (file: string) => SqliteDatabase;

let opener: SqliteOpener | null | undefined;

function loadOpener(): SqliteOpener | null {
  if (opener !== undefined) {
    return opener;
  }
  opener = null;
  try {
    const sqlite = require('node:sqlite') as {
      DatabaseSync?: new (target: string) => SqliteDatabase;
    };
    if (typeof sqlite.DatabaseSync === 'function') {
      const { DatabaseSync } = sqlite;
      opener = (file: string) => new DatabaseSync(file);
    }
  } catch {
    opener = null;
  }
  return opener;
}

/** Whether a conversation store can be written on this runtime. */
export function canSeedConversation(): boolean {
  return loadOpener() !== null;
}

const SCHEMA = `CREATE TABLE trajectory_meta (trajectory_id text,cascade_id text,trajectory_type integer,source integer,PRIMARY KEY (trajectory_id));
CREATE TABLE steps (idx integer,step_type integer NOT NULL DEFAULT 0,status integer NOT NULL DEFAULT 0,has_subtrajectory numeric NOT NULL DEFAULT false,metadata blob,error_details blob,permissions blob,task_details blob,render_info blob,step_payload blob,step_format integer NOT NULL DEFAULT 0,PRIMARY KEY (idx));
CREATE INDEX idx_steps_status ON steps(status);
CREATE INDEX idx_steps_step_type ON steps(step_type);
CREATE TABLE gen_metadata (idx integer,data blob,size integer NOT NULL DEFAULT 0,PRIMARY KEY (idx));
CREATE TABLE executor_metadata (idx integer,data blob,PRIMARY KEY (idx));
CREATE TABLE parent_references (idx integer,data blob,PRIMARY KEY (idx));
CREATE TABLE trajectory_metadata_blob (id text DEFAULT "main",data blob,PRIMARY KEY (id));
CREATE TABLE battle_mode_infos (idx integer,data blob,PRIMARY KEY (idx));`;

export interface SeedStep {
  role: 'user' | 'model';
  text: string;
}

export interface SeedConversationOptions {
  /** Workspace directory recorded on the conversation. */
  ws?: string;
  now?: number;
  win?: boolean;
}

/**
 * Write `steps` as a new agy conversation under `home`, creating its brain
 * folder, and return the conversation id. Returns null when SQLite is
 * unavailable; a half-written conversation is removed on failure.
 */
export function writeConversation(
  home: string,
  steps: SeedStep[],
  options: SeedConversationOptions = {}
): string | null {
  const open = loadOpener();
  if (!open) {
    return null;
  }
  const now = options.now ?? Date.now();
  const ws = options.ws ?? home;
  const win = options.win ?? process.platform === 'win32';
  const ac = join(home, '.gemini', 'antigravity-cli');
  const id = randomUUID();
  const traj = randomUUID();
  const dir = join(ac, 'conversations');
  const file = join(dir, `${id}.db`);
  let db: SqliteDatabase | undefined;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    mkdirSync(join(ac, 'brain', id), { recursive: true, mode: 0o700 });
    db = open(file);
    db.exec('PRAGMA page_size=32768; PRAGMA journal_mode=WAL; PRAGMA user_version=1');
    db.exec(SCHEMA);
    db.exec('BEGIN');
    db.prepare('INSERT INTO trajectory_meta VALUES (?,?,4,17)').run(traj, id);
    const uri = workspaceUri(ws, win);
    db.prepare("INSERT INTO trajectory_metadata_blob (id, data) VALUES ('main', ?)").run(
      encodeProto([
        [
          1,
          [
            [1, uri],
            [3, ''],
          ],
        ],
        [2, stamp(now)],
        [3, randomUUID()],
        [6, id],
        [7, uri],
        [25, 1],
      ])
    );
    const insert = db.prepare(
      'INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?,?,?,?,?)'
    );
    let turn = -1;
    steps.forEach((step, idx) => {
      const user = step.role === 'user';
      if (user && (idx === 0 || steps[idx - 1].role !== 'user')) {
        turn++;
      }
      const at = now - (steps.length - idx) * 1000;
      const meta: ProtoMessage = [
        [1, stamp(at)],
        [3, user ? 4 : 2],
        [12, randomUUID()],
        [
          20,
          [
            [1, traj],
            [2, idx || undefined],
            [3, Math.max(turn, 0) || undefined],
            [4, id],
          ],
        ],
        [35, randomHex()],
      ];
      const body: ProtoField = user
        ? [
            19,
            [
              [2, step.text],
              [3, [[1, step.text]]],
              [4, ''],
            ] as ProtoMessage,
          ]
        : [
            20,
            [
              [1, step.text],
              [8, step.text],
            ] as ProtoMessage,
          ];
      const type = user ? SEED_USER_STEP : SEED_MODEL_STEP;
      insert.run(
        idx,
        type,
        STEP_DONE,
        encodeProto(meta),
        encodeProto([[1, type], [4, STEP_DONE], [5, meta], body])
      );
    });
    db.exec('COMMIT');
    db.close();
    db = undefined;
    return id;
  } catch (error) {
    try {
      db?.close();
    } catch {
      /* ignore */
    }
    rmSync(join(ac, 'brain', id), { recursive: true, force: true });
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      rmSync(file + suffix, { force: true });
    }
    throw error;
  }
}

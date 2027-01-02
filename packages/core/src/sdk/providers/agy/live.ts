/**
 * agy live conversation store reader (Issue #5807, stage 2/3).
 *
 * agy keeps each conversation in
 * `<home>/.gemini/antigravity-cli/conversations/<id>.db` (SQLite, WAL mode)
 * and commits each model step as it streams: `steps` rows with step_type 15
 * (PLANNER_RESPONSE), status 8 while streaming and 3 when whole; the reply
 * text lives in field 20.1 of `step_payload` and thinking in field 20.3.
 * The transcript is written only once a reply is whole, so this store is the
 * only way to stream partial replies.
 *
 * Token usage is written to `gen_metadata` (field 1.4 of `data`) when a model
 * call ends, or in older stores to field 9 of a finished step's `metadata`.
 * Counts: 2 uncached input, 3 output (thinking included), 4 cache write,
 * 5 cache read, 9 thinking.
 *
 * Everything here is read-only and never waits on a lock; any unreadable
 * store returns null so callers fall back to the transcript.
 */

import { createRequire } from 'node:module';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readSync,
  readdirSync,
  rmSync,
  statSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);

export const MODEL_STEP = 15;
const STEP_DONE = 3;
const STEP_STREAMING = 8;

interface SqliteStatement {
  all(...params: unknown[]): unknown[];
}
interface SqliteDatabase {
  prepare(sql: string): SqliteStatement;
  close(): void;
}
interface SqliteOpener {
  (target: string): SqliteDatabase;
}

let opener: SqliteOpener | null | undefined;

function loadOpener(): SqliteOpener | null {
  if (opener !== undefined) {
    return opener;
  }
  opener = null;
  try {
    const sqlite = require('node:sqlite') as {
      DatabaseSync?: new (
        target: string,
        options?: { readOnly?: boolean; timeout?: number }
      ) => SqliteDatabase;
    };
    if (typeof sqlite.DatabaseSync === 'function') {
      const { DatabaseSync } = sqlite;
      opener = (target: string) => new DatabaseSync(target, { readOnly: true, timeout: 0 });
    }
  } catch {
    opener = null;
  }
  return opener;
}

/** True when no WAL/SHM/journal sidecars exist and the header says WAL-checkpointed. */
function isCheckpointedWal(file: string): boolean {
  if (existsSync(`${file}-wal`) || existsSync(`${file}-shm`) || existsSync(`${file}-journal`)) {
    return false;
  }
  let fd: number | undefined;
  try {
    fd = openSync(file, 'r');
    const header = Buffer.alloc(20);
    if (readSync(fd, header, 0, 20, 0) < 20) {
      return false;
    }
    return header[18] === 2 && header[19] === 2;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

function immutableUri(resolved: string): string {
  if (process.platform === 'win32' && resolved.startsWith('\\\\')) {
    return `file:${resolved.replace(/[%?# ]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`)}?immutable=1`;
  }
  return `${pathToFileURL(resolved).href}?immutable=1`;
}

function runReadOnly<T>(open: SqliteOpener, target: string, fn: (db: SqliteDatabase) => T): T {
  let db: SqliteDatabase | undefined;
  try {
    db = open(target);
    return fn(db);
  } finally {
    try {
      db?.close();
    } catch {
      /* ignore */
    }
  }
}

/** Open a store read-only, preferring immutable for a cleanly closed WAL store. */
function withStore<T>(file: string, fn: (db: SqliteDatabase) => T): T | null {
  if (typeof file !== 'string' || !file || file.includes('\0')) {
    return null;
  }
  const resolved = resolve(file);
  if (!existsSync(resolved)) {
    return null;
  }
  const open = loadOpener();
  if (!open) {
    return null;
  }
  if (isCheckpointedWal(resolved)) {
    try {
      const result = runReadOnly(open, immutableUri(resolved), fn);
      if (!existsSync(`${resolved}-wal`)) {
        return result;
      }
    } catch {
      if (!existsSync(`${resolved}-wal`)) {
        return null;
      }
    }
  }
  try {
    return runReadOnly(open, resolved, fn);
  } catch {
    return null;
  }
}

const bytesOf = (value: unknown): Uint8Array | null =>
  value instanceof Uint8Array
    ? value
    : ArrayBuffer.isView(value)
      ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
      : value instanceof ArrayBuffer
        ? new Uint8Array(value)
        : null;

function varint(buffer: Uint8Array, at: number): { value: number; next: number } | null {
  let value = 0;
  let scale = 1;
  for (let i = 0; i < 10; i++) {
    const byte = buffer[at + i];
    if (byte === undefined) {
      return null;
    }
    value += (byte & 0x7f) * scale;
    if ((byte & 0x80) === 0) {
      return { value, next: at + i + 1 };
    }
    scale *= 128;
  }
  return null;
}

type FieldVisitor = (field: number, wire: number, value: number | Uint8Array) => void;

function fields(buffer: Uint8Array, fn: FieldVisitor): boolean {
  let at = 0;
  while (at < buffer.length) {
    const tag = varint(buffer, at);
    if (!tag || tag.value < 8) {
      return false;
    }
    at = tag.next;
    const field = Math.floor(tag.value / 8);
    const wire = tag.value % 8;
    if (wire === 0) {
      const value = varint(buffer, at);
      if (!value) {
        return false;
      }
      at = value.next;
      fn(field, wire, value.value);
    } else if (wire === 2) {
      const len = varint(buffer, at);
      if (!len || len.next + len.value > buffer.length) {
        return false;
      }
      fn(field, wire, buffer.subarray(len.next, len.next + len.value));
      at = len.next + len.value;
    } else if (wire === 1 || wire === 5) {
      at += wire === 1 ? 8 : 4;
      if (at > buffer.length) {
        return false;
      }
    } else {
      return false;
    }
  }
  return true;
}

/** Path of a conversation's SQLite store, or null for an unsafe id. */
export function conversationDb(home: string, id: string): string | null {
  if (typeof id !== 'string' || !/^[A-Za-z0-9._-]+$/.test(id)) {
    return null;
  }
  return join(home, '.gemini', 'antigravity-cli', 'conversations', `${id}.db`);
}

/** Conversation ids present in a home's store directory. */
export function listConversationIds(home: string): string[] {
  try {
    return readdirSync(join(home, '.gemini', 'antigravity-cli', 'conversations'))
      .filter((name) => name.endsWith('.db'))
      .map((name) => name.slice(0, -3));
  } catch {
    return [];
  }
}

/** Workspace URI recorded in a new conversation's trajectory metadata, or null. */
export function conversationWorkspace(home: string, id: string): string | null {
  const file = conversationDb(home, id);
  if (!file) {
    return null;
  }
  return withStore(file, (db) => {
    const rows = db
      .prepare("SELECT data FROM trajectory_metadata_blob WHERE id = 'main'")
      .all() as Array<{ data: unknown }>;
    const metadata = bytesOf(rows[0]?.data);
    let uri: string | null = null;
    if (
      metadata &&
      fields(metadata, (field, wire, value) => {
        if (field === 7 && wire === 2 && value instanceof Uint8Array) {
          uri = new TextDecoder().decode(value);
        }
      })
    ) {
      return uri;
    }
    return null;
  });
}

/** A PLANNER_RESPONSE step's text (field 20.1) and thinking (field 20.3). */
export function stepOf(payload: unknown): { text: string; thinking: string } | null {
  const buffer = bytesOf(payload);
  if (!buffer) {
    return null;
  }
  let response: Uint8Array | null = null;
  if (
    !fields(buffer, (field, wire, value) => {
      if (field === 20 && wire === 2 && value instanceof Uint8Array) {
        response = value;
      }
    })
  ) {
    return null;
  }
  const step = { text: '', thinking: '' };
  if (!response) {
    return step;
  }
  const decoder = new TextDecoder();
  if (
    !fields(response, (field, wire, value) => {
      if (wire !== 2 || !(value instanceof Uint8Array)) {
        return;
      }
      if (field === 1) {
        step.text = decoder.decode(value);
      } else if (field === 3) {
        step.thinking = decoder.decode(value);
      }
    })
  ) {
    return null;
  }
  return step;
}

export function replyOf(payload: unknown): string | null {
  return stepOf(payload)?.text ?? null;
}

/** Thinking inserted when agy retries a step after a call was turned down locally. */
export const RETRIED =
  '[agy turned the step above down before it reached the client; the model is trying again]';

export interface LiveReply {
  text: string;
  thinking: string;
  bytes: number;
  last: number;
}

/**
 * The model's reply so far in the conversation past step `after`:
 * text/thinking joined with blank lines, payload byte sum (grows while a call
 * is authored), and the newest model step index (-1 for none).
 */
export function liveReply(
  home: string,
  id: string,
  after = -1,
  called: Set<number> | null = null
): LiveReply | null {
  const file = conversationDb(home, id);
  if (!file) {
    return null;
  }
  return withStore(file, (db) => {
    const rows = db
      .prepare(
        `SELECT idx, step_payload FROM steps WHERE step_type = ${MODEL_STEP} AND idx > ${Number.isFinite(Number(after)) ? Number(after) : -1} ORDER BY idx`
      )
      .all() as Array<{ idx: unknown; step_payload: unknown }>;
    const texts: string[] = [];
    const thoughts: string[] = [];
    let bytes = 0;
    let last = -1;
    for (const row of rows) {
      const idx = Number(row.idx);
      if (called && last >= 0 && !called.has(last)) {
        thoughts.push(RETRIED);
      }
      bytes += bytesOf(row.step_payload)?.length ?? 0;
      last = idx;
      const step = stepOf(row.step_payload);
      if (step?.text) {
        texts.push(step.text);
      }
      if (step?.thinking) {
        thoughts.push(step.thinking);
      }
    }
    return { text: texts.join('\n\n'), thinking: thoughts.join('\n\n'), bytes, last };
  });
}

/** The conversation's last step index (-1 for none), or null if unreadable. */
export function lastStep(home: string, id: string): number | null {
  const file = conversationDb(home, id);
  if (!file) {
    return null;
  }
  return withStore(file, (db) => {
    const rows = db.prepare('SELECT max(idx) AS n FROM steps').all() as Array<{ n: unknown }>;
    const value = rows[0]?.n;
    return value === null || value === undefined ? -1 : Number(value);
  });
}

/** Status of the conversation's last model step past `after` (3 done, 8 streaming). */
export function modelStepStatus(
  home: string,
  id: string,
  after = -1
): { status: number | null } | null {
  const file = conversationDb(home, id);
  if (!file) {
    return null;
  }
  return withStore(file, (db) => {
    const rows = db
      .prepare(
        `SELECT status FROM steps WHERE step_type = ${MODEL_STEP} AND idx > ${Number.isFinite(Number(after)) ? Number(after) : -1} ORDER BY idx DESC LIMIT 1`
      )
      .all() as Array<{ status: unknown }>;
    return { status: rows.length ? Number(rows[0].status) : null };
  });
}

/** Whether the conversation has a whole model step past `after`. */
export function finishedStep(home: string, id: string, after = -1): boolean | null {
  const file = conversationDb(home, id);
  if (!file || !Number.isFinite(after)) {
    return null;
  }
  return withStore(file, (db) => {
    const rows = db
      .prepare(
        `SELECT 1 AS n FROM steps WHERE step_type = ${MODEL_STEP} AND status = ${STEP_DONE} AND idx > ${Math.trunc(after)} LIMIT 1`
      )
      .all();
    return rows.length > 0;
  });
}

export function completedStepStatus(status: number | null | undefined): boolean {
  return status === STEP_DONE;
}

export function streamingStepStatus(status: number | null | undefined): boolean {
  return status === STEP_STREAMING;
}

/**
 * Copy a conversation store to `dest` whole and consistent via SQLite's
 * `VACUUM INTO` from a read-only connection (snapshot/branch/fork). Returns
 * false when it couldn't.
 */
export function copyStore(file: string, dest: string): boolean {
  const quoted = String(dest).replace(/'/g, "''");
  try {
    mkdirSync(dirname(dest), { recursive: true });
  } catch {
    return false;
  }
  const ok = withStore(file, (db) => {
    rmSync(dest, { force: true });
    db.prepare(`VACUUM INTO '${quoted}'`).all();
    return true;
  });
  if (ok) {
    return true;
  }
  rmSync(dest, { force: true });
  return false;
}

// ---- token usage ----------------------------------------------------------

export interface ModelCallUsage {
  input: number;
  output: number;
  write: number;
  read: number;
  thinking: number;
}

export interface UsageCounts {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  prompt_tokens_details: { cached_tokens: number };
  completion_tokens_details: { reasoning_tokens: number };
}

const positive = (value: number): number => (Number.isSafeInteger(value) && value > 0 ? value : 0);

function parseCounts(buffer: Uint8Array): ModelCallUsage | null {
  const usage: ModelCallUsage = { input: 0, output: 0, write: 0, read: 0, thinking: 0 };
  const ok = fields(buffer, (field, wire, value) => {
    if (wire !== 0 || typeof value !== 'number') {
      return;
    }
    if (field === 2) {
      usage.input = positive(value);
    } else if (field === 3) {
      usage.output = positive(value);
    } else if (field === 4) {
      usage.write = positive(value);
    } else if (field === 5) {
      usage.read = positive(value);
    } else if (field === 9) {
      usage.thinking = positive(value);
    }
  });
  return ok ? usage : null;
}

/** Parse a `gen_metadata.data` row's call usage (field 1.4). */
export function generationUsage(data: unknown): ModelCallUsage | null {
  const buffer = bytesOf(data);
  if (!buffer) {
    return null;
  }
  let usage: ModelCallUsage | null = null;
  if (
    !fields(buffer, (field, wire, value) => {
      if (field !== 1 || wire !== 2 || !(value instanceof Uint8Array)) {
        return;
      }
      fields(value, (innerField, innerWire, innerValue) => {
        if (innerField === 4 && innerWire === 2 && innerValue instanceof Uint8Array) {
          usage = parseCounts(innerValue);
        }
      });
    })
  ) {
    return null;
  }
  const result = usage as ModelCallUsage | null;
  return result && result.input + result.output + result.write + result.read + result.thinking > 0
    ? result
    : null;
}

/** Parse an older finished step's `metadata` usage (field 9). */
export function stepUsage(metadata: unknown): ModelCallUsage | null {
  const buffer = bytesOf(metadata);
  if (!buffer) {
    return null;
  }
  let usage: ModelCallUsage | null = null;
  if (
    !fields(buffer, (field, wire, value) => {
      if (field === 9 && wire === 2 && value instanceof Uint8Array) {
        usage = parseCounts(value);
      }
    })
  ) {
    return null;
  }
  const result = usage as ModelCallUsage | null;
  return result && result.input + result.output + result.write + result.read + result.thinking > 0
    ? result
    : null;
}

export interface UsageCursor {
  source: 'gen_metadata' | 'steps';
  idx: number;
}

function rowsOf(db: SqliteDatabase, sql: string): unknown[] | null {
  try {
    return db.prepare(sql).all();
  } catch (error) {
    if (/no such table|no such column/i.test(String((error as Error)?.message ?? ''))) {
      return null;
    }
    throw error;
  }
}

/**
 * Model calls the conversation has made since `cursor`, oldest first, and the
 * cursor past them. A cursor pins the source table so calls are never
 * double-read across the gen_metadata/steps layout split.
 */
export function callsAfter(
  home: string,
  id: string,
  cursor: UsageCursor | null = null
): { calls: ModelCallUsage[]; cursor: UsageCursor | null } | null {
  const file = conversationDb(home, id);
  if (!file) {
    return null;
  }
  return withStore(file, (db) => {
    const read = (source: UsageCursor['source']) => {
      const after = cursor?.source === source ? cursor.idx : -1;
      const rows = (
        source === 'gen_metadata'
          ? rowsOf(
              db,
              `SELECT idx, data AS v FROM gen_metadata WHERE idx > ${Number(after)} ORDER BY idx`
            )
          : rowsOf(
              db,
              `SELECT idx, metadata AS v FROM steps WHERE step_type = ${MODEL_STEP} AND status = ${STEP_DONE} AND idx > ${Number(after)} ORDER BY idx`
            )
      ) as Array<{ idx: unknown; v: unknown }> | null;
      if (!rows) {
        return null;
      }
      const calls: ModelCallUsage[] = [];
      let idx = after;
      for (const row of rows) {
        const usage = source === 'gen_metadata' ? generationUsage(row.v) : stepUsage(row.v);
        if (!usage) {
          continue;
        }
        calls.push(usage);
        idx = Math.max(idx, Number(row.idx));
      }
      return { calls, cursor: { source, idx } };
    };
    if (cursor?.source) {
      return read(cursor.source);
    }
    const gen = read('gen_metadata');
    if (gen?.calls.length) {
      return gen;
    }
    const steps = read('steps');
    if (steps?.calls.length) {
      return steps;
    }
    return { calls: [], cursor: null };
  });
}

/** Calls as an OpenAI-style usage summary: last call's prompt, all calls' output. */
export function usageOf(calls: ModelCallUsage[]): UsageCounts | null {
  if (!calls.length) {
    return null;
  }
  const last = calls[calls.length - 1];
  const prompt = last.input + last.read + last.write;
  const completion = calls.reduce((sum, call) => sum + call.output, 0);
  const thinking = calls.reduce((sum, call) => sum + call.thinking, 0);
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: prompt + completion,
    prompt_tokens_details: { cached_tokens: last.read },
    completion_tokens_details: { reasoning_tokens: thinking },
  };
}

/** Stat helper used by session restoration to confirm a store exists. */
export function conversationStoreExists(home: string, id: string): boolean {
  const file = conversationDb(home, id);
  if (!file) {
    return false;
  }
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

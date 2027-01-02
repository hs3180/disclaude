/**
 * agy transcript reader (Issue #5807, stage 2).
 *
 * Every agy turn appends rows to
 * `<home>/.gemini/antigravity-cli/brain/<conversationId>/.system_generated/logs/transcript_full.jsonl`.
 * The transcript is the authoritative turn-end signal: the last row must be a
 * `PLANNER_RESPONSE` marked `DONE` with text and no tool calls. It also carries
 * agy's own tool calls (including `ask_question` questions) and the model's
 * full arguments for host MCP tools — agy strips a few metadata keys
 * (`toolSummary`, `explanation`, `toolAction`, `waitForPreviousTools`) before
 * forwarding MCP calls, so the transcript's raw args are the source for
 * restoring them.
 */

import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { bareToolName } from './tool-names.js';

export const AGY_STRIPPED_ARGS = [
  'toolSummary',
  'explanation',
  'toolAction',
  'waitForPreviousTools',
] as const;
const AGY_STRIPPED_SET = new Set<string>(AGY_STRIPPED_ARGS);

export type AgyToolCall = {
  name: string;
  args: Record<string, unknown>;
};

export interface ParsedTranscriptRow {
  type: string;
  status: string;
  content: unknown;
  toolCalls: unknown[];
  stepIndex?: number;
  raw: Record<string, unknown>;
}

/** Path to a conversation's transcript JSONL. */
export function transcriptPath(home: string, conversationId: string): string {
  return join(
    home,
    '.gemini',
    'antigravity-cli',
    'brain',
    conversationId,
    '.system_generated',
    'logs',
    'transcript_full.jsonl'
  );
}

/** Normalize agy's PascalCase/snake_case row spellings. */
export function parseTranscriptRow(line: string): ParsedTranscriptRow | null {
  const trimmed = line.trim();
  if (!trimmed) {
    return null;
  }
  let raw: Record<string, unknown>;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    raw = parsed as Record<string, unknown>;
  } catch {
    return null;
  }
  const value = (camel: string, pascal: string): unknown =>
    raw[camel] !== undefined ? raw[camel] : raw[pascal];
  const type = String(value('type', 'Type') ?? '');
  const status = String(value('status', 'Status') ?? '');
  const content = value('content', 'Content');
  const calls = value('tool_calls', 'toolCalls');
  const stepIndex = value('step_index', 'StepIndex');
  return {
    type,
    status,
    content,
    toolCalls: Array.isArray(calls) ? calls : [],
    stepIndex: Number.isInteger(stepIndex) ? Number(stepIndex) : undefined,
    raw,
  };
}

/** All transcript lines (no trailing empty line), or [] when absent. */
export function readTranscriptLines(home: string, conversationId: string): string[] {
  const file = transcriptPath(home, conversationId);
  try {
    const text = readFileSync(file, 'utf8');
    const lines = text.split('\n');
    if (lines.length && lines[lines.length - 1] === '') {
      lines.pop();
    }
    return lines;
  } catch {
    return [];
  }
}

/** Number of complete lines in the transcript (replay cursor). */
export function transcriptLineCount(home: string, conversationId: string): number {
  return readTranscriptLines(home, conversationId).length;
}

/** Rows at or past `fromLine` (0-based line index), in order. */
export function transcriptRows(
  home: string,
  conversationId: string,
  fromLine = 0
): ParsedTranscriptRow[] {
  const lines = readTranscriptLines(home, conversationId);
  const rows: ParsedTranscriptRow[] = [];
  for (let index = Math.max(0, fromLine); index < lines.length; index++) {
    const row = parseTranscriptRow(lines[index]);
    if (row) {
      rows.push(row);
    }
  }
  return rows;
}

/**
 * Incremental transcript reader: remembers the byte offset consumed so far
 * and only parses newly appended complete lines. A rewritten (shorter) file
 * resets to the beginning.
 */
export class TranscriptTail {
  private offset = 0;
  private partial = '';

  constructor(
    readonly home: string,
    readonly conversationId: string
  ) {}

  /** Discard consumed position (start following the existing transcript). */
  seekToEnd(): void {
    try {
      this.offset = statSync(transcriptPath(this.home, this.conversationId)).size;
    } catch {
      this.offset = 0;
    }
    this.partial = '';
  }

  /** Consume and return any complete newly appended rows. */
  poll(): ParsedTranscriptRow[] {
    const file = transcriptPath(this.home, this.conversationId);
    if (!existsSync(file)) {
      return [];
    }
    let size: number;
    try {
      ({ size } = statSync(file));
    } catch {
      return [];
    }
    if (size < this.offset) {
      this.offset = 0;
      this.partial = '';
    }
    if (size === this.offset) {
      return [];
    }
    const length = size - this.offset;
    const buffer = Buffer.alloc(length);
    let fd: number;
    try {
      fd = openSync(file, 'r');
    } catch {
      return [];
    }
    let bytesRead = 0;
    try {
      bytesRead = readSync(fd, buffer, 0, length, this.offset);
    } finally {
      closeSync(fd);
    }
    if (bytesRead <= 0) {
      return [];
    }
    // Advance past everything read so a partial trailing line is not re-read.
    this.offset += bytesRead;
    const text = this.partial + buffer.subarray(0, bytesRead).toString('utf8');
    const lastNewline = text.lastIndexOf('\n');
    if (lastNewline < 0) {
      this.partial = text;
      return [];
    }
    this.partial = text.slice(lastNewline + 1);
    const rows: ParsedTranscriptRow[] = [];
    for (const line of text.slice(0, lastNewline).split('\n')) {
      const row = parseTranscriptRow(line);
      if (row) {
        rows.push(row);
      }
    }
    return rows;
  }
}

/**
 * The turn's final answer: the transcript's last row must be a
 * PLANNER_RESPONSE marked DONE with non-empty text and no tool calls.
 * Returns '' when the turn isn't over (or rows before `fromLine` only).
 */
export function finalOf(home: string, conversationId: string, fromLine = 0): string {
  if (!conversationId) {
    return '';
  }
  const lines = readTranscriptLines(home, conversationId);
  const visible = fromLine > 0 ? (lines.length > fromLine ? lines.slice(fromLine) : []) : lines;
  for (let index = visible.length - 1; index >= 0; index--) {
    const row = parseTranscriptRow(visible[index]);
    if (!row) {
      continue;
    }
    if (row.type !== 'PLANNER_RESPONSE' || row.status !== 'DONE') {
      return '';
    }
    if (
      typeof row.content !== 'string' ||
      !row.content.trim() ||
      (Array.isArray(row.toolCalls) && row.toolCalls.length > 0)
    ) {
      return '';
    }
    return row.content;
  }
  return '';
}

/** True when the transcript ends with a DONE planner row (any content/calls). */
export function turnMarkedDone(home: string, conversationId: string, fromLine = 0): boolean {
  const rows = transcriptRows(home, conversationId, fromLine);
  if (rows.length === 0) {
    return false;
  }
  const last = rows[rows.length - 1];
  return last.type === 'PLANNER_RESPONSE' && last.status === 'DONE';
}

/** Extract tool calls from a row in normalized form. */
export function toolCallsOfRow(row: ParsedTranscriptRow): AgyToolCall[] {
  const calls: AgyToolCall[] = [];
  for (const entry of row.toolCalls) {
    if (!entry || typeof entry !== 'object') {
      continue;
    }
    const record = entry as Record<string, unknown>;
    const name = typeof record.name === 'string' ? record.name : '';
    const args =
      record.args && typeof record.args === 'object' && !Array.isArray(record.args)
        ? (record.args as Record<string, unknown>)
        : {};
    if (name) {
      calls.push({ name, args });
    }
  }
  return calls;
}

export function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortValue);
  }
  if (!value || typeof value !== 'object') {
    return value;
  }
  return Object.fromEntries(
    Object.keys(value as Record<string, unknown>)
      .sort()
      .map((key) => [key, sortValue((value as Record<string, unknown>)[key])])
  );
}

/** Stable identity for a host tool call (server prefix and stripped args removed). */
export function toolIdentity(name: string, args: Record<string, unknown>): string {
  const parameters: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    if (!AGY_STRIPPED_SET.has(key)) {
      parameters[key] = value;
    }
  }
  return JSON.stringify([bareToolName(name), sortValue(parameters)]);
}

/**
 * Latest completed planner batch with host tool calls past step `after`.
 * Returns the calls with the model's full raw args (including keys agy strips
 * before MCP).
 */
export function toolBatchOf(
  home: string,
  conversationId: string,
  after = -1
): {
  step: number;
  calls: Array<{ id: string; name: string; args: Record<string, unknown> }>;
} | null {
  if (!conversationId) {
    return null;
  }
  const rows = transcriptRows(home, conversationId);
  for (let index = rows.length - 1; index >= 0; index--) {
    const row = rows[index];
    if (row.type !== 'PLANNER_RESPONSE') {
      continue;
    }
    if (
      row.status !== 'DONE' ||
      !Number.isInteger(row.stepIndex) ||
      (row.stepIndex as number) <= after ||
      !row.toolCalls.length
    ) {
      return null;
    }
    const calls = toolCallsOfRow(row).filter(
      (call) => !['read_file', 'view_file', 'search_web'].includes(call.name)
    );
    if (!calls.length) {
      return null;
    }
    return {
      step: row.stepIndex as number,
      calls: calls.map((call) => ({
        id: toolIdentity(call.name, call.args),
        name: call.name,
        args: call.args,
      })),
    };
  }
  return null;
}

/** All tool calls in rows (for streaming tool visibility). */
export function toolCallsInRows(
  rows: ParsedTranscriptRow[]
): Array<{ name: string; args: Record<string, unknown>; stepIndex?: number }> {
  const out: Array<{ name: string; args: Record<string, unknown>; stepIndex?: number }> = [];
  for (const row of rows) {
    if (row.type !== 'PLANNER_RESPONSE') {
      continue;
    }
    for (const call of toolCallsOfRow(row)) {
      out.push({ name: call.name, args: call.args, stepIndex: row.stepIndex });
    }
  }
  return out;
}

/** Latest `ask_question` arguments in the conversation, if agy wrote them. */
export function askQuestionsOfTranscript(
  home: string,
  conversationId: string
): Array<{ question: string; options: string[] }> | null {
  const rows = transcriptRows(home, conversationId);
  for (let index = rows.length - 1; index >= 0; index--) {
    const row = rows[index];
    if (row.type !== 'PLANNER_RESPONSE' || !Array.isArray(row.toolCalls) || !row.toolCalls.length) {
      continue;
    }
    const calls = toolCallsOfRow(row);
    const call = [...calls].reverse().find((entry) => entry.name === 'ask_question');
    const questions = call?.args.questions;
    if (
      Array.isArray(questions) &&
      questions.length > 0 &&
      questions.every(
        (entry) => entry && typeof (entry as { question?: unknown }).question === 'string'
      )
    ) {
      return (questions as Array<{ question: string; options?: unknown }>).map((entry) => ({
        question: String(entry.question),
        options: Array.isArray(entry.options) ? entry.options.map(String) : [],
      }));
    }
    break;
  }
  return null;
}

/** Prefix text to restore a renamed MCP tool's original description. */
export function clientNote(name: string): string {
  return `The conversation calls this tool ${name}.`;
}

/** Throw away the transcript tail at `fromLine` (debug helper for tests). */
export function transcriptExists(home: string, conversationId: string): boolean {
  return existsSync(transcriptPath(home, conversationId));
}

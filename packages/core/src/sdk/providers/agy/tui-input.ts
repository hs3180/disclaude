/**
 * agy TUI input helpers (Issue #5807, stage 2/3), adapted from Magpie's
 * community `agy-tui` plugin.
 *
 * Pure-ish helpers that turn a prompt and attachments into the exact bytes a
 * real `agy` TUI accepts (bracketed pastes, file-path-only pastes that agy
 * turns into attachments, U+2060 joining for slash commands / trailing `@`),
 * and small screen readers used by the TUI transport. Kept free of process
 * state so unit tests can drive them with fixtures.
 */

import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bracketedPaste, AGY_MAX_PATHS_PER_PASTE } from './prompt.js';
import { MCP_SERVER } from './tool-names.js';

export const AGY_JOINER = '\u2060';
export const PASTE_LINES = AGY_MAX_PATHS_PER_PASTE;

/** Warnings shown by agy's approval menu footer (kept for readers/tests). */
export const AGY_READY_TEXT = '? for shortcuts';
export const AGY_BUSY_TEXT = 'esc to cancel';

/**
 * Text without terminal control characters (line breaks normalized to \n).
 * ESC must never survive: a literal `\x1b[201~` in a prompt would end the
 * bracketed paste and let the rest run as keys (Enter, `!` shell mode, ...).
 */
export function keyless(text: string): string {
  return String(text ?? '')
    .replace(/\r\n?|[\v\f\u0085]/g, '\n')
    .replace(/[\0-\x08\x0e-\x1f\x7f-\x9f]/g, '');
}

/**
 * Text as it can be typed into agy's prompt and stay a message:
 * - keyless;
 * - a leading `/command` gets a word joiner before `/` so Enter does not run
 *   an agy command instead of sending the message (`/usr/bin` is a path);
 * - a trailing `@word` gets a trailing space so agy's file menu closes instead
 *   of Enter picking a file.
 */
export function typable(text: string): string {
  let t = keyless(text);
  const command = /^([\s\p{Cf}]*)\/(?!\u2060)[^\s/]*(?=\s|$)/u.exec(t);
  if (command && !command[1].endsWith(AGY_JOINER)) {
    t = command[1] + AGY_JOINER + t.slice(command[1].length);
  }
  const end = t.trimEnd();
  const last = /\S*$/.exec(end)?.[0] ?? '';
  return last.includes('@') && !/^[^\s@]*[\p{L}\p{N}]@[\p{L}\p{N}.-]+$/u.test(last) ? `${end} ` : t;
}

/** Render attachment file paths as agy's drag-and-drop paste text. */
export function pastedPaths(files: readonly string[], platform = process.platform): string {
  return files
    .map((file) => {
      if (/[\s'"\\]/.test(file) && !(platform === 'win32' && !/[\s'"]/.test(file))) {
        return platform === 'win32' ? `"${file}"` : `'${file.replace(/'/g, "'\\''")}'`;
      }
      return file;
    })
    .join('\n');
}

/** One bracketed paste attaching up to 20 paths (agy folds longer pastes). */
export function attachmentPaste(files: readonly string[], platform = process.platform): string {
  return bracketedPaste(pastedPaths(files.slice(0, AGY_MAX_PATHS_PER_PASTE), platform));
}

/** Bracketed pastes attaching `files`, at most 20 paths each. */
export function attachmentPastes(files: readonly string[], platform = process.platform): string[] {
  const out: string[] = [];
  for (let index = 0; index < files.length; index += PASTE_LINES) {
    out.push(attachmentPaste(files.slice(index, index + PASTE_LINES), platform));
  }
  return out;
}

/**
 * True when `token` names an existing path relative to `cwd` (a path that
 * exists but is not on this machine is treated as not attached locally).
 */
function namesFile(
  token: string,
  cwd: string,
  platform: string,
  exists: (path: string) => boolean
): boolean {
  let value = /^(["']).*\1$/s.test(token)
    ? token.slice(1, -1)
    : platform === 'win32'
      ? token
      : token.replace(/\\(.)/g, '$1');
  if (/^file:\/\//i.test(value)) {
    try {
      value = fileURLToPath(value);
    } catch {
      return false;
    }
  }
  if (value === '~' || value.startsWith('~/')) {
    value = join(homedir(), value.slice(1));
  }
  if (!value) {
    return false;
  }
  try {
    return exists(isAbsolute(value) ? value : resolve(cwd, value));
  } catch {
    return false;
  }
}

function bracketedText(
  text: string,
  cwd: string,
  platform: string,
  exists: (path: string) => boolean
): string[] {
  const pieces = (cut: number): string[] =>
    [text.slice(0, cut), text.slice(cut)].filter(Boolean).map(bracketedPaste);
  const names = (token: string): boolean => namesFile(token, cwd, platform, exists);
  let first = 0;
  let from = 0;
  for (const line of text.split('\n')) {
    const at = from;
    from += line.length + 1;
    const bare = line.trim();
    if (!bare) {
      continue;
    }
    const whole = names(bare);
    const words = whole ? [] : [...line.matchAll(/"[^"]*"|'[^']*'|(?:\\.|[^\s"'])+/g)];
    const paths: Array<{ token: string; index: number; named?: boolean }> = whole
      ? [{ token: bare, index: line.indexOf(bare), named: true }]
      : words.map((match) => ({
          token: match[0],
          index: match.index ?? 0,
        }));
    for (const candidate of paths) {
      const named = candidate.named ?? names(candidate.token);
      if (!named) {
        return pieces(text.length);
      }
      first ||= at + candidate.index + candidate.token.length;
    }
    if (
      !whole &&
      (!words.length || line.replace(/"[^"]*"|'[^']*'|(?:\\.|[^\s"'])+/g, '').trim() !== '')
    ) {
      return pieces(text.length);
    }
  }
  return first ? pieces(Math.max(1, first - 1)) : pieces(text.length);
}

/**
 * Bracketed pastes that type `text` into agy's prompt.
 *
 * When the text looks like a list of existing file path(s), agy would take it
 * as attachments rather than text; such text is cut into two pastes so
 * neither names a file and agy types the whole message.
 */
export function textPastes(
  text: string,
  cwd: string = process.cwd(),
  platform: string = process.platform,
  exists: (path: string) => boolean = existsSync
): string[] {
  const words = typable(text);
  if (!words.trim()) {
    return [];
  }
  if (platform === 'win32') {
    return [bracketedPaste(words)];
  }
  return bracketedText(words, cwd, platform, exists);
}

/** How many files agy's prompt shows attached (`📎 N media attached`). */
export function attachedCount(screen: string): number {
  const match = /📎\s*(\d+)\s+media attached/.exec(String(screen ?? ''));
  return match ? Number(match[1]) : 0;
}

/** How many steered messages agy shows right above its input's status line. */
export function queuedCount(screen: string): number {
  const lines = String(screen ?? '').split('\n');
  let end = lines.length;
  let rules = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (/^[─━]{4,}/.test((lines[i] ?? '').trim())) {
      end = i;
      if (++rules === 2) {
        break;
      }
    }
  }
  let at = end - 1;
  while (
    at >= 0 &&
    (!(lines[at] ?? '').trim() || (lines[at] ?? '').trim() === 'Press up to edit queued messages')
  ) {
    at--;
  }
  if (at < 0 || !/^⎿\s+Sending to agent\.\.\.$/.test((lines[at] ?? '').trim())) {
    return 0;
  }
  let count = 0;
  for (let i = at - 1; i >= 0; i--) {
    const line = lines[i] ?? '';
    const trimmed = line.trim();
    if (trimmed.startsWith('▸ ')) {
      count++;
    } else if (!trimmed || /^[─━]{4,}|Working\.\.\.|^[●○]/.test(trimmed) || !/^\s{2,}/.test(line)) {
      break;
    }
  }
  return count;
}

/** Whether agy's input box shows typed text (`> ...`) between its rules. */
export function promptHasInput(screen: string): boolean {
  const lines = String(screen ?? '').split('\n');
  let last = -1;
  let prev = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (/^[─━]{4,}/.test((lines[i] ?? '').trim())) {
      if (last < 0) {
        last = i;
      } else {
        prev = i;
        break;
      }
    }
  }
  if (prev < 0) {
    return false;
  }
  return lines.slice(prev + 1, last).some((line) => /^>\s*\S/.test((line ?? '').trim()));
}

/**
 * Split a message into answers to `n` questions: lines numbered 1..n are one
 * each; an unnumbered message answers the first and points the rest to it.
 */
export function answersOf(text: string, n: number): string[] {
  const trimmed = String(text ?? '').trim();
  if (n <= 1) {
    return [trimmed];
  }
  const mark = /^[ \t]*(?:[AQ])?(\d+)[ \t]*[.):：、][ \t]*/i;
  const parts: string[] = [];
  for (const line of trimmed.split('\n')) {
    const match = mark.exec(line);
    if (match && Number(match[1]) === parts.length + 1) {
      parts.push(line.slice(match[0].length));
    } else if (parts.length) {
      parts[parts.length - 1] += `\n${line}`;
    } else {
      return [trimmed, ...Array(n - 1).fill('See A1.')];
    }
  }
  if (parts.length !== n) {
    return [trimmed, ...Array(n - 1).fill('See A1.')];
  }
  return parts.map((part) => part.trim());
}

/** The screen choice an answer picks: by number, by label, or Write-in. */
export function optionFor<T extends { n: number | null; text: string }>(
  answer: string,
  choices: T[]
): T | null {
  const plain = (s: string): string =>
    String(s)
      .trim()
      .toLowerCase()
      .replace(/[.。!！]+$/, '');
  const a = plain(answer);
  const options = choices.filter((c) => c.n !== null && !/^Write-in/.test(c.text));
  return (
    (/^\d+$/.test(a) && options.find((c) => c.n === Number(a))) ||
    options.find((c) => plain(c.text) === a) ||
    choices.find((c) => c.n !== null && /^Write-in/.test(c.text)) ||
    null
  );
}

/** The note appended to a reply listing approvals that were declined. */
export function declinedNote(asked: string[]): string {
  const which =
    asked.length === 1 ? 'one of its own tools, and it was' : 'its own tools, and each was';
  return [`agy asked for approval to run ${which} declined:`, ...asked.filter(Boolean)].join(
    '\n\n'
  );
}

export interface AgyTuiSettingsOptions {
  /** Workspace folder trusted for the session (never persisted). */
  cwd: string;
  /** Host MCP tools are offered under `mcp(tools/*)` and allowed. */
  allowTools?: boolean;
  /** Extra deny rules (fallback for `--mode auto` scope). */
  deny?: string[];
}

/**
 * Session settings passed with `--settings`: the turn's folder trusted, and
 * steering messages sent immediately (so tool-result follow-ups reach the
 * model, not a queue held past the turn).
 */
export function agyTuiSettings(options: AgyTuiSettingsOptions): Record<string, unknown> {
  const allow = options.allowTools ? [`mcp(${MCP_SERVER}/*)`] : [];
  return {
    trustedWorkspaces: [options.cwd],
    queuedMessages: 'send-immediately',
    permissions: {
      ...(allow.length ? { allow } : {}),
      deny: [...(options.deny ?? [])],
    },
  };
}

export interface AgyTuiArgsOptions {
  settings: Record<string, unknown>;
  model?: string;
  mode?: 'auto' | 'default';
  conversationId?: string;
  /** Whether the probed `agy --help` advertises `--include-default-customizations`. */
  includeDefaultCustomizations?: boolean;
}

/** argv for `agy` started in a pty for one turn. */
export function agyTuiArgs(options: AgyTuiArgsOptions): string[] {
  const args = ['--settings', JSON.stringify(options.settings)];
  if (options.includeDefaultCustomizations) {
    args.push('--include-default-customizations=false');
  }
  const mode = options.mode ?? 'auto';
  args.push('--mode', mode);
  if (options.model) {
    args.push('--model', options.model);
  }
  if (options.conversationId) {
    args.push('--conversation', options.conversationId);
  }
  return args;
}

/**
 * Environment for one agy process: isolated HOME (with its file token
 * storage), terminal type, auto-update disabled, and aggressive compaction
 * left at agy's default scaling override used by Magpie.
 */
export function agyTuiEnv(
  home: string,
  parent: Record<string, string | undefined> = process.env,
  platform: string = process.platform
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(parent)) {
    if (!/^MAGPIE_/i.test(key)) {
      env[key] = value;
    }
  }
  env.HOME = home;
  if (platform === 'win32') {
    env.USERPROFILE = home;
  }
  env.SSH_CONNECTION = '127.0.0.1 0 127.0.0.1 0';
  env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = '1';
  env.TERM = 'xterm-256color';
  if (!Object.keys(parent).some((key) => key.toUpperCase() === 'AGY_CLI_DISABLE_AUTO_UPDATE')) {
    env.AGY_CLI_DISABLE_AUTO_UPDATE = 'true';
  }
  if (!Object.keys(parent).some((key) => key.toUpperCase() === 'AGY_CLI_AUTO_COMPACT_OVERRIDE')) {
    env.AGY_CLI_AUTO_COMPACT_OVERRIDE = '100%';
  }
  return env;
}

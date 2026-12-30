/**
 * agy prompt preparation (Issue #5807, stage 3).
 *
 * A UserInput becomes prompt text handed to agy:
 *  - text blocks are joined; images are written to a private temp directory
 *    and referenced by absolute path, which agy reads as attachments when the
 *    paths are pasted alongside the prompt (at most 20 paths per paste);
 *  - the text goes through {@link cloakUser} (turned-away lines reworded)
 *    and {@link defuseSlashCommands} (U+2060 after `/command` words so agy
 *    does not expand them);
 *  - optional continuationContext is prepended only when starting a fresh
 *    conversation;
 *  - agy's input holds at most 192 KB, so text is split into ≤180 KB chunks
 *    (pasted separately over the TUI) and refused if it cannot fit.
 */

import { randomBytes } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ContentBlock, UserInput } from '../../types.js';
import { cloakUser, defuseSlashCommands, DEFAULT_SLASH_COMMANDS } from './cloak.js';

/** agy refuses inputs above 192 KB. */
export const AGY_MAX_MESSAGE_BYTES = 192_000;
/** Prompt chunk budget, leaving room for agy's own wrappers and paths. */
export const AGY_INPUT_BUDGET_BYTES = 180_000;
/** Maximum attachment paths agy accepts in one paste. */
export const AGY_MAX_PATHS_PER_PASTE = 20;

export const PASTE_START = '\x1b[200~';
export const PASTE_END = '\x1b[201~';

const MIME_EXT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/bmp': 'bmp',
  'image/svg+xml': 'svg',
  'application/pdf': 'pdf',
};

export interface StagedAttachment {
  path: string;
  mimeType: string;
  kind: 'image' | 'file';
}

export interface PreparedPrompt {
  /** Logical prompt text that was handed to agy (after cloaking/defusing). */
  text: string;
  /** Text chunks to paste in order, each within the input budget. */
  chunks: string[];
  /** Groups of attachment paths to paste (each ≤20 paths) before the text. */
  attachmentPastes: string[];
  /** Attachment paths in the order they were staged. */
  attachments: StagedAttachment[];
  /** Total UTF-8 bytes of the logical prompt. */
  bytes: number;
}

export class PromptTooLargeError extends Error {
  constructor(bytes: number) {
    super(
      `agy input is ${bytes} bytes, above the ${AGY_MAX_MESSAGE_BYTES}-byte agy limit even after splitting`
    );
    this.name = 'PromptTooLargeError';
  }
}

/** Plain text of a UserInput or content blocks. */
export function textOfInput(content: string | ContentBlock[]): string {
  if (typeof content === 'string') {
    return content;
  }
  return content
    .filter((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
    .map((block) => block.text)
    .join('\n\n');
}

const byteLength = (text: string): number => Buffer.byteLength(text, 'utf8');

/**
 * Split text into chunks of at most `budget` UTF-8 bytes, preferring line
 * breaks (then spaces) so no pasted chunk bisects a line unless it must.
 */
export function splitByBytes(text: string, budget = AGY_INPUT_BUDGET_BYTES): string[] {
  if (!text) {
    return [];
  }
  if (byteLength(text) <= budget) {
    return [text];
  }
  const chunks: string[] = [];
  let rest = text;
  while (rest.length > 0) {
    if (byteLength(rest) <= budget) {
      chunks.push(rest);
      break;
    }
    // Find the largest prefix within budget without splitting a code point.
    let end = 0;
    let bytes = 0;
    for (const char of rest) {
      const charBytes = Buffer.byteLength(char, 'utf8');
      if (bytes + charBytes > budget) {
        break;
      }
      bytes += charBytes;
      end += char.length;
    }
    if (end <= 0) {
      // Budget smaller than one code point: take one code point anyway.
      end = [...rest][0]?.length ?? rest.length;
    }
    let cut = end;
    const candidate = rest.slice(0, end);
    const newline = candidate.lastIndexOf('\n');
    if (newline > end * 0.5) {
      cut = newline + 1;
    } else {
      const space = candidate.lastIndexOf(' ');
      if (space > end * 0.5) {
        cut = space + 1;
      }
    }
    chunks.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  return chunks;
}

/** Wrap text in a bracketed paste, stripping any embedded paste terminator/NUL. */
export function bracketedPaste(text: string): string {
  const safe = String(text ?? '')
    .replace(/\0/g, '')
    .split(PASTE_END)
    .join('​');
  return `${PASTE_START}${safe}${PASTE_END}`;
}

/** Strip control bytes that would confuse the TUI input, keeping newlines/tabs. */
export function sanitizeForPaste(text: string): string {
  return String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1a\x1c-\x1f\x7f]/g, '');
}

export interface PreparePromptOptions {
  /** Workspace directory (attachments staging is independent of it). */
  cwd?: string;
  /** Directory to stage attachments in; a private temp dir when omitted. */
  attachDir?: string;
  /** Instructions to prepend only for a fresh conversation. */
  continuationContext?: string;
  /** Extra replay history prepended for a fresh conversation. */
  replayHistory?: string;
  slashCommands?: readonly string[];
}

/**
 * The exact text handed to agy for one UserInput (text blocks joined,
 * replay/continuation prepended, cloaked, slash-defused and paste-sanitized).
 * Does not touch the filesystem; throws PromptTooLargeError above 192 KB.
 */
export function preparePromptText(
  input: UserInput | string,
  options: Pick<
    PreparePromptOptions,
    'continuationContext' | 'replayHistory' | 'slashCommands'
  > = {}
): { text: string; bytes: number } {
  const content: string | ContentBlock[] = typeof input === 'string' ? input : input.content;
  const blocks: ContentBlock[] =
    typeof content === 'string' ? [{ type: 'text', text: content }] : content;
  let text = blocks
    .filter((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
    .map((block) => block.text)
    .join('\n\n');
  if (options.replayHistory) {
    text = `${options.replayHistory}\n\n${text}`;
  }
  if (options.continuationContext) {
    text = `${options.continuationContext}\n\n${text}`;
  }
  text = cloakUser(text);
  text = defuseSlashCommands(text, options.slashCommands ?? DEFAULT_SLASH_COMMANDS);
  text = sanitizeForPaste(text);
  const bytes = byteLength(text);
  if (bytes > AGY_MAX_MESSAGE_BYTES) {
    throw new PromptTooLargeError(bytes);
  }
  return { text, bytes };
}

/**
 * Build the prompt chunks and staged attachment paths for one UserInput.
 * The caller is responsible for calling {@link cleanupAttachments} when the
 * turn ends.
 */
export function prepareAgyPrompt(
  input: UserInput | string,
  options: PreparePromptOptions = {}
): PreparedPrompt {
  const { text, bytes } = preparePromptText(input, options);
  const content: string | ContentBlock[] = typeof input === 'string' ? input : input.content;
  const blocks: ContentBlock[] =
    typeof content === 'string' ? [{ type: 'text', text: content }] : content;
  let { attachDir } = options;
  const attachments: StagedAttachment[] = [];
  for (const block of blocks) {
    if (block.type === 'text') {
      continue;
    }
    if (block.type === 'image') {
      if (!attachDir) {
        attachDir = join(
          tmpdir(),
          `disclaude-agy-att-${process.pid}-${randomBytes(4).toString('hex')}`
        );
      }
      try {
        mkdirSync(attachDir, { recursive: true, mode: 0o700 });
      } catch {
        /* reported below via absence of path */
      }
      const ext = MIME_EXT[block.mimeType.toLowerCase()] ?? 'bin';
      const name = `attachment-${attachments.length + 1}-${randomBytes(4).toString('hex')}.${ext}`;
      const path = join(attachDir, name);
      writeFileSync(path, Buffer.from(block.data, 'base64'), { mode: 0o600 });
      attachments.push({ path, mimeType: block.mimeType, kind: 'image' });
    }
  }
  let chunks = splitByBytes(text, AGY_INPUT_BUDGET_BYTES);
  if (!chunks.length) {
    // Empty text prompt: caller still pastes a turn marker (e.g. attachments only).
    chunks = [''];
  }
  // Attachment paths are pasted on their own before the text (at most 20 per
  // paste), then the text chunks are pasted in order before pressing Enter.
  const attachmentPastes: string[] = [];
  for (let index = 0; index < attachments.length; index += AGY_MAX_PATHS_PER_PASTE) {
    attachmentPastes.push(
      attachments
        .slice(index, index + AGY_MAX_PATHS_PER_PASTE)
        .map((attachment) => attachment.path)
        .join('\n')
    );
  }
  return { text, chunks, attachmentPastes, attachments, bytes };
}

/** Remove staged attachment files and their private directory when empty. */
export function cleanupAttachments(prepared: PreparedPrompt | null | undefined): void {
  if (!prepared?.attachments.length) {
    return;
  }
  const dirs = new Set<string>();
  for (const attachment of prepared.attachments) {
    try {
      rmSync(attachment.path, { force: true });
    } catch {
      /* ignore */
    }
    const dir = attachment.path.slice(0, Math.max(0, attachment.path.lastIndexOf('/')));
    if (dir) {
      dirs.add(dir);
    }
  }
  for (const dir of dirs) {
    if (dir.includes('disclaude-agy-att-')) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  }
}

/** Render a plain-text replay of prior turns for a fresh TUI conversation. */
export function buildReplayHistory(
  messages: Array<{ role: 'user' | 'assistant'; content: string }>,
  maxBytes = 60_000
): string {
  if (!messages.length) {
    return '';
  }
  const lines: string[] = [
    'The previous conversation is replayed below because the native agy conversation could not be resumed. Continue from it:',
  ];
  for (const message of messages) {
    const label = message.role === 'assistant' ? 'Assistant' : 'User';
    lines.push(`${label}: ${message.content}`);
  }
  let text = lines.join('\n\n');
  while (byteLength(text) > maxBytes && lines.length > 2) {
    lines.splice(1, 1);
    text = lines.join('\n\n');
  }
  if (byteLength(text) > maxBytes) {
    return text.slice(0, maxBytes);
  }
  return text;
}

/**
 * Server-side backfill for chat history queries (Issue #5771).
 *
 * `disclaude history query` only sees what MessageLogger wrote locally, so
 * messages sent before the bot joined a chat — or while the service was down —
 * are missing from the result. With `--backfill`, the query additionally lists
 * the chat's messages through lark-cli (`GET /open-apis/im/v1/messages`,
 * newest first, paginated) and merges the ones absent from the local day files
 * into the result, marked `backfilled: true`. Nothing here writes to the day
 * files; attachments are reported with their `fileKey` so the caller can
 * re-download them with `lark-cli im +messages-resources-download`.
 *
 * The lark-cli runner is injectable so tests never spawn a process.
 *
 * @module history/history-backfill
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Config } from '@disclaude/core';
import type { HistoryDay, HistoryMessage } from './history-query.js';

/** One item of lark-cli `GET /open-apis/im/v1/messages` (documented shape). */
export interface LarkMessageItem {
  message_id: string;
  msg_type: string;
  /** Epoch milliseconds as a string. */
  create_time: string;
  deleted?: boolean;
  sender?: { id?: string; sender_type?: string };
  /** `content` is itself a JSON string whose shape depends on `msg_type`. */
  body?: { content?: string };
}

/** Lists one chat's messages inside `[startTime, endTime]` (epoch ms), newest first. */
export interface HistoryBackfillSource {
  listMessages(chatId: string, window: { startTime: number; endTime: number }): Promise<LarkMessageItem[]>;
}

export interface LarkCliRunner {
  (args: string[], options: { env: NodeJS.ProcessEnv; timeout: number }): Promise<{ stdout: string; stderr: string }>;
}

/** Message types whose content JSON carries a downloadable resource key. */
const RESOURCE_TYPES = new Set(['file', 'image', 'audio', 'media', 'video']);
const MAX_PAGES = 20;
const PAGE_SIZE = 50;

const execFileAsync = promisify(execFile);

const defaultRunner: LarkCliRunner = (args, options) =>
  execFileAsync('npx', ['@larksuite/cli', ...args], { ...options, maxBuffer: 32 * 1024 * 1024 });

interface LarkMessagePage {
  items: LarkMessageItem[];
  hasMore: boolean;
  pageToken?: string;
}

/**
 * Parse lark-cli stdout. The CLI prints the API response (`{code, msg, data}`),
 * but only the `data` payload is required so a bare `{items, has_more}` also works.
 */
export function parseLarkMessagePage(stdout: string): LarkMessagePage {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new Error('lark-cli messages list returned non-JSON output');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('lark-cli messages list returned non-JSON output');
  }
  const root = parsed as {
    code?: number; msg?: string;
    data?: { items?: LarkMessageItem[]; has_more?: boolean; page_token?: string };
    items?: LarkMessageItem[]; has_more?: boolean; page_token?: string;
  };
  if (typeof root.code === 'number' && root.code !== 0) {
    throw new Error(`lark-cli messages list failed: code ${root.code} ${root.msg ?? ''}`.trim());
  }
  const data = root.data && typeof root.data === 'object' ? root.data : root;
  const { page_token: rawToken } = data;
  const pageToken = typeof rawToken === 'string' && rawToken ? rawToken : undefined;
  return {
    items: Array.isArray(data.items) ? data.items : [],
    hasMore: data.has_more === true,
    ...(pageToken ? { pageToken } : {}),
  };
}

/**
 * Backfill source backed by `npx @larksuite/cli api GET /open-apis/im/v1/messages --as bot`.
 *
 * `--as bot` authenticates from `LARKSUITE_CLI_APP_ID` plus
 * `LARKSUITE_CLI_TENANT_ACCESS_TOKEN` or `LARKSUITE_CLI_APP_SECRET` in the
 * environment (the same variables the resource download path injects), so the
 * standalone CLI needs them exported; a named-channel service without
 * process-level credentials gets an explicit error instead of an empty list.
 */
export function createLarkCliBackfillSource(deps: {
  env?: NodeJS.ProcessEnv;
  run?: LarkCliRunner;
  maxPages?: number;
} = {}): HistoryBackfillSource {
  const env = deps.env ?? process.env;
  const run = deps.run ?? defaultRunner;
  const maxPages = deps.maxPages ?? MAX_PAGES;
  return {
    async listMessages(chatId, window) {
      const hasCredentials = Boolean(env.LARKSUITE_CLI_TENANT_ACCESS_TOKEN || env.LARKSUITE_CLI_APP_SECRET);
      if (!hasCredentials) {
        throw new Error(
          'history backfill requires lark-cli --as bot credentials (LARKSUITE_CLI_TENANT_ACCESS_TOKEN or LARKSUITE_CLI_APP_SECRET)'
        );
      }
      const appId = env.LARKSUITE_CLI_APP_ID || Config.FEISHU_APP_ID;
      const childEnv: NodeJS.ProcessEnv = {
        ...env,
        ...(appId ? { LARKSUITE_CLI_APP_ID: appId } : {}),
        LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1',
        LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1',
      };
      const items: LarkMessageItem[] = [];
      let pageToken: string | undefined;
      for (let page = 0; page < maxPages; page++) {
        const params: Record<string, string | number> = {
          container_id_type: 'chat',
          container_id: chatId,
          sort_type: 'ByCreateTimeDesc',
          start_time: window.startTime,
          end_time: window.endTime,
          page_size: PAGE_SIZE,
          ...(pageToken ? { page_token: pageToken } : {}),
        };
        const { stdout, stderr } = await run(
          ['api', 'GET', '/open-apis/im/v1/messages', '--params', JSON.stringify(params), '--as', 'bot'],
          { env: childEnv, timeout: 60_000 }
        );
        if (!stdout.trim()) {
          throw new Error(`lark-cli messages list failed: ${stderr.trim().slice(0, 500) || 'no output'}`);
        }
        const parsed = parseLarkMessagePage(stdout);
        items.push(...parsed.items);
        if (!parsed.hasMore || !parsed.pageToken) { break; }
        ({ pageToken } = parsed);
      }
      return items;
    },
  };
}

function parseContent(raw: string): Record<string, unknown> | undefined {
  if (!raw) { return undefined; }
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed !== null && typeof parsed === 'object' ? parsed as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}

function resourceKey(msgType: string, content: Record<string, unknown> | undefined): string | undefined {
  const key = msgType === 'image' ? content?.image_key : content?.file_key;
  return typeof key === 'string' && key ? key : undefined;
}

function resourceFileName(msgType: string, content: Record<string, unknown> | undefined, fileKey: string | undefined): string {
  if (typeof content?.file_name === 'string' && content.file_name) { return content.file_name; }
  return `${msgType}_${fileKey ?? 'unknown'}`;
}

/** Flatten a rich-text `post` into plain text; undefined when the JSON is not a post body. */
function flattenPost(content: Record<string, unknown> | undefined): string | undefined {
  if (!content || !Array.isArray(content.content)) { return undefined; }
  const lines: string[] = [];
  if (typeof content.title === 'string' && content.title) { lines.push(content.title); }
  for (const row of content.content) {
    if (!Array.isArray(row)) { continue; }
    const parts: string[] = [];
    let rule = false;
    for (const element of row) {
      const tag = typeof element?.tag === 'string' ? element.tag : '';
      const text = typeof element?.text === 'string' ? element.text : '';
      if (tag === 'text' || tag === 'a' || tag === 'at' || tag === 'code_block' || tag === 'markdown') {
        parts.push(tag === 'at' ? `@${typeof element.user_id === 'string' ? element.user_id : ''}` : text);
      } else if (tag === 'img') {
        parts.push('[image received]');
      } else if (tag === 'media' || tag === 'file') {
        parts.push(`[${tag} received] name=<${typeof element.file_name === 'string' ? element.file_name : ''}> key=<${typeof element.file_key === 'string' ? element.file_key : ''}>`);
      } else if (tag === 'emotion') {
        parts.push(`[emotion]${typeof element.emoji_type === 'string' ? element.emoji_type : ''}`);
      } else if (tag === 'hr') {
        rule = true;
      }
    }
    lines.push(parts.join(''));
    if (rule) { lines.push('---'); }
  }
  return lines.join('\n');
}

/**
 * Convert one listed message into the query shape. Non-text messages reuse the
 * MessageLogger placeholder forms (`[<type> received] name=<n> key=<k>`,
 * `[Interactive Card]`, …) so `content` stays readable and the resource key
 * is still recoverable; attachments never carry `localPath` here because
 * backfill reports keys instead of downloading.
 */
export function toHistoryMessage(item: LarkMessageItem): HistoryMessage {
  const raw = item.body?.content ?? '';
  const content = parseContent(raw);
  const message: HistoryMessage = {
    direction: item.sender?.sender_type === 'app' ? 'outgoing' : 'incoming',
    timestamp: new Date(Number(item.create_time)).toISOString(),
    messageId: item.message_id,
    content: raw,
    messageType: item.msg_type,
    backfilled: true,
  };
  if (RESOURCE_TYPES.has(item.msg_type)) {
    const fileKey = resourceKey(item.msg_type, content);
    const fileName = resourceFileName(item.msg_type, content, fileKey);
    message.content = `[${item.msg_type} received] name=<${fileName}> key=<${fileKey ?? ''}>`;
    message.attachments = [{ type: item.msg_type, ...(fileKey ? { fileKey } : {}), fileName }];
    return message;
  }
  switch (item.msg_type) {
    case 'text':
      message.content = typeof content?.text === 'string' ? content.text : raw;
      break;
    case 'post':
      message.content = flattenPost(content) ?? raw;
      break;
    case 'interactive':
      message.content = '[Interactive Card]';
      break;
    case 'share_chat':
      message.content = '[分享的群名片]';
      break;
    case 'share_user':
      message.content = '[分享的联系人名片]';
      break;
    default:
      // system / sticker / merge_forward / …: keep the raw content JSON, the
      // `template` of a system message is what tells who joined when.
      break;
  }
  return message;
}

function byTimestamp(a: HistoryMessage, b: HistoryMessage): number {
  return a.timestamp.localeCompare(b.timestamp) || a.messageId.localeCompare(b.messageId);
}

/**
 * Merge listed messages into the local days: messages already logged locally
 * (same `messageId`), deleted ones and ones outside the window are dropped;
 * the rest are bucketed by UTC date (MessageLogger's day-directory rule) and
 * either appended to the matching local day or placed in a day with an empty
 * `path` (nothing was logged locally for that date). Newest day first.
 */
export function mergeBackfilledDays(
  localDays: HistoryDay[],
  items: LarkMessageItem[],
  window: { startTime: number; endTime: number }
): HistoryDay[] {
  const knownIds = new Set(localDays.flatMap(day => day.messages.map(message => message.messageId)));
  const byDate = new Map<string, HistoryMessage[]>();
  for (const item of items) {
    const createdAt = Number(item.create_time);
    if (!item.message_id || item.deleted || !Number.isFinite(createdAt)) { continue; }
    if (createdAt < window.startTime || createdAt > window.endTime) { continue; }
    if (knownIds.has(item.message_id)) { continue; }
    const message = toHistoryMessage(item);
    const date = message.timestamp.slice(0, 10);
    const bucket = byDate.get(date) ?? [];
    if (bucket.some(existing => existing.messageId === message.messageId)) { continue; }
    bucket.push(message);
    byDate.set(date, bucket);
  }
  const merged = localDays.map(day => {
    const extra = byDate.get(day.date);
    return extra ? { ...day, messages: [...day.messages, ...extra].sort(byTimestamp) } : day;
  });
  for (const [date, messages] of byDate) {
    if (!merged.some(day => day.date === date)) {
      merged.push({ date, path: '', messages: messages.sort(byTimestamp) });
    }
  }
  merged.sort((a, b) => b.date.localeCompare(a.date));
  return merged;
}

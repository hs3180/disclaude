/**
 * Structured read-only chat history queries (Issue #5603).
 *
 * Single backend shared by the `disclaude history query` CLI subcommand and
 * the `GET /api/history/query` REST route. Agents (including built-in skills)
 * read conversation history through this service instead of injected tools or
 * private read paths. Output is structured JSON; nothing here writes, mutates
 * or deletes log files.
 *
 * Storage contract mirrors MessageLogger: one Markdown file per chat per day
 * at `<workspace>/chat/<YYYY-MM-DD>/<chatId>.md`, appended chronologically with
 * `👤|🤖 [ISO-timestamp] (messageId)\n<content>\n\n---\n\n` entries.
 *
 * @module history/history-query
 */
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Config, MESSAGE_LOGGING } from "../../../core/dist/index.js";
import { createLarkCliBackfillSource, mergeBackfilledDays } from './history-backfill.js';
const DATE_DIR_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const ENTRY_PATTERN = /^(👤|🤖) \[([^\]]*)\] \(([^)]*)\)\n/;
/**
 * MessageLogger placeholder for non-text messages: `[<type> received] name=<n> key=<k> → <path>`.
 * `name=`/`key=` were added by #5771; the pre-#5771 form is `[<type> received] → <path>`
 * (or no path when the download failed), so every field after the type is optional.
 */
const RECEIVED_PATTERN = /^\[([a-z_]+) received\](.*)$/;
const RECEIVED_FIELD_PATTERN = / (name|key)=<([^>]*)>/g;
const RECEIVED_PATH_PATTERN = / → (.+)$/;
/** Placeholders `extractMessageText` / `extractFullCardContent` leave for cards and shared contacts. */
const TYPE_PLACEHOLDER_PATTERNS = [
    [/^\[Interactive Card\]/, 'interactive'],
    [/^\[分享的群名片/, 'share_chat'],
    [/^\[分享的联系人名片/, 'share_user'],
];
/**
 * Recover `messageType` and `attachments` from a logged entry's content (Issue #5771).
 * Returns undefined for plain text so the pre-#5771 output shape is unchanged;
 * `post` text is logged flattened and cannot be told apart from `text`.
 */
function parseLoggedNonText(content) {
    const received = RECEIVED_PATTERN.exec(content);
    if (!received) {
        const placeholder = TYPE_PLACEHOLDER_PATTERNS.find(([pattern]) => pattern.test(content));
        return placeholder ? { messageType: placeholder[1] } : undefined;
    }
    const [, type, rest] = received;
    const fields = {};
    for (const [, name, value] of rest.matchAll(RECEIVED_FIELD_PATTERN)) {
        fields[name] = value;
    }
    const pathMatch = RECEIVED_PATH_PATTERN.exec(rest);
    const localPath = pathMatch ? pathMatch[1] : undefined;
    return {
        messageType: type,
        attachments: [{
                type,
                ...(fields.key ? { fileKey: fields.key } : {}),
                ...(fields.name ? { fileName: fields.name } : {}),
                ...(localPath ? { localPath } : {}),
            }],
    };
}
function parseDayLog(raw) {
    const messages = [];
    const blocks = raw.split('\n\n---\n\n');
    for (const block of blocks) {
        if (!block.trim()) {
            continue;
        }
        const match = ENTRY_PATTERN.exec(block);
        if (!match) {
            continue;
        } // Unrecognized lines are preserved by reading the file directly.
        const content = block.slice(match[0].length).replace(/\n+$/, '');
        messages.push({
            direction: match[1] === '👤' ? 'incoming' : 'outgoing',
            timestamp: match[2],
            messageId: match[3],
            content,
            ...parseLoggedNonText(content),
        });
    }
    return messages;
}
/**
 * Query locally available chat history for one chat, read-only.
 *
 * Days are capped at `days` (or the session-restore default), newest first.
 * When `limit` is set, the newest N messages across days are returned and
 * older ones are dropped with `truncatedByLimit: true` — the day files remain
 * on disk and each day entry still reports its path for direct reads.
 * A chat without local history resolves to an empty result, not an error.
 *
 * With `backfill` (Issue #5771) the channel is asked for the same window —
 * the last `days` UTC calendar dates, matching MessageLogger's day directories —
 * and messages missing locally are merged in before `limit` is applied.
 */
export async function queryChatHistory(options) {
    const chatId = options.chatId?.trim();
    if (!chatId) {
        throw new Error('history query requires a chatId');
    }
    const maxDays = options.days && options.days > 0
        ? Math.floor(options.days)
        : Config.getSessionRestoreConfig().historyDays;
    const limit = options.limit !== undefined && options.limit > 0 ? Math.floor(options.limit) : undefined;
    const chatDir = join(Config.getWorkspaceDir(), MESSAGE_LOGGING.LOGS_DIR);
    const dateDirs = (await readdir(chatDir, { withFileTypes: true }).catch(() => []))
        .filter(entry => entry.isDirectory() && DATE_DIR_PATTERN.test(entry.name))
        .map(entry => entry.name)
        .sort((a, b) => b.localeCompare(a));
    const days = [];
    for (const date of dateDirs.slice(0, maxDays)) {
        const logPath = join(chatDir, date, `${chatId}.md`);
        const raw = await readFile(logPath, 'utf-8').catch(() => undefined);
        if (raw === undefined || !raw.trim()) {
            continue;
        }
        const messages = parseDayLog(raw);
        if (messages.length === 0) {
            continue;
        }
        days.push({ date, path: logPath, messages });
    }
    let backfilledMessages;
    if (options.backfill) {
        const source = options.backfill === true ? createLarkCliBackfillSource() : options.backfill;
        const now = new Date();
        const endTime = now.getTime();
        const startTime = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) - (maxDays - 1) * 86_400_000;
        const items = await source.listMessages(chatId, { startTime, endTime });
        const localCount = days.reduce((sum, day) => sum + day.messages.length, 0);
        const merged = mergeBackfilledDays(days, items, { startTime, endTime });
        backfilledMessages = merged.reduce((sum, day) => sum + day.messages.length, 0) - localCount;
        days.length = 0;
        days.push(...merged);
    }
    let truncatedByLimit = false;
    if (limit !== undefined) {
        const totalAvailable = days.reduce((sum, day) => sum + day.messages.length, 0);
        truncatedByLimit = totalAvailable > limit;
        // Walk newest-first, keeping whole messages until the budget is spent.
        const kept = [];
        let remaining = limit;
        for (const day of days) {
            if (remaining <= 0) {
                break;
            }
            if (day.messages.length <= remaining) {
                kept.push(day);
                remaining -= day.messages.length;
            }
            else {
                kept.push({ ...day, messages: day.messages.slice(day.messages.length - remaining) });
                remaining = 0;
            }
        }
        days.length = 0;
        days.push(...kept);
    }
    return {
        chatId,
        days,
        totalMessages: days.reduce((sum, day) => sum + day.messages.length, 0),
        truncatedByLimit,
        ...(backfilledMessages !== undefined ? { backfilledMessages } : {}),
    };
}

/**
 * agy ending-notice classification (Issue #5807, stage 2/3).
 *
 * When agy stops without an answer it draws a warning above its prompt
 * ("⚠ Antigravity quota reached … Resets in 4h46m34s", "⚠ Authentication
 * expired", "⚠ RESOURCE_EXHAUSTED (code 429) …", "⚠ Eligibility Check", …).
 * These helpers read the last drawn notice (wrapped lines joined), classify
 * it into a failure with HTTP-ish status/type, and compute the recovery time
 * from relative ("Resets in 4h46m34s") or absolute ("Resets Dec 20 at 4:34
 * AM") reset wording so a Feishu card can show the reason and when the quota
 * returns. Ported from Magpie's agy-tui notice handling with disclaude-facing
 * wording.
 */

import { AGY_READY } from './screen.js';

export interface AgyFailure {
  /** HTTP-like status; 429 for quota/rate limits, 401 auth, 403 refusal, … */
  status: number;
  /** Error type: rate_limit_error, overloaded_error, authentication_error, … */
  kind: string;
  /** Human-readable reason, including recovery time when known. */
  message: string;
  /** Seconds until recovery, when the notice names a reset. */
  retryAfterSeconds?: number;
  /** Epoch milliseconds of the reset, when computable. */
  resetsAt?: number;
  /** Retry-After header value (seconds), mirrored from retryAfterSeconds. */
  headers?: Record<string, string>;
  /** The raw status code from a "⚠ NAME (code NNN)" notice. */
  code?: number;
  /** Bare RESOURCE_EXHAUSTED with no reset duration. */
  bare429?: boolean;
  /** The request is deterministic and should not be retried unchanged. */
  noRetry?: boolean;
}

export const QUOTA_NOTICE =
  /^⚠ (?:(?:Individual|Third-party) quota|(?:Usage|Quota) limit|\d+-(?:hour|day|week|month) (?:[A-Za-z-]+ ){0,3}usage limit) reached\b|^⚠ You(?:(?:'ve| have) reached your (?:[A-Za-z0-9.+_-]+ ){0,6}(?:quota|usage) limit|r (?:[A-Za-z0-9.+_-]+ ){0,6}(?:quota|usage) limit has been reached)\b/i;
export const CREDITS_NOTICE = /^⚠ Your AI credits balance is too low to continue\b/;
export const VERIFY_NOTICE = /^⚠ Verification Required\.?$/;
export const BUSY_NOTICE = /^⚠ Our servers are experiencing high traffic right now\b/;
export const AUTH_NOTICE = /^⚠ Authentication expired\. Please log back in\.?$/;
export const STATUS_NOTICE = /^⚠ ([A-Z][A-Z0-9_]*) \(code (\d{3})\): ?(.*)$/;
export const QUOTA_DETAIL =
  /QUOTA_EXHAUSTED|RESOURCE_EXHAUSTED|MODEL_CAPACITY_EXHAUSTED|code 429\b/i;
export const EXECUTOR_PREFIX = /^(?:agent executor error:\s*)?(?:generating and executing:\s*)?/i;
export const CONTENT_SAFETY_NOTICE =
  /^⚠\s*(?:agent executor error:\s*)?(?:generating and executing:\s*)?A response attempt was blocked by content safety filters\b/i;
export const DISABLED_NOTICE =
  /^⚠\s*(?:PERMISSION_DENIED \(code 403\):\s*)?This service has been disabled in this account for violation of Terms of Service\.\s*Please submit an appeal to continue using this product\.$/;
const NOTICE_LINK_LINE = /^[A-Z][A-Za-z0-9 ]{0,40}: https:\/\/\S+$/;
const NOTICE_LINK_LABEL = /^[A-Z][A-Za-z0-9 ]{0,40}:$/;
const NOTICE_LINK_URL = /^https:\/\/\S+$/;
const NOTICE_ID_LINE = /^Error ID: [\w-]+$/;
const NOTICE_RETRIES_LINE = /^Output retries exhausted after \d+ attempts?\.?$/;
const LINK_PIECE = /^[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]+$/;
const ELIGIBILITY_NOTICE = /^⚠ Eligibility Check$/;
const INVALID_PROMPT_START = /^Invalid prompt: /;
const INVALID_PROMPT = /^Invalid prompt: (.+) \(editor contents\)$/;
const LOG_QUOTA_SIGNAL =
  /(?:RESOURCE_EXHAUSTED|QUOTA_EXHAUSTED|MODEL_CAPACITY_EXHAUSTED)[^\n]*(?:code 429|exhausted your capacity|quota will reset|usage limit)|\b(?:5-hour (?:third-party )?usage limit|Individual quota|Third-party quota|Usage limit|Quota limit) reached\b|\bYou(?:(?:'ve| have) reached your (?:[A-Za-z0-9.+_-]+ ){0,6}(?:quota|usage) limit|r (?:[A-Za-z0-9.+_-]+ ){0,6}(?:quota|usage) limit has been reached)\b/i;
const PLAN_BANNER =
  /\bYou(?:(?:'ve| have) reached your (?:[A-Za-z0-9.+_-]+ ){0,6}(?:quota|usage) limit|r (?:[A-Za-z0-9.+_-]+ ){0,6}(?:quota|usage) limit has been reached)\b/i;
const SURVEY_LINE = /^\d+\.\s+|How likely|survey|Rate this|feedback/i;
const RETRY_ATTEMPT = /\] (?:Run|CallWithRetry): attempt \d+ failed \((.+)\), retrying in /;
const LOG_HEAD = /^[IWEF]\d{4} [\d:.]+ +\d+ [^\]]*\] /;

function findLastIndexWhere<T>(items: readonly T[], predicate: (item: T) => boolean): number {
  for (let index = items.length - 1; index >= 0; index--) {
    if (predicate(items[index])) {
      return index;
    }
  }
  return -1;
}

function findLastWhere<T>(items: readonly T[], predicate: (item: T) => boolean): T | undefined {
  for (let index = items.length - 1; index >= 0; index--) {
    if (predicate(items[index])) {
      return items[index];
    }
  }
  return undefined;
}

const RESET_MONTHS: Record<string, number> = {
  jan: 0,
  feb: 1,
  mar: 2,
  apr: 3,
  may: 4,
  jun: 5,
  jul: 6,
  aug: 7,
  sep: 8,
  oct: 9,
  nov: 10,
  dec: 11,
};

const noticeEnd = (line: string): boolean =>
  NOTICE_LINK_LINE.test(line) || NOTICE_ID_LINE.test(line) || NOTICE_RETRIES_LINE.test(line);

/**
 * The warning agy drew last in a screen tail, wrapped lines joined, when only
 * agy's own trailing lines (link, Error ID, retries-exhausted) follow it.
 */
export function noticeIn(tail: string): string {
  const raw = String(tail ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  const lines: string[] = [];
  let linking = false;
  for (const line of raw) {
    if (linking && LINK_PIECE.test(line) && !noticeEnd(line)) {
      lines[lines.length - 1] += line;
      continue;
    }
    if (
      lines.length &&
      NOTICE_LINK_LABEL.test(lines[lines.length - 1]) &&
      NOTICE_LINK_URL.test(line)
    ) {
      lines[lines.length - 1] += ` ${line}`;
      linking = NOTICE_LINK_LINE.test(lines[lines.length - 1]);
      continue;
    }
    lines.push(line);
    linking = NOTICE_LINK_LINE.test(line);
  }
  const end = lines.findIndex(noticeEnd);
  if (end >= 0 && !lines.slice(end).every(noticeEnd)) {
    return '';
  }
  return (end < 0 ? lines : lines.slice(0, end)).join(' ').replace(/\s+/g, ' ');
}

export function hasNoticeId(tail: string): boolean {
  return String(tail ?? '')
    .split('\n')
    .some((line) => NOTICE_ID_LINE.test(line.trim()));
}

/**
 * What agy drew last for an error: its warning ("⚠ …" up to the next rule,
 * or an "Invalid prompt:" line) when one is visible, else the last `n` lines.
 */
export function screenTail(screen: string, n = 8): string {
  const lines = String(screen ?? '')
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line) => line.trim() && !line.includes(AGY_READY) && !SURVEY_LINE.test(line.trim()));
  const warn = findLastIndexWhere(
    lines,
    (line) => line.trimStart().startsWith('⚠') || INVALID_PROMPT_START.test(line.trim())
  );
  if (warn >= 0) {
    const out: string[] = [];
    for (const line of lines.slice(warn)) {
      if (/^\s*─{3,}/.test(line)) {
        break;
      }
      out.push(line.trim());
    }
    return out.join('\n');
  }
  return lines.slice(-n).join('\n');
}

/**
 * Seconds until a quota notice says the quota returns, from relative
 * ("Resets in 4h41m53s", "reset after 2h7m3.5s") or absolute ("Resets Dec
 * 20 at 4:34 AM", same-day "Resets 4:26 AM") wording. 0 when not stated.
 */
export function resetSeconds(notice: string, now = Date.now()): number {
  const text = notice || '';
  const relative =
    /\b(?:Resets in|reset after) (?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m(?!s))?(?:(\d+(?:\.\d+)?)s)?/i.exec(
      text
    );
  if (relative && (relative[1] || relative[2] || relative[3] || relative[4])) {
    return Math.ceil(
      (+relative[1] || 0) * 86400 +
        (+relative[2] || 0) * 3600 +
        (+relative[3] || 0) * 60 +
        (+relative[4] || 0)
    );
  }
  const abs =
    /\bResets (?:(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]* (\d{1,2})(?:,\s*(\d{4}))? |(today|tomorrow) )?(?:at )?(\d{1,2}):(\d{2})(?:\s*(AM|PM))?/i.exec(
      text
    );
  if (!abs) {
    return 0;
  }
  let hour = Number(abs[5]);
  const minute = Number(abs[6]);
  const ampm = abs[7]?.toUpperCase();
  if (ampm) {
    if (hour < 1 || hour > 12) {
      return 0;
    }
    if (ampm === 'PM' && hour < 12) {
      hour += 12;
    } else if (ampm === 'AM' && hour === 12) {
      hour = 0;
    }
  } else if (hour > 23) {
    return 0;
  }
  if (minute > 59) {
    return 0;
  }
  const cur = new Date(now);
  let target: Date;
  if (abs[1]) {
    const month = RESET_MONTHS[abs[1].slice(0, 3).toLowerCase()];
    const day = Number(abs[2]);
    const year = abs[3] ? Number(abs[3]) : cur.getFullYear();
    target = new Date(year, month, day, hour, minute, 0, 0);
    if (!abs[3] && target.getTime() <= now) {
      target = new Date(year + 1, month, day, hour, minute, 0, 0);
    }
  } else {
    const dayOffset = abs[4]?.toLowerCase() === 'tomorrow' ? 1 : 0;
    target = new Date(
      cur.getFullYear(),
      cur.getMonth(),
      cur.getDate() + dayOffset,
      hour,
      minute,
      0,
      0
    );
    if (!abs[4] && target.getTime() <= now) {
      target = new Date(cur.getFullYear(), cur.getMonth(), cur.getDate() + 1, hour, minute, 0, 0);
    }
  }
  const secs = Math.ceil((target.getTime() - now) / 1000);
  return secs > 0 && secs <= 366 * 86400 ? secs : 0;
}

function formatDuration(seconds: number): string {
  const total = Math.max(0, Math.round(seconds));
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const parts: string[] = [];
  if (days) {
    parts.push(`${days}d`);
  }
  if (hours) {
    parts.push(`${hours}h`);
  }
  if (minutes) {
    parts.push(`${minutes}m`);
  }
  if (secs || !parts.length) {
    parts.push(`${secs}s`);
  }
  return parts.join('');
}

function formatLocalTime(epochMs: number): string {
  const date = new Date(epochMs);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())} local`;
}

/** Append the recovery time to a quota message so the card says when. */
export function withRecovery(message: string, failure: AgyFailure): string {
  if (failure.resetsAt) {
    return `${message} (resets at ${formatLocalTime(failure.resetsAt)}, in ${formatDuration(failure.retryAfterSeconds ?? 0)})`;
  }
  if (failure.retryAfterSeconds) {
    return `${message} (resets in ${formatDuration(failure.retryAfterSeconds)})`;
  }
  return message;
}

function failed(status: number, kind: string, message: string): AgyFailure {
  return { status, kind, message };
}

function thirdPartyWhy(why: string, notice: string): string {
  if (/\bthird-party quota reached\b/i.test(why)) {
    return why;
  }
  const text = `${why}\n${notice ?? ''}`;
  const pool =
    /\b5-hour third-party usage limit\b/i.test(text) ||
    /\bthird-party quota\b/i.test(text) ||
    /\bswitch to gemini models\b/i.test(text);
  if (!pool && PLAN_BANNER.test(text) && !/\bindividual quota reached\b/i.test(text)) {
    return `${why} (individual quota reached)`;
  }
  if (!pool || (/\bindividual quota reached\b/i.test(text) && !/\bthird-party\b/i.test(text))) {
    return why;
  }
  return `${why} (third-party quota reached)`;
}

function limited(why: string, notice: string, now: number): AgyFailure {
  const failure = failed(429, 'rate_limit_error', thirdPartyWhy(why, notice));
  const reset = resetSeconds(notice, now);
  if (reset) {
    failure.retryAfterSeconds = reset;
    failure.resetsAt = now + reset * 1000;
    failure.headers = { 'Retry-After': String(reset) };
    failure.message = withRecovery(failure.message, failure);
  }
  return failure;
}

function bareRateLimited(note = ''): AgyFailure {
  const suffix = note ? ` (${note})` : '';
  return {
    ...failed(
      429,
      'rate_limit_error',
      `Antigravity rate limited (RESOURCE_EXHAUSTED, no reset given)${suffix}`
    ),
    bare429: true,
  };
}

function isBareResourceExhausted(text: string): boolean {
  const s = String(text ?? '');
  return (
    (/\bRESOURCE_EXHAUSTED\b/i.test(s) || /\bcode 429\b/i.test(s)) &&
    !/\b(?:QUOTA_EXHAUSTED|MODEL_CAPACITY_EXHAUSTED)\b/i.test(s) &&
    !/\bexhausted\s+your\s+capacity\b/i.test(s) &&
    !/\b(?:Individual|Third-party)\s+quota\b|\b(?:usage|quota)\s+limit\s+reached\b|\bswitch to gemini models\b/i.test(
      s
    ) &&
    !PLAN_BANNER.test(s)
  );
}

/**
 * The eligibility notice ("⚠ Eligibility Check" plus its wrapped detail and
 * link), with "⎿" removed and wrapped URL pieces rejoined, or "".
 */
export function eligibilityText(tail: string): string {
  const lines = String(tail ?? '')
    .split('\n')
    .map((line) => line.trim());
  const at = findLastIndexWhere(lines, (line) => ELIGIBILITY_NOTICE.test(line));
  if (at < 0) {
    return '';
  }
  const out: string[] = [];
  let linking = false;
  for (const line of lines.slice(at + 1)) {
    const l = line.replace(/^⎿\s*/, '');
    if (/^─{3,}/.test(l) || l.includes(AGY_READY)) {
      break;
    }
    if (!l) {
      linking = false;
      continue;
    }
    if (linking && LINK_PIECE.test(l)) {
      out[out.length - 1] += l;
      continue;
    }
    out.push(l);
    linking = /\bhttps:\/\/\S*$/.test(l);
  }
  return out.join('\n');
}

/** Failure for an eligibility refusal; null for transient network failures. */
export function eligibilityFailure(tail: string): AgyFailure | null {
  const said = eligibilityText(tail);
  if (!said) {
    return null;
  }
  const asksVerify = /verify your account|Verification Required|signin\/continue/i.test(said);
  if (!asksVerify && /eligibility check failed:\s*(eof|network|timeout|connection)/i.test(said)) {
    return null;
  }
  const link = /\bhttps:\/\/\S+/.exec(said)?.[0];
  if (asksVerify) {
    return failed(
      403,
      'permission_error',
      `Antigravity requires account verification: ${said.replace(/\n/g, ' ')}${
        link ? '' : ' — verify the Google account in a browser, then send the message again'
      }`
    );
  }
  return failed(
    403,
    'permission_error',
    `Antigravity eligibility check turned this account away: ${said.replace(/\n/g, ' ')}`
  );
}

/** What agy's "Invalid prompt: … (editor contents)" line says, or "". */
export function invalidPromptIn(tail: string): string {
  const lines = String(tail ?? '')
    .split('\n')
    .map((line) => line.trim());
  const at = findLastIndexWhere(lines, (line) => INVALID_PROMPT_START.test(line));
  if (at < 0) {
    return '';
  }
  let said = '';
  let end = -1;
  for (let i = at; i < lines.length; i++) {
    const l = lines[i];
    if (i > at && (!l || /^─{3,}$/.test(l) || l === '>')) {
      break;
    }
    said = said ? `${said} ${l}` : l;
    const m = INVALID_PROMPT.exec(said);
    if (m) {
      end = i;
      said = m[1].trim();
      break;
    }
  }
  if (end < 0) {
    return '';
  }
  for (const l of lines.slice(end + 1)) {
    if (l && !/^─{3,}$/.test(l) && l !== '>' && !l.includes(AGY_READY)) {
      return '';
    }
  }
  return said;
}

function invalidPromptFailure(said: string): AgyFailure {
  return {
    ...failed(
      400,
      'invalid_request_error',
      `agy turned this request away as sent (Invalid prompt: ${said}): sent again unchanged it is turned away again: change what it names, or start a new conversation`
    ),
    noRetry: true,
  };
}

/**
 * Failure for an agy ending notice when what agy drew last is one alone
 * (the screen-untrusted path passes this, falling back to logs via
 * {@link logQuotaFailure}); null when the tail is not a recognized notice.
 */
export function noticeFailure(tail: string, now = Date.now()): AgyFailure | null {
  const first = String(tail ?? '')
    .trimStart()
    .split('\n')[0]
    .trim();
  if (ELIGIBILITY_NOTICE.test(first)) {
    return eligibilityFailure(tail);
  }
  const invalid = invalidPromptIn(tail);
  if (invalid) {
    return invalidPromptFailure(invalid);
  }
  const notice = noticeIn(tail);
  if (!notice.startsWith('⚠')) {
    return null;
  }
  const said = notice.replace(/^⚠\s*/, '');
  const core = said.replace(EXECUTOR_PREFIX, '');
  const wrapped = `⚠ ${core}`;
  if (DISABLED_NOTICE.test(wrapped)) {
    return failed(
      403,
      'permission_error',
      'Antigravity disabled this account for a Terms of Service violation. Submit an appeal from the agy notice link to continue using this product'
    );
  }
  if (CONTENT_SAFETY_NOTICE.test(notice)) {
    return failed(
      400,
      'content_filter',
      `${core} — Google's content safety filters refused this request; sent again unchanged it is refused again, so change what was refused (an image or words in the conversation) or start a new conversation`
    );
  }
  if (QUOTA_NOTICE.test(wrapped)) {
    return limited(`Antigravity quota reached: ${core}`, core, now);
  }
  if (CREDITS_NOTICE.test(wrapped)) {
    const failure = failed(
      429,
      'rate_limit_error',
      `Antigravity AI credits balance is too low to continue: ${core}`
    );
    const reset = resetSeconds(core, now);
    if (reset) {
      failure.retryAfterSeconds = reset;
      failure.resetsAt = now + reset * 1000;
      failure.headers = { 'Retry-After': String(reset) };
      failure.message = withRecovery(failure.message, failure);
    }
    return failure;
  }
  if (VERIFY_NOTICE.test(wrapped)) {
    const link = /\bhttps:\/\/\S+/.exec(String(tail ?? ''))?.[0];
    return failed(
      403,
      'permission_error',
      `Antigravity requires account verification${link ? `: ${link}` : ''} — verify the Google account in a browser, then send the message again`
    );
  }
  if (BUSY_NOTICE.test(wrapped)) {
    return failed(
      503,
      'overloaded_error',
      `Antigravity has no capacity for this model now: ${core}`
    );
  }
  if (AUTH_NOTICE.test(wrapped)) {
    return failed(
      401,
      'authentication_error',
      `Antigravity authentication failed: ${core} — run \`disclaude harness login agy\` to sign in again`
    );
  }
  const status = STATUS_NOTICE.exec(wrapped);
  if (!status) {
    return null;
  }
  const code = Number(status[2]);
  if (code === 429 || QUOTA_DETAIL.test(core)) {
    const reset = resetSeconds(core, now);
    if (!reset && isBareResourceExhausted(core)) {
      return bareRateLimited();
    }
    return limited(`Antigravity quota or rate limit reached: ${core}`, core, now);
  }
  if (code === 401) {
    return failed(
      401,
      'authentication_error',
      `Antigravity authentication failed: ${core} — run \`disclaude harness login agy\` to sign in again`
    );
  }
  const kind =
    code === 403
      ? 'permission_error'
      : code === 404
        ? 'not_found_error'
        : code === 413
          ? 'request_too_large'
          : code === 503 || code === 529
            ? 'overloaded_error'
            : code >= 400 && code < 500
              ? 'invalid_request_error'
              : 'api_error';
  const region = /\bUser location is not supported\b/i.test(core)
    ? " — Antigravity isn't offered in every region, and Google goes by where the request reaches it from: send agy through a VPN or proxy in a region Google serves, or turn off one that puts you in a region it doesn't"
    : '';
  const failure = failed(
    code >= 400 && code < 600 ? code : 502,
    kind,
    `agy stopped the turn because of an error: ${core}${region}`
  );
  failure.code = code;
  return failure;
}

/**
 * When agy's screen warning is generic/unrecognized but carries an Error ID,
 * inspect agy's turn log for quota wording and classify it as 429.
 */
export function logQuotaFailure(
  tail: string,
  logText: string,
  now = Date.now()
): AgyFailure | null {
  const notice = noticeIn(tail);
  const fallback =
    !notice &&
    String(tail ?? '')
      .trimStart()
      .startsWith('⚠') &&
    hasNoticeId(tail)
      ? String(tail ?? '')
          .trimStart()
          .split('\n')[0]
          .trim()
      : '';
  const text = notice || fallback;
  if (!text.startsWith('⚠')) {
    return null;
  }
  const recent = String(logText ?? '').slice(-16 * 1024);
  if (!LOG_QUOTA_SIGNAL.test(recent)) {
    return null;
  }
  const combined = `${tail}\n${recent}`;
  if (!resetSeconds(combined, now) && isBareResourceExhausted(recent)) {
    return bareRateLimited();
  }
  const said = text.replace(/^⚠\s*/, '');
  return limited(`Antigravity quota or rate limit reached: ${said}`, combined, now);
}

/** Failure for a turn agy is still retrying a 429 for, from its log. */
export function retryQuotaFailure(
  logText: string,
  retrying = false,
  now = Date.now()
): AgyFailure | null {
  const lines = String(logText ?? '').split('\n');
  let detail = '';
  for (const line of lines) {
    const m = RETRY_ATTEMPT.exec(line);
    if (m && QUOTA_DETAIL.test(m[1])) {
      [, detail] = m;
    }
  }
  if (!detail && retrying) {
    detail =
      findLastWhere(lines, (line) => LOG_QUOTA_SIGNAL.test(line))?.replace(LOG_HEAD, '') ?? '';
  }
  detail = detail.trim().slice(0, 1000);
  if (!detail) {
    return null;
  }
  if (!resetSeconds(detail, now) && isBareResourceExhausted(detail)) {
    return bareRateLimited();
  }
  return limited(`Antigravity quota or rate limit reached: ${detail}`, detail, now);
}

/** Failure after aborting a turn stuck in an upstream retry countdown. */
export function retryAbortFailure(
  tail: string,
  stepLog: string,
  secs: number,
  now = Date.now()
): AgyFailure {
  const recent = String(stepLog ?? '').slice(-16 * 1024);
  const notice = noticeIn(tail);
  const signalText = `${notice.startsWith('⚠') ? notice : ''}\n${recent}`;
  if (LOG_QUOTA_SIGNAL.test(recent) || QUOTA_DETAIL.test(signalText)) {
    const reset = resetSeconds(signalText, now);
    if (reset) {
      return limited(
        `Antigravity quota or rate limit reached (aborted upstream retry after ${secs}s)`,
        signalText,
        now
      );
    }
    if (isBareResourceExhausted(signalText)) {
      return bareRateLimited(`aborted upstream retry after ${secs}s`);
    }
    return limited(
      `Antigravity quota or rate limit reached (aborted upstream retry after ${secs}s)`,
      signalText,
      now
    );
  }
  const why =
    findLastWhere(
      recent.split('\n').map((line) => RETRY_ATTEMPT.exec(line)?.[1]),
      (line): line is string => Boolean(line)
    )?.trim() ?? (notice.startsWith('⚠') ? notice : '');
  return failed(
    503,
    'overloaded_error',
    `Antigravity upstream unavailable (aborted retry after ${secs}s)${why ? `: ${why.slice(0, 500)}` : ''}`
  );
}

/** Whether text carries a 429/quota wording, for log-driven early classification. */
export function hasQuotaSignal(text: string): boolean {
  return LOG_QUOTA_SIGNAL.test(String(text ?? ''));
}

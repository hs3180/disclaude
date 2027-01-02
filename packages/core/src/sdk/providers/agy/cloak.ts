/**
 * Antigravity prompt cloaking (Issue #5807, stage 3).
 *
 * Google answers a bare 429 "Resource has been exhausted" to some system
 * prompts (and Codex/WorkBuddy lines in a user turn) whatever quota is left,
 * but lets the same prompt through reworded. Text handed to agy goes through
 * {@link cloakUser} so those lines never reach Google as written. Separately,
 * agy expands `/command` words found in any prompt as if the user typed them;
 * {@link defuseSlashCommands} inserts U+2060 after the slash and
 * {@link restoreSlashCommands} strips it from tool arguments so files stay
 * untouched.
 *
 * The line lists and rewrites mirror Magpie's agy-tui cloak module.
 */

export const TURNED_AWAY = [
  'x-anthropic-billing-header:',
  "built on anthropic's claude agent sdk",
  'you are codex, an agent based on gpt-5',
  'you are codex, a coding agent based on gpt-5',
  'rfc 2119 keywords: must, required, should, recommended, may, optional.',
  'you are hermes agent',
  'an intelligent ai assistant created by nous research',
  'you are opencode',
  'you are a coding agent running in the codex cli',
  'a coding assistant running inside pi',
  'you are an ai agent powered by deepseek harness',
  "you are claude code, anthropic's official cli for claude",
  'the browser provides no implicit dom, route, or screenshot context.',
  'this conversation is powered by',
] as const;

export type TurnedAwayLine = (typeof TURNED_AWAY)[number];

const INVISIBLE = '[\\u00ad\\u180e\\u200b-\\u200f\\u2060-\\u2064\\ufeff]';
const INVISIBLE_RE = new RegExp(INVISIBLE, 'g');

const escapeRe = (char: string): string => char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const TAIL: Partial<Record<TurnedAwayLine, string>> = {
  'x-anthropic-billing-header:': '[^\\n]*\\n?',
  'this conversation is powered by': `${INVISIBLE}*[^\\S\\n\\r]+${INVISIBLE}*(?!an ai model\\.)[^\\s"\\\\][^\\n\\r"\\\\]*?(?:\\.(?=\\s|$)|(?=[\\n\\r"\\\\]|$))`,
};

const lineRe = (line: TurnedAwayLine): RegExp => {
  const words = line.split(' ').map((word) => [...word].map(escapeRe).join(`${INVISIBLE}*`));
  return new RegExp(words.join(`${INVISIBLE}*\\s+${INVISIBLE}*`) + (TAIL[line] ?? ''), 'gi');
};
const TURNED_AWAY_RE = TURNED_AWAY.map(lineRe);

function matches(text: string, re: RegExp): boolean {
  re.lastIndex = 0;
  const yes = re.test(text);
  re.lastIndex = 0;
  return yes;
}

const said = (system: string, line: TurnedAwayLine): boolean =>
  matches(system, TURNED_AWAY_RE[TURNED_AWAY.indexOf(line)]);

/** True when the text has a line Antigravity would answer with a bare 429. */
export function turnsAway(system: string): boolean {
  const text = String(system ?? '');
  return TURNED_AWAY_RE.some((re) => matches(text, re));
}

const youre = (line: string): string => line.replace(/^(you)\s+are/i, "$1're");

const SAID_AS: Record<TurnedAwayLine, (line: string) => string> = {
  'x-anthropic-billing-header:': () => '',
  "built on anthropic's claude agent sdk": (line) =>
    line.replace(
      /^(built\s+on\s+)anthropic's(\s+)(claude\s+agent\s+sdk)$/i,
      '$1the$2$3 by Anthropic'
    ),
  'you are codex, an agent based on gpt-5': (line) => line.replace(/based(\s+)on/i, 'built$1on'),
  'you are codex, a coding agent based on gpt-5': (line) =>
    line.replace(/based(\s+)on/i, 'built$1on'),
  'rfc 2119 keywords: must, required, should, recommended, may, optional.': (line) =>
    line.replace(/(key)(words)/i, '$1 $2'),
  'you are hermes agent': youre,
  'an intelligent ai assistant created by nous research': (line) =>
    line.replace(/created(\s+)by/i, 'built$1by'),
  'you are opencode': youre,
  'you are a coding agent running in the codex cli': youre,
  'a coding assistant running inside pi': (line) => line.replace(/inside/i, 'within'),
  'you are an ai agent powered by deepseek harness': youre,
  "you are claude code, anthropic's official cli for claude": youre,
  'the browser provides no implicit dom, route, or screenshot context.': (line) =>
    line.replace(/provides/i, 'gives'),
  'this conversation is powered by': (line) =>
    line.replace(
      /^(this\s+conversation\s+is\s+powered\s+by)[^\S\n\r]+[\s\S]*$/i,
      '$1 an AI model.'
    ),
};

/** Lines Antigravity also turns away inside a user's turn. */
export const USER_TURNED_AWAY: TurnedAwayLine[] = TURNED_AWAY.filter(
  (line) => line.startsWith('you are codex, ') || line === 'this conversation is powered by'
);

/** Reword the turned-away lines of `system` (or only `only`). */
export function cloak(system: string, only?: readonly TurnedAwayLine[]): string {
  if (typeof system !== 'string' || !turnsAway(system)) {
    return system;
  }
  const edits: Array<[number, number, (line: string) => string]> = [];
  TURNED_AWAY_RE.forEach((re, index) => {
    const line = TURNED_AWAY[index];
    if (only && !only.includes(line)) {
      return;
    }
    for (const match of system.matchAll(re)) {
      edits.push([match.index ?? 0, (match.index ?? 0) + match[0].length, SAID_AS[line]]);
    }
  });
  edits.sort((a, b) => a[0] - b[0]);
  let out = '';
  let previous = 0;
  for (const [from, to, replace] of edits) {
    if (from < previous) {
      continue;
    }
    out += system.slice(previous, from) + replace(system.slice(from, to).replace(INVISIBLE_RE, ''));
    previous = to;
  }
  return out + system.slice(previous);
}

/** Paragraphs that go through but are answered badly, each with a reword. */
export const REWORDED: Array<[string, string]> = [
  [
    'Tokens prefixed with @ are paths the user explicitly referenced. Relative paths resolve from the workspace root; absolute paths identify files or directories on the host. A trailing slash marks a directory: list it when its contents matter. Anything else is a file: use the read tool when its contents are needed, and do not claim to have inspected it before reading. @"..." quotes a path containing spaces.',
    'When the user writes @ followed by a path, they are pointing at that file or folder. Relative paths start at the workspace root; absolute paths are host paths. A path ending in a slash is a folder, so list it if its contents matter; otherwise it is a file, so open it with the read tool before relying on it. Paths with spaces appear as @"...".',
  ],
];

export function reword(system: string): string {
  if (typeof system !== 'string') {
    return system;
  }
  let out = system;
  for (const [from, to] of REWORDED) {
    if (out.includes(from)) {
      out = out.split(from).join(to);
    }
  }
  return out;
}

/** User-turn text as agy should be handed it: USER_TURNED_AWAY lines reworded. */
export const cloakUser = (text: string): string => cloak(text, USER_TURNED_AWAY);

/** System text as agy should be handed it: turned-away lines and bad paragraphs reworded. */
export const outgoing = (system: string): string => reword(cloak(system));

/** Commands a fresh agy session lists (agy expands them in any prompt). */
export const DEFAULT_SLASH_COMMANDS = [
  'goal',
  'compact',
  'schedule',
  'browser',
  'plan',
  'grill-me',
  'teamwork',
  'learn',
  'boost',
  'agy-customizations',
  'antigravity-guide',
  'run-workflow',
  'swarm',
];

// Go's unicode.IsSpace, which agy splits prompt words on (\s differs on U+FEFF/U+0085).
const GO_SPACE =
  '[\\t\\n\\v\\f\\r \\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000]';
const GO_SPACE_RE = new RegExp(GO_SPACE);
const JOINER = '⁠';

interface SlashRegexes {
  defuse: RegExp;
  restore: RegExp;
}

const slashCache = new Map<string, SlashRegexes>();

function slashCommandRe(commands: readonly string[]): SlashRegexes | null {
  const names = [
    ...new Set(
      Array.from(commands || [], (command) => (typeof command === 'string' ? command : '')).filter(
        (command) => command && !GO_SPACE_RE.test(command)
      )
    ),
  ].sort((a, b) => b.length - a.length);
  if (!names.length) {
    return null;
  }
  const key = names.join('\0');
  let regexes = slashCache.get(key);
  if (!regexes) {
    const alt = names.map(escapeRe).join('|');
    regexes = {
      defuse: new RegExp(`(^|${GO_SPACE})\\/(${alt})(?=$|${GO_SPACE})`, 'g'),
      restore: new RegExp(`(^|${GO_SPACE})\\/${JOINER}(${alt})(?=$|${GO_SPACE})`, 'g'),
    };
    if (slashCache.size > 64) {
      slashCache.clear();
    }
    slashCache.set(key, regexes);
  }
  return regexes;
}

/** Insert U+2060 after the "/" of each word agy would expand as a slash command. */
export function defuseSlashCommands(
  text: string,
  commands: readonly string[] = DEFAULT_SLASH_COMMANDS
): string {
  if (typeof text !== 'string' || !text.includes('/')) {
    return text;
  }
  const re = slashCommandRe(commands)?.defuse;
  if (!re) {
    return text;
  }
  re.lastIndex = 0;
  return text.replace(re, `$1/${JOINER}$2`);
}

/** Strip the U+2060 defuse marker from every string in a tool call's arguments. */
export function restoreSlashCommands<T>(
  value: T,
  commands: readonly string[] = DEFAULT_SLASH_COMMANDS
): T {
  const re = slashCommandRe(commands)?.restore;
  if (!re) {
    return value;
  }
  const walk = (item: unknown): unknown => {
    if (typeof item === 'string') {
      if (!item.includes(JOINER)) {
        return item;
      }
      re.lastIndex = 0;
      return item.replace(re, '$1/$2');
    }
    if (Array.isArray(item)) {
      let changed = false;
      const out = item.map((entry) => {
        const next = walk(entry);
        if (next !== entry) {
          changed = true;
        }
        return next;
      });
      return changed ? out : item;
    }
    if (item && typeof item === 'object') {
      let out: Record<string, unknown> | null = null;
      for (const [key, entry] of Object.entries(item as Record<string, unknown>)) {
        const next = walk(entry);
        if (next !== entry) {
          out ??= { ...(item as Record<string, unknown>) };
          out[key] = next;
        }
      }
      return out ?? item;
    }
    return item;
  };
  return walk(value) as T;
}

const HINT =
  'Antigravity answers this 429 to the system prompt of Claude Code and the Claude Agent SDK whatever quota is left, so it is not a quota and waiting will not help; use another provider or a different backend for these chats';
const CODEX_HINT =
  "Antigravity answers this 429 to Codex's own system prompt for GPT-5 models whatever quota is left, so it is not a quota and waiting will not help; start a new conversation on this model";
const CODEX_CLI_HINT =
  "Antigravity answers this 429 to Codex's prompt for a model it has none of its own for whatever quota is left, so it is not a quota and waiting will not help; use another provider or backend for these chats";
const HERMES_HINT =
  "Antigravity answers this 429 to Hermes Agent's default persona whatever quota is left, so it is not a quota and waiting will not help; use another provider or backend for these chats";
const PI_HINT =
  "Antigravity answers this 429 to pi's default system prompt whatever quota is left, so it is not a quota and waiting will not help; use another provider or backend for these chats";
const OPENCODE_HINT =
  "Antigravity answers this 429 to OpenCode's system prompt whatever quota is left, so it is not a quota and waiting will not help; use another provider or backend for these chats";
const DSH_HINT =
  "Antigravity answers this 429 to DeepSeek Harness's system prompt whatever quota is left, so it is not a quota and waiting will not help; use another provider or backend for these chats";
const RFC_HINT =
  "Antigravity answers this 429 to oh-my-pi's RFC 2119 line whatever quota is left, so it is not a quota and waiting will not help; this prompt has a copy of it worded another way";
const WORKBUDDY_HINT =
  "Antigravity answers this 429 to WorkBuddy's first line whatever quota is left, so it is not a quota and waiting will not help; use another provider or backend for these chats";

/** Explain a bare (system-prompt) 429 rather than a quota error. */
export function hint(system: string): string {
  const text = String(system ?? '');
  if (said(text, 'rfc 2119 keywords: must, required, should, recommended, may, optional.')) {
    return RFC_HINT;
  }
  if (
    said(text, 'you are codex, an agent based on gpt-5') ||
    said(text, 'you are codex, a coding agent based on gpt-5')
  ) {
    return CODEX_HINT;
  }
  if (said(text, 'you are a coding agent running in the codex cli')) {
    return CODEX_CLI_HINT;
  }
  if (
    said(text, 'you are hermes agent') ||
    said(text, 'an intelligent ai assistant created by nous research')
  ) {
    return HERMES_HINT;
  }
  if (said(text, 'you are opencode')) {
    return OPENCODE_HINT;
  }
  if (said(text, 'a coding assistant running inside pi')) {
    return PI_HINT;
  }
  if (
    said(text, 'you are an ai agent powered by deepseek harness') ||
    said(text, 'the browser provides no implicit dom, route, or screenshot context.')
  ) {
    return DSH_HINT;
  }
  if (said(text, 'this conversation is powered by')) {
    return WORKBUDDY_HINT;
  }
  return HINT;
}

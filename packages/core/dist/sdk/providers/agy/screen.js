/**
 * agy TUI screen state (Issue #5807, stage 2).
 *
 * The TUI is driven over a pty, so its output is a byte stream of ANSI
 * escape sequences. {@link AnsiScreen} folds that stream into a small text
 * grid; the pure helpers below identify what agy is doing from the visible
 * screen alone (prompt at rest, busy, sending, approval prompt, ask_question,
 * folder trust dialog, startup notice), mirroring the markers the Magpie
 * community agy-tui plugin relies on (`? for shortcuts` / `esc to cancel` /
 * `Sending to agent...`). Screen state is a hint, never the only truth: the
 * transcript and conversation DB remain authoritative for turn completion
 * (see transport-tui's screen-untrustworthy fallback).
 */
export const AGY_READY = '? for shortcuts';
export const AGY_BUSY = 'esc to cancel';
export const AGY_SENDING = 'Sending to agent...';
const MAX_ROWS = 60;
const MAX_COLS = 240;
const MAX_SCROLLBACK = 400;
/**
 * Minimal ANSI terminal: enough of CSI/OSC/control handling for the agy TUI
 * (cursor movement, erase, CR/LF/BS, scrolling) without a dependency. Rendering
 * attributes and colors are discarded; only characters and their cell
 * positions matter for prompt detection.
 */
export class AnsiScreen {
    rows;
    cols;
    grid = [];
    row = 0;
    col = 0;
    scrollback = [];
    pending = '';
    constructor(rows = MAX_ROWS, cols = MAX_COLS) {
        this.rows = rows;
        this.cols = cols;
        this.reset();
    }
    reset() {
        this.grid = Array.from({ length: this.rows }, () => Array(this.cols).fill(' '));
        this.row = 0;
        this.col = 0;
        this.scrollback = [];
        this.pending = '';
    }
    feed(chunk) {
        let input = this.pending + chunk;
        this.pending = '';
        let index = 0;
        const appendChar = (char) => {
            if (this.col >= this.cols) {
                this.col = 0;
                this.newline();
            }
            this.grid[this.row][this.col] = char;
            this.col += 1;
        };
        while (index < input.length) {
            const char = input[index];
            if (char === '\x1b') {
                const rest = input.slice(index);
                if (rest.length === 1) {
                    this.pending = rest;
                    return;
                }
                const next = rest.charAt(1);
                if (next === '[') {
                    // CSI: final byte in @..~
                    let end = 2;
                    while (end < rest.length &&
                        (rest.charCodeAt(end) < 0x40 || rest.charCodeAt(end) > 0x7e)) {
                        end += 1;
                    }
                    if (end >= rest.length) {
                        // Incomplete sequence; remember a bounded tail for the next chunk.
                        this.pending = rest.length > 256 ? '' : rest;
                        return;
                    }
                    this.applyCsi(rest.slice(2, end), rest[end]);
                    index += end + 1;
                    continue;
                }
                if (next === ']') {
                    // OSC: ends with BEL or ST (ESC \)
                    const bel = rest.indexOf('\x07', 2);
                    const st = rest.indexOf('\x1b\\', 2);
                    const end = bel < 0 ? st : st < 0 ? bel : Math.min(bel, st);
                    if (end < 0) {
                        this.pending = rest.length > 1024 ? '' : rest;
                        return;
                    }
                    index += end + (end === bel ? 1 : 2);
                    continue;
                }
                if (next === '(' || next === ')' || next === '*' || next === '+') {
                    index += 3;
                    continue;
                }
                if (next === 'c') {
                    this.reset();
                    index += 2;
                    continue;
                }
                // Two-byte escape (ESC 7/8/M/D/E etc.): ignore except reverse index.
                if (next === 'M' && this.row > 0) {
                    this.row -= 1;
                }
                index += 2;
                continue;
            }
            if (char === '\r') {
                this.col = 0;
            }
            else if (char === '\n') {
                this.newline();
            }
            else if (char === '\b') {
                this.col = Math.max(0, this.col - 1);
            }
            else if (char === '\t') {
                this.col = Math.min(this.cols - 1, (Math.floor(this.col / 8) + 1) * 8);
            }
            else if (char >= ' ' && char !== '\x7f') {
                appendChar(char);
            }
            index += 1;
        }
        input = '';
    }
    newline() {
        if (this.row >= this.rows - 1) {
            const top = this.grid.shift();
            if (top) {
                this.scrollback.push(top.join('').replace(/\s+$/, ''));
                if (this.scrollback.length > MAX_SCROLLBACK) {
                    this.scrollback.shift();
                }
            }
            this.grid.push(Array(this.cols).fill(' '));
            this.row = this.rows - 1;
        }
        else {
            this.row += 1;
        }
    }
    applyCsi(paramsText, final) {
        const priv = paramsText.startsWith('?');
        const clean = priv ? paramsText.slice(1) : paramsText;
        const parts = clean.split(';').map((part) => (part === '' ? NaN : Number(part)));
        const num = (index, fallback = 1) => {
            const value = parts[index];
            return Number.isFinite(value) ? value : fallback;
        };
        if (priv) {
            return;
        }
        switch (final) {
            case 'H':
            case 'f':
                this.row = Math.min(this.rows - 1, Math.max(0, num(0, 1) - 1));
                this.col = Math.min(this.cols - 1, Math.max(0, num(1, 1) - 1));
                break;
            case 'A':
                this.row = Math.max(0, this.row - num(0));
                break;
            case 'B':
                this.row = Math.min(this.rows - 1, this.row + num(0));
                break;
            case 'C':
                this.col = Math.min(this.cols - 1, this.col + num(0));
                break;
            case 'D':
                this.col = Math.max(0, this.col - num(0));
                break;
            case 'G':
                this.col = Math.min(this.cols - 1, Math.max(0, num(0, 1) - 1));
                break;
            case 'd':
                this.row = Math.min(this.rows - 1, Math.max(0, num(0, 1) - 1));
                break;
            case 'J': {
                const mode = num(0, 0);
                if (mode === 2 || mode === 3) {
                    this.grid = Array.from({ length: this.rows }, () => Array(this.cols).fill(' '));
                }
                else if (mode === 0) {
                    this.clearLineFrom(this.col);
                    for (let r = this.row + 1; r < this.rows; r++) {
                        this.grid[r] = Array(this.cols).fill(' ');
                    }
                }
                else if (mode === 1) {
                    for (let r = 0; r < this.row; r++) {
                        this.grid[r] = Array(this.cols).fill(' ');
                    }
                    this.clearLineTo(this.col);
                }
                break;
            }
            case 'K': {
                const mode = num(0, 0);
                if (mode === 0) {
                    this.clearLineFrom(this.col);
                }
                else if (mode === 1) {
                    this.clearLineTo(this.col);
                }
                else if (mode === 2) {
                    this.grid[this.row] = Array(this.cols).fill(' ');
                }
                break;
            }
            case 'L':
            case 'M': {
                const count = Math.min(num(0), this.rows - this.row);
                for (let i = 0; i < count; i++) {
                    if (final === 'L') {
                        this.grid.splice(this.row, 0, Array(this.cols).fill(' '));
                        this.grid.pop();
                    }
                    else {
                        this.grid.splice(this.row, 1);
                        this.grid.push(Array(this.cols).fill(' '));
                    }
                }
                break;
            }
            default:
                break;
        }
    }
    clearLineFrom(from) {
        const line = this.grid[this.row];
        for (let c = Math.max(0, from); c < this.cols; c++) {
            line[c] = ' ';
        }
    }
    clearLineTo(to) {
        const line = this.grid[this.row];
        for (let c = 0; c <= Math.min(this.cols - 1, to); c++) {
            line[c] = ' ';
        }
    }
    /** Visible text: recent scrollback followed by the current screen, trailing blanks trimmed. */
    snapshot() {
        const lines = [
            ...this.scrollback,
            ...this.grid.map((line) => line.join('').replace(/\s+$/, '')),
        ];
        while (lines.length > 0 && lines[lines.length - 1] === '') {
            lines.pop();
        }
        return lines.join('\n');
    }
    /** Current non-blank screen lines, bottom-most last. */
    tail(count = 12) {
        return this.snapshot()
            .split('\n')
            .filter((line) => line.trim().length > 0)
            .slice(-count);
    }
}
/** Detect agy's numbered tool-approval prompt ("1. Yes ... N. No, deny/cancel"). */
export function askingApproval(screen) {
    return /^[ \t>]*1\.\s+Yes\b[^\n]*\n(?:[^\n]*\n){0,8}?[ \t>]*\d+\.\s+No, (?:deny|cancel)\b/m.test(String(screen ?? ''));
}
/** Which prompt of agy's own the screen stopped at, or '' when none. */
export function promptKind(screen) {
    const text = String(screen ?? '');
    if (text.includes(AGY_READY)) {
        return '';
    }
    if (askingApproval(text)) {
        return 'approval';
    }
    const foot = text
        .split('\n')
        .filter((line) => line.trim())
        .slice(-4);
    if (/^[ \t]*Question \d+\/\d+:/m.test(text) &&
        foot.some((line) => /esc (?:Skip|Back)/.test(line))) {
        return 'question';
    }
    if (/Do you trust the contents of this project\?/.test(text) &&
        foot.some((line) => /^[ \t>]*(?:Yes, I trust this folder|No, exit)\b/.test(line))) {
        return 'trust';
    }
    if (!text.includes(AGY_BUSY)) {
        return '';
    }
    if (foot.some((line) => /^\s*↑\/↓ Navigate · /.test(line) && !line.includes('tab Complete'))) {
        return 'choice';
    }
    return '';
}
/** Startup announcement overlay that hides READY until Esc dismisses it. */
export function startupNotice(screen) {
    const text = String(screen ?? '');
    if (text.includes(AGY_READY) || text.includes(AGY_BUSY)) {
        return false;
    }
    return /Auto is now the default agent mode/i.test(text);
}
/**
 * Choices agy draws below the last line matching `from`, down to its
 * "↑/↓ Navigate" hint. Each entry carries its number when it has one and
 * whether it is the picked one ("> ").
 */
export function choicesOf(screen, from, inclusive = false) {
    const lines = String(screen ?? '').split('\n');
    let at = -1;
    for (let index = lines.length - 1; index >= 0; index--) {
        if (from.test(lines[index])) {
            at = index;
            break;
        }
    }
    if (at < 0) {
        return [];
    }
    const out = [];
    for (const line of lines.slice(inclusive ? at : at + 1)) {
        if (/↑\/↓ Navigate|^\s*enter (?:Submit|Confirm)/.test(line) ||
            line.includes(AGY_BUSY) ||
            line.includes(AGY_READY)) {
            break;
        }
        const match = /^[ \t]*(>)?[ \t]*(?:(\d+)\.\s+)?(\S.*?)\s*$/.exec(line);
        if (match) {
            out.push({
                n: match[2] ? Number(match[2]) : null,
                text: match[3],
                picked: Boolean(match[1]),
            });
        }
    }
    return out;
}
/** Parse approval choices and subject text from an approval screen. */
export function approvalPromptOf(screen) {
    const text = String(screen ?? '');
    if (!askingApproval(text)) {
        return null;
    }
    const lines = text.split('\n');
    let start = -1;
    for (let index = lines.length - 1; index >= 0; index--) {
        if (/^[ \t>]*1\.\s+Yes\b/.test(lines[index])) {
            start = index;
            break;
        }
    }
    if (start < 0) {
        return null;
    }
    const choices = [];
    for (const line of lines.slice(start)) {
        const match = /^[ \t]*(>)?[ \t]*(\d+)\.\s+(\S.*?)\s*$/.exec(line);
        if (!match) {
            if (line.trim()) {
                break;
            }
            continue;
        }
        choices.push({ n: Number(match[2]), text: match[3], picked: Boolean(match[1]) });
    }
    const above = lines
        .slice(Math.max(0, start - 6), start)
        .map((line) => line.trim())
        .filter((line) => line && !line.startsWith('?'));
    const subject = above[above.length - 1] ?? 'agy asks to run one of its own tools';
    return { choices, subject };
}
/** Parse what an ask_question prompt shows on screen. */
export function questionsFromScreen(screen) {
    const text = String(screen ?? '');
    const shown = /^[ \t]*Question (\d+)\/\d+:\s*(.*)$/m.exec(text);
    const asked = text
        .split('\n')
        .map((line) => /^\? (.+)$/.exec(line.trim())?.[1])
        .filter((question) => Boolean(question && question !== 'for shortcuts'));
    const options = choicesOf(text, /^[ \t]*Question \d+\/\d+:/)
        .filter((choice) => choice.n !== null && !/^Write-in/.test(choice.text))
        .map((choice) => choice.text);
    if (!asked.length && shown) {
        asked.push(shown[2]);
    }
    return asked.map((question, index) => ({
        question,
        options: shown && Number(shown[1]) === index + 1 ? options : [],
    }));
}
/** Full screen analysis used by the TUI transport. */
export function analyzeScreen(screen) {
    const text = String(screen ?? '');
    const kind = promptKind(text);
    const ready = text.includes(AGY_READY);
    const busy = text.includes(AGY_BUSY);
    return {
        text,
        ready,
        busy,
        sending: text.includes(AGY_SENDING),
        promptKind: kind,
        approval: kind === 'approval' ? approvalPromptOf(text) : null,
        questions: kind === 'question' ? questionsFromScreen(text) : [],
        startupNotice: startupNotice(text),
        trustDialog: kind === 'trust',
    };
}
/** True when agy is at rest at its own prompt and asking nothing. */
export function isScreenAtRest(state) {
    return state.ready && !state.busy && !state.sending && state.promptKind === '';
}
/** Key hit that answers an approval prompt: allow picks the first Yes choice. */
export function approvalKey(prompt, allow) {
    if (allow) {
        const yes = prompt.choices.find((choice) => /^Yes\b/i.test(choice.text));
        return `${yes?.n ?? prompt.choices[0]?.n ?? 1}`;
    }
    const no = prompt.choices.find((choice) => /^No,\s*(?:deny|cancel)/i.test(choice.text)) ??
        prompt.choices.find((choice) => /^No\b/i.test(choice.text));
    return `${no?.n ?? prompt.choices[prompt.choices.length - 1]?.n ?? prompt.choices.length}`;
}

/**
 * Codex browser-tool completion control (#5796).
 *
 * Codex's browser tool closes an activity with a standalone directive in the
 * agent message stream — `::browser-complete{title="Checked sample page"}`.
 * It is a control for the browser UI that renders the activity, never prose:
 * adapted as public commentary it was relayed verbatim to chat as an
 * unreadable control string. The app-server adapter consumes it instead of
 * publishing it as progress; the browser UI keeps its own handling of the
 * directive on the Codex side. Text that merely quotes, shows or discusses
 * the format is not a standalone directive and passes through untouched.
 */

/** Whole-message directive: `::browser-complete{…}` with its attributes on a
 * single line, no nested braces, nothing before or after it (surrounding
 * whitespace ignored). `[^{}]` never crosses a line, so a quoted example
 * inside a longer message — or a marker followed by prose — never matches. */
const STANDALONE_BROWSER_COMPLETE_RE = /^::browser-complete\{[^{}]*\}$/;

/** True when `text` is exactly one browser completion directive. */
export function isStandaloneBrowserControlMarker(text: string): boolean {
  return STANDALONE_BROWSER_COMPLETE_RE.test(text.trim());
}

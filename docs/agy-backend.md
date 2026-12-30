# Antigravity CLI (`agy`) backend

Issue [#5807](https://github.com/hs3180/disclaude/issues/5807) adds **Antigravity CLI** (`agy`,
Google Antigravity) as a sixth agent backend beside `claude`, `pi`, `codex`, `dsh` and `miniswe`.

```yaml
agents:
  antigravity:
    backend: agy
    llm: daily            # any bound llm entry; agy never sends its credential to Google
    model: gemini-3-pro   # optional; must be listed by `agy models` when set
    agy:
      transport: auto     # auto (pty TUI; headless fallback) | tui | headless
      mode: auto          # auto = agy's own tools enabled (policy a); default
      approvalPolicy: ask # ask (Feishu card) | allow | deny
      timeoutMs: 900000
      idleTimeoutMs: 240000
      turnStallMs: 10000
      spareCount: 0       # 0..3 pre-started TUI spares (default 0: no idle background spares)
      spareTtlMs: 600000
      keepConversationMs: 86400000
      maxConversations: 32
      mcpTools: true
      seedOversizedReplay: false # opt-in: write >180 KB replay history into agy's SQLite store
      # binary: /absolute/path/to/agy
      # home: /absolute/path/to/isolated-agy-home
```

Antigravity is a **Google account login**, not an API key: auth and quota live in an isolated
per-account HOME owned by disclaude, completely independent of `llms.*.api` credentials. The
bound `llm` only supplies the model string (or set `agents.<name>.model`); agy ignores
`apiKey`/base URL and Google never sees them.

## Why two transports

The primary transport mirrors Magpie's community `agy-tui` plugin and drives the **real local
`agy` interactive TUI** through a pty:

- prompt text and attachment paths are pasted into agy's prompt box (bracketed paste; at most
  20 attachment paths per paste), then Enter is pressed;
- replies stream incrementally from agy's conversation SQLite store
  (`~/.gemini/antigravity-cli/conversations/<id>.db`) and the final answer is read from
  `<home>/.gemini/antigravity-cli/brain/<id>/.system_generated/logs/transcript_full.jsonl`
  (the transcript's last row must be a `PLANNER_RESPONSE` marked `DONE` with text and no tool
  calls);
- Google sees native agy traffic because the actual agy client talks to its backend.

With `transport: auto` (default) the TUI is used when a pty is available and the platform is
not Windows. Otherwise disclaude falls back to the **headless transport**
(`agy --input-format stream-json --output-format stream-json`, NDJSON events
`init → step_update* → result`). `transport: tui` makes a missing pty an explicit error;
`transport: headless` forces the fallback. Headless has no host-tool MCP bridge and no approval
cards; non-SUCCESS result statuses are mapped to the same failures (429 quota with reset time,
401 auth, 400 invalid model/prompt, 499 cancelled/interrupted, 504 timeout, 5xx).

## Install, sign-in and diagnostics

agy is not an npm package. `disclaude harness install agy` installs a private, verified copy
from Google's release manifest:

- downloads the platform tarball named by the manifest, checks its **sha512**, extracts the
  `antigravity` binary into disclaude's managed harness directory and atomically replaces it;
- sets `AGY_CLI_DISABLE_AUTO_UPDATE=true` for every child so that managed copy is what runs;
- no global PATH modification is required (the managed copy is resolved before `agy` on PATH).

```bash
disclaude harness install agy
disclaude harness login agy     # prints the Google sign-in link, then accepts the pasted code
disclaude harness list          # install state of every harness, agy included
disclaude harness doctor agy    # version, login state, models and usage
```

`disclaude harness login agy` runs `agy acp --login` inside the isolated HOME and prompts for
the code shown by the sign-in page; the code travels over stdin and is never logged or placed
in argv. The token is stored file-backed at
`<home>/.gemini/antigravity-cli/antigravity-oauth-token`; disclaude only checks that the file
exists and never reads its contents. `disclaude harness` never reads or writes API keys,
bound-LLM credentials, or another product's login session.

Isolated HOME resolution: `agents.<name>.agy.home` → `DISCLAUDE_AGY_HOME` →
`$XDG_STATE_HOME/disclaude/agy/home` (default `~/.local/state/disclaude/agy/home`). Children
run with `HOME`/`USERPROFILE` set to that home, `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`, a
synthetic `SSH_CONNECTION` (agy only writes a file token for ssh/headless sessions),
`TERM=xterm-256color`, auto-update disabled, and credential-shaped host variables stripped.

Minimum versions: agy ≥ **1.5.19** to run at all; `--conversation` continuation needs ≥
**1.5.20**; `agy usage --output-format json` needs ≥ **1.5.22** (the manifest pin). Doctor
reports the installed version, login state, model list and usage windows when available.

## Tool policy (a)

agy's own tools stay enabled (`--mode auto`, the default). disclaude's host/channel tools are
exposed to agy through a stdio **MCP server named `tools`**, so agy sees them as
`mcp_tools_<name>`; the provider strips that prefix on the way back to disclaude and restores
the raw arguments from the transcript where agy drops metadata keys. A session settings file
trusts the run's workspace and allows `mcp(tools/*)`; `mode: default` disables agy's own tools,
and `mcpTools: false` withholds the host tools.

Policy (a) interaction rules:

- **Approval prompts** (agy asking to run one of its own tools) become **Feishu cards** answered
  by disclaude. A declined approval is recorded and noted in the reply; if there is no
  interactive input surface the turn fails closed or follows `approvalPolicy` — it never
  silently approves and never waits forever (card timeout → 504).
- **`ask_question`** turns become Feishu cards; answers are matched to screen options (number,
  label, or write-in) and typed into agy.
- **Workspace trust** prompts ("Do you trust the contents of this project?") become a card
  unless `approvalPolicy` already decides.
- PreToolUse hooks / `permissions.deny` remain as a fallback for the scope `--mode auto`
  does not cover and for `mcp_tools_*` calls.

In headless mode there is no bridge/card surface; agy's own tools still work and host tools
are not offered.

## Input handling

- **Slash-command defusal**: slash commands (`/help`, `/model`, …) are defused with a U+2060
  word joiner so agy types them as message text instead of running its own CLI commands; user
  prose is otherwise passed faithfully without anti-detection rewriting.
- **Attachments**: image blocks are written to a private temp directory (`0700`/`0600`) and
  their paths are pasted so agy attaches them as native media; temp files are removed when the
  turn ends.
- **192 KB limit**: agy refuses a message above 192 KB. Prompts are split into ≤180 KB chunks
  for pasting; anything that still cannot fit fails as `413 request_too_large`. When
  `seedOversizedReplay: true` is explicitly enabled, a fresh replay whose prior conversation
  pushes it above 180 KB is written into agy's own conversation SQLite store as steps
  (user/model) and resumed with `--conversation`, so only the newest message is typed (disabled
  by default so disclaude does not mutate agy's internal SQLite store).

## Conversations, continuation and replay

Each `sessionKey` has a record in `<home>/.disclaude-agy-sessions.json`: agy conversation id,
workspace, last step, transcript line count, last reply hash, model and cumulative usage
baseline. On each turn the provider decides:

- **continue** when the record is fresh (default 24 h), matches the workspace and model, its
  conversation store and transcript still exist, the transcript has not become shorter than the
  recorded cursor, and the previous reply hash matches. The turn runs with
  `--conversation <id>` and receives only the newest message.
- **replay** otherwise (`no-record`, `expired`, `workspace-mismatch`, `model-mismatch`,
  `conversation-missing`, `transcript-missing`, `transcript-shorter`, `reply-mismatch`): a fresh
  conversation receives the replayed chat transcript and `continuationContext` (instructions
  that apply only to a fresh native conversation) prepended to the newest message.

Retention: records expire after `keepConversationMs` (default 24 h) and the store keeps at most
`maxConversations` (default 32) recent conversations. `forgetSession(sessionKey)` drops a record
(e.g. `/reset`).

Conversation helpers exported for snapshot/branch/fork workflows:

- `snapshotSession(key, label?)` — consistent copy of the SQLite store (and transcript) under
  `.disclaude-snapshots/`;
- `branchSession(key, {transcriptLines?, newId?})` — copy the conversation under a new id for
  `--conversation`;
- `forkSession(key, options?)` — branch at the current end.

## Turn lifecycle and failure mapping

- **Screen state machine**: a trusted screen distinguishes `? for shortcuts` (ready),
  `esc to cancel` (busy) and `Sending to agent...` (steering) so the transport knows when agy
  is ready, when a paste was taken, and when a turn is running. The transcript is authoritative
  for turn end. When the screen cannot be trusted (stuck busy indicator), a DONE transcript is
  accepted after `turnStallMs` (default 10 s) — the screen-untrusted fallback.
- **Cancel**: `Esc`/cancel aborts the turn; the provider emits a terminal `result` with
  `terminatedReason: "interrupted"`.
- **Timeouts**: per-turn `timeoutMs` (15 min default), stream idle `idleTimeoutMs` (4 min), and
  the screen-untrusted `turnStallMs` map to a 504 `timeout_error` detail.
- **Quota / 429**: agy notices and headless quota details become a terminal `result` with
  `terminatedReason: "turn_failed"` and a `terminationDetail` naming the reason and recovery
  time (`resets at …`, `in …`, or Retry-After) so the Feishu card shows a red failure with
  reason and recovery time. `QUOTA_EXHAUSTED`, `RESOURCE_EXHAUSTED`,
  `MODEL_CAPACITY_EXHAUSTED`, "quota/usage limit reached", credits exhausted and upstream
  retry exhaustion are classified this way.
- **Model validation**: `agy models` is probed once per binary+home (cached) and an explicitly
  configured model is checked before launch; an unavailable model fails fast with the available
  list (400 `invalid_request_error`) and no agy process starts.
- **Spare TUI instances**: disabled by default (`spareCount: 0`) so no idle background agy
  processes spin up or churn on a timer; active conversations still reuse their live TUI
  across turns within `spareTtlMs` (default 10 min). Set `spareCount: 1..3` to opt into
  pre-starting fresh TUI spares.
- **Streaming**: internal thinking stays private (it still refreshes activity/idle timers,
  matching the other harnesses); only new user-facing narration text preceding a tool call is
  emitted once as `commentary`. Tool calls/results are emitted as
  `tool_use`/`tool_progress`/`tool_result` messages (visible to the debug group) and not
  posted as chat text; the final answer is emitted once and followed by a `result` carrying
  the session id and the cumulative usage **delta** (agy counters are cumulative per
  conversation).

## Configuration reference

`agents.<name>.agy` keys (validated by `resolved-agents`):

| Key | Default | Meaning |
|---|---|---|
| `binary` | managed copy, then `agy`, then `antigravity` on PATH | Executable name or absolute path |
| `home` | `DISCLAUDE_AGY_HOME` or `~/.local/state/disclaude/agy/home` | Isolated per-account HOME |
| `transport` | `auto` | `auto` \| `tui` \| `headless` |
| `mode` | `auto` | agy agent mode: `auto` (own tools on) \| `default` |
| `timeoutMs` | `900000` | Per-turn wall-clock timeout |
| `idleTimeoutMs` | `240000` | Silent-turn idle timeout |
| `turnStallMs` | `10000` | DONE transcript wait under an untrusted screen |
| `approvalPolicy` | `ask` | `ask` \| `allow` \| `deny` |
| `spareCount` | `0` | Pre-started idle TUI spares, 0..3 (default 0: opt-in) |
| `spareTtlMs` | `600000` | Spare idle lifetime |
| `maxParked` | — | Max parked conversations kept for continuation |
| `keepConversationMs` | `86400000` | Session record retention |
| `maxConversations` | `32` | Conversations retained in the store |
| `mcpTools` | `true` | Offer disclaude host tools via the `tools` MCP server |
| `seedOversizedReplay` | `false` | Opt-in: seed >180 KB replay history directly into agy's SQLite store |

## Verification status (honest)

No real `agy` binary exists on the development/deployment host, so pty/TUI screen fidelity,
Google-side behavior and the SQLite seed layout are implemented from the issue research and
Magpie's `agy-tui` plugin but are **not verified against a live agy runtime here**. What is
covered by automated tests: the screen state machine and transcript fixtures (including the
screen-untrusted fallback), continuation/replay decisions, cloak/U+2060 rewrite, cumulative
usage differences, prompt chunking/seeding, headless NDJSON (`init → step_update* → result` and
non-SUCCESS statuses), harness install verification/login/doctor probes with fake executables
and runners, and config validation. Live smoke with a signed-in agy is the remaining
acceptance step:

```bash
disclaude harness install agy
disclaude harness login agy
disclaude harness doctor agy
```

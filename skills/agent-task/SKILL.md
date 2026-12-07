---
name: agent-task
description: Run a clearly-scoped subtask in a separate working directory as a standalone child agent, without enabling the Goal loop or task board. Use when the current work needs an independent, isolated execution whose result you will read back (wait or poll), or when you must stop one such task. Not for ordinary replies, message delivery (channel skill) or scheduled work (schedule skill).
---

# Standalone agent tasks

`disclaude channel agent_task_*` submits a subtask to the running service, which starts it as a child agent in its own native session under the **current chat's active verified human turn** (Issue #5549). The child runs in a working directory you name relative to the chat's Project; two starts in different directories run in different native sessions. Nothing here needs the Goal loop or task board.

Read `disclaude channel agent_task_start --help` (and the `--help` of `agent_task_result` / `agent_task_stop`) for the exact flags, and inspect `--dry-run` before a first real start. The CLI returns one JSON result on stdout; verify `task` in it rather than assuming the call succeeded.

## Start

```
disclaude channel agent_task_start --chat <id> --dir packages/service --operation-id 'subtask:<origin message id>' --task 'Summarize the failing tests in this directory and write notes.md'
```

- `--chat` selects which chat's active turn the task runs under. **Identity is supplied by the service**: actor, source message and thread come from its own record of that turn, so there is no `--actor`/`--source` flag and the CLI rejects them. A forged identity sent directly to the REST route is refused by the service as well.
- `--task` is the complete, self-contained instruction. Long text: `--task-file <path>` or stdin.
- `--dir` is relative to the chat's Project directory. Absolute, out-of-Project, missing or outward-symlinked directories are rejected; the service never falls back to a shared workspace.
- `--operation-id` is a stable retry key. Derive it from the originating request (for example `subtask:<message id>`), so a retried or duplicated call with the same key does not start a second run. Do not invent a fresh key to "retry" a call whose outcome is uncertain — read the result first.
- The result is `{ ok: true, task: { id, state: "running" } }`. **Acceptance is not completion.** Later edits to the original request, the chat's Project or default selections do not change the started task's directory or content.

## Read the result

```
disclaude channel agent_task_result --chat <id> --id <task-id> --wait 120
```

`--wait <seconds>` holds the request until the child's native turn settles or the wait elapses (the service clamps it to one hour). Without `--wait` you get the current state immediately.

- `task.state == "running"`: not finished — the child's native turn (or a background continuation) has not settled. A queued acceptance or a finished parent turn never counts as completion. Poll again, or wait.
- `task.state == "settled"`: `task.outcome` is `succeeded`, `failed` or `stopped`; `task.text` is the final text, `task.truncated` tells whether it was cut, `task.error` describes a failure. Treat `failed` and `stopped` as no usable result.

## Stop one task

```
disclaude channel agent_task_stop --chat <id> --id <task-id>
```

Stops only the named task; other tasks keep running. `task.stopped == false` means it had already settled. When the service shuts down it refuses new tasks and closes the ones it owns; a call that fails with `closing` or a connection error means exactly that, not a completed task.

## Boundaries

- Requires the service to run with `--api-token` (managed agents inherit `DISCLAUDE_API_TOKEN`); without it the routes answer 503.
- Use the chat ID from the current request context; do not target another chat's turn.
- Do not print credentials, do not treat a permission or service-unavailable error as success, and do not start a task whose instruction you would not be allowed to carry out yourself.

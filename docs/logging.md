# Logging

Disclaude emits structured Pino JSON to stdout/stderr. Docker collectors can
read `docker compose logs`; host collectors can consume the service output or
the optional application log file. Disclaude does not send logs directly to an
Elasticsearch or other storage backend.

> The Compose commands here require a full source checkout. Prebuilt release
> packages omit Compose files; see the
> [Docker Compose deployment guide](docker-compose-deployment.md).

## File logging and rotation

| Setting | Behavior |
| --- | --- |
| `LOG_TO_FILE=true` | Write `disclaude-combined.log` under `LOG_DIR`. |
| `LOG_TO_FILE=tee` | Write the file and mirror output to stdout/stderr. |
| `LOG_MIRROR_STDOUT=true` | Mirror file output to stdout/stderr. |
| `LOG_ROTATE` / `logging.rotate` | Enable application-managed file rotation. |
| `LOG_ROTATE_SIZE` | Rotate at this size; default `50m`. |
| `LOG_ROTATE_LIMIT` | Total active plus rotated files to keep; default `3`. Only applies to rotated files older than `LOG_ROTATE_KEEP_DAYS`. |
| `LOG_ROTATE_KEEP_DAYS` | Time floor: rotated files younger than this many days are never removed for the count; default `2`, `0` = plain count rule (Issue #5802). |
| `LOG_ROTATE_FREQUENCY` | Optional `daily` or `hourly` rotation. |

Retention runs at startup and after every rotation, so the previous calendar
day's log survives until the next review even when the log rolls fast. Under
heavy volume the disk bound is therefore `max(LOG_ROTATE_LIMIT × LOG_ROTATE_SIZE,
LOG_ROTATE_KEEP_DAYS × daily volume)`; lower `LOG_ROTATE_KEEP_DAYS` if disk matters
more than that window.

The Docker Compose service enables application rotation and stdout mirroring by
default. Its application log volume and Docker's stdout log driver are separate
outputs with separate retention settings. If an external collector is used,
choose stdout or the file output and configure that collector outside
Disclaude.

Use the application's rotation as the owner of its file log; do not deploy a
separate cleanup service to compensate for unbounded application logs. Avoid
running a second host rotation rule on the same file. To inspect recent
container output:

```sh
docker compose logs --tail=50 service
```

For macOS launchd logs, use `npm run --prefix "$(npm root -g)/disclaude" launchd:logs`.

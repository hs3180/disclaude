#!/bin/sh
# Preserve Python stdin and avoid PATH changes selecting the uncoordinated CLI.
set -eu
# #5601: on failure print the same-source diagnosis that backs
# `disclaude browser status --json`, plus one recovery line.
report_diagnosis() {
  if command -v disclaude >/dev/null 2>&1; then
    disclaude browser status --json </dev/null >&2 2>/dev/null || true
  fi
  echo 'Recovery: start or restart the Disclaude service with the Chromium CDP endpoint configured; disclaude browser status --json reports the endpoint, its source and the failure cause.' >&2
}
case "${DISCLAUDE_BROWSER_RUNTIME:-}" in
  /*) browser_launcher="${DISCLAUDE_BROWSER_RUNTIME%/*}/bin/browser-use" ;;
  *)
    echo 'Browser runtime is unavailable: start Disclaude with the deployed Chromium CDP configured.' >&2
    report_diagnosis
    exit 1
    ;;
esac
if [ ! -x "$browser_launcher" ]; then
  # #5805: a tmp cleaner can remove this shim while the service stays live.
  # `disclaude browser status` re-publishes it once the owner is verified
  # (never reading stdin); proceed when it did, otherwise report one
  # consistent diagnosis instead of "missing" followed by "available".
  diagnosis=''
  if command -v disclaude >/dev/null 2>&1; then
    diagnosis=$(disclaude browser status --json </dev/null 2>/dev/null) || true
  fi
  if [ -x "$browser_launcher" ]; then
    echo "Browser launcher re-published at $browser_launcher" >&2
    exec "$browser_launcher" "$@"
  fi
  echo "Coordinated browser launcher is missing and was not re-published: $browser_launcher" >&2
  if [ -n "$diagnosis" ]; then echo "$diagnosis" >&2; fi
  echo 'Recovery: restart the Disclaude service to re-publish the launcher; disclaude browser status --json reports whether the owning service is live.' >&2
  exit 1
fi
exec "$browser_launcher" "$@"

#!/usr/bin/env bash
set -Eeuo pipefail

# The MCP server can run in a sandbox that cannot write $XDG_RUNTIME_DIR.
# Give each launch a private directory for status and default session data.
# If that fails, keep the backend defaults instead of blocking app startup.
if [ -z "${CODEX_RECORD_REPLAY_STATUS_PATH:-}" ]; then
    # Every launch creates a directory, including one that only hands a link to
    # the running app. Each records its launcher, whose PID becomes the app's.
    # Remove this user's directory only when that process has exited and nothing
    # was recorded. Removing a live app's directory would let another user claim
    # its name in /tmp, so an unmarked directory is always left alone.
    for stale in /tmp/codex-record-replay-????????; do
        [ -d "$stale" ] && [ ! -L "$stale" ] && [ -O "$stale" ] || continue
        [ "$(ls -A "$stale" 2>/dev/null)" = .launcher-pid ] || continue
        owner="$(cat "$stale/.launcher-pid" 2>/dev/null)" || continue
        [[ "$owner" =~ ^[1-9][0-9]*$ ]] && [ ! -e "/proc/$owner" ] || continue
        rm -f -- "$stale/.launcher-pid" && rmdir -- "$stale" 2>/dev/null || true
    done
    if runtime_dir="$(mktemp -d /tmp/codex-record-replay-XXXXXXXX)"; then
        if [ -n "${CODEX_LINUX_LAUNCHER_PID:-}" ]; then
            printf '%s\n' "$CODEX_LINUX_LAUNCHER_PID" >"$runtime_dir/.launcher-pid" || true
        fi
        printf 'env CODEX_RECORD_REPLAY_STATUS_PATH=%s/status.json\n' "$runtime_dir"
    fi
fi

#!/usr/bin/env bash
set -Eeuo pipefail

# The app and its MCP servers must use one Skysight runtime directory, and the
# MCP sandbox may not be able to write $XDG_RUNTIME_DIR. The directory is the
# same for every launch, because a capture daemon can outlive the app and the
# next launch must still find it. A directory that is not private to this user
# is refused, which keeps the backend default without blocking app startup.
if [ -z "${CODEX_SKYSIGHT_RUNTIME_DIR:-}" ]; then
    runtime_dir="/tmp/codex-skysight-$(id -u)"
    mkdir -m 0700 "$runtime_dir" 2>/dev/null || true
    if [ -d "$runtime_dir" ] && [ ! -L "$runtime_dir" ] && [ -O "$runtime_dir" ] &&
        [ "$(stat -c %a "$runtime_dir")" = 700 ]; then
        printf 'env CODEX_SKYSIGHT_RUNTIME_DIR=%s\n' "$runtime_dir"
    fi
fi

#!/usr/bin/env bash
set -Eeuo pipefail
feature_dir="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)"
cat "$feature_dir/codex-0.180.0-alpha.5.1.patch" \
    "$feature_dir/../project-codex-skills-only/codex-0.180.0-alpha.5.1.patch" |
    sha256sum | awk '{print $1}'

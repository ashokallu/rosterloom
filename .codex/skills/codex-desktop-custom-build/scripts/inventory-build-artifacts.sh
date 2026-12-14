#!/usr/bin/env bash
set -Eeuo pipefail

skill_root="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd -P)"
repo="${CODEX_DESKTOP_CUSTOM_REPO:-$(CDPATH= cd -- "$skill_root/../../.." && pwd -P)}"
if [ ! -d "$repo" ] ||
    [ "$(git -C "$repo" rev-parse --is-inside-work-tree 2>/dev/null || true)" != "true" ]; then
    printf 'Canonical repository unavailable: %s\n' "$repo" >&2
    exit 2
fi
repo="$(realpath "$repo")"

rollback='null'
rollback_exists='null'
if command -v rosterloom-update-manager >/dev/null 2>&1; then
    if status="$(rosterloom-update-manager status --json 2>/dev/null)" &&
        jq -e . >/dev/null 2>&1 <<<"$status"; then
        rollback="$(jq -c '.artifact_paths.rollback_package_path // null' <<<"$status")"
    fi
fi
if [ "$rollback" != 'null' ]; then
    rollback_path="$(jq -r . <<<"$rollback")"
    if [ -f "$rollback_path" ]; then
        rollback_exists='true'
    else
        rollback_exists='false'
    fi
fi

artifact_lines=''
external_lines=''
declare -A seen_artifact_paths=()
append_artifact() {
    local path="$1"
    local kind="$2"
    local resolved relative size tracked open_fds cwd_pids mounts
    [ -e "$path" ] || return 0
    resolved="$(realpath -m "$path")"
    case "$resolved" in
        "$repo"/*) ;;
        *) printf 'Refusing artifact outside repository: %s\n' "$resolved" >&2; exit 1 ;;
    esac
    if [ "${seen_artifact_paths[$resolved]:-0}" = "1" ]; then
        return 0
    fi
    seen_artifact_paths[$resolved]=1
    relative="${resolved#"$repo"/}"
    size="$(du -sb "$resolved" 2>/dev/null | awk '{print $1}')"
    tracked="$(git -C "$repo" ls-files "$relative" "$relative/**" | wc -l | tr -d ' ')"
    open_fds="$(
        { find /proc/[0-9]*/fd \( -lname "$resolved" -o -lname "$resolved/*" \) 2>/dev/null || true; } |
            wc -l | tr -d ' '
    )"
    cwd_pids="$(
        for cwd in /proc/[0-9]*/cwd; do
            [ -e "$cwd" ] || continue
            target="$(readlink -f "$cwd" 2>/dev/null || true)"
            case "$target" in "$resolved"|"$resolved"/*)
                pid="${cwd#/proc/}"; printf '%s\n' "${pid%/cwd}" ;;
            esac
        done | sort -n | jq -Rsc 'split("\n") | map(select(length > 0) | tonumber)'
    )"
    mounts="$(findmnt -rn -o TARGET 2>/dev/null |
        awk -v root="$resolved" '$0 == root || index($0, root "/") == 1 {count++} END {print count+0}')"
    artifact_lines+="$(jq -cn --arg path "$resolved" --arg kind "$kind" --argjson size "$size" --argjson tracked "$tracked" --argjson open_fds "$open_fds" --argjson cwd_pids "$cwd_pids" --argjson mounts "$mounts" '{path:$path,kind:$kind,size_bytes:$size,tracked_entries:$tracked,
          open_fd_count:$open_fds,cwd_pids:$cwd_pids,mount_count:$mounts}')"$'\n'
}

append_external_artifact() {
    local artifact="$1"
    local kind="$2"
    local resolved size owner_uid current_uid writable
    [ -e "$artifact" ] || return 0
    resolved="$(realpath -m "$artifact")"
    size="$(du -sb "$resolved" 2>/dev/null | awk '{print $1}')"
    owner_uid="$(stat -c '%u' "$resolved")"
    current_uid="$(id -u)"
    if [ -w "$resolved" ]; then writable='true'; else writable='false'; fi
    external_lines+="$(jq -cn --arg path "$resolved" --arg kind "$kind" \
        --argjson size "$size" --argjson owner_uid "$owner_uid" \
        --argjson current_uid "$current_uid" --argjson writable "$writable" \
        '{path:$path,kind:$kind,size_bytes:$size,owner_uid:$owner_uid,
          current_uid:$current_uid,writable_by_current_user:$writable,
          evidence_only:true}')"$'\n'
}

for relative in codex-app codex-app-next dist dist-next target; do
    append_artifact "$repo/$relative" "$relative"
done
while IFS= read -r backup; do
    append_artifact "$backup" "codex-app-backup"
done < <(find "$repo" -maxdepth 1 -type d \( -name 'codex-app.backup-*' -o -name 'codex-app-next.backup-*' \) -print)

while IFS= read -r candidate; do
    append_artifact "$candidate" "generated-app-candidate"
done < <(
    find "$repo" -mindepth 1 -maxdepth 1 -type d \
        \( -name 'codex-app-candidate-*' -o -name 'codex-app-clean-*' \
        -o -name '.codex-app*.candidate-*' \) -print
)

for package_root in "$repo/dist/deb-root" "$repo/dist-next/deb-root"; do
    append_artifact "$package_root" "package-root"
done

for output_root in "$repo/dist" "$repo/dist-next"; do
    [ -d "$output_root" ] || continue
    while IFS= read -r package_output; do
        append_artifact "$package_output" "package-output"
    done < <(find "$output_root" -mindepth 1 -maxdepth 1 -type f \
        \( -name 'rosterloom_*_*.deb' -o -name 'codex-desktop_*_*.deb' \) -print)
done

while IFS= read -r nested_target; do
    append_artifact "$nested_target" "nested-cargo-target"
done < <(
    find "$repo" -mindepth 2 -maxdepth 8 \
        \( -path "$repo/.git" -o -path "$repo/codex-app*" -o -path "$repo/dist*" \) -prune -o \
        -type d -name target -print -prune
)

for selected in \
    "${CODEX_DESKTOP_CANDIDATE_PATH:-}" \
    "${CODEX_DESKTOP_CLEAN_APP_PATH:-}" \
    "${CODEX_DESKTOP_REPORT_DIR:-}" \
    "${CODEX_DESKTOP_PACKAGE_ROOT:-}" \
    "${CODEX_DESKTOP_PACKAGE_OUTPUT:-}"; do
    [ -n "$selected" ] || continue
    append_artifact "$selected" "selected-generated-path"
done

ci_cache="${XDG_CACHE_HOME:-${HOME}/.cache}/codex-desktop-linux-ci"
append_external_artifact "$ci_cache" "cross-distro-ci-cache"

jq -n --arg checked_at "$(date --iso-8601=seconds)" --arg repository "$repo" --arg branch "$(git -C "$repo" branch --show-current)" --argjson clean "$([ -z "$(git -C "$repo" status --porcelain=v1)" ] && echo true || echo false)" --argjson state_referenced_rollback "$rollback" --argjson state_referenced_rollback_exists "$rollback_exists" --argjson artifacts "$(jq -sc '.' <<<"$artifact_lines")" --argjson external_artifacts "$(jq -sc '.' <<<"$external_lines")" '{
      schema_version:1,
      checked_at:$checked_at,
      repository:$repository,
      branch:$branch,
      repository_clean:$clean,
      state_referenced_rollback:$state_referenced_rollback,
      state_referenced_rollback_exists:$state_referenced_rollback_exists,
      artifacts:$artifacts,
      external_artifacts:$external_artifacts,
      destructive_action_performed:false
    }'

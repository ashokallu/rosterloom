#!/bin/bash
set -Eeuo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HELPER="$SCRIPT_DIR/lib/runtime-handover.py"

usage() {
    cat <<'HELP'
Usage: scripts/run-generated-runtime-handover.sh \
  --old-app <running-app-dir> \
  --candidate-app <generated-app-dir> \
  --fallback-app <installed-app-dir>

Usage: scripts/run-generated-runtime-handover.sh \
  --mode installed-restart \
  --installed-app <installed-app-dir>

Prepares one private operation and starts a restartable transient user
supervisor that waits for its pidfd-bound READY generation.  In the generated
mode the command then atomically commits the handover and returns after
COMMIT; inspect the reported state file for the terminal candidate_verified,
rollback_verified, or failure state.  In the installed-restart mode it stops
before the commit and returns an uncommitted result instead.
Cold-start and cooperative-stop verification each have a 60-second budget.
Post-COMMIT terminal failures request a persistent critical notification and
an error sound because no app window may remain available to report them.

The generated mode moves a generated candidate app onto an installed app and
keeps the installed app as the rollback target.  The installed-restart mode
restarts one already installed app in place: every app role resolves to that
one install path, the window identity and the AppArmor profile are matched
exactly, and a failed verification relaunches the same install.

An installed restart is two explicit steps and the controller never joins them
on its own.  Step one prepares the operation and stops before any commit:

  scripts/run-generated-runtime-handover.sh --mode installed-restart \
    --installed-app <installed-app-dir> --prepare-only

It reports the operation directory, the READY generation, the commit deadline
and an uncommitted status.  The supervisor then waits for that deadline and
expires safely, signalling nothing, when no commit follows.  Step two is a
separate explicit command, run only after a fresh owner checkpoint and an
immediate peer and process drain:

  python3 scripts/lib/runtime-handover.py commit \
    --operation-dir <operation-dir> --generation <generation>

Never validate this controller by executing it against an installed path.  Use
a fixture app directory only; running it against an installed app is a live
restart of that app.

Options:
  --mode generated|installed-restart  Operation mode (default: generated).
  --apparmor-profile <name>            Confinement profile (default: the
                                      running app own confinement, then the
                                      installed app id).  It is probed before
                                      anything is stopped.
  --window-app-id <id.desktop>         Expected window app id (default: the
                                      installed app id plus .desktop).
  --window-wm-class <class>            Expected window class (default: the
                                      installed app id).
  --cpu-profile-port <port>            Expose one loopback DevTools endpoint for
                                      that single installed candidate launch so
                                      a CPU profile can attach to it.  It is
                                      passed in the launch argv only, no
                                      configuration file is changed, and a
                                      fallback or generated launch never
                                      carries it.
  --prepare-only                      Required by the installed-restart mode.
                                      Prepare the operation and stop before any
                                      commit; the supervisor expires safely.
                                      Rejected in the generated mode, which
                                      keeps its one-command contract.
  --commit-timeout <seconds>          Seconds the supervisor waits for the
                                      commit before it expires safely.

This controller never sends a process signal itself.
HELP
}

mode="generated"
installed_app=""
old_app=""
candidate_app=""
fallback_app=""
apparmor_profile=""
window_app_id=""
window_wm_class=""
cpu_profile_port=""
prepare_only="no"
commit_timeout=""
while [ "$#" -gt 0 ]; do
    case "$1" in
        --mode) shift; [ "$#" -gt 0 ] || { usage >&2; exit 2; }; mode="$1" ;;
        --installed-app) shift; [ "$#" -gt 0 ] || { usage >&2; exit 2; }; installed_app="$1" ;;
        --old-app) shift; [ "$#" -gt 0 ] || { usage >&2; exit 2; }; old_app="$1" ;;
        --candidate-app) shift; [ "$#" -gt 0 ] || { usage >&2; exit 2; }; candidate_app="$1" ;;
        --fallback-app) shift; [ "$#" -gt 0 ] || { usage >&2; exit 2; }; fallback_app="$1" ;;
        --apparmor-profile) shift; [ "$#" -gt 0 ] || { usage >&2; exit 2; }; apparmor_profile="$1" ;;
        --window-app-id) shift; [ "$#" -gt 0 ] || { usage >&2; exit 2; }; window_app_id="$1" ;;
        --window-wm-class) shift; [ "$#" -gt 0 ] || { usage >&2; exit 2; }; window_wm_class="$1" ;;
        --cpu-profile-port) shift; [ "$#" -gt 0 ] || { usage >&2; exit 2; }; cpu_profile_port="$1" ;;
        --prepare-only) prepare_only="yes" ;;
        --commit-timeout) shift; [ "$#" -gt 0 ] || { usage >&2; exit 2; }; commit_timeout="$1" ;;
        -h|--help) usage; exit 0 ;;
        *) usage >&2; exit 2 ;;
    esac
    shift
done

case "$mode" in
    generated)
        if [ -z "$old_app" ] || [ -z "$candidate_app" ] || [ -z "$fallback_app" ]; then
            usage >&2
            exit 2
        fi
        ;;
    installed-restart)
        if [ -z "$installed_app" ]; then
            usage >&2
            exit 2
        fi
        old_app="$installed_app"
        candidate_app="$installed_app"
        fallback_app="$installed_app"
        ;;
    *)
        usage >&2
        exit 2
        ;;
esac

if [ -n "$cpu_profile_port" ] && [ "$mode" != "installed-restart" ]; then
    printf 'A profiling port requires the installed-restart mode\n' >&2
    exit 2
fi

# An installed restart never commits on its own.  The refusal happens before
# any prepare or systemd side effect, so nothing is created when it is
# missing.
if [ "$mode" = "installed-restart" ] && [ "$prepare_only" != "yes" ]; then
    printf 'An installed restart requires --prepare-only; it never commits on its own\n' >&2
    exit 2
fi

if [ "$mode" = "generated" ] && [ "$prepare_only" = "yes" ]; then
    printf '--prepare-only applies to the installed-restart mode; a generated handover commits in one command\n' >&2
    exit 2
fi

# The helper canonicalizes every app path, so the state root has to use the
# same resolved directory name.
resolve_install_path() {
    local value="$1"
    local resolved=""
    if command -v readlink >/dev/null 2>&1; then
        resolved="$(readlink -f -- "$value" 2>/dev/null || true)"
    fi
    if [ -n "$resolved" ]; then
        printf '%s' "$resolved"
    else
        printf '%s' "$value"
    fi
}

state_home="${XDG_STATE_HOME:-$HOME/.local/state}"
app_id="$(basename "$(resolve_install_path "$old_app")")"
state_root="$state_home/$app_id/runtime-handovers"
prepare_args=(
    prepare
    --state-root "$state_root"
    --mode "$mode"
    --old-app "$old_app"
    --candidate-app "$candidate_app"
    --fallback-app "$fallback_app"
)
if [ -n "$apparmor_profile" ]; then
    prepare_args+=(--apparmor-profile "$apparmor_profile")
fi
if [ -n "$window_app_id" ]; then
    prepare_args+=(--window-app-id "$window_app_id")
fi
if [ -n "$window_wm_class" ]; then
    prepare_args+=(--window-wm-class "$window_wm_class")
fi
if [ -n "$cpu_profile_port" ]; then
    prepare_args+=(--cpu-profile-port "$cpu_profile_port")
fi
if [ -n "$commit_timeout" ]; then
    prepare_args+=(--commit-timeout "$commit_timeout")
fi
prepared="$(python3 "$HELPER" "${prepare_args[@]}")"
mapfile -t prepared_fields < <(python3 -c '
import json, sys
value = json.load(sys.stdin)
print(value["operation_dir"])
print(value["units"]["supervisor"])
' <<<"$prepared")
[ "${#prepared_fields[@]}" -eq 2 ] || { printf 'Invalid runtime handover preparation result\n' >&2; exit 1; }
operation_dir="${prepared_fields[0]}"
supervisor_unit="${prepared_fields[1]}"
report_failed_controller() {
    status=$?
    if [ "$status" -ne 0 ]; then
        printf 'Runtime handover controller failed; operation evidence retained at %s\n' "$operation_dir" >&2
    fi
    exit "$status"
}
trap report_failed_controller EXIT
python_path="$(python3 -c 'import os,sys; print(os.path.realpath(sys.executable))')"
helper_path="$operation_dir/supervisor.py"
if [ ! -x "$python_path" ] || [ ! -f "$helper_path" ] || [ -L "$helper_path" ]; then
    printf 'Invalid immutable runtime handover supervisor\n' >&2
    exit 1
fi

systemd-run --user \
    --unit="$supervisor_unit" \
    --collect \
    --service-type=exec \
    --property=Restart=on-failure \
    --property=RestartSec=200ms \
    --property=StartLimitIntervalSec=0 \
    --property=KillMode=process \
    --property=SendSIGKILL=no \
    --description="Codex generated runtime handover supervisor" \
    -- "$python_path" "$helper_path" supervise --operation-dir "$operation_dir" >/dev/null

ready="$(python3 "$HELPER" wait --operation-dir "$operation_dir" --condition ready --timeout 15)"
generation="$(python3 -c 'import json,sys; print(json.load(sys.stdin)["generation"])' <<<"$ready")"
if [ "$prepare_only" = "yes" ]; then
    # Stop before the commit.  The supervisor keeps waiting for its deadline
    # and then expires safely, and nothing is signalled.
    trap - EXIT
    python3 - "$operation_dir" "$supervisor_unit" "$generation" "$ready" "$mode" <<'PY'
import json
import sys

operation_dir, supervisor_unit, generation, ready, mode = sys.argv[1:]
state = json.loads(ready)
print(json.dumps({
    "schema_version": 1,
    "committed": False,
    "status": "prepared-uncommitted",
    "mode": mode,
    "operation_dir": operation_dir,
    "state_file": f"{operation_dir}/state.json",
    "supervisor_unit": supervisor_unit,
    "generation": generation,
    "commit_deadline_ms": state.get("commit_deadline_ms"),
}, sort_keys=True))
PY
    exit 0
fi
python3 "$HELPER" commit --operation-dir "$operation_dir" --generation "$generation" >/dev/null
trap - EXIT

python3 - "$operation_dir" "$supervisor_unit" "$generation" "$mode" <<'PY'
import json
import sys

operation_dir, supervisor_unit, generation, mode = sys.argv[1:]
print(json.dumps({
    "schema_version": 1,
    "committed": True,
    "mode": mode,
    "operation_dir": operation_dir,
    "state_file": f"{operation_dir}/state.json",
    "supervisor_unit": supervisor_unit,
    "generation": generation,
}, sort_keys=True))
PY

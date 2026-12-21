#!/usr/bin/env python3
"""Interruption-safe runtime handover for ChatGPT Community and Rosterloom apps.

The controller prepares one private operation directory, starts ``supervise``
as a restartable transient user service, waits for a generation-bound READY
state, and then writes COMMIT.  The supervisor is the only process allowed to
signal the original app.  It holds a pidfd before READY and uses only
``pidfd_send_signal`` after COMMIT.

Two modes share that machinery.  ``generated`` moves a generated candidate app
onto an installed app and keeps the installed app as the rollback target.
``installed-restart`` restarts one already installed app in place: every app
role resolves to the same install path, the window identity and the AppArmor
profile are matched exactly, and a failed verification rolls back by relaunching
that same install.
"""

from __future__ import annotations

import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import signal
import stat
import subprocess
import sys
import time
from typing import Any


SCHEMA_VERSION = 2
MODE_GENERATED = "generated"
MODE_INSTALLED_RESTART = "installed-restart"
OPERATION_MODES = {MODE_GENERATED, MODE_INSTALLED_RESTART}
OPERATION_MARKER = ".codex-runtime-handover"
REQUEST_NAME = "request.json"
STATE_NAME = "state.json"
COMMIT_NAME = "commit.json"
LOCK_NAME = "supervisor.lock"
SUPERVISOR_COPY_NAME = "supervisor.py"
READY_PHASE = "ready"
TERMINAL_PHASES = {
    "candidate_verified",
    "rollback_verified",
    "rollback_failed",
    "expired",
    "rejected",
    "stale_commit_rejected",
    "original_stop_timeout",
    "candidate_stop_timeout",
}
POST_COMMIT_TERMINAL_PHASES = {
    "candidate_verified",
    "rollback_verified",
    "rollback_failed",
    "original_stop_timeout",
    "candidate_stop_timeout",
}
KNOWN_PHASES = TERMINAL_PHASES | {
    READY_PHASE, "committed", "stopping_original", "original_stopped", "launching_candidate",
    "candidate_verifying", "candidate_probation", "stopping_candidate",
    "launching_fallback", "fallback_verifying", "fallback_probation",
}
FIXED_WINDOW_HELPER = Path(
    "resources/plugins/openai-bundled/plugins/unified-computer-use/bin/"
    "codex-computer-use-linux"
)
POST_COMMIT_FAILURE_PHASES = {
    "rollback_failed",
    "original_stop_timeout",
    "candidate_stop_timeout",
}
DEFAULT_START_TIMEOUT_SECONDS = 60
DEFAULT_STOP_TIMEOUT_SECONDS = 60
UNIT_PATTERN = re.compile(r"^[A-Za-z0-9_.@-]+\.service$")
OPERATION_PATTERN = re.compile(r"^[a-z0-9][a-z0-9-]{7,79}$")
SAFE_WINDOW_TOKEN_PATTERN = re.compile(r"^[A-Za-z0-9._:-]{1,80}$")
APP_ID_PATTERN = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
WINDOW_APP_ID_PATTERN = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}\.desktop$")
CPU_PROFILE_ADDRESS = "127.0.0.1"
CPU_PROFILE_PORT_MIN = 1024
CPU_PROFILE_PORT_MAX = 65535
DESKTOP_CONTEXT_PENDING = "candidate renderer desktop context is not ready"
DESKTOP_CONTEXT_TIMEOUT_PENDING = "candidate renderer desktop context probe timed out"


class HandoverError(RuntimeError):
    """A fail-closed runtime handover error."""


def now_ms() -> int:
    return time.time_ns() // 1_000_000


def fsync_directory(path: Path) -> None:
    descriptor = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def atomic_write_json(path: Path, value: dict[str, Any], mode: int = 0o600) -> None:
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    temporary = path.with_name(f".{path.name}.tmp-{os.getpid()}-{secrets.token_hex(8)}")
    descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, mode)
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8") as handle:
            json.dump(value, handle, indent=2, sort_keys=True)
            handle.write("\n")
            handle.flush()
            os.fsync(handle.fileno())
        os.chmod(temporary, mode)
        os.replace(temporary, path)
        fsync_directory(path.parent)
    except BaseException:
        try:
            temporary.unlink()
        except FileNotFoundError:
            pass
        raise


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def load_json(path: Path, description: str) -> dict[str, Any]:
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError as error:
        raise HandoverError(f"Missing {description}: {path}") from error
    except json.JSONDecodeError as error:
        raise HandoverError(f"Invalid {description}: {path}: {error}") from error
    if not isinstance(value, dict) or value.get("schema_version") != SCHEMA_VERSION:
        raise HandoverError(f"Unsupported {description} schema: {path}")
    return value


def assert_private_directory(path: Path) -> None:
    metadata = path.lstat()
    if not stat.S_ISDIR(metadata.st_mode) or stat.S_ISLNK(metadata.st_mode):
        raise HandoverError(f"Operation path is not a real directory: {path}")
    if metadata.st_uid != os.getuid() or stat.S_IMODE(metadata.st_mode) != 0o700:
        raise HandoverError(f"Operation directory must be owned by the current user with mode 0700: {path}")


def operation_paths(operation_dir: Path) -> dict[str, Path]:
    return {
        "directory": operation_dir,
        "marker": operation_dir / OPERATION_MARKER,
        "request": operation_dir / REQUEST_NAME,
        "state": operation_dir / STATE_NAME,
        "commit": operation_dir / COMMIT_NAME,
        "lock": operation_dir / LOCK_NAME,
        "supervisor": operation_dir / SUPERVISOR_COPY_NAME,
    }


def validate_operation(operation_dir: Path) -> tuple[dict[str, Path], str]:
    operation_dir = operation_dir.absolute()
    assert_private_directory(operation_dir)
    paths = operation_paths(operation_dir)
    try:
        operation_id = paths["marker"].read_text(encoding="utf-8").strip()
    except FileNotFoundError as error:
        raise HandoverError(f"Operation marker is missing: {paths['marker']}") from error
    if OPERATION_PATTERN.fullmatch(operation_id) is None:
        raise HandoverError(f"Invalid operation marker: {paths['marker']}")
    return paths, operation_id


def canonical_app_dir(raw: str, role: str) -> Path:
    path = Path(raw)
    if not path.is_absolute():
        raise HandoverError(f"{role} app path must be absolute")
    try:
        metadata = path.lstat()
    except FileNotFoundError as error:
        raise HandoverError(f"{role} app path does not exist: {path}") from error
    if stat.S_ISLNK(metadata.st_mode) or not stat.S_ISDIR(metadata.st_mode):
        raise HandoverError(f"{role} app path must be a real directory: {path}")
    resolved = Path(os.path.realpath(path))
    for relative in (Path("ChatGPT"), Path("start.sh"), FIXED_WINDOW_HELPER):
        target = resolved / relative
        if not target.is_file() or not os.access(target, os.X_OK):
            raise HandoverError(f"{role} app is missing executable {relative}: {target}")
    return resolved


def safe_token(value: Any) -> str:
    """Return a printable token, or an empty string for anything else."""
    return value if isinstance(value, str) else ""


def app_id_for_app_dir(app_dir: Path) -> str:
    """The product identity that an install directory carries.

    The launcher derives ``CHROME_DESKTOP`` and the Electron ``--class`` from
    one app id, and the package installs its AppArmor policy under that same
    id.  The install directory name is therefore the one stable source for the
    window identity and the confinement profile of an installed app.
    """
    app_id = app_dir.name
    if APP_ID_PATTERN.fullmatch(app_id) is None:
        raise HandoverError(f"Install directory name is not a usable app id: {app_id}")
    return app_id


def default_window_identity(app_id: str) -> dict[str, str]:
    return {"app_id": f"{app_id}.desktop", "wm_class": app_id}


def validate_window_identity(identity: Any) -> dict[str, str]:
    if not isinstance(identity, dict) or set(identity) != {"app_id", "wm_class"}:
        raise HandoverError("Runtime handover window identity is invalid")
    app_id = safe_token(identity.get("app_id"))
    wm_class = safe_token(identity.get("wm_class"))
    if WINDOW_APP_ID_PATTERN.fullmatch(app_id) is None:
        raise HandoverError("Runtime handover window app id is invalid")
    if APP_ID_PATTERN.fullmatch(wm_class) is None:
        raise HandoverError("Runtime handover window class is invalid")
    return {"app_id": app_id, "wm_class": wm_class}


def launched_desktop_identity(identity: dict[str, Any] | None) -> dict[str, str]:
    """The app id and desktop entry the running app was launched with.

    The launcher exports the app id and derives the desktop entry from it, so
    the environment of the running process is the authoritative record of the
    identity that the installed app really uses.
    """
    if identity is None:
        return {}
    try:
        raw = Path(f"/proc/{int(identity['pid'])}/environ").read_bytes()
    except (OSError, PermissionError, KeyError, TypeError, ValueError):
        return {}
    values: dict[str, str] = {}
    for entry in raw.split(b"\0"):
        name, _, value = entry.partition(b"=")
        if name in (b"CODEX_LINUX_APP_ID", b"CHROME_DESKTOP"):
            values[name.decode("utf-8", "replace")] = value.decode("utf-8", "replace")
    return values


def running_confinement_profile(identity: dict[str, Any] | None) -> str | None:
    """The AppArmor profile that the running app is actually confined by.

    The confinement of the running process is the authoritative source for the
    profile a restart must reuse.  A path-attached profile carries no policy
    name, so it cannot name a loadable profile.
    """
    if identity is None:
        return None
    try:
        raw = Path(f"/proc/{int(identity['pid'])}/attr/apparmor/current").read_text(encoding="utf-8").strip()
    except (OSError, PermissionError, KeyError, TypeError, ValueError):
        return None
    name = raw.split(" ", 1)[0].strip()
    if not name or name.startswith("/") or re.fullmatch(r"[A-Za-z0-9_.-]+", name) is None:
        return None
    return name


def verify_apparmor_profile(profile: str) -> None:
    """Refuse a profile the kernel cannot load, before any app is stopped.

    The probe is harmless: it loads the profile and runs a program that does
    nothing.  A profile that cannot be loaded would fail the relaunch and the
    rollback alike, so it has to be refused before the transition starts.
    """
    for program in ("/usr/bin/true", "/bin/true"):
        if not Path(program).is_file():
            continue
        try:
            result = subprocess.run(
                ["aa-exec", "-p", profile, "--", program],
                check=False,
                capture_output=True,
                text=True,
                timeout=10,
            )
        except (OSError, subprocess.TimeoutExpired) as error:
            raise HandoverError(f"Could not verify the AppArmor profile {profile}: {error}") from error
        if result.returncode != 0:
            raise HandoverError(
                f"The AppArmor profile {profile} could not be loaded: {result.stderr.strip()}"
            )
        return
    raise HandoverError(f"The AppArmor profile {profile} could not be verified")


def resolve_app_identity(
    install_app: Path,
    running_identity: dict[str, Any] | None,
    requested_app_id: str | None,
    requested_wm_class: str | None,
) -> tuple[str, dict[str, str]]:
    """Resolve the app id and the exact window identity of one operation.

    The identity belongs to the installed app, not to the directory a generated
    candidate happens to live in.  The running app reports the id it was
    launched with and the install directory name is the fallback source, so a
    candidate directory whose basename is not the app id keeps the original
    product identity.  An identity that cannot be resolved is refused; there
    is no upstream default to fall back to.
    """
    launched = launched_desktop_identity(running_identity)
    app_id = launched.get("CODEX_LINUX_APP_ID", "")
    authoritative = bool(app_id)
    if not authoritative:
        app_id = app_id_for_app_dir(install_app)
        authoritative = True
    window_identity = default_window_identity(app_id)
    desktop = launched.get("CHROME_DESKTOP")
    if desktop:
        window_identity["app_id"] = desktop
    if requested_app_id:
        window_identity["app_id"] = requested_app_id
    if requested_wm_class:
        window_identity["wm_class"] = requested_wm_class
    window_identity = validate_window_identity(window_identity)
    if authoritative and window_identity["wm_class"] != app_id:
        raise HandoverError("The requested window class does not match the installed app identity")
    if authoritative and window_identity["app_id"] != (desktop or f"{app_id}.desktop"):
        raise HandoverError("The requested window app id does not match the installed app identity")
    return app_id, window_identity


def profiled_launch_args(request: dict[str, Any]) -> list[str]:
    """The validated argv that one explicitly profiled launch may append.

    Only a loopback DevTools endpoint is allowed, and each argument is passed
    as its own argv entry after the launcher script.  No configuration file is
    written, so the endpoint exists for that one launch only.
    """
    profile = request.get("cpu_profile")
    if not isinstance(profile, dict):
        return []
    arguments = profile.get("args")
    if not isinstance(arguments, list) or not arguments:
        raise HandoverError("Runtime handover CPU profile arguments are missing")
    allowed = {
        f"--remote-debugging-address={CPU_PROFILE_ADDRESS}",
        f"--remote-debugging-port={profile.get('port')}",
    }
    for argument in arguments:
        if not isinstance(argument, str) or argument not in allowed:
            raise HandoverError("Runtime handover CPU profile argument is not allowed")
    return list(arguments)


def proc_start_ticks(pid: int) -> int:
    try:
        rest = Path(f"/proc/{pid}/stat").read_text(encoding="utf-8").rsplit(") ", 1)[1].split()
        return int(rest[19])
    except (FileNotFoundError, IndexError, ValueError) as error:
        raise ProcessLookupError(pid) from error


def proc_uid(pid: int) -> int:
    try:
        for line in Path(f"/proc/{pid}/status").read_text(encoding="utf-8").splitlines():
            if line.startswith("Uid:"):
                return int(line.split()[1])
    except (FileNotFoundError, ValueError) as error:
        raise ProcessLookupError(pid) from error
    raise ProcessLookupError(pid)


def proc_ppid(pid: int) -> int:
    try:
        for line in Path(f"/proc/{pid}/status").read_text(encoding="utf-8").splitlines():
            if line.startswith("PPid:"):
                return int(line.split()[1])
    except (FileNotFoundError, ValueError) as error:
        raise ProcessLookupError(pid) from error
    raise ProcessLookupError(pid)


def proc_cmdline(pid: int) -> list[str]:
    try:
        raw = Path(f"/proc/{pid}/cmdline").read_bytes()
    except FileNotFoundError as error:
        raise ProcessLookupError(pid) from error
    return [part.decode("utf-8", "replace") for part in raw.split(b"\0") if part]


def is_electron_helper(argv: list[str]) -> bool:
    return any(argument.startswith("--type=") or " --type=" in argument for argument in argv)


def process_carries_flag(pid: int, flag: str) -> bool:
    """Whether a running process was started with one exact argument."""
    try:
        return flag in proc_cmdline(pid)
    except (ProcessLookupError, PermissionError):
        return False


def read_identity(pid: int) -> dict[str, Any]:
    try:
        executable = os.path.realpath(f"/proc/{pid}/exe")
    except OSError as error:
        raise ProcessLookupError(pid) from error
    argv = proc_cmdline(pid)
    return {
        "pid": pid,
        "uid": proc_uid(pid),
        "exe": executable,
        "start_ticks": proc_start_ticks(pid),
        "electron_helper": is_electron_helper(argv),
    }


def identities_match(actual: dict[str, Any], expected: dict[str, Any]) -> bool:
    return all(actual.get(key) == expected.get(key) for key in ("pid", "uid", "exe", "start_ticks")) and not actual.get("electron_helper", True)


def identity_is_live(expected: dict[str, Any]) -> bool:
    try:
        return identities_match(read_identity(int(expected["pid"])), expected)
    except (ProcessLookupError, PermissionError):
        return False


def find_main_identities(app_dir: Path) -> list[dict[str, Any]]:
    expected_exe = str(app_dir / "ChatGPT")
    matches: list[dict[str, Any]] = []
    for entry in Path("/proc").iterdir():
        if not entry.name.isdigit():
            continue
        try:
            identity = read_identity(int(entry.name))
        except (ProcessLookupError, PermissionError):
            continue
        if identity["uid"] == os.getuid() and identity["exe"] == expected_exe and not identity["electron_helper"]:
            matches.append(identity)
    return sorted(matches, key=lambda item: (item["start_ticks"], item["pid"]))


def find_app_executable_identities(app_dir: Path) -> list[dict[str, Any]]:
    expected_exe = str(app_dir / "ChatGPT")
    matches: list[dict[str, Any]] = []
    for entry in Path("/proc").iterdir():
        if not entry.name.isdigit():
            continue
        try:
            identity = read_identity(int(entry.name))
        except (ProcessLookupError, PermissionError):
            continue
        if identity["uid"] == os.getuid() and identity["exe"] == expected_exe:
            matches.append(identity)
    return sorted(matches, key=lambda item: (item["start_ticks"], item["pid"]))


def find_launcher_identity(main_identity: dict[str, Any], app_dir: Path) -> dict[str, Any] | None:
    try:
        parent_pid = proc_ppid(int(main_identity["pid"]))
        argv = proc_cmdline(parent_pid)
        identity = read_identity(parent_pid)
    except (ProcessLookupError, PermissionError):
        return None
    launcher_script = str(app_dir / "start.sh")
    if (
        identity["uid"] != os.getuid()
        or identity["electron_helper"]
        or len(argv) < 2
        or os.path.realpath(argv[1]) != launcher_script
    ):
        return None
    return {**identity, "launcher_script": launcher_script}


def open_verified_pidfd(expected: dict[str, Any]) -> int:
    if os.environ.get("CODEX_RUNTIME_HANDOVER_TEST_DISABLE_PIDFD") == "1":
        raise HandoverError("pidfd signalling is unavailable; refusing runtime handover")
    if not hasattr(os, "pidfd_open") or not hasattr(signal, "pidfd_send_signal"):
        raise HandoverError("pidfd signalling is unavailable; refusing runtime handover")
    try:
        descriptor = os.pidfd_open(int(expected["pid"]), 0)
    except OSError as error:
        raise HandoverError(f"Could not open pidfd for original process: {error}") from error
    try:
        actual = read_identity(int(expected["pid"]))
        if not identities_match(actual, expected):
            raise HandoverError("Original process identity changed before pidfd verification")
    except BaseException:
        os.close(descriptor)
        raise
    return descriptor


def pidfd_sigterm(descriptor: int) -> None:
    try:
        signal.pidfd_send_signal(descriptor, signal.SIGTERM, None, 0)
    except ProcessLookupError:
        return
    except OSError as error:
        raise HandoverError(f"pidfd SIGTERM failed: {error}") from error


def pidfd_sigkill(descriptor: int) -> None:
    try:
        signal.pidfd_send_signal(descriptor, signal.SIGKILL, None, 0)
    except ProcessLookupError:
        return
    except OSError as error:
        raise HandoverError(f"pidfd SIGKILL failed: {error}") from error


def validate_unit_name(value: str) -> str:
    if UNIT_PATTERN.fullmatch(value) is None:
        raise HandoverError(f"Invalid transient unit name: {value}")
    return value


def systemctl_show(unit: str) -> dict[str, str]:
    validate_unit_name(unit)
    result = subprocess.run(
        [
            "systemctl", "--user", "show", unit,
            "--property=LoadState", "--property=ActiveState", "--property=SubState",
            "--property=ControlGroup", "--property=MainPID", "--property=Result",
        ],
        check=False,
        capture_output=True,
        text=True,
        timeout=5,
    )
    values: dict[str, str] = {}
    for line in result.stdout.splitlines():
        key, separator, value = line.partition("=")
        if separator:
            values[key] = value
    if not values:
        values["LoadState"] = "not-found"
    return values


def unit_cgroup_pids(unit: str) -> set[int]:
    control_group = systemctl_show(unit).get("ControlGroup", "")
    if not control_group.startswith("/") or ".." in Path(control_group).parts:
        return set()
    process_file = Path("/sys/fs/cgroup") / control_group.lstrip("/") / "cgroup.procs"
    try:
        return {int(line) for line in process_file.read_text(encoding="utf-8").splitlines() if line}
    except (FileNotFoundError, ValueError, PermissionError):
        pass
    # Some app/container hosts expose the user manager's cgroup paths through
    # /proc while mounting only a read-only placeholder at /sys/fs/cgroup.
    # Match the exact unit path from systemd; never infer ownership from PPID or
    # process names.
    members: set[int] = set()
    for entry in Path("/proc").iterdir():
        if not entry.name.isdigit():
            continue
        try:
            rows = (entry / "cgroup").read_text(encoding="utf-8").splitlines()
        except (FileNotFoundError, PermissionError, ProcessLookupError):
            continue
        for row in rows:
            group = row.rpartition(":")[2]
            if group == control_group or group.startswith(f"{control_group}/"):
                members.add(int(entry.name))
                break
    return members


def unit_has_processes(unit: str) -> bool:
    return bool(unit_cgroup_pids(unit))


def proc_unified_cgroup(pid: int) -> str:
    try:
        for row in Path(f"/proc/{pid}/cgroup").read_text(encoding="utf-8").splitlines():
            hierarchy, controllers, group = row.split(":", 2)
            if hierarchy == "0" and controllers == "":
                return group
    except (FileNotFoundError, PermissionError, ProcessLookupError, ValueError) as error:
        raise ProcessLookupError(pid) from error
    raise ProcessLookupError(pid)


def exact_unit_launcher_identity(unit: str, app_dir: Path) -> dict[str, Any] | None:
    launcher_script = str(app_dir / "start.sh")
    matches: list[dict[str, Any]] = []
    for pid in unit_cgroup_pids(unit):
        try:
            identity = read_identity(pid)
            argv = proc_cmdline(pid)
        except (ProcessLookupError, PermissionError):
            continue
        if (
            identity["uid"] == os.getuid()
            and not identity["electron_helper"]
            and len(argv) >= 2
            and os.path.realpath(argv[1]) == launcher_script
        ):
            matches.append({**identity, "launcher_script": launcher_script})
    return matches[0] if len(matches) == 1 else None


def is_chromium_app_scope(identity: dict[str, Any]) -> bool:
    try:
        group = proc_unified_cgroup(int(identity["pid"]))
    except (ProcessLookupError, PermissionError):
        return False
    return re.fullmatch(
        r"/user\.slice/user-[0-9]+\.slice/user@[0-9]+\.service/app\.slice/"
        r"app-org\.chromium\.Chromium-[0-9]+\.scope",
        group,
    ) is not None


def exact_owned_main_identity(unit: str, app_dir: Path) -> dict[str, Any] | None:
    expected_exe = str(app_dir / "ChatGPT")
    unit_pids = unit_cgroup_pids(unit)
    direct_matches: list[dict[str, Any]] = []
    for pid in unit_pids:
        try:
            identity = read_identity(pid)
        except (ProcessLookupError, PermissionError):
            continue
        if identity["uid"] == os.getuid() and identity["exe"] == expected_exe and not identity["electron_helper"]:
            direct_matches.append(identity)
    if direct_matches:
        return direct_matches[0] if len(direct_matches) == 1 else None

    # Chromium moves the Electron browser process into its own app scope while
    # leaving the launcher and helpers in the transient service.  Bind that
    # migrated process through the exact unit-owned launcher, exact executable,
    # direct PPID relationship, Chromium scope, uid, pid and start ticks.
    launcher = exact_unit_launcher_identity(unit, app_dir)
    if launcher is None:
        return None
    migrated_matches: list[dict[str, Any]] = []
    for identity in find_main_identities(app_dir):
        try:
            parent_pid = proc_ppid(int(identity["pid"]))
        except (ProcessLookupError, PermissionError):
            continue
        if parent_pid == launcher["pid"] and is_chromium_app_scope(identity):
            migrated_matches.append(identity)
    return migrated_matches[0] if len(migrated_matches) == 1 else None


def identity_owned_by_unit(unit: str, app_dir: Path, expected: dict[str, Any]) -> bool:
    actual = exact_owned_main_identity(unit, app_dir)
    return actual is not None and identities_match(actual, expected)


def unit_identity_detail(unit: str, app_dir: Path) -> str:
    members: list[str] = []
    for pid in sorted(unit_cgroup_pids(unit)):
        try:
            identity = read_identity(pid)
            members.append(f"{pid}:{identity['exe']}:{'helper' if identity['electron_helper'] else 'main'}")
        except (ProcessLookupError, PermissionError):
            continue
    properties = systemctl_show(unit)
    migrated = exact_owned_main_identity(unit, app_dir)
    migrated_detail = "none"
    if migrated is not None and int(migrated["pid"]) not in unit_cgroup_pids(unit):
        migrated_detail = f"{migrated['pid']}:{migrated['exe']}:chromium-scope"
    return (
        f"no exact owned app process appeared; load={properties.get('LoadState')} "
        f"active={properties.get('ActiveState')} cgroup={properties.get('ControlGroup')} "
        f"expected={app_dir / 'ChatGPT'} members={','.join(members) or 'none'} "
        f"migrated={migrated_detail}"
    )


def start_app_unit(
    unit: str,
    app_dir: Path,
    profile: str,
    timeout_seconds: float,
    extra_arguments: list[str] | None = None,
) -> None:
    validate_unit_name(unit)
    if systemctl_show(unit).get("LoadState") not in {"", "not-found"}:
        return
    command = [
        "systemd-run", "--user", f"--unit={unit}", "--collect", "--service-type=exec",
        "--property=KillMode=control-group", "--property=SendSIGKILL=no",
        f"--property=TimeoutStopSec={max(1, int(timeout_seconds))}s",
        "--description=Codex generated runtime handover app",
        "--", "aa-exec", "-p", profile, "--", str(app_dir / "start.sh"),
        *(extra_arguments or []),
    ]
    result = subprocess.run(command, check=False, capture_output=True, text=True, timeout=10)
    if result.returncode != 0:
        raise HandoverError(f"Could not start transient app unit {unit}: {result.stderr.strip()}")


def stop_owned_unit(unit: str) -> None:
    validate_unit_name(unit)
    subprocess.run(
        ["systemctl", "--user", "stop", "--no-block", unit],
        check=False,
        capture_output=True,
        text=True,
        timeout=5,
    )


def fixed_window_probe(
    app_dir: Path,
    identity: dict[str, Any],
    unit: str | None,
    require_desktop_context: bool,
    window_identity: dict[str, str],
) -> tuple[bool, str]:
    if unit is not None and not identity_owned_by_unit(unit, app_dir, identity):
        return False, "launch ownership disagreement"
    helper = app_dir / FIXED_WINDOW_HELPER
    try:
        result = subprocess.run(
            [str(helper), "windows"],
            check=False,
            capture_output=True,
            text=True,
            timeout=3,
        )
    except (OSError, subprocess.TimeoutExpired) as error:
        return False, f"window helper failed: {error}"
    if result.returncode != 0:
        return False, "window helper returned an error"
    try:
        payload = json.loads(result.stdout)
    except json.JSONDecodeError:
        return False, "window helper returned invalid JSON"
    windows = payload.get("windows") if isinstance(payload, dict) else None
    if not isinstance(windows, list):
        return False, "window helper omitted windows"
    exact_pid_windows = [
        window for window in windows
        if isinstance(window, dict) and window.get("pid") == identity["pid"]
    ]
    matches = [
        window for window in exact_pid_windows
        if window.get("pid") == identity["pid"]
        and window.get("app_id") == window_identity["app_id"]
        and window.get("wm_class") == window_identity["wm_class"]
        and window.get("hidden") is False
    ]
    if len(matches) != 1:
        safe_windows = []
        for window in exact_pid_windows[:4]:
            app_id = window.get("app_id")
            wm_class = window.get("wm_class")
            safe_windows.append({
                "app_id": app_id
                if isinstance(app_id, str) and SAFE_WINDOW_TOKEN_PATTERN.fullmatch(app_id)
                else "invalid",
                "wm_class": wm_class
                if isinstance(wm_class, str) and SAFE_WINDOW_TOKEN_PATTERN.fullmatch(wm_class)
                else "invalid",
                "hidden": window.get("hidden")
                if isinstance(window.get("hidden"), bool)
                else "invalid",
            })
        detail = json.dumps(safe_windows, separators=(",", ":"), sort_keys=True)
        return False, (
            f"expected exactly one visible {window_identity['wm_class']} window; "
            f"exact_pid_window_count={len(exact_pid_windows)} exact_pid_windows={detail}"
        )
    if require_desktop_context:
        bounds = matches[0].get("bounds")
        if (
            not isinstance(bounds, dict)
            or set(bounds) != {"x", "y", "width", "height"}
            or any(isinstance(bounds[key], bool) or not isinstance(bounds[key], int) for key in bounds)
            or bounds["width"] <= 0
            or bounds["height"] <= 0
        ):
            return False, "candidate window omitted exact desktop-context readiness bounds"
        try:
            context_result = subprocess.run(
                [
                    str(helper),
                    "desktop-context-ready",
                    str(identity["pid"]),
                    str(bounds["x"]),
                    str(bounds["y"]),
                    str(bounds["width"]),
                    str(bounds["height"]),
                ],
                check=False,
                capture_output=True,
                text=True,
                timeout=5,
            )
        except subprocess.TimeoutExpired:
            return False, DESKTOP_CONTEXT_TIMEOUT_PENDING
        except OSError as error:
            return False, f"desktop-context readiness helper failed: {error}"
        try:
            context_payload = json.loads(context_result.stdout)
        except json.JSONDecodeError:
            return False, "desktop-context readiness helper returned invalid JSON"
        if (
            not isinstance(context_payload, dict)
            or set(context_payload) != {"ok", "node_count"}
            or isinstance(context_payload.get("node_count"), bool)
            or not isinstance(context_payload.get("node_count"), int)
            or not 1 <= context_payload["node_count"] <= 2_000
        ):
            return False, "candidate renderer desktop-context readiness was invalid"
        if context_result.returncode != 0 or context_payload.get("ok") is not True:
            return False, DESKTOP_CONTEXT_PENDING
    return True, "ready"


def operation_request(
    paths: dict[str, Path],
    operation_id: str,
    *,
    require_running_helper: bool = False,
) -> dict[str, Any]:
    request = load_json(paths["request"], "runtime handover request")
    if request.get("operation_id") != operation_id:
        raise HandoverError("Runtime handover request does not match its operation marker")
    required = {
        "schema_version", "operation_id", "created_at_ms", "mode", "apps", "old_identity",
        "old_launcher_identity", "units", "timeouts", "apparmor_profile", "window_identity",
        "cpu_profile", "python", "helper", "helper_sha256",
    }
    if set(request) != required:
        raise HandoverError("Runtime handover request is incomplete")
    if request["schema_version"] != SCHEMA_VERSION:
        raise HandoverError("Runtime handover request schema version is not supported")
    if request["mode"] not in OPERATION_MODES:
        raise HandoverError("Runtime handover mode is invalid")
    request["window_identity"] = validate_window_identity(request["window_identity"])
    if set(request["apps"]) != {"old", "candidate", "fallback"}:
        raise HandoverError("Runtime handover app roles are invalid")
    if set(request["units"]) != {"supervisor", "candidate", "fallback"}:
        raise HandoverError("Runtime handover unit roles are invalid")
    if set(request["timeouts"]) != {"commit", "stop", "start", "probation", "poll"}:
        raise HandoverError("Runtime handover timeout roles are invalid")
    if set(request["old_identity"]) != {"pid", "uid", "exe", "start_ticks", "electron_helper"}:
        raise HandoverError("Runtime handover original identity is invalid")
    if request["old_identity"].get("electron_helper") is not False:
        raise HandoverError("Runtime handover original identity is not a main process")
    if not isinstance(request["apparmor_profile"], str) or re.fullmatch(r"[A-Za-z0-9_.-]+", request["apparmor_profile"]) is None:
        raise HandoverError("Runtime handover AppArmor profile is invalid")
    cpu_profile = request["cpu_profile"]
    if cpu_profile is not None:
        if not isinstance(cpu_profile, dict) or set(cpu_profile) != {"port", "args"}:
            raise HandoverError("Runtime handover CPU profile request is invalid")
        port = cpu_profile.get("port")
        if (
            isinstance(port, bool)
            or not isinstance(port, int)
            or not CPU_PROFILE_PORT_MIN <= port <= CPU_PROFILE_PORT_MAX
        ):
            raise HandoverError("Runtime handover CPU profile port is invalid")
        arguments = cpu_profile.get("args")
        if not isinstance(arguments, list) or not arguments:
            raise HandoverError("Runtime handover CPU profile arguments are invalid")
        allowed = {
            f"--remote-debugging-address={CPU_PROFILE_ADDRESS}",
            f"--remote-debugging-port={port}",
        }
        if any(not isinstance(argument, str) or argument not in allowed for argument in arguments):
            raise HandoverError("Runtime handover CPU profile argument is not allowed")
        if request["mode"] != MODE_INSTALLED_RESTART:
            # A profiled launch is only ever an explicitly requested installed
            # restart, so a generated handover can never carry it.
            raise HandoverError("Runtime handover CPU profiling requires an installed restart")
    if request["python"] != os.path.realpath(request["python"]) or not os.access(request["python"], os.X_OK):
        raise HandoverError("Runtime handover Python path is invalid")
    helper_path = Path(request["helper"])
    if request["helper"] != os.path.realpath(request["helper"]) or not helper_path.is_file():
        raise HandoverError("Runtime handover helper path is invalid")
    if not isinstance(request["helper_sha256"], str) or re.fullmatch(r"[0-9a-f]{64}", request["helper_sha256"]) is None:
        raise HandoverError("Runtime handover helper digest is invalid")
    if sha256_file(helper_path) != request["helper_sha256"]:
        raise HandoverError("Runtime handover helper digest does not match the immutable request")
    if require_running_helper and request["helper"] != os.path.realpath(__file__):
        raise HandoverError("Runtime handover helper path does not match the running supervisor")
    apps = {
        role: canonical_app_dir(request["apps"][role], role)
        for role in ("old", "candidate", "fallback")
    }
    if request["mode"] == MODE_INSTALLED_RESTART:
        if len({apps["old"], apps["candidate"], apps["fallback"]}) != 1:
            raise HandoverError(
                "Runtime handover installed restart must use one exact install path for every app role"
            )
    elif apps["candidate"] in {apps["old"], apps["fallback"]}:
        raise HandoverError("Runtime handover candidate app must differ from old and fallback apps")
    identity = request["old_identity"]
    if (
        not isinstance(identity.get("pid"), int) or identity["pid"] <= 0
        or not isinstance(identity.get("uid"), int) or identity["uid"] != os.getuid()
        or not isinstance(identity.get("start_ticks"), int) or identity["start_ticks"] <= 0
        or identity.get("exe") != str(apps["old"] / "ChatGPT")
    ):
        raise HandoverError("Runtime handover original identity is not bound to the old app")
    launcher = request["old_launcher_identity"]
    if launcher is not None:
        if not isinstance(launcher, dict) or set(launcher) != {
            "pid", "uid", "exe", "start_ticks", "electron_helper", "launcher_script",
        }:
            raise HandoverError("Runtime handover launcher identity is invalid")
        if (
            not isinstance(launcher.get("pid"), int) or launcher["pid"] <= 0
            or launcher.get("uid") != os.getuid()
            or not isinstance(launcher.get("start_ticks"), int) or launcher["start_ticks"] <= 0
            or launcher.get("electron_helper") is not False
            or launcher.get("launcher_script") != str(apps["old"] / "start.sh")
        ):
            raise HandoverError("Runtime handover launcher identity is not bound to the old app")
    expected_prefix = f"codex-handover-{operation_id}"
    expected_units = {
        role: f"{expected_prefix}-{role}.service"
        for role in ("supervisor", "candidate", "fallback")
    }
    if request["units"] != expected_units:
        raise HandoverError("Runtime handover units do not match the operation identity")
    for unit in expected_units.values():
        validate_unit_name(unit)
    for role, app_dir in apps.items():
        request["apps"][role] = str(app_dir)
    for timeout_name in request["timeouts"]:
        timeout_value(request, timeout_name)
    return request


def read_state(paths: dict[str, Path]) -> dict[str, Any] | None:
    if not paths["state"].exists():
        return None
    state = load_json(paths["state"], "runtime handover state")
    core = {"schema_version", "operation_id", "phase", "terminal", "sequence", "updated_at_ms", "units"}
    if not core.issubset(state):
        raise HandoverError("Runtime handover state is incomplete")
    operation_id = paths["marker"].read_text(encoding="utf-8").strip()
    if state["operation_id"] != operation_id or not isinstance(state["units"], dict):
        raise HandoverError("Runtime handover state identity is invalid")
    if state["phase"] not in KNOWN_PHASES or state["terminal"] != (state["phase"] in TERMINAL_PHASES):
        raise HandoverError("Runtime handover state phase is invalid")
    if not isinstance(state["sequence"], int) or state["sequence"] <= 0:
        raise HandoverError("Runtime handover state sequence is invalid")
    return state


def terminal_attention_complete(state: dict[str, Any]) -> bool:
    if state.get("terminal") is not True:
        return False
    if state.get("phase") not in POST_COMMIT_FAILURE_PHASES:
        return True
    alert = state.get("terminal_alert")
    return (
        isinstance(alert, dict)
        and set(alert) == {"notification", "audio"}
        and all(isinstance(value, str) and value for value in alert.values())
    )


def write_unbound_terminal(
    paths: dict[str, Path],
    operation_id: str,
    phase: str,
    reason: str,
    units: dict[str, str] | None = None,
    trusted_request: dict[str, Any] | None = None,
) -> None:
    if phase not in TERMINAL_PHASES:
        raise HandoverError(f"Unbound state must be terminal, got {phase}")
    state = {
        "schema_version": SCHEMA_VERSION,
        "operation_id": operation_id,
        "phase": phase,
        "terminal": True,
        "sequence": 1,
        "updated_at_ms": now_ms(),
        "units": units or {},
        "reason": reason,
    }
    atomic_write_json(paths["state"], state)
    if phase in POST_COMMIT_FAILURE_PHASES:
        attention = (
            present_terminal_failure_attention(trusted_request)
            if trusted_request is not None
            else present_generic_terminal_failure_attention()
        )
        finish_terminal_attention(paths, state, attention)


def quarantine_invalid_state(paths: dict[str, Path]) -> Path:
    destination = paths["state"].with_name(f"state.invalid-{now_ms()}-{secrets.token_hex(4)}.json")
    os.replace(paths["state"], destination)
    fsync_directory(paths["directory"])
    return destination


def read_commit(paths: dict[str, Path], request: dict[str, Any]) -> dict[str, Any]:
    commit_value = load_json(paths["commit"], "runtime handover commit")
    expected = {"schema_version", "operation_id", "generation", "created_at_ms"}
    if set(commit_value) != expected or commit_value.get("operation_id") != request["operation_id"]:
        raise HandoverError("Runtime handover commit is invalid")
    if not isinstance(commit_value.get("generation"), str) or re.fullmatch(r"[0-9a-f]{32}", commit_value["generation"]) is None:
        raise HandoverError("Runtime handover commit generation is invalid")
    return commit_value


def write_state(paths: dict[str, Path], request: dict[str, Any], phase: str, **fields: Any) -> dict[str, Any]:
    previous = read_state(paths) or {}
    state = {
        "schema_version": SCHEMA_VERSION,
        "operation_id": request["operation_id"],
        "phase": phase,
        "terminal": phase in TERMINAL_PHASES,
        "sequence": int(previous.get("sequence", 0)) + 1,
        "updated_at_ms": now_ms(),
        "units": request["units"],
        "mode": request["mode"],
        "apparmor_profile": request["apparmor_profile"],
        "window_identity": request["window_identity"],
    }
    for key in (
        "generation", "committed_at_ms", "commit_deadline_ms", "original_stop_deadline_ms",
        "candidate_deadline_ms", "candidate_probation_until_ms", "candidate_identity",
        "fallback_deadline_ms", "fallback_probation_until_ms", "fallback_identity",
        "cpu_profile_enabled", "cpu_profile_port",
    ):
        if key in previous:
            state[key] = previous[key]
    state.update(fields)
    atomic_write_json(paths["state"], state)
    if phase in POST_COMMIT_FAILURE_PHASES:
        finish_terminal_attention(
            paths,
            state,
            present_terminal_failure_attention(request),
        )
    return state


def finish_terminal_attention(
    paths: dict[str, Path],
    state: dict[str, Any],
    attention: dict[str, str],
) -> None:
    state["sequence"] += 1
    state["updated_at_ms"] = now_ms()
    state["terminal_alert"] = attention
    atomic_write_json(paths["state"], state)


def present_terminal_failure_attention(request: dict[str, Any]) -> dict[str, str]:
    if os.environ.get("CODEX_RUNTIME_HANDOVER_TEST_MODE") == "1":
        return {"notification": "suppressed-test", "audio": "suppressed-test"}

    result = present_generic_terminal_failure_attention()
    sound = Path(request["apps"]["fallback"]) / "resources" / "codex-notification.wav"
    try:
        metadata = sound.lstat()
        sound_ready = stat.S_ISREG(metadata.st_mode) and not sound.is_symlink() and metadata.st_size > 0
    except OSError:
        sound_ready = False
    if sound_ready:
        players = [
            (Path("/usr/bin/paplay"), [str(sound)]),
            (Path("/usr/bin/pw-play"), [str(sound)]),
            (Path("/usr/bin/canberra-gtk-play"), ["-f", str(sound)]),
            (Path("/usr/bin/aplay"), ["-q", str(sound)]),
        ]
        for player, arguments in players:
            if not player.is_file() or not os.access(player, os.X_OK):
                continue
            try:
                subprocess.Popen(
                    [str(player), *arguments],
                    stdin=subprocess.DEVNULL,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    start_new_session=True,
                )
                result["audio"] = "requested"
            except OSError:
                result["audio"] = "failed"
            break
    return result


def present_generic_terminal_failure_attention() -> dict[str, str]:
    if os.environ.get("CODEX_RUNTIME_HANDOVER_TEST_MODE") == "1":
        return {"notification": "suppressed-test", "audio": "unavailable"}

    result = {"notification": "unavailable", "audio": "unavailable"}
    notify_send = Path("/usr/bin/notify-send")
    if notify_send.is_file() and os.access(notify_send, os.X_OK):
        try:
            delivered = subprocess.run(
                [
                    str(notify_send),
                    "--app-name=ChatGPT Community",
                    "--urgency=critical",
                    "--expire-time=0",
                    "ChatGPT Community handover needs attention",
                    "The candidate could not be verified and the installed fallback was not restored. Open ChatGPT Community and inspect the retained handover state.",
                ],
                check=False,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=5,
            )
            result["notification"] = "requested" if delivered.returncode == 0 else "failed"
        except (OSError, subprocess.TimeoutExpired):
            result["notification"] = "failed"

    return result


def timeout_value(request: dict[str, Any], name: str) -> float:
    value = request["timeouts"].get(name)
    if isinstance(value, bool) or not isinstance(value, (int, float)) or value <= 0:
        raise HandoverError(f"Invalid timeout {name}")
    return float(value)


def wait_for_identity_exit(expected: dict[str, Any], deadline_ms: int, poll_seconds: float) -> bool:
    while now_ms() < deadline_ms:
        if not identity_is_live(expected):
            return True
        time.sleep(poll_seconds)
    return not identity_is_live(expected)


def wait_for_app_executable_exit(app_dir: Path, deadline_ms: int, poll_seconds: float) -> bool:
    while now_ms() < deadline_ms:
        if not find_app_executable_identities(app_dir):
            return True
        time.sleep(poll_seconds)
    return not find_app_executable_identities(app_dir)


def manual_fallback_identity(request: dict[str, Any]) -> dict[str, Any] | None:
    fallback = Path(request["apps"]["fallback"])
    original = request["old_identity"]
    matches = [identity for identity in find_main_identities(fallback) if not identities_match(identity, original)]
    return matches[0] if len(matches) == 1 else None


def unowned_instance_identity(app_dir: Path, excluded: list[dict[str, Any]]) -> dict[str, Any] | None:
    """One main instance of an app that this operation has not bound."""
    matches = [
        identity for identity in find_main_identities(app_dir)
        if not any(identities_match(identity, item) for item in excluded)
    ]
    return matches[0] if len(matches) == 1 else None


def manual_candidate_identity(
    request: dict[str, Any],
    unit: str | None,
    bound_identity: dict[str, Any] | None,
) -> dict[str, Any] | None:
    """A main instance of the app that this operation did not launch.

    A generated handover owns a separate candidate path, so any other main
    process of the installed fallback path is a manual relaunch.  A same
    install restart reuses one path for every role, so only an instance that
    the launch unit does not own and that the operation has not bound counts.
    """
    if request.get("mode") != MODE_INSTALLED_RESTART:
        return manual_fallback_identity(request)
    app_dir = Path(request["apps"]["candidate"])
    excluded = [request["old_identity"]]
    if bound_identity is not None:
        excluded.append(bound_identity)
    elif unit is not None and unit_has_processes(unit):
        # The launch unit is still settling its ownership binding, so an
        # unbound instance is not yet evidence of a manual relaunch.
        return None
    return unowned_instance_identity(app_dir, excluded)


def stored_role_identity(paths: dict[str, Path], request: dict[str, Any], role: str) -> dict[str, Any] | None:
    state = read_state(paths) or {}
    identity = state.get(f"{role}_identity")
    expected_exe = str(Path(request["apps"][role]) / "ChatGPT")
    if not isinstance(identity, dict) or set(identity) != {
        "pid", "uid", "exe", "start_ticks", "electron_helper",
    }:
        return None
    if (
        identity.get("uid") != os.getuid()
        or identity.get("exe") != expected_exe
        or identity.get("electron_helper") is not False
        or not identity_is_live(identity)
    ):
        return None
    return identity


def stop_owned_app_unit(
    paths: dict[str, Path],
    request: dict[str, Any],
    role: str,
    deadline_ms: int,
    *,
    force_unverified_candidate: bool = False,
) -> tuple[bool, str]:
    unit = request["units"][role]
    app_dir = Path(request["apps"][role])
    identity = stored_role_identity(paths, request, role) or exact_owned_main_identity(unit, app_dir)
    descriptor: int | None = None
    try:
        if identity is not None:
            descriptor = open_verified_pidfd(identity)
            pidfd_sigterm(descriptor)
        if unit_has_processes(unit):
            stop_owned_unit(unit)
        poll_seconds = timeout_value(request, "poll")
        graceful_deadline_ms = deadline_ms
        if force_unverified_candidate and identity is not None:
            remaining_ms = max(0, deadline_ms - now_ms())
            graceful_budget_ms = min(5_000, max(int(poll_seconds * 1_000), remaining_ms // 2))
            graceful_deadline_ms = min(deadline_ms, now_ms() + graceful_budget_ms)
        while now_ms() < graceful_deadline_ms:
            identity_stopped = identity is None or not identity_is_live(identity)
            executables_stopped = not find_app_executable_identities(app_dir)
            if identity_stopped and executables_stopped and not unit_has_processes(unit):
                return True, "stopped"
            time.sleep(poll_seconds)
        if force_unverified_candidate and identity is not None and identity_is_live(identity):
            # The candidate has never exposed a verified window, so it cannot
            # contain user work. Chromium may migrate this exact browser
            # process out of the transient unit and Electron may ignore TERM
            # after an early startup rejection. Escalate only through the
            # already-open, identity-verified pidfd; never kill a replacement,
            # a verified candidate, the original app, or the fallback.
            pidfd_sigkill(descriptor)
            while now_ms() < deadline_ms:
                identity_stopped = not identity_is_live(identity)
                executables_stopped = not find_app_executable_identities(app_dir)
                if identity_stopped and executables_stopped and not unit_has_processes(unit):
                    return True, "forced exact unverified candidate stop after SIGTERM grace"
                time.sleep(poll_seconds)
        identity_stopped = identity is None or not identity_is_live(identity)
        executable_identities = find_app_executable_identities(app_dir)
        executables_stopped = not executable_identities
        if identity_stopped and executables_stopped and not unit_has_processes(unit):
            return True, "stopped"
        main_count = sum(not item["electron_helper"] for item in executable_identities)
        helper_count = sum(item["electron_helper"] for item in executable_identities)
        return False, (
            "exact app executable or owned launcher remained after SIGTERM; "
            f"bound_identity_live={str(not identity_stopped).lower()} "
            f"main_count={main_count} helper_count={helper_count} "
            f"unit_process_count={len(unit_cgroup_pids(unit))}"
        )
    finally:
        if descriptor is not None:
            os.close(descriptor)


def verify_app_probation(
    paths: dict[str, Path],
    request: dict[str, Any],
    role: str,
    unit: str | None,
    phase_prefix: str,
) -> tuple[bool, str]:
    app_dir = Path(request["apps"][role])
    poll_seconds = timeout_value(request, "poll")
    start_timeout = timeout_value(request, "start")
    probation_seconds = timeout_value(request, "probation")
    deadline_key = f"{phase_prefix}_deadline_ms"
    probation_key = f"{phase_prefix}_probation_until_ms"
    state = read_state(paths) or {}
    deadline_ms = int(state.get(deadline_key, now_ms() + int(start_timeout * 1000)))
    if deadline_key not in state:
        write_state(paths, request, f"{phase_prefix}_verifying", **{deadline_key: deadline_ms})
    stored_identity = state.get(f"{phase_prefix}_identity")
    expected_identity: dict[str, Any] | None = stored_identity if isinstance(stored_identity, dict) else None
    probation_until_ms = int(state.get(probation_key, 0))
    probation_started = probation_until_ms > 0
    last_detail = unit_identity_detail(unit, app_dir) if unit is not None else "no exact app process appeared"
    while now_ms() < deadline_ms:
        if role == "candidate" and manual_candidate_identity(request, unit, expected_identity) is not None:
            return False, "manual fallback appeared during candidate verification"
        identity = exact_owned_main_identity(unit, app_dir) if unit is not None else None
        if unit is None:
            matches = find_main_identities(app_dir)
            identity = matches[0] if len(matches) == 1 else None
        if identity is None:
            if expected_identity is not None:
                return False, "app process disappeared after launch ownership was bound"
            last_detail = unit_identity_detail(unit, app_dir) if unit is not None else "no exact app process appeared"
            time.sleep(poll_seconds)
            continue
        if expected_identity is None:
            expected_identity = identity
            write_state(
                paths,
                request,
                f"{phase_prefix}_verifying",
                **{deadline_key: deadline_ms, f"{phase_prefix}_identity": identity},
            )
        elif not identities_match(identity, expected_identity):
            return False, "app process identity changed after launch ownership was bound"
        profile = request.get("cpu_profile")
        if isinstance(profile, dict):
            # The endpoint lives in the launch argv, so the bound process reports
            # whether that one launch really carries it.
            current = read_state(paths) or {}
            enabled = process_carries_flag(
                int(identity["pid"]), f"--remote-debugging-port={profile['port']}"
            )
            if (
                current.get("cpu_profile_enabled") != enabled
                or current.get("cpu_profile_port") != int(profile["port"])
            ):
                current_phase = str(current.get("phase") or "")
                if not current_phase.startswith(f"{phase_prefix}_"):
                    current_phase = f"{phase_prefix}_verifying"
                write_state(
                    paths,
                    request,
                    current_phase,
                    **{
                        deadline_key: deadline_ms,
                        f"{phase_prefix}_identity": identity,
                        "cpu_profile_enabled": enabled,
                        "cpu_profile_port": int(profile["port"]),
                    },
                )
        ready, detail = fixed_window_probe(
            app_dir,
            identity,
            unit,
            require_desktop_context=role == "candidate",
            window_identity=request["window_identity"],
        )
        if not ready:
            if detail in {DESKTOP_CONTEXT_PENDING, DESKTOP_CONTEXT_TIMEOUT_PENDING}:
                if probation_started:
                    probation_until_ms = 0
                    probation_started = False
                    write_state(
                        paths,
                        request,
                        f"{phase_prefix}_verifying",
                        **{
                            deadline_key: deadline_ms,
                            probation_key: probation_until_ms,
                            f"{phase_prefix}_identity": identity,
                        },
                    )
                last_detail = detail
                time.sleep(poll_seconds)
                continue
            if probation_started:
                return False, detail
            last_detail = detail
            time.sleep(poll_seconds)
            continue
        if not probation_started:
            probation_until_ms = now_ms() + int(probation_seconds * 1000)
            probation_started = True
            write_state(
                paths,
                request,
                f"{phase_prefix}_probation",
                **{deadline_key: deadline_ms, probation_key: probation_until_ms, f"{phase_prefix}_identity": identity},
            )
        if now_ms() >= probation_until_ms:
            return True, "ready"
        time.sleep(poll_seconds)
    return False, f"graphical readiness timed out: {last_detail}"


def launch_or_resume_unit(request: dict[str, Any], role: str) -> str:
    unit = request["units"][role]
    if systemctl_show(unit).get("LoadState") in {"", "not-found"}:
        extra_arguments: list[str] = []
        if role == "candidate" and request["mode"] == MODE_INSTALLED_RESTART:
            # A profiled endpoint exists for exactly one installed candidate
            # launch.  It is never given to a fallback or a generated launch,
            # and it changes no persistent setting.
            extra_arguments = profiled_launch_args(request)
        start_app_unit(
            unit,
            Path(request["apps"][role]),
            request["apparmor_profile"],
            timeout_value(request, "stop"),
            extra_arguments,
        )
    return unit


def rollback(paths: dict[str, Path], request: dict[str, Any], reason: str) -> None:
    if identity_is_live(request["old_identity"]):
        write_state(paths, request, "rollback_failed", reason=f"original process is still running; no fallback launched: {reason}")
        return
    candidate_unit = request["units"]["candidate"]
    candidate_app = Path(request["apps"]["candidate"])
    candidate_stop_detail: str | None = None
    if unit_has_processes(candidate_unit) or find_app_executable_identities(candidate_app):
        state = read_state(paths) or {}
        candidate_was_never_ready = int(state.get("candidate_probation_until_ms", 0)) <= 0
        write_state(paths, request, "stopping_candidate", reason=reason)
        deadline = now_ms() + int(timeout_value(request, "stop") * 1000)
        stopped, stop_detail = stop_owned_app_unit(
            paths,
            request,
            "candidate",
            deadline,
            force_unverified_candidate=candidate_was_never_ready,
        )
        if not stopped:
            write_state(paths, request, "candidate_stop_timeout", reason=f"{reason}; {stop_detail}")
            return
        candidate_stop_detail = stop_detail
    state = read_state(paths) or {}
    bound_candidate = state.get("candidate_identity")
    manual = manual_candidate_identity(
        request,
        candidate_unit,
        bound_candidate if isinstance(bound_candidate, dict) else None,
    )
    if manual is not None:
        ready, detail = verify_app_probation(paths, request, "fallback", None, "fallback")
        if ready:
            write_state(
                paths,
                request,
                "rollback_verified",
                reason="manual fallback won transition",
                fallback_identity=manual,
                candidate_stop_detail=candidate_stop_detail,
            )
        else:
            write_state(paths, request, "rollback_failed", reason=f"manual fallback was not ready: {detail}")
        return
    write_state(paths, request, "launching_fallback", reason=reason)
    try:
        fallback_unit = launch_or_resume_unit(request, "fallback")
        ready, detail = verify_app_probation(paths, request, "fallback", fallback_unit, "fallback")
    except HandoverError as error:
        write_state(paths, request, "rollback_failed", reason=str(error))
        return
    if ready:
        identity = exact_owned_main_identity(fallback_unit, Path(request["apps"]["fallback"]))
        write_state(
            paths,
            request,
            "rollback_verified",
            reason=reason,
            fallback_identity=identity,
            candidate_stop_detail=candidate_stop_detail,
        )
    else:
        deadline = now_ms() + int(timeout_value(request, "stop") * 1000)
        stopped, stop_detail = stop_owned_app_unit(paths, request, "fallback", deadline)
        if stopped:
            write_state(paths, request, "rollback_failed", reason=detail)
        else:
            write_state(paths, request, "rollback_failed", reason=f"{detail}; {stop_detail}")


def continue_post_commit(paths: dict[str, Path], request: dict[str, Any], pidfd: int | None) -> None:
    original = request["old_identity"]
    state = read_state(paths) or {}
    phase = state.get("phase")
    poll_seconds = timeout_value(request, "poll")
    if phase in {"stopping_candidate", "launching_fallback", "fallback_verifying", "fallback_probation"}:
        rollback(paths, request, str(state.get("reason", "resuming rollback")))
        return
    if phase in {"committed", "stopping_original"}:
        if identity_is_live(original):
            if pidfd is None:
                pidfd = open_verified_pidfd(original)
            deadline = int(state.get("original_stop_deadline_ms", now_ms() + int(timeout_value(request, "stop") * 1000)))
            write_state(
                paths,
                request,
                "stopping_original",
                committed_at_ms=state.get("committed_at_ms", now_ms()),
                original_stop_deadline_ms=deadline,
            )
            pidfd_sigterm(pidfd)
            if not wait_for_identity_exit(original, deadline, poll_seconds):
                write_state(paths, request, "original_stop_timeout", original_stop_deadline_ms=deadline)
                return
            manual = manual_fallback_identity(request)
            if manual is None and not wait_for_app_executable_exit(Path(request["apps"]["old"]), deadline, poll_seconds):
                write_state(
                    paths,
                    request,
                    "original_stop_timeout",
                    original_stop_deadline_ms=deadline,
                    reason="old app executable processes remained after the main process exited",
                )
                return
            launcher = request["old_launcher_identity"]
            if launcher is not None and not wait_for_identity_exit(launcher, deadline, poll_seconds):
                write_state(
                    paths,
                    request,
                    "original_stop_timeout",
                    original_stop_deadline_ms=deadline,
                    reason="old app launcher remained after the Electron process exited",
                )
                return
        write_state(paths, request, "original_stopped")
    bound_candidate = state.get("candidate_identity")
    manual = manual_candidate_identity(
        request,
        request["units"]["candidate"],
        bound_candidate if isinstance(bound_candidate, dict) else None,
    )
    if manual is not None:
        ready, detail = verify_app_probation(paths, request, "fallback", None, "fallback")
        if ready:
            write_state(paths, request, "rollback_verified", reason="manual fallback appeared before candidate launch", fallback_identity=manual)
        else:
            write_state(paths, request, "rollback_failed", reason=detail)
        return
    state = read_state(paths) or {}
    if state.get("phase") not in {"launching_candidate", "candidate_verifying", "candidate_probation"}:
        write_state(paths, request, "launching_candidate")
    try:
        candidate_unit = launch_or_resume_unit(request, "candidate")
        ready, detail = verify_app_probation(paths, request, "candidate", candidate_unit, "candidate")
    except HandoverError as error:
        rollback(paths, request, str(error))
        return
    if ready:
        identity = exact_owned_main_identity(candidate_unit, Path(request["apps"]["candidate"]))
        write_state(paths, request, "candidate_verified", candidate_identity=identity)
        return
    rollback(paths, request, detail)


def supervise(args: argparse.Namespace) -> None:
    paths, operation_id = validate_operation(Path(args.operation_dir))
    try:
        request = operation_request(paths, operation_id, require_running_helper=True)
    except Exception as error:
        phase = "rollback_failed" if paths["commit"].exists() else "rejected"
        write_unbound_terminal(
            paths,
            operation_id,
            phase,
            f"invalid immutable request: {error}",
        )
        return
    lock_descriptor = os.open(paths["lock"], os.O_RDWR | os.O_CREAT, 0o600)
    try:
        fcntl.flock(lock_descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError as error:
        os.close(lock_descriptor)
        raise HandoverError("Another supervisor instance owns this operation") from error
    pidfd: int | None = None
    try:
        try:
            try:
                state = read_state(paths)
            except Exception as error:
                invalid_path = quarantine_invalid_state(paths)
                phase = "rollback_failed" if paths["commit"].exists() else "rejected"
                write_unbound_terminal(
                    paths,
                    operation_id,
                    phase,
                    f"invalid recovery state preserved at {invalid_path.name}: {error}",
                    request["units"],
                    request,
                )
                return
            if state is not None and state.get("terminal") is True:
                if not terminal_attention_complete(state):
                    finish_terminal_attention(
                        paths,
                        state,
                        present_terminal_failure_attention(request),
                    )
                return
            if state is not None and state.get("phase") not in {None, READY_PHASE}:
                continue_post_commit(paths, request, None)
                return
            if (
                request["mode"] != MODE_INSTALLED_RESTART
                and find_main_identities(Path(request["apps"]["candidate"]))
            ):
                # A same install restart reuses the running install path, so
                # only a generated handover can see a candidate appear early.
                write_state(paths, request, "rejected", reason="candidate app appeared before COMMIT")
                return
            if (
                request["apps"]["fallback"] != request["apps"]["old"]
                and find_main_identities(Path(request["apps"]["fallback"]))
            ):
                write_state(paths, request, "rejected", reason="fallback app appeared before COMMIT")
                return
            pidfd = open_verified_pidfd(request["old_identity"])
            commit = read_commit(paths, request) if paths["commit"].exists() else None
            if state is not None and state.get("phase") == READY_PHASE and commit is not None:
                if commit.get("generation") != state.get("generation"):
                    write_state(paths, request, "stale_commit_rejected", reason="commit generation does not match READY")
                    return
                write_state(paths, request, "committed", generation=state["generation"], committed_at_ms=now_ms())
                continue_post_commit(paths, request, pidfd)
                return
            generation = secrets.token_hex(16)
            commit_deadline = now_ms() + int(timeout_value(request, "commit") * 1000)
            ready = write_state(
                paths,
                request,
                READY_PHASE,
                generation=generation,
                supervisor_pid=os.getpid(),
                commit_deadline_ms=commit_deadline,
            )
            while now_ms() < commit_deadline:
                if paths["commit"].exists():
                    commit = read_commit(paths, request)
                    if commit.get("generation") != generation:
                        write_state(paths, request, "stale_commit_rejected", generation=generation, reason="commit generation does not match current supervisor")
                        return
                    write_state(paths, request, "committed", generation=generation, committed_at_ms=now_ms())
                    continue_post_commit(paths, request, pidfd)
                    return
                if not identity_is_live(request["old_identity"]):
                    write_state(paths, request, "rejected", generation=generation, reason="original process exited before COMMIT")
                    return
                time.sleep(timeout_value(request, "poll"))
            write_state(paths, request, "expired", generation=ready["generation"], reason="COMMIT was not received before the deadline")
        except Exception as error:
            try:
                state = read_state(paths)
            except Exception as state_error:
                invalid_path = quarantine_invalid_state(paths)
                phase = "rollback_failed" if paths["commit"].exists() else "rejected"
                write_unbound_terminal(
                    paths,
                    operation_id,
                    phase,
                    f"invalid recovery state preserved at {invalid_path.name}: {state_error}; original error: {error}",
                    request["units"],
                    request,
                )
                return
            post_commit = state is not None and state.get("phase") not in {None, READY_PHASE} and state.get("terminal") is not True
            if post_commit:
                try:
                    rollback(paths, request, f"supervisor recovery: {error}")
                except Exception as rollback_error:
                    write_state(paths, request, "rollback_failed", reason=f"{error}; rollback also failed: {rollback_error}")
            else:
                write_state(paths, request, "rejected", reason=str(error))
    finally:
        if pidfd is not None:
            os.close(pidfd)
        fcntl.flock(lock_descriptor, fcntl.LOCK_UN)
        os.close(lock_descriptor)


def current_user_manager_environment() -> dict[str, str]:
    result = subprocess.run(
        ["systemctl", "--user", "show-environment"],
        check=False,
        capture_output=True,
        text=True,
        timeout=5,
    )
    if result.returncode != 0:
        raise HandoverError("The systemd user manager is unavailable")
    return {
        line.partition("=")[0]: line.partition("=")[2]
        for line in result.stdout.splitlines()
        if "=" in line
    }


def prepare(args: argparse.Namespace) -> None:
    state_root = Path(args.state_root).absolute()
    state_root.mkdir(mode=0o700, parents=True, exist_ok=True)
    if state_root.is_symlink() or state_root.stat().st_uid != os.getuid():
        raise HandoverError(f"State root must be a current-user directory: {state_root}")
    operation_id = args.operation_id or f"handover-{int(time.time())}-{secrets.token_hex(6)}"
    if OPERATION_PATTERN.fullmatch(operation_id) is None:
        raise HandoverError("Operation id must contain only lowercase letters, digits, and hyphens")
    operation_dir = state_root / operation_id
    operation_dir.mkdir(mode=0o700)
    os.chmod(operation_dir, 0o700)
    paths = operation_paths(operation_dir)
    try:
        paths["marker"].write_text(f"{operation_id}\n", encoding="utf-8")
        os.chmod(paths["marker"], 0o600)
        shutil.copyfile(Path(__file__).resolve(), paths["supervisor"])
        os.chmod(paths["supervisor"], 0o500)
        with paths["supervisor"].open("rb") as supervisor_handle:
            os.fsync(supervisor_handle.fileno())
        old_app = canonical_app_dir(args.old_app, "old")
        mode = args.mode
        if mode == MODE_INSTALLED_RESTART:
            candidate_app = canonical_app_dir(args.candidate_app or str(old_app), "candidate")
            fallback_app = canonical_app_dir(args.fallback_app or str(old_app), "fallback")
        else:
            if not args.candidate_app or not args.fallback_app:
                raise HandoverError("Generated handover requires a candidate app and a fallback app")
            candidate_app = canonical_app_dir(args.candidate_app, "candidate")
            fallback_app = canonical_app_dir(args.fallback_app, "fallback")
        if mode == MODE_INSTALLED_RESTART:
            if len({old_app, candidate_app, fallback_app}) != 1:
                raise HandoverError(
                    "Installed restart must use one exact install path for the old, candidate and fallback app"
                )
        elif candidate_app in {old_app, fallback_app}:
            raise HandoverError("Candidate app must differ from old and fallback apps")
        old_matches = find_main_identities(old_app)
        if len(old_matches) != 1:
            raise HandoverError(f"Expected exactly one old main process, found {len(old_matches)}")
        # The installed app is the rollback target of a generated handover and
        # the one install of a same-install restart.  Its identity, not the
        # directory a generated candidate lives in, names the window.
        app_id, window_identity = resolve_app_identity(
            fallback_app,
            old_matches[0],
            args.window_app_id,
            args.window_wm_class,
        )
        # The confinement of the running app names the profile a restart must
        # reuse, and the profile has to load before any app is stopped.
        confinement = running_confinement_profile(old_matches[0])
        apparmor_profile = args.apparmor_profile or confinement or app_id
        verify_apparmor_profile(apparmor_profile)
        if mode != MODE_INSTALLED_RESTART:
            # A same install restart replaces the running install itself, so
            # the candidate path is expected to be running.
            if find_main_identities(candidate_app):
                raise HandoverError("Candidate app is already running")
            if fallback_app != old_app and find_main_identities(fallback_app):
                raise HandoverError("Fallback app is already running from a different path")
        cpu_profile = None
        if args.cpu_profile_port is not None:
            if mode != MODE_INSTALLED_RESTART:
                raise HandoverError("CPU profiling requires an installed restart")
            port = int(args.cpu_profile_port)
            if not CPU_PROFILE_PORT_MIN <= port <= CPU_PROFILE_PORT_MAX:
                raise HandoverError("CPU profiling port is invalid")
            cpu_profile = {
                "port": port,
                "args": [
                    f"--remote-debugging-address={CPU_PROFILE_ADDRESS}",
                    f"--remote-debugging-port={port}",
                ],
            }
        pidfd = open_verified_pidfd(old_matches[0])
        os.close(pidfd)
        required_environment = {"DISPLAY", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"}
        manager_environment = current_user_manager_environment()
        missing = sorted(name for name in required_environment if not manager_environment.get(name))
        if missing:
            raise HandoverError(f"Systemd user manager is missing graphical environment names: {', '.join(missing)}")
        prefix = f"codex-handover-{operation_id}"
        units = {
            "supervisor": validate_unit_name(f"{prefix}-supervisor.service"),
            "candidate": validate_unit_name(f"{prefix}-candidate.service"),
            "fallback": validate_unit_name(f"{prefix}-fallback.service"),
        }
        request = {
            "schema_version": SCHEMA_VERSION,
            "operation_id": operation_id,
            "created_at_ms": now_ms(),
            "mode": mode,
            "apps": {"old": str(old_app), "candidate": str(candidate_app), "fallback": str(fallback_app)},
            "old_identity": old_matches[0],
            "old_launcher_identity": find_launcher_identity(old_matches[0], old_app),
            "units": units,
            "timeouts": {
                "commit": float(args.commit_timeout),
                "stop": float(args.stop_timeout),
                "start": float(args.start_timeout),
                "probation": float(args.probation),
                "poll": float(args.poll),
            },
            "apparmor_profile": apparmor_profile,
            "window_identity": window_identity,
            "cpu_profile": cpu_profile,
            "python": os.path.realpath(sys.executable),
            "helper": str(paths["supervisor"]),
            "helper_sha256": sha256_file(paths["supervisor"]),
        }
        for name in request["timeouts"]:
            timeout_value(request, name)
        atomic_write_json(paths["request"], request)
        fsync_directory(operation_dir)
        print(json.dumps({
            "operation_dir": str(operation_dir),
            "operation_id": operation_id,
            "units": units,
            "mode": mode,
            "window_identity": window_identity,
            "apparmor_profile": apparmor_profile,
            "old_identity": old_matches[0],
        }, sort_keys=True))
    except BaseException:
        shutil.rmtree(operation_dir, ignore_errors=True)
        raise


def commit(args: argparse.Namespace) -> None:
    paths, operation_id = validate_operation(Path(args.operation_dir))
    request = operation_request(paths, operation_id)
    state = read_state(paths)
    if state is None or state.get("phase") != READY_PHASE or state.get("terminal") is True:
        raise HandoverError("Runtime handover is not READY for COMMIT")
    if state.get("generation") != args.generation:
        raise HandoverError("COMMIT generation does not match the current READY supervisor")
    value = {
        "schema_version": SCHEMA_VERSION,
        "operation_id": request["operation_id"],
        "generation": args.generation,
        "created_at_ms": now_ms(),
    }
    atomic_write_json(paths["commit"], value)
    print(json.dumps(value, sort_keys=True))


def wait_for_state(args: argparse.Namespace) -> None:
    paths, _ = validate_operation(Path(args.operation_dir))
    if (args.condition is None) == (args.phase is None):
        raise HandoverError("Specify exactly one of --condition or --phase")
    deadline = time.monotonic() + args.timeout
    while time.monotonic() < deadline:
        state = read_state(paths)
        if state is not None:
            if args.condition == "ready" and state.get("terminal") is True:
                raise HandoverError(
                    f"Runtime handover {paths['directory']} reached terminal {state.get('phase')} "
                    f"before READY: {state.get('reason', 'no reason')}"
                )
            if args.condition == "ready" and state.get("phase") == READY_PHASE:
                print(json.dumps(state, sort_keys=True))
                return
            if args.condition == "terminal" and terminal_attention_complete(state):
                print(json.dumps(state, sort_keys=True))
                return
            if args.phase is not None and state.get("phase") == args.phase:
                print(json.dumps(state, sort_keys=True))
                return
        time.sleep(0.05)
    raise HandoverError(
        f"Timed out waiting for runtime handover {paths['directory']} condition {args.condition or args.phase}"
    )


def cleanup(args: argparse.Namespace) -> None:
    operation_dir = Path(args.operation_dir).absolute()
    paths, operation_id = validate_operation(operation_dir)
    state = read_state(paths)
    if state is None or state.get("terminal") is not True:
        raise HandoverError("Runtime handover state is not terminal; refusing cleanup")
    if not terminal_attention_complete(state):
        raise HandoverError("Runtime handover terminal attention is incomplete; refusing cleanup")
    try:
        request = operation_request(paths, operation_id)
        units = request["units"]
    except HandoverError:
        if state.get("phase") != "rejected" or state.get("units") != {}:
            raise
        units = {}
    for unit in units.values():
        if unit_has_processes(unit):
            raise HandoverError(f"Transient unit still owns processes; refusing cleanup: {unit}")
    if state["phase"] in POST_COMMIT_TERMINAL_PHASES:
        launcher = request.get("old_launcher_identity")
        if isinstance(launcher, dict) and identity_is_live(launcher):
            raise HandoverError("Original app launcher is still running; refusing cleanup")
        if identity_is_live(request["old_identity"]):
            raise HandoverError("Original app process is still running; refusing cleanup")
        for role in ("candidate", "fallback"):
            identity = state.get(f"{role}_identity")
            if isinstance(identity, dict) and identity_is_live(identity):
                raise HandoverError(f"Bound {role} app process is still running; refusing cleanup")
        residual_roles = {
            "original_stop_timeout": ("old",),
            "candidate_stop_timeout": ("candidate",),
            "rollback_failed": ("candidate", "fallback"),
        }.get(state["phase"], ())
        for role in residual_roles:
            app_dir = Path(request["apps"][role])
            if find_app_executable_identities(app_dir):
                raise HandoverError(f"Residual {role} app executable processes are still running; refusing cleanup")
    shutil.rmtree(operation_dir)
    fsync_directory(operation_dir.parent)


def parser() -> argparse.ArgumentParser:
    value = argparse.ArgumentParser(description=__doc__)
    commands = value.add_subparsers(dest="command", required=True)

    prepare_parser = commands.add_parser("prepare")
    prepare_parser.add_argument("--state-root", required=True)
    prepare_parser.add_argument("--operation-id")
    prepare_parser.add_argument("--mode", choices=sorted(OPERATION_MODES), default=MODE_GENERATED)
    prepare_parser.add_argument("--old-app", required=True)
    prepare_parser.add_argument("--candidate-app")
    prepare_parser.add_argument("--fallback-app")
    prepare_parser.add_argument("--apparmor-profile")
    prepare_parser.add_argument("--window-app-id")
    prepare_parser.add_argument("--window-wm-class")
    prepare_parser.add_argument("--cpu-profile-port", type=int)
    prepare_parser.add_argument("--commit-timeout", type=float, default=30)
    prepare_parser.add_argument(
        "--stop-timeout", type=float, default=DEFAULT_STOP_TIMEOUT_SECONDS,
    )
    prepare_parser.add_argument(
        "--start-timeout", type=float, default=DEFAULT_START_TIMEOUT_SECONDS,
    )
    prepare_parser.add_argument("--probation", type=float, default=2)
    prepare_parser.add_argument("--poll", type=float, default=0.1)
    prepare_parser.set_defaults(function=prepare)

    supervise_parser = commands.add_parser("supervise")
    supervise_parser.add_argument("--operation-dir", required=True)
    supervise_parser.set_defaults(function=supervise)

    commit_parser = commands.add_parser("commit")
    commit_parser.add_argument("--operation-dir", required=True)
    commit_parser.add_argument("--generation", required=True)
    commit_parser.set_defaults(function=commit)

    wait_parser = commands.add_parser("wait")
    wait_parser.add_argument("--operation-dir", required=True)
    wait_parser.add_argument("--condition", choices=("ready", "terminal"))
    wait_parser.add_argument("--phase")
    wait_parser.add_argument("--timeout", type=float, default=30)
    wait_parser.set_defaults(function=wait_for_state)

    cleanup_parser = commands.add_parser("cleanup")
    cleanup_parser.add_argument("--operation-dir", required=True)
    cleanup_parser.set_defaults(function=cleanup)
    return value


def main() -> int:
    args = parser().parse_args()
    try:
        args.function(args)
    except Exception as error:  # noqa: BLE001 - command boundary reports one concise error.
        print(f"runtime handover failed: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

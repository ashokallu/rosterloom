#!/usr/bin/env python3
"""Saved-plan Debian build runner. All compilation runs as the repository owner."""
import argparse
import fcntl
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import pwd
import re
import stat
import shutil
import shlex
import subprocess
import sys
import time
import uuid

ROOT = Path(__file__).resolve().parent.parent
AUTH_CONTROL_FILES = {
    "scripts/lib/build-terminal.mjs", "scripts/lib/build-cleanup.mjs",
    "scripts/lib/build-process-audit.mjs",
    "scripts/acp/mcode-auth-preflight.mjs", "scripts/acp/pi-tree-digest.mjs",
    "scripts/acp/grok-auth-preflight.mjs",
    "linux-features/acp-task-ui/host-grok-auth.mjs",
    "linux-features/acp-task-ui/host-grok-runtime.mjs",
    "linux-features/acp-task-ui/host-mcode-auth.mjs",
    ".codex/skills/codex-desktop-custom-build/scripts/socket-workspace.mjs",
    ".codex/skills/codex-desktop-custom-build/scripts/check-build-space.js",
    ".codex/skills/codex-desktop-custom-build/scripts/run-guarded-command.js",
}
INIT_OPTIONS = {
    "upstream-deb", "signed-dir", "reference-app", "reference-deb", "prebuilt-root",
    "asar-bin", "updater", "mode", "running-app", "features",
}
CHECKPOINTS = {
    "preflight": "preflight.json", "build-app": "app.json", "package": "package.json",
    "verify-package": "verification.json", "finalize": "finalization.json",
}
def digest(file):
    with open(file, "rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def load(file):
    return json.loads(Path(file).read_text())


def canonical(file):
    path = Path(file)
    if not path.is_absolute() or path.resolve() != path:
        raise ValueError("Expected a canonical absolute path: " + str(path))
    return path


def permitted_build_directory(file, home):
    path = canonical(file)
    roots = [Path(home) / ".local/state/codex-builds", Path(home) / ".cache/codex-desktop-dev"]
    return any(path.is_relative_to(root) and path != root for root in roots)


def private_json(file):
    path = canonical(file)
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_mode & 0o077:
        raise ValueError("Expected a private regular JSON file: " + str(path))
    if info.st_uid not in {os.getuid(), ROOT.stat().st_uid}:
        raise ValueError("JSON belongs to another user: " + str(path))
    return load(path)


def save(file, value, owner, replace=False):
    file = Path(file)
    target = file.with_name(file.name + ".next-" + str(os.getpid())) if replace else file
    fd = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "w") as stream:
        json.dump(value, stream, indent=2)
        stream.write("\n")
        stream.flush()
        os.fsync(stream.fileno())
    if os.geteuid() == 0:
        os.chown(target, owner["uid"], owner["gid"])
    if replace:
        os.replace(target, file)


def owner_command(spec, args, **kwargs):
    if os.geteuid() == spec["owner"]["uid"]:
        command = list(map(str, args))
    elif os.geteuid() == 0:
        command = ["/usr/sbin/runuser", "-u", spec["owner"]["name"], "--", *map(str, args)]
    else:
        raise PermissionError("Run as the repository owner or through sudo")
    kwargs.setdefault("check", True)
    return subprocess.run(command, cwd=ROOT, **kwargs)


def require_build_terminal():
    # Derive the unprivileged user from the checkout, never a supplied plan.
    owner = pwd.getpwuid(ROOT.stat().st_uid)
    if not owner.pw_uid:
        raise PermissionError("The build checkout must belong to a non-root owner")
    try:
        owner_command({"owner": {"name": owner.pw_name, "uid": owner.pw_uid}},
                      ["/usr/bin/node", "--input-type=module", "-e",
                       "import {requireBuildTerminal} from './scripts/lib/build-terminal.mjs';requireBuildTerminal()"],
                      stderr=subprocess.PIPE, text=True)
    except subprocess.CalledProcessError as error:
        verdict = re.search(r"^Error: (BUILD_INTEGRATED_TERMINAL_REQUIRED|BUILD_AUDIT_REQUIRED:[a-z-]+)$",
                            error.stderr or "", re.MULTILINE)
        raise RuntimeError(verdict.group(1) if verdict else "BUILD_CHECK_FAILED") from None


def install_command(spec):
    run = Path(spec["runDirectory"])
    plan = load(run / "plan.json")
    receipt = load(run / "verification.json")
    if (receipt.get("ok") is not True or receipt.get("stage") != "verification"
            or receipt.get("sourceCommit") != spec["sourceCommit"]
            or receipt.get("planSha256") != digest(run / "plan.json")
            or receipt.get("packageSha256") != digest(plan["deb"])):
        raise ValueError("Unverified APT handoff package")
    staged = owner_command(spec, ["/usr/bin/python3", "-I", ROOT / "scripts/lib/stage-apt-package.py",
                                  plan["deb"], receipt["packageSha256"]], stdout=subprocess.PIPE, text=True)
    return "sudo apt install " + shlex.quote(staged.stdout.strip())


def source_commit():
    if subprocess.check_output(["git", "status", "--porcelain=v1"], cwd=ROOT, text=True).strip():
        raise ValueError("Commit the intended source before preparing a build")
    return subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=ROOT, text=True).strip()


def validate_targets(paths, spec):
    home = Path(spec["owner"]["home"])
    cargo_root = ROOT / "target"
    managed = [home / ".cache/codex-desktop-dev", home / ".local/share/codex-desktop/acp-agents", cargo_root]
    protected = [ROOT / ".git", ROOT / "linux-features", Path("/opt/rosterloom"), Path("/opt/codex-desktop"),
                 home / ".config", home / ".codex", home / ".local/state", home / ".npm"]
    protected += [Path(p) for p in spec.get("protectedPaths", [])]
    protected += [Path(spec[key]) for key in ["stateDirectory", "runDirectory"] if spec.get(key)]
    if spec.get("previousRun"):
        protected.append(Path(spec["previousRun"]) / "work/verify")
    for value in paths:
        path = canonical(value)
        if not path.is_dir() or path.is_symlink():
            raise ValueError("Cleanup target must be an existing real directory: " + str(path))
        if not any(path.is_relative_to(base) and path != base for base in managed):
            raise ValueError("Cleanup target is outside managed build/runtime directories: " + str(path))
        if any(path == keep or path.is_relative_to(keep) or keep.is_relative_to(path) for keep in protected):
            raise ValueError("Cleanup target overlaps protected state: " + str(path))
        if path.is_relative_to(cargo_root):
            tracked = subprocess.check_output(["git", "ls-files", "--", str(path.relative_to(ROOT))], cwd=ROOT, text=True)
            ignored = subprocess.run(["git", "check-ignore", "--quiet", "--", str(path)], cwd=ROOT).returncode == 0
            if tracked.strip() or not ignored:
                raise ValueError("Cargo cleanup target must be ignored and contain no tracked files: " + str(path))


def retained_reference_options(request):
    options = dict(request["initOptions"])
    previous = Path(request["previousRun"])
    if not (previous / "plan.json").exists():
        return options
    original = Path(load(previous / "plan.json")["deb"])
    if options.get("reference-deb") != str(original):
        return options
    expected = load(previous / "package.json")["sha256"]
    if digest(original) != expected:
        raise ValueError("Previous reference package changed before retention")
    retained = Path(request["recoveryDirectory"]) / original.name
    if retained.is_symlink() or (retained.exists() and (not retained.is_file() or digest(retained) != expected)):
        raise ValueError("Retained reference package has unsafe or changed bytes")
    canonical(str(retained))
    # The pre-cleanup stage copies and verifies this exact package before init.
    # Its old install-command path may then be a convenience symlink.
    options["reference-deb"] = str(retained)
    return options




def prepare(request_file, output, previous_spec=None, next_run=None):
    source_request = private_json(previous_spec or request_file)
    request_fields = {"nodeFile", "runDirectory", "previousRun", "recoveryDirectory",
                      "initOptions", "initialCleanup", "protectedPaths", "rollback",
                      "npmCli", "evidenceGuards"}
    request = {key: value for key, value in source_request.items() if key in request_fields}
    if previous_spec:
        if not next_run:
            raise ValueError("--from requires a new --run directory")
        request = dict(request, runDirectory=next_run, previousRun=request["runDirectory"], initialCleanup=[])
        request["initOptions"] = {key: value for key, value in request["initOptions"].items() if key in INIT_OPTIONS}
        request["initOptions"]["reference-deb"] = str(Path(load(Path(request["previousRun"]) / "plan.json")["deb"]).resolve())
    request["initOptions"] = retained_reference_options(request)
    request["stateDirectory"] = str(Path(output).with_suffix(".state"))
    identity = pwd.getpwuid(ROOT.stat().st_uid)
    if os.geteuid() != identity.pw_uid or identity.pw_uid == 0:
        raise PermissionError("Prepare the plan as the repository owner, without sudo")
    owner = dict(uid=identity.pw_uid, gid=identity.pw_gid, name=identity.pw_name, home=identity.pw_dir)
    require_build_terminal()
    spec = dict(request, schemaVersion=1, repository=str(ROOT), owner=owner, sourceCommit=source_commit())
    for field in ["runDirectory", "stateDirectory", "recoveryDirectory", "previousRun"]:
        canonical(spec[field])
    state = Path(spec["stateDirectory"])
    if not permitted_build_directory(state, owner["home"]) or not permitted_build_directory(spec["runDirectory"], owner["home"]):
        raise ValueError("Build records must be in the private durable build state or legacy build cache")
    if Path(spec["runDirectory"]).exists() or len(os.fsencode(str(Path(spec["runDirectory"]) / "t"))) > 50:
        raise ValueError("Build run must be new and its TMPDIR must fit the socket budget")
    if set(spec["initOptions"]) - INIT_OPTIONS:
        raise ValueError("Unknown build initialization option")
    spec["node"] = {"file": str(canonical(spec["nodeFile"])), "sha256": digest(spec["nodeFile"])}
    workspace = subprocess.check_output([spec["node"]["file"], str(ROOT / ".codex/skills/codex-desktop-custom-build/scripts/socket-workspace.mjs"),
                                         "--root", str(Path(owner["home"]) / ".cache")], text=True)
    spec["bootstrapTmpdir"] = json.loads(workspace)["tmpdir"]
    validate_targets(spec["initialCleanup"], spec)
    state.mkdir(mode=0o700)
    spec["inputs"] = {}
    spec["code"] = {str(file.relative_to(ROOT)): digest(file) for file in
                    [Path(__file__).resolve(), ROOT / "scripts/lib/build_artifacts.py"]}
    spec["code"].update({name: digest(ROOT / name) for name in AUTH_CONTROL_FILES})
    save(output, spec, owner)
    print(json.dumps({"state": "BUILD_SPEC_PREPARED", "source": spec["sourceCommit"], "spec": str(output)}))


def artifact_module():
    definition = importlib.util.spec_from_file_location("build_artifacts", ROOT / "scripts/lib/build_artifacts.py")
    module = importlib.util.module_from_spec(definition)
    definition.loader.exec_module(module)
    return module


def verify_spec(spec, acceptance=False):
    if spec.get("schemaVersion") != 1 or spec.get("repository") != str(ROOT):
        raise ValueError("Build specification does not belong to this checkout")
    identity = pwd.getpwuid(ROOT.stat().st_uid)
    expected_owner = dict(uid=identity.pw_uid, gid=identity.pw_gid, name=identity.pw_name, home=identity.pw_dir)
    if identity.pw_uid == 0 or spec.get("owner") != expected_owner:
        raise ValueError("Build owner must be the unprivileged repository owner")
    if not all(permitted_build_directory(spec[key], identity.pw_dir) for key in ["stateDirectory", "runDirectory"]):
        raise ValueError("Build and state directories must remain in the owner's managed build roots")
    head = owner_command(spec, ["git", "rev-parse", "HEAD"], stdout=subprocess.PIPE, text=True).stdout.strip()
    dirty = owner_command(spec, ["git", "status", "--porcelain=v1"], stdout=subprocess.PIPE, text=True).stdout.strip()
    if spec.get("controlSourceCommit") and not acceptance:
        raise ValueError("An installed-acceptance control spec cannot build or clean artifacts")
    if head != spec.get("controlSourceCommit", spec["sourceCommit"]) or dirty or digest(spec["node"]["file"]) != spec["node"]["sha256"]:
        raise ValueError("Source or pinned Node changed; prepare a new specification")
    for file, expected in spec["code"].items():
        if digest(ROOT / file) != expected:
            raise ValueError("Runner changed after the specification was prepared")
    for entry in spec["inputs"].values():
        if digest(entry["file"]) != entry["sha256"]:
            raise ValueError("A frozen build input changed")


def checked_receipt(spec, stage, allow_removed=False):
    run = Path(spec["runDirectory"])
    plan_file = run / "plan.json"
    receipt_file = run / CHECKPOINTS[stage]
    if not plan_file.exists() or not receipt_file.exists():
        return False
    plan, receipt = load(plan_file), load(receipt_file)
    bound = (plan["pin"]["commit"] == spec["sourceCommit"] and receipt.get("ok") is True
             and receipt.get("stage") == {"build-app": "app", "verify-package": "verification", "finalize": "finalization"}.get(stage, stage)
             and receipt.get("sourceCommit") == spec["sourceCommit"]
             and receipt.get("planSha256") == digest(plan_file))
    if not bound:
        return False
    if stage == "package":
        return Path(plan["deb"]).is_file() and digest(plan["deb"]) == receipt.get("sha256")
    if stage in {"build-app", "verify-package"}:
        artifacts = artifact_module()
        artifacts.configure(spec)
        if stage == "build-app":
            return allow_removed or (Path(plan["app"]).exists() and artifacts.tree(plan["app"]) == receipt.get("appTreeSha256"))
        package = load(run / "package.json")
        return artifacts.tree(Path(plan["work"]) / "verify") == package["packageTreeSha256"]
    return True


def recover_init(spec_file, output, next_run=None):
    """Rebind source before materialization, retaining completed cleanup evidence."""
    old = private_json(spec_file)
    if old["repository"] != str(ROOT) or os.geteuid() != old["owner"]["uid"]:
        raise PermissionError("Recover as the repository owner, without sudo")
    require_build_terminal()
    prior_state = Path(old["stateDirectory"]) / "runner-state.json"
    progress = private_json(prior_state)
    previous_run = Path(old["runDirectory"])
    expected = {"init": ["cleanup-before", "npm-cache"],
                "preflight": ["cleanup-before", "npm-cache", "init"]}
    stage = progress["running"]
    if (progress["specSha256"] != digest(spec_file) or stage not in expected or progress["completed"] != expected[stage]):
        raise ValueError("Recovery requires failed init/preflight with verified preceding stages")
    if stage == "init" and previous_run.exists():
        raise ValueError("Failed init has build output; reconcile it first")
    if stage == "preflight":
        if not next_run:
            raise ValueError("Failed preflight recovery needs a new --run; preserve the old plan and logs")
        artifacts = artifact_module()
        artifacts.configure(old)
        if not artifacts.verify_plan(old):
            raise ValueError("Failed preflight plan no longer verifies")
        plan = load(previous_run / "plan.json")
        if any(Path(plan[key]).exists() for key in ["app", "packageRoot", "deb"]):
            raise ValueError("Recovery cannot discard materialized app/package output")
        for guard_file in previous_run.glob("*-guard.json"):
            guard = load(guard_file)
            if guard["attention_required"] or not guard["process_group_empty"]:
                raise ValueError("Reconcile the prior guard before recovery: " + str(guard_file))
    run = canonical(next_run or old["runDirectory"])
    if run.exists() or not permitted_build_directory(run, old["owner"]["home"]) or len(os.fsencode(str(run / "t"))) > 50:
        raise ValueError("Recovery requires a new private run within the socket path budget")
    lock = (Path(old["stateDirectory"]) / "runner.lock").lstat()
    identity = (os.major(lock.st_dev), os.minor(lock.st_dev), lock.st_ino)
    for row in Path("/proc/locks").read_text().splitlines():
        for device, minor, inode in re.findall(r"\b([0-9a-fA-F]+):([0-9a-fA-F]+):(\d+)\b", row):
            if (int(device, 16), int(minor, 16), int(inode)) == identity:
                raise RuntimeError("The previous coordinator still holds its lock")
    for entry in old["inputs"].values():
        if digest(entry["file"]) != entry["sha256"]:
            raise ValueError("Frozen build input changed before recovery")
    if digest(old["node"]["file"]) != old["node"]["sha256"]:
        raise ValueError("Pinned Node changed before recovery")
    artifacts = artifact_module()
    if not artifacts.verify_precleanup(old):
        raise ValueError("The completed cleanup evidence no longer verifies")
    previous = Path(old["stateDirectory"])
    npm_guard = previous / "npm-cache-verification-guard.json"
    if npm_guard.exists():
        guard = private_json(npm_guard)
        if not guard["ok"] or guard["attention_required"] or not guard["process_group_empty"]:
            raise ValueError("Prior cache verification requires reconciliation")
    output = canonical(output)
    state = output.with_suffix(".state")
    if not permitted_build_directory(state, old["owner"]["home"]):
        raise ValueError("Recovery state must remain in a managed private build root")
    spec = dict(old, stateDirectory=str(state), runDirectory=str(run), sourceCommit=source_commit(),
                initOptions=retained_reference_options(old),
                recoveredPrebuild={"spec": str(spec_file), "sha256": digest(spec_file), "stateSha256": digest(prior_state)})
    spec["code"] = {file: digest(ROOT / file) for file in old["code"].keys() | AUTH_CONTROL_FILES}
    state.mkdir(mode=0o700)
    for name in ["precleanup-result.json", "previous-package-retention.json", "rejected-recovery.json",
                 "npm-cache-verification-guard.json", "npm-cache-deferred.json"]:
        original = previous / name
        if original.exists():
            shutil.copyfile(original, state / name)
            (state / name).chmod(0o600)
    save(output, spec, spec["owner"])
    retained = ["cleanup-before", "npm-cache"]
    save(state / "runner-state.json", {"specSha256": digest(output), "completed": retained, "running": None}, spec["owner"])
    print(json.dumps({"state": stage.upper() + "_RECOVERY_PREPARED", "source": spec["sourceCommit"], "spec": str(output),
                      "retainedStages": retained, "providerCalls": 0}))


def run(spec_file, cleanup_approved, through_build=False):
    spec = private_json(spec_file)
    verify_spec(spec)
    if not cleanup_approved or (os.geteuid() != 0 and not through_build):
        raise PermissionError("This build includes authorized cleanup; run with sudo and --cleanup-approved")
    if os.geteuid() != 0:
        progress = private_json(Path(spec["stateDirectory"]) / "runner-state.json")
        if (os.geteuid() != spec["owner"]["uid"] or "cleanup-before" not in progress["completed"]
            or progress["specSha256"] != digest(spec_file) or not artifact_module().verify_precleanup(spec)):
            raise PermissionError("Owner build continuation requires verified completed root cleanup")
    require_build_terminal()
    state_dir = canonical(spec["stateDirectory"])
    fd = os.open(state_dir / "runner.lock", os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        os.close(fd)
        raise RuntimeError("This build already has a running coordinator")
    try:
        return run_locked(spec, spec_file, state_dir, through_build)
    finally:
        os.close(fd)


def run_locked(spec, spec_file, state_dir, through_build=False):
    state_file = state_dir / "runner-state.json"
    state = load(state_file) if state_file.exists() else {"specSha256": digest(spec_file), "completed": [], "running": None}
    if state["specSha256"] != digest(spec_file):
        raise ValueError("Do not replace a specification belonging to an existing run")
    artifacts = artifact_module()
    artifacts.configure(spec)
    attempt = state_dir / ("attempt-" + uuid.uuid4().hex)
    attempt.mkdir(mode=0o700)
    os.chown(attempt, spec["owner"]["uid"], spec["owner"]["gid"])

    def stage(name, action, verified=None):
        if name in state["completed"]:
            if verified is not None and not verified():
                raise ValueError("Completed stage no longer verifies: " + name)
            return
        if state.get("running") == name:
            if verified is not None and verified():
                state["completed"].append(name)
                state["running"] = None
                save(state_file, state, spec["owner"], replace=True)
                return
            raise RuntimeError("Reconcile the interrupted stage before retrying: " + name)
        state["running"] = name
        save(state_file, state, spec["owner"], replace=state_file.exists())
        print(json.dumps({"state": "STAGE_STARTING", "stage": name}), flush=True)
        try:
            action()
        except artifacts.AuditBlocked:
            # Retry a rejected initial audit only before any archival/mutation.
            if name == "cleanup-before" and not (state_dir / "rejected-recovery.json").exists():
                state["running"] = None
            save(state_file, state, spec["owner"], replace=True)
            raise
        state["completed"].append(name)
        state["running"] = None
        save(state_file, state, spec["owner"], replace=True)
        print(json.dumps({"state": "STAGE_PASSED", "stage": name}), flush=True)

    def checkpoint(command):
        args = [spec["node"]["file"], str(ROOT / "scripts/build-workflow.mjs"), command]
        if command == "init":
            args += ["--run", spec["runDirectory"]]
            for key, value in spec["initOptions"].items():
                args += ["--" + key, str(value)]
        else:
            args += ["--plan", str(Path(spec["runDirectory"]) / "plan.json")]
        env = dict(os.environ, TMPDIR=spec["bootstrapTmpdir"] if command == "init" else str(Path(spec["runDirectory"]) / "t"))
        env.setdefault("MAX_BUILD_THREADS", "4")
        env["PATH"] = str(Path(spec["node"]["file"]).parent) + os.pathsep + env.get("PATH", "/usr/bin:/bin")
        with open(attempt / (command + ".log"), "x") as stream:
            owner_command(spec, args, env=env, stdout=stream, stderr=subprocess.STDOUT)

    stage("cleanup-before", lambda: artifacts.execute("pre", spec),
          lambda: artifacts.verify_precleanup(spec))
    stage("npm-cache", lambda: artifacts.verify_npm_cache(spec))
    stage("init", lambda: checkpoint("init"), lambda: artifacts.verify_plan(spec))

    for command in CHECKPOINTS:
        stage(command, lambda command=command: checkpoint(command),
              lambda command=command: checked_receipt(spec, command, "cleanup-after" in state["completed"]))
    if through_build:
        print(json.dumps({"state": "PACKAGE_VERIFIED_CLEANUP_PENDING", "installCommand": install_command(spec),
            "cleanupCommand": shlex.join(["sudo", "python3", str(ROOT / "scripts/build-runner.py"), "run", "--spec", str(spec_file), "--cleanup-approved"]),
            "installed": False}), flush=True)
        return
    stage("cleanup-after", lambda: artifacts.execute("post", spec), lambda: artifacts.verify_postcleanup(spec))
    checkpoint("handoff")
    print(json.dumps({"state": "PACKAGE_VERIFIED_STORAGE_READY", "installCommand": install_command(spec),
                      "plan": str(Path(spec["runDirectory"]) / "plan.json"), "installed": False}), flush=True)


def resume_cleanup(spec_file, cleanup_approved):
    """Resume verified post-build cleanup without reconstructing the package."""
    if os.geteuid() != 0 or not cleanup_approved:
        raise PermissionError('Post-build cleanup recovery requires sudo and --cleanup-approved')
    original = private_json(spec_file)
    allowed = {'scripts/build-runner.py', 'scripts/lib/build_artifacts.py', 'scripts/test_build_runner.py'}
    allowed.update(root+'/skills/codex-desktop-custom-build/references/scripted-build-checkpoints.md'
        for root in ['.codex','.claude','.agents'])
    changed = set(owner_command(original, ['git','diff','--name-only',original['sourceCommit'],'HEAD'],
        stdout=subprocess.PIPE,text=True).stdout.splitlines())
    if changed - allowed:
        raise ValueError('Cleanup recovery cannot change packaged source: ' + ', '.join(sorted(changed-allowed)))
    require_build_terminal()
    control_file, spec = build_control_spec(spec_file)
    state_dir = canonical(original['stateDirectory'])
    fd = os.open(state_dir/'runner.lock', os.O_CREAT|os.O_RDWR|os.O_NOFOLLOW,0o600)
    try:
        fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
        state_file=state_dir/'runner-state.json'
        state=private_json(state_file)
        if state['specSha256']!=digest(spec_file) or state.get('running') not in {None,'cleanup-after'}:
            raise ValueError('Recovery requires this exact stopped cleanup stage')
        required=['cleanup-before','npm-cache','init',*CHECKPOINTS]
        if state['completed'] not in [required,required+['cleanup-after']]:
            raise ValueError('All package checkpoints must have completed before cleanup recovery')
        for stage in ['package','verify-package','finalize']:
            if not checked_receipt(spec,stage,True):
                raise ValueError('Completed package evidence changed: '+stage)
        artifacts=artifact_module()
        artifacts.configure(spec)
        if not artifacts.verify_postcleanup(spec):
            artifacts.execute('post',spec)
        if not artifacts.verify_postcleanup(spec):
            raise ValueError('Cleanup recovery did not verify')
        plan=load(Path(spec['runDirectory'])/'plan.json')
        install = install_command(spec)
        capacity=json.loads(owner_command(spec,[spec['node']['file'],'--input-type=module','-e',
            "import fs from 'node:fs';import{nextBuildCapacity}from'./scripts/build-workflow.mjs';console.log(JSON.stringify(nextBuildCapacity(JSON.parse(fs.readFileSync(process.argv[1])))));",
            str(Path(spec['runDirectory'])/'plan.json')],stdout=subprocess.PIPE,text=True).stdout)
        if not capacity.get('passed'):
            raise ValueError('Next-build capacity remains blocked')
        if 'cleanup-after' not in state['completed']:state['completed'].append('cleanup-after')
        state.update(running=None,cleanupControl={'file':str(control_file),'sha256':digest(control_file)})
        save(state_file,state,spec['owner'],replace=True)
        receipt=Path(spec['runDirectory'])/('cleanup-resume-'+spec['controlSourceCommit']+'.json')
        if not receipt.exists():save(receipt,dict(sourceCommit=spec['sourceCommit'],controlCommit=spec['controlSourceCommit'],packageSha256=digest(plan['deb']),capacity=capacity,providerModelPrompts=0),spec['owner'])
        print(json.dumps({'state':'PACKAGE_VERIFIED_STORAGE_READY','sourceCommit':spec['sourceCommit'],
            'controlCommit':spec['controlSourceCommit'],'installCommand':install,
            'installed':False,'providerModelPrompts':0}),flush=True)
    finally:
        os.close(fd)


def build_control_spec(spec_file):
    """Pin maintained wrapper bytes separately from the immutable consumer build."""
    original = private_json(spec_file)
    head = owner_command(original, ["git", "rev-parse", "HEAD"], stdout=subprocess.PIPE, text=True).stdout.strip()
    if original.get("controlSourceCommit")==head:
        verify_spec(original,acceptance=True)
        return Path(spec_file),original
    updated = dict(original, controlSourceCommit=head,
                   acceptanceParent={"file":str(spec_file),"sha256":digest(spec_file)})
    updated["code"] = {name:digest(ROOT/name) for name in original["code"].keys() | AUTH_CONTROL_FILES}
    verify_spec(updated, acceptance=True)
    file = Path(original["runDirectory"]) / ("build-control-" + head + ".json")
    if file.exists():
        if private_json(file) != updated:
            raise ValueError("Existing build control snapshot differs")
    else:
        save(file, updated, original["owner"])
    return file, updated
















def main():
    if sys.flags.optimize:
        raise ValueError("Do not disable artifact assertions with Python optimization")
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    create = commands.add_parser("prepare")
    inputs = create.add_mutually_exclusive_group(required=True)
    inputs.add_argument("--request")
    inputs.add_argument("--from", dest="previous_spec")
    create.add_argument("--run", dest="next_run")
    create.add_argument("--output", required=True)
    execute = commands.add_parser("run")
    execute.add_argument("--spec", required=True)
    execute.add_argument("--cleanup-approved", action="store_true")
    execute.add_argument("--through-build", action="store_true", help="Owner-only continuation after verified root cleanup; leave post-build cleanup pending")
    cleanup_recovery = commands.add_parser('resume-cleanup', help='Resume verified post-build cleanup without rebuilding')
    cleanup_recovery.add_argument('--spec', required=True)
    cleanup_recovery.add_argument('--cleanup-approved', action='store_true')
    recovery = commands.add_parser("recover-init")
    recovery.add_argument("--spec", required=True)
    recovery.add_argument("--output", required=True)
    recovery.add_argument("--run", dest="next_run")
    package_recovery = commands.add_parser("recover-package", help="Verify a completed package after a reconciled storage-only stop, without another extraction")
    package_recovery.add_argument("--spec", required=True)
    package_recovery.add_argument("--request", required=True)
    package_recovery.add_argument("--cleanup-approved", action="store_true")
    package_recovery.add_argument("--check-only", action="store_true")
    args = parser.parse_args()
    if args.command == "prepare":
        prepare(args.request, args.output, args.previous_spec, args.next_run)
    elif args.command == "run":
        run(args.spec, args.cleanup_approved, args.through_build)
    elif args.command == "recover-init":
        recover_init(args.spec, args.output, args.next_run)
    elif args.command == 'resume-cleanup':
        resume_cleanup(args.spec,args.cleanup_approved)
    elif args.command == "recover-package":
        definition = importlib.util.spec_from_file_location("build_package_recovery", ROOT / "scripts/lib/build_package_recovery.py")
        module = importlib.util.module_from_spec(definition)
        definition.loader.exec_module(module)
        module.recover(sys.modules[__name__], args.spec, args.request, args.cleanup_approved, args.check_only)


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        print(json.dumps({"state": "BUILD_STOPPED", "reason": str(error)}), file=sys.stderr)
        sys.exit(1)

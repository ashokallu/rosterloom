"""Saved-run recovery of a completed Debian payload; never rebuild or activate it."""
import fcntl
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import stat
import subprocess
import tarfile
import time


def safe_name(name):
    value = PurePosixPath(name)
    if value.is_absolute() or '..' in value.parts:
        raise ValueError('Unsafe package member')
    return str(value)


def snapshot(root):
    result = {}
    for p in sorted(root.rglob('*')):
        relative = p.relative_to(root)
        if relative.parts[0] == 'DEBIAN':
            continue
        s = p.lstat()
        if stat.S_ISREG(s.st_mode):
            with p.open('rb') as stream:
                value = hashlib.file_digest(stream, 'sha256').hexdigest()
            kind = 'file'
        elif stat.S_ISLNK(s.st_mode):
            kind, value = 'link', os.readlink(p)
        elif stat.S_ISDIR(s.st_mode):
            kind, value = 'directory', None
        else:
            raise ValueError('Special file in package staging')
        result[relative.as_posix()] = (kind, stat.S_IMODE(s.st_mode), value, s.st_size,
                                      s.st_dev, s.st_ino, s.st_mtime_ns, s.st_ctime_ns)
    return result


def verify_tar(archive, expected):
    seen, payloads = set(), {}
    for member in archive:
        name = safe_name(member.name)
        if name == '.':
            if name in seen or not member.isdir():
                raise ValueError('Invalid archive root')
            seen.add(name)
            continue
        if name in seen or name not in expected:
            raise ValueError('Duplicate or unexpected package member: ' + name)
        seen.add(name)
        kind, mode, value, size, *_ = expected[name]
        if member.uid != 0 or member.gid != 0:
            raise ValueError('Package ownership is not root')
        if member.isfile():
            actual = hashlib.file_digest(archive.extractfile(member), 'sha256').hexdigest()
            payloads[name] = (actual, member.size)
        elif member.islnk():
            actual, member_size = payloads[safe_name(member.linkname)]
            payloads[name] = (actual, member_size)
        elif member.issym():
            if kind != 'link' or value != member.linkname or mode != member.mode:
                raise ValueError('Package symlink mismatch: ' + name)
            continue
        elif member.isdir():
            if kind != 'directory' or mode != member.mode:
                raise ValueError('Package directory mismatch: ' + name)
            continue
        else:
            raise ValueError('Unsupported package member')
        if kind != 'file' or mode != member.mode or value != actual or size != payloads[name][1]:
            raise ValueError('Package file mismatch: ' + name)
    if seen - {'.'} != set(expected):
        raise ValueError('Missing package members')
    return len(expected)


def verify_payload(deb, root):
    identity = lambda s: (s.st_dev,s.st_ino,s.st_mode,s.st_uid,s.st_gid,s.st_size,s.st_mtime_ns,s.st_ctime_ns)
    before = identity(deb.stat())
    expected = snapshot(root)
    with subprocess.Popen(['dpkg-deb', '--fsys-tarfile', str(deb)], stdout=subprocess.PIPE) as process:
        try:
            with tarfile.open(fileobj=process.stdout, mode='r|') as archive:
                count = verify_tar(archive, expected)
            process.stdout.read()
        except BaseException:
            process.terminate()
            process.wait()
            raise
        if process.wait() != 0:
            raise ValueError('Debian payload stream failed')
    if snapshot(root) != expected or identity(deb.stat()) != before:
        raise ValueError('Package or staging changed during verification')
    with deb.open('rb') as stream:
        digest = hashlib.file_digest(stream, 'sha256').hexdigest()
    if identity(deb.stat()) != before:
        raise ValueError('Package changed while hashing')
    return dict(sha256=digest, entries=count, extractionPerformed=False)


def storage_only_stop(report):
    if (report.get('state') != 'resource-violation' or report.get('command_exit_code') != 0
            or report.get('attention_required') is not True or report.get('process_group_empty') is not True
            or report.get('residual_process_count') != 0 or report.get('process_group_identity_ambiguous')
            or report.get('resource_breach_source') != 'postcheck' or not report.get('preflight', {}).get('ok')
            or report.get('monitor_failure') is not None or report.get('command_signal') is not None
            or report.get('forwarded_signal') is not None
            or not report.get('postcheck', {}).get('runtime', {}).get('ok')):
        raise ValueError('Recovery requires a completed, empty, storage-only package stop')
    devices = report.get('postcheck', {}).get('storage', {}).get('filesystems', [])
    if not devices or any(not d.get('reserve_bytes_ok') or not d.get('inodes_ok') for d in devices):
        raise ValueError('Original package stop violated reserve or inode requirements')
    if not any(d.get('envelope_bytes_ok') is False for d in devices):
        raise ValueError('No storage envelope breach to reconcile')


def archive_targets(artifacts, targets, archive, manifest_file):
    """Archive once, verify every byte/metadata, then re-audit before removal."""
    if manifest_file.exists():
        record = artifacts.read_json(manifest_file)
        if record['targets'] != list(map(str, targets)) or artifacts.digest(archive) != record['sha256']:
            raise ValueError('Recovery archive binding changed')
    else:
        if archive.exists():
            raise ValueError('Reconcile incomplete archive; never overwrite it')
        rows = [artifacts.measure(p) for p in targets]
        proof = artifacts.audit(targets)
        manifests = {}
        for i, target in enumerate(targets):
            members = [target, *target.rglob('*')] if target.is_dir() else [target]
            for p in members:
                s = p.lstat()
                kind = 'symlink' if p.is_symlink() else 'file' if p.is_file() else 'directory'
                key = str(Path(str(i)) / p.relative_to(target))
                manifests[key] = dict(mode=stat.S_IMODE(s.st_mode), uid=s.st_uid, gid=s.st_gid,
                    size=s.st_size, type=kind, sha256=artifacts.digest(p) if kind == 'file' else None,
                    link=os.readlink(p) if kind == 'symlink' else None)
        with tarfile.open(archive, 'x:gz', compresslevel=1, dereference=False) as output:
            for i, target in enumerate(targets):
                output.add(target, arcname=str(i), recursive=True)
        record = dict(targets=list(map(str, targets)), rows=rows, manifests=manifests, audit=proof,
                      sha256=artifacts.digest(archive), archive=str(archive))
        artifacts.save(manifest_file, record)
    with tarfile.open(archive, 'r:gz') as stream:
        artifacts.verify_recovery_archive(stream, record['manifests'])
    remaining = [p for p in targets if p.exists()]
    artifacts.audit(remaining)
    artifacts.updater(remaining)
    for p in remaining:
        i = targets.index(p)
        for key, expected in record['manifests'].items():
            if key.split('/')[0] != str(i):
                continue
            q = p.joinpath(*PurePosixPath(key).parts[1:])
            s = q.lstat()
            if (stat.S_IMODE(s.st_mode), s.st_uid, s.st_gid) != (expected['mode'], expected['uid'], expected['gid']):
                raise ValueError('Archived target metadata changed')
            if expected['type'] == 'file' and (not stat.S_ISREG(s.st_mode) or artifacts.digest(q) != expected['sha256']):
                raise ValueError('Archived file changed')
            if expected['type'] == 'symlink' and (not stat.S_ISLNK(s.st_mode) or os.readlink(q) != expected['link']):
                raise ValueError('Archived symlink changed')
            if expected['type'] == 'directory' and not stat.S_ISDIR(s.st_mode):
                raise ValueError('Archived directory changed')
        live_members = [p, *p.rglob('*')] if p.is_dir() else [p]
        if {str(Path(str(i)) / q.relative_to(p)) for q in live_members} != {k for k in record['manifests'] if k.split('/')[0] == str(i)}:
            raise ValueError('Archived target membership changed')
    artifacts.audit(remaining)
    artifacts.remove([r for r in record['rows'] if Path(r['path']).exists()])
    return record


def terminal_control_failure(guard, prior_control, control):
    return (guard.get('state') == 'command-failed' and guard.get('command_exit_code') not in {None, 0}
            and guard.get('process_group_empty') is True and guard.get('residual_process_count') == 0
            and guard.get('attention_required') is False and prior_control != control)


def verify_staged_asars(app, staged_app, digest):
    for name in ("app.asar", "webview.asar"):
        clean = app / "resources" / name
        staged = staged_app / "resources" / name
        if not all(path.is_file() and not path.is_symlink() for path in (clean, staged)) or digest(clean) != digest(staged):
            raise ValueError(f"Staged ASAR differs from clean build: {name}")


def recover(runner, spec_file, request_file, approved, check_only=False):
    if not approved or os.geteuid() != 0:
        raise PermissionError('Package recovery cleanup requires sudo and --cleanup-approved')
    runner.require_build_terminal()
    spec, request = runner.private_json(spec_file), runner.private_json(request_file)
    root, run = runner.ROOT, Path(spec['runDirectory'])
    control = runner.owner_command(spec, ['git','rev-parse','HEAD'], stdout=subprocess.PIPE,text=True).stdout.strip()
    if runner.owner_command(spec, ['git','status','--porcelain=v1'],stdout=subprocess.PIPE,text=True).stdout.strip():
        raise ValueError('Commit recovery controls before execution')
    allowed = {'scripts/build-runner.py', 'scripts/lib/build_package_recovery.py',
               'scripts/build-package-recovery.mjs', 'scripts/test_build_package_recovery.py',
               'scripts/ci/custom-build-guard.test.js', 'scripts/test_build_runner.py'}
    allowed.update(str(p.relative_to(root)) for runtime in ['.codex', '.agents', '.claude'] for p in [
        root/runtime/'skills/codex-desktop-custom-build/scripts/check-build-space.js',
        root/runtime/'skills/codex-desktop-custom-build/scripts/run-guarded-command.js',
        root/runtime/'skills/codex-desktop-custom-build/references/build-space-guard.md',
        root/runtime/'skills/codex-desktop-custom-build/references/scripted-build-checkpoints.md'])
    changed = runner.owner_command(spec,['git','diff','--name-only',spec['sourceCommit'],control],stdout=subprocess.PIPE,text=True).stdout.splitlines()
    if set(changed) - allowed:
        raise ValueError('Payload source changed; package recovery cannot relabel it')
    for file, sha in spec['code'].items():
        old = runner.owner_command(spec,['git','show',spec['sourceCommit']+':'+file],stdout=subprocess.PIPE).stdout
        if hashlib.sha256(old).hexdigest() != sha or file not in allowed and runner.digest(root/file) != sha:
            raise ValueError('Frozen runner code changed outside recovery controls')
    for value in spec['inputs'].values():
        if runner.digest(value['file']) != value['sha256']:
            raise ValueError('Frozen build input changed')
    if runner.digest(spec['node']['file']) != spec['node']['sha256']:
        raise ValueError('Pinned Node changed')
    current = dict(spec,controlSourceCommit=control,code={file:runner.digest(root/file) for file in spec['code']})
    runner.verify_spec(current,acceptance=True)
    plan = runner.load(run/'plan.json')
    if plan['pin']['commit'] != spec['sourceCommit'] or plan['run'] != str(run):
        raise ValueError('Recovery plan/source mismatch')
    storage_only_stop(runner.load(run/'package-guard.json'))
    artifacts = runner.artifact_module(); artifacts.configure(spec)
    stage, verification = Path(plan['packageRoot']), Path(plan['work'])/'verify'
    if not stage.exists() and (run/'package-recovery/accepted.json').exists():
        # A later successful handoff may have replaced the tree with its manifest.
        package = runner.load(run/'package.json')
        if artifacts.verification_reclaimed(run, package):
            if not runner.digest(plan['deb']) == package['sha256'] == request['packageSha256']:
                raise ValueError('Recovery package digest differs from approved input')
            print(json.dumps({'state':'PACKAGE_RECOVERY_ALREADY_VERIFIED','package':plan['deb'],
                             'sha256':package['sha256'],'providerModelPrompts':0,'installed':False}),flush=True)
            return
    if stage.exists() == verification.exists():
        raise ValueError('Expected exactly one package staging/verification tree')
    source = stage if stage.exists() else verification
    if source.resolve() != source or source.is_symlink():
        raise ValueError('Unsafe payload root')
    locks = []
    try:
        for p in [Path(spec['stateDirectory'])/'runner.lock', run/'package-recovery.lock']:
            fd = os.open(p, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
            locks.append(fd); fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        evidence = run/'package-recovery'
        evidence.mkdir(mode=0o700, exist_ok=True)
        os.chown(evidence, spec['owner']['uid'], spec['owner']['gid'])
        for previous in evidence.glob('check-*/guard.json'):
            g=runner.load(previous)
            if not g.get('ok') and g.get('state') != 'preflight-blocked':
                prior_control=runner.load(previous.parent/'config.json')['controlCommit']
                if not terminal_control_failure(g,prior_control,control):
                    raise ValueError('Reconcile failed recovery guard before another attempt: '+str(previous))
                reconciliation=previous.parent/('reconciled-'+control+'.json')
                if not reconciliation.exists():
                    runner.save(reconciliation,dict(guardSha256=runner.digest(previous),
                        previousControlCommit=prior_control,controlCommit=control,
                        reason='Terminal command failure; no remaining processes; committed recovery controls changed'),spec['owner'])
        audit = verify_payload(Path(plan['deb']), source)
        if audit['sha256'] != request['packageSha256']:
            raise ValueError('Recovery package digest differs from approved input')
        accepted_file=evidence/'accepted.json'
        if accepted_file.exists():
            accepted=runner.load(accepted_file)
            pkg=accepted['receipts']['package']
            if (pkg['sha256'] != audit['sha256'] or pkg['packageTreeSha256'] != artifacts.tree(verification)
                    or pkg['planSha256'] != runner.digest(run/'plan.json')
                    or runner.digest(accepted['guardFile']) != pkg['recoveryGuardSha256']):
                raise ValueError('Accepted recovery evidence changed')
            publish_receipts(runner,run,accepted['receipts'],spec['owner'])
            print(json.dumps({'state':'PACKAGE_RECOVERY_ALREADY_VERIFIED','package':plan['deb'],
                             'sha256':audit['sha256'],'providerModelPrompts':0,'installed':False}),flush=True)
            return
        targets = [runner.canonical(p) for p in request['cleanupTargets']]
        if len(set(targets)) != len(targets) or any(a in b.parents or b in a.parents for i,a in enumerate(targets) for b in targets[i+1:]):
            raise ValueError('Duplicate or overlapping cleanup targets')
        old = Path(spec['previousRun'])/'work/verify'
        app = Path(plan['app'])
        protected = [Path(p) for p in spec['protectedPaths']] + [source, Path(plan['deb']), root/'.git']
        for value in spec['inputs'].values(): protected.append(Path(value['file']))
        for p in targets:
            if p not in {old, app} and not p.is_relative_to(Path(spec['owner']['home'])/'.cache/codex-desktop-dev'):
                raise ValueError('Cleanup target outside managed build artifacts')
            if any(p == q or p in q.parents or q in p.parents for q in protected):
                raise ValueError('Cleanup overlaps a protected input')
            if p.exists() and (p.is_symlink() or any(q.name == '.git' for q in p.rglob('.git'))):
                raise ValueError('Cleanup may not remove Git history')
        if check_only:
            if artifacts.tree(app) != runner.load(run/'app.json')['appTreeSha256']:
                raise ValueError('Clean app differs from completed build')
            verify_staged_asars(app, source/'opt/rosterloom', runner.digest)
            if runner.digest(spec['rollback']['file']) != spec['rollback']['sha256']:
                raise ValueError('Retained rollback package changed')
            proof=artifacts.audit(targets);artifacts.updater(targets)
            print(json.dumps({'state':'PACKAGE_RECOVERY_PREFLIGHT_PASSED',**audit,
                'allocation':artifacts.reclaimable_allocation(targets),'audit':proof,'deleted':False,'providerModelPrompts':0}),flush=True)
            return
        initial = evidence/'initial.json'
        if not initial.exists():
            if artifacts.tree(app) != runner.load(run/'app.json')['appTreeSha256']:
                raise ValueError('Clean app differs from completed build')
            verify_staged_asars(app, source/'opt/rosterloom', runner.digest)
            if runner.digest(spec['rollback']['file']) != spec['rollback']['sha256']:
                raise ValueError('Retained rollback package changed')
            artifacts.save(initial, dict(**audit, appTreeSha256=runner.load(run/'app.json')['appTreeSha256'],
                failedGuardSha256=runner.digest(run/'package-guard.json'), planSha256=runner.digest(run/'plan.json'),
                sourceCommit=spec['sourceCommit'], specSha256=runner.digest(spec_file), requestSha256=runner.digest(request_file)))
        original = runner.load(initial)
        if (original['sha256'] != audit['sha256'] or original['requestSha256'] != runner.digest(request_file)
                or original['planSha256'] != runner.digest(run/'plan.json')
                or original['failedGuardSha256'] != runner.digest(run/'package-guard.json')):
            raise ValueError('Recovery identity changed')
        archive = Path(spec['recoveryDirectory'])/(run.name+'-package-recovery.tar.gz')
        inventory_file=evidence/'artifact-inventory.json'
        if not inventory_file.exists(): artifacts.inventory(inventory_file)
        print(json.dumps({'state':'RECOVERY_ARCHIVE_STARTING','targets':list(map(str,targets))}),flush=True)
        before = artifacts.free()
        record = archive_targets(artifacts, targets, archive, evidence/'archive.json')
        print(json.dumps({'state':'RECOVERY_CLEANUP_COMPLETE','freeBytes':artifacts.free(),'reclaimedBytes':artifacts.free()-before,'archive':str(archive)}),flush=True)
        if stage.exists():
            artifacts.audit([stage])
            if (stage/'DEBIAN').exists(): os.rename(stage/'DEBIAN', evidence/'DEBIAN')
            os.rename(stage, verification)
        attempt = evidence/('check-'+str(time.time_ns())); attempt.mkdir(mode=0o700)
        os.chown(attempt,spec['owner']['uid'],spec['owner']['gid'])
        config = dict(planFile=str(run/'plan.json'), specFile=str(spec_file), requestFile=str(request_file),
                      evidence=str(attempt), controlCommit=control, packageSha256=audit['sha256'])
        runner.save(attempt/'config.json',config,spec['owner'])
        skill=root/'.codex/skills/codex-desktop-custom-build'
        env=dict(os.environ,TMPDIR=plan['tmp'])
        runner.owner_command(spec,[spec['node']['file'],skill/'scripts/socket-workspace.mjs','--check',plan['tmp']],env=env)
        argv=[spec['node']['file'],skill/'scripts/run-guarded-command.js','--phase','package-recovery-verification','--repo',root,
            '--role','tmpdir='+plan['tmp'],'--role','eval_workspace='+str(attempt), '--role','final_deb='+plan['deb'],
            '--role','staged_payload='+str(verification),'--log-file',attempt/'verification.log',
            '--app-root',plan['runningApp'],'--require-running','--',spec['node']['file'],root/'scripts/build-package-recovery.mjs',attempt/'config.json']
        process=runner.owner_command(spec,argv,env=env,stdout=subprocess.PIPE,text=True,check=False)
        guard=json.loads(process.stdout); runner.save(attempt/'guard.json',guard,spec['owner'])
        if process.returncode or not guard.get('ok') or guard.get('attention_required') or not guard.get('process_group_empty'):
            raise ValueError('Recovery verification stopped; inspect '+str(attempt))
        final_audit=verify_payload(Path(plan['deb']),verification)
        if final_audit != audit:
            raise ValueError('Verified package changed')
        detail=runner.load(attempt/'detail.json')
        binding=dict(schemaVersion=1,planSha256=runner.digest(run/'plan.json'),sourceCommit=spec['sourceCommit'],ok=True)
        package=dict(binding,stage='package',sha256=audit['sha256'],packageTreeSha256=artifacts.tree(verification),
                     recoveredFrom=str(run/'package-guard.json'),recoveryGuardSha256=runner.digest(attempt/'guard.json'))
        receipts=dict(package=package,verification=dict(binding,stage='verification',**detail),
            finalization=dict(binding,stage='finalization',retainedPackage=plan['deb'],sha256=audit['sha256'],scratchRetainedForEvidence=str(verification),cleanupPerformed=True))
        runner.save(accepted_file,dict(receipts=receipts,guardFile=str(attempt/'guard.json')),spec['owner'])
        publish_receipts(runner,run,receipts,spec['owner'])
        runner.save(attempt/'completion.json',dict(binding,state='PACKAGE_RECOVERY_VERIFIED',**final_audit,
            controlCommit=control,archiveSha256=record['sha256'],originalGuardUnchanged=True),spec['owner'])
        print(json.dumps({'state':'PACKAGE_RECOVERY_VERIFIED','package':plan['deb'],'sha256':audit['sha256'],
                         'freeBytes':artifacts.free(),
                         'providerModelPrompts':0,'installed':False}),flush=True)
    finally:
        for fd in locks: os.close(fd)


def publish_receipts(runner,run,receipts,owner):
    for name,value in receipts.items():
        if name not in {'package','verification','finalization'}:
            raise ValueError('Unexpected recovery receipt')
        file=run/(name+'.json')
        if file.exists():
            if runner.load(file)!=value: raise ValueError('Existing recovery receipt differs: '+name)
        else: runner.save(file,value,owner)

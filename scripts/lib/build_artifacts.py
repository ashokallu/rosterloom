"""Owned build-artifact lifecycle. The public entrypoint is build-runner.py."""
import pathlib, os, sys, json, subprocess, hashlib, shutil, stat, time, tarfile, pwd

class AuditBlocked(RuntimeError):

    def __init__(self, report):
        self.report = report
        super().__init__('Live references or unknown process state block selected cleanup targets: ' + json.dumps(report))

def read_json(file):
    with open(file) as stream:
        return json.load(stream)

def configure(spec):
    global SPEC, REPO, EVID, RUN, OLD, NODE, SKILL, HEAD, UID, GID, RECOVERY
    SPEC = spec
    REPO = pathlib.Path(spec['repository'])
    EVID = pathlib.Path(spec['stateDirectory'])
    RUN = pathlib.Path(spec['runDirectory'])
    OLD = pathlib.Path(spec['previousRun'])
    NODE = spec['node']['file']
    SKILL = REPO / '.codex/skills/codex-desktop-custom-build'
    HEAD = spec.get('controlSourceCommit', spec['sourceCommit'])
    UID = spec['owner']['uid']
    GID = spec['owner']['gid']
    RECOVERY = pathlib.Path(spec['recoveryDirectory'])

def owner_argv(args):
    if os.geteuid() == UID:
        return list(map(str, args))
    assert os.geteuid() == 0, 'A different user cannot run this owner workflow'
    return ['/usr/sbin/runuser', '-u', pwd.getpwuid(UID).pw_name, '--', *map(str, args)]

def owner(args, **kw):
    return subprocess.run(owner_argv(args), cwd=REPO, check=True, **kw)

def owner_output(args):
    return subprocess.check_output(owner_argv(args), cwd=REPO, text=True)

def digest(p):
    h = hashlib.sha256()
    with open(p, 'rb') as f:
        while (b := f.read(4 * 1024 * 1024)):
            h.update(b)
    return h.hexdigest()

def recovery_members(archive):
    # tar.add emits hardlinks to earlier members. Re-reading their payload via
    # extractfile rewinds gzip, potentially decompressing gigabytes per link.
    verified, seen = {}, set()
    for member in archive:
        assert member.name not in seen, 'Duplicate recovery member'
        seen.add(member.name)
        value = None
        if member.isfile():
            value = hashlib.file_digest(archive.extractfile(member), 'sha256').hexdigest()
        elif member.islnk():
            assert member.linkname in verified, 'Recovery hardlink target is not previously verified'
            value = verified[member.linkname]
        if value is not None:
            verified[member.name] = value
        yield member, value

def verify_recovery_archive(archive, manifests):
    seen = set()
    for member, content_hash in recovery_members(archive):
        key = member.name.rstrip('/')
        expected = manifests[key]
        seen.add(key)
        assert (member.mode, member.uid, member.gid) == (expected['mode'], expected['uid'], expected['gid'])
        assert ((member.isfile() or member.islnk()) and expected['type'] == 'file' or
                member.issym() and expected['type'] == 'symlink' or
                member.isdir() and expected['type'] == 'directory')
        if member.isfile() or member.islnk():
            assert content_hash == expected['sha256']
        if member.issym():
            assert member.linkname == expected['link']
    assert seen == set(manifests)

def reclaimable_allocation(targets):
    assert not any(a == b or a in b.parents or b in a.parents
                   for i, a in enumerate(targets) for b in targets[i + 1:])
    inodes, directories = {}, 0
    for target in targets:
        for entry in [target, *target.rglob('*')]:
            info = entry.lstat()
            if stat.S_ISDIR(info.st_mode):
                directories += info.st_blocks * 512
                continue
            identity = (info.st_dev, info.st_ino)
            if identity not in inodes:
                inodes[identity] = [0, info.st_nlink, info.st_blocks * 512]
            inodes[identity][0] += 1
    assert all(count <= links for count, links, _ in inodes.values())
    allocated = directories + sum(size for _, _, size in inodes.values())
    reclaimable = directories + sum(size for count, links, size in inodes.values() if count == links)
    return dict(allocatedBytes=allocated, reclaimableBytes=reclaimable,
                externallyLinkedBytes=allocated - reclaimable)

def save(p, x):
    with open(p, 'x') as f:
        json.dump(x, f, indent=2)
    os.chmod(p, 384)
    os.chown(p, UID, GID)

def under(p, r):
    return p == str(r) or p.startswith(str(r) + '/')

def free():
    s = os.statvfs(REPO)
    return s.f_bavail * s.f_frsize

def source():
    assert owner_output(['git', 'rev-parse', 'HEAD']).strip() == HEAD
    assert not owner_output(['git', 'status', '--porcelain=v1']).strip()

def audit(targets, processes=None):
    refs = []
    mounts = set()
    jobs = []
    unknown = []
    names = {'make', 'cargo', 'dpkg', 'dpkg-deb', 'fakeroot', 'install.sh', 'build-workflow.mjs', 'run-guarded-command.js', 'runtime-handover.mjs', 'backend-batch.mjs', 'backend-admit.mjs', 'apt', 'apt-get'}
    for proc in pathlib.Path('/proc').iterdir() if processes is None else [pathlib.Path('/proc') / str(pid) for pid in processes]:
        if not proc.name.isdigit():
            continue
        try:
            for k in ['cwd', 'exe']:
                try:
                    v = os.readlink(proc / k).removesuffix(' (deleted)')
                except FileNotFoundError:
                    continue
                if any((under(v, p) for p in targets)):
                    refs.append([int(proc.name), k, v])
            for fd in (proc / 'fd').iterdir():
                try:
                    v = os.readlink(fd).removesuffix(' (deleted)')
                except FileNotFoundError:
                    continue
                if any((under(v, p) for p in targets)):
                    refs.append([int(proc.name), 'fd', v])
            for line in (proc / 'maps').read_text().splitlines():
                parts = line.split(maxsplit=5)
                if len(parts) == 6 and any((under(parts[5].removesuffix(' (deleted)'), p) for p in targets)):
                    refs.append([int(proc.name), 'mapping', parts[5]])
            for line in (proc / 'mountinfo').read_text().splitlines():
                for v in line.split()[3:5]:
                    v = v.replace('\\040', ' ')
                    if any((under(v, p) for p in targets)):
                        mounts.add(v)
            arguments = [v.decode(errors='replace') for v in (proc / 'cmdline').read_bytes().split(b'\x00') if v]
            for v in arguments:
                if v.startswith('/') and any((under(v, p) for p in targets)):
                    refs.append([int(proc.name), 'argument', v])
            if any((os.path.basename(v) in names for v in arguments)):
                jobs.append(int(proc.name))
        except (FileNotFoundError, ProcessLookupError):
            pass
        except OSError as e:
            try:
                zombie = 'State:\tZ' in (proc / 'status').read_text() and (not list((proc / 'fd').iterdir())) and (not (proc / 'maps').read_bytes()) and (not (proc / 'cwd').exists()) and (not (proc / 'exe').exists())
            except OSError:
                zombie = False
            if proc.exists() and (not zombie):
                unknown.append([int(proc.name), e.errno])
    if refs or mounts or jobs or unknown:
        raise AuditBlocked(dict(references=refs, mounts=sorted(mounts), jobs=jobs, unknown=unknown))
    return dict(openReferences=refs, mounts=sorted(mounts), jobs=jobs, unknown=unknown)

def updater(targets):
    x = json.loads(owner_output(['/usr/bin/rosterloom-update-manager', 'status', '--json']))
    assert x['status'] == 'idle' and (not x.get('install_transaction')) and (not x.get('manual_recovery_required'))
    for p in x.get('artifact_paths', {}).values():
        if isinstance(p, str):
            assert not any((under(p, t) for t in targets))
    return x

def inventory(file):
    with open(file, 'x') as f:
        owner(['bash', SKILL / 'scripts/inventory-build-artifacts.sh'], stdout=f)
    os.chown(file, UID, GID)

def measure(p):
    s = p.lstat()
    assert not p.is_symlink() and p.resolve() == p and (s.st_uid == UID)
    assert p.name != '.git' and not any((q.name == '.git' for q in p.rglob('.git')))
    if p.is_relative_to(REPO):
        assert not owner_output(['git', 'ls-files', '--', str(p.relative_to(REPO))]).strip()
        owner(['git', 'check-ignore', '--quiet', p])
    return dict(path=str(p), device=s.st_dev, inode=s.st_ino, allocatedBytes=int(subprocess.check_output(['du', '-s', '-B1', str(p)], text=True).split()[0]), trackedFiles=0, openDescriptors=0, cwdHolders=0, mounts=0)

def remove(rows):
    for row in rows:
        p = pathlib.Path(row['path'])
        s = p.lstat()
        assert (s.st_dev, s.st_ino) == (row['device'], row['inode'])
        if p.is_dir():
            shutil.rmtree(p)
        else:
            p.unlink()
        assert not p.exists()

def tree(root):
    module = pathlib.Path(__file__).with_name('build-workflow.mjs').as_uri()
    return owner_output([NODE, '--input-type=module', '-e', 'const{treeDigest}=await import(process.argv[1]);console.log(treeDigest(process.argv[2]));', module, root]).strip()

def bind():
    source()
    for file in SPEC.get('evidenceGuards', []):
        g = read_json(file)
        assert g['ok'] and g['process_group_empty'] and (not g['attention_required'])

def verify_plan(spec):
    file = pathlib.Path(spec['runDirectory']) / 'plan.json'
    if not file.exists():
        return False
    plan = read_json(file)
    if plan.get('pin', {}).get('commit') != spec['sourceCommit'] or plan.get('run') != spec['runDirectory']:
        return False
    module = pathlib.Path(__file__).with_name('build-workflow.mjs').as_uri()
    owner_output([spec['node']['file'], '--input-type=module', '-e', "import fs from 'node:fs';const{assertPlanPaths}=await import(process.argv[1]);assertPlanPaths(JSON.parse(fs.readFileSync(process.argv[2])),process.argv[3]);", module, file, spec['repository']])
    return True

def verification_reclaimed(run, package):
    """Whether a successful handoff replaced the unpacked copy with its manifest."""
    run = pathlib.Path(run)
    record_file, manifest = run / 'verification-reclaim.json', run / 'verified-payload-manifest.json'
    if not record_file.exists():
        return False
    record = read_json(record_file)
    assert record.get('ok') is True and record.get('stage') == 'verification-reclaim' and record.get('planSha256') == digest(run / 'plan.json') and record.get('packageTreeSha256') == package['packageTreeSha256'] and not manifest.is_symlink() and digest(manifest) == package['packageTreeSha256'], 'Reclaimed verification evidence changed'
    return True

def verification_intact(run, package):
    return verification_reclaimed(run, package) or tree(pathlib.Path(run) / 'work/verify') == package['packageTreeSha256']

def verify_precleanup(spec):
    configure(spec)
    result = EVID / 'precleanup-result.json'
    retention = EVID / 'previous-package-retention.json'
    if not result.exists() or not retention.exists():
        return False
    if any((pathlib.Path(p).exists() for p in spec['initialCleanup'])):
        return False
    recovery = read_json(EVID / 'rejected-recovery.json')
    if digest(pathlib.Path(recovery['archive'])) != recovery['sha256']:
        return False
    previous = read_json(retention)
    return digest(pathlib.Path(previous['recovery'])) == previous['sha256']

def verify_postcleanup(spec):
    configure(spec)
    result = RUN / 'cleanup-result.json'
    dedup = RUN / 'verification-deduplication.json'
    if not result.exists() or not dedup.exists():
        return False
    if not verify_plan(spec):
        return False
    plan = read_json(RUN / 'plan.json')
    package = read_json(RUN / 'package.json')
    return digest(pathlib.Path(plan['deb'])) == package['sha256'] and verification_intact(RUN, package) and (not pathlib.Path(plan['app']).exists()) and (not pathlib.Path(plan['packageRoot']).exists())

def protected_hardlink_inodes(allpaths):
    protected = set()
    for identity, paths in allpaths.items():
        current = paths[0].stat()
        assert (current.st_dev, current.st_ino) == identity, 'Verification inode changed'
        assert current.st_nlink >= len(paths), 'Verification links changed'
        if current.st_nlink > len(paths):
            protected.add(identity)
    return protected

def construction_already_removed(result_file, package, verification, targets):
    if not result_file.exists():
        return False
    prior = read_json(result_file)
    assert prior['state'] == 'BUILD_CONSTRUCTION_REMOVED'
    assert prior['keptPackage'] == package and prior['keptVerification'] == str(verification)
    assert all(not os.path.lexists(row['path']) for row in prior['targets']), 'Removed construction target reappeared'
    assert all(not os.path.lexists(t) for t in targets), 'Unrecorded construction target remains'
    return True

def verify_npm_cache(spec):
    configure(spec)
    cache = pathlib.Path(spec['owner']['home']) / '.npm/_cacache'
    if not spec.get('npmCli') or not cache.exists():
        return
    try:
        proof = audit([cache])
    except AuditBlocked as error:
        save(EVID / 'npm-cache-deferred.json', dict(state='ACTIVE_CACHE_PRESERVED', target=str(cache), audit=error.report))
        return
    logs = EVID / 'npm-verification-logs'
    logs.mkdir(mode=448, exist_ok=True)
    os.chown(logs, UID, GID)
    tmp = SPEC['bootstrapTmpdir']
    env = dict(os.environ, TMPDIR=tmp, NPM_CONFIG_UPDATE_NOTIFIER='false')
    args = [NODE, SKILL / 'scripts/run-guarded-command.js', '--phase', 'js-skill-validation', '--repo', REPO, '--role', 'tmpdir=' + tmp, '--role', 'eval_workspace=' + str(cache), '--log-file', EVID / 'npm-cache-verification.log', '--', NODE, SPEC['npmCli'], 'cache', 'verify', '--cache', str(cache.parent), '--logs-dir', str(logs)]
    result = owner(args, env=env, stdout=subprocess.PIPE, text=True)
    guard = json.loads(result.stdout)
    save(EVID / 'npm-cache-verification-guard.json', guard)
    assert guard['ok'] and guard['process_group_empty'] and (not guard['attention_required'])

def retain_previous_package():
    oldpkg = read_json(OLD / 'package.json')
    assert verification_intact(OLD, oldpkg)
    olddeb = pathlib.Path(read_json(OLD / 'plan.json')['deb'])
    recovery = RECOVERY / olddeb.name
    assert olddeb.is_file() and digest(olddeb) == oldpkg['sha256']
    assert not recovery.is_symlink() and recovery != olddeb
    if recovery.exists():
        assert recovery.is_file() and digest(recovery) == oldpkg['sha256'], 'Recovery package differs'
    else:
        with open(olddeb, 'rb') as source, open(recovery, 'xb') as destination:
            shutil.copyfileobj(source, destination)
            destination.flush()
            os.fsync(destination.fileno())
        assert digest(recovery) == oldpkg['sha256']
    proof = audit([olddeb, recovery])
    before = free()
    if olddeb.is_symlink():
        assert olddeb.resolve() == recovery.resolve(), 'Existing package link points elsewhere'
        row = dict(path=str(olddeb), alreadyRetained=True)
    else:
        row = measure(olddeb)
        temporary = olddeb.with_name(olddeb.name + '.retaining-' + str(os.getpid()))
        assert not os.path.lexists(temporary)
        os.symlink(recovery, temporary)
        current = olddeb.lstat()
        assert (current.st_dev, current.st_ino) == (row['device'], row['inode'])
        os.replace(temporary, olddeb)
    assert digest(olddeb) == oldpkg['sha256']
    save(EVID / 'previous-package-retention.json', dict(state='PREVIOUS_PACKAGE_RETAINED_ON_SHARED_DISK', **proof, original=row, recovery=str(recovery), sha256=oldpkg['sha256'], originalCommandPathRetainedAsSymlink=True, reclaimedBytes=free() - before))

def execute(mode, spec):
    configure(spec)
    assert mode in ['pre', 'post']
    if mode == 'pre':
        assert not spec.get('controlSourceCommit'), 'Maintenance control cannot perform pre-build cleanup'
        bind()
        assert not RUN.exists()
        inventory(EVID / ('cleanup-before-' + str(time.time_ns()) + '.json'))
        targets = [pathlib.Path(p) for p in SPEC['initialCleanup']]
        from importlib.util import spec_from_file_location, module_from_spec
        definition = spec_from_file_location('saved_build_runner', pathlib.Path(__file__).parent.parent / 'build-runner.py')
        runner = module_from_spec(definition)
        definition.loader.exec_module(runner)
        runner.validate_targets(targets, spec)
        rows = [measure(p) for p in targets]
        allocation = reclaimable_allocation(targets)
        print(json.dumps(dict(state='CLEANUP_RECLAIM_ESTIMATE', **allocation)), flush=True)
        proof = audit(targets)
        up = updater(targets)
        rollback = pathlib.Path(SPEC['rollback']['file'])
        assert digest(rollback) == SPEC['rollback']['sha256']
        archive = RECOVERY / (RUN.name + '-discarded-inputs.tar.gz')
        assert not archive.exists()
        manifests = {}
        for i, p in enumerate(targets):
            for q in [p, *p.rglob('*')]:
                s = q.lstat()
                key = str(pathlib.Path(str(i)) / q.relative_to(p))
                manifests[key] = dict(mode=stat.S_IMODE(s.st_mode), uid=s.st_uid, gid=s.st_gid, size=s.st_size, type='file' if q.is_file() and (not q.is_symlink()) else 'symlink' if q.is_symlink() else 'directory', sha256=digest(q) if q.is_file() and (not q.is_symlink()) else None, link=os.readlink(q) if q.is_symlink() else None)
        with tarfile.open(archive, 'x:gz', compresslevel=1, dereference=False) as tar:
            for i, p in enumerate(targets):
                tar.add(p, arcname=str(i), recursive=True)
        with tarfile.open(archive, 'r:gz') as tar:
            verify_recovery_archive(tar, manifests)
        print(json.dumps({'state': 'DISCARDED_INPUT_ARCHIVE_VERIFIED', 'archive': str(archive)}), flush=True)
        save(EVID / 'rejected-recovery.json', dict(archive=str(archive), sha256=digest(archive), files=manifests, targets=rows))
        audit(targets)
        save(EVID / 'precleanup-audit.json', dict(**proof, updater=up, targets=rows, archive=str(archive), allocation=allocation))
        before = free()
        remove(rows)
        bind()
        save(EVID / 'precleanup-result.json', dict(state='DISCARDED_INPUT_TRIALS_REMOVED', reclaimedBytes=free() - before, freeAfterBytes=free(), archive=str(archive), dockerTouched=False))
        retain_previous_package()
        print(json.dumps({'state': 'PREBUILD_CLEANUP_COMPLETE', 'freeBytes': free()}), flush=True)
    else:
        assert verify_plan(spec), 'Build plan paths or source identity changed'
        bind()
        p = read_json(RUN / 'plan.json')
        pkg = read_json(RUN / 'package.json')
        assert p['pin']['commit'] == SPEC['sourceCommit'] and digest(pathlib.Path(p['deb'])) == pkg['sha256']
        verification = pathlib.Path(p['work']) / 'verify'
        assert tree(verification) == pkg['packageTreeSha256']
        targets = [pathlib.Path(p['app']), pathlib.Path(p['packageRoot'])]
        targets.extend(pathlib.Path(p['tmp']).iterdir())
        protected = [verification, pathlib.Path(p['deb']), pathlib.Path('/opt/rosterloom'), pathlib.Path(SPEC['owner']['home']) / '.local/state/rosterloom',
                     pathlib.Path(SPEC['owner']['home']) / '.local/state/codex-desktop',
                     REPO / 'linux-features/features.json']
        protected.extend((pathlib.Path(p) for p in SPEC.get('protectedPaths', [])))
        for t in targets:
            assert not any((under(str(q), t) or under(str(t), q) for q in protected))
        result_file = RUN / 'cleanup-result.json'
        if not construction_already_removed(result_file, p['deb'], verification, targets):
            rows = [measure(t) for t in targets]
            proof = audit(targets)
            up = updater(targets)
            save(RUN / 'cleanup-audit.json', dict(**proof, updater=up, targets=rows))
            before = free()
            remove(rows)
            save(result_file, dict(state='BUILD_CONSTRUCTION_REMOVED', targets=rows, reclaimedBytes=free() - before, freeAfterBytes=free(), keptPackage=p['deb'], keptVerification=str(verification)))
        oldverify = OLD / 'work/verify'
        oldpkg = read_json(OLD / 'package.json')
        assert verification_intact(OLD, oldpkg)
        oldpresent = not verification_reclaimed(OLD, oldpkg)
        roots = [oldverify, verification] if oldpresent else [verification]
        proof = audit(roots)
        groups = {}
        allpaths = {}
        for root in roots:
            for q in root.rglob('*'):
                s = q.lstat()
                if not stat.S_ISREG(s.st_mode):
                    continue
                assert q.resolve() == q
                allpaths.setdefault((s.st_dev, s.st_ino), []).append(q)
                attrs = tuple(((k, os.getxattr(q, k)) for k in sorted(os.listxattr(q))))
                key = (s.st_dev, s.st_size, s.st_mode, s.st_uid, s.st_gid, digest(q), attrs)
                groups.setdefault(key, []).append((q, s))
        protected = protected_hardlink_inodes(allpaths)
        before = free()
        linked = []
        skipped = 0
        for key, group in groups.items():
            if any((s.st_dev, s.st_ino) in protected for _, s in group):
                skipped += len(group)
                continue
            anchor = group[0][0]
            for q, s in group[1:]:
                if q.stat().st_ino == anchor.stat().st_ino:
                    continue
                now = q.lstat()
                assert (now.st_dev, now.st_ino, now.st_size, now.st_mtime_ns) == (s.st_dev, s.st_ino, s.st_size, s.st_mtime_ns)
                tmp = q.with_name(q.name + '.dedup-' + str(os.getpid()))
                assert not tmp.exists()
                os.link(anchor, tmp)
                os.replace(tmp, q)
                linked.append(dict(path=str(q), anchor=str(anchor), originalMtimeNs=s.st_mtime_ns, sharedMtimeNs=anchor.stat().st_mtime_ns))
        assert (not oldpresent or tree(oldverify) == oldpkg['packageTreeSha256']) and tree(verification) == pkg['packageTreeSha256']
        dedup_file = RUN / 'verification-deduplication.json'
        if dedup_file.exists():
            assert read_json(dedup_file)['newTreeSha256'] == pkg['packageTreeSha256']
        else:
            save(dedup_file, dict(state='RETAINED_VERIFICATIONS_DEDUPLICATED', **proof, links=linked, protectedExternalInodes=len(protected), skippedProtectedFiles=skipped, reclaimedBytes=free() - before, freeAfterBytes=free(), oldTreeSha256=oldpkg['packageTreeSha256'], newTreeSha256=pkg['packageTreeSha256']))
        capacity = json.loads(owner_output([NODE, '--input-type=module', '-e', "import fs from 'node:fs';import{nextBuildCapacity}from'./scripts/build-workflow.mjs';console.log(JSON.stringify(nextBuildCapacity(JSON.parse(fs.readFileSync(process.argv[1])))));", RUN / 'plan.json']))
        save(RUN / 'capacity-after-construction-cleanup.json', capacity)
        known = bool(capacity.get('reports')) and all((len(r.get('filesystems', [])) == 1 and all((isinstance(r['filesystems'][0].get(k), int) for k in ['available_bytes', 'required_bytes', 'available_inodes', 'reserve_inodes'])) and (r['filesystems'][0]['available_inodes'] > r['filesystems'][0]['reserve_inodes']) for r in capacity['reports']))
        if not capacity['passed'] and known:
            cache = pathlib.Path(SPEC['owner']['home']) / '.npm/_cacache'
            assert cache.is_dir() and (not cache.is_symlink())
            proof = audit([cache])
            row = measure(cache)
            archive = RECOVERY / (RUN.name + '-npm-cacache.tar.gz')
            assert not archive.exists()
            hashes = {}
            for q in cache.rglob('*'):
                st = q.lstat()
                assert not q.is_symlink() and (stat.S_ISREG(st.st_mode) or stat.S_ISDIR(st.st_mode))
                if q.is_file():
                    hashes[str(pathlib.Path('_cacache') / q.relative_to(cache))] = digest(q)
            with tarfile.open(archive, 'x:gz', compresslevel=1, dereference=False) as tar:
                tar.add(cache, arcname='_cacache')
            with tarfile.open(archive, 'r:gz') as tar:
                found = {m.name: content_hash for m, content_hash in recovery_members(tar) if m.isfile() or m.islnk()}
                assert found == hashes
            save(RUN / 'npm-cacache-recovery.json', dict(archive=str(archive), sha256=digest(archive), files=hashes, original=row, **proof))
            audit([cache])
            before = free()
            remove([row])
            save(RUN / 'npm-cacache-removal.json', dict(state='COMPLETE_CACHE_ARCHIVED_AND_REMOVED', reclaimedBytes=free() - before, indexAndContentRemovedTogether=True, npxAndConfigPreserved=True))
        bind()
        assert tree(verification) == pkg['packageTreeSha256']
        inventory(RUN / 'cleanup-inventory-after.json')
        print(json.dumps({'state': 'POSTBUILD_CLEANUP_COMPLETE', 'freeBytes': free(), 'keptDeb': p['deb'], 'dockerTouched': False}), flush=True)

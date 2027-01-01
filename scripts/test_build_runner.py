import importlib.util
import io
import fcntl
import json
import os
from pathlib import Path
import subprocess
import shutil
import shlex
import tempfile
import tarfile
import unittest
from types import SimpleNamespace
from unittest.mock import patch

ROOT = Path(__file__).resolve().parent.parent

def module(name, file):
    definition = importlib.util.spec_from_file_location(name, file)
    result = importlib.util.module_from_spec(definition)
    definition.loader.exec_module(result)
    return result

runner = module('runner_under_test', ROOT/'scripts/build-runner.py')
artifacts = module('artifacts_under_test', ROOT/'scripts/lib/build_artifacts.py')

class BuildRunnerTests(unittest.TestCase):
    def test_build_gate_precedes_run_state_or_cleanup(self):
        with patch.object(runner, "private_json", return_value={}), \
             patch.object(runner, "verify_spec"), \
             patch.object(runner.os, "geteuid", return_value=0), \
             patch.object(runner, "require_build_terminal", side_effect=PermissionError("terminal")), \
             patch.object(runner, "run_locked") as launch:
            with self.assertRaisesRegex(PermissionError, "terminal"):
                runner.run(None, True)
            launch.assert_not_called()

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='runner-fixture-')
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)

    def test_build_records_allow_durable_state_without_widening_cleanup(self):
        home=self.root/'home'; durable=home/'.local/state/codex-builds'; legacy=home/'.cache/codex-desktop-dev'
        for root in [durable,legacy]:
            root.mkdir(parents=True)
            self.assertTrue(runner.permitted_build_directory(root/'run',home))
            self.assertFalse(runner.permitted_build_directory(root,home))
        for other in [home/'.local/state/admissions/run',home/'Documents/run',home/'.cache/other/run']:
            self.assertFalse(runner.permitted_build_directory(other,home))
        alias=durable/'alias';alias.symlink_to(legacy,target_is_directory=True)
        with self.assertRaisesRegex(ValueError,'canonical'):
            runner.permitted_build_directory(alias/'run',home)
        target=durable/'run';target.mkdir()
        # Durable control is protected state, never a new broad deletion root.
        with self.assertRaisesRegex(ValueError,'managed'):
            runner.validate_targets([str(target)],{'owner':{'home':str(home)}})





    def test_external_hardlinks_are_preserved_without_blocking_other_groups(self):
        first=self.root/'first'; second=self.root/'second'; external=self.root/'external'
        first.write_bytes(b'immutable verification payload')
        os.link(first,second)
        info=first.stat(); identity=(info.st_dev,info.st_ino)
        self.assertEqual(artifacts.protected_hardlink_inodes({identity:[first,second]}),set())
        os.link(first,external)
        self.assertEqual(artifacts.protected_hardlink_inodes({identity:[first,second]}),{identity})
        self.assertEqual(first.read_bytes(),external.read_bytes())
        first.unlink();first.write_bytes(b'replacement inode')
        with self.assertRaisesRegex(AssertionError,'inode changed'):
            artifacts.protected_hardlink_inodes({identity:[first,second]})

    def test_removed_construction_resume_checks_real_absence_and_bindings(self):
        record=self.root/'cleanup.json';target=self.root/'construction';verification=self.root/'verify'
        self.assertFalse(artifacts.construction_already_removed(record,'package.deb',verification,[target]))
        record.write_text(json.dumps(dict(state='BUILD_CONSTRUCTION_REMOVED',keptPackage='package.deb',
            keptVerification=str(verification),targets=[dict(path=str(target))])))
        self.assertTrue(artifacts.construction_already_removed(record,'package.deb',verification,[target]))
        with self.assertRaises(AssertionError):artifacts.construction_already_removed(record,'other.deb',verification,[target])
        target.symlink_to(self.root/'missing')
        with self.assertRaisesRegex(AssertionError,'reappeared'):
            artifacts.construction_already_removed(record,'package.deb',verification,[target])

    def reclaim_verification(self,run):
        live=run/'work/verify'
        script="const{treeManifest}=await import(process.argv[1]);process.stdout.write(treeManifest(process.argv[2]))"
        manifest=subprocess.check_output([shutil.which('node'),'--input-type=module','-e',script,
            (ROOT/'scripts/lib/build-workflow.mjs').as_uri(),str(live)])
        (run/'verified-payload-manifest.json').write_bytes(manifest)
        (run/'verification-reclaim.json').write_text(json.dumps(dict(ok=True,stage='verification-reclaim',
            planSha256=artifacts.digest(run/'plan.json'),
            packageTreeSha256=artifacts.digest(run/'verified-payload-manifest.json'))))
        shutil.rmtree(live)

    def test_reclaimed_verification_requires_its_bound_manifest(self):
        run=self.root/'reclaimed';live=run/'work/verify';live.mkdir(parents=True)
        (live/'payload').write_bytes(b'payload');(run/'plan.json').write_text('{}')
        artifacts.NODE=shutil.which('node')
        with patch.object(artifacts,'owner_output',side_effect=lambda args:subprocess.check_output([str(a) for a in args],text=True)):
            package=dict(packageTreeSha256=artifacts.tree(live))
            self.assertTrue(artifacts.verification_intact(run,package))
            self.assertFalse(artifacts.verification_reclaimed(run,package))
            self.reclaim_verification(run)
            self.assertTrue(artifacts.verification_intact(run,package))
            (run/'verified-payload-manifest.json').write_text('[]')
            with self.assertRaises(AssertionError):artifacts.verification_intact(run,package)
            (run/'verification-reclaim.json').unlink()
            with self.assertRaises(subprocess.CalledProcessError):artifacts.verification_intact(run,package)

    def test_real_postcleanup_resume_preserves_external_aliases_and_deduplicates_closed_groups(self):
        run=self.root/'run';old=self.root/'old';verification=run/'work/verify';prior=old/'work/verify'
        for folder in [verification,prior,run/'t',self.root/'state']:folder.mkdir(parents=True)
        for folder in [verification,prior]:
            (folder/'protected').write_bytes(b'external alias payload')
            (folder/'closed').write_bytes(b'closed alias payload')
        external=self.root/'external';os.link(prior/'protected',external)
        package=self.root/'built.deb';package.write_bytes(b'verified package')
        spec=dict(repository=str(ROOT),stateDirectory=str(self.root/'state'),runDirectory=str(run),
            previousRun=str(old),node=dict(file=shutil.which('node')),sourceCommit='a'*40,
            owner=dict(uid=os.getuid(),gid=os.getgid(),home=str(self.root)),recoveryDirectory=str(self.root/'recovery'))
        artifacts.configure(spec)
        package_hash=artifacts.digest(package);new_hash=artifacts.tree(verification);old_hash=artifacts.tree(prior)
        plan=dict(pin=dict(commit='a'*40),deb=str(package),work=str(run/'work'),
            app=str(run/'removed-app'),packageRoot=str(run/'removed-package'),tmp=str(run/'t'))
        for file,value in [(run/'plan.json',plan),(run/'package.json',dict(sha256=package_hash,packageTreeSha256=new_hash)),
            (old/'package.json',dict(packageTreeSha256=old_hash)),(run/'admission-inputs.json',[]),
            (run/'cleanup-result.json',dict(state='BUILD_CONSTRUCTION_REMOVED',keptPackage=str(package),
                keptVerification=str(verification),targets=[dict(path=plan['app']),dict(path=plan['packageRoot'])]))]:
            file.write_text(json.dumps(value))
        original_output=artifacts.owner_output
        def output(args):
            if any('nextBuildCapacity' in str(arg) for arg in args):return '{"passed":true,"reports":[]}'
            return original_output(args)
        with patch.object(artifacts,'bind'),patch.object(artifacts,'verify_plan',return_value=True),\
             patch.object(artifacts,'audit',return_value={}),patch.object(artifacts,'inventory'),\
             patch.object(artifacts,'owner_output',side_effect=output):
            artifacts.execute('post',spec)
            self.assertTrue(artifacts.verify_postcleanup(spec))
        self.assertEqual((prior/'closed').stat().st_ino,(verification/'closed').stat().st_ino)
        self.assertNotEqual((prior/'protected').stat().st_ino,(verification/'protected').stat().st_ino)
        self.assertEqual(external.read_bytes(),b'external alias payload')
        receipt=json.loads((run/'verification-deduplication.json').read_text())
        self.assertEqual(receipt['protectedExternalInodes'],1);self.assertEqual(receipt['skippedProtectedFiles'],2)
        # The previous build's successful handoff may already have removed its copy.
        (old/'plan.json').write_text('{}');self.reclaim_verification(old)
        for name in ['verification-deduplication.json','capacity-after-construction-cleanup.json']:(run/name).unlink()
        with patch.object(artifacts,'bind'),patch.object(artifacts,'verify_plan',return_value=True),\
             patch.object(artifacts,'audit',return_value={}),patch.object(artifacts,'inventory'),\
             patch.object(artifacts,'owner_output',side_effect=output):
            artifacts.execute('post',spec)
            self.assertTrue(artifacts.verify_postcleanup(spec))

    def test_postcleanup_recovery_is_bounded_and_does_not_rebuild_or_repeat_removal(self):
        self.enterContext(patch.object(runner, 'require_build_terminal'))
        state=self.root/'state';run=self.root/'run';state.mkdir();run.mkdir()
        spec=dict(owner=dict(uid=os.getuid(),gid=os.getgid()),sourceCommit='a'*40,
            controlSourceCommit='b'*40,stateDirectory=str(state),runDirectory=str(run),node=dict(file='/pinned/node'))
        spec_file=self.root/'spec.json';control_file=self.root/'control.json'
        for file in [spec_file,control_file]:runner.save(file,spec,spec['owner'])
        completed=['cleanup-before','npm-cache','init',*runner.CHECKPOINTS]
        runner.save(state/'runner-state.json',dict(specSha256=runner.digest(spec_file),completed=completed,running='cleanup-after'),spec['owner'])
        package=self.root/'built.deb';package.write_bytes(b'verified package')
        (run/'plan.json').write_text(json.dumps(dict(deb=str(package))))
        events=[]
        class FakeArtifacts:
            ready=False
            def configure(self,s):pass
            def verify_postcleanup(self,s):return self.ready
            def execute(self,phase,s):events.append(phase);self.ready=True
        fake=FakeArtifacts()
        def command(s,args,**kwargs):
            return subprocess.CompletedProcess(args,0,stdout='' if args[0]=='git' else '{"passed":true}')
        with patch.object(runner, "install_command", return_value="sudo apt install /var/tmp/example.deb"), \
             patch.object(runner.os,'geteuid',return_value=0),patch.object(runner.os,'chown'),\
             patch.object(runner,'build_control_spec',return_value=(control_file,spec)),\
             patch.object(runner,'checked_receipt',return_value=True),patch.object(runner,'artifact_module',return_value=fake),\
             patch.object(runner,'owner_command',side_effect=command):
            runner.resume_cleanup(spec_file,True);runner.resume_cleanup(spec_file,True)
            self.assertEqual(events,['post'])
            with patch.object(runner,'checked_receipt',return_value=False):
                with self.assertRaisesRegex(ValueError,'package evidence changed'):runner.resume_cleanup(spec_file,True)
            with patch.object(runner,'owner_command',return_value=subprocess.CompletedProcess([],0,stdout='linux-features/product.js\n')):
                with self.assertRaisesRegex(ValueError,'packaged source'):runner.resume_cleanup(spec_file,True)
        result=json.loads((state/'runner-state.json').read_text())
        self.assertIsNone(result['running']);self.assertIn('cleanup-after',result['completed'])

    def test_recovery_hardlinks_hash_each_payload_once_including_link_chains(self):
        data = b'recovery bytes' * 8192
        buffer = io.BytesIO()
        with tarfile.open(fileobj=buffer, mode='w:gz') as archive:
            regular = tarfile.TarInfo('payload'); regular.size = len(data)
            archive.addfile(regular, io.BytesIO(data))
            for i in range(100):
                link = tarfile.TarInfo('link-' + str(i)); link.type = tarfile.LNKTYPE
                link.linkname = 'payload' if i == 0 else 'link-' + str(i - 1)
                archive.addfile(link)
        buffer.seek(0)
        with tarfile.open(fileobj=buffer, mode='r:gz') as archive, \
             patch.object(artifacts.hashlib, 'file_digest', wraps=artifacts.hashlib.file_digest) as hasher:
            rows = list(artifacts.recovery_members(archive))
        self.assertEqual(len(rows), 101)
        self.assertEqual(hasher.call_count, 1)
        self.assertTrue(all(value == artifacts.hashlib.sha256(data).hexdigest() for _, value in rows))

    def test_recovery_rejects_missing_forward_or_duplicate_link_members(self):
        for target in ['missing', '../outside', '/absolute', 'later']:
            with self.subTest(target=target):
                buffer = io.BytesIO()
                with tarfile.open(fileobj=buffer, mode='w:gz') as archive:
                    link = tarfile.TarInfo('link'); link.type = tarfile.LNKTYPE; link.linkname = target
                    archive.addfile(link)
                    later = tarfile.TarInfo('later'); archive.addfile(later, io.BytesIO())
                buffer.seek(0)
                with tarfile.open(fileobj=buffer, mode='r:gz') as archive, self.assertRaises(AssertionError):
                    list(artifacts.recovery_members(archive))
        buffer = io.BytesIO()
        with tarfile.open(fileobj=buffer, mode='w:gz') as archive:
            archive.addfile(tarfile.TarInfo('duplicate'), io.BytesIO())
            archive.addfile(tarfile.TarInfo('duplicate'), io.BytesIO())
        buffer.seek(0)
        with tarfile.open(fileobj=buffer, mode='r:gz') as archive, self.assertRaises(AssertionError):
            list(artifacts.recovery_members(archive))

    def test_reclaimable_bytes_count_shared_inodes_across_the_whole_target_set(self):
        first = self.root/'first'; second = self.root/'second'
        first.mkdir(); second.mkdir()
        file = first/'payload'; file.write_bytes(b'x' * 8192)
        os.link(file, second/'same-inode')
        size = file.stat().st_blocks * 512
        alone = artifacts.reclaimable_allocation([first])
        together = artifacts.reclaimable_allocation([first, second])
        self.assertEqual(alone['externallyLinkedBytes'], size)
        self.assertEqual(together['externallyLinkedBytes'], 0)
        self.assertEqual(together['reclaimableBytes'], together['allocatedBytes'])
        os.link(file, self.root/'protected-copy')
        self.assertEqual(artifacts.reclaimable_allocation([first, second])['externallyLinkedBytes'], size)
        with self.assertRaises(AssertionError): artifacts.reclaimable_allocation([first, first])
        with self.assertRaises(AssertionError): artifacts.reclaimable_allocation([self.root, first])

    def test_recovery_archive_checks_every_link_digest_metadata_and_membership(self):
        source = self.root/'source'; source.mkdir()
        (source/'a').write_bytes(b'original bytes'); os.link(source/'a', source/'b')
        (source/'symlink').symlink_to('a')
        manifests = {}
        for entry in [source, *source.iterdir()]:
            info = entry.lstat()
            manifests[str(Path('0')/entry.relative_to(source))] = dict(
                mode=info.st_mode & 0o7777, uid=info.st_uid, gid=info.st_gid,
                type='symlink' if entry.is_symlink() else 'file' if entry.is_file() else 'directory',
                sha256=artifacts.digest(entry) if entry.is_file() and not entry.is_symlink() else None,
                link=os.readlink(entry) if entry.is_symlink() else None)
        archive_file = self.root/'recovery.tar.gz'
        with tarfile.open(archive_file, 'w:gz', dereference=False) as archive:
            archive.add(source, arcname='0')
        with tarfile.open(archive_file, 'r:gz') as archive:
            artifacts.verify_recovery_archive(archive, manifests)
        for key, field, value in [('0/a', 'sha256', '0'*64), ('0/b', 'sha256', '0'*64),
                                  ('0/b', 'mode', 0), ('0/b', 'uid', -1),
                                  ('0/b', 'gid', -1), ('0/b', 'type', 'directory'),
                                  ('0/symlink', 'link', 'elsewhere')]:
            with self.subTest(key=key, field=field):
                changed = {name: dict(row) for name, row in manifests.items()}
                changed[key][field] = value
                with tarfile.open(archive_file, 'r:gz') as archive, self.assertRaises(AssertionError):
                    artifacts.verify_recovery_archive(archive, changed)
        changed = {**manifests, '0/missing': manifests['0/a']}
        with tarfile.open(archive_file, 'r:gz') as archive, self.assertRaises(AssertionError):
            artifacts.verify_recovery_archive(archive, changed)

    def test_actual_open_mcp_sibling_does_not_block_selected_cleanup(self):
        target = self.root/'discarded-build'; target.mkdir()
        npm = self.root/'npm'; (npm/'_logs').mkdir(parents=True)
        log = npm/'_logs/mcp.log'
        with log.open('w'):
            report = artifacts.audit([target], processes=[os.getpid()])
            self.assertEqual(report['openReferences'], [])
            with self.assertRaises(artifacts.AuditBlocked):
                artifacts.audit([target, npm], processes=[os.getpid()])

    def test_actual_open_target_is_still_rejected(self):
        target = self.root/'discarded-build'; target.mkdir()
        with (target/'live.data').open('w'):
            with self.assertRaises(artifacts.AuditBlocked) as caught:
                artifacts.audit([target], processes=[os.getpid()])
        self.assertTrue(caught.exception.report['references'])

    def test_release_cleanup_uses_the_runtime_owned_acp_agent_path(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            shared = home / ".local/share/codex-desktop/acp-agents/fixture"
            branded = home / ".local/share/rosterloom/acp-agents/fixture"
            for target in (shared, branded):
                target.mkdir(parents=True)
            spec = {"owner": {"home": str(home)}}
            runner.validate_targets([str(shared)], spec)
            with self.assertRaisesRegex(ValueError, "outside managed"):
                runner.validate_targets([str(branded)], spec)

    def test_cleanup_plan_cannot_select_whole_npm_or_an_active_runtime(self):
        home = self.root/'home'; npm = home/'.npm'; npm.mkdir(parents=True)
        candidate = home/'.local/share/rosterloom/acp-agents/example/1'
        candidate.mkdir(parents=True)
        spec = {'owner':{'home':str(home)},'protectedPaths':[str(candidate)]}
        with self.assertRaises(ValueError): runner.validate_targets([npm],spec)
        with self.assertRaises(ValueError): runner.validate_targets([candidate],spec)

    def test_cargo_cleanup_accepts_only_ignored_unprotected_child_directories(self):
        repo = self.root/'repository'; repo.mkdir()
        subprocess.run(['git','init','--quiet',str(repo)],check=True)
        (repo/'.gitignore').write_text('/target/\n')
        generated = repo/'target/native-cli'; generated.mkdir(parents=True)
        tracked = repo/'target/tracked'; tracked.mkdir()
        (tracked/'source.rs').write_text('fn main() {}\n')
        subprocess.run(['git','add','--force','target/tracked/source.rs'],cwd=repo,check=True)
        source = repo/'source'; source.mkdir()
        retained = repo/'target/retained'; retained.mkdir()
        spec = {'owner':{'home':str(self.root/'home')},'protectedPaths':[str(retained)]}
        with patch.object(runner,'ROOT',repo):
            runner.validate_targets([generated],spec)
            for rejected in [repo/'target', source, tracked, retained]:
                with self.subTest(path=rejected), self.assertRaises(ValueError):
                    runner.validate_targets([rejected],spec)

    def test_receipt_binds_plan_source_and_actual_package_bytes(self):
        run = self.root/'run'; run.mkdir()
        package = self.root/'package.deb'; package.write_bytes(b'fixture package')
        plan = {'pin':{'commit':'abc'},'deb':str(package)}
        plan_file=run/'plan.json'; plan_file.write_text(json.dumps(plan))
        receipt={'ok':True,'stage':'package','sourceCommit':'abc','planSha256':runner.digest(plan_file),'sha256':runner.digest(package)}
        (run/'package.json').write_text(json.dumps(receipt))
        spec={'runDirectory':str(run),'sourceCommit':'abc'}
        self.assertTrue(runner.checked_receipt(spec,'package'))
        package.write_bytes(b'changed package')
        self.assertFalse(runner.checked_receipt(spec,'package'))
        package.write_bytes(b'fixture package'); plan['pin']['commit']='different'; plan_file.write_text(json.dumps(plan))
        self.assertFalse(runner.checked_receipt(spec,'package'))

    def test_reference_binding_uses_verified_retained_copy_before_and_after_move(self):
        previous=self.root/'previous';previous.mkdir()
        recovery=self.root/'recovery';recovery.mkdir()
        package=self.root/'previous.deb';package.write_bytes(b'verified package')
        expected=runner.digest(package)
        (previous/'plan.json').write_text(json.dumps({'deb':str(package)}))
        (previous/'package.json').write_text(json.dumps({'sha256':expected}))
        request={'previousRun':str(previous),'recoveryDirectory':str(recovery),
                 'initOptions':{'reference-deb':str(package),'mode':'rapid-alpha'}}
        retained=recovery/package.name
        self.assertEqual(runner.retained_reference_options(request)['reference-deb'],str(retained))
        retained.write_bytes(package.read_bytes());package.unlink();package.symlink_to(retained)
        self.assertEqual(runner.retained_reference_options(request)['reference-deb'],str(retained))
        retained.write_bytes(b'changed')
        with self.assertRaisesRegex(ValueError,'changed'):runner.retained_reference_options(request)
        retained.unlink();other=self.root/'other.deb';other.write_bytes(b'verified package');retained.symlink_to(other)
        with self.assertRaisesRegex(ValueError,'unsafe'):runner.retained_reference_options(request)

    def test_private_owner_spec_is_readable_by_root_without_weakening_file_mode(self):
        file=self.root/'spec.json'; file.write_text('{}'); file.chmod(0o600)
        self.assertEqual(runner.private_json(file),{})
        file.chmod(0o644)
        with self.assertRaises(ValueError): runner.private_json(file)













    def test_package_recovery_checks_terminal_before_reading_state(self):
        recovery = module('package_recovery_under_test', ROOT / 'scripts/lib/build_package_recovery.py')
        with patch.object(recovery.os, 'geteuid', return_value=0), \
                patch.object(runner, 'require_build_terminal', side_effect=RuntimeError('BUILD_INTEGRATED_TERMINAL_REQUIRED')), \
                patch.object(runner, 'private_json', side_effect=AssertionError('state read before terminal gate')):
            with self.assertRaisesRegex(RuntimeError, 'BUILD_INTEGRATED_TERMINAL_REQUIRED'):
                recovery.recover(runner, 'fixture-spec', 'fixture-request', True)

    def test_terminal_gate_returns_the_diagnostic_code(self):
        error = subprocess.CalledProcessError(1, ['fixture-command'], stderr='Error: BUILD_INTEGRATED_TERMINAL_REQUIRED\n')
        owner = SimpleNamespace(pw_uid=1000, pw_name='fixture-owner')
        with patch.object(runner.pwd, 'getpwuid', return_value=owner), \
                patch.object(runner, 'owner_command', side_effect=error):
            with self.assertRaisesRegex(RuntimeError, '^BUILD_INTEGRATED_TERMINAL_REQUIRED$'):
                runner.require_build_terminal()

    def test_failed_init_recovery_keeps_verified_cleanup_and_refuses_live_lock(self):
        self.enterContext(patch.object(runner, 'require_build_terminal'))
        cache=self.root/'home/.cache/codex-desktop-dev';cache.mkdir(parents=True)
        old=cache/'old.state';old.mkdir();specfile=cache/'old.json'
        file=cache/'frozen.json';file.write_text('[]')
        node=Path(shutil.which('node')).resolve()
        spec={'repository':str(ROOT),'owner':{'uid':os.getuid(),'gid':os.getgid(),'home':str(self.root/'home')},
              'previousRun':str(cache/'older'),'recoveryDirectory':str(cache/'recovery'),
              'initOptions':{},
              'stateDirectory':str(old),'runDirectory':str(cache/'run'),'sourceCommit':'previous',
              'inputs':{'expectedWriters':{'file':str(file),'sha256':runner.digest(file)}},
              'node':{'file':str(node),'sha256':runner.digest(node)},'code':{'scripts/build-runner.py':'previous'}}
        specfile.write_text(json.dumps(spec));specfile.chmod(0o600)
        progress={'specSha256':runner.digest(specfile),'completed':['cleanup-before','npm-cache'],'running':'init'}
        (old/'runner-state.json').write_text(json.dumps(progress));(old/'runner-state.json').chmod(0o600)
        for name in ['precleanup-result.json','previous-package-retention.json','rejected-recovery.json']:
            (old/name).write_bytes(b'{"fixture":"unchanged"}\n')
        output=cache/'recovered.json'
        with (old/'runner.lock').open('w') as lock,patch.object(runner,'source_commit',return_value='new-source'),\
             patch.object(runner.os,'fsencode',return_value=b'/fixture/t'),\
             patch.object(artifacts,'verify_precleanup',return_value=True),patch.object(runner,'artifact_module',return_value=artifacts):
            fcntl.flock(lock,fcntl.LOCK_EX)
            with self.assertRaisesRegex(RuntimeError,'still holds'): runner.recover_init(specfile,output)
            fcntl.flock(lock,fcntl.LOCK_UN)
            runner.recover_init(specfile,output)
        recovered=json.loads(output.read_text());self.assertEqual(recovered['sourceCommit'],'new-source')
        state=Path(recovered['stateDirectory'])
        for name in ['precleanup-result.json','previous-package-retention.json','rejected-recovery.json']:
            self.assertEqual((state/name).read_bytes(),(old/name).read_bytes())
        self.assertEqual(json.loads((state/'runner-state.json').read_text())['completed'],progress['completed'])
        self.assertEqual(json.loads((old/'runner-state.json').read_text()),progress)
        # Failed preflight preserves its old plan/logs and starts a new run.
        old_run=Path(spec['runDirectory']);old_run.mkdir()
        plan={key:str(self.root/key) for key in ['app','packageRoot','deb']}
        (old_run/'plan.json').write_text(json.dumps(plan))
        (old_run/'contracts-guard.json').write_text(json.dumps({'ok':False,'attention_required':False,'process_group_empty':True}))
        progress['running']='preflight';progress['completed']+=['init']
        (old/'runner-state.json').write_text(json.dumps(progress))
        second=cache/'preflight-recovered.json'
        with patch.object(runner,'source_commit',return_value='repaired-source'),\
             patch.object(runner.os,'fsencode',return_value=b'/fixture/t'),\
             patch.object(artifacts,'verify_precleanup',return_value=True),\
             patch.object(artifacts,'verify_plan',return_value=True),patch.object(runner,'artifact_module',return_value=artifacts):
            runner.recover_init(specfile,second,str(cache/'new-run'))
            Path(plan['app']).mkdir()
            with self.assertRaisesRegex(ValueError,'materialized'):
                runner.recover_init(specfile,cache/'refused.json',str(cache/'another-run'))
        next_spec=json.loads(second.read_text())
        self.assertEqual(next_spec['runDirectory'],str(cache/'new-run'))
        self.assertEqual(json.loads((Path(next_spec['stateDirectory'])/'runner-state.json').read_text())['completed'],['cleanup-before','npm-cache'])
        self.assertTrue((old_run/'plan.json').exists())

    def test_real_archive_cleanup_and_external_package_retention(self):
        self.enterContext(patch.object(runner, 'require_build_terminal'))
        repo=self.root/'repo';repo.mkdir()
        (repo/'.gitignore').write_text('dist/\n')
        subprocess.run(['git','init','-q',str(repo)],check=True)
        subprocess.run(['git','-C',str(repo),'add','.gitignore'],check=True)
        subprocess.run(['git','-C',str(repo),'-c','user.name=Fixture','-c','user.email=fixture@example.invalid',
                        '-c','commit.gpgsign=false','commit','-qm','fixture'],check=True)
        commit=subprocess.check_output(['git','-C',str(repo),'rev-parse','HEAD'],text=True).strip()
        home=self.root/'home';cache=home/'.cache/codex-desktop-dev';cache.mkdir(parents=True)
        old=cache/'previous';old.mkdir();state=cache/'state';state.mkdir();recovery=self.root/'recovery';recovery.mkdir()
        target=old/'discarded';target.mkdir();(target/'data').write_bytes(b'original runtime data')
        (target/'link').symlink_to('data')
        os.link(target/'data',target/'same-inode')
        oldverify=old/'work/verify';oldverify.mkdir(parents=True);(oldverify/'payload').write_bytes(b'old payload')
        (repo/'dist').mkdir();deb=repo/'dist/old.deb';deb.write_bytes(b'retained package')
        rollback=self.root/'rollback.deb';rollback.write_bytes(b'rollback package')
        active=self.root/'completed.json';active.write_text('{}');index=self.root/'build-index.json';index.write_text('{}')
        spec={'repository':str(repo),'stateDirectory':str(state),'runDirectory':str(cache/'next'),
              'previousRun':str(old),'node':{'file':str(Path(shutil.which('node')).resolve())},'sourceCommit':commit,
              'owner':{'uid':os.getuid(),'gid':os.getgid(),'home':str(home)},'recoveryDirectory':str(recovery),
              'initialCleanup':[str(target)],'protectedPaths':[],'activeTuples':[{'fixture':True}],
              'admissionBaseline':{'state':'SIGNED_BUILD_BASELINE_VERIFIED','preservedChoices':1,
                'activeIndex':str(active),'activeSha256':runner.digest(active),'indexPath':str(index),'indexSha256':runner.digest(index)},
              'evidenceGuards':[],'rollback':{'file':str(rollback),'sha256':runner.digest(rollback)}}
        artifacts.configure(spec)
        package={'sha256':runner.digest(deb),'packageTreeSha256':artifacts.tree(oldverify)}
        (old/'package.json').write_text(json.dumps(package));(old/'plan.json').write_text(json.dumps({'deb':str(deb)}))
        real_audit=artifacts.audit
        with patch.object(artifacts,'audit',side_effect=lambda paths:real_audit(paths,processes=[os.getpid()])),\
             patch.object(artifacts,'updater',return_value={'status':'idle'}),\
             patch.object(artifacts,'inventory',side_effect=lambda file:Path(file).write_text('{}')):
            artifacts.execute('pre',spec)
        self.assertFalse(target.exists());self.assertTrue(deb.is_symlink());self.assertEqual(deb.read_bytes(),b'retained package')
        self.assertTrue(artifacts.verify_precleanup(spec))
        # A subsequent build reuses the already retained package and its link,
        # even when the earlier handoff replaced its copy with the manifest.
        self.reclaim_verification(old)
        next_state=cache/'second-state';next_state.mkdir()
        second=dict(spec,stateDirectory=str(next_state),runDirectory=str(cache/'second'),initialCleanup=[])
        with patch.object(artifacts,'audit',side_effect=lambda paths:real_audit(paths,processes=[os.getpid()])),\
             patch.object(artifacts,'updater',return_value={'status':'idle'}),\
             patch.object(artifacts,'inventory',side_effect=lambda file:Path(file).write_text('{}')):
            artifacts.execute('pre',second)
        self.assertTrue(artifacts.verify_precleanup(second))
        self.assertTrue(deb.is_symlink())
        artifacts.configure(spec)
        retained=json.loads((state/'previous-package-retention.json').read_text())
        Path(retained['recovery']).write_bytes(b'tampered package')
        # The recovery archive alone does not hide a changed retained package.
        self.assertFalse(artifacts.verify_precleanup(spec))

    def test_failure_stops_before_build_and_read_only_audit_can_resume(self):
        state_dir=self.root/'state'; state_dir.mkdir()
        run=self.root/'run'
        files={}
        for name in ['writerInputs','expectedWriters','writerBindings','frozenCompletion']:
            file=self.root/(name+'.json'); file.write_text('[]'); files[name]={'file':str(file),'sha256':runner.digest(file)}
        spec={'owner':{'uid':os.getuid(),'gid':os.getgid(),'name':'fixture'},'stateDirectory':str(state_dir),
              'runDirectory':str(run),'node':{'file':'/fixture/node'},'sourceCommit':'fixture',
              'initOptions':{},'bootstrapTmpdir':str(self.root),'inputs':files}
        spec_file=self.root/'spec.json';spec_file.write_text(json.dumps(spec));spec_file.chmod(0o600)
        events=[]
        class FakeArtifacts:
            AuditBlocked=artifacts.AuditBlocked
            def configure(self, value): pass
            def execute(self, phase, value):
                events.append('cleanup-'+phase)
                if phase=='pre' and events.count('cleanup-pre')==1:
                    raise artifacts.AuditBlocked({'references':['fixture open target']})
            def verify_precleanup(self, value): return True
            def verify_postcleanup(self, value): return True
            def verify_npm_cache(self, value): events.append('npm-cache')
            def verify_plan(self, value): return (run/'plan.json').exists()
        def command(value,args,**kwargs):
            step = args[2]
            if args[:3] == ['/usr/bin/node', '--input-type=module', '-e']:
                step = 'terminal-proof'
            events.append(step)
            if step=='init':
                run.mkdir();(run/'plan.json').write_text(json.dumps({'deb':str(self.root/'built.deb')}))
            return subprocess.CompletedProcess(args,0)
        with patch.object(runner, "install_command", return_value="sudo apt install /var/tmp/example.deb"), \
             patch.object(runner,'verify_spec'),patch.object(runner,'artifact_module',return_value=FakeArtifacts()),\
             patch.object(runner,'owner_command',side_effect=command),patch.object(runner,'checked_receipt',return_value=True),\
             patch.object(runner.os,'geteuid',return_value=0) as effective_uid,patch.object(runner.os,'chown'):
            with self.assertRaises(artifacts.AuditBlocked): runner.run(spec_file,True)
            self.assertEqual(events, ['terminal-proof', 'cleanup-pre'])
            self.assertIsNone(json.loads((state_dir/'runner-state.json').read_text())['running'])
            # The initial rejected audit still needs root on its next attempt.
            runner.run(spec_file,True,through_build=True)
            self.assertNotIn('cleanup-post',events,'Owner-only continuation must stop before privileged cleanup')
            self.assertNotIn('handoff',events,'Storage readiness cannot pass before post-build cleanup')
            effective_uid.return_value=os.getuid()
            runner.run(spec_file,True,through_build=True)
            effective_uid.return_value=0
            runner.run(spec_file,True)
            completed_events=list(events)
            runner.run(spec_file,True)
            self.assertEqual(events, completed_events + ['terminal-proof', 'handoff'],'A completed build must not compile or clean again')
        self.assertEqual(completed_events, [
            'terminal-proof', 'cleanup-pre',
            'terminal-proof', 'cleanup-pre', 'npm-cache', 'init', 'preflight',
            'build-app', 'package', 'verify-package', 'finalize',
            'terminal-proof',
            'terminal-proof', 'cleanup-post', 'handoff',
        ])
        state=json.loads((state_dir/'runner-state.json').read_text())
        self.assertIsNone(state['running']); self.assertIn('cleanup-after',state['completed'])

if __name__=='__main__': unittest.main()

import importlib.util
import io
from pathlib import Path
import tarfile
import tempfile
import unittest
from unittest.mock import patch

definition=importlib.util.spec_from_file_location('recovery',Path(__file__).parent/'lib/build_package_recovery.py')
recovery=importlib.util.module_from_spec(definition);definition.loader.exec_module(recovery)
definition=importlib.util.spec_from_file_location('artifacts',Path(__file__).parent/'lib/build_artifacts.py')
artifacts=importlib.util.module_from_spec(definition);definition.loader.exec_module(artifacts)


class RecoveryTests(unittest.TestCase):
    def test_only_settled_control_failures_can_retry_after_a_new_control_commit(self):
        good=dict(state='command-failed',command_exit_code=1,process_group_empty=True,
                  residual_process_count=0,attention_required=False)
        self.assertTrue(recovery.terminal_control_failure(good,'old','new'))
        self.assertFalse(recovery.terminal_control_failure(good,'old','old'))
        for change in [dict(state='resource-violation'),dict(command_exit_code=None),
                       dict(command_exit_code=0),dict(process_group_empty=False),
                       dict(residual_process_count=1),dict(attention_required=True)]:
            self.assertFalse(recovery.terminal_control_failure(dict(good,**change),'old','new'))

    def test_staged_asar_parity_requires_both_signed_archives(self):
        with tempfile.TemporaryDirectory() as tmp:
            app = Path(tmp) / "app"
            staged = Path(tmp) / "staged"
            for root in (app, staged):
                (root / "resources").mkdir(parents=True)
                (root / "resources/app.asar").write_bytes(b"main")
            def digest(path):
                return path.read_bytes()

            view = "resources/webview.asar"
            with self.assertRaisesRegex(ValueError, "webview.asar"):
                recovery.verify_staged_asars(app, staged, digest)
            (app / view).write_bytes(b"view")
            with self.assertRaisesRegex(ValueError, "webview.asar"):
                recovery.verify_staged_asars(app, staged, digest)
            (staged / view).write_bytes(b"drift")
            with self.assertRaisesRegex(ValueError, "webview.asar"):
                recovery.verify_staged_asars(app, staged, digest)
            (staged / view).write_bytes(b"view")
            recovery.verify_staged_asars(app, staged, digest)
            (staged / "resources/app.asar").write_bytes(b"drift")
            with self.assertRaisesRegex(ValueError, "app.asar"):
                recovery.verify_staged_asars(app, staged, digest)

    def fixture(self):
        tmp=tempfile.TemporaryDirectory();self.addCleanup(tmp.cleanup)
        root=Path(tmp.name);(root/'payload').write_bytes(b'actual bytes');(root/'alias').symlink_to('payload')
        return root

    def archive(self,root,extra=None):
        data=io.BytesIO()
        with tarfile.open(fileobj=data,mode='w') as archive:
            for p in sorted(root.iterdir()):
                member=archive.gettarinfo(str(p),arcname='./'+p.name);member.uid=member.gid=0
                if p.is_file() and not p.is_symlink():
                    with p.open('rb') as stream:archive.addfile(member,stream)
                else:archive.addfile(member)
            if extra is not None:archive.addfile(extra,io.BytesIO(b''))
        data.seek(0);return data

    def test_stream_checks_every_file_symlink_and_membership(self):
        root=self.fixture();expected=recovery.snapshot(root)
        with tarfile.open(fileobj=self.archive(root),mode='r|') as archive:
            self.assertEqual(recovery.verify_tar(archive,expected),2)
        data=self.archive(root);(root/'payload').write_bytes(b'wrong bytes')
        with tarfile.open(fileobj=data,mode='r|') as archive,self.assertRaises(ValueError):
            recovery.verify_tar(archive,recovery.snapshot(root))

    def test_rejects_missing_duplicate_unexpected_and_unsafe_members(self):
        root=self.fixture();expected=recovery.snapshot(root)
        for name in ['payload','unexpected','../outside','/absolute']:
            with self.subTest(name=name):
                member=tarfile.TarInfo(name)
                with tarfile.open(fileobj=self.archive(root,member),mode='r|') as archive,self.assertRaises(ValueError):
                    recovery.verify_tar(archive,expected)
        (root/'other').write_bytes(b'missing')
        with tarfile.open(fileobj=self.archive(self.fixture()),mode='r|') as archive,self.assertRaises(ValueError):
            recovery.verify_tar(archive,recovery.snapshot(root))

    def test_rejects_changed_mode_symlink_and_package_ownership(self):
        root=self.fixture();data=self.archive(root);(root/'payload').chmod(0o755)
        with tarfile.open(fileobj=data,mode='r|') as archive,self.assertRaises(ValueError):
            recovery.verify_tar(archive,recovery.snapshot(root))
        data=self.archive(root);(root/'alias').unlink();(root/'alias').symlink_to('elsewhere')
        with tarfile.open(fileobj=data,mode='r|') as archive,self.assertRaises(ValueError):
            recovery.verify_tar(archive,recovery.snapshot(root))
        member=tarfile.TarInfo('foreign');member.uid=1000
        (root/'foreign').touch()
        data=io.BytesIO()
        with tarfile.open(fileobj=data,mode='w') as archive:archive.addfile(member,io.BytesIO())
        data.seek(0)
        with tarfile.open(fileobj=data,mode='r|') as archive,self.assertRaises(ValueError):
            recovery.verify_tar(archive,recovery.snapshot(root))

    def test_only_terminal_storage_envelope_breach_is_recoverable(self):
        good=dict(state='resource-violation',command_exit_code=0,attention_required=True,process_group_empty=True,
                  residual_process_count=0,resource_breach_source='postcheck',preflight={'ok':True},
                  postcheck={'runtime':{'ok':True},'storage':{'filesystems':[{'reserve_bytes_ok':True,'inodes_ok':True,'envelope_bytes_ok':False}]}})
        recovery.storage_only_stop(good)
        for change in [dict(command_exit_code=1),dict(process_group_empty=False),dict(residual_process_count=1),
                       dict(state='monitor-failure'),dict(resource_breach_source='monitor'),dict(preflight={'ok':False})]:
            with self.subTest(change=change),self.assertRaises(ValueError):recovery.storage_only_stop(dict(good,**change))
        for field in ['reserve_bytes_ok','inodes_ok']:
            bad=dict(good,postcheck={'runtime':{'ok':True},'storage':{'filesystems':[dict(good['postcheck']['storage']['filesystems'][0],**{field:False})]}})
            with self.assertRaises(ValueError):recovery.storage_only_stop(bad)

    def archive_fixture(self):
        root=self.fixture();source=root/'source';source.mkdir();(source/'data').write_bytes(b'archive me')
        artifacts.UID=__import__('os').getuid();artifacts.GID=__import__('os').getgid()
        def measure(p):
            s=p.lstat();return dict(path=str(p),device=s.st_dev,inode=s.st_ino)
        def save(p,value):p.write_text(__import__('json').dumps(value))
        return root,source,patch.multiple(artifacts,measure=measure,save=save,audit=lambda p:{},updater=lambda p:{})

    def test_real_archive_success_and_resume_preserve_bytes_and_links(self):
        root,source,helpers=self.archive_fixture()
        __import__('os').link(source/'data',source/'hardlink');(source/'symlink').symlink_to('data')
        with helpers:
            first=recovery.archive_targets(artifacts,[source],root/'backup.tar.gz',root/'manifest.json')
            self.assertFalse(source.exists())
            second=recovery.archive_targets(artifacts,[source],root/'backup.tar.gz',root/'manifest.json')
            self.assertEqual(first['sha256'],second['sha256'])
        with tarfile.open(root/'backup.tar.gz') as archive:
            self.assertEqual(archive.extractfile('0/data').read(),b'archive me')
            self.assertTrue(archive.getmember('0/symlink').issym())

    def test_resume_refuses_changed_target_and_keeps_it(self):
        root,source,helpers=self.archive_fixture()
        with helpers:
            recovery.archive_targets(artifacts,[source],root/'backup.tar.gz',root/'manifest.json')
            source.mkdir();(source/'data').write_bytes(b'new work')
            with self.assertRaises(ValueError):
                recovery.archive_targets(artifacts,[source],root/'backup.tar.gz',root/'manifest.json')
            self.assertEqual((source/'data').read_bytes(),b'new work')

    def test_receipt_publication_resumes_after_interruption_without_replacing_evidence(self):
        from types import SimpleNamespace
        import json
        root=self.fixture()
        def save(p,value,owner):
            with p.open('x') as stream:json.dump(value,stream)
        runner=SimpleNamespace(load=lambda p:json.loads(p.read_text()),save=save)
        receipts={'package':{'sha256':'bound'},'verification':{'ok':True},'finalization':{'ok':True}}
        save(root/'package.json',receipts['package'],None)
        recovery.publish_receipts(runner,root,receipts,None)
        recovery.publish_receipts(runner,root,receipts,None)
        (root/'verification.json').write_text('{}')
        with self.assertRaises(ValueError):recovery.publish_receipts(runner,root,receipts,None)

    def test_recovery_rerun_accepts_a_copy_replaced_by_its_manifest_and_refuses_a_changed_one(self):
        from types import SimpleNamespace
        import contextlib
        import json
        run=self.fixture();(run/'package-recovery').mkdir()
        deb=run/'built.deb';deb.write_bytes(b'package')
        plan=dict(pin=dict(commit='a'),run=str(run),packageRoot=str(run/'gone'),work=str(run/'work'),deb=str(deb))
        (run/'plan.json').write_text(json.dumps(plan))
        manifest=run/'verified-payload-manifest.json';manifest.write_text('[["opt",{}]]')
        package=dict(sha256=artifacts.digest(deb),packageTreeSha256=artifacts.digest(manifest))
        values={'package.json':package,'package-recovery/accepted.json':{},'package-guard.json':{},
            'verification-reclaim.json':dict(ok=True,stage='verification-reclaim',planSha256=artifacts.digest(run/'plan.json'),
                packageTreeSha256=package['packageTreeSha256'])}
        for name,value in values.items():(run/name).write_text(json.dumps(value))
        node=run/'node';node.write_bytes(b'node')
        spec=dict(runDirectory=str(run),sourceCommit='a',code={},inputs={},node=dict(file=str(node),sha256=artifacts.digest(node)))
        runner=SimpleNamespace(ROOT=run,require_build_terminal=lambda:None,digest=artifacts.digest,
            private_json=lambda value:value,load=lambda p:json.loads(Path(p).read_text()),verify_spec=lambda *a,**k:None,
            owner_command=lambda *a,**k:SimpleNamespace(stdout=''),
            artifact_module=lambda:SimpleNamespace(configure=lambda spec:None,verification_reclaimed=artifacts.verification_reclaimed))
        def rerun():
            output=io.StringIO()
            with patch.object(recovery.os,'geteuid',return_value=0),patch.object(recovery,'storage_only_stop'),\
                 contextlib.redirect_stdout(output):
                recovery.recover(runner,spec,dict(packageSha256=package['sha256']),True)
            return json.loads(output.getvalue())['state']
        self.assertEqual(rerun(),'PACKAGE_RECOVERY_ALREADY_VERIFIED')
        deb.write_bytes(b'changed')
        with self.assertRaises(ValueError):rerun()


if __name__=='__main__':unittest.main()

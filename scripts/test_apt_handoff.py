"""Exercise both handoff commands without dpkg, sudo or a build."""
import hashlib
import json
import os
from pathlib import Path
import pwd
import runpy
import shlex
import shutil
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
runner = runpy.run_path(str(ROOT / 'scripts/build-runner.py'))


class AptHandoff(unittest.TestCase):
    def setUp(self):
        private = tempfile.TemporaryDirectory()
        self.addCleanup(private.cleanup)
        self.run_dir = Path(private.name)
        self.deb = self.run_dir / "package with spaces.deb"
        self.deb.write_bytes(os.urandom(128))
        self.sha = hashlib.sha256(self.deb.read_bytes()).hexdigest()
        self.directory = Path('/var/tmp') / f'rosterloom-{os.getuid()}-{self.sha}'
        self.assertFalse(os.path.lexists(self.directory))
        self.addCleanup(self.cleanup_stage)

    def cleanup_stage(self):
        if self.directory.is_symlink():
            self.directory.unlink()
        elif self.directory.exists():
            shutil.rmtree(self.directory)

    def node(self, digest=None):
        return subprocess.run(['node', '--input-type=module', '-e',
            "import {aptHandoff} from './scripts/build-workflow.mjs';"
            "console.log(JSON.stringify(aptHandoff(process.argv[1],process.argv[2])))",
            self.deb, digest or self.sha], cwd=ROOT, text=True, capture_output=True)

    def test_private_source_and_repeated_runner_handoff(self):
        result = self.node()
        self.assertEqual(result.returncode, 0)
        output = json.loads(result.stdout)
        target = Path(output['installPackage'])
        self.assertEqual(target, self.directory / self.deb.name)
        self.assertEqual(target.read_bytes(), self.deb.read_bytes())
        self.assertFalse(target.samefile(self.deb))
        self.assertEqual(self.run_dir.stat().st_mode & 0o777, 0o700)
        for item, perm in ((target.parent, '--x'), (target, 'r--')):
            acl = subprocess.check_output(['getfacl', '-cpn', item], text=True).splitlines()
            self.assertIn(f"user:{pwd.getpwnam('_apt').pw_uid}:{perm}", acl)
            self.assertIn('other::---', acl)
            self.assertIn('group::---', acl)
        plan = self.run_dir / 'plan.json'
        plan.write_text(json.dumps({'deb': str(self.deb)}))
        spec = {'runDirectory': str(self.run_dir), 'owner': {'uid': os.getuid()}, 'sourceCommit': 'test'}
        receipt = {'ok': True, 'stage': 'verification', 'sourceCommit': 'test',
                   'planSha256': runner['digest'](plan), 'packageSha256': self.sha}
        (self.run_dir / 'verification.json').write_text(json.dumps(receipt))
        inode = target.stat().st_ino
        for command in (output['ownerInstallCommand'], runner['install_command'](spec)):
            self.assertEqual(shlex.split(command), ['sudo', 'apt', 'install', str(target)])
        self.assertEqual(inode, target.stat().st_ino)
        self.deb.write_bytes(b'changed')
        with self.assertRaises(ValueError):
            runner['install_command'](spec)

    def test_checksum_failure_does_not_publish(self):
        self.deb.write_bytes(b'changed')
        self.assertNotEqual(self.node().returncode, 0)
        self.assertFalse(self.directory.exists())

    def test_refuse_symlink_in_shared_directory(self):
        self.directory.symlink_to(self.run_dir)
        self.assertNotEqual(self.node().returncode, 0)
        self.assertEqual(self.run_dir.stat().st_mode & 0o777, 0o700)

    def test_refuse_changed_copy_or_permissions(self):
        self.assertEqual(self.node().returncode, 0)
        target = self.directory / self.deb.name
        target.write_bytes(b'changed')
        self.assertNotEqual(self.node().returncode, 0)
        target.write_bytes(self.deb.read_bytes())
        target.chmod(0o644)
        self.assertNotEqual(self.node().returncode, 0)

#!/usr/bin/env python3
"""Expose only a verified package to _apt, without opening the build tree."""
import hashlib
import os
from pathlib import Path
import pwd
import re
import shutil
import stat
import subprocess
import sys
import tempfile


def check_digest(file, expected):
    with file.open('rb') as stream:
        if hashlib.file_digest(stream, 'sha256').hexdigest() != expected:
            raise ValueError('APT handoff package checksum mismatch')


def stage(package, expected, root=Path('/var/tmp')):
    if not re.fullmatch('[0-9a-f]{64}', expected) or package.suffix != '.deb':
        raise ValueError('Invalid APT handoff input')
    if not stat.S_ISREG(package.lstat().st_mode):
        raise ValueError('Expected a regular Debian package')
    uid = os.geteuid()
    apt = pwd.getpwnam('_apt').pw_uid
    parent = root.lstat()
    if not stat.S_ISDIR(parent.st_mode) or parent.st_uid != 0 or parent.st_mode & 0o1001 != 0o1001:
        raise ValueError('Expected a root-owned sticky staging directory')
    directory = root / f'rosterloom-{uid}-{expected}'
    target = directory / package.name
    # A private sibling keeps partial copies out of concurrent handoffs.
    if not os.path.lexists(directory):
        with tempfile.TemporaryDirectory(dir=root, prefix='.rosterloom-') as tmp:
            pending = Path(tmp) / package.name
            shutil.copyfile(package, pending)
            check_digest(pending, expected)
            for item, owner, access in ((pending, 'rw-', 'r--'), (tmp, 'rwx', '--x')):
                subprocess.run(['/usr/bin/setfacl', '--set',
                                f'u::{owner},u:{apt}:{access},g::---,m::{access},o::---',
                                str(item)], check=True)
            os.rename(tmp, directory)
    # Never trust a pre-created shared path or a modified previous copy.
    for item, kind, mode in ((directory, stat.S_IFDIR, 0o710), (target, stat.S_IFREG, 0o640)):
        info = item.lstat()
        if (info.st_uid != uid or stat.S_IFMT(info.st_mode) != kind
                or stat.S_IMODE(info.st_mode) != mode
                or (kind == stat.S_IFREG and info.st_nlink != 1)):
            raise ValueError('Unsafe APT staging path')
        acl = subprocess.check_output(['/usr/bin/getfacl', '-cpn', str(item)], text=True)
        access = '--x' if kind == stat.S_IFDIR else 'r--'
        if set(acl.strip().splitlines()) != {
                'user::rwx' if kind == stat.S_IFDIR else 'user::rw-',
                f'user:{apt}:{access}', 'group::---', f'mask::{access}', 'other::---'}:
            raise ValueError('Unexpected APT staging permissions')
    check_digest(target, expected)
    return target


if __name__ == '__main__':
    print(stage(Path(sys.argv[1]), sys.argv[2]))

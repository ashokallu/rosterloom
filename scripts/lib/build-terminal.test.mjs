import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkLineage, probeAudit, requireGuardedBuildLineage } from './build-terminal.mjs';

test('detached build workers require the attached guard to have its own Workbench TTY', t => {
  const realRead = fs.readFileSync;
  const realLink = fs.readlinkSync;
  let desktopTty = 0;
  let blocked = false;
  const stats = new Map([[30, [20, 0]], [20, [15, 7]], [15, [10, 0]]]);
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (file === '/proc/20/status') return 'NoNewPrivs:\t0\n';
    if (file === '/proc/10/stat') return `10 (Desktop) S 1 0 0 ${desktopTty} 0`;
    const pid = Number(/^\/proc\/(\d+)\/stat$/.exec(file)?.[1]);
    if (stats.has(pid)) {
      if (blocked && pid === 20) throw Object.assign(new Error('hidden'), { code: 'EACCES' });
      const [parent, tty] = stats.get(pid);
      return `${pid} (fixture) S ${parent} 0 0 ${tty} 0`;
    }
    return realRead(file, ...args);
  });
  t.mock.method(fs, 'readlinkSync', (file, ...args) => {
    if (file === '/proc/10/exe') return '/opt/codex-desktop/ChatGPT (deleted)';
    if (file === '/proc/30/exe' || file === '/proc/20/exe' || file === '/proc/15/exe') return '/usr/bin/node';
    return realLink(file, ...args);
  });
  assert.doesNotThrow(() => requireGuardedBuildLineage(30));
  desktopTty = 7;
  assert.throws(() => requireGuardedBuildLineage(30), /BUILD_INTEGRATED_TERMINAL_REQUIRED/);
  desktopTty = 0;
  stats.set(20, [15, 0]);
  assert.throws(() => requireGuardedBuildLineage(30), /BUILD_INTEGRATED_TERMINAL_REQUIRED/);
  stats.set(20, [15, 7]);
  blocked = true;
  assert.throws(() => requireGuardedBuildLineage(30), /BUILD_INTEGRATED_TERMINAL_REQUIRED/);
});

test('terminal proof requires Desktop ancestry, a controlling tty and effective privilege transitions', () => {
  const info = pid => ({ parent: pid - 1, tty: pid === 2 ? 0 : 7, exe: pid === 2 ? '/opt/rosterloom/ChatGPT' : '/usr/bin/bash' });
  const status = 'NoNewPrivs:\t0\n';
  assert.ok(checkLineage(6, info, status));
  assert.equal(checkLineage(6, pid => ({ ...info(pid), tty: 7 }), status), false);
  assert.equal(checkLineage(6, info, 'NoNewPrivs:\t1'), false);
  assert.equal(checkLineage(6, pid => ({ ...info(pid), tty: 0 }), status), false);
  assert.equal(checkLineage(6, pid => ({ ...info(pid), exe: '/usr/bin/zsh' }), status), false);
});

test('audit requires a clear result and always removes only its own probe', () => {
  for (const result of ['clear', 'audit-helper-unavailable', 'in-use', 'incomplete-process-audit']) {
    let probe;
    const run = () => probeAudit(os.tmpdir(), dir => {
      probe = dir;
      assert.ok(fs.statSync(dir).isDirectory());
      assert.match(path.basename(dir), /^codex-app-build-00000000-/);
      return result;
    });
    if (result === 'clear') run();
    else assert.throws(run, /BUILD_AUDIT_REQUIRED/);
    assert.ok(probe && !fs.existsSync(probe));
  }
});

import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkLineage, probeAudit } from './build-terminal.mjs';

test('terminal proof requires Desktop ancestry, a controlling tty and effective privilege transitions', () => {
  const info = pid => ({ parent: pid - 1, tty: 7, exe: pid === 2 ? '/opt/rosterloom/ChatGPT' : '/usr/bin/bash' });
  const status = 'NoNewPrivs:\t0\n';
  assert.ok(checkLineage(6, info, status));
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

import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { TESTED_ACP_VERSIONS } from "./host-system-runtime.mjs";
import { describeCodexCandidate } from "./host-codex-candidate.mjs";

test("Codex ACP candidate describes the system CLI without admitting it", async () => {
  const candidate = await describeCodexCandidate();
  assert.equal(candidate.kind, "codex-acp");
  assert.equal(candidate.eligible, false);
  assert.equal(candidate.expectedVersion, TESTED_ACP_VERSIONS["codex-acp"].adapter);
  assert.equal(candidate.components.cli.expectedVersion, TESTED_ACP_VERSIONS["codex-acp"].cli);
  assert.equal(candidate.components.cli.source, "system");
  assert.ok(["adapter-missing", "not-ready"].includes(candidate.status), candidate.reason);
  if (candidate.status === "not-ready") {
    assert.ok(candidate.installedVersion);
    assert.ok(candidate.cliInstalledVersion);
  }
  assert.deepEqual(candidate.modelOptions, []);
  assert.equal(candidate.capabilities.readOnly, false);
  assert.match(candidate.reason, /Codex/);
});

test("Codex ACP candidate reports a missing system CLI or adapter", async () => {
  const missingHome = path.join(os.tmpdir(), "codex-acp-candidate-nonexistent-home");
  const candidate = await describeCodexCandidate({ home: missingHome, env: { PATH: '' } });
  assert.equal(candidate.eligible, false);
  assert.equal(candidate.status, "adapter-missing");
  assert.match(candidate.reason, /System executable not found/);
  assert.equal(candidate.cliInstalledVersion, null);
  await assert.rejects(describeCodexCandidate({ home: "relative/path" }), TypeError);
});

test('Codex candidate observes upgraded system adapter metadata without a version gate', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'codex-system-candidate-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const bin = path.join(home, 'bin'), pkg = path.join(home, 'lib/node_modules/@agentclientprotocol/codex-acp');
  await mkdir(bin, { recursive: true }); await mkdir(path.join(pkg, 'dist'), { recursive: true });
  const entry = path.join(pkg, 'dist/index.js');
  await writeFile(entry, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  await symlink(entry, path.join(bin, 'codex-acp'));
  await symlink('/usr/bin/true', path.join(bin, 'codex'));
  await symlink('/usr/bin/node', path.join(bin, 'node'));
  for (const version of ['2.8.0', '2.9.0']) {
    await writeFile(path.join(pkg, 'package.json'), JSON.stringify({ name: '@agentclientprotocol/codex-acp', version }));
    const candidate = await describeCodexCandidate({ home, env: { PATH: bin } });
    assert.equal(candidate.status, 'not-ready');
    assert.equal(candidate.installedVersion, version);
    assert.equal(candidate.components.cli.source, 'system');
    assert.match(candidate.reason, /differs from the tested version/);
  }
});

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { beginCliArtifacts, captureCliArtifactEvidence, recordCliArtifacts, reclaimCliArtifacts } from './cli-artifact-cleanup.mjs';
import { fileHash } from './build-workflow.mjs';

function fixture(t) {
  const scratch = path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'codex-desktop-dev');
  fs.mkdirSync(scratch, { recursive: true });
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(scratch, 'cli-cleanup-test-')));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const target = path.join(repo, 'target/structured-user-decisions-cli');
  const release = path.join(target, 'release');
  const deps = path.join(release, 'deps');
  const proc = path.join(repo, 'proc');
  fs.mkdirSync(deps, { recursive: true });
  fs.mkdirSync(path.join(proc, 'self'), { recursive: true });
  fs.mkdirSync(path.join(proc, '1/fd'), { recursive: true });
  fs.writeFileSync(path.join(proc, 'self/mountinfo'), '');
  const cargoLock = path.join(release, '.cargo-lock');
  fs.writeFileSync(cargoLock, '');
  const artifact = (name, bytes = 'rust artifact') => {
    const file = path.join(deps, name);
    fs.writeFileSync(file, bytes);
    return file;
  };
  const binary = path.join(release, 'codex');
  const cliCurrent = artifact('codex-1111111111111111', 'current CLI');
  fs.linkSync(cliCurrent, binary);
  const prebuilt = path.join(repo, 'prebuilt-codex');
  fs.copyFileSync(binary, prebuilt);
  const cli = { sha256: fileHash(prebuilt) };
  const deb = path.join(repo, 'verified.deb');
  fs.writeFileSync(deb, 'package');
  const stale = artifact('libcodex_core-aaaaaaaaaaaaaaaa.rlib');
  const staleCli = artifact('codex-aaaaaaaaaaaaaaaa');
  const lib = artifact('libcodex_core-1111111111111111.rlib');
  const core = artifact('codex_core-1111111111111111');
  const coreOther = artifact('codex_core-2222222222222222');
  const skills = artifact('codex_skills_extension-1111111111111111');
  const retained = [prebuilt, deb, binary, cliCurrent, core, coreOther, skills, lib,
    artifact('libserde-aaaaaaaaaaaaaaaa.rlib'), artifact('codex-aaaaaaaaaaaaaaaa.d'),
    artifact('libcodex_removed-aaaaaaaaaaaaaaaa.rlib'), artifact('libcodex_core-aaaaaaaaaaaaaaaa.rmeta')];

  const logs = [core, coreOther, coreOther, coreOther, coreOther, skills, skills, binary].map((exe, index) => {
    const log = path.join(repo, `cargo-${index}.jsonl`);
    const artifactMessage = { reason: 'compiler-artifact',
      target: { name: index < 5 ? 'codex_core' : index < 7 ? 'codex_skills_extension' : 'codex' },
      profile: { test: index < 7 }, executable: exe,
      filenames: index === 0 ? [exe, lib] : [exe], fresh: index !== 1 };
    fs.writeFileSync(log, [JSON.stringify(artifactMessage),
      JSON.stringify({ reason: 'build-finished', success: true }), 'ordinary stdout after JSON'].join('\n'));
    return log;
  });
  let baselineNumber = 0;
  const begin = () => {
    const before = path.join(repo, `before-${baselineNumber++}.json`);
    beginCliArtifacts(repo, before);
    return before;
  };
  const before = begin();
  const record = (baseline = before) => {
    recordCliArtifacts(repo, baseline, cli.sha256, logs);
    const digest = captureCliArtifactEvidence(repo, cli);
    assert.ok(digest);
    return digest;
  };
  const reclaim = digest => reclaimCliArtifacts(repo, cli, digest, proc);
  return { repo, release, deps, proc, target, cargoLock, cli, logs, stale, staleCli, retained,
    artifact, begin, before, record, reclaim };
}

test('CLI artifact cleanup retains the union of successful build and test artifacts, including fresh ones', t => {
  const f = fixture(t);
  const concurrent = f.artifact('libcodex_core-bbbbbbbbbbbbbbbb.rlib');
  const rewritten = f.artifact('libcodex_core-cccccccccccccccc.rlib');
  const before = f.begin();
  fs.appendFileSync(rewritten, 'changed during compilation');
  const newlyCompiled = f.artifact('libcodex_core-dddddddddddddddd.rlib');
  assert.deepEqual(f.reclaim(f.record(before)), { outcome: 'removed', removed: 3 });
  assert.ok(!fs.existsSync(f.stale) && !fs.existsSync(f.staleCli));
  assert.ok(!fs.existsSync(concurrent) && fs.existsSync(rewritten) && fs.existsSync(newlyCompiled));
  assert.ok(f.retained.every(file => fs.existsSync(file)));
});

test('CLI artifact cleanup skips without proof of every successful Cargo invocation', t => {
  const f = fixture(t);
  assert.equal(f.reclaim(null).reason, 'missing-evidence');
  assert.throws(() => recordCliArtifacts(f.repo, f.before, f.cli.sha256, f.logs.slice(1)), /cargo-evidence-incomplete/);
  fs.writeFileSync(f.logs.at(-1), '{"reason":"build-finished","success":false}');
  assert.throws(() => f.record(), /cargo-evidence-incomplete/);
  assert.equal(captureCliArtifactEvidence(f.repo, f.cli), null);
  assert.ok(fs.existsSync(f.stale));
});

test('CLI artifact cleanup skips stale inventory and proof for a different selected CLI', t => {
  const f = fixture(t);
  const digest = f.record();
  f.begin();
  assert.equal(captureCliArtifactEvidence(f.repo, f.cli), null);
  assert.equal(f.reclaim(digest).outcome, 'skipped');
  f.record();
  assert.equal(captureCliArtifactEvidence(f.repo, { sha256: '0'.repeat(64) }), null);
  assert.equal(f.reclaim('1'.repeat(64)).reason, 'stale-evidence');
  f.artifact('libother-2222222222222222.rlib');
  assert.equal(f.reclaim(digest).reason, 'stale-evidence');
  assert.ok(fs.existsSync(f.stale));
});

test('CLI artifact cleanup skips both producer contention and concurrent Cargo', t => {
  const f = fixture(t);
  const digest = f.record();
  for (const lock of [f.target, f.cargoLock]) {
    const fd = fs.openSync(lock, 'r');
    try {
      assert.equal(spawnSync('/usr/bin/flock', ['-nx', '3'], { stdio: ['ignore', 'ignore', 'ignore', fd] }).status, 0);
      assert.equal(f.reclaim(digest).reason, 'lock-unavailable');
      assert.ok(fs.existsSync(f.stale));
    } finally { fs.closeSync(fd); }
  }
});

test('CLI artifact cleanup skips in-use artifacts and mounted paths', t => {
  const f = fixture(t);
  const digest = f.record();
  const descriptor = path.join(f.proc, '1/fd/3');
  fs.symlinkSync(f.stale, descriptor);
  assert.equal(f.reclaim(digest).reason, 'in-use');
  fs.unlinkSync(descriptor);
  fs.writeFileSync(path.join(f.proc, 'self/mountinfo'), `1 0 0:1 / ${f.stale} rw - ext4 mock rw\n`);
  assert.equal(f.reclaim(digest).reason, 'mounted-path');
  assert.ok(fs.existsSync(f.stale));
});

test('CLI artifact cleanup refuses symlinked, hard-linked, or redirected candidates', t => {
  for (const link of [fs.symlinkSync, fs.linkSync]) {
    const f = fixture(t);
    fs.unlinkSync(f.stale);
    link(f.retained[0], f.stale);
    assert.equal(f.reclaim(f.record(f.begin())).reason, 'unsafe-artifact');
    assert.ok(fs.existsSync(f.retained[0]) && fs.existsSync(f.staleCli));
  }
  const f = fixture(t);
  const digest = f.record();
  const moved = path.join(f.release, 'other-deps');
  fs.renameSync(f.deps, moved);
  fs.symlinkSync(moved, f.deps);
  assert.equal(f.reclaim(digest).reason, 'unsafe-path');
  assert.ok(fs.existsSync(f.stale));
});

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { reclaimedVerification, reclaimVerification } from './build-cleanup.mjs';
import { auditRequest } from './build-process-audit.mjs';
import { fileHash, treeDigest, writeNew } from './build-workflow.mjs';
import { archiveFailedInstalledCheck, installedParity, nextBuildCapacity } from '../build-workflow.mjs';

function write(file, value = 'synthetic') {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, value);
}
const stage = { phase: 'clean-app', availableBytes: 1, requiredBytes: 0, availableInodes: 1, reserveInodes: 0,
  retainedGrowthBytes: 0, retainedGrowthInodes: 0 };

// Short root under /tmp: the workflow limits the run TMPDIR to 50 bytes.
function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync('/tmp/bv-'));
  const previous = { XDG_CACHE_HOME: process.env.XDG_CACHE_HOME, HOME: process.env.HOME };
  Object.assign(process.env, { XDG_CACHE_HOME: path.join(root, 'c'), HOME: path.join(root, 'h') });
  t.after(() => {
    for (const [name, value] of Object.entries(previous))
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const repo = path.join(root, 'repo'), runs = path.join(root, 'c/codex-desktop-dev'), run = path.join(runs, 'r');
  write(path.join(repo, '.gitignore'), 'dist/\ncodex-app-build-*/\n.codex-app-build-*\ncodex-app-build-*.backup-*/\n');
  execFileSync('git', ['init', '-q', repo]);
  for (const dir of [run, path.join(run, 't'), path.join(run, 'work')]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const commit = 'a'.repeat(40), tag = commit.slice(0, 8) + '-r';
  const plan = { run, tmp: path.join(run, 't'), work: path.join(run, 'work'), packageVersion: '1.0',
    pin: { commit, featureConfig: path.join(repo, 'features.json') }, upstream: { architecture: 'x64' },
    app: path.join(repo, 'codex-app-build-' + tag), packageRoot: path.join(repo, 'dist/deb-root-build-' + tag),
    deb: path.join(repo, 'dist/rosterloom_1.0_x64.deb'), helpers: [] };
  const verify = path.join(plan.work, 'verify'), installed = path.join(root, 'installed');
  for (const base of [path.join(verify, 'opt/rosterloom'), installed]) {
    write(path.join(base, 'payload'), 'app'); write(path.join(base, 'resources/app.asar'), 'asar');
    fs.symlinkSync('payload', path.join(base, 'link'));
  }
  write(path.join(verify, 'usr/bin/tool'));
  write(plan.deb, 'package'); write(path.join(run, 'failed.log'));
  writeNew(path.join(run, 'plan.json'), plan);
  const sha256 = fileHash(plan.deb);
  const receipt = (name, value) => writeNew(path.join(run, name + '.json'), { schemaVersion: 1, ok: true, stage: name,
    planSha256: fileHash(path.join(run, 'plan.json')), sourceCommit: commit, ...value });
  receipt('package', { sha256, packageTreeSha256: treeDigest(verify) });
  receipt('verification', { packageSha256: sha256 });
  receipt('finalization', {});
  const proc = path.join(root, 'proc');
  write(path.join(proc, 'self/mountinfo'), '1 0 0:1 / / rw - ext4 x rw\n');
  const checkpoint = name => JSON.parse(fs.readFileSync(path.join(run, name + '.json'), 'utf8'));
  const clean = (capacity = { passed: false, projection: { stages: [stage] } }) =>
    reclaimVerification(plan, { repo, checkpoint, capacity, procRoot: proc });
  const parity = () => installedParity(plan, checkpoint('package'), installed);
  return { root, repo, runs, run, plan, verify, installed, proc, clean, parity };
}
function assertHeld(f, result, reason) {
  assert.equal(result.reason, reason);
  assert.equal(fs.existsSync(path.join(f.verify, 'opt/rosterloom/payload')), true);
}

test('a successful handoff removes only the verification copy and later checks still work', t => {
  const f = fixture(t);
  assert.equal(f.parity().passed, true);
  assert.equal(f.clean().outcome, 'removed');
  assert.equal(fs.existsSync(f.verify), false);
  for (const file of [f.plan.deb, ...['plan', 'package', 'verification', 'finalization'].map(name => path.join(f.run, name + '.json')),
    path.join(f.run, 'failed.log')]) assert.equal(fs.existsSync(file), true, file);
  assert.equal(f.parity().passed, true);
  const capacity = nextBuildCapacity(f.plan, () => assert.fail('the removed payload was measured again'));
  assert.equal(capacity.passed, true);
  assert.notEqual(capacity.projection.stages[0].availableBytes, stage.availableBytes);
  assert.equal(f.clean(capacity).outcome, 'absent');
  write(path.join(f.installed, 'payload'), 'changed');
  write(path.join(f.installed, 'extra'));
  assert.deepEqual(f.parity().mismatches.sort(), ['extra', 'payload']);
});

test('unmeasured sizes, changed evidence or an unfinished build keep the copy', t => {
  const f = fixture(t);
  assertHeld(f, f.clean({ passed: false, reason: 'BUILD_CAPACITY_OR_DEVICE_UNPROVEN' }), 'next-build-sizes-unmeasured');
  write(path.join(f.verify, 'usr/bin/tool'), 'changed');
  assertHeld(f, f.clean(), 'content-changed');
  assert.equal(reclaimedVerification(f.plan), null);
  write(f.plan.deb, 'other package');
  assertHeld(f, f.clean(), 'package-changed');
  fs.rmSync(path.join(f.run, 'finalization.json'));
  assertHeld(f, f.clean(), 'safety-check-failed');
});

test('a live user, mount, retained input or unfinished run holds the copy, and a retry removes it', t => {
  const f = fixture(t);
  fs.mkdirSync(path.join(f.proc, '42'));
  fs.symlinkSync(path.join(f.verify, 'opt'), path.join(f.proc, '42/cwd'));
  assertHeld(f, f.clean(), 'in-use');
  assert.equal(f.parity().passed, true);
  fs.rmSync(path.join(f.proc, '42'), { recursive: true });

  const mounts = path.join(f.proc, 'self/mountinfo'), before = fs.readFileSync(mounts);
  fs.appendFileSync(mounts, `2 1 0:1 / ${f.verify}/opt rw - ext4 x rw\n`);
  assertHeld(f, f.clean(), 'mount');
  fs.writeFileSync(mounts, before);

  f.plan.prebuiltRoot = path.join(f.verify, 'opt/rosterloom');
  assertHeld(f, f.clean(), 'holds-retained-input');
  delete f.plan.prebuiltRoot;
  assert.equal(f.clean().outcome, 'removed');
});

test('an unfinished run in either managed root, at any depth, holds the copy until its plan is finalized', t => {
  const f = fixture(t), alias = path.join(f.root, 'alias');
  fs.symlinkSync(path.join(f.verify, 'opt'), alias);
  const durable = path.join(f.root, 'h/.local/state/codex-builds');
  for (const [run, reference] of [
    [path.join(f.runs, 'next'), { helpers: [{ file: path.join(f.verify, 'usr/bin/tool') }] }],
    [path.join(durable, 'next'), { referenceApp: path.join(f.verify, 'opt/rosterloom') }],
    [path.join(durable, 'group/next'), { prebuiltRoot: path.join(alias, 'rosterloom') }],
  ]) {
    const file = path.join(run, 'plan.json'), finalization = path.join(run, 'finalization.json');
    write(file, `{"referenceApp":"${f.verify}`);
    assertHeld(f, f.clean(), 'needed-by-unfinished-run');
    write(file, JSON.stringify({ run, pin: { commit: 'b' }, ...reference }));
    assertHeld(f, f.clean(), 'needed-by-unfinished-run');
    write(finalization, '{}');
    assertHeld(f, f.clean(), 'needed-by-unfinished-run');
    write(finalization, JSON.stringify({ schemaVersion: 1, ok: true, stage: 'finalization', planSha256: fileHash(file), sourceCommit: 'b' }));
  }
  // An evidence copy of a plan cannot run, so it holds nothing.
  write(path.join(durable, 'evidence/plan.json'), JSON.stringify({ run: '/elsewhere', referenceApp: f.verify }));
  const list = fs.readdirSync;
  const mock = t.mock.method(fs, 'readdirSync', (dir, ...args) => {
    if (dir === path.join(durable, 'group')) throw Object.assign(Error(), { code: 'EACCES' });
    return list(dir, ...args);
  });
  assertHeld(f, f.clean(), 'safety-check-failed');
  mock.mock.restore();
  assert.equal(f.clean().outcome, 'removed');
});

test('a damaged manifest falls back to an intact copy, and missing evidence fails by name', t => {
  const f = fixture(t), manifest = path.join(f.run, 'verified-payload-manifest.json');
  fs.mkdirSync(path.join(f.proc, '42'));
  fs.symlinkSync(f.verify, path.join(f.proc, '42/cwd'));
  assertHeld(f, f.clean(), 'in-use');
  assert.ok(reclaimedVerification(f.plan));
  fs.rmSync(manifest);
  assert.equal(f.parity().passed, true);
  fs.rmSync(f.verify, { recursive: true });
  assert.throws(f.parity, /BUILD_VERIFIED_MANIFEST_CHANGED/);
  fs.rmSync(path.join(f.run, 'verification-reclaim.json'));
  assert.throws(f.parity, /BUILD_VERIFIED_PAYLOAD_MISSING/);
});

test('an installed check reading the copy is visible to a concurrent handoff', t => {
  const f = fixture(t), read = fs.readdirSync;
  let visible = false;
  t.mock.method(fs, 'readdirSync', (dir, ...args) => {
    if (dir === f.verify && !visible) visible = read('/proc/self/fd').some(fd => {
      try { return fs.readlinkSync('/proc/self/fd/' + fd) === f.verify; } catch { return false; }
    });
    return read(dir, ...args);
  });
  assert.equal(f.parity().passed, true);
  assert.equal(visible, true);
});

test('a failed installed check is archived for retry; passed, unsettled and latched checks are not', t => {
  const f = fixture(t), file = name => path.join(f.run, name);
  const settled = { state: 'command-failed', attention_required: false, process_group_empty: true, residual_process_count: 0 };
  assert.equal(archiveFailedInstalledCheck(f.plan), null);
  write(file('installed.log'), 'first attempt');
  assert.throws(() => archiveFailedInstalledCheck(f.plan), /BUILD_INSTALLED_CHECK_UNSETTLED/);
  write(file('installed-guard.json'), JSON.stringify({ ...settled, attention_required: true }));
  assert.throws(() => archiveFailedInstalledCheck(f.plan), /BUILD_GUARD_STOP_LATCHED/);
  write(file('installed-guard.json'), JSON.stringify(settled));
  const archive = archiveFailedInstalledCheck(f.plan);
  assert.equal(fs.readFileSync(path.join(archive, 'installed.log'), 'utf8'), 'first attempt');
  assert.equal(fs.existsSync(file('installed-guard.json')), false);
  write(file('installed.json'), '{}');
  assert.throws(() => archiveFailedInstalledCheck(f.plan), /BUILD_INSTALLED_CHECK_ALREADY_PASSED/);
});

test('a symlinked copy is never followed', t => {
  const f = fixture(t), elsewhere = path.join(f.root, 'elsewhere');
  fs.renameSync(f.verify, elsewhere); fs.symlinkSync(elsewhere, f.verify);
  assertHeld(f, f.clean(), 'symlink');
});

test('an interrupted removal stays verifiable and resumes, but foreign content stops it', t => {
  const f = fixture(t), remove = fs.rmSync;
  const mock = t.mock.method(fs, 'rmSync', (file, ...args) => {
    if (file !== f.verify) return remove(file, ...args);
    remove(path.join(f.verify, 'opt/rosterloom/resources'), { recursive: true });
    throw Error('interrupted');
  });
  assert.equal(f.clean().outcome, 'partial');
  mock.mock.restore();
  assert.equal(f.parity().passed, true);
  write(path.join(f.verify, 'foreign'));
  assertHeld(f, f.clean(), 'content-changed');
  fs.rmSync(path.join(f.verify, 'foreign'));
  assert.equal(f.clean().outcome, 'removed');
});

test('a changed manifest never stands in for the removed copy', t => {
  const f = fixture(t);
  assert.equal(f.clean().outcome, 'removed');
  fs.appendFileSync(path.join(f.run, 'verified-payload-manifest.json'), ' ');
  assert.throws(f.parity, /BUILD_VERIFIED_MANIFEST_CHANGED/);
  assert.equal(nextBuildCapacity(f.plan).passed, false);
});

test('the privileged audit accepts only the exact verification directory of a managed run', t => {
  const f = fixture(t), uid = process.getuid();
  assert.match(auditRequest(f.verify, uid), /^(clear|in-use|incomplete-process-audit)$/);
  for (const target of [f.plan.work, path.join(f.verify, 'opt'), f.run])
    assert.throws(() => auditRequest(target, uid), /invalid-target/);
});

test('handoff measures sizes, removes the copy, then projects capacity from fresh free space', () => {
  const source = fs.readFileSync(new URL('../build-workflow.mjs', import.meta.url), 'utf8');
  const order = ["checkpoint(plan, 'finalization')", 'aptHandoff(plan.deb', 'reclaimVerification(plan, {', 'capacity: nextBuildCapacity(plan)',
    'writeNew(cleanupFile', 'const nextBuild = nextBuildCapacity(plan)']
    .map(marker => source.indexOf(marker));
  assert.equal(order.includes(-1), false);
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
  assert.equal(source.match(/reclaimVerification\(/g).length, 1);
});

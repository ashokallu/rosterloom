import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync, spawnSync } from 'node:child_process';
import { projectCapacity, compareTrees, treeDigest, requireReceipt, fileHash, readJson, writeNew,
  assertAbsent, privateDirectory, requiredHelpers, captureHelpers, assertHelpers, assertUpdaterFresh, sourcePin, assertSourcePin,
  assertSourceFreshness } from './build-workflow.mjs';
import { shellQuote, assertIgnoredOutputs } from './build-workflow.mjs';
import { main, fullChainCapacity, nextBuildCapacity, assertPackagedBuilder, checkReference } from '../build-workflow.mjs';
import space from '../../.codex/skills/codex-desktop-custom-build/scripts/check-build-space.js';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bwtest-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}
test('preflight rejects an updater older than Cargo or nested updater sources', t => {
  const root = fixture(t), repo = path.join(root, 'repo'), updaterDir = path.join(repo, 'updater', 'src');
  const binary = path.join(root, 'updater-bin');
  fs.mkdirSync(updaterDir, { recursive: true });
  const manifest = path.join(repo, 'Cargo.toml'), lock = path.join(repo, 'Cargo.lock');
  const source = path.join(updaterDir, 'main.rs');
  for (const file of [manifest, lock, source]) fs.writeFileSync(file, 'source');
  fs.writeFileSync(binary, 'binary', { mode: 0o755 });
  const old = 1700000000, fresh = old + 10, newer = fresh + 10;
  for (const file of [manifest, lock, source]) fs.utimesSync(file, old, old);
  fs.utimesSync(binary, fresh, fresh);
  assert.doesNotThrow(() => assertUpdaterFresh(repo, binary));
  for (const file of [manifest, lock, source]) {
    fs.utimesSync(file, newer, newer);
    assert.throws(() => assertUpdaterFresh(repo, binary), /BUILD_UPDATER_STALE/);
    fs.utimesSync(file, old, old);
  }
  fs.chmodSync(binary, 0o644);
  assert.throws(() => assertUpdaterFresh(repo, binary), /BUILD_UPDATER_STALE/);
});
const phase = { availableBytes: 100, requiredBytes: 60, retainedGrowthBytes: 30, retainedGrowthInodes: 1, availableInodes: 101, reserveInodes: 100 };
test('build input hashing refuses a FIFO without blocking', t => {
  const root = fixture(t), fifo = path.join(root, 'input-fifo');
  assert.equal(spawnSync('/usr/bin/mkfifo', [fifo]).status, 0);
  const moduleUrl = new URL('./build-workflow.mjs', import.meta.url).href;
  const source = `import { fileHash } from ${JSON.stringify(moduleUrl)};\n` +
    `try { fileHash(${JSON.stringify(fifo)}); process.exit(9); } catch { process.exit(0); }\n`;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', source],
    { encoding: 'utf8', timeout: 2000 });
  assert.equal(result.error?.code, undefined, 'build input hashing blocked on a FIFO');
  assert.equal(result.status, 0, result.stderr);
});

test('build input hashing refuses a file that grows while being read', t => {
  const root = fixture(t), file = path.join(root, 'input');
  fs.writeFileSync(file, 'original');
  const original = fs.readSync; let changed = false;
  t.mock.method(fs, 'readSync', function(fd, ...args) {
    const count = original.call(this, fd, ...args);
    if (!changed && count > 0) { changed = true; fs.appendFileSync(file, 'changed'); }
    return count;
  });
  assert.throws(() => fileHash(file), /BUILD_FILE_CHANGED/);
  assert.equal(changed, true);
});

test('future copy sizes count both hardlinked paths instead of one retained inode', t => {
  const root = fixture(t), original = path.join(root, 'cli'), second = path.join(root, 'retained-cli');
  fs.writeFileSync(original, Buffer.alloc(16384, 7));
  const before = space.copyInputBytes(root);
  fs.linkSync(original, second);
  assert(space.copyInputBytes(root) >= before + 16384);
  assert.equal(fs.statSync(original).ino, fs.statSync(second).ino);
});
test('full-chain projection includes retained app and package growth, not independent green phases', () => {
  const result = projectCapacity([phase, phase, phase]);
  assert.deepEqual(result.stages.map(row => row.projectedAvailableBytes), [100, 70, 40]);
  assert.deepEqual(result.stages.map(row => row.projectedAvailableInodes), [101, 100, 99]);
  assert.equal(result.passed, false); assert.equal(result.freshGuardRequired, true);
});
test('byte boundary passes, inode boundary and unknown evidence hold', () => {
  assert.equal(projectCapacity([{ ...phase, availableBytes: 60 }]).passed, true);
  assert.equal(projectCapacity([{ ...phase, availableInodes: 100 }]).passed, false);
  for (const value of [undefined, NaN, -1, Infinity]) assert.throws(() => projectCapacity([{ ...phase, requiredBytes: value }]));
  assert.throws(() => projectCapacity([]));
});
test('planning substitutes measured references for future outputs and rejects unknown filesystems', t => {
  const root = fixture(t), deb = path.join(root, 'old.deb'); fs.writeFileSync(deb, 'package');
  const plan = { referenceApp: root, referenceDeb: deb, prebuiltRoot: root, tmp: root, work: root,
    app: path.join(root, 'new'), packageRoot: path.join(root, 'pkg'), deb: path.join(root, 'new.deb'), upstreamDeb: deb };
  const phases = [];
  const inspect = request => {
    phases.push(request.phase);
    for (const row of request.roles) {
      if (row.name === 'clean_app') assert.equal(row.path, plan.referenceApp);
      if (row.name === 'final_deb') assert.equal(row.path, plan.referenceDeb);
    }
    return { ok: true, filesystems: [{ available_bytes: 100, required_bytes: 80, available_inodes: 10, reserve_inodes: 1 }] };
  };
  const report = fullChainCapacity(plan, inspect, () => 10);
  assert.deepEqual(phases, ['clean-app', 'final-package', 'package-verification']);
  assert.equal(report.passed, false, 'individually green guards are insufficient for the whole chain');
  assert.throws(() => fullChainCapacity(plan, () => ({ ok: true, filesystems: [] }), () => 10));
});
function handoffPlan(t) {
  const root = fixture(t), run = path.join(root, 'run'), work = path.join(run, 'work');
  const plan = { run, work, tmp: path.join(run, 't'), app: path.join(root, 'app'),
    packageRoot: path.join(root, 'pkg'), deb: path.join(root, 'current.deb'), upstreamDeb: path.join(root, 'upstream.deb') };
  for (const dir of [work, plan.tmp, plan.app, plan.packageRoot, path.join(work, 'verify/opt/rosterloom/update-builder')])
    fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(plan.deb, 'package');
  return plan;
}
test('verified updater plans select the packaging-only capacity phase without Cargo targets', t => {
  const plan = handoffPlan(t); plan.referenceApp = plan.app; plan.referenceDeb = plan.deb;
  plan.prebuiltRoot = plan.app; plan.updater = { file: path.join(plan.app, 'updater') };
  fs.writeFileSync(plan.updater.file, 'binary', { mode: 0o755 });
  const phases = [];
  fullChainCapacity(plan, request => {
    phases.push(request.phase);
    if (request.phase === 'final-package-prebuilt') {
      assert(request.roles.some(r => r.name === 'prebuilt_updater' && r.path === plan.updater.file));
      assert(!request.roles.some(r => ['top_target', 'nested_target'].includes(r.name)));
    }
    return capacityReport();
  }, () => 10, () => 1);
  assert.deepEqual(phases, ['clean-app', 'final-package-prebuilt', 'package-verification']);
});
const capacityReport = () => ({ ok: true,
  filesystems: [{ available_bytes: 1000, required_bytes: 80, available_inodes: 100, reserve_inodes: 10 }] });
test('handoff measures a fresh next build using the verified payload, without crediting retained construction output', t => {
  const plan = handoffPlan(t), requests = [], measured = [];
  const result = nextBuildCapacity(plan, request => { requests.push(request); return capacityReport(); },
    file => { measured.push(file); return 10; }, () => 1);
  assert.equal(result.passed, true); assert.equal(result.cleanupAuthorized, false);
  assert.equal(result.projection.freshGuardRequired, true);
  const app = path.join(plan.work, 'verify/opt/rosterloom');
  assert.deepEqual(measured, [app, path.join(app, 'update-builder')]);
  assert.deepEqual(requests.map(row => row.phase), ['clean-app', 'final-package', 'package-verification']);
  for (const { roles } of requests) for (const role of roles) {
    if (['tmpdir', 'report_dir', 'cache_dir', 'output_app', 'package_root', 'verification_workspace'].includes(role.name)) {
      assert.equal(fs.existsSync(role.path), false, role.name);
      assert.notEqual(role.path, plan.app); assert.notEqual(role.path, plan.packageRoot);
    }
    if (['clean_app', 'reference_app'].includes(role.name)) assert.equal(role.path, app);
    if (role.name === 'final_deb') assert.equal(role.path, plan.deb);
  }
  assert.equal(fs.existsSync(path.join(plan.run, 'next-build')), false);
  for (const file of [plan.app, plan.packageRoot, plan.deb]) assert.equal(fs.existsSync(file), true);
});
test('handoff holds when individually green phases cannot retain enough capacity for the full next build', t => {
  const plan = handoffPlan(t);
  const result = nextBuildCapacity(plan, () => ({ ok: true,
    filesystems: [{ available_bytes: 100, required_bytes: 80, available_inodes: 100, reserve_inodes: 10 }] }), () => 10, () => 1);
  assert.equal(result.passed, false); assert.equal(result.projection.passed, false);
  assert.equal(result.cleanupAuthorized, false);
});
test('handoff retains failed storage evidence and holds unknown capacity or insufficient inodes', t => {
  const plan = handoffPlan(t), failed = { ...capacityReport(), ok: false };
  const blocked = nextBuildCapacity(plan, () => failed, () => 10, () => 1);
  assert.equal(blocked.passed, false); assert.deepEqual(blocked.reports, [failed]);
  assert.match(blocked.reason, /CAPACITY_OR_DEVICE_UNPROVEN/);
  assert.equal(nextBuildCapacity(plan, () => ({ ok: true, filesystems: [] }), () => 10, () => 1).passed, false);
  assert.equal(nextBuildCapacity(plan, () => { throw Error('UNREADABLE_CAPACITY'); }, () => 10, () => 1).passed, false);
  assert.equal(nextBuildCapacity(plan, () => ({ ok: true,
    filesystems: [{ available_bytes: 1000, required_bytes: 80, available_inodes: 10, reserve_inodes: 10 }] }), () => 10, () => 1).passed, false);
});
test('handoff cannot borrow an occupied or symlinked future output path', t => {
  const plan = handoffPlan(t), future = plan.app + '.next-build'; let inspected = false;
  const inspect = () => { inspected = true; return capacityReport(); };
  fs.mkdirSync(future);
  assert.equal(nextBuildCapacity(plan, inspect, () => 10, () => 1).passed, false);
  fs.rmdirSync(future); fs.symlinkSync(plan.app, future);
  assert.equal(nextBuildCapacity(plan, inspect, () => 10, () => 1).passed, false);
  assert.equal(inspected, false); assert.equal(fs.lstatSync(future).isSymbolicLink(), true);
});
test('the handoff command always checks fresh capacity, records its binding and fails a held closeout', () => {
  const source = fs.readFileSync(new URL('../build-workflow.mjs', import.meta.url), 'utf8');
  const handoff = source.slice(source.indexOf("} else if (command === 'handoff')"), source.indexOf("} else if (command === 'installed-check')"));
  assert.match(handoff, /const nextBuild = nextBuildCapacity\(plan\);/);
  assert.match(handoff, /planSha256: plan.digest, sourceCommit: plan.pin.commit, packageSha256: verified.packageSha256/);
  assert.match(handoff, /nextBuildStorageReady: nextBuild.passed/);
  assert.match(handoff, /if \(!nextBuild.passed\) throw Error\('BUILD_NEXT_BUILD_CAPACITY_HELD'\)/);
});
test('an old app remains invalid without a separately pinned signed footprint', t => {
  const root = fixture(t); fs.mkdirSync(path.join(root, '.codex-linux'));
  writeNew(path.join(root, '.codex-linux/build-info.json'), {
    upstreamLinuxPackage: { sha256: 'a'.repeat(64) }, linuxFeatures: { enabled: ['one'] } });
  const plan = { referenceApp: root, upstream: { sha256: 'b'.repeat(64) }, enabled: ['one'] };
  assert.throws(() => checkReference(plan), /REFERENCE_UPSTREAM_CHANGED/);
  assert.doesNotThrow(() => checkReference({ ...plan, upstream: { sha256: 'a'.repeat(64) } }));
  assert.throws(() => checkReference({ ...plan, footprint: { file: '/unbound/file', sha256: 'a'.repeat(64) }, work: root }), /FOOTPRINT_CHANGED/);
});
test('receipts must bind the exact stage, plan and source, not a success boolean', () => {
  const binding = { planSha256: 'a'.repeat(64), sourceCommit: 'b'.repeat(40), stage: 'preflight' };
  const receipt = { schemaVersion: 1, ok: true, ...binding };
  assert.equal(requireReceipt(receipt, binding), receipt);
  for (const change of [{ schemaVersion: 2 }, { ok: false }, { stage: 'verification' }, { planSha256: 'c' }, { sourceCommit: 'd' }])
    assert.throws(() => requireReceipt({ ...receipt, ...change }, binding), /CHECKPOINT_MISSING/);
});
test('payload parity covers non-ASAR bytes, modes, missing files, additions and symlink targets', t => {
  const root = fixture(t), a = path.join(root, 'a'), b = path.join(root, 'b');
  fs.mkdirSync(a); fs.mkdirSync(b);
  for (const dir of [a, b]) { fs.writeFileSync(path.join(dir, 'code.mjs'), 'source'); fs.symlinkSync('code.mjs', path.join(dir, 'link')); }
  assert.equal(compareTrees(a, b).passed, true);
  const original = treeDigest(a);
  fs.writeFileSync(path.join(b, 'code.mjs'), 'other'); assert.equal(compareTrees(a, b).passed, false);
  fs.writeFileSync(path.join(b, 'code.mjs'), 'source'); fs.chmodSync(path.join(b, 'code.mjs'), 0o700);
  assert.equal(compareTrees(a, b).passed, false);
  fs.chmodSync(path.join(b, 'code.mjs'), fs.statSync(path.join(a, 'code.mjs')).mode & 0o777);
  fs.unlinkSync(path.join(b, 'link')); fs.symlinkSync('elsewhere', path.join(b, 'link'));
  assert.equal(compareTrees(a, b).passed, false);
  fs.writeFileSync(path.join(a, 'extra'), 'new'); assert.notEqual(treeDigest(a), original);
});
test('only the explicit top-level control directory is omitted from staged payload parity', t => {
  const root = fixture(t), a = path.join(root, 'a'), b = path.join(root, 'b');
  fs.mkdirSync(a); fs.mkdirSync(b); fs.mkdirSync(path.join(a, 'DEBIAN'));
  for (const dir of [a, b]) fs.writeFileSync(path.join(dir, 'payload'), 'same');
  fs.writeFileSync(path.join(a, 'DEBIAN/control'), 'metadata');
  assert.equal(compareTrees(a, b, { omitTop: ['DEBIAN'] }).passed, true);
  fs.writeFileSync(path.join(b, 'unexpected'), 'bad'); assert.equal(compareTrees(a, b, { omitTop: ['DEBIAN'] }).passed, false);
});

test('evidence cannot overwrite a receipt or follow a symlink', t => {
  const root = fixture(t), file = path.join(root, 'receipt.json');
  privateDirectory(root); writeNew(file, { ok: true });
  assert.equal(readJson(file).ok, true); assert.throws(() => writeNew(file, {}));
  const link = path.join(root, 'link'); fs.symlinkSync(file, link);
  assert.throws(() => readJson(link)); assert.throws(() => fileHash(link)); assert.throws(() => assertAbsent(link));
  assertAbsent(path.join(root, 'new'));
  fs.chmodSync(root, 0o755); assert.throws(() => privateDirectory(root));
});
test('all enabled native helpers, the compositor companion, structured CLI and ACP gate are required', () => {
  assert.deepEqual(requiredHelpers([]).map(row => row.id), ['sigchld']);
  assert.deepEqual(requiredHelpers(['computer-use-linux', 'structured-user-decisions']).map(row => row.id),
    ['sigchld', 'computer-use', 'cosmic', 'indicator', 'structured-decisions']);
  assert.deepEqual(requiredHelpers(['project-codex-skills-only']).map(row => row.id),
    ['sigchld', 'structured-decisions']);
  assert.deepEqual(requiredHelpers(['acp-task-ui']).map(row => row.id), ['sigchld', 'acp-scope-gate']);
});
test('Rosterloom development source is fresh against the wrapper upstream, every other source against origin', t => {
  const repo = path.join(fixture(t), 'repo'); fs.mkdirSync(repo);
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const commit = message => { git('-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-m', message); return git('rev-parse', 'HEAD'); };
  const branch = 'local/codex-stable-features-20260819', features = path.join(repo, 'features.json');
  const rosterloom = 'https://github.com/ashokallu/rosterloom.git', wrapper = 'https://github.com/ilysenko/codex-desktop-linux.git';
  git('init', '-b', branch); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.invalid');
  fs.writeFileSync(features, '{}'); git('add', '.');
  const wrapperTip = commit('wrapper'), source = commit('source');
  // Parentless commits stand for the separate public history and an unmerged upstream tip.
  const unrelated = message => git('-c', 'commit.gpgsign=false', 'commit-tree', 'HEAD^{tree}', '-m', message);
  const publicTip = unrelated('public'), unmerged = unrelated('unmerged');
  git('update-ref', 'refs/remotes/origin/main', publicTip);
  git('update-ref', 'refs/remotes/upstream/main', wrapperTip);
  git('remote', 'add', 'origin', rosterloom); git('remote', 'add', 'upstream', wrapper);
  const tips = { origin: publicTip, upstream: wrapperTip };
  const check = (pin, live = {}) => assertSourceFreshness(pin, (_, remote) => {
    const tip = { ...tips, ...live }[remote];
    return tip ? `${tip}\trefs/heads/main\n` : '';
  });
  const pin = sourcePin(repo, features);
  assert.equal(pin.commit, source); assert.equal(pin.upstreamMain, wrapperTip);
  check(pin); assertSourcePin(pin);
  assert.throws(() => check(pin, { origin: wrapperTip }), /BUILD_ORIGIN_REFRESH_REQUIRED/);
  for (const upstream of [unmerged, '']) assert.throws(() => check(pin, { upstream }), /BUILD_UPSTREAM_REFRESH_REQUIRED/);
  assert.throws(() => assertSourceFreshness(pin, () => { throw Error('OFFLINE'); }), /OFFLINE/);

  // A checkout that never fetched upstream can still pin its source for a development
  // build; only strict-final validation refuses it.
  git('update-ref', '-d', 'refs/remotes/upstream/main');
  const unfetched = sourcePin(repo, features);
  assert.equal(unfetched.upstreamMain, null);
  assertSourcePin(unfetched);
  assert.throws(() => check(unfetched), /BUILD_UPSTREAM_REFRESH_REQUIRED/);
  git('update-ref', 'refs/remotes/upstream/main', wrapperTip);
  assert.throws(() => assertSourcePin(unfetched), /BUILD_INPUTS_CHANGED/);

  git('update-ref', 'refs/remotes/upstream/main', unmerged);
  assert.throws(() => assertSourcePin(pin), /BUILD_INPUTS_CHANGED/);
  assert.throws(() => check(sourcePin(repo, features), { upstream: unmerged }), /BUILD_UPSTREAM_MERGE_REQUIRED/);
  git('update-ref', 'refs/remotes/upstream/main', wrapperTip);

  for (const url of ['https://github.com/someone/codex-desktop-linux.git', wrapper + '.example', 'https://example.invalid/ilysenko/codex-desktop-linux']) {
    git('remote', 'set-url', 'upstream', url);
    assert.throws(() => check(pin), /BUILD_UPSTREAM_REMOTE_MISMATCH/);
  }
  git('remote', 'set-url', 'upstream', 'git@github.com:ilysenko/codex-desktop-linux.git'); check(pin);

  // A different origin or branch gets no exception: the unrelated origin/main must be merged.
  git('remote', 'set-url', 'origin', 'https://github.com/someone/rosterloom.git');
  assert.throws(() => assertSourcePin(pin), /BUILD_INPUTS_CHANGED/);
  const foreign = sourcePin(repo, features);
  assert.equal('upstreamMain' in foreign, false);
  assert.throws(() => check(foreign), /BUILD_ORIGIN_MERGE_REQUIRED/);
  git('remote', 'set-url', 'origin', rosterloom); git('switch', '-c', 'topic');
  const topic = sourcePin(repo, features);
  assert.equal('upstreamMain' in topic, false);
  assert.throws(() => check(topic), /BUILD_ORIGIN_MERGE_REQUIRED/);
  git('update-ref', 'refs/remotes/origin/main', wrapperTip);
  check(sourcePin(repo, features), { origin: wrapperTip });

  fs.writeFileSync(features, '{"dirty":true}');
  assert.throws(() => sourcePin(repo, features), /BUILD_CLEAN_COMMIT_REQUIRED/);
});
test('source, feature configuration and helper hashes cannot drift between checkpoints', t => {
  const root = fixture(t), repo = path.join(root, 'repo'), prebuilt = path.join(root, 'builder');
  fs.mkdirSync(repo); fs.mkdirSync(prebuilt);
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-b', 'main'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.invalid');
  for (const file of ['Cargo.toml', 'Cargo.lock', 'features.json']) fs.writeFileSync(path.join(repo, file), '{}');
  git('add', '.'); git('-c', 'commit.gpgsign=false', 'commit', '-m', 'fixture');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  const pin = sourcePin(repo, path.join(repo, 'features.json'));
  fs.mkdirSync(path.join(prebuilt, '.codex-linux')); writeNew(path.join(prebuilt, '.codex-linux/source-info.json'), { commit: pin.commit, dirty: false });
  const helper = path.join(prebuilt, requiredHelpers([])[0].relative);
  fs.mkdirSync(path.dirname(helper), { recursive: true }); fs.writeFileSync(helper, 'pinned', { mode: 0o644 });
  const helpers = captureHelpers(repo, prebuilt, []); assertHelpers(repo, helpers, []); assertSourcePin(pin);
  assert.throws(() => assertHelpers(repo, [], []), /COVERAGE_INCOMPLETE/);
  fs.writeFileSync(helper, 'changed'); assert.throws(() => assertHelpers(repo, helpers, []), /HELPER_CHANGED/);
  fs.writeFileSync(path.join(repo, 'features.json'), '{"changed":true}'); assert.throws(() => assertSourcePin(pin));
});
function helperFixture(t, enabled) {
  const root = fixture(t), repo = path.join(root, 'repo'), prebuilt = path.join(root, 'builder');
  fs.mkdirSync(repo); fs.mkdirSync(path.join(prebuilt, '.codex-linux'), { recursive: true });
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-b', 'main'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.invalid');
  for (const file of ['Cargo.toml', 'Cargo.lock']) fs.writeFileSync(path.join(repo, file), 'workspace');
  for (const spec of requiredHelpers(enabled)) {
    for (const input of spec.inputs) {
      // The pinned Rust toolchain file has no extension but is a file input, not a directory input.
      if (path.extname(input) || path.basename(input) === 'rust-toolchain-version') {
        fs.mkdirSync(path.dirname(path.join(repo, input)), { recursive: true });
        fs.writeFileSync(path.join(repo, input), spec.id);
      } else {
        fs.mkdirSync(path.join(repo, input), { recursive: true });
        fs.writeFileSync(path.join(repo, input, 'fixture-input'), spec.id);
      }
    }
    const file = path.join(prebuilt, spec.relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const body = spec.id === 'structured-decisions'
      ? "#!/bin/sh\nprintf '%s\\n' '--print-startup-config --startup-client-info --startup-sign-out'\n"
      : 'helper ' + spec.id;
    fs.writeFileSync(file, body, { mode: spec.id === 'sigchld' ? 0o644 : 0o755 });
    if (spec.id === 'structured-decisions') fs.writeFileSync(path.join(path.dirname(file), 'source-provenance.json'),
      JSON.stringify({ sha256: fileHash(file) }));
  }
  git('add', '.'); git('-c', 'commit.gpgsign=false', 'commit', '-m', 'helper fixture');
  const commit = git('rev-parse', 'HEAD'), metadata = path.join(prebuilt, '.codex-linux/source-info.json');
  const save = info => fs.writeFileSync(metadata, JSON.stringify(info));
  save({ commit, dirty: false });
  const change = file => {
    fs.appendFileSync(path.join(repo, file), '\nchanged');
    git('add', '.'); git('-c', 'commit.gpgsign=false', 'commit', '-m', 'changed input');
    return git('rev-parse', 'HEAD');
  };
  return { repo, prebuilt, git, commit, metadata, save, change };
}
test('standalone helper provenance does not borrow workspace Cargo inputs, but covers its own inputs', t => {
  const enabled = ['structured-user-decisions', 'mcp-helper-reaper', 'global-dictation'];
  for (const id of ['sigchld', 'dictation', 'reaper', 'structured-decisions']) {
    const f = helperFixture(t, enabled);
    f.change('Cargo.lock');
    const helpers = captureHelpers(f.repo, f.prebuilt, enabled);
    assert(helpers.every(row => row.sourceCommit === f.commit));
    assert(helpers.every(row => !row.inputs.includes('Cargo.lock') && !row.inputs.includes('Cargo.toml')));
    assertHelpers(f.repo, helpers, enabled);
    const input = requiredHelpers(enabled).find(spec => spec.id === id).inputs[0];
    f.change(path.extname(input) ? input : path.join(input, 'fixture-input'));
    assert.throws(() => captureHelpers(f.repo, f.prebuilt, enabled), new RegExp('HELPER_SOURCE_CHANGED:' + id));
  }
});

test('structured CLI reuse binds every compiled input without borrowing staging or documentation', t => {
  const enabled = ['structured-user-decisions'];
  const inputs = requiredHelpers(enabled).find(spec => spec.id === 'structured-decisions').inputs;
  assert.deepEqual(inputs, [
    'linux-features/structured-user-decisions/build-source.sh',
    'linux-features/structured-user-decisions/rust-toolchain-version',
    'linux-features/structured-user-decisions/patch-digest.sh',
    'linux-features/structured-user-decisions/codex-0.180.0-alpha.5.1.patch',
    'linux-features/project-codex-skills-only/codex-0.180.0-alpha.5.1.patch',
  ]);
  for (const input of inputs) {
    const f = helperFixture(t, enabled);
    f.change(input);
    assert.throws(() => captureHelpers(f.repo, f.prebuilt, enabled), /HELPER_SOURCE_CHANGED:structured-decisions/);
  }
  const f = helperFixture(t, enabled);
  for (const file of ['stage.sh', 'README.md', 'test.js']) {
    fs.writeFileSync(path.join(f.repo, 'linux-features/structured-user-decisions', file), 'staging-only');
  }
  f.git('add', '.'); f.git('-c', 'commit.gpgsign=false', 'commit', '-m', 'staging-only change');
  const helpers = captureHelpers(f.repo, f.prebuilt, enabled);
  assert(helpers.every(row => row.sourceCommit === f.commit));
  assertHelpers(f.repo, helpers, enabled);
});
test('workspace helpers require current Cargo inputs while per-helper records preserve independent source commits', t => {
  const enabled = ['computer-use-linux'], f = helperFixture(t, enabled);
  const current = f.change('Cargo.lock');
  assert.throws(() => captureHelpers(f.repo, f.prebuilt, enabled), /HELPER_SOURCE_CHANGED:computer-use/);
  const helperSources = Object.fromEntries(requiredHelpers(enabled).map(spec => [spec.id, {
    sourceCommit: spec.id === 'sigchld' ? f.commit : current,
    sha256: fileHash(path.join(f.prebuilt, spec.relative)),
  }]));
  f.save({ commit: current, dirty: false, helperSources });
  const helpers = captureHelpers(f.repo, f.prebuilt, enabled);
  assert.equal(helpers[0].sourceCommit, f.commit);
  for (const row of helpers.slice(1)) {
    assert.equal(row.sourceCommit, current);
    assert(row.inputs.includes('Cargo.toml')); assert(row.inputs.includes('Cargo.lock'));
  }
  assertHelpers(f.repo, helpers, enabled);
  f.change('computer-use-linux/fixture-input');
  assert.throws(() => captureHelpers(f.repo, f.prebuilt, enabled), /HELPER_SOURCE_CHANGED:computer-use/);
});
test('per-helper source records require exact enabled coverage, valid commits and actual hashes', t => {
  const enabled = ['mcp-helper-reaper'], f = helperFixture(t, enabled);
  const helperSources = Object.fromEntries(requiredHelpers(enabled).map(spec => [spec.id, {
    sourceCommit: f.commit, sha256: fileHash(path.join(f.prebuilt, spec.relative)),
  }]));
  const save = sources => f.save({ commit: f.commit, dirty: false, helperSources: sources });
  for (const bad of [null, [], {}, { ...helperSources, unknown: helperSources.sigchld }, { sigchld: helperSources.sigchld }]) {
    save(bad); assert.throws(() => captureHelpers(f.repo, f.prebuilt, enabled), /HELPER_SOURCE_COVERAGE_INVALID/);
  }
  for (const bad of [{ sourceCommit: 'HEAD', sha256: helperSources.sigchld.sha256 },
    { ...helperSources.sigchld, sha256: 'invalid' }, { ...helperSources.sigchld, invented: true }]) {
    save({ ...helperSources, sigchld: bad });
    assert.throws(() => captureHelpers(f.repo, f.prebuilt, enabled), /HELPER_SOURCE_PROVENANCE_INVALID/);
  }
  save({ ...helperSources, sigchld: { ...helperSources.sigchld, sourceCommit: 'f'.repeat(40) } });
  assert.throws(() => captureHelpers(f.repo, f.prebuilt, enabled), /HELPER_SOURCE_PROVENANCE_INVALID:sigchld/);
  save({ ...helperSources, sigchld: { ...helperSources.sigchld, sha256: 'a'.repeat(64) } });
  assert.throws(() => captureHelpers(f.repo, f.prebuilt, enabled), /HELPER_HASH_MISMATCH:sigchld/);
  save(helperSources); assertHelpers(f.repo, captureHelpers(f.repo, f.prebuilt, enabled), enabled);
});
test('ACP scope gate capture requires its own source record and binds only its tracked build inputs', t => {
  const enabled = ['acp-task-ui'];
  const gate = requiredHelpers(enabled).find(row => row.id === 'acp-scope-gate');
  const records = f => Object.fromEntries(requiredHelpers(enabled).map(spec => [spec.id, {
    sourceCommit: f.commit, sha256: fileHash(path.join(f.prebuilt, spec.relative)),
  }]));
  const save = (f, helperSources) => f.save({ commit: f.commit, dirty: false, helperSources });

  const missing = helperFixture(t, enabled);
  assert.throws(() => captureHelpers(missing.repo, missing.prebuilt, enabled),
    /HELPER_SOURCE_PROVENANCE_REQUIRED:acp-scope-gate/);

  const partial = helperFixture(t, enabled), partialRecords = records(partial);
  save(partial, { sigchld: partialRecords.sigchld });
  assert.throws(() => captureHelpers(partial.repo, partial.prebuilt, enabled),
    /HELPER_SOURCE_COVERAGE_INVALID/);

  const f = helperFixture(t, enabled), helperSources = records(f);
  save(f, helperSources);
  const helpers = captureHelpers(f.repo, f.prebuilt, enabled);
  const row = helpers.find(candidate => candidate.id === 'acp-scope-gate');
  assert.equal(row.env, 'CODEX_HOST_SCOPE_GATE_SOURCE');
  assert.equal(row.sourceCommit, f.commit);
  assert.deepEqual(row.inputs, ['linux-features/acp-task-ui/host-scope-gate/gate.c',
    'linux-features/acp-task-ui/host-scope-gate/build.sh']);
  assertHelpers(f.repo, helpers, enabled);

  const documented = helperFixture(t, enabled);
  save(documented, records(documented));
  fs.writeFileSync(path.join(documented.repo, 'linux-features/acp-task-ui/host-scope-gate/README.md'), 'docs');
  documented.git('add', '.'); documented.git('-c', 'commit.gpgsign=false', 'commit', '-m', 'docs');
  assertHelpers(documented.repo, captureHelpers(documented.repo, documented.prebuilt, enabled), enabled);

  for (const input of ['gate.c', 'build.sh']) {
    const changed = helperFixture(t, enabled);
    save(changed, records(changed));
    changed.change('linux-features/acp-task-ui/host-scope-gate/' + input);
    assert.throws(() => captureHelpers(changed.repo, changed.prebuilt, enabled),
      /HELPER_SOURCE_CHANGED:acp-scope-gate/);
  }

  const bytes = helperFixture(t, enabled);
  save(bytes, records(bytes));
  fs.writeFileSync(path.join(bytes.prebuilt, gate.relative), 'rebuilt elsewhere', { mode: 0o755 });
  assert.throws(() => captureHelpers(bytes.repo, bytes.prebuilt, enabled), /HELPER_HASH_MISMATCH:acp-scope-gate/);

  const mode = helperFixture(t, enabled);
  save(mode, records(mode));
  fs.chmodSync(path.join(mode.prebuilt, gate.relative), 0o644);
  assert.throws(() => captureHelpers(mode.repo, mode.prebuilt, enabled), /HELPER_MISSING:acp-scope-gate/);

  const unsafeMode = helperFixture(t, enabled);
  save(unsafeMode, records(unsafeMode));
  fs.chmodSync(path.join(unsafeMode.prebuilt, gate.relative), 0o777);
  assert.throws(() => captureHelpers(unsafeMode.repo, unsafeMode.prebuilt, enabled), /HELPER_SOURCE_UNSAFE:acp-scope-gate/);

  const linked = helperFixture(t, enabled);
  save(linked, records(linked));
  const linkedGate = path.join(linked.prebuilt, gate.relative);
  const extraLink = path.join(linked.prebuilt, 'extra-gate-link');
  fs.linkSync(linkedGate, extraLink);
  assert.throws(() => captureHelpers(linked.repo, linked.prebuilt, enabled), /HELPER_SOURCE_UNSAFE:acp-scope-gate/);
  fs.unlinkSync(extraLink);
  assertHelpers(linked.repo, captureHelpers(linked.repo, linked.prebuilt, enabled), enabled);

  const linkedParent = helperFixture(t, enabled);
  save(linkedParent, records(linkedParent));
  const release = path.dirname(path.join(linkedParent.prebuilt, gate.relative));
  fs.renameSync(release, release + '-actual');
  fs.symlinkSync(release + '-actual', release);
  assert.throws(() => captureHelpers(linkedParent.repo, linkedParent.prebuilt, enabled), /HELPER_SOURCE_UNSAFE:acp-scope-gate/);

  const missingCommit = helperFixture(t, enabled), missingSources = records(missingCommit);
  save(missingCommit, { ...missingSources,
    'acp-scope-gate': { ...missingSources['acp-scope-gate'], sourceCommit: 'f'.repeat(40) } });
  assert.throws(() => captureHelpers(missingCommit.repo, missingCommit.prebuilt, enabled),
    /HELPER_SOURCE_PROVENANCE_INVALID:acp-scope-gate/);
});
test('checkpoint helper validation re-derives source inputs and metadata instead of trusting planned rows', t => {
  const enabled = ['mcp-helper-reaper'], f = helperFixture(t, enabled);
  const rows = captureHelpers(f.repo, f.prebuilt, enabled);
  for (const field of [{ inputs: [] }, { env: 'DIFFERENT_SOURCE' }, { sourceCommit: 'a'.repeat(40) }]) {
    const changed = rows.map(row => row.id === 'sigchld' ? { ...row, ...field } : row);
    assert.throws(() => assertHelpers(f.repo, changed, enabled), /HELPER_CHANGED/);
  }
  const helperSources = Object.fromEntries(rows.map(row => [row.id, { sourceCommit: row.sourceCommit, sha256: row.sha256 }]));
  f.save({ commit: f.commit, dirty: false, helperSources });
  assert.throws(() => assertHelpers(f.repo, rows, enabled), /HELPER_CHANGED/);
  const updated = captureHelpers(f.repo, f.prebuilt, enabled);
  fs.chmodSync(updated.find(row => row.id === 'reaper').file, 0o644);
  assert.throws(() => assertHelpers(f.repo, updated, enabled), /HELPER_CHANGED/);
});
test('unknown commands and missing init inputs fail before creating build output', async () => {
  await assert.rejects(main(['install']), /COMMAND_OR_ARGUMENT_UNKNOWN/);
  await assert.rejects(main(['init', '--run', '/tmp/not-authorized']), /ABSOLUTE_PATH_REQUIRED/);
  await assert.rejects(main(['init', '--admission-index', '/tmp/signed-build-index.json']), /ARGUMENT_UNKNOWN/);
});
test('packaged helper provenance needs the exact clean enclosing app and remains pinned', t => {
  const root = fixture(t), repo = path.join(root, 'repo'), app = path.join(root, 'app');
  const prebuilt = path.join(app, 'update-builder');
  fs.mkdirSync(repo); fs.mkdirSync(path.join(prebuilt, '.codex-linux'), { recursive: true });
  fs.mkdirSync(path.join(app, '.codex-linux'));
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-b', 'main'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.invalid');
  fs.writeFileSync(path.join(repo, 'Cargo.toml'), '{}');
  git('add', '.'); git('-c', 'commit.gpgsign=false', 'commit', '-m', 'fixture');
  const commit = git('rev-parse', 'HEAD');
  const helper = path.join(prebuilt, requiredHelpers([])[0].relative);
  fs.mkdirSync(path.dirname(helper), { recursive: true }); fs.writeFileSync(helper, 'pinned', { mode: 0o755 });
  const record = path.join(prebuilt, '.codex-linux/source-info.json');
  const enclosing = path.join(app, '.codex-linux/build-info.json');
  const info = { commit, dirty: null, provenance: 'packaged-update-builder' };
  fs.writeFileSync(record, JSON.stringify(info));
  assert.throws(() => captureHelpers(repo, prebuilt, []), /ENOENT/);
  const clean = { appIdentity: { id: 'rosterloom' }, source: { commit, dirty: false } };
  for (const bad of [{ ...clean, source: { commit, dirty: true } },
    { ...clean, source: { commit, dirty: null } }, { ...clean, source: { commit: 'a'.repeat(40), dirty: false } },
    { ...clean, appIdentity: { id: 'other' } }]) {
    fs.writeFileSync(enclosing, JSON.stringify(bad));
    assert.throws(() => captureHelpers(repo, prebuilt, []), /PROVENANCE_INVALID/);
  }
  fs.writeFileSync(enclosing, JSON.stringify(clean));
  for (const bad of [{ ...info, dirty: true }, { ...info, provenance: 'unknown' }]) {
    fs.writeFileSync(record, JSON.stringify(bad));
    assert.throws(() => captureHelpers(repo, prebuilt, []), /PROVENANCE_INVALID/);
  }
  fs.writeFileSync(record, JSON.stringify(info));
  const helpers = captureHelpers(repo, prebuilt, []);
  assert.equal(helpers[0].buildProvenance.file, enclosing);
  assertHelpers(repo, helpers, []);
  const executable = path.join(prebuilt, requiredHelpers(['computer-use-linux'])[1].relative);
  fs.mkdirSync(path.dirname(executable), { recursive: true }); fs.writeFileSync(executable, 'tool', { mode: 0o644 });
  assert.throws(() => captureHelpers(repo, prebuilt, ['computer-use-linux']), /HELPER_MISSING:computer-use/);
  fs.writeFileSync(enclosing, JSON.stringify({ ...clean, changed: true }));
  assert.throws(() => assertHelpers(repo, helpers, []), /HELPER_CHANGED/);
});
test('handoff commands preserve literal spaces, quotes and shell metacharacters', () => {
  for (const value of ["/path/with space", "/path/with'quote", '/path/$(printf injected)', '/path/`printf injected`']) {
    const output = execFileSync('sh', ['-c', 'printf %s ' + shellQuote(value)], { encoding: 'utf8' });
    assert.equal(output, value);
  }
});
test('package verification shares clean-parent helper provenance and pins updater and complete helper set', t => {
  const root = fixture(t), repo = path.join(root, 'repo'), workspace = path.join(root, 'payload');
  const app = path.join(workspace, 'opt/rosterloom'), builder = path.join(app, 'update-builder');
  fs.mkdirSync(repo); fs.mkdirSync(path.join(builder, '.codex-linux'), { recursive: true });
  fs.mkdirSync(path.join(app, '.codex-linux'));
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-b', 'main'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.invalid');
  for (const file of ['Cargo.toml', 'Cargo.lock']) fs.writeFileSync(path.join(repo, file), '{}');
  git('add', '.'); git('-c', 'commit.gpgsign=false', 'commit', '-m', 'fixture');
  const commit = git('rev-parse', 'HEAD');
  const helper = path.join(builder, requiredHelpers([])[0].relative);
  fs.mkdirSync(path.dirname(helper), { recursive: true }); fs.writeFileSync(helper, 'pinned helper', { mode: 0o644 });
  const updater = path.join(workspace, 'usr/bin/rosterloom-update-manager');
  fs.mkdirSync(path.dirname(updater), { recursive: true }); fs.writeFileSync(updater, 'pinned updater');
  const metadata = path.join(builder, '.codex-linux/source-info.json');
  const enclosing = path.join(app, '.codex-linux/build-info.json');
  const info = { commit, dirty: null, provenance: 'packaged-update-builder' };
  const clean = { appIdentity: { id: 'rosterloom' }, source: { commit, dirty: false } };
  const plan = { pin: { commit }, enabled: [], helpers: [{ id: 'sigchld', sha256: fileHash(helper) }],
    updater: { sha256: fileHash(updater) } };
  const save = () => { fs.writeFileSync(metadata, JSON.stringify(info)); fs.writeFileSync(enclosing, JSON.stringify(clean)); };
  save(); assertPackagedBuilder(plan, app, workspace, repo);
  fs.writeFileSync(metadata, JSON.stringify({ ...info, dirty: false }));
  assertPackagedBuilder(plan, app, workspace, repo); save();
  for (const bad of [{ ...clean, source: { commit, dirty: true } },
    { ...clean, source: { commit, dirty: null } }, { ...clean, source: { commit: 'a'.repeat(40), dirty: false } },
    { ...clean, appIdentity: { id: 'other' } }]) {
    fs.writeFileSync(enclosing, JSON.stringify(bad));
    assert.throws(() => assertPackagedBuilder(plan, app, workspace, repo), /PROVENANCE_INVALID/);
  }
  save();
  for (const bad of [{ ...info, dirty: true }, { ...info, provenance: 'unknown' }, { ...info, commit: 'a'.repeat(40) }]) {
    fs.writeFileSync(metadata, JSON.stringify(bad));
    assert.throws(() => assertPackagedBuilder(plan, app, workspace, repo), /PROVENANCE_INVALID|BUILDER_MISMATCH/);
  }
  save();
  assert.throws(() => assertPackagedBuilder({ ...plan, helpers: [] }, app, workspace, repo), /HELPER_CHANGED/);
  fs.writeFileSync(updater, 'changed');
  assert.throws(() => assertPackagedBuilder(plan, app, workspace, repo), /BUILDER_MISMATCH/);
  fs.writeFileSync(updater, 'pinned updater'); fs.writeFileSync(helper, 'changed');
  assert.throws(() => assertPackagedBuilder(plan, app, workspace, repo), /HELPER_CHANGED/);
  const worker = fs.readFileSync(new URL('../build-workflow.mjs', import.meta.url), 'utf8');
  assert.match(worker, /assertPackagedBuilder\(plan, app, workspace\);/);
});
test('all app, candidate, promotion, backup and package paths must be Git-ignored', t => {
  const root = fixture(t), app = path.join(root, 'codex-app-build-check');
  execFileSync('git', ['init', '-q'], { cwd: root });
  const patterns = 'codex-app-*/\n.codex-app-*.candidate-*/\n.codex-app-*.promotion.lock\n.codex-app-*.promotion.json\ndist/\n';
  fs.writeFileSync(path.join(root, '.gitignore'), patterns);
  assertIgnoredOutputs(root, app, path.join(root, 'dist/pkg'), path.join(root, 'dist/package.deb'));
  fs.writeFileSync(path.join(root, '.gitignore'), patterns.replace('.codex-app-*.promotion.lock\n', ''));
  assert.throws(() => assertIgnoredOutputs(root, app, path.join(root, 'dist/pkg'), path.join(root, 'dist/package.deb')), /NOT_IGNORED/);
});

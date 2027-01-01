import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import test from 'node:test';
import { assertPlanPaths } from './build-workflow.mjs';

test('init CLI accepts both managed roots and preserves path and empty-run guards', t => {
  const home = process.env.HOME;
  const durable = path.join(home, '.local/state/codex-builds');
  const cache = path.join(process.env.XDG_CACHE_HOME || path.join(home, '.cache'), 'codex-desktop-dev');
  const owned = [];
  t.after(() => { for (const file of owned.reverse()) fs.rmSync(file, { recursive: true, force: true }); });
  function emptyRun(parent) {
    fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
    const run = fs.mkdtempSync(path.join(parent, 'v-')); owned.push(run);
    assert(Buffer.byteLength(path.join(run, 't')) <= 50);
    return run;
  }
  const fixture = new URL('./build-terminal.test-helpers.mjs', import.meta.url).href;
  function invoke(run, reason, env = process.env, scenario = 'ready') {
    const args = ['init', '--run', run];
    for (const name of ['upstream-deb', 'signed-dir', 'reference-app', 'reference-deb', 'prebuilt-root', 'asar-bin', 'updater'])
      args.push('--' + name, '/unused-build-input');
    // Stop at the next independent argument boundary, before Git, signed-input
    // inspection or materialization. This exercises the actual CLI path gate.
    args.push('--features', 'relative-feature-config');
    const cli = [new URL('../build-workflow.mjs', import.meta.url).pathname, ...args];
    // Without the fixture, a new session has no controlling terminal anywhere.
    const [command, argv] = scenario ? [process.execPath, ['--import', fixture, ...cli]] :
      ['setsid', ['--wait', process.execPath, ...cli]];
    const result = spawnSync(command, argv, { encoding: 'utf8', timeout: 10000,
      env: scenario ? { ...env, BUILD_TERMINAL_FIXTURE: scenario } : env });
    assert.ifError(result.error);
    assert.equal(result.signal, null);
    assert.equal(result.status, 1, result.stderr);
    assert.equal(result.stdout, '');
    assert.equal(JSON.parse(result.stderr.trim()).reason, reason, result.stderr);
  }
  const durableRun = emptyRun(durable);
  invoke(durableRun, 'BUILD_INTEGRATED_TERMINAL_REQUIRED', process.env, null);
  invoke(durableRun, 'BUILD_AUDIT_REQUIRED:audit-helper-outdated', process.env, 'outdated-audit');
  invoke(durableRun, 'BUILD_ABSOLUTE_PATH_REQUIRED');
  invoke(durableRun, 'BUILD_ABSOLUTE_PATH_REQUIRED', { ...process.env, XDG_CACHE_HOME: path.join(durableRun, 'missing') });
  const newRun = emptyRun(durable); fs.rmdirSync(newRun);
  invoke(newRun, 'BUILD_ABSOLUTE_PATH_REQUIRED');
  assert.equal(fs.existsSync(newRun), false, 'argument rejection must not create a run');
  invoke(emptyRun(cache), 'BUILD_ABSOLUTE_PATH_REQUIRED');
  invoke(durable, 'BUILD_RUN_MUST_BE_NEW_AND_EXTERNAL');
  invoke(emptyRun(path.dirname(durable)), 'BUILD_RUN_MUST_BE_NEW_AND_EXTERNAL');
  const nonempty = emptyRun(durable); fs.writeFileSync(path.join(nonempty, 'keep'), 'preserve');
  invoke(nonempty, 'BUILD_RUN_MUST_BE_EMPTY');
  assert.equal(fs.readFileSync(path.join(nonempty, 'keep'), 'utf8'), 'preserve');
  const alias = emptyRun(durable); fs.rmdirSync(alias); fs.symlinkSync(durableRun, alias);
  invoke(alias, 'BUILD_PRIVATE_DIRECTORY_REQUIRED');
  const aliasCache = fs.mkdtempSync(path.join(home, 'c-')); owned.push(aliasCache);
  fs.symlinkSync(durable, path.join(aliasCache, 'codex-desktop-dev'));
  invoke(path.join(aliasCache, 'codex-desktop-dev', 'v-new'), 'BUILD_RUN_MUST_BE_NEW_AND_EXTERNAL',
    { ...process.env, XDG_CACHE_HOME: aliasCache });
  invoke(path.join(durable, 'x'.repeat(51)), 'BUILD_SHORT_DISK_TMPDIR_REQUIRED');
});

test('build paths allow durable owner state and legacy cache but refuse unrelated or aliased roots', t => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'build-state-repo-'));
  t.after(() => fs.rmSync(repo, { recursive: true }));
  fs.mkdirSync(path.join(repo, 'dist'));
  execFileSync('/usr/bin/git', ['init', '--quiet', repo]);
  fs.writeFileSync(path.join(repo, '.gitignore'), '*\n');
  const roots = [path.join(process.env.HOME, '.local/state/codex-builds'),
    path.join(process.env.XDG_CACHE_HOME || path.join(process.env.HOME, '.cache'), 'codex-desktop-dev')];
  const runs = [];
  t.after(() => { for (const run of runs) fs.rmSync(run, { recursive: true }); });
  function planAt(root) {
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    assert.equal(fs.realpathSync(root), root);
    const run = fs.mkdtempSync(path.join(root, 'v-')); runs.push(run);
    const tmp = path.join(run, 't'), work = path.join(run, 'work');
    fs.mkdirSync(tmp, { mode: 0o700 }); fs.mkdirSync(work, { mode: 0o700 });
    const tag = '0'.repeat(8) + '-' + path.basename(run), packageVersion = '2099.1.1';
    return { run, tmp, work, pin: { commit: '0'.repeat(40) }, packageVersion,
      upstream: { architecture: 'amd64' }, app: path.join(repo, 'codex-app-build-' + tag),
      packageRoot: path.join(repo, 'dist/deb-root-build-' + tag),
      deb: path.join(repo, `dist/rosterloom_${packageVersion}_amd64.deb`) };
  }
  for (const root of roots) assert.doesNotThrow(() => assertPlanPaths(planAt(root), repo));
  // The plan must name the package this branch actually builds, so a rename
  // cannot pass by leaving the previous name asserted only here.
  const named = planAt(roots[0]);
  assert.doesNotThrow(() => assertPlanPaths(named, repo));
  assert.equal(named.deb, path.join(repo, `dist/rosterloom_${named.packageVersion}_${named.upstream.architecture}.deb`));
  for (const deb of [path.join(repo, `dist/codex-desktop_${named.packageVersion}_amd64.deb`),
    path.join(repo, `dist/rosterloom_${named.packageVersion}_arm64.deb`),
    path.join(repo, 'dist/rosterloom_2099.1.2_amd64.deb')])
    assert.throws(() => assertPlanPaths({ ...named, deb }, repo), /BUILD_PLAN_PATH_INVALID/);
  const unrelated = planAt(path.join(process.env.HOME, '.local/state'));
  assert.throws(() => assertPlanPaths(unrelated, repo), /BUILD_PLAN_PATH_INVALID/);
  const plan = planAt(roots[0]), alias = path.join(plan.run, 'alias');
  fs.symlinkSync(plan.work, alias);
  assert.throws(() => assertPlanPaths({ ...plan, work: alias }, repo), /BUILD_PRIVATE_DIRECTORY_REQUIRED/);
  assert.throws(() => assertPlanPaths({ ...plan, tmp: plan.work }, repo), /BUILD_PLAN_PATH_INVALID/);
  const cachePlan = planAt(roots[1]);
  const oldHome = process.env.HOME, oldCacheHome = process.env.XDG_CACHE_HOME;
  try {
    process.env.XDG_CACHE_HOME = path.dirname(roots[1]);
    delete process.env.HOME;
    assert.doesNotThrow(() => assertPlanPaths(cachePlan, repo), 'an explicit cache remains valid without HOME');
    delete process.env.XDG_CACHE_HOME;
    assert.throws(() => assertPlanPaths(cachePlan, repo), /BUILD_PLAN_PATH_INVALID/,
      'no configured cache or home remains invalid');
  } finally {
    if (oldHome === undefined) delete process.env.HOME; else process.env.HOME = oldHome;
    if (oldCacheHome === undefined) delete process.env.XDG_CACHE_HOME; else process.env.XDG_CACHE_HOME = oldCacheHome;
  }
});

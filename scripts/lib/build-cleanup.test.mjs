import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { checkProcessUse, cleanupSummary, installedAudit } from './build-cleanup.mjs';
import { processUse, auditRequest } from './build-process-audit.mjs';

test('invisible processes and denied socket reads require the installed audit', t => {
  const read = fs.readFileSync;
  const list = fs.readdirSync;
  t.mock.method(fs, 'readdirSync', (dir, ...args) => dir === '/proc' ? [] : list(dir, ...args));
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (file === '/proc/self/mountinfo') {
      return '1 0 0:1 / /proc rw - proc proc rw,hidepid=invisible\n';
    }
    if (typeof file === 'string' && file.endsWith('/net/unix')) {
      throw Object.assign(new Error('denied'), { code: 'EACCES' });
    }
    return read(file, ...args);
  });
  assert.equal(processUse('/fixture-build'), 'incomplete-process-audit');
  const proc = fs.mkdtempSync(path.join(os.tmpdir(), 'build-audit-sockets-'));
  t.after(() => fs.rmSync(proc, { recursive: true, force: true }));
  assert.equal(processUse('/fixture-build', proc), 'incomplete-process-audit');
  let audited = false;
  const status = checkProcessUse('/fixture-build', '/proc', () => {
    audited = true;
    return 'clear';
  });
  assert.equal(status, 'clear');
  assert.equal(audited, true);
});
import { reclaimBuildScratch } from './build-cleanup.mjs';
import { treeDigest } from './build-workflow.mjs';

function write(file, value = 'synthetic') {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, value);
}

// Short root under /tmp: the workflow limits the run TMPDIR to 50 bytes.
function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync('/tmp/bc-'));
  const previous = process.env.XDG_CACHE_HOME;
  process.env.XDG_CACHE_HOME = path.join(root, 'c');
  t.after(() => {
    if (previous === undefined) delete process.env.XDG_CACHE_HOME; else process.env.XDG_CACHE_HOME = previous;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const repo = path.join(root, 'repo'), run = path.join(root, 'c/codex-desktop-dev/r');
  write(path.join(repo, '.gitignore'), 'dist/\ncodex-app-build-*/\n.codex-app-build-*\ncodex-app-build-*.backup-*/\n');
  execFileSync('git', ['init', '-q', repo]);
  for (const dir of [run, path.join(run, 't'), path.join(run, 'work')]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(repo, 'dist'));
  const commit = 'a'.repeat(40), tag = commit.slice(0, 8) + '-r';
  const plan = { run, tmp: path.join(run, 't'), work: path.join(run, 'work'), packageVersion: '1.0',
    pin: { commit, featureConfig: path.join(repo, 'features.json') }, upstream: { architecture: 'x64' },
    app: path.join(repo, 'codex-app-build-' + tag), packageRoot: path.join(repo, 'dist/deb-root-build-' + tag),
    deb: path.join(repo, 'dist/rosterloom_1.0_x64.deb'), helpers: [] };
  write(path.join(plan.app, 'resources/app.asar'));
  write(path.join(plan.packageRoot, 'opt/rosterloom/payload'));
  write(path.join(plan.tmp, 'tmp.work/scratch'));
  const kept = [plan.deb, path.join(plan.work, 'verify/opt/rosterloom/payload'),
    path.join(plan.work, 'npm/cache'), path.join(run, 'verification.json'), path.join(repo, 'target/cache')];
  for (const file of kept) write(file);
  write(path.join(plan.packageRoot, 'DEBIAN/control'));
  const receipts = {
    finalization: {}, verification: { packageSha256: 'b'.repeat(64) },
    app: { appTreeSha256: treeDigest(plan.app) },
    package: { packageTreeSha256: treeDigest(plan.packageRoot, { omitTop: ['DEBIAN'] }),
      packageStagingSha256: treeDigest(plan.packageRoot) },
  };
  const proc = path.join(root, 'proc');
  write(path.join(proc, 'self/mountinfo'), '1 0 0:1 / / rw - ext4 x rw\n');
  const checkpoint = stage => { if (!receipts[stage]) throw Error('missing'); return receipts[stage]; };
  const clean = () => reclaimBuildScratch(plan, { repo, checkpoint, procRoot: proc });
  return { root, repo, plan, kept, receipts, proc, clean };
}
const row = (report, name) => report.targets.find(target => target.name === name);
const assertKept = f => { for (const file of f.kept) assert.equal(fs.existsSync(file), true, file); };

test('incomplete process visibility preserves disposable output', t => {
  const f = fixture(t);
  const fd = path.join(f.proc, '345', 'fd');
  fs.mkdirSync(fd, { recursive: true });
  const list = fs.readdirSync;
  t.mock.method(fs, 'readdirSync', (dir, ...args) => {
    if (dir === fd) throw Object.assign(Error(), { code: 'EACCES' });
    return list(dir, ...args);
  });
  const report = f.clean();
  assert.equal(report.performed, false);
  assert.equal(row(report, 'app').reason, 'incomplete-process-audit');
  assert.equal(fs.existsSync(f.plan.packageRoot), true);
  assertKept(f);
});

test('an unreadable init process holds every target and is counted as skipped', t => {
  const f = fixture(t);
  const init = path.join(f.proc, '1');
  fs.mkdirSync(path.join(init, 'fd'), { recursive: true });
  const link = fs.readlinkSync;
  t.mock.method(fs, 'readlinkSync', (file, ...args) => {
    if (String(file).startsWith(init + path.sep)) throw Object.assign(Error(), { code: 'EACCES' });
    return link(file, ...args);
  });
  const report = f.clean();
  assert.equal(report.performed, false);
  const skipped = report.targets.filter(entry => entry.outcome === 'skipped');
  assert.ok(skipped.length >= 2);
  assert.ok(skipped.every(entry => entry.reason === 'incomplete-process-audit'));
  assert.equal(fs.existsSync(f.plan.app), true);
  assert.equal(fs.existsSync(f.plan.packageRoot), true);
  assertKept(f);
});

test('a proven run reclaims assembly, staging and TMPDIR contents only, and is idempotent', t => {
  const f = fixture(t);
  const report = f.clean();
  assert.equal(report.performed, true);
  assert.equal(fs.existsSync(f.plan.app), false);
  assert.equal(fs.existsSync(f.plan.packageRoot), false);
  assert.deepEqual(fs.readdirSync(f.plan.tmp), []);
  assertKept(f);
  const again = f.clean();
  assert.equal(again.performed, false);
  assert.equal(row(again, 'app').outcome, 'absent');
  assert.equal(row(again, 'package-root').outcome, 'absent');
});

test('a run without its success receipts or derived paths removes nothing', t => {
  const f = fixture(t);
  delete f.receipts.finalization;
  assert.equal(f.clean().reason, 'run-not-proven');
  f.receipts.finalization = {};
  f.plan.app = path.join(f.repo, 'target');
  assert.equal(f.clean().reason, 'run-not-proven');
  assert.equal(fs.existsSync(f.plan.packageRoot), true);
  assertKept(f);
});

test('replaced content and symlinked entries are skipped without touching the referent', t => {
  const f = fixture(t);
  write(path.join(f.plan.app, 'resources/app.asar'), 'someone else');
  const elsewhere = path.join(f.root, 'elsewhere');
  write(path.join(elsewhere, 'payload'));
  fs.symlinkSync(elsewhere, path.join(f.plan.tmp, 'link'));
  const report = f.clean();
  assert.equal(row(report, 'app').reason, 'content-changed');
  assert.equal(report.targets.some(target => target.reason === 'symlink'), true);
  assert.equal(fs.existsSync(f.plan.app), true);
  assert.equal(fs.existsSync(path.join(elsewhere, 'payload')), true);
});

test('changed or added control files keep the staging root', t => {
  for (const file of ['DEBIAN/control', 'DEBIAN/postinst']) {
    const f = fixture(t);
    write(path.join(f.plan.packageRoot, file), 'edited after packaging');
    const report = f.clean();
    assert.equal(row(report, 'package-root').reason, 'content-changed');
    assert.equal(fs.existsSync(path.join(f.plan.packageRoot, file)), true);
  }
});

test('a symlinked staging root holds the whole run', t => {
  const f = fixture(t), elsewhere = path.join(f.root, 'elsewhere');
  fs.renameSync(f.plan.packageRoot, elsewhere);
  fs.symlinkSync(elsewhere, f.plan.packageRoot);
  assert.equal(f.clean().reason, 'run-not-proven');
  assert.equal(fs.existsSync(path.join(elsewhere, 'opt/rosterloom/payload')), true);
  assert.equal(fs.existsSync(f.plan.app), true);
});

test('mounts, live users, checkouts and retained inputs hold their target', t => {
  const f = fixture(t);
  fs.appendFileSync(path.join(f.proc, 'self/mountinfo'), `2 1 0:1 / ${f.plan.app}/resources rw - ext4 x rw\n`);
  fs.mkdirSync(path.join(f.proc, '42'));
  fs.symlinkSync(path.join(f.plan.packageRoot, 'opt'), path.join(f.proc, '42/cwd'));
  write(path.join(f.plan.tmp, 'checkout/.git/HEAD'));
  write(path.join(f.plan.tmp, 'input/upstream.deb'));
  f.plan.upstreamDeb = path.join(f.plan.tmp, 'input/upstream.deb');
  const report = f.clean();
  assert.equal(row(report, 'app').reason, 'mount');
  assert.equal(row(report, 'package-root').reason, 'in-use');
  assert.deepEqual(fs.readdirSync(f.plan.tmp).sort(), ['checkout', 'input']);
  assert.equal(fs.existsSync(f.plan.app), true);
  assert.equal(fs.existsSync(f.plan.packageRoot), true);
});

test('command arguments and bound sockets count as live use; unreadable process state removes nothing', t => {
  const f = fixture(t);
  write(path.join(f.proc, '7/cmdline'), `tool\0--root=${f.plan.app}\0`);
  write(path.join(f.proc, 'net/unix'), `0: 0 0 0 0 0 1 ${f.plan.tmp}/tmp.work/s.sock\n`);
  const report = f.clean();
  assert.equal(row(report, 'app').reason, 'in-use');
  assert.equal(row(report, 'tmp-entry').reason, 'in-use');
  fs.rmSync(path.join(f.proc, 'self/mountinfo'));
  const blind = f.clean();
  assert.equal(blind.performed, false);
  assert.equal(fs.existsSync(f.plan.app), true);
});

test('handoff reclaims after the apt handoff and before next-build capacity', () => {
  const source = fs.readFileSync(new URL('../build-workflow.mjs', import.meta.url), 'utf8');
  const handoff = source.slice(source.indexOf("} else if (command === 'handoff')"),
    source.indexOf("} else if (command === 'installed-check')"));
  const order = ["checkpoint(plan, 'finalization')", 'BUILD_PACKAGE_CHANGED', 'aptHandoff(', 'reclaimBuildScratch(',
    'nextBuildCapacity('].map(marker => handoff.indexOf(marker));
  assert.equal(order.includes(-1), false);
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
  assert.equal(source.match(/reclaimBuildScratch\(/g).length, 1);
});

test('restricted proc needs an independent clear verdict and never overrides visible live use', t => {
  const f = fixture(t);
  const original = fs.readdirSync;
  t.mock.method(fs, 'readdirSync', (dir, ...rest) => {
    if (dir === '/proc') return ['10', '11'];
    if (dir === '/proc/10/fd') throw Object.assign(Error(), { code: 'EACCES' });
    if (dir === '/proc/11/fd') return [];
    return original(dir, ...rest);
  });
  let busy = false;
  t.mock.method(fs, 'readlinkSync', file => busy && file === '/proc/11/cwd' ? f.plan.app : '/');
  t.mock.method(fs, 'readFileSync', () => '');
  t.mock.method(fs, 'statSync', () => ({}));
  assert.equal(processUse(f.plan.app), 'incomplete-process-audit');
  const check = verdict => checkProcessUse(f.plan.app, '/proc', () => verdict);
  assert.equal(check('clear'), 'clear');
  assert.equal(check('in-use'), 'in-use');
  assert.throws(() => check('audit-helper-missing'), {
    skipReason: 'incomplete-process-audit', auditIssue: 'audit-helper-missing',
  });
  busy = true;
  assert.equal(checkProcessUse(f.plan.app, '/proc', () => assert.fail('must not elevate')), 'in-use');
});

test('process checker requires trusted installation and a successful, exact read-only reply', t => {
  const target = '/example/codex-app-build-01234567-run';
  const file = '/usr/local/libexec/rosterloom-build-process-audit.mjs';
  let owner = 1;
  t.mock.method(fs, 'lstatSync', name => ({
    uid: owner, mode: 0o755, isFile: () => name === file, isDirectory: () => name !== file,
  }));
  t.mock.method(fs, 'readFileSync', () => Buffer.from('same'));
  assert.equal(installedAudit(target, () => assert.fail()), 'audit-helper-unsafe');
  owner = 0;
  let invocation;
  const run = reply => installedAudit(target, (...args) => { invocation = args; return reply; });
  assert.equal(run({ status: 0, stdout: 'clear\n' }), 'clear');
  const [exe, args, options] = invocation;
  assert.equal(exe, '/usr/bin/sudo');
  assert.deepEqual(args, ['-n', '--', file]);
  assert.equal(JSON.parse(options.input), target);
  assert.equal(run({ status: 0, stdout: 'in-use\n' }), 'in-use');
  for (const reply of [
    { status: 1, stdout: 'clear\n' }, { status: 0, stdout: 'incomplete-process-audit\n' },
    { status: 0, stdout: 'clear\nextra' }, { status: null, signal: 'SIGTERM' },
  ]) assert.equal(run(reply), 'audit-helper-unavailable');
});

test('read-only audit rejects arbitrary paths and invalid caller identities', () => {
  assert.throws(() => auditRequest('/etc', 1000), /invalid-target/);
  assert.throws(() => auditRequest('/example/codex-app-build-01234567-run', 0), /invalid-target/);
});

test('process audit accepts the CLI dependency cache only as an owned canonical directory', t => {
  const cache = path.join(os.homedir(), '.cache', 'codex-desktop-dev');
  fs.mkdirSync(cache, { recursive: true });
  const root = fs.realpathSync(fs.mkdtempSync(path.join(cache, 'audit-test-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const release = name => path.join(root, name, 'target/structured-user-decisions-cli/release');
  for (const name of ['real', 'linked', 'file']) fs.mkdirSync(release(name), { recursive: true });
  const deps = path.join(release('real'), 'deps');
  fs.mkdirSync(deps);
  const uid = process.getuid();
  assert.match(auditRequest(deps, uid), /^(clear|in-use|incomplete-process-audit)$/);
  assert.throws(() => auditRequest(deps, uid + 1), /invalid-target/);
  assert.throws(() => auditRequest(path.join(release('real'), 'build'), uid), /invalid-target/);
  fs.symlinkSync(deps, path.join(release('linked'), 'deps'));
  assert.throws(() => auditRequest(path.join(release('linked'), 'deps'), uid), /invalid-target/);
  fs.writeFileSync(path.join(release('file'), 'deps'), '');
  assert.throws(() => auditRequest(path.join(release('file'), 'deps'), uid), /invalid-target/);
});

test('handoff summary counts CLI artifact cleanup problems with the build scratch ones', () => {
  const targets = [{ outcome: 'removed' }, { outcome: 'skipped', auditIssue: 'audit-helper-missing' }];
  assert.deepEqual(cleanupSummary(targets, { outcome: 'removed' }),
    { cleanupSkipped: 1, cleanupAuditIssues: ['audit-helper-missing'] });
  assert.deepEqual(cleanupSummary(targets, { outcome: 'partial', auditIssue: 'audit-helper-outdated' }),
    { cleanupSkipped: 2, cleanupAuditIssues: ['audit-helper-missing', 'audit-helper-outdated'] });
  assert.deepEqual(cleanupSummary(targets, { outcome: 'skipped', auditIssue: 'audit-helper-missing' }),
    { cleanupSkipped: 2, cleanupAuditIssues: ['audit-helper-missing'] });
  assert.deepEqual(cleanupSummary([], { outcome: 'skipped', reason: 'cli-not-selected' }),
    { cleanupSkipped: 0, cleanupAuditIssues: [] });
});

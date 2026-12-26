import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { trackAcpUpgrades } from './acp-upgrade-cleanup.mjs';
import { runtimeAuditPath } from './build-process-audit.mjs';
import { checkAcpRefresh } from './acp-refresh-gate.mjs';

function fixture(t, kind = 'qwen-code') {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-retention-'));
  t.after(() => fs.rmSync(home, { force: true, recursive: true }));
  const bin = path.join(home, '.local/bin');
  fs.mkdirSync(bin, { recursive: true });
  const server = kind === 'agy', qwen = kind === 'qwen-code';
  const command = server ? 'agy_acp_server.par' : qwen ? 'qwen' : 'opencode';
  const component = server ? 'server' : 'cli';
  const link = path.join(bin, command);
  let version;
  const settings = {
    home, env: { PATH: bin }, audit: () => 'clear',
    consumers: async () => ({ verified: true, counts: {} }),
    resolveCommand: async cmd => fs.realpathSync(path.join(bin, cmd)),
  };
  function install(v) {
    version = v;
    const dir = path.join(home, '.local', server ? 'share/antigravity-acp/' + v :
      qwen ? 'lib/qwen-code-' + v + '.ABCDEFGH' : 'share/opencode-cli/' + v + '.ABCDEFGH');
    const pkg = qwen ? '@qwen-code/qwen-code' : '@opencode/cli-linux-' + process.arch;
    const parent = server ? dir : path.join(dir, qwen ? 'lib' : '', 'node_modules', pkg);
    const exe = path.join(parent, server ? command : qwen ? 'cli-entry.js' : 'bin/opencode');
    fs.mkdirSync(path.dirname(exe), { recursive: true });
    fs.writeFileSync(exe, '', { mode: 0o700 });
    if (server) fs.writeFileSync(path.join(dir, 'localharness_external'), '');
    else fs.writeFileSync(path.join(parent, 'package.json'), JSON.stringify({ name: pkg, version }));
    fs.rmSync(link, { force: true });
    fs.symlinkSync(exe, link);
    return dir;
  }
  async function run(status = 'current') {
    const row = { kind, component, installed: version, expected: version, status: 'verified' };
    const report = { passed: true, components: [row] };
    const gate = await checkAcpRefresh('', report, { consumers: settings.consumers,
      releases: async () => ({ passed: status === 'current', components: [{ ...row, status }] }) });
    const result = await trackAcpUpgrades('', report, gate, settings);
    return result[0]?.outcome;
  }
  return { settings, bin, link, install, run };
}

for (const kind of ['qwen-code', 'opencode', 'agy']) {
  test(kind + ' retires only the witnessed predecessor and repeats safely', async t => {
    const f = fixture(t, kind);
    const unknown = f.install('1.0.0');
    const old = f.install('1.9.0');
    assert.equal(await f.run('version-drift'), 'tracked');
    const active = f.install('1.10.0');
    assert.equal(await f.run(), 'removed');
    assert.ok(!fs.existsSync(old));
    assert.ok(fs.existsSync(unknown));
    assert.ok(fs.realpathSync(f.link).startsWith(active + '/'));
    assert.equal(await f.run(), 'unchanged');
  });
}

for (const [name, change] of [
  ['active or waiting consumer', f => { f.settings.consumers = async () => ({ verified: true, counts: { 'qwen-code': 1 } }); }],
  ['missing session evidence', f => { f.settings.consumers = async () => ({ verified: false }); }],
  ['late session start', f => { let n = 0; f.settings.consumers = async () => ({ verified: true, counts: { 'qwen-code': n++ } }); }],
  ['open process', f => { f.settings.audit = () => 'in-use'; }],
  ['incomplete audit', f => { f.settings.audit = () => { throw Error(); }; }],
  ['new user file', (_, old) => fs.writeFileSync(path.join(old, 'lib', 'important'), '')],
  ['replaced directory', (_, old) => { fs.renameSync(old, old + '.saved'); fs.symlinkSync(old + '.saved', old); }],
  ['other launcher', (f, old) => fs.symlinkSync(old, path.join(f.bin, 'other'))],
  ['Desktop path disagreement', f => { f.settings.resolveCommand = async () => null; }],
  ['changed selection during audit', f => { f.settings.audit = () => { fs.unlinkSync(f.link); return 'clear'; }; }],
]) {
  test('holds on ' + name, async t => {
    const f = fixture(t);
    const old = f.install('1.0.0');
    await f.run();
    const active = f.install('2.0.0');
    change(f, old);
    assert.equal(await f.run(), 'held');
    assert.ok(fs.existsSync(old) && fs.existsSync(active));
  });
}

test('unverified upgrade, pending drift and rollback do not retire versions', async t => {
  const f = fixture(t);
  const old = f.install('2.0.0');
  await f.run();
  const next = f.install('3.0.0');
  assert.equal(await f.run('release-unverified'), undefined);
  assert.equal(await f.run('version-drift'), 'held');
  f.install('1.0.0');
  assert.equal(await f.run(), 'held');
  assert.ok(fs.existsSync(old) && fs.existsSync(next));
});

test('deferred cleanup retries after the last consumer leaves', async t => {
  const f = fixture(t);
  const old = f.install('1.0.0');
  await f.run();
  f.install('2.0.0');
  f.settings.audit = () => 'in-use';
  assert.equal(await f.run(), 'held');
  f.settings.audit = () => 'clear';
  assert.equal(await f.run(), 'removed');
  assert.ok(!fs.existsSync(old));
});

test('audit helper limits requests to version roots', () => {
  const local = '/home/example/.local/';
  for (const root of ['lib/qwen-code-0.32.0.abcd1234', 'share/opencode-cli/2.6.7.abcd1234', 'share/antigravity-acp/1.5.0']) {
    assert.ok(runtimeAuditPath(local + root));
    assert.ok(!runtimeAuditPath(local + root + '/credentials'));
  }
  assert.ok(!runtimeAuditPath(local + 'share/antigravity-acp/credentials'));
  assert.ok(!runtimeAuditPath('/tmp/lib/qwen-code-0.32.0'));
});

test('a held version is retried across two successive upgrades', async t => {
  const f = fixture(t);
  const first = f.install('1.0.0');
  await f.run();
  const second = f.install('2.0.0');
  f.settings.audit = () => 'in-use';
  assert.equal(await f.run(), 'held');
  const latest = f.install('3.0.0');
  f.settings.audit = () => 'clear';
  assert.equal(await f.run(), 'removed');
  assert.ok(!fs.existsSync(first) && !fs.existsSync(second) && fs.existsSync(latest));
});

test('an unobserved installation is never adopted by scanning siblings', async t => {
  const f = fixture(t);
  const unknown = f.install('1.0.0');
  f.install('2.0.0');
  assert.equal(await f.run(), 'tracked');
  assert.ok(fs.existsSync(unknown));
});

test('a file added during final consumer inspection blocks removal', async t => {
  const f = fixture(t);
  const old = f.install('1.0.0');
  await f.run();
  f.install('2.0.0');
  let checks = 0;
  f.settings.consumers = async () => {
    if (++checks === 2) fs.writeFileSync(path.join(old, 'lib', 'new'), '');
    return { verified: true, counts: {} };
  };
  assert.equal(await f.run(), 'held');
  assert.ok(fs.existsSync(old));
});

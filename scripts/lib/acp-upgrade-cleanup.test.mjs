import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { trackAcpUpgrades } from './acp-upgrade-cleanup.mjs';
import { managedOpenCodeChannel } from './acp-build-versions.mjs';

test('OpenCode npm upgrades preserve the global prefix and reject native binary redirects', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-prefix-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const local = path.join(home, '.local');
  const prefix = path.join(local, 'share/opencode-cli/npm');
  const pkg = path.join(prefix, 'lib/node_modules/@opencode/cli');
  const entry = path.join(pkg, 'bin/opencode.exe');
  const bin = path.join(prefix, 'bin/opencode');
  const command = path.join(local, 'bin/opencode');
  assert.equal(await managedOpenCodeChannel(home, null), null);
  for (const file of [entry, bin, command]) fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(entry, 'same binary');
  fs.symlinkSync(entry, bin);
  fs.symlinkSync(bin, command);
  const manifest = path.join(pkg, 'package.json');
  assert.equal((await managedOpenCodeChannel(home, entry)).status, 'npm-prefix-mismatch');
  for (const version of ['1.0.0', '1.0.1']) {
    fs.writeFileSync(manifest, JSON.stringify({
      name: '@opencode/cli', version, bin: { opencode: './bin/opencode.exe' },
    }));
    const channel = await managedOpenCodeChannel(home, entry);
    assert.equal(channel.installation, 'npm-global');
    const row = { kind: 'opencode', component: 'cli', status: 'verified', installed: version, ...channel };
    const result = await trackAcpUpgrades('', { passed: true, components: [row] },
      { state: 'ACP_REFRESH_SAFE_TO_UPDATE' }, { home });
    assert.equal(result[0].outcome, 'npm-managed');
    assert.equal(fs.realpathSync(command), entry);
    assert.equal(fs.existsSync(path.join(local, 'state/rosterloom/acp-upgrades')), false);
  }
  const native = path.join(home, 'opencode');
  fs.linkSync(entry, native);
  assert.equal((await managedOpenCodeChannel(home, native)).status, 'npm-prefix-mismatch');
  fs.unlinkSync(command);
  fs.symlinkSync(native, command);
  assert.equal((await managedOpenCodeChannel(home, entry)).status, 'npm-prefix-mismatch');
  fs.unlinkSync(command);
  assert.equal((await managedOpenCodeChannel(home, null)).status, 'npm-prefix-mismatch');
});
import { processUse, runtimeAuditPath } from './build-process-audit.mjs';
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
  async function runReport(status = 'current') {
    const row = { kind, component, installed: version, expected: version, status: 'verified' };
    const report = { passed: true, components: [row] };
    const gate = await checkAcpRefresh('', report, { consumers: settings.consumers,
      releases: async () => ({ passed: status === 'current', components: [{ ...row, status }] }) });
    const result = await trackAcpUpgrades('', report, gate, settings);
    return result[0];
  }
  const run = async status => (await runReport(status))?.outcome;
  return { settings, bin, link, install, run, runReport };
}

for (const kind of ['qwen-code', 'opencode', 'agy']) {
  test(kind + ' holds only the witnessed predecessor when starts are unfenced', async t => {
    const f = fixture(t, kind);
    const unknown = f.install('1.0.0');
    const old = f.install('1.9.0');
    assert.equal(await f.run('version-drift'), 'tracked');
    const active = f.install('1.10.0');
    const result = await f.runReport();
    assert.equal(result.outcome, 'held');
    assert.equal(result.unfenced, 1);
    assert.ok(fs.existsSync(old));
    assert.ok(fs.existsSync(unknown));
    assert.ok(fs.realpathSync(f.link).startsWith(active + '/'));
    assert.equal(await f.run(), 'held');
  });
}

for (const [name, change] of [
  ['active or waiting consumer', f => { f.settings.consumers = async () => ({ verified: true, counts: { 'qwen-code': 1 } }); }],
  ['missing session evidence', f => { f.settings.consumers = async () => ({ verified: false }); }],
  ['late session start', f => { let n = 0; f.settings.consumers = async () => ({ verified: true, counts: { 'qwen-code': n++ } }); }],
  ['open process', f => { f.settings.audit = () => 'in-use'; }],
  ['incomplete audit', f => { f.settings.audit = () => { throw Error(); }; }],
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

test('a clear process audit still holds an unfenced installation', async t => {
  const f = fixture(t);
  const old = f.install('1.0.0');
  await f.run();
  f.install('2.0.0');
  f.settings.audit = () => 'in-use';
  assert.equal(await f.run(), 'held');
  f.settings.audit = () => 'clear';
  assert.equal((await f.runReport()).unfenced, 1);
  assert.ok(fs.existsSync(old));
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
  assert.equal((await f.runReport()).unfenced, 2);
  assert.ok(fs.existsSync(first) && fs.existsSync(second) && fs.existsSync(latest));
});

test('an unobserved installation is never adopted by scanning siblings', async t => {
  const f = fixture(t);
  const unknown = f.install('1.0.0');
  f.install('2.0.0');
  assert.equal(await f.run(), 'tracked');
  assert.ok(fs.existsSync(unknown));
});

test('a file added during final consumer inspection is reported as changed', async t => {
  const f = fixture(t);
  const old = f.install('1.0.0');
  await f.run();
  f.install('2.0.0');
  let checks = 0;
  f.settings.consumers = async () => {
    if (++checks === 2) fs.writeFileSync(path.join(old, 'lib', 'new'), '');
    return { verified: true, counts: {} };
  };
  assert.equal(await f.run(), 'changed');
  assert.ok(fs.existsSync(old));
});

test('the process audit sees a file opened during the final consumer inspection', async t => {
  const f = fixture(t);
  const old = f.install('1.0.0');
  await f.run();
  const file = fs.realpathSync(f.link);
  f.install('2.0.0');
  let checks = 0;
  f.settings.consumers = async () => {
    if (++checks === 2) {
      const descriptor = fs.openSync(file, 'r');
      t.after(() => fs.closeSync(descriptor));
    }
    return { verified: true, counts: {} };
  };
  f.settings.audit = processUse;
  const result = await f.runReport();
  assert.equal(result.outcome, 'held');
  assert.equal(result.inUse, 1);
  assert.ok(fs.existsSync(old));
});

test('an incomplete local process audit reports a held installation', async t => {
  const f = fixture(t);
  const old = f.install('1.0.0');
  await f.run();
  f.install('2.0.0');
  for (const audit of [() => 'incomplete-process-audit', () => { throw Error(old); }]) {
    f.settings.audit = audit;
    const result = await f.runReport();
    assert.equal(result.outcome, 'held');
    assert.equal(result.auditIncomplete, 1);
    assert.ok(!JSON.stringify(result).includes(old));
    assert.ok(fs.existsSync(old));
  }
});

test('an absent predecessor retires its surviving receipt', async t => {
  const f = fixture(t);
  const old = f.install('1.0.0');
  await f.run();
  f.install('2.0.0');
  fs.rmSync(old, { recursive: true });
  const result = await f.runReport();
  assert.equal(result.outcome, 'absent');
  assert.equal(result.absent, 1);
  assert.equal(await f.run(), 'unchanged');
});

test('interrupted removal is reported as changed and preserves remaining files', async t => {
  const f = fixture(t);
  const old = f.install('1.0.0');
  await f.run();
  const file = fs.realpathSync(f.link);
  f.install('2.0.0');
  fs.unlinkSync(file);
  const result = await f.runReport();
  assert.equal(result.outcome, 'changed');
  assert.equal(result.changed, 1);
  assert.ok(fs.existsSync(old));
  assert.equal(await f.run(), 'changed');
});

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, lstat, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createConfinedLaunchBootStore, createTrustedHostScopeManager, isTrustedHostScopeReceipt, trustedHostBindingDigest } from './host-trusted-host-scopes.mjs';
import { createTrustedHostActiveRegistry } from './host-trusted-host-access.mjs';
import { confirmTrustedHostScopeRetired, retryTrustedHostMcpStartupCleanup } from './host-runtime.mjs';

async function firstOutput(proc) {
  return new Promise((resolve, reject) => {
    const cleanup = () => { clearTimeout(timer); proc.stdout.off('data', onData); proc.off('exit', onExit); };
    const onData = data => { cleanup(); resolve(data); };
    const onExit = () => { cleanup(); reject(Error('scope launcher exited before fixture readiness')); };
    const timer = setTimeout(() => { cleanup(); reject(Error('scope fixture readiness timed out')); }, 8_000);
    proc.stdout.once('data', onData); proc.once('exit', onExit);
  });
}

test('missing systemd tools do not manufacture a process-scope proof', async t => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'no-host-scope-'));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  assert.equal(await createTrustedHostScopeManager({ rootDir, systemdRun: '/missing/systemd-run' }), null);
});

test('a non-ELF or symlinked host gate cannot justify startup recovery', async t => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'host-scope-unsafe-gate-'));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  const script = path.join(rootDir, 'not-a-gate');
  await writeFile(script, '#!/bin/sh\nexit 0\n'); await chmod(script, 0o555);
  const manager = await createTrustedHostScopeManager({ rootDir, gatePath: script });
  if (!manager) { t.skip('a systemd user manager is unavailable'); return; }
  await assert.rejects(manager.acquireLaunchGate(), /not an ELF/);
  const link = path.join(rootDir, 'gate-link');
  await symlink('/usr/bin/true', link);
  const linked = await createTrustedHostScopeManager({ rootDir, gatePath: link });
  await assert.rejects(linked.acquireLaunchGate(), /path is unsafe/);
});

test('a reaped early launcher releases only its absent reserved scope', async t => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'host-scope-fast-exit-'));
  const manager = await createTrustedHostScopeManager({ rootDir });
  if (!manager) { t.skip('a systemd user manager is unavailable'); await rm(rootDir, { recursive: true, force: true }); return; }
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  const scope = await manager.prepare('fast-exit');
  await manager.markSpawnPossible(scope);
  const proc = spawn(scope.run, [...scope.args, '/bin/true'],
    { env: { ...process.env, ...scope.env }, stdio: ['ignore', 'ignore', 'ignore'] });
  await new Promise((resolve, reject) => { proc.once('exit', resolve); proc.once('error', reject); });
  const proof = await manager.abortUnbound(scope, { launcherReaped: true });
  assert.equal(isTrustedHostScopeReceipt(proof), true);
  assert.equal(proof.bindingDigest, null);
  assert.equal(isTrustedHostScopeReceipt(await manager.recover('fast-exit')), true);
  assert.ok(await manager.prepare('fast-exit'));
});

test('a prepared scope from a different boot can be retired without a provider binding', async t => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'host-scope-old-boot-'));
  const manager = await createTrustedHostScopeManager({ rootDir });
  if (!manager) { t.skip('a systemd user manager is unavailable'); await rm(rootDir, { recursive: true, force: true }); return; }
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  await manager.prepare('old-boot');
  const recordPath = path.join(rootDir, 'trusted-host-scopes',
    createHash('sha256').update('old-boot').digest('hex'), 'scope.json');
  const record = JSON.parse(await readFile(recordPath, 'utf8'));
  record.bootId = record.bootId === 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
    ? 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb' : 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  await writeFile(recordPath, JSON.stringify(record));
  const proof = await manager.recover('old-boot');
  assert.equal(isTrustedHostScopeReceipt(proof), true);
  assert.equal(proof.bindingDigest, null);
  assert.ok(await manager.prepare('old-boot'));
});

for (const scenario of ['unstarted', 'registered', 'ambiguous'])
test(`a dead owner's ${scenario} prepared scope is handled from durable evidence`, async t => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'host-scope-orphan-'));
  const manager = await createTrustedHostScopeManager({ rootDir });
  if (!manager) { t.skip('a systemd user manager is unavailable'); await rm(rootDir, { recursive: true, force: true }); return; }
  let launcherPid = null;
  t.after(async () => {
    try { await manager.recover('orphan-fixture'); } catch {}
    if (launcherPid) try { process.kill(-launcherPid, 'SIGKILL'); } catch {}
    await rm(rootDir, { recursive: true, force: true });
  });
  const marker = path.join(rootDir, 'started');
  const code = `
    import { spawn } from 'node:child_process';
    import { access } from 'node:fs/promises';
    import { createTrustedHostScopeManager } from ${JSON.stringify(new URL('./host-trusted-host-scopes.mjs', import.meta.url).href)};
    const manager = await createTrustedHostScopeManager({ rootDir: ${JSON.stringify(rootDir)} });
    const scope = await manager.prepare('orphan-fixture');
    const scenario = ${JSON.stringify(scenario)};
    if (scenario !== 'unstarted') await manager.markSpawnPossible(scope);
    let pid = 0;
    if (scenario === 'registered') {
      const childCode = 'require("fs").writeFileSync(' + JSON.stringify(${JSON.stringify(marker)}) + ',"ready");setInterval(()=>{},1000)';
      const child = spawn(scope.run, [...scope.args, process.execPath, '-e', childCode],
        { env: { ...process.env, ...scope.env }, detached: true, stdio: 'ignore' });
      pid = child.pid;
      child.unref();
      let ready = false;
      for (let i = 0; i < 200; i++) {
        try { await access(${JSON.stringify(marker)}); ready = true; break; } catch {}
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      if (!ready) throw Error('fixture scope did not start');
    }
    process.stdout.write(String(pid) + '\\n');
  `;
  const owner = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = new Promise(resolve => owner.once('exit', resolve));
  const output = await firstOutput(owner);
  assert.equal(await exited, 0);
  launcherPid = Number(output.toString().trim()) || null;
  const proof = await manager.recover('orphan-fixture');
  if (scenario === 'ambiguous') {
    assert.equal(proof, null, 'an absent unit is not proof a marked launcher cannot appear later');
    await assert.rejects(manager.prepare('orphan-fixture'), /not drained/);
  } else {
    assert.equal(isTrustedHostScopeReceipt(proof), true);
    assert.equal(proof.bindingDigest, null);
    assert.ok(await manager.prepare('orphan-fixture'));
  }
});

test('a delayed gated launcher cannot execute after its owner dies and recovery reuses the child', async t => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'host-scope-late-gate-'));
  const gatePath = path.join(rootDir, 'host-scope-gate');
  const compiled = spawnSync('cc', ['-std=c11', '-O2', '-static',
    fileURLToPath(new URL('./host-scope-gate/gate.c', import.meta.url)), '-o', gatePath], { encoding: 'utf8', timeout: 15000 });
  assert.equal(compiled.status, 0, compiled.stderr);
  await chmod(gatePath, 0o555);
  const manager = await createTrustedHostScopeManager({ rootDir });
  if (!manager) { t.skip('a systemd user manager is unavailable'); await rm(rootDir, { recursive: true, force: true }); return; }
  let launcherPid;
  t.after(async () => {
    if (launcherPid) try { process.kill(-launcherPid, 'SIGKILL'); } catch {}
    await rm(rootDir, { recursive: true, force: true });
  });
  const marker = path.join(rootDir, 'unexpected-payload');
  const code = `
    import { spawn } from 'node:child_process';
    import { createTrustedHostScopeManager } from ${JSON.stringify(new URL('./host-trusted-host-scopes.mjs', import.meta.url).href)};
    const manager = await createTrustedHostScopeManager({ rootDir: ${JSON.stringify(rootDir)}, gatePath: ${JSON.stringify(gatePath)} });
    const scope = await manager.prepare('delayed-fixture');
    const gate = await manager.acquireLaunchGate();
    await manager.markSpawnPossible(scope, { launchGate: gate });
    const command = '/proc/' + process.pid + '/fd/' + gate.fd;
    const launcher = spawn('/bin/sh', ['-c', 'sleep 2; exec "$@"', 'sh', scope.run, ...scope.args,
      command, '/usr/bin/touch', ${JSON.stringify(marker)}],
      { env: { ...process.env, ...scope.env }, detached: true, stdio: 'ignore' });
    launcher.unref();
    process.stdout.write(String(launcher.pid) + '\\n');
  `;
  const owner = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = new Promise(resolve => owner.once('exit', resolve));
  const output = await firstOutput(owner);
  assert.equal(await exited, 0);
  launcherPid = Number(output.toString().trim());
  assert.equal(isTrustedHostScopeReceipt(await manager.recover('delayed-fixture')), true);
  assert.ok(await manager.prepare('delayed-fixture'));
  await new Promise(resolve => setTimeout(resolve, 2500));
  await assert.rejects(readFile(marker), { code: 'ENOENT' });
});

test('a user scope drains a detached child and produces a durable exact-child receipt', async t => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'host-scope-'));
  const manager = await createTrustedHostScopeManager({ rootDir });
  if (!manager) { t.skip('a systemd user manager is unavailable'); await rm(rootDir, { recursive: true, force: true }); return; }
  const scope = await manager.prepare('child-fixture');
  await manager.markSpawnPossible(scope);
  const script = `
    const {spawn} = require('node:child_process');
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'],
      {detached:true, stdio:'ignore'});
    process.stdout.write(JSON.stringify({child:child.pid}) + '\\n');
    setInterval(() => {}, 1000);
  `;
  const proc = spawn(scope.run, [...scope.args, process.execPath, '-e', script],
    { env: { ...process.env, ...scope.env }, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
  t.after(async () => {
    try { await manager.drain(scope); } catch {}
    try { proc.kill('SIGKILL'); } catch {}
    await rm(rootDir, { recursive: true, force: true });
  });
  let line = '';
  const data = await firstOutput(proc);
  line += data.toString();
  const detached = JSON.parse(line.trim()).child;
  await manager.bind(scope, proc.pid);
  const binding = { sessionId: 'fixture-session', connectionId: 'fixture-connection' };
  await manager.attachBinding('child-fixture', binding);
  assert.equal(await manager.withDrainedProof('child-fixture', () => {
    assert.fail('a mismatched force-close must not invoke settlement');
  }, { allowCurrentOwner: true, forceAfterStop: true, expectedBindingDigest: '0'.repeat(64) }), null);
  assert.equal(await manager.withDrainedProof('child-fixture', () => {
    assert.fail('a mismatched graceful drain must not invoke settlement');
  }, { allowCurrentOwner: true, expectedBindingDigest: '0'.repeat(64) }), null);
  assert.doesNotThrow(() => process.kill(detached, 0));
  await assert.rejects(manager.attachBinding('child-fixture', { ...binding, connectionId: 'other' }), /not bound/u);
  assert.equal(await manager.recover('child-fixture'), null, 'another host cannot drain a live owner');
  assert.equal(await manager.withAlreadyDrainedProof('child-fixture', () => true), null,
    'checking a live scope must not stop it or produce a drained proof');
  await assert.rejects(manager.prepare('child-fixture'), /not drained/u);
  // Simulate a failed graceful stop for this test-owned scope. All
  // queries and the exact-unit escalation still use the real manager.
  const refusingStop = path.join(rootDir, 'systemctl-refuse-stop');
  await writeFile(refusingStop, '#!/bin/sh\nif [ "$2" = stop ]; then exit 1; fi\nexec /usr/bin/systemctl "$@"\n',
    { mode: 0o700 });
  const forceManager = await createTrustedHostScopeManager({ rootDir, systemctl: refusingStop });
  assert.ok(forceManager);
  const receipt = await forceManager.withDrainedProof('child-fixture', proof => proof,
    { allowCurrentOwner: true, forceAfterStop: true, expectedBindingDigest: trustedHostBindingDigest(binding) });
  assert.equal(isTrustedHostScopeReceipt(receipt), true);
  assert.equal(receipt.scopeEmpty, true);
  assert.equal(receipt.bindingDigest, trustedHostBindingDigest(binding));
  assert.equal(receipt.hostWideNonOverlapProven, false);
  const observed = await manager.withAlreadyDrainedProof('child-fixture', proof => ({
    branded: isTrustedHostScopeReceipt(proof), digest: proof.bindingDigest, empty: proof.scopeEmpty,
  }));
  assert.deepEqual(observed, { branded: true, digest: trustedHostBindingDigest(binding), empty: true });
  const registry = createTrustedHostActiveRegistry();
  const lease = registry.reserve({ sessionId: 'child-fixture' }).lease;
  lease.running(); lease.settle({ confirmed: false, reason: 'scope-unconfirmed' });
  assert.equal(confirmTrustedHostScopeRetired(registry, 'child-fixture', { ...receipt }), false);
  assert.equal(confirmTrustedHostScopeRetired(registry, 'child-fixture', receipt), true);
  const brokerLease = registry.reserve({ sessionId: 'child-fixture' }).lease;
  brokerLease.running(); brokerLease.settle({ confirmed: false, reason: 'broker-cleanup-unconfirmed' });
  assert.equal(confirmTrustedHostScopeRetired(registry, 'child-fixture', receipt), false);
  let brokerClosed = false;
  const retryCleanup = async () => brokerClosed;
  assert.equal(await retryTrustedHostMcpStartupCleanup({ registry, scopes: manager,
    childId: 'child-fixture', retryCleanup }), false);
  assert.equal(registry.list().length, 1, 'an unconfirmed broker keeps the lease');
  brokerClosed = true;
  assert.equal(await retryTrustedHostMcpStartupCleanup({ registry, scopes: manager,
    childId: 'child-fixture', retryCleanup }), true);
  assert.equal(registry.list().length, 0, 'the lease is released only after broker and scope proofs');
  const again = await manager.recover('child-fixture');
  assert.equal(isTrustedHostScopeReceipt(again), true);
  assert.equal(again.unit, receipt.unit);
  const procState = async pid => {
    try { return (await readFile(`/proc/${pid}/stat`, 'utf8')).split(')')[1].trim().split(' ')[0]; }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  };
  assert.ok([null, 'Z'].includes(await procState(detached)), 'detached child must not remain running');
  assert.equal(await manager.recover('another-child'), null);
  assert.equal(isTrustedHostScopeReceipt({ ...receipt }), false);
});

test('a process spawned before its identity could bind is stopped by its reserved scope', async t => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'host-scope-abort-'));
  const manager = await createTrustedHostScopeManager({ rootDir });
  if (!manager) { t.skip('a systemd user manager is unavailable'); await rm(rootDir, { recursive: true, force: true }); return; }
  const scope = await manager.prepare('unbound-fixture');
  await manager.markSpawnPossible(scope);
  const proc = spawn(scope.run, [...scope.args, process.execPath, '-e',
    'process.stdout.write("ready\\n");setInterval(()=>{},1000)'],
  { env: { ...process.env, ...scope.env }, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(async () => {
    try { await manager.abortUnbound(scope); } catch {}
    try { proc.kill('SIGKILL'); } catch {}
    await rm(rootDir, { recursive: true, force: true });
  });
  await firstOutput(proc);
  const proof = await manager.abortUnbound(scope);
  assert.equal(isTrustedHostScopeReceipt(proof), true);
  assert.equal(proof.bindingDigest, null, 'startup cleanup does not invent an ACP session binding');
  assert.equal(proof.scopeEmpty, true);
  assert.equal(isTrustedHostScopeReceipt(await manager.recover('unbound-fixture')), true);
});

test('same-boot bound scope needs matching inactive invocation and empty cgroup proof', async t => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'host-scope-retained-'));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  const manager = await createTrustedHostScopeManager({ rootDir });
  if (!manager) return t.skip('systemd user scope unavailable');
  const childId = 'retained-scope';
  const binding = { sessionId: 'test-session', connectionId: 'test-connection' };
  const digest = trustedHostBindingDigest(binding);
  const scope = await manager.prepare(childId);
  const accept = proof => isTrustedHostScopeReceipt(proof) && proof.bindingDigest === digest && proof.scopeEmpty;
  const check = overrides => manager.withAlreadyDrainedProof(childId, accept, {
    expectedBindingDigest: digest, allowStaleBound: true, allowCurrentOwner: true, ...overrides,
  });
  assert.equal(await check(), null);
  await manager.markSpawnPossible(scope);
  const proc = spawn(scope.run, [...scope.args, process.execPath, '-e',
    'console.log("ready"); process.stdin.resume()'],
  { env: { ...process.env, ...scope.env }, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
  t.after(() => { if (proc.exitCode === null) proc.kill(); });
  await firstOutput(proc);
  await manager.bind(scope, proc.pid);
  await manager.attachBinding(childId, binding);
  assert.equal(await check(), null);
  assert.equal(proc.exitCode, null);
  await new Promise(resolve => { proc.once('exit', resolve); proc.stdin.end(); });
  const recordPath = path.join(rootDir, 'trusted-host-scopes',
    createHash('sha256').update(childId).digest('hex'), 'scope.json');
  const original = await readFile(recordPath, 'utf8');
  assert.equal(await check({ expectedBindingDigest: 'a'.repeat(64) }), null);
  assert.equal(await check({ allowCurrentOwner: false }), null);
  const record = JSON.parse(original);
  const wrongInvocation = path.join(rootDir, 'wrong-invocation');
  await writeFile(wrongInvocation, [
    '#!/bin/sh',
    '[ "$2" = show ] || exit 1',
    "cat <<'END'",
    `Id=${record.unit}`,
    'LoadState=loaded',
    'ActiveState=inactive',
    'InvocationID=00000000000000000000000000000000',
    `ControlGroup=${record.controlGroup}`,
    'KillMode=control-group',
    'END',
  ].join('\n') + '\n', { mode: 0o700 });
  const wrongUnitManager = await createTrustedHostScopeManager({ rootDir, systemctl: wrongInvocation });
  assert.ok(wrongUnitManager);
  assert.equal(await wrongUnitManager.withAlreadyDrainedProof(childId, accept, {
    expectedBindingDigest: digest, allowStaleBound: true, allowCurrentOwner: true,
  }), null);
  await writeFile(recordPath, JSON.stringify({ ...record, cgroupMountIdentity: '0:0' }));
  assert.equal(await check(), null);
  await writeFile(recordPath, '{');
  await assert.rejects(check());
  await writeFile(recordPath, original);
  assert.equal(await check(), true);
  const unit = spawnSync('/usr/bin/systemctl', ['--user', 'show', record.unit,
    '--property=LoadState', '--property=ActiveState'], { encoding: 'utf8' });
  assert.equal(unit.status, 0);
  assert.ok(/^(LoadState=not-found|ActiveState=inactive)$/mu.test(unit.stdout));
  const mountinfo = await readFile('/proc/self/mountinfo', 'utf8');
  const mount = mountinfo.split('\n').find(line => line.includes(' - cgroup2 '))?.split(' ')[4]
    ?.replace(/\\([0-7]{3})/gu, (_, octal) => String.fromCharCode(parseInt(octal, 8)));
  assert.ok(mount);
  await assert.rejects(lstat(path.join(mount, record.controlGroup.slice(1))), { code: 'ENOENT' });
  assert.equal((await manager.inspectState(childId, binding)).state, 'bound');
  const persistDrainIf = result => result === true;
  assert.equal(await manager.withAlreadyDrainedProof(childId, () => 'journal-restore-unverified', {
    expectedBindingDigest: digest, allowStaleBound: true, allowCurrentOwner: true, persistDrainIf,
  }), 'journal-restore-unverified');
  assert.equal(await readFile(recordPath, 'utf8'), original);
  assert.equal(await check({ persistDrainIf }), true);
  assert.equal((await manager.inspectState(childId, binding)).state, 'drained');
});

test('a changed cgroup mount cannot be mistaken for an empty recorded scope', async t => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'host-scope-mount-'));
  const manager = await createTrustedHostScopeManager({ rootDir });
  if (!manager) { t.skip('a systemd user manager is unavailable'); await rm(rootDir, { recursive: true, force: true }); return; }
  const childId = 'mount-fixture';
  const scope = await manager.prepare(childId);
  await manager.markSpawnPossible(scope);
  const proc = spawn(scope.run, [...scope.args, process.execPath, '-e',
    'process.stdout.write("ready\\n");setInterval(()=>{},1000)'],
  { env: { ...process.env, ...scope.env }, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(async () => {
    try { await manager.drain(scope); } catch {}
    try { proc.kill('SIGKILL'); } catch {}
    await rm(rootDir, { recursive: true, force: true });
  });
  await firstOutput(proc);
  await manager.bind(scope, proc.pid);
  const recordPath = path.join(rootDir, 'trusted-host-scopes',
    createHash('sha256').update(childId).digest('hex'), 'scope.json');
  const original = await readFile(recordPath, 'utf8');
  const changed = JSON.parse(original);
  changed.cgroupMountIdentity = changed.cgroupMountIdentity === '1:1' ? '1:2' : '1:1';
  await writeFile(recordPath, JSON.stringify(changed));
  assert.equal(await manager.drain(scope), null);
  await writeFile(recordPath, original);
  assert.equal(isTrustedHostScopeReceipt(await manager.drain(scope)), true);
});

test('createConfinedLaunchBootStore enforces O_NOFOLLOW, privacy mode, and size bounds on read', async (t) => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'confined-boot-hardening-'));
  await chmod(rootDir, 0o700);
  t.after(() => rm(rootDir, { recursive: true, force: true }));

  const store = createConfinedLaunchBootStore({ rootDir });
  const childId = 'confined-hardening-child';
  const binding = { sessionId: 'sess-hard', connectionId: 'conn-hard' };
  const dir = path.join(rootDir, 'confined-launch-boots');
  const keyFile = path.join(dir, 'key');
  const recordFile = path.join(dir, `${createHash('sha256').update(childId).digest('hex')}.json`);

  assert.equal(await store.inspect(childId, binding), 'unrecorded');
  await store.record(childId);
  await store.attach(childId, binding);
  assert.equal(await store.inspect(childId, binding), 'unproven');

  // Non-private record permissions fail closed.
  const originalRecord = await readFile(recordFile);
  await chmod(recordFile, 0o644);
  await assert.rejects(() => store.inspect(childId, binding), /not private/u);
  await chmod(recordFile, 0o600);
  assert.equal(await store.inspect(childId, binding), 'unproven');

  // Oversized record fails closed before parsing.
  await writeFile(recordFile, 'x'.repeat(16 * 1024 + 1), { mode: 0o600 });
  await assert.rejects(() => store.inspect(childId, binding), /not private/u);

  // Symlinked record fails closed with O_NOFOLLOW.
  const decoy = path.join(rootDir, 'decoy.json');
  await writeFile(decoy, originalRecord, { mode: 0o600 });
  await rm(recordFile);
  await symlink(decoy, recordFile);
  await assert.rejects(() => store.inspect(childId, binding), (error) => error?.code === 'ELOOP');
  await rm(recordFile);
  await writeFile(recordFile, originalRecord, { mode: 0o600 });

  // Non-private, oversized, or symlinked key file fails closed and is never overwritten.
  const originalKey = await readFile(keyFile);
  await chmod(keyFile, 0o644);
  assert.equal(await store.inspect(childId, binding), 'unproven');
  await assert.rejects(() => store.record(childId), /not private/u);
  await chmod(keyFile, 0o600);

  await writeFile(keyFile, Buffer.alloc(64, 7), { mode: 0o600 });
  assert.equal(await store.inspect(childId, binding), 'unproven');
  await assert.rejects(() => store.record(childId), /not private/u);

  const decoyKey = path.join(rootDir, 'decoy.key');
  await writeFile(decoyKey, originalKey, { mode: 0o600 });
  await rm(keyFile);
  await symlink(decoyKey, keyFile);
  assert.equal(await store.inspect(childId, binding), 'unproven');
  await assert.rejects(() => store.record(childId), (error) => error?.code === 'ELOOP');
});

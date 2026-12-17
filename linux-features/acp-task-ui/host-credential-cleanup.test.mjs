import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createCredentialCleanupObligations } from './host-credential-cleanup.mjs';

test('AGY restart cleanup is bound to the dead transport and exact connection', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'agy-transport-proof-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const homesRoot = path.join(root, 'homes'), home = path.join(homesRoot, 'child');
  const credentialDir = path.join(home, 'gemini', 'antigravity-acp');
  const runParent = path.join(root, 'runs'), bridge = path.join(runParent, 'lease-0000000000000001');
  await mkdir(credentialDir, { recursive: true, mode: 0o700 });
  await mkdir(bridge, { recursive: true, mode: 0o700 });
  const pid = process.pid + 10_000;
  let ownerStart = '10', transportStart = '20', groupEmpty = false;
  const options = { homesRoot, profile: 'agy', runParent,
    readBootId: async () => '00000000-0000-4000-8000-000000000001',
    readProcessStart: async candidate => candidate === process.pid ? ownerStart : transportStart,
    isGroupEmpty: async candidate => candidate === pid && groupEmpty };
  const binding = { sessionId: 'saved-session', connectionId: 'old-connection' };
  const launch = await createCredentialCleanupObligations(options).begin(home, bridge);
  await launch.advance('spawn-possible');
  assert.equal(await launch.bindTransport({ ...binding, identity: { pid, processGroupId: pid, startTicks: '20' } }), true);
  const restarted = createCredentialCleanupObligations(options);
  assert.equal(await restarted.inspectTransportExit(home, binding), false);
  ownerStart = transportStart = null;
  assert.equal(await restarted.inspectTransportExit(home, binding), false);
  assert.equal((await restarted.recoverAll()).pending, 1);
  groupEmpty = true;
  assert.equal(await restarted.inspectTransportExit(home, { ...binding, connectionId: 'new-connection' }), false);
  assert.equal(await restarted.inspectTransportExit(home, binding), true);
  assert.equal(await restarted.inspectTransportExit(home, { ...binding, requireExactBinding: true }), true);
  assert.equal((await restarted.recoverAll()).pending, 0);
  await assert.rejects(lstat(bridge), { code: 'ENOENT' });
  assert.equal(await restarted.inspectTransportExit(home, binding), true);

  const replacement = path.join(runParent, 'lease-0000000000000002');
  await mkdir(replacement, { mode: 0o700 });
  ownerStart = '30';
  await restarted.begin(home, replacement);
  assert.equal(await restarted.inspectTransportExit(home, binding), false);
});

test('AGY crash cleanup retains an uncertain launch and removes its private copies after reboot', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'agy-cleanup-obligation-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const homesRoot = path.join(root, 'session-homes'), home = path.join(homesRoot, 'child');
  const credentialDir = path.join(home, 'gemini', 'antigravity-acp');
  const runParent = path.join(root, 'bridges'), bridge = path.join(runParent, 'lease-0123456789abcdef');
  await mkdir(credentialDir, { recursive: true, mode: 0o700 });
  await mkdir(bridge, { recursive: true, mode: 0o700 });
  let boot = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', owner = '123';
  const manager = createCredentialCleanupObligations({ homesRoot, profile: 'agy', runParent,
    readBootId: async () => boot, readProcessStart: async () => owner });
  const obligation = await manager.begin(home, bridge);
  await writeFile(path.join(credentialDir, 'acp_token.json'), 'fixture', { mode: 0o600 });
  await writeFile(path.join(credentialDir, 'settings.json'), 'fixture', { mode: 0o600 });
  await writeFile(path.join(credentialDir, 'transcript'), 'retain', { mode: 0o600 });
  await obligation.advance('spawn-possible');
  owner = null;
  const homeInfo = await lstat(home);
  const originalBinding = { sessionId: 'saved-session', connectionId: 'saved-connection', originalHome: true,
    expectedHomeIdentity: `${homeInfo.dev}:${homeInfo.ino}` };
  assert.equal(await manager.inspectTransportExit(home, originalBinding), false);
  assert.equal((await manager.recoverAll()).pending, 1);
  assert.equal(await readFile(path.join(credentialDir, 'acp_token.json'), 'utf8'), 'fixture');
  boot = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
  assert.equal(await manager.inspectTransportExit(home, originalBinding), true);
  assert.equal(await manager.inspectTransportExit(home, { ...originalBinding, requireExactBinding: true }), false);
  assert.equal(await manager.inspectTransportExit(home, { ...originalBinding, originalHome: false }), false);
  assert.equal(await manager.inspectTransportExit(home, { ...originalBinding, expectedHomeIdentity: '0:0' }), false);
  assert.equal((await manager.recoverAll()).pending, 0);
  assert.equal(await manager.inspectTransportExit(home, originalBinding), true);
  assert.equal(await manager.inspectTransportExit(home, { ...originalBinding, requireExactBinding: true }), false);
  await assert.rejects(lstat(path.join(credentialDir, 'acp_token.json')), { code: 'ENOENT' });
  await assert.rejects(lstat(path.join(credentialDir, 'settings.json')), { code: 'ENOENT' });
  assert.equal(await readFile(path.join(credentialDir, 'transcript'), 'utf8'), 'retain');
  await assert.rejects(lstat(bridge), { code: 'ENOENT' });
  const replacement = path.join(runParent, 'lease-0000000000000002');
  await mkdir(replacement, { mode: 0o700 });
  owner = '200';
  const next = await manager.begin(home, replacement);
  assert.equal(await manager.inspectTransportExit(home, originalBinding), false);
  await next.advance('spawn-possible');
  await next.advance('confirmed-empty');
  await rm(replacement, { recursive: true });
  await next.settle();
  assert.equal(await manager.inspectTransportExit(home, originalBinding), false);
});

test('AGY cleanup obligations reject a bridge outside the configured parent', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'agy-cleanup-path-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const homesRoot = path.join(root, 'session-homes'), home = path.join(homesRoot, 'child');
  await mkdir(path.join(home, 'gemini', 'antigravity-acp'), { recursive: true, mode: 0o700 });
  const bridge = path.join(root, 'other', 'lease-0123456789abcdef');
  await mkdir(bridge, { recursive: true, mode: 0o700 });
  const manager = createCredentialCleanupObligations({ homesRoot, profile: 'agy', runParent: path.join(root, 'bridges') });
  await assert.rejects(manager.begin(home, bridge), /HOME_INVALID/);
  assert.equal((await lstat(bridge)).isDirectory(), true);
});

for (const [profile, parts, filename, runName] of [
  ['agy', ['gemini', 'antigravity-acp'], 'acp_token.json', 'lease-0123456789abcdef'],
  ['grok', ['grok-home'], 'auth.json', 'codex-desktop-acp-grok-fixture'],
]) test(`${profile} recovers a pre-database cleanup record`, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'credential-legacy-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const homesRoot = path.join(root, 'session-homes'), home = path.join(homesRoot, 'child');
  const credentialDir = path.join(home, ...parts), runParent = path.join(root, 'runs'), run = path.join(runParent, runName);
  await mkdir(credentialDir, { recursive: true, mode: 0o700 });
  await mkdir(run, { recursive: true, mode: 0o700 });
  let boot = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  const manager = createCredentialCleanupObligations({ homesRoot, profile, runParent,
    readBootId: async () => boot, readProcessStart: async () => '123' });
  const obligation = await manager.begin(home, run);
  await writeFile(path.join(credentialDir, filename), 'fixture', { mode: 0o600 });
  await obligation.advance('spawn-possible');
  const records = path.join(root, `${profile}-cleanup-obligations`);
  const file = path.join(records, (await readdir(records)).find(name => name.endsWith('.json')));
  const legacy = JSON.parse(await readFile(file, 'utf8'));
  delete legacy.database;
  if (profile === 'grok' && legacy.credentialDirIdentity !== undefined) {
    legacy.grokHomeIdentity = legacy.credentialDirIdentity;
    delete legacy.credentialDirIdentity;
  }
  await writeFile(file, JSON.stringify(legacy), { mode: 0o600 });
  boot = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
  assert.equal((await manager.recoverAll()).pending, 0);
  await assert.rejects(lstat(path.join(credentialDir, filename)), { code: 'ENOENT' });
});

test('AGY recovers a prior bridge after the runtime directory changes', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'agy-cleanup-new-runtime-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const homesRoot = path.join(root, 'session-homes'), home = path.join(homesRoot, 'child');
  const credentialDir = path.join(home, 'gemini', 'antigravity-acp');
  const oldParent = path.join(root, 'old-runtime'), run = path.join(oldParent, 'lease-0123456789abcdef');
  await mkdir(credentialDir, { recursive: true, mode: 0o700 });
  await mkdir(run, { recursive: true, mode: 0o700 });
  const old = createCredentialCleanupObligations({ homesRoot, profile: 'agy', runParent: oldParent,
    readBootId: async () => 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', readProcessStart: async () => '123' });
  const obligation = await old.begin(home, run);
  await writeFile(path.join(credentialDir, 'acp_token.json'), 'fixture', { mode: 0o600 });
  await obligation.advance('spawn-possible');
  await rm(oldParent, { recursive: true });
  const next = createCredentialCleanupObligations({ homesRoot, profile: 'agy', runParent: path.join(root, 'new-runtime'),
    readBootId: async () => 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', readProcessStart: async () => null });
  assert.equal((await next.recoverAll()).pending, 0);
  await assert.rejects(lstat(path.join(credentialDir, 'acp_token.json')), { code: 'ENOENT' });
});

test('cross-process recovery cannot erase a newer launch obligation', { timeout: 15000 }, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'credential-lock-race-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const homesRoot = path.join(root, 'session-homes'), home = path.join(homesRoot, 'child');
  const data = path.join(home, 'data', 'opencode');
  const oldRun = path.join(root, 'codex-desktop-acp-opencode-old');
  const newRun = path.join(root, 'codex-desktop-acp-opencode-new');
  await mkdir(data, { recursive: true, mode: 0o700 });
  await mkdir(oldRun, { mode: 0o700 }); await mkdir(newRun, { mode: 0o700 });
  const db = path.join(data, 'opencode.db'); await writeFile(db, 'fixture', { mode: 0o600 });
  const dbInfo = await lstat(db), id = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
  const old = createCredentialCleanupObligations({ homesRoot, profile: 'opencode',
    readBootId: async () => 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', readProcessStart: async () => '111' });
  const prior = await old.begin(home, oldRun);
  await prior.recordDatabase(id, { dev: dbInfo.dev, ino: dbInfo.ino });
  await prior.advance('spawn-possible');
  const gate = path.join(root, 'release');
  const code = `
    import { pathToFileURL } from 'node:url';
    import { access } from 'node:fs/promises';
    const { createCredentialCleanupObligations } = await import(pathToFileURL(process.argv[1]).href);
    const manager = createCredentialCleanupObligations({ homesRoot: process.argv[2], profile: 'opencode',
      readBootId: async () => 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', readProcessStart: async () => null,
      removeDatabaseCredential: async () => { process.stdout.write('entered\\n');
        for (;;) { try { await access(process.argv[3]); break; } catch { await new Promise(r => setTimeout(r, 10)); } }
        return true; } });
    if ((await manager.recoverAll()).pending) process.exitCode = 1;
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', code,
    path.resolve('linux-features/acp-task-ui/host-credential-cleanup.mjs'), homesRoot, gate], { stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => child.kill());
  const exit = once(child, 'exit');
  const [ready] = await once(child.stdout, 'data');
  assert.match(String(ready), /entered/);
  const next = createCredentialCleanupObligations({ homesRoot, profile: 'opencode',
    readBootId: async () => 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', readProcessStart: async () => '222' });
  let began = false;
  const creating = next.begin(home, newRun).then(value => { began = true; return value; });
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(began, false);
  await writeFile(gate, 'go');
  const current = await creating;
  assert.equal((await exit)[0], 0);
  assert.equal((await next.recoverAll({ excludeCurrentOwner: true })).pending, 0);
  await current.advance('confirmed-empty');
  await rm(newRun, { recursive: true });
  await current.settle();
});

test('OpenCode recovery records the database row before staging and keeps session data', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'opencode-cleanup-obligation-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const homesRoot = path.join(root, 'session-homes'), home = path.join(homesRoot, 'child');
  const data = path.join(home, 'data', 'opencode');
  const run = path.join(root, 'codex-desktop-acp-opencode-fixture');
  await mkdir(data, { recursive: true, mode: 0o700 }); await mkdir(run, { mode: 0o700 });
  const key = path.join(data, 'provider-api-key'), db = path.join(data, 'opencode.db');
  await writeFile(db, 'session data', { mode: 0o600 });
  const dbInfo = await lstat(db), row = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
  let boot = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', owner = '123', removed = false;
  const manager = createCredentialCleanupObligations({ homesRoot, profile: 'opencode',
    readBootId: async () => boot, readProcessStart: async () => owner,
    removeDatabaseCredential: async (gotHome, gotId, identity) => {
      assert.equal(gotHome, home); assert.equal(gotId, row);
      assert.deepEqual(identity, { dev: dbInfo.dev, ino: dbInfo.ino }); removed = true; return true;
    } });
  const obligation = await manager.begin(home, run);
  assert.equal((await manager.recoverAll({ excludeCurrentOwner: true })).pending, 0,
    'a sibling route does not claim an active owner obligation as an orphan');
  await obligation.recordDatabase(row, { dev: dbInfo.dev, ino: dbInfo.ino });
  await writeFile(key, 'fixture', { mode: 0o600 });
  await obligation.advance('spawn-possible'); owner = null;
  assert.equal((await manager.recoverAll()).pending, 1);
  boot = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
  assert.equal((await manager.recoverAll()).pending, 0);
  assert.equal(removed, true);
  await assert.rejects(lstat(key), { code: 'ENOENT' });
  assert.equal(await readFile(db, 'utf8'), 'session data');
});

for (const [profile, parts, filename, runName] of [
  ['agy', ['gemini', 'antigravity-acp'], 'acp_token.json', 'lease-0123456789abcdef'],
  ['opencode', ['data', 'opencode'], 'provider-api-key', 'codex-desktop-acp-opencode-fixture'],
]) test(`${profile} cleanup does not retire its obligation after the credential directory moves`, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'credential-moved-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const homesRoot = path.join(root, 'session-homes'), home = path.join(homesRoot, 'child');
  const directory = path.join(home, ...parts), runParent = path.join(root, 'runs'), run = path.join(runParent, runName);
  await mkdir(directory, { recursive: true, mode: 0o700 }); await mkdir(run, { recursive: true, mode: 0o700 });
  const manager = createCredentialCleanupObligations({ homesRoot, profile, runParent });
  const obligation = await manager.begin(home, run);
  await writeFile(path.join(directory, filename), 'fixture', { mode: 0o600 });
  await obligation.advance('confirmed-empty');
  await rename(directory, directory + '-moved');
  await mkdir(directory, { mode: 0o700 });
  await rm(run, { recursive: true });
  await assert.rejects(obligation.settle(), /HOME_CHANGED/);
  assert.equal((await manager.recoverAll()).pending, 1);
  assert.equal(await readFile(path.join(directory + '-moved', filename), 'utf8'), 'fixture');
});

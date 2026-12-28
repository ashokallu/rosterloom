// Provider-free checks for the DeepSeek trusted-full-host route.
//
// The adapter is the real one and the launch goes through the committed generic
// trusted-host launcher over the real stdio transport. Only the DeepSeek process
// itself is a scripted stand-in speaking ACP, so nothing here contacts a
// provider or needs the pinned closure. The host-provided callback below does
// what the host wiring does: hand the opaque selection to the launcher.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { appendFile, chmod, copyFile, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink,
  utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInMemoryTransportPair } from '../../scripts/acp/in-memory-transport.mjs';
import { StdioJsonRpcTransport } from '../../scripts/acp/stdio-transport.mjs';
import { createDeepSeekAdapter } from './host-deepseek-adapter.mjs';
import { readDeepSeekProviderProfiles } from './host-deepseek-custom-providers.mjs';
import { beforeTransportRefusal, isBeforeTransportRefusal } from './host-catalog-lease.mjs';
import { systemCodexAdapterTreeDigest } from './host-codex-system.mjs';
import { createDeepSeekTrustedHostRouteRefresh } from './host-runtime.mjs';
import {
  DEEPSEEK_OFFICIAL_BASE_URL, createDeepSeekDependencyVerifier, createDeepSeekRuntime, deepSeekInstallPaths,
  deepSeekProfilePatch, deepSeekTrustedHostLaunchIdentity,
  deepSeekTrustedHostPaths, deepSeekTrustedHostProfilePatch, ensureDeepSeekTrustedHostFiles, resolveDeepSeekSystemInstall,
  snapshotDeepSeekTrustedHostProfile,
} from './host-deepseek-runtime.mjs';
import {
  createTrustedHostActiveRegistry, createTrustedHostRoutes, createTrustedHostSelection,
  isTrustedHostSelection,
} from './host-trusted-host-access.mjs';
import {
  createTrustedHostTransportForSelection, isTrustedHostRuntimeDescriptor,
  mintTrustedHostRuntimeDescriptor, registerTrustedHostRuntimeRoute,
} from './host-trusted-host-launch.mjs';
import { readAgentUsageArtifact, resolveAgentUsageArtifact } from './host-usage-tokens.mjs';

const featureDir = path.dirname(fileURLToPath(import.meta.url));
const coreDir = path.resolve(featureDir, '../../scripts/acp');
const revision = 'a'.repeat(64);
const runtimeDigest = 'b'.repeat(64);
const ROUTE_ID = 'deepseek-trusted-host';
const agentConfig = Object.freeze({ kind: 'deepseek', modelId: 'deepseek-flash', effortId: 'high' });
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------
// Runtime identity (no process is started)
// ---------------------------------------------------------------------------

async function privateRoot(prefix) {
  return realpath(await mkdtemp(path.join(await realpath(os.tmpdir()), prefix)));
}

test('the trusted-host launch identity uses observed system inputs and carries no credential', async t => {
  const home = await privateRoot('ds-host-identity-');
  t.after(() => rm(home, { recursive: true, force: true }));
  const trustedFiles = await ensureDeepSeekTrustedHostFiles(home);
  const files = deepSeekInstallPaths(home, '/system/node', '/system/dsh');
  const identity = deepSeekTrustedHostLaunchIdentity({ files, home, trustedFiles,
    nodeSha256: 'c'.repeat(64), launchDigest: 'd'.repeat(64), cliVersion: '0.2.1' });
  assert.equal(identity.agentKind, 'deepseek');
  assert.equal(identity.command, '/system/node');
  assert.equal(identity.executableSha256, 'c'.repeat(64));
  assert.deepEqual(identity.args, [path.join(files.cliRoot, 'lib/bin.js'), '--profile', 'acp',
    '--patch', trustedFiles.profile]);
  assert.equal(identity.cwd, deepSeekTrustedHostPaths(home).workdir,
    'the process starts in an empty Desktop-owned directory, never inside the pinned closure');
  assert.ok(!identity.cwd.startsWith(files.cliRoot));
  assert.equal(identity.env.HOME, home);
  assert.equal(identity.env.DSH_PERMISSION_MODE, 'danger-full-access');
  assert.ok(!Object.keys(identity.env).some(key => /KEY|TOKEN|SECRET|CREDENTIAL/u.test(key)),
    'no credential is placed in the pinned environment');
  assert.ok(!Object.values(identity.env).some(value => value.includes('38127') || value.includes('/sandbox-home')));
  const first = mintTrustedHostRuntimeDescriptor(identity);
  const second = mintTrustedHostRuntimeDescriptor(identity);
  assert.equal(first.ok, true, first.reason);
  assert.equal(isTrustedHostRuntimeDescriptor(first.descriptor), true);
  assert.equal(first.descriptor.runtimeDigest, second.descriptor.runtimeDigest);
  const custom = mintTrustedHostRuntimeDescriptor(deepSeekTrustedHostLaunchIdentity({ files, home, trustedFiles,
    nodeSha256: 'c'.repeat(64), launchDigest: 'd'.repeat(64), cliVersion: '0.2.1',
    customProfile: path.join(home, '.dsh/profiles/web/cordis.patch.yml'), customProfileDigest: 'e'.repeat(64) }));
  assert.equal(custom.ok, true, custom.reason);
  assert.deepEqual(custom.descriptor.args.slice(-4), ['--patch', path.join(home, '.dsh/profiles/web/cordis.patch.yml'),
    '--patch', trustedFiles.profile]);
  assert.notEqual(custom.descriptor.runtimeDigest, first.descriptor.runtimeDigest);
  assert.equal((await stat(trustedFiles.root)).mode & 0o077, 0);
  assert.equal((await stat(trustedFiles.profile)).mode & 0o077, 0);
});

test('DeepSeek paths require explicitly resolved system runtime inputs', () => {
  const none = deepSeekInstallPaths('/home/user');
  assert.equal(none.node, null);
  assert.equal(none.cliRoot, null);
  const installed = deepSeekInstallPaths('/home/user', '/system/node', '/system/dsh');
  assert.equal(installed.node, '/system/node');
  assert.equal(installed.cliRoot, '/system/dsh');
});

test('trusted-host custom profile retains checked bytes and rejects a changed snapshot', async t => {
  const home = await privateRoot('ds-host-snapshot-');
  t.after(() => rm(home, { recursive: true, force: true }));
  const trustedFiles = await ensureDeepSeekTrustedHostFiles(home);
  const source = path.join(home, 'web.yml');
  const bytes = Buffer.from('selected profile');
  const custom = { sourcePath: source, sourceBytes: bytes,
    sourceDigest: createHash('sha256').update(bytes).digest('hex') };
  await writeFile(source, bytes);
  const snapshot = await snapshotDeepSeekTrustedHostProfile(trustedFiles, custom);
  await writeFile(source, 'new profile');
  assert.equal(await readFile(snapshot, 'utf8'), 'selected profile');
  assert.equal((await stat(snapshot)).mode & 0o777, 0o400);
  assert.equal(await snapshotDeepSeekTrustedHostProfile(trustedFiles, custom), snapshot);
  await chmod(snapshot, 0o600);
  await writeFile(snapshot, 'tampered');
  await assert.rejects(snapshotDeepSeekTrustedHostProfile(trustedFiles, custom), /snapshot differs/u);
});

test('the trusted-host profile pins the official endpoint, enables shell tools and has no broker bridge', async t => {
  const home = await privateRoot('ds-host-profile-');
  t.after(() => rm(home, { recursive: true, force: true }));
  const trustedFiles = await ensureDeepSeekTrustedHostFiles(home);
  const patch = JSON.parse(await readFile(trustedFiles.profile, 'utf8'));
  assert.deepEqual(patch, JSON.parse(JSON.stringify(deepSeekTrustedHostProfilePatch())));
  const llm = patch.find(entry => entry.id === 'llm-deepseek');
  assert.equal(llm.config.baseURL, DEEPSEEK_OFFICIAL_BASE_URL,
    'a user-level base URL cannot redirect the stored key');
  assert.ok(!JSON.stringify(patch).includes('127.0.0.1'), 'the confined broker bridge is not referenced');
  const disabled = patch.filter(entry => entry.disabled === true).map(entry => entry.id);
  assert.equal(disabled.includes('tool-bash'), false, 'the native shell is available to a host session');
  assert.equal(disabled.includes('tool-web'), true);
  // The confined profile is unchanged by the optional endpoint parameter.
  const confined = deepSeekProfilePatch();
  assert.equal(confined.find(entry => entry.id === 'llm-deepseek').config.baseURL, 'http://127.0.0.1:38127');
  assert.equal(confined.filter(entry => entry.disabled === true).some(entry => entry.id === 'tool-bash'), true);
});

test('a changed trusted-host profile is refused and never overwritten', async t => {
  const home = await privateRoot('ds-host-tamper-');
  t.after(() => rm(home, { recursive: true, force: true }));
  const trustedFiles = await ensureDeepSeekTrustedHostFiles(home);
  await writeFile(trustedFiles.profile, '[]');
  await assert.rejects(ensureDeepSeekTrustedHostFiles(home), /differs from its pin/u);
  assert.equal(await readFile(trustedFiles.profile, 'utf8'), '[]');
});

test('standard and teamwork trusted-host profiles have separate content pins', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'deepseek-team-profile-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const standard = await ensureDeepSeekTrustedHostFiles(home);
  const team = await ensureDeepSeekTrustedHostFiles(home, { teamwork: true });
  assert.notEqual(standard.profileSha256, team.profileSha256);
  assert.notEqual(standard.profile, team.profile);
  const rows = async file => JSON.parse(await readFile(file, 'utf8'));
  assert.equal((await rows(standard.profile)).find(row => row.id === 'agent-team').config.defaultEnabled, false);
  assert.equal((await rows(team.profile)).find(row => row.id === 'agent-team').config.defaultEnabled, true);
});

test('DeepSeek dependency verifier accepts a cold scan after 30 seconds', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const child = new EventEmitter();
  const { promise: sent, resolve: recordRequest } = Promise.withResolvers();
  const digest = createHash('sha256').update('cold dependency closure').digest('hex');
  child.unref = () => {};
  child.send = (message, done) => {
    recordRequest(message);
    done(null);
  };
  child.kill = () => child.emit('close');
  const verifier = createDeepSeekDependencyVerifier({
    resolveNode: async () => '/unused-node',
    startWorker: () => child,
  });
  t.after(() => verifier.close());

  const pending = verifier.observe('/fixture-deepseek');
  const { id } = await sent;
  t.mock.timers.tick(40_000);
  child.emit('message', { id, digest });
  assert.equal(await pending, digest);
});

test('DeepSeek dependency verifier kills a timed-out worker and rejects late proof', async t => {
  const workers = [];
  const digest = createHash('sha256').update('fixture dependency closure').digest('hex');
  let reply = false;
  const verifier = createDeepSeekDependencyVerifier({
    timeoutMs: 25,
    resolveNode: async () => '/unused-node',
    startWorker() {
      const child = new EventEmitter();
      child.unref = () => {};
      child.send = (message, done) => {
        child.request = message;
        done(null);
        if (reply) queueMicrotask(() => child.emit('message', { id: message.id, digest }));
      };
      child.kill = signal => { child.signal = signal; };
      workers.push(child);
      return child;
    },
  });
  t.after(async () => {
    const stopped = verifier.close();
    workers.at(-1)?.emit('close');
    await stopped;
  });
  const root = '/fixture-deepseek';
  const pending = verifier.observe(root);
  assert.equal(verifier.observe(root), pending);
  await assert.rejects(verifier.observe('/different-installation'), /checking a different installation/);
  await assert.rejects(pending, /timed out/);
  assert.equal(workers.length, 1);
  assert.equal(workers[0].signal, 'SIGKILL');
  workers[0].emit('message', { id: workers[0].request.id, digest });
  await assert.rejects(verifier.observe(root), { code: 'deepseek_dependency_verifier_stopping' });
  assert.equal(workers.length, 1);

  workers[0].emit('close');
  reply = true;
  assert.equal(await verifier.observe(root), digest);
  assert.equal(await verifier.observe(root), digest);
  assert.equal(workers.length, 2);
  const stopped = verifier.close();
  assert.equal(workers[1].signal, 'SIGKILL');
  workers[1].emit('close');
  assert.equal(await stopped, true);
  await assert.rejects(verifier.observe(root), /unavailable/);
});

test('DeepSeek dependency verifier uses the host worker without a trusted system Node', async t => {
  const root = await privateRoot('deepseek-verifier-fallback-');
  const verifier = createDeepSeekDependencyVerifier({
    resolveNode: async () => { throw Error('fixture Node unavailable'); },
  });
  t.after(async () => {
    await verifier.close();
    await rm(root, { recursive: true, force: true });
  });
  await writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'verifier-fixture' }));
  const dependency = path.join(root, 'dependency.js');
  await writeFile(dependency, 'export default 1;\n');
  const first = await verifier.observe(root);
  assert.equal(first, await systemCodexAdapterTreeDigest(root));
  await writeFile(dependency, 'export default 2;\n');
  const second = await verifier.observe(root);
  assert.equal(second, await systemCodexAdapterTreeDigest(root));
  assert.notEqual(second, first);
  assert.equal(await verifier.close(), true);
});

test('DeepSeek dependency verifier retries a live IPC send with the same request', async t => {
  const child = new EventEmitter();
  const sent = [];
  const digest = 'a'.repeat(64);
  let starts = 0, kills = 0;
  child.unref = () => {};
  child.connected = true;
  child.kill = () => { kills++; queueMicrotask(() => child.emit('close')); };
  child.send = (message, callback) => {
    sent.push(message);
    if (sent.length === 1) return callback(Error('fixture transient send error'));
    callback(null);
    queueMicrotask(() => {
      if (sent.length > 2) child.emit('message', { id: sent[0].id, digest: 'b'.repeat(64) });
      child.emit('message', { id: message.id, digest });
    });
  };
  const verifier = createDeepSeekDependencyVerifier({
    resolveNode: async () => '/unused-node',
    startWorker() { starts++; return child; },
  });
  t.after(() => verifier.close());
  assert.equal(await verifier.observe('/fixture-deepseek'), digest);
  assert.deepEqual(sent[0], sent[1]);
  assert.equal(await verifier.observe('/fixture-deepseek'), digest);
  assert.notEqual(sent[2].id, sent[0].id);
  assert.equal(starts, 1);
  assert.equal(kills, 0);
  assert.equal(await verifier.close(), true);
});

test('DeepSeek refresh binds both launch modes and re-observes dependency changes', async t => {
  const root = await privateRoot('deepseek-route-refresh-');
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const cliRoot = path.join(root, 'cli');
  const bin = path.join(cliRoot, 'lib');
  await mkdir(home, { mode: 0o700 });
  await mkdir(bin, { recursive: true });
  const entry = path.join(bin, 'bin.js');
  await writeFile(entry, 'throw new Error("fixture must not execute");\n', { mode: 0o700 });
  await symlink(entry, path.join(bin, 'dsh'));
  // Launch identity may refer to this executable, but route verification must
  // run the host's trusted verifier without executing the harness's Node.
  await writeFile(path.join(bin, 'node'), '#!/bin/sh\nexit 99\n', { mode: 0o700 });
  const manifest = path.join(cliRoot, 'package.json');
  await writeFile(manifest, JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.0.0' }));
  const dependency = path.join(bin, 'dependency.js');
  await writeFile(dependency, 'export default 1;\n');
  const env = { PATH: `${bin}:/usr/bin:/bin` };
  try { await resolveDeepSeekSystemInstall(home, env); }
  catch (error) {
    if (!/^System executable not found: (?:bwrap|socat1?)$/u.test(error.message)) throw error;
    t.skip('requires system bubblewrap and socat for passive prerequisite verification');
    return;
  }

  const featureDir = path.dirname(fileURLToPath(import.meta.url));
  const runtime = createDeepSeekRuntime({
    featureDir, coreDir: path.resolve(featureDir, '../../scripts/acp'), home, env,
  });
  t.after(() => runtime.shutdown());
  const batch = await runtime.trustedHostRuntimeDescriptors({ fresh: true });
  const standard = batch.get(false);
  const teamwork = batch.get(true);
  assert.equal(standard.ok, true, standard.reason);
  assert.equal(teamwork.ok, true, teamwork.reason);
  assert.equal(standard.runtimeRevision, teamwork.runtimeRevision);
  assert.notEqual(standard.descriptor.runtimeDigest, teamwork.descriptor.runtimeDigest);
  const selected = await runtime.trustedHostRuntimeDescriptors({ teamworkModes: [true] });
  assert.deepEqual([...selected.keys()], [true]);
  assert.equal(selected.get(true).descriptor.runtimeDigest, teamwork.descriptor.runtimeDigest);
  const launchBefore = await runtime.trustedHostRuntimeDescriptor({ teamwork: true });
  assert.equal(launchBefore.ok, true);
  assert.equal(launchBefore.descriptor.runtimeDigest, teamwork.descriptor.runtimeDigest);

  const routes = createTrustedHostRoutes();
  const routeRefresh = createDeepSeekTrustedHostRouteRefresh({ routes, getRuntime: () => runtime });
  const standardRouteId = 'deepseek-trusted-host';
  const teamworkRouteId = 'deepseek-teamwork-trusted-host';
  assert.equal((await routeRefresh.refresh()).ok, true);
  const originalStandardRoute = routes.get(standardRouteId);
  const originalTeamworkRoute = routes.get(teamworkRouteId);

  await writeFile(dependency, 'export default 2;\n');
  // This is the same selected-mode descriptor check used by adapter launch.
  const launchAfter = await runtime.trustedHostRuntimeDescriptor({ teamwork: true });
  assert.equal(launchAfter.ok, true);
  assert.notEqual(launchAfter.descriptor.runtimeDigest, originalTeamworkRoute.runtimeDigest);
  assert.equal(routes.get(teamworkRouteId), originalTeamworkRoute);
  assert.equal(await routeRefresh.prepareGrant({ agentKinds: ['deepseek'], trustedHost: {
    accessMode: 'trusted-full-host', routeId: teamworkRouteId,
  } }), null);
  assert.equal(routes.get(teamworkRouteId).runtimeDigest, launchAfter.descriptor.runtimeDigest);
  assert.equal(routes.get(standardRouteId), originalStandardRoute);

  const refreshed = await runtime.trustedHostRuntimeDescriptors();
  assert.equal(refreshed.get(false).ok, true);
  assert.equal(refreshed.get(true).ok, true);
  assert.notEqual(refreshed.get(false).descriptor.runtimeDigest, standard.descriptor.runtimeDigest);
  assert.notEqual(refreshed.get(true).descriptor.runtimeDigest, teamwork.descriptor.runtimeDigest);
  assert.equal(launchAfter.descriptor.runtimeDigest, refreshed.get(true).descriptor.runtimeDigest);

  // The route binds the owner's provider profile, so a profile edit retires the
  // observation that marks the registered route as ready.
  const observation = runtime.trustedHostLaunchDigest;
  assert.match(observation, /^[a-f0-9]{64}$/u);
  await runtime.recheckTrustedHostProfile();
  assert.equal(runtime.trustedHostLaunchDigest, observation);
  const profiles = path.join(home, '.dsh/profiles/web');
  await mkdir(profiles, { recursive: true, mode: 0o700 });
  await writeFile(path.join(profiles, 'cordis.patch.yml'), 'changed: true\n', { mode: 0o600 });
  await runtime.recheckTrustedHostProfile();
  assert.equal(runtime.trustedHostLaunchDigest, null);
  await rm(path.join(profiles, 'cordis.patch.yml'));

  // Cached prerequisites do not convert a failed dependency observation into
  // success with either old descriptor.
  await writeFile(manifest, 'invalid manifest');
  const refused = await runtime.trustedHostRuntimeDescriptors();
  for (const result of refused.values()) {
    assert.equal(result.ok, false);
    assert.equal(result.descriptor, null);
  }
});

test('an unproven runtime yields no descriptor and writes nothing under the home', async t => {
  const home = await privateRoot('ds-host-unproven-');
  t.after(() => rm(home, { recursive: true, force: true }));
  const runtime = createDeepSeekRuntime({ featureDir, coreDir: path.join(home, 'absent-core'), home,
    env: { PATH: '/usr/bin:/bin' } });
  const result = await runtime.trustedHostRuntimeDescriptor({ fresh: true });
  assert.equal(result.ok, false);
  assert.equal(result.descriptor, null);
  await assert.rejects(stat(deepSeekTrustedHostPaths(home).root), { code: 'ENOENT' });
});

test('a host without the system DeepSeek executable reports it missing', async t => {
  const home = await privateRoot('ds-host-no-cli-');
  t.after(() => rm(home, { recursive: true, force: true }));
  const runtime = createDeepSeekRuntime({ featureDir, coreDir, home, env: { PATH: '/usr/bin:/bin' } });
  const proof = await runtime.verifyRuntime({ fresh: true });
  assert.equal(proof.eligible, false);
  assert.match(proof.reason, /System executable not found: dsh/);
  const descriptor = await runtime.trustedHostRuntimeDescriptor({ fresh: true });
  assert.equal(descriptor.ok, false);
  assert.equal(descriptor.descriptor, null);
  assert.equal((await runtime.shutdown()).confirmedEmpty, true);
});

test('the trusted-host preflight checks the credential file without reading the key', async t => {
  const home = await privateRoot('ds-host-credential-');
  t.after(() => rm(home, { recursive: true, force: true }));
  const runtime = createDeepSeekRuntime({ featureDir, coreDir: path.join(home, 'absent-core'), home });
  assert.equal((await runtime.trustedHostPreflight()).ok, false, 'a missing credential is refused');
  const credential = deepSeekInstallPaths(home).credential;
  await mkdir(path.dirname(credential), { recursive: true });
  await writeFile(credential, '', { mode: 0o600 });
  assert.equal((await runtime.trustedHostPreflight()).ok, false, 'an empty credential file is refused');
  for (const contents of ['refs: {}\n', "refs:\n  DEEPSEEK_API_KEY: ''\n"]) {
    await writeFile(credential, contents);
    const metadataOnly = await runtime.trustedHostPreflight();
    assert.equal(metadataOnly.ok, true);
    assert.equal(metadataOnly.referenceVerified, false, 'metadata cannot prove a missing or empty key');
  }
  // Not parseable on purpose: the host must not need, parse or hold the key.
  await writeFile(credential, 'not: [valid yaml', { mode: 0o600 });
  await chmod(credential, 0o600);
  const preflight = await runtime.trustedHostPreflight();
  assert.equal(preflight.ok, true);
  assert.equal(preflight.verified, 'file-metadata-only', 'the result does not claim the key was validated');
  assert.equal(preflight.referenceVerified, false, 'file metadata does not verify the selected credential reference');
  await chmod(credential, 0o644);
  assert.equal((await runtime.trustedHostPreflight()).ok, false, 'a group- or world-readable credential is refused');
});

// ---------------------------------------------------------------------------
// Adapter through the real generic launcher
// ---------------------------------------------------------------------------

const FAKE_DSH = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
const send = value => process.stdout.write(JSON.stringify(value) + '\n');
const wire = id => JSON.stringify([process.env.DS_TEST_PROVIDER || 'deepseek-official', id]);
const state = { model: wire('deepseek-flash'), effort: 'high' };
const options = () => [
  { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: state.model,
    options: ['deepseek-flash', 'deepseek-v4-pro'].map(id => ({ value: wire(id), name: id })) },
  { id: 'reasoning_effort', name: 'Effort', category: 'thought_level', type: 'select', currentValue: state.effort,
    options: ['off', 'low', 'high', 'max'].map(value => ({ value, name: value })) },
];
let acpCwd = null;
let prompt = null;
// The harness keeps its own session store in the owner's DeepSeek home and
// files every session as a directory the session id names.
const writeSessionStore = sessionId => {
  const slug = '--' + (acpCwd || process.cwd()).replace(/[^a-zA-Z0-9]/g, '-') + '--';
  const directory = path.join(process.env.DS_TEST_USAGE_HOME, 'sessions', slug, sessionId);
  fs.mkdirSync(directory, { recursive: true });
  const now = Date.now();
  const records = [
    { type: 'session', id: sessionId },
    { type: 'turn/start', time: now - 3000, data: { turn: 1 } },
    { type: 'step/start', time: now - 2900, data: { turn: 1, step: 1 } },
    { type: 'request/context', time: now - 2800, data: { provider: 'deepseek',
      model: 'deepseek-flash', contextWindow: 1000000 } },
    { type: 'assistant/message', time: now - 1000, data: { turn: 1, step: 1,
      usage: { inputTokens: 11428, outputTokens: 598, totalTokens: 12026 } } }
  ];
  const text = records.map(record => JSON.stringify(record)).join('\n') + '\n';
  fs.writeFileSync(path.join(directory, 'session.v4.jsonl.zstd'),
    execFileSync('/usr/bin/zstd', ['-q', '-c'], { input: text }));
};
rl.on('line', line => {
  const frame = JSON.parse(line);
  if (frame.method === 'initialize') {
    send({ jsonrpc: '2.0', id: frame.id, result: { protocolVersion: 1, authMethods: [],
      agentCapabilities: { sessionCapabilities: { close: {}, resume: {} } } } });
  } else if (frame.method === 'session/new' || frame.method === 'session/resume') {
    acpCwd = frame.params.cwd;
    send({ jsonrpc: '2.0', id: frame.id, result: { sessionId: 'host-session', configOptions: options() } });
  } else if (frame.method === 'session/set_config_option') {
    if (frame.params.configId === 'model') state.model = frame.params.value; else state.effort = frame.params.value;
    send({ jsonrpc: '2.0', id: frame.id, result: { configOptions: options() } });
  } else if (frame.method === 'session/prompt') {
    fs.writeFileSync(process.env.DS_TEST_SENTINEL + '.' + path.basename(acpCwd), JSON.stringify({
      pid: process.pid, uid: process.getuid(), cwd: process.cwd(), acpCwd,
      argv: process.argv.slice(2), hasKey: 'DEEPSEEK_API_KEY' in process.env,
      mode: process.env.DSH_PERMISSION_MODE }));
    fs.writeFileSync(path.join(acpCwd, 'host-wrote.txt'), 'workspace write');
    fs.writeFileSync(process.env.DS_TEST_OUTSIDE, 'outside write');
    prompt = frame;
    if (process.env.DS_TEST_HOLD === '1') return;
    if (process.env.DS_TEST_USAGE_STORE === '1') writeSessionStore('host-session');
    if (process.env.DS_TEST_FAIL_PROMPT === '1') {
      send({ jsonrpc: '2.0', id: frame.id, error: { code: -32000, message: 'provider refused the turn' } });
      return;
    }
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'host-session',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'host dispatch ok' } } } });
    send({ jsonrpc: '2.0', id: frame.id, result: { stopReason: process.env.DS_TEST_STOP || 'end_turn' } });
  } else if (frame.method === 'session/cancel') {
    if (prompt) send({ jsonrpc: '2.0', id: prompt.id, result: { stopReason: 'cancelled' } });
  } else if (frame.method === 'session/close') {
    send({ jsonrpc: '2.0', id: frame.id, result: {} });
  }
});
process.stdin.on('end', () => process.exit(0));
`;

// The confined route is used only for catalog discovery. Any later confined
// launch would be a silent sandbox fallback, so every launch is recorded.
function confinedDiscovery(confinedLaunches, { provider = 'deepseek-official', providerConfigDigests = null } = {}) {
  return async options => {
    confinedLaunches.push(options);
    const pair = createInMemoryTransportPair();
    let model = JSON.stringify([provider, 'deepseek-flash']), effort = 'high';
    const configOptions = () => [
      { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: model,
        options: ['deepseek-flash', 'deepseek-v4-pro'].map(id => ({
          value: JSON.stringify([provider, id]), name: id })) },
      { id: 'reasoning_effort', name: 'Effort', category: 'thought_level', type: 'select',
        currentValue: effort,
        options: ['off', 'low', 'high', 'max'].map(value => ({ value, name: value })) },
    ];
    const reply = (frame, result) => pair.agent.send({ jsonrpc: '2.0', id: frame.id, result });
    pair.agent.onMessage(frame => {
      if (frame.method === 'initialize') reply(frame, { protocolVersion: 1, authMethods: [],
        agentCapabilities: { sessionCapabilities: { close: {}, resume: {} } } });
      else if (frame.method === 'session/new') reply(frame, { sessionId: 'discovery', configOptions: configOptions() });
      else if (frame.method === 'session/set_config_option') {
        if (frame.params.configId === 'model') model = frame.params.value; else effort = frame.params.value;
        reply(frame, { configOptions: configOptions() });
      } else if (frame.method === 'session/close') reply(frame, {});
    });
    pair.client.reap = async () => { pair.client.close(); return { status: 'CONFIRMED_EMPTY', runRootRemoved: true }; };
    return { confined: true, transport: pair.client,
      ...(providerConfigDigests === null ? {} : { providerConfigDigests: await providerConfigDigests() }), brokerSnapshot: () => ({}),
      beginPrompt: async () => null, endPrompt: async () => {}, revokeBrokerRequests: () => {} };
  };
}

async function hostFixture(t, { stopReason = 'end_turn', hold = false, withCallback = true,
  runtimeIdentity = true, sharedUsageHome = false, usageStore = false, failPrompt = false, teamwork = false } = {}) {
  const root = await privateRoot('ds-host-adapter-');
  const retained = path.join(root, 'retained-node');
  const script = path.join(root, 'fake-dsh.cjs');
  const work = path.join(root, 'work');
  const sentinel = path.join(root, 'sentinel');
  const outside = path.join(root, 'outside-write.txt');
  // A trusted-host child has no broker of its own: the harness writes its
  // session store into the owner's DeepSeek home, and that store is the only
  // place this child's own measurement lives.
  const usageHome = path.join(root, '.dsh');
  await mkdir(work);
  await writeFile(script, FAKE_DSH);
  const nodeSource = existsSync('/usr/bin/node') ? '/usr/bin/node' : process.execPath;
  await copyFile(await realpath(nodeSource), retained);
  await chmod(retained, 0o755);
  const executableSha256 = createHash('sha256').update(await readFile(retained)).digest('hex');
  const minted = mintTrustedHostRuntimeDescriptor({
    agentKind: 'deepseek', command: retained,
    args: [script, '--profile', 'acp', '--patch', path.join(root, 'profile.json')],
    cwd: work,
    env: { PATH: '/usr/bin:/bin', HOME: root, DSH_PERMISSION_MODE: 'danger-full-access',
      DS_TEST_SENTINEL: sentinel, DS_TEST_OUTSIDE: outside, DS_TEST_STOP: stopReason,
      DS_TEST_HOLD: hold ? '1' : '0', DS_TEST_USAGE_HOME: usageHome,
      DS_TEST_USAGE_STORE: usageStore ? '1' : '0', DS_TEST_FAIL_PROMPT: failPrompt ? '1' : '0' },
    executableSha256, dependencyClosureDigest: 'd'.repeat(64) });
  assert.equal(minted.ok, true, minted.reason);
  const teamMinted = mintTrustedHostRuntimeDescriptor({ ...minted.descriptor,
    args: [...minted.descriptor.args, '--team-fixture'] });
  assert.equal(teamMinted.ok, true, teamMinted.reason);
  const routes = createTrustedHostRoutes();
  const chosenRoute = teamwork ? 'deepseek-teamwork-trusted-host' : ROUTE_ID;
  const registered = await registerTrustedHostRuntimeRoute({ routes,
    descriptor: teamwork ? teamMinted.descriptor : minted.descriptor, routeId: chosenRoute });
  assert.equal(registered.state, 'ready', registered.reason);

  const bootId = (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim();
  const selectedConfig = { ...agentConfig, ...(teamwork ? { deepSeekTeamwork: true } : {}) };
  const grant = { current: { active: true, taskId: 'task-1', turnId: 'turn-1', ownerEpoch: 1,
    agentConfigs: [selectedConfig] } };
  const hostSelection = () => {
    const made = createTrustedHostSelection({ currentGrant: () => grant.current,
      route: routes.get(chosenRoute), agentConfig: selectedConfig, osUid: process.getuid(), bootId });
    assert.equal(made.ok, true, made.reason);
    return made.selection;
  };
  const registry = createTrustedHostActiveRegistry();
  const confinedLaunches = [], callbackCalls = [], launchResults = [];
  const identity = { descriptor: minted.descriptor, teamDescriptor: teamMinted.descriptor, preflight: { ok: true, reason: null } };
  const runtime = {
    verifyRuntime: async () => ({ eligible: true, prerequisitesVerified: true, runtimeIdentityVerified: true,
      sandboxConfigured: true, cliVersion: '0.2.2-rc.2', runtimeDigest, runtimeRevision: revision, reason: null }),
    createConfinedTransport: confinedDiscovery(confinedLaunches),
    ...(runtimeIdentity ? {
      trustedHostRuntimeDescriptor: async ({ teamwork = false } = {}) => ({ ok: (teamwork ? identity.teamDescriptor : identity.descriptor) !== null,
        ...(identity.held ? { held: true } : {}), reason: identity.reason ?? null,
        descriptor: teamwork ? identity.teamDescriptor : identity.descriptor, runtimeRevision: revision }),
      trustedHostPreflight: async () => identity.preflight,
    } : {}),
    shutdown: async () => ({ confirmedEmpty: true }),
  };
  const createTrustedHostTransport = async options => {
    callbackCalls.push(options);
    const launched = await createTrustedHostTransportForSelection({
      selection: options.trustedHost.selection, routes, sessionId: options.childId,
      StdioJsonRpcTransport, workspaceClaim: options.workspaceClaim, activeRegistry: registry,
      readyTimeoutMs: 10_000 });
    launchResults.push(launched);
    return launched;
  };
  const adapter = await createDeepSeekAdapter({ featureDir, coreDir, runtime,
    ...(withCallback ? { createTrustedHostTransport } : {}),
    ...(sharedUsageHome ? { ownerHome: root } : {}) });
  t.after(async () => {
    try { await adapter.shutdown(); } catch {}
    await rm(root, { recursive: true, force: true });
  });
  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  const ready = await adapter.readinessCheck();
  assert.equal(ready.eligible, true, ready.reason);
  const selection = (effortId = 'high') => ({ modelId: 'deepseek-flash', effortId,
    catalogRevision: ready.catalogRevision, runtimeRevision: ready.runtimeRevision,
    ...(teamwork ? { deepSeekTeamwork: true } : {}) });
  async function worktreeInput(name) {
    const dir = path.join(root, name);
    await mkdir(dir, { recursive: true });
    return { targetMode: 'isolated-worktree', target: dir, projectRoot: root,
      worktree: { lifecycleState: 'active', path: dir },
      writerScopeAuthority: { schema: 1, isCurrent: () => true } };
  }
  async function checkoutInput(name, { changedProof = false } = {}) {
    const dir = path.join(root, name);
    await mkdir(dir, { recursive: true });
    const proof = { checkoutPath: dir, headCommit: 'a'.repeat(40) };
    return { targetMode: 'current-branch', target: dir, projectRoot: dir, checkoutWriterProof: proof,
      verifyCurrentCheckout: async () => changedProof ? { ...proof, headCommit: 'b'.repeat(40) } : proof };
  }
  const readSentinel = async name => JSON.parse(await readFile(`${sentinel}.${name}`, 'utf8'));
  async function waitForSentinel(name) {
    for (let attempt = 0; attempt < 1000 && !existsSync(`${sentinel}.${name}`); attempt++) await sleep(10);
    assert.ok(existsSync(`${sentinel}.${name}`), 'the host process received the prompt');
  }
  return { root, work, outside, minted, routes, registry, runtime, adapter, selection, grant, identity,
    hostSelection, confinedLaunches, callbackCalls, launchResults, retained, worktreeInput, checkoutInput,
    readSentinel, waitForSentinel };
}

const alive = pid => { try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; } };
const refusal = reason => error => error?.code === 'TRUSTED_HOST_REFUSED' && error.reason === reason &&
  error.accessMode === 'trusted-full-host';

test('the host route is offered only with a host-provided launcher and a pinned runtime identity', async t => {
  const ordinary = await hostFixture(t, { withCallback: false });
  assert.equal(ordinary.adapter.trustedHost, false, 'a registry entry alone is not a launch path');
  const unpinned = await hostFixture(t, { runtimeIdentity: false });
  assert.equal(unpinned.adapter.trustedHost, false, 'a callback without a runtime identity is not a launch path');
  const wired = await hostFixture(t);
  assert.equal(wired.adapter.trustedHost, true);
  await assert.rejects(createDeepSeekAdapter({ featureDir, coreDir, runtime: wired.runtime,
    createTrustedHostTransport: {} }), TypeError);
});

test('trusted-host teamwork uses the teamwork runtime for both new and resumed sessions', async t => {
  const f = await hostFixture(t, { teamwork: true });
  const input = await f.worktreeInput('wt-teamwork');
  const selected = f.selection();
  const first = await f.adapter.createSession({ childId: 'team-new', parentTaskId: 'task-1',
    selection: selected, trustedHost: { selection: f.hostSelection() }, ...input });
  const turn = await f.adapter.sendMessage({ childId: 'team-new', ...first, text: 'team fixture' });
  assert.equal(turn.turnComplete, true);
  assert.ok((await f.readSentinel('wt-teamwork')).argv.includes('--team-fixture'));
  assert.equal((await f.adapter.cancel({ childId: 'team-new', ...first, jobId: turn.nextJobId })).cancelled, true);
  const resumed = await f.adapter.resumeSession({ childId: 'team-resume', parentTaskId: 'task-1',
    sessionId: first.sessionId, selection: selected, trustedHost: { selection: f.hostSelection() }, ...input });
  assert.equal(resumed.resumed, true);
  assert.equal((await f.adapter.cancel({ childId: 'team-resume', ...resumed })).cancelled, true);
  const launched = f.callbackCalls.length;
  await assert.rejects(f.adapter.createSession({ childId: 'team-wrong-mode', parentTaskId: 'task-1',
    selection: { ...selected, deepSeekTeamwork: false }, trustedHost: { selection: f.hostSelection() }, ...input }),
  refusal('runtime-mismatch'));
  assert.equal(f.callbackCalls.length, launched, 'a mismatched mode never reaches the launcher');
  assert.equal(f.confinedLaunches.length, 1, 'the host launch never falls back to a sandbox');
});

test('a selected trusted-host session starts the pinned runtime as the desktop user in the chosen worktree', async t => {
  const f = await hostFixture(t);
  assert.equal(isTrustedHostSelection(f.hostSelection()), true);
  const input = await f.worktreeInput('wt-one');
  const chunks = [];
  const authority = { schema: 1, generationId: 'grant_forwarded', isCurrent: () => true };
  const diagnostics = { operation: 'synthetic-grant' };
  const session = await f.adapter.createSession({ childId: 'child-one', parentTaskId: 'task-1',
    selection: f.selection(), trustedHost: { selection: f.hostSelection() }, ...input,
    writerScopeAuthority: authority, diagnostics,
    onOutputChunk: text => { chunks.push(text); } });
  assert.equal(session.accessMode, 'trusted-full-host');
  assert.equal(f.confinedLaunches.length, 1, 'the only confined launch is catalog discovery');
  assert.equal(f.callbackCalls.length, 1);
  const options = f.callbackCalls[0];
  assert.equal(options.targetMode, 'isolated-worktree');
  assert.deepEqual(options.workspaceClaim, { targetMode: 'isolated-worktree', root: input.target },
    'the declared workspace is passed separately from the process authority');
  assert.equal(options.writerScopeAuthority, authority, 'the current target authority reaches the shared launcher');
  assert.equal(typeof options.assertTargetCurrent, 'function');
  assert.equal(options.worktree, input.worktree);
  assert.equal(options.projectRoot, input.projectRoot);
  assert.equal(options.diagnostics, diagnostics, 'selected host diagnostics reach the shared launcher');
  assert.equal(options.target, input.target);
  assert.equal(f.registry.list().length, 1);
  assert.equal(f.registry.list()[0].state, 'running');
  assert.deepEqual(f.registry.list()[0].workspaceClaim, options.workspaceClaim);

  const turn = await f.adapter.sendMessage({ childId: 'child-one', ...session, text: 'do host work' });
  assert.equal(turn.turnComplete, true);
  assert.equal(turn.messages[0].text, 'host dispatch ok');
  assert.deepEqual(chunks, ['host dispatch ok']);
  const observed = await f.readSentinel('wt-one');
  assert.equal(observed.uid, process.getuid(), 'the process runs with the ordinary desktop user authority');
  assert.equal(observed.cwd, f.work, 'the process starts in the pinned working directory');
  assert.equal(observed.acpCwd, input.target, 'the workspace is delivered through the ACP session');
  assert.equal(observed.mode, 'danger-full-access');
  assert.equal(observed.hasKey, false, 'the provider credential is never placed in the harness environment');
  assert.deepEqual(observed.argv, f.minted.descriptor.args.slice(1));
  assert.equal(await readFile(path.join(input.target, 'host-wrote.txt'), 'utf8'), 'workspace write');
  assert.equal(await readFile(f.outside, 'utf8'), 'outside write', 'a host effect outside the workspace is permitted');

  const cancelled = await f.adapter.cancel({ childId: 'child-one', sessionId: session.sessionId,
    jobId: turn.nextJobId });
  assert.equal(cancelled.cancelled, true, 'the cancel took effect on the owned process');
  assert.equal(cancelled.reconciled, false, 'an empty process group is not a reconciled host cleanup');
  assert.equal(cancelled.hostCleanup.ownedProcessGroupEmpty, true);
  assert.equal(cancelled.hostCleanup.completeHostScope, false);
  assert.equal(cancelled.hostCleanup.effectInventory, 'unproven');
  assert.equal(alive(observed.pid), false, 'the owned process group is gone');
  assert.deepEqual(f.registry.list(), [], 'the launcher released its own claim for the empty owned group');
  assert.equal(f.confinedLaunches.length, 1);
  assert.equal(f.adapter.trustedHostTargetModes.includes('isolated-worktree'), true);
});

test('the adapter advertises exactly the host workspace targets it implements', async t => {
  const wired = await hostFixture(t);
  assert.deepEqual([...wired.adapter.trustedHostTargetModes], ['read-only', 'isolated-worktree', 'current-branch']);
  assert.equal(Object.isFrozen(wired.adapter.trustedHostTargetModes), true);
  assert.deepEqual([...(await hostFixture(t, { withCallback: false })).adapter.trustedHostTargetModes], []);
  assert.deepEqual([...(await hostFixture(t, { runtimeIdentity: false })).adapter.trustedHostTargetModes], []);
});

test('a symlinked or missing workspace is refused before any host launch', async t => {
  const f = await hostFixture(t);
  const real = await f.worktreeInput('wt-real');
  const link = path.join(f.root, 'wt-link');
  await symlink(real.target, link);
  const base = { childId: 'child-link', parentTaskId: 'task-1', selection: f.selection(), ...real };
  await assert.rejects(f.adapter.createSession({ ...base, target: link, worktree: { lifecycleState: 'active', path: link },
    trustedHost: { selection: f.hostSelection() } }), refusal('workspace-not-canonical'));
  const missing = path.join(f.root, 'wt-missing');
  await assert.rejects(f.adapter.createSession({ ...base, target: missing, worktree: { lifecycleState: 'active', path: missing },
    trustedHost: { selection: f.hostSelection() } }), refusal('workspace-not-canonical'));
  assert.equal(f.callbackCalls.length, 0);
  assert.equal(f.confinedLaunches.length, 1);
});

test('a host launch that returns a confined or unstarted result is refused, never accepted or retried confined', async t => {
  const f = await hostFixture(t);
  const input = await f.worktreeInput('wt-confined-result');
  const startupError = beforeTransportRefusal(new Error('checkout reservation is busy'));
  const forged = [{ ok: true, confined: true, transport: { reap: async () => ({ status: 'CONFIRMED_EMPTY' }) },
    hostAccess: { runHostCommands: true, readHost: true, writeHost: true } },
  { ok: true, confined: false, transport: { reap: async () => ({ status: 'CONFIRMED_EMPTY' }) } },
  { ok: false, reason: 'route-unavailable' },
  { ok: false, reason: 'concurrency-refused', startupError },
  { ok: false, reason: 'route-mismatch' },
  { ok: false, reason: 'route-mismatch', transport: { reap: async () => ({ status: 'CONFIRMED_EMPTY' }) } }];
  for (const result of forged) {
    const adapter = await createDeepSeekAdapter({ featureDir, coreDir, runtime: f.runtime,
      createTrustedHostTransport: async () => result });
    assert.equal((await adapter.discoverModelOptions()).refreshed, true);
    const ready = await adapter.readinessCheck();
    const before = f.confinedLaunches.length;
    await assert.rejects(adapter.createSession({ childId: 'child-forged', parentTaskId: 'task-1',
      selection: { modelId: 'deepseek-flash', effortId: 'high', catalogRevision: ready.catalogRevision,
        runtimeRevision: ready.runtimeRevision },
      trustedHost: { selection: f.hostSelection() }, ...input }),
    error => result.startupError ? error === result.startupError : error?.code === 'TRUSTED_HOST_REFUSED' &&
      isBeforeTransportRefusal(error) === (result.reason === 'route-mismatch' && result.transport == null));
    assert.equal(f.confinedLaunches.length, before, 'no confined launch followed the refusal');
    await adapter.shutdown();
  }
});

test('two models choose different workspace targets under the same host authority', async t => {
  const f = await hostFixture(t);
  const isolated = await f.worktreeInput('wt-two');
  const current = await f.checkoutInput('checkout-two');
  const first = await f.adapter.createSession({ childId: 'child-isolated', parentTaskId: 'task-1',
    selection: f.selection(), trustedHost: { selection: f.hostSelection() }, ...isolated });
  const second = await f.adapter.createSession({ childId: 'child-current', parentTaskId: 'task-1',
    selection: f.selection(), trustedHost: { selection: f.hostSelection() }, ...current });
  assert.deepEqual(f.registry.list().map(entry => entry.workspaceClaim.targetMode).sort(),
    ['current-branch', 'isolated-worktree']);
  const firstTurn = await f.adapter.sendMessage({ childId: 'child-isolated', ...first, text: 'a' });
  const secondTurn = await f.adapter.sendMessage({ childId: 'child-current', ...second, text: 'b',
    verifyCurrentCheckout: current.verifyCurrentCheckout });
  assert.equal(firstTurn.turnComplete && secondTurn.turnComplete, true);
  assert.equal((await f.readSentinel('wt-two')).acpCwd, isolated.target);
  assert.equal((await f.readSentinel('checkout-two')).acpCwd, current.target);
  assert.equal((await f.adapter.cancel({ childId: 'child-isolated', ...first, jobId: firstTurn.nextJobId })).cancelled, true);
  assert.equal((await f.adapter.cancel({ childId: 'child-current', ...second, jobId: secondTurn.nextJobId })).cancelled, true);
  assert.deepEqual(f.registry.list(), []);
  assert.equal(f.confinedLaunches.length, 1);
});

test('trusted-host read-only target uses the selected project without an isolated writer', async t => {
  const f = await hostFixture(t);
  const projectRoot = await realpath(f.root);
  assert.ok(f.adapter.trustedHostTargetModes.includes('read-only'));
  const opened = await f.adapter.createSession({ childId: 'host-readonly', parentTaskId: 'task-1',
    targetMode: 'read-only', target: '/workspace', projectRoot, selection: f.selection(),
    trustedHost: { selection: f.hostSelection() } });
  assert.deepEqual(f.callbackCalls.at(-1).workspaceClaim, { targetMode: 'read-only', root: projectRoot });
  const result = await f.adapter.sendMessage({ childId: 'host-readonly', sessionId: opened.sessionId,
    jobId: opened.jobId, text: 'host access' });
  assert.equal(result.turnComplete, true);
  assert.equal((await f.readSentinel(path.basename(projectRoot))).acpCwd, projectRoot);
  assert.equal(existsSync(f.outside), true, 'trusted host is not a read-only sandbox');
  const cancelled = await f.adapter.cancel({ childId: 'host-readonly', sessionId: opened.sessionId,
    jobId: result.nextJobId });
  assert.equal(cancelled.reconciled, false, 'group cleanup does not prove host-wide effects');
});

test('a trusted-host launch refuses a mismatched, forged, revoked or unpinned request without any fallback', async t => {
  const f = await hostFixture(t);
  const input = await f.worktreeInput('wt-refused');
  const base = { childId: 'child-refused', parentTaskId: 'task-1', selection: f.selection(), ...input };
  const expectRefused = async (reason, overrides) => {
    await assert.rejects(f.adapter.createSession({ ...base, ...overrides }), error =>
      refusal(reason)(error) && (reason !== 'runtime-mismatch' || isBeforeTransportRefusal(error)));
    assert.equal(f.callbackCalls.length, 0, `${reason}: no host launch was attempted`);
    assert.equal(f.confinedLaunches.length, 1, `${reason}: no sandbox was substituted`);
    assert.deepEqual(f.registry.list(), []);
  };
  await expectRefused('selection-not-host-owned', { trustedHost: { selection: { snapshot: () => ({}),
    assertCurrent: () => true } } });
  await expectRefused('selection-not-host-owned', { trustedHost: {} });
  await expectRefused('selection-mismatch', { selection: f.selection('max'),
    trustedHost: { selection: f.hostSelection() } });
  await expectRefused('workspace-target-required', { targetMode: 'unsupported', target: '/workspace',
    worktree: undefined, trustedHost: { selection: f.hostSelection() } });
  const revoked = f.hostSelection();
  revoked.revoke('test');
  await expectRefused('selection-changed', { trustedHost: { selection: revoked } });
  const stale = f.hostSelection();
  f.grant.current = { ...f.grant.current, turnId: 'turn-2' };
  await expectRefused('selection-changed', { trustedHost: { selection: stale } });
  f.grant.current = { ...f.grant.current, turnId: 'turn-1' };
  const original = f.identity.descriptor;
  const approved = { runtimeDigest: original.runtimeDigest, agentConfig: f.selection() };
  assert.deepEqual(await f.adapter.verifyTrustedHostBinding(approved), { state: 'current' });
  f.identity.descriptor = mintTrustedHostRuntimeDescriptor({ ...original, args: [...original.args, '--other'] }).descriptor;
  assert.deepEqual(await f.adapter.verifyTrustedHostBinding(approved), { state: 'stale' });
  await expectRefused('runtime-mismatch', { trustedHost: { selection: f.hostSelection() } });
  const heldSelection = f.hostSelection();
  f.identity.descriptor = null; f.identity.held = true; f.identity.reason = 'held: session-cwd';
  assert.deepEqual(await f.adapter.verifyTrustedHostBinding(approved),
    { state: 'unavailable', reason: 'held: session-cwd' });
  await assert.rejects(f.adapter.createSession({ ...base, trustedHost: { selection: heldSelection } }),
    error => refusal('route-held')(error) && /session-cwd/u.test(error.message));
  assert.equal(f.callbackCalls.length, 0, 'a held route is never launched');
  assert.equal(f.confinedLaunches.length, 1);
  f.identity.descriptor = original; f.identity.held = false; f.identity.reason = null;
  f.identity.preflight = { ok: false, reason: 'no credential' };
  await expectRefused('credential-unavailable', { trustedHost: { selection: f.hostSelection() } });
  f.identity.preflight = { ok: true, reason: null };
  const changed = await f.checkoutInput('checkout-refused', { changedProof: true });
  await assert.rejects(f.adapter.createSession({ ...base, ...changed, selection: f.selection(),
    trustedHost: { selection: f.hostSelection() } }), /CURRENT_CHECKOUT_PROMPT_AUTHORIZATION_CHANGED/u);
  assert.equal(f.callbackCalls.length, 0, 'a changed checkout authorization refuses before any launch');
  const plain = await hostFixture(t, { withCallback: false });
  await assert.rejects(plain.adapter.createSession({ childId: 'child-plain', parentTaskId: 'task-1',
    selection: plain.selection(), trustedHost: { selection: plain.hostSelection() },
    ...(await plain.worktreeInput('wt-plain')) }), refusal('adapter-route-unavailable'));
  assert.equal(plain.confinedLaunches.length, 1);
});

test('a tampered retained runtime is refused by the launcher and never replaced by a sandbox', async t => {
  const f = await hostFixture(t);
  await appendFile(f.retained, 'tampered');
  const input = await f.worktreeInput('wt-tampered');
  await assert.rejects(f.adapter.createSession({ childId: 'child-tampered', parentTaskId: 'task-1',
    selection: f.selection(), trustedHost: { selection: f.hostSelection() }, ...input }),
  refusal('command-digest-mismatch'));
  assert.equal(f.callbackCalls.length, 1);
  assert.equal(f.launchResults[0].ok, false);
  assert.equal(f.confinedLaunches.length, 1, 'no confined process was started instead');
  assert.deepEqual(f.registry.list(), []);
  assert.equal((await f.adapter.shutdown()).confirmedEmpty, true);
});

test('an overlapping workspace is refused while a disjoint one is admitted, and cleanup releases the claim', async t => {
  const f = await hostFixture(t, { hold: true });
  const outer = await f.worktreeInput('wt-outer');
  const session = await f.adapter.createSession({ childId: 'child-outer', parentTaskId: 'task-1',
    selection: f.selection(), trustedHost: { selection: f.hostSelection() }, ...outer });
  const nested = await f.worktreeInput('wt-outer/nested');
  await assert.rejects(f.adapter.createSession({ childId: 'child-nested', parentTaskId: 'task-1',
    selection: f.selection(), trustedHost: { selection: f.hostSelection() }, ...nested }),
  error => error?.code === 'ACP_TRUSTED_HOST_CONCURRENCY_REFUSED' && isBeforeTransportRefusal(error) &&
    /holds an overlapping workspace reservation/u.test(error.message));
  assert.equal(f.launchResults.at(-1).reason, 'concurrency-refused');
  assert.equal(f.launchResults.at(-1).transport ?? null, null, 'no process was started');
  assert.equal(f.registry.list().length, 1, 'the refused session reserved nothing');
  const cancelled = await f.adapter.cancel({ childId: 'child-outer', ...session });
  assert.equal(cancelled.cancelled, true);
  assert.equal(cancelled.reconciled, false);
  assert.deepEqual(f.registry.list(), []);
});

test('cancelling a running host prompt confirms cleanup of the owned process group', async t => {
  const f = await hostFixture(t, { hold: true });
  const input = await f.worktreeInput('wt-cancel');
  const session = await f.adapter.createSession({ childId: 'child-cancel', parentTaskId: 'task-1',
    selection: f.selection(), trustedHost: { selection: f.hostSelection() }, ...input });
  const sending = f.adapter.sendMessage({ childId: 'child-cancel', ...session, text: 'wait' });
  sending.catch(() => {});
  await f.waitForSentinel('wt-cancel');
  const observed = await f.readSentinel('wt-cancel');
  assert.equal(alive(observed.pid), true);
  const cancelled = await f.adapter.cancel({ childId: 'child-cancel', ...session });
  assert.equal(cancelled.cancelled, true);
  assert.equal(cancelled.reconciled, false, 'host-wide scope is unproven');
  const turn = await sending;
  assert.equal(turn.sessionClosed, true, 'the owned process group is empty');
  assert.equal(turn.cleanupComplete, false);
  assert.equal(turn.hostCleanup.ownedProcessGroupEmpty, true);
  assert.equal(alive(observed.pid), false);
  assert.deepEqual(f.registry.list(), []);
  assert.equal((await f.adapter.shutdown()).confirmedEmpty, true);
});

test('revoking the selection stops new host prompts and cleanup stays confirmable', async t => {
  const f = await hostFixture(t);
  const input = await f.worktreeInput('wt-revoke');
  const selection = f.hostSelection();
  const session = await f.adapter.createSession({ childId: 'child-revoke', parentTaskId: 'task-1',
    selection: f.selection(), trustedHost: { selection }, ...input });
  assert.equal(f.registry.list().length, 1);
  selection.revoke('owner-revoked');
  // The core may report the refused send as a failed turn or as a rejection;
  // either way the prompt must not reach the process.
  const outcome = await f.adapter.sendMessage({ childId: 'child-revoke', ...session, text: 'after revoke' })
    .then(result => ({ result }), error => ({ error }));
  if (outcome.error) assert.match(outcome.error.message, /trusted-host|revoked/u);
  else assert.equal(outcome.result.turnComplete, false);
  assert.equal(existsSync(path.join(f.root, 'sentinel.wt-revoke')), false,
    'the revoked prompt never reached the process');
  assert.deepEqual(f.registry.list(), [], 'the failed turn released the session and its claim');
  assert.equal((await f.adapter.shutdown()).confirmedEmpty, true);
});

test('revoking the isolated target stops a DeepSeek host prompt before provider contact', async t => {
  const f = await hostFixture(t);
  const input = await f.worktreeInput('wt-scope-revoke');
  let current = true;
  const authority = { schema: 1, isCurrent: () => current };
  const session = await f.adapter.createSession({ childId: 'child-scope-revoke', parentTaskId: 'task-1',
    selection: f.selection(), trustedHost: { selection: f.hostSelection() }, ...input,
    writerScopeAuthority: authority });
  current = false;
  await assert.rejects(f.adapter.sendMessage({ childId: 'child-scope-revoke', ...session, text: 'after revoke' }),
    /ACP_WRITER_TARGET_AUTHORIZATION_CHANGED/);
  assert.equal(existsSync(path.join(f.root, 'sentinel.wt-scope-revoke')), false);
  assert.deepEqual(f.registry.list(), []);
});

test('a stale writer authority fails createSession before any host launch', async t => {
  const f = await hostFixture(t);
  const input = await f.worktreeInput('wt-stale-scope');
  const stale = { schema: 1, isCurrent: () => false };
  await assert.rejects(f.adapter.createSession({ childId: 'child-stale-scope', parentTaskId: 'task-1',
    selection: f.selection(), trustedHost: { selection: f.hostSelection() }, ...input,
    writerScopeAuthority: stale }), /ACP_WRITER_TARGET_AUTHORIZATION_CHANGED/);
  assert.equal(f.callbackCalls.length, 0, 'no host process was started for a stale target');
  assert.equal(f.confinedLaunches.length, 1);
  assert.deepEqual(f.registry.list(), []);
  assert.equal((await f.adapter.shutdown()).confirmedEmpty, true);
});

test('a failed host turn drains pending output before its owned group is reaped', async t => {
  const f = await hostFixture(t, { stopReason: 'max_tokens' });
  const input = await f.worktreeInput('wt-drain');
  let acknowledge, observed;
  const output = new Promise(resolve => { acknowledge = resolve; });
  const received = new Promise(resolve => { observed = resolve; });
  const session = await f.adapter.createSession({ childId: 'child-drain', parentTaskId: 'task-1',
    selection: f.selection(), trustedHost: { selection: f.hostSelection() },
    onOutputChunk: () => { observed(); return output; }, ...input });
  const pending = f.adapter.sendMessage({ childId: 'child-drain', ...session, text: 'first' });
  let settled = false;
  pending.then(() => { settled = true; }, () => { settled = true; });
  try {
    await received;
    await sleep(20);
    assert.equal(settled, false);
    assert.equal(f.registry.list()[0]?.state, 'running', 'the host process stays owned while output persistence is pending');
  } finally { acknowledge(); }
  const result = await pending;
  assert.equal(result.turnComplete, false);
  assert.equal(result.terminalSummary.completeness, 'INCOMPLETE');
  assert.equal(result.messages[0].text, 'host dispatch ok');
  assert.equal(result.cleanupComplete, false, 'an empty owned group is not a complete cleanup');
  assert.equal(result.reconciled, false);
  assert.equal(result.sessionClosed, true);
  assert.equal(result.hostCleanup.ownedProcessGroupEmpty, true);
  assert.equal(result.hostCleanup.completeHostScope, false, 'cleanup is reported only for the owned process group');
  assert.equal(result.hostCleanup.effectInventory, 'unproven');
  assert.deepEqual(f.registry.list(), []);
});

test('a post-launch input check failure releases the started host process', async t => {
  const f = await hostFixture(t);
  const input = await f.worktreeInput('wt-inputs');
  await assert.rejects(f.adapter.createSession({ childId: 'child-inputs', parentTaskId: 'task-1',
    selection: f.selection(), trustedHost: { selection: f.hostSelection() },
    preparedInputs: { manifest: { entries: [], inputsDigest: 'x' }, staged: [{ destination: 'a', sha256: 'b' }] },
    ...input }), error => refusal('prepared-inputs-changed')(error) && !isBeforeTransportRefusal(error));
  assert.equal(f.callbackCalls.length, 1, 'the launch had started');
  assert.equal('preparedInputs' in f.callbackCalls[0], false);
  assert.deepEqual(f.registry.list(), [], 'the failed start was released with confirmed cleanup');
  assert.equal(f.confinedLaunches.length, 1);
  assert.equal((await f.adapter.shutdown()).confirmedEmpty, true);
});

// The host's own capture: resolve the locator the adapter published and read
// the measurement that locator names.
const captureFromLocator = async locator => {
  if (!locator || typeof locator !== 'object') return null;
  const resolved = await resolveAgentUsageArtifact(locator);
  if (resolved === null) return null;
  return await readAgentUsageArtifact({ agentKind: locator.agentKind, artifactPath: resolved,
    sessionId: typeof locator.sessionId === 'string' ? locator.sessionId : null,
    root: locator.root, store: typeof locator.store === 'string' ? locator.store : null });
};

test('a trusted-host turn publishes the measurement of the harness session store it ran in', async t => {
  if (!existsSync('/usr/bin/zstd')) { t.skip('zstd is not installed'); return; }
  const f = await hostFixture(t, { sharedUsageHome: true, usageStore: true });
  const input = await f.worktreeInput('wt-usage');
  const session = await f.adapter.createSession({ childId: 'child-usage', parentTaskId: 'task-1',
    selection: f.selection(), trustedHost: { selection: f.hostSelection() }, ...input });
  const turn = await f.adapter.sendMessage({ childId: 'child-usage', ...session, text: 'measure me',
    captureUsageArtifact: captureFromLocator });
  assert.equal(turn.turnComplete, true);
  // The settled capture names the store the harness wrote for this child, so
  // the host reads this child's own turn and not the owner's other runs.
  assert.ok(turn.usageArtifact, 'the settled turn names its usage artifact');
  assert.ok(turn.usageCaptured, 'the settled turn publishes the measurement of that store');
  assert.equal(turn.usageCaptured.inputTokens, 11428, 'the measurement is this child\'s own turn');
  assert.equal(turn.usageCaptured.outputTokens, 598);
  assert.equal(turn.usageCaptured.speed.requestCount, 1, 'the harness step window carries a rate');
});

test('a trusted-host turn the provider refused still publishes the measurement it cost', async t => {
  if (!existsSync('/usr/bin/zstd')) { t.skip('zstd is not installed'); return; }
  const f = await hostFixture(t, { sharedUsageHome: true, usageStore: true, failPrompt: true });
  const input = await f.worktreeInput('wt-usage-refused');
  const session = await f.adapter.createSession({ childId: 'child-usage-refused', parentTaskId: 'task-1',
    selection: f.selection(), trustedHost: { selection: f.hostSelection() }, ...input });
  const turn = await f.adapter.sendMessage({ childId: 'child-usage-refused', ...session, text: 'refuse me',
    captureUsageArtifact: captureFromLocator });
  assert.equal(turn.turnComplete, false, 'the provider refused the turn');
  // The turn failed, but it failed after the provider consumed tokens, so the
  // cost of the turn is still published with it.
  assert.ok(turn.usageCaptured, 'the refused turn publishes the measurement it cost');
  assert.equal(turn.usageCaptured.inputTokens, 11428);
  assert.equal(turn.usageCaptured.outputTokens, 598);
});

test('a failed trusted-host turn still publishes the measurement it already cost', async t => {
  if (!existsSync('/usr/bin/zstd')) { t.skip('zstd is not installed'); return; }
  const f = await hostFixture(t, { sharedUsageHome: true, usageStore: true });
  const input = await f.worktreeInput('wt-usage-failed');
  const session = await f.adapter.createSession({ childId: 'child-usage-failed', parentTaskId: 'task-1',
    selection: f.selection(), trustedHost: { selection: f.hostSelection() }, ...input });
  // The host failed to persist the turn after the provider answered, so the
  // turn fails after it already consumed tokens.
  const failedWrite = () => {
    const failed = new Promise((_, reject) => setTimeout(() => reject(Error('local write failed')), 0));
    failed.catch(() => {});
    return failed;
  };
  await assert.rejects(f.adapter.sendMessage({ childId: 'child-usage-failed', ...session, text: 'fail me',
    onLocalWrite: failedWrite, captureUsageArtifact: captureFromLocator }), error => {
    assert.equal(error.message, 'local write failed');
    // A turn that failed after the provider consumed tokens still has a
    // split, so the failed turn publishes it with the error.
    assert.ok(error.usageArtifact, 'the failed turn names the store it measured');
    assert.ok(error.usageCaptured, 'the failed turn publishes the measurement it already cost');
    assert.equal(error.usageCaptured.inputTokens, 11428);
    assert.equal(error.usageCaptured.outputTokens, 598);
    return true;
  });
});

// ---------------------------------------------------------------------------
// One approval across later edits of the owner's web profile
// ---------------------------------------------------------------------------

const goProvider = (changes = {}) => ({ api: 'openai-completions', baseURL: 'https://models.example.test/v1',
  models: [{ id: 'deepseek-flash' }, { id: 'deepseek-v4-pro' }], ...changes });
const webProfile = (providers, rows = []) => [{ id: 'llm-pi-ai', config: { providers } }, ...rows];

// The real runtime, adapter and launcher over a synthetic offline dsh install.
async function approvalFixture(t, { teamwork = false } = {}) {
  const root = await privateRoot('ds-approval-');
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = path.join(root, 'home'), cliRoot = path.join(root, 'cli'), bin = path.join(cliRoot, 'lib');
  const profile = path.join(home, '.dsh/profiles/web/cordis.patch.yml');
  await mkdir(path.dirname(profile), { recursive: true, mode: 0o700 });
  await mkdir(bin, { recursive: true });
  await mkdir(path.join(cliRoot, 'node_modules/yaml'), { recursive: true });
  await writeFile(path.join(cliRoot, 'node_modules/yaml/package.json'), JSON.stringify({ name: 'yaml', main: 'index.js' }));
  await writeFile(path.join(cliRoot, 'node_modules/yaml/index.js'), 'exports.parse = text => JSON.parse(text);\n');
  await writeFile(path.join(cliRoot, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.0.0',
    dependencies: { yaml: '*' } }));
  const entry = path.join(bin, 'bin.js');
  const env = { DS_TEST_PROVIDER: 'opencode-go', DS_TEST_SENTINEL: path.join(root, 'sentinel'),
    DS_TEST_OUTSIDE: path.join(root, 'outside'), DS_TEST_USAGE_HOME: path.join(root, 'usage') };
  await writeFile(entry, `Object.assign(process.env, ${JSON.stringify(env)});\n${FAKE_DSH}`, { mode: 0o700 });
  await symlink(entry, path.join(bin, 'dsh'));
  const node = path.join(bin, 'node');
  await copyFile(await realpath(existsSync('/usr/bin/node') ? '/usr/bin/node' : process.execPath), node);
  await chmod(node, 0o755);
  const systemEnv = { PATH: `${bin}:/usr/bin:/bin` };
  try { await resolveDeepSeekSystemInstall(home, systemEnv); }
  catch (error) {
    if (!/^System executable not found: (?:bwrap|socat1?)$/u.test(error.message)) throw error;
    t.skip('requires system bubblewrap and socat');
    return null;
  }
  const writeProfile = async (value, space) => {
    const text = typeof value === 'string' ? value : JSON.stringify(value, null, space);
    await writeFile(profile, text, { mode: 0o600 });
    return text;
  };
  const approvedText = await writeProfile(webProfile({ 'opencode-go': goProvider(), other: goProvider() }));
  const real = createDeepSeekRuntime({ featureDir, coreDir, home, env: systemEnv });
  t.after(() => real.shutdown());
  const routes = createTrustedHostRoutes(), registry = createTrustedHostActiveRegistry();
  const routeId = teamwork ? 'deepseek-teamwork-trusted-host' : ROUTE_ID;
  const refresh = async () => {
    const live = await real.trustedHostRuntimeDescriptor({ fresh: true, teamwork });
    assert.equal(live.ok, true, live.reason);
    const registered = await registerTrustedHostRuntimeRoute({ routes, descriptor: live.descriptor, routeId,
      replaceExisting: true });
    assert.equal(registered.state, 'ready', registered.reason);
    return live.descriptor;
  };
  await refresh();
  const launches = [];
  const hooks = { onVerify: null };
  const runtime = { verifyRuntime: real.verifyRuntime, shutdown: real.shutdown,
    createConfinedTransport: confinedDiscovery([], { provider: 'opencode-go', providerConfigDigests: async () =>
      (await readDeepSeekProviderProfiles({ home, parse: text => JSON.parse(text)[0].config.providers })).providerDigests }),
    trustedHostRuntimeDescriptor: real.trustedHostRuntimeDescriptor, trustedHostPreflight: real.trustedHostPreflight,
    verifyApprovedTrustedHostLaunch: async input => {
      const result = await real.verifyApprovedTrustedHostLaunch(input);
      hooks.onVerify?.();
      return result;
    } };
  const adapter = await createDeepSeekAdapter({ featureDir, coreDir, runtime, createTrustedHostTransport: async options => {
    launches.push(options.childId);
    return await createTrustedHostTransportForSelection({ selection: options.trustedHost.selection, routes,
      sessionId: options.childId, StdioJsonRpcTransport, workspaceClaim: options.workspaceClaim,
      activeRegistry: registry, readyTimeoutMs: 10_000 });
  } });
  t.after(async () => { try { await adapter.shutdown(); } catch {} });
  const discover = async () => assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  await discover();
  const ready = await adapter.readinessCheck();
  assert.equal(ready.eligible, true, ready.reason);
  const modelId = ready.modelOptions.find(row => row.id.includes('deepseek-flash')).id;
  const mode = { deepSeekTeamwork: teamwork };
  const config = { kind: 'deepseek', modelId, effortId: 'high', ...mode };
  const bootId = (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim();
  const approve = () => {
    const made = createTrustedHostSelection({ currentGrant: () => ({ active: true, taskId: 'task-1', turnId: 'turn-1',
      ownerEpoch: 1, agentConfigs: [config] }), route: routes.get(routeId), agentConfig: config,
    osUid: process.getuid(), bootId });
    assert.equal(made.ok, true, made.reason);
    return made.selection;
  };
  const input = async (name, held) => {
    const dir = path.join(root, name);
    await mkdir(dir, { recursive: true });
    const now = await adapter.readinessCheck();
    return { childId: name, parentTaskId: 'task-1', trustedHost: { selection: held },
      selection: { modelId, effortId: 'high', catalogRevision: now.catalogRevision,
        runtimeRevision: now.runtimeRevision, ...mode },
      targetMode: 'isolated-worktree', target: dir, projectRoot: root, worktree: { lifecycleState: 'active', path: dir },
      writerScopeAuthority: { schema: 1, isCurrent: () => true } };
  };
  // Start one session, prompt it, close it, and report the profile it loaded.
  const run = async (name, held, { sessionId = null } = {}) => {
    const request = await input(name, held);
    const session = sessionId === null ? await adapter.createSession(request)
      : await adapter.resumeSession({ ...request, sessionId });
    const turn = await adapter.sendMessage({ childId: name, ...session, text: 'fixture' });
    assert.equal(turn.turnComplete, true);
    const { argv } = JSON.parse(await readFile(`${env.DS_TEST_SENTINEL}.${name}`, 'utf8'));
    assert.equal((await adapter.cancel({ childId: name, ...session, jobId: turn.nextJobId })).cancelled, true);
    return { sessionId: session.sessionId, snapshot: argv[argv.indexOf('--patch') + 1] };
  };
  const binding = held => adapter.verifyTrustedHostBinding({ runtimeDigest: held.snapshot().runtimeDigest, agentConfig: config });
  const refused = async (held, reason, detail) => {
    const before = launches.length;
    const request = await input('refused', held);
    const expected = error => error?.code === 'TRUSTED_HOST_REFUSED' && error.reason === reason &&
      (detail === undefined || error.message.includes(detail));
    await assert.rejects(adapter.createSession(request), expected);
    await assert.rejects(adapter.resumeSession({ ...request, sessionId: 'host-session' }), expected);
    assert.equal(launches.length, before, 'nothing was launched');
  };
  return { root, home, cliRoot, node, real, routes, routeId, refresh, discover, approve, run, binding, refused, hooks,
    launches, writeProfile, approvedText, storage: deepSeekTrustedHostPaths(home).root };
}

for (const teamwork of [false, true]) {
  test(`one approval serves a second batch and Resume after unrelated profile edits (teamwork ${teamwork})`, async t => {
    const f = await approvalFixture(t, { teamwork });
    if (f === null) return;
    const held = f.approve(), digest = held.snapshot().runtimeDigest;
    const names = batch => Array.from({ length: 8 }, (_, index) => `${batch}-${index}`);
    const first = [];
    for (const name of names('first')) first.push(await f.run(name, held));
    // The selected provider keeps every setting; its keys, the file's layout,
    // another provider and another row change.
    const { api, ...rest } = goProvider();
    await f.writeProfile(webProfile({ other: goProvider({ baseURL: 'https://moved.example.test/v1' }),
      'opencode-go': { ...rest, api } }, [{ id: 'ui', config: { theme: 'dark' } }]), 2);
    assert.deepEqual(await f.binding(held), { state: 'current' });
    // Refresh models binds new selections to the edited profile.
    const live = await f.refresh();
    await f.discover();
    assert.notEqual(live.runtimeDigest, digest);
    const second = await Promise.all(names('second').map(name => f.run(name, held)));
    const resumed = await f.run('resumed', held, { sessionId: first[0].sessionId });
    for (const { snapshot } of [...second, resumed]) assert.equal(snapshot, first[0].snapshot);
    assert.equal(await readFile(first[0].snapshot, 'utf8'), f.approvedText, 'the approved bytes were launched');
    assert.equal(held.snapshot().runtimeDigest, digest, 'the approval was not moved');
    assert.equal(f.launches.length, 17);
    const next = await f.run('next', f.approve());
    assert.notEqual(next.snapshot, first[0].snapshot, 'a new approval binds the edited profile');
  });
}

test('an approval ends when its selected provider changes, even after models are refreshed', async t => {
  const f = await approvalFixture(t);
  if (f === null) return;
  const held = f.approve();
  const stale = { state: 'stale', changedInput: 'provider-settings' };
  for (const providers of [
    { 'opencode-go': goProvider({ baseURL: 'https://moved.example.test/v1' }) },
    { 'opencode-go': goProvider({ headers: { 'x-fixture': 'changed' } }) },
    // dsh may act on a field this host does not interpret.
    { 'opencode-go': goProvider({ futureSetting: true }) },
  ]) {
    await f.writeProfile(webProfile({ ...providers, other: goProvider() }));
    assert.deepEqual(await f.binding(held), stale);
    await f.refresh();
    await f.discover();
    assert.deepEqual(await f.binding(held), stale);
    await f.refused(held, 'runtime-mismatch', 'provider-settings');
  }
  await f.writeProfile(webProfile({ other: goProvider() }));
  assert.deepEqual(await f.binding(held), stale, 'a removed provider withdraws the approval');
  await f.writeProfile('not a profile');
  assert.equal((await f.binding(held)).state, 'unavailable', 'an unreadable profile proves nothing');
  await f.writeProfile(f.approvedText);
  assert.deepEqual(await f.binding(held), { state: 'current' });
});

test('an approval ends when its saved profile, installation or Node changes, or it is revoked', async t => {
  const f = await approvalFixture(t);
  if (f === null) return;
  const held = f.approve();
  const { snapshot } = await f.run('approved', held);
  await f.writeProfile(webProfile({ 'opencode-go': goProvider() }));
  assert.deepEqual(await f.binding(held), { state: 'current' });

  // The owner withdraws the approval while its launch is being verified.
  const withdrawn = f.approve(), kept = f.approve();
  await f.refresh();
  f.hooks.onVerify = () => withdrawn.revoke('fixture');
  const before = f.launches.length;
  await f.refused(withdrawn, 'selection-changed');
  assert.equal(f.launches.length, before);
  f.hooks.onVerify = null;
  assert.deepEqual(await f.binding(kept), { state: 'current' }, 'another approval is unaffected');

  await chmod(snapshot, 0o600);
  await writeFile(snapshot, f.approvedText + ' ');
  await chmod(snapshot, 0o400);
  const tampered = { state: 'stale', changedInput: 'approved-snapshot' };
  assert.deepEqual(await f.binding(held), tampered);
  await f.refused(held, 'runtime-mismatch', 'approved-snapshot');
  await rm(snapshot);
  assert.deepEqual(await f.binding(held), tampered, 'a missing snapshot is never replaced by the live profile');
  await writeFile(snapshot, f.approvedText, { mode: 0o400 });
  assert.deepEqual(await f.binding(held), { state: 'current' });

  const dependency = path.join(f.cliRoot, 'node_modules/yaml/index.js'), original = await readFile(dependency);
  await appendFile(dependency, '// changed\n');
  assert.deepEqual(await f.binding(held), { state: 'stale', changedInput: 'installation' });
  await f.refused(held, 'runtime-mismatch', 'installation');
  await writeFile(dependency, original);
  assert.deepEqual(await f.binding(held), { state: 'current' });
  await appendFile(f.node, 'changed');
  assert.deepEqual(await f.binding(held), { state: 'stale', changedInput: 'node' });
});

test('remembered approvals stay bounded without deleting any saved profile, including another host\'s', async t => {
  const f = await approvalFixture(t);
  if (f === null) return;
  const used = f.approve(), unused = f.approve();
  const usedDigest = used.snapshot().runtimeDigest;
  // Written by another host sharing this home, long before this one started.
  const foreign = Array.from({ length: 40 }, (_, index) => {
    const text = JSON.stringify(webProfile({}, [{ id: 'other-host', config: { index } }]));
    return { text, file: path.join(f.storage, `web-profile-${createHash('sha256').update(text).digest('hex')}.yml`) };
  });
  for (const { file, text } of foreign) {
    await writeFile(file, text, { mode: 0o400 });
    await utimes(file, 1, 1);
  }
  const savedProfiles = async () => (await readdir(f.storage)).filter(name => name.startsWith('web-profile-'));
  const initial = await savedProfiles();
  const edit = index => f.writeProfile(webProfile({ 'opencode-go': goProvider() }, [{ id: 'ui', config: { index } }]));
  for (let index = 0; index < 34; index++) {
    await edit(index);
    assert.deepEqual(await f.binding(used), { state: 'current' }, `edit ${index}`);
  }
  assert.equal(unused.snapshot().runtimeDigest, usedDigest);
  for (let index = 100; index < 134; index++) {
    await edit(index);
    assert.equal((await f.real.trustedHostRuntimeDescriptor()).ok, true);
  }
  assert.deepEqual(await f.binding(used), { state: 'stale' });
  await f.refused(used, 'runtime-mismatch');
  const saved = await savedProfiles();
  assert.ok(initial.every(name => saved.includes(name)), 'no earlier saved profile was deleted');
  assert.equal(saved.length, initial.length + 68, 'every profile this host saved is still there');
  for (const { file, text } of foreign) assert.equal(await readFile(file, 'utf8'), text);
});

test('a custom provider neither profile configures is refused while the built-in provider is not', async t => {
  const f = await approvalFixture(t);
  if (f === null) return;
  const verify = (held, providerId) => f.real.verifyApprovedTrustedHostLaunch({
    runtimeDigest: held.snapshot().runtimeDigest, providerId });
  // The model catalog still offers the provider after both profiles lost it.
  await f.writeProfile(webProfile({ other: goProvider() }));
  await f.refresh();
  const held = f.approve();
  for (const rows of [[], [{ id: 'ui', config: { theme: 'dark' } }]]) {
    await f.writeProfile(webProfile({ other: goProvider() }, rows));
    assert.equal((await f.binding(held)).state, 'unavailable');
    await f.refused(held, 'runtime-mismatch', 'not configured');
    assert.deepEqual(await verify(held, 'other'), { state: 'current' });
    assert.deepEqual(await verify(held, 'deepseek-official'), { state: 'current' });
  }
  // An entry without a usable model configures nothing either.
  await f.writeProfile(webProfile({ other: goProvider(), 'opencode-go': { models: [] } }));
  await f.refresh();
  const unusable = f.approve();
  await f.writeProfile(webProfile({ other: goProvider(), 'opencode-go': { models: [] } }, [{ id: 'ui' }]));
  assert.equal((await f.binding(unusable)).state, 'unavailable');
});

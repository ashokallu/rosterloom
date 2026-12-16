// Provider-free coverage of the MiniMax Code trusted-full-host route.
// No provider, no credential and no installed CLI is contacted: the route is
// exercised with an in-memory ACP peer and, at the end, with a stand-in
// executable through the real shared launcher.
import assert from 'node:assert/strict';
import { beforeTransportRefusal, isBeforeTransportRefusal } from './host-catalog-lease.mjs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { readFileSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { createInMemoryTransportPair } from '../../scripts/acp/in-memory-transport.mjs';
import { ScriptedAgent } from '../../scripts/acp/lab/scripted-agent.mjs';
import { StdioJsonRpcTransport } from '../../scripts/acp/stdio-transport.mjs';
import {
  createMcodeAdapter, mcodeTrustedHostPermission, MCODE_TRUSTED_HOST_TARGET_MODES,
} from './host-mcode-adapter.mjs';
import {
  createMcodeTrustedHostDescriptor, mcodeTrustedHostArgs, mcodeTrustedHostClosureDigest,
  mcodeTrustedHostCredentialPath, mcodeTrustedHostDataDir, mcodeTrustedHostEnv,
  mcodeInstallPaths,
} from './host-mcode-runtime.mjs';
import { createTrustedHostRoutes, createTrustedHostSelection } from './host-trusted-host-access.mjs';
import {
  createTrustedHostTransportForSelection, registerTrustedHostRuntimeRoute,
} from './host-trusted-host-launch.mjs';

const featureDir = path.dirname(fileURLToPath(import.meta.url));
const coreDir = path.resolve(featureDir, '../../scripts/acp');
const PROJECT = realpathSync(path.resolve(featureDir, '../..'));
const revision = 'a'.repeat(64);
const MODEL = 'minimax/MiniMax-M3.1-Flash';
const WIRE_VALUE = 'm:minimax:MiniMax-M3.1-Flash:v:thinking';
const EFFORT = 'max';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');

async function tempHome(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'mcode-host-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  return home;
}

// The route identity the owner selection is bound to. It is minted from the
// same helper the production runtime uses, so a test cannot invent a route the
// real runtime would never produce.
function routeIdentity(home = '/owner') {
  const files = mcodeInstallPaths(home, '/system/node', '/system/mcode');
  const descriptor = createMcodeTrustedHostDescriptor({ files, home,
    nodeSha256: 'c'.repeat(64), treeSha256: 'b'.repeat(64) });
  assert.equal(descriptor.ok, true, descriptor.reason);
  return descriptor.descriptor;
}

function hostSelection({ modelId = MODEL, effortId = EFFORT, descriptor = routeIdentity() } = {}) {
  const routes = createTrustedHostRoutes();
  routes.register('mcode', { routeId: 'mcode-trusted-host', accessModes: ['trusted-full-host'],
    runtimeDigest: descriptor.runtimeDigest, runtimeDescriptor: descriptor, launchReady: true,
    launchReason: null });
  const created = createTrustedHostSelection({
    currentGrant: () => ({ active: true, taskId: 'task-1', turnId: 'turn-1', ownerEpoch: 1,
      agentConfigs: [{ kind: 'mcode', modelId, effortId }] }),
    route: routes.get('mcode-trusted-host'), agentConfig: { kind: 'mcode', modelId, effortId },
    osUid: process.getuid(), bootId: 'boot-1' });
  assert.equal(created.ok, true, created.reason);
  return created.selection;
}

function mcodePeer(pair, log = {}) {
  const values = { model: WIRE_VALUE, thinkingEffort: EFFORT };
  const options = () => Object.entries(values).map(([id, value]) => ({ id, name: id, type: 'select',
    currentValue: value, options: [{ value, name: value }] }));
  let held = null;
  new ScriptedAgent(pair.agent, { handlers: {
    initialize(frame, agent) { agent.sendResult(frame.id, { protocolVersion: 1,
      agentCapabilities: { sessionCapabilities: { close: {}, resume: {} } } }); },
    'session/new'(frame, agent) {
      log.sessionCwd = frame.params.cwd;
      agent.sendResult(frame.id, { sessionId: 'mcode-host-fixture', configOptions: options() });
    },
    'session/resume'(frame, agent) {
      log.sessionCwd = frame.params.cwd;
      agent.sendResult(frame.id, { configOptions: options() });
    },
    'session/set_config_option'(frame, agent) {
      values[frame.params.configId] = frame.params.value;
      agent.sendResult(frame.id, { configOptions: options() });
    },
    'session/prompt'(frame, agent) {
      log.prompts = (log.prompts ?? 0) + 1;
      if (log.holdPrompt) { held = frame; log.promptHeld?.(); return; }
      agent.sendNotification('session/update', { sessionId: 'mcode-host-fixture', update: {
        sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'host answer' } } });
      agent.sendResult(frame.id, { stopReason: 'end_turn' });
    },
    'session/cancel'(_frame, agent) {
      log.cancels = (log.cancels ?? 0) + 1;
      if (held) { agent.sendResult(held.id, { stopReason: 'cancelled' }); held = null; }
    },
    'session/close'(frame, agent) { agent.sendResult(frame.id, {}); },
  } });
}

// A launcher result in the shape createTrustedHostTransportForSelection returns.
function hostLaunchResult(pair, { cleanup, hostAccess } = {}) {
  pair.client.onLocalWrite = () => {};
  pair.client.reap = async () => cleanup ?? ({ status: 'CONFIRMED_EMPTY',
    trustedHost: { confirmed: true, scope: 'owned-process-group', completeHostScope: false } });
  return { ok: true, reason: null, transport: pair.client,
    hostAccess: hostAccess ?? { runHostCommands: true, readHost: true, writeHost: true, useHostNetwork: true } };
}

function harness({ descriptor = routeIdentity(), preflight = { ok: true }, host = true,
  hostFactory = null } = {}) {
  const calls = { confined: 0, host: [], descriptor: 0, preflight: 0, hostPeers: [] };
  const runtime = {
    verifyRuntime: async () => ({ eligible: true, runtimeIdentityVerified: true, sandboxConfigured: true,
      cliVersion: '0.7.6', runtimeDigest: 'b'.repeat(64), runtimeRevision: revision }),
    createConfinedTransport: async () => {
      calls.confined += 1;
      const pair = createInMemoryTransportPair();
      pair.client.onLocalWrite = () => {};
      pair.client.reap = async () => ({ status: 'CONFIRMED_EMPTY', runRootRemoved: true });
      mcodePeer(pair);
      return { transport: pair.client, confined: true, usageHome: '/host/mcode-usage-home',
        revokeBrokerRequests() {}, async beginPrompt(_jobId, beforeOpen) { await beforeOpen?.(); return {}; },
        endPrompt() {}, brokerSnapshot() { return {}; }, requestSpeed() { return null; } };
    },
    trustedHostRuntimeDescriptor: async () => { calls.descriptor += 1; return { ok: true, reason: null, descriptor }; },
    trustedHostPreflight: async () => { calls.preflight += 1; return preflight; },
    shutdown: async () => ({ confirmedEmpty: true }),
  };
  const createTrustedHostTransport = async options => {
    calls.host.push(options);
    if (hostFactory) return hostFactory(options, calls);
    const pair = createInMemoryTransportPair();
    const log = {}; calls.hostPeers.push(log);
    mcodePeer(pair, log);
    return hostLaunchResult(pair);
  };
  return { calls, runtime, descriptor,
    createTrustedHostTransport: host ? createTrustedHostTransport : null };
}

async function readyAdapter(t, options = {}) {
  const h = harness(options);
  const adapter = await createMcodeAdapter({ featureDir, coreDir, runtime: h.runtime,
    ...(h.createTrustedHostTransport ? { createTrustedHostTransport: h.createTrustedHostTransport } : {}) });
  t.after(() => adapter.shutdown());
  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  const ready = await adapter.readinessCheck();
  assert.equal(ready.eligible, true, ready.reason);
  const selection = { modelId: MODEL, effortId: EFFORT, catalogRevision: ready.catalogRevision,
    runtimeRevision: ready.runtimeRevision };
  return { ...h, adapter, ready, selection };
}

test('the trusted-host launch identity uses system inputs without a sandbox', () => {
  const home = '/owner', files = mcodeInstallPaths(home, '/system/node', '/system/mcode');
  const args = mcodeTrustedHostArgs(files);
  assert.deepEqual([...args], [`${files.cliRoot}/cli.js`, 'acp']);
  assert.ok(!args.some(arg => /bwrap|--unshare|--bind|sandbox|broker|socat/i.test(arg)));

  const env = mcodeTrustedHostEnv({ home, node: files.node });
  assert.equal(env.HOME, home);
  assert.equal(env.MINIMAX_DATA_DIR, `${home}/.minimax`);
  assert.equal(env.MAVIS_REGION, 'en');
  // No credential, no placeholder and no bridge address reaches the host
  // process: the CLI reads the owner's own store.
  assert.ok(!Object.keys(env).some(key => /API_?KEY|SECRET|PASSWORD|TOKEN|AUTH|CREDENTIAL/i.test(key)));
  assert.ok(!Object.values(env).some(value => /desktop-parent-broker|127\.0\.0\.1|localhost/i.test(value)));
  assert.throws(() => mcodeTrustedHostEnv({ home: 'relative' }), /MCODE_TRUSTED_HOST_ENV_INVALID/);
  assert.throws(() => mcodeTrustedHostEnv({ home, dataDir: 'relative/data' }), /MCODE_TRUSTED_HOST_ENV_INVALID/);
  assert.throws(() => mcodeTrustedHostArgs({ cliRoot: 'relative' }), /MCODE_TRUSTED_HOST_RUNTIME_INVALID/);

  assert.equal(mcodeTrustedHostDataDir(home), `${home}/.minimax`);
  assert.equal(mcodeTrustedHostCredentialPath(home),
    `${home}/.minimax/auth/prod/en/mcode-public/auth.json`);
});

test('the dependency closure binds the CLI tree, the Node and the CLI version', () => {
  const base = { treeSha256: 'b'.repeat(64), nodeSha256: 'c'.repeat(64) };
  const digest = mcodeTrustedHostClosureDigest(base);
  assert.match(digest, /^[a-f0-9]{64}$/u);
  assert.notEqual(digest, mcodeTrustedHostClosureDigest({ ...base, treeSha256: 'd'.repeat(64) }));
  assert.notEqual(digest, mcodeTrustedHostClosureDigest({ ...base, nodeSha256: 'd'.repeat(64) }));
  assert.notEqual(digest, mcodeTrustedHostClosureDigest({ ...base, cliVersion: '0.0.1' }));
  assert.throws(() => mcodeTrustedHostClosureDigest({ treeSha256: 'short' }), /MCODE_TRUSTED_HOST_CLOSURE_INVALID/);
});

test('the runtime descriptor names one executable, environment and closure', () => {
  const home = '/owner', files = mcodeInstallPaths(home, '/system/node', '/system/mcode');
  const minted = createMcodeTrustedHostDescriptor({ files, home, nodeSha256: 'c'.repeat(64),
    treeSha256: 'b'.repeat(64) });
  assert.equal(minted.ok, true, minted.reason);
  const descriptor = minted.descriptor;
  assert.equal(descriptor.agentKind, 'mcode');
  assert.equal(descriptor.command, files.node, 'the resolved system Node');
  assert.deepEqual([...descriptor.args], [`${files.cliRoot}/cli.js`, 'acp']);
  assert.equal(descriptor.cwdMode, 'workspace', 'the process starts in the granted workspace');
  assert.equal(descriptor.executableSha256, 'c'.repeat(64));
  assert.equal(descriptor.dependencyClosureDigest,
    mcodeTrustedHostClosureDigest({ treeSha256: 'b'.repeat(64), nodeSha256: 'c'.repeat(64) }));
  assert.equal(descriptor.runtimeBindingComplete, false);
  for (const changed of [{ treeSha256: 'd'.repeat(64) }, { nodeSha256: 'd'.repeat(64) }]) {
    const other = createMcodeTrustedHostDescriptor({ files, home, nodeSha256: 'c'.repeat(64),
      treeSha256: 'b'.repeat(64), ...changed });
    assert.equal(other.ok, true);
    assert.notEqual(other.descriptor.runtimeDigest, descriptor.runtimeDigest, JSON.stringify(Object.keys(changed)));
  }
  assert.equal(createMcodeTrustedHostDescriptor({ files: null, home }).ok, false);
  assert.equal(createMcodeTrustedHostDescriptor({ files, home: 'relative' }).ok, false);
  assert.equal(createMcodeTrustedHostDescriptor({ files, home, nodeSha256: 'short' }).ok, false);
});

test('an unprovable runtime holds the route and yields no descriptor', async t => {
  const home = await tempHome(t);
  const { createMcodeRuntime } = await import('./host-mcode-runtime.mjs');
  const runtime = createMcodeRuntime({ featureDir, coreDir, home });
  t.after(() => runtime.shutdown());
  const held = await runtime.trustedHostRuntimeDescriptor({ fresh: true });
  assert.equal(held.ok, false);
  assert.equal(held.descriptor, null);
  assert.equal(typeof held.reason, 'string');
  assert.ok(held.reason.length > 0);
  // The preflight refuses a missing credential instead of starting a host
  // process that could not authenticate.
  const preflight = await runtime.trustedHostPreflight();
  assert.equal(preflight.ok, false);
  assert.equal(preflight.verified, 'file-metadata-only');
});

test('the credential preflight accepts only a private canonical owner store', async t => {
  const home = await tempHome(t);
  const { createMcodeRuntime } = await import('./host-mcode-runtime.mjs');
  const runtime = createMcodeRuntime({ featureDir, coreDir, home });
  t.after(() => runtime.shutdown());
  const credential = mcodeTrustedHostCredentialPath(home);
  await fs.mkdir(path.dirname(credential), { recursive: true, mode: 0o700 });
  await fs.writeFile(credential, '{"schemaVersion":1}', { mode: 0o600 });
  const accepted = await runtime.trustedHostPreflight();
  assert.equal(accepted.ok, true, accepted.reason);
  assert.equal(accepted.verified, 'file-metadata-only');

  await fs.chmod(credential, 0o644);
  assert.equal((await runtime.trustedHostPreflight()).ok, false, 'a group or world readable credential is refused');
  await fs.chmod(credential, 0o600);
  await fs.rm(credential);
  await fs.symlink(path.join(home, 'elsewhere.json'), credential).catch(() => {});
  const refused = await runtime.trustedHostPreflight();
  assert.equal(refused.ok, false, 'a symlinked credential is refused');
});

test('the trusted-host permission answers only the exact live session once', () => {
  const job = { jobId: 'j', sessionId: 's', stopIntent: 'NONE' };
  const permission = { sessionId: 's', toolCall: { toolCallId: 'c' },
    options: [{ optionId: 'once', kind: 'allow_once' }, { optionId: 'never', kind: 'reject_once' }] };
  assert.equal(mcodeTrustedHostPermission(permission, job), 'once');
  assert.equal(mcodeTrustedHostPermission({ ...permission, sessionId: 'other' }, job), null);
  assert.equal(mcodeTrustedHostPermission(permission, { ...job, stopIntent: 'CANCEL' }), null);
  assert.equal(mcodeTrustedHostPermission(permission, { ...job, sessionId: 'other' }), null);
  assert.equal(mcodeTrustedHostPermission({ ...permission, toolCall: {} }, job), null);
  assert.equal(mcodeTrustedHostPermission({ ...permission, options: [] }, job), null);
  assert.equal(mcodeTrustedHostPermission({ ...permission, options: [permission.options[0], permission.options[0]] }, job), null);
  assert.equal(mcodeTrustedHostPermission(null, job), null);
});

test('the adapter advertises the host route only when the host injected a launcher', async t => {
  const ready = await readyAdapter(t);
  assert.equal(ready.adapter.trustedHost, true);
  assert.deepEqual([...ready.adapter.trustedHostTargetModes], ['read-only', 'isolated-worktree', 'current-branch']);
  assert.equal(MCODE_TRUSTED_HOST_TARGET_MODES, ready.adapter.trustedHostTargetModes);
  assert.throws(() => { ready.adapter.trustedHostTargetModes.push('anything'); }, TypeError);

  const withoutLauncher = await readyAdapter(t, { host: false });
  assert.equal(withoutLauncher.adapter.trustedHost, false);
  assert.deepEqual([...withoutLauncher.adapter.trustedHostTargetModes], []);
  await assert.rejects(createMcodeAdapter({ featureDir, coreDir, runtime: harness().runtime,
    createTrustedHostTransport: 'not a function' }), /trusted-host transport must be a function/);
});

test('a host session opens in the real project and never touches the confined route', async t => {
  const { adapter, ready, selection, calls } = await readyAdapter(t);
  const selection2 = hostSelection();
  const confinedBefore = calls.confined;
  const session = await adapter.createSession({ childId: 'host-1', targetMode: 'read-only', target: '/workspace',
    projectRoot: PROJECT, selection, trustedHost: { selection: selection2 } });
  assert.equal(session.accessMode, 'trusted-full-host');
  assert.equal(session.model, MODEL);
  assert.equal(session.observedEffortId, EFFORT);
  assert.equal(calls.confined, confinedBefore, 'no sandbox was started for the host request');
  assert.equal(calls.host.length, 1);
  assert.equal(calls.host[0].childId, 'host-1');
  assert.equal(calls.host[0].projectRoot, PROJECT);
  assert.deepEqual({ ...calls.host[0].workspaceClaim }, { targetMode: 'read-only', root: PROJECT });
  assert.equal(calls.host[0].modelId, MODEL);
  assert.equal(calls.host[0].effortId, EFFORT);
  assert.equal(calls.descriptor, 1, 'the pinned runtime identity is re-proven for the launch');
  assert.equal(calls.preflight, 1, 'the owner credential store is re-checked for the launch');
  assert.equal(calls.hostPeers[0].sessionCwd, PROJECT, 'ACP works in the real project, not /workspace');
  assert.equal(session.usageArtifact, undefined, 'a host session has no per-child usage home');

  const first = await adapter.sendMessage({ childId: 'host-1', ...session, text: 'inspect the host' });
  assert.equal(first.turnComplete, true);
  assert.equal(first.messages[0].text, 'host answer');
  assert.equal(first.usageCaptured, undefined, 'no sandbox home exists to read a usage artifact from');
  const second = await adapter.sendMessage({ childId: 'host-1', sessionId: session.sessionId,
    jobId: first.nextJobId, text: 'again' });
  assert.equal(second.turnComplete, true);
  assert.equal(calls.hostPeers[0].prompts, 2);
  const stopped = await adapter.cancel({ childId: 'host-1', sessionId: session.sessionId, jobId: second.nextJobId });
  assert.equal(stopped.cancelled, false, 'owned-group cleanup cannot prove all host descendants stopped');
  assert.equal(stopped.reconciled, false);
});

test('an ordinary request on the same adapter stays confined', async t => {
  const { adapter, ready, selection, calls } = await readyAdapter(t);
  const confinedBefore = calls.confined;
  const session = await adapter.createSession({ childId: 'plain-1', targetMode: 'read-only', target: '/workspace',
    selection });
  assert.equal(session.accessMode, undefined);
  assert.equal(calls.confined, confinedBefore + 1);
  assert.equal(calls.host.length, 0, 'host authority is never inferred from the adapter capability');
  assert.equal((await adapter.cancel({ childId: 'plain-1', sessionId: session.sessionId, jobId: session.jobId })).cancelled, true);
});

test('a missing host capability is a visible refusal, never a sandbox fallback', async t => {
  for (const options of [{ host: false }, { preflight: { ok: false, reason: 'no-credential' } }]) {
    const { adapter, ready, selection, calls } = await readyAdapter(t, options);
    const confinedBefore = calls.confined;
    await assert.rejects(adapter.createSession({ childId: 'held', targetMode: 'read-only', target: '/workspace',
      projectRoot: PROJECT, selection, trustedHost: { selection: hostSelection() } }),
      options.host === false ? /trusted-host launch is unavailable/ : /credential is unavailable/);
    assert.equal(calls.confined, confinedBefore);
    assert.equal(calls.host.length, 0);
  }
});

test('a selection that does not name this exact tuple never reaches the host launcher', async t => {
  const { adapter, ready, selection, calls } = await readyAdapter(t);
  const confinedBefore = calls.confined;
  const base = { childId: 'mismatch', targetMode: 'read-only', target: '/workspace', projectRoot: PROJECT,
    selection };
  const mismatches = [
    { trustedHost: { selection: hostSelection({ modelId: 'minimax/Other' }) } },
    { trustedHost: { selection: hostSelection({ effortId: 'low' }) } },
    { trustedHost: { selection: { fixture: 'not a host selection' } } },
  ];
  for (const patch of mismatches) {
    await assert.rejects(adapter.createSession({ ...base, ...patch }), /selection/i, JSON.stringify(Object.keys(patch)));
  }
  assert.equal(calls.host.length, 0, 'no refused request reached the host launcher');
  assert.equal(calls.confined, confinedBefore, 'and no sandbox was substituted');
});

test('a runtime identity that no longer matches the registered route is refused', async t => {
  // The descriptor is read from the runtime on every launch, so a runtime that
  // drifted after the route was registered cannot reuse that route identity.
  const stale = { ...routeIdentity(), runtimeDigest: 'f'.repeat(64) };
  const drifted = await readyAdapter(t, { descriptor: stale });
  await assert.rejects(drifted.adapter.createSession({ childId: 'drift', targetMode: 'read-only',
    target: '/workspace', projectRoot: PROJECT, selection: drifted.selection,
    trustedHost: { selection: hostSelection() } }), /runtime identity/);
  assert.equal(drifted.calls.host.length, 0, 'the drifted runtime never reached the host launcher');
});

test('a launch refused before any transport keeps its proof that nothing started', async t => {
  const startupError = beforeTransportRefusal(Error('fixture overlapping workspace reservation'));
  const { adapter, selection } = await readyAdapter(t, { hostFactory: async () => ({ ok: false,
    reason: 'concurrency-refused', plan: null, startupError }) });
  await assert.rejects(adapter.createSession({ childId: 'unstarted', targetMode: 'read-only', target: '/workspace',
    projectRoot: PROJECT, selection, trustedHost: { selection: hostSelection() } }),
  error => error === startupError && isBeforeTransportRefusal(error));
});

test('a launch that does not confirm host authority is reaped and refused', async t => {
  const reaped = [];
  const insufficient = [
    { name: 'confined', make: pair => ({ ...hostLaunchResult(pair), confined: true }) },
    { name: 'partial authority', make: pair => hostLaunchResult(pair, { hostAccess: { runHostCommands: true, readHost: true, writeHost: false } }) },
    { name: 'no authority', make: pair => ({ ...hostLaunchResult(pair), hostAccess: undefined }) },
    { name: 'not ok', make: pair => ({ ...hostLaunchResult(pair), ok: false, reason: 'process-identity-unavailable' }) },
  ];
  for (const { name, make } of insufficient) {
    const { adapter, ready, selection } = await readyAdapter(t, { hostFactory: async () => {
      const pair = createInMemoryTransportPair();
      const result = make(pair);
      const reap = pair.client.reap;
      pair.client.reap = async (...args) => { reaped.push(name); return reap(...args); };
      return result;
    } });
    await assert.rejects(adapter.createSession({ childId: 'x', targetMode: 'read-only', target: '/workspace',
      projectRoot: PROJECT, selection, trustedHost: { selection: hostSelection() } }),
      /trusted-host launch refused/, name);
    assert.ok(reaped.includes(name), `${name}: the started process was reaped`);
  }
});

test('host authority never changes the requested workspace target', async t => {
  const { adapter, ready, selection, calls } = await readyAdapter(t);
  const base = { childId: 'bad', targetMode: 'read-only', target: '/workspace', projectRoot: PROJECT,
    selection, trustedHost: { selection: hostSelection() } };
  for (const patch of [
    { targetMode: 'host-diagnostics' },
    { targetMode: 'read-only', projectRoot: 'relative/project' },
    { targetMode: 'read-only', projectRoot: '/fixture/../escape' },
    { targetMode: 'read-only', projectRoot: '/' },
    { selection: { ...selection, catalogRevision: 'stale' } },
    { selection: { ...selection, runtimeRevision: 'b'.repeat(64) } },
    { selection: { ...selection, modelId: 'minimax/Other' } },
  ]) {
    await assert.rejects(adapter.createSession({ ...base, ...patch }), /stale|unsupported/i, JSON.stringify(Object.keys(patch)));
  }
  assert.equal(calls.host.length, 0, 'no refused request reached the host launcher');
});

test('the granted workspace identity is re-checked before every turn', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mcode-host-ws-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'workspace');
  await fs.mkdir(workspace, { recursive: true });
  const { adapter, ready, selection, calls } = await readyAdapter(t);
  const session = await adapter.createSession({ childId: 'identity', targetMode: 'read-only', target: '/workspace',
    projectRoot: workspace, selection, trustedHost: { selection: hostSelection() } });
  const launch = calls.host[0];
  assert.equal(typeof launch.assertTargetCurrent, 'function');
  launch.assertTargetCurrent();
  const first = await adapter.sendMessage({ childId: 'identity', ...session, text: 'work' });
  assert.equal(first.turnComplete, true);
  // The granted directory is replaced by a different one at the same path.
  await fs.rename(workspace, `${workspace}-old`);
  await fs.mkdir(workspace, { recursive: true });
  assert.throws(() => launch.assertTargetCurrent(), /workspace target changed/);
  await assert.rejects(adapter.sendMessage({ childId: 'identity', sessionId: session.sessionId,
    jobId: first.nextJobId, text: 'after the workspace moved' }), /workspace target changed/);
  assert.equal(calls.hostPeers[0].prompts, 1, 'the changed workspace never received another turn');
});

test('host cleanup is reported as an owned process group, never as the whole host', async t => {
  const { adapter, ready, selection } = await readyAdapter(t);
  const session = await adapter.createSession({ childId: 'scope', targetMode: 'read-only', target: '/workspace',
    projectRoot: PROJECT, selection, trustedHost: { selection: hostSelection() } });
  const result = await adapter.cancel({ childId: 'scope', sessionId: session.sessionId, jobId: session.jobId });
  assert.equal(result.cancelled, false);
  assert.equal(result.reconciled, false, 'owned-group cleanup is not whole-host cleanup');
  assert.deepEqual({ ...result.hostCleanup }, { scope: 'owned-process-group', completeHostScope: false,
    descendantsOutsideScope: 'not-observed', ownedProcessGroupEmpty: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    const drained = await adapter.shutdown();
    assert.equal(drained.confirmedEmpty, false, 'later drains cannot widen owned-group cleanup');
    assert.ok(drained.unconfirmedChildIds.includes('scope'));
  }
  // A launcher that over-claims does not widen what the adapter reports.
  const over = await readyAdapter(t, { hostFactory: async () => {
    const pair = createInMemoryTransportPair(); mcodePeer(pair);
    return hostLaunchResult(pair, { cleanup: { status: 'CONFIRMED_EMPTY',
      trustedHost: { confirmed: true, scope: 'whole-host', completeHostScope: true } } });
  } });
  const claimed = await over.adapter.createSession({ childId: 'over', targetMode: 'read-only', target: '/workspace',
    projectRoot: PROJECT, selection: over.selection, trustedHost: { selection: hostSelection() } });
  const done = await over.adapter.sendMessage({ childId: 'over', ...claimed, text: 'x' });
  const stopped = await over.adapter.cancel({ childId: 'over', sessionId: claimed.sessionId, jobId: done.nextJobId });
  assert.equal(stopped.hostCleanup.completeHostScope, false);
  assert.equal(stopped.hostCleanup.scope, 'owned-process-group');
});

test('a cancelled host turn needs a confirmed owned-group cleanup', async t => {
  let unconfirmed = false;
  const log = {};
  const { adapter, ready, selection } = await readyAdapter(t, { hostFactory: async () => {
    const pair = createInMemoryTransportPair();
    log.holdPrompt = true; mcodePeer(pair, log);
    const result = hostLaunchResult(pair);
    pair.client.reap = async () => unconfirmed
      ? { status: 'UNPROVEN', trustedHost: { confirmed: false, reason: 'owned-group-not-empty' } }
      : { status: 'CONFIRMED_EMPTY', trustedHost: { confirmed: true, scope: 'owned-process-group', completeHostScope: false } };
    return result;
  } });
  const session = await adapter.createSession({ childId: 'cancel', targetMode: 'read-only', target: '/workspace',
    projectRoot: PROJECT, selection, trustedHost: { selection: hostSelection() } });
  const inPrompt = new Promise(resolve => { log.promptHeld = resolve; });
  const sending = adapter.sendMessage({ childId: 'cancel', ...session, text: 'long host work' });
  await inPrompt;
  unconfirmed = true;
  const cancelled = await adapter.cancel({ ...session, childId: 'cancel' });
  assert.equal(cancelled.cancelled, false, 'an unconfirmed cleanup is not reported as cancelled');
  assert.equal(cancelled.reconciled, false);
  assert.equal(log.cancels, 1);
  const result = await sending.catch(error => error);
  assert.equal(result?.cleanupComplete === true, false);
  unconfirmed = false;
  const shutdown = await adapter.shutdown();
  assert.equal(shutdown.confirmedEmpty, false, 'owned-group cleanup does not prove detached descendants stopped');
  assert.ok(shutdown.unconfirmedChildIds.includes('cancel'));
});

test('a host session resumes the prior session id without a new session/new', async t => {
  const { adapter, ready, selection, calls } = await readyAdapter(t);
  const first = await adapter.createSession({ childId: 'resume-source', targetMode: 'read-only',
    target: '/workspace', projectRoot: PROJECT, selection, trustedHost: { selection: hostSelection() } });
  const resumed = await adapter.resumeSession({ childId: 'resume-target', sessionId: first.sessionId,
    targetMode: 'read-only', target: '/workspace', projectRoot: PROJECT, selection,
    trustedHost: { selection: hostSelection() } });
  assert.equal(resumed.resumed, true);
  assert.equal(resumed.resumedFromSessionId, first.sessionId);
  assert.equal(resumed.accessMode, 'trusted-full-host');
  assert.equal(calls.host.length, 2, 'the resumed session is its own host launch');
  const result = await adapter.sendMessage({ childId: 'resume-target', ...resumed, text: 'follow-up' });
  assert.equal(result.turnComplete, true);
  assert.equal((await adapter.cancel({ childId: 'resume-target', ...resumed, jobId: result.nextJobId })).reconciled, false);
});

// ---- The real launcher, the real stdio transport and the real dispatcher ----

const fakeMcodeCli = String.raw`
const fs = require('node:fs');
const readline = require('node:readline');
const send = value => process.stdout.write(JSON.stringify(value) + '\n');
const model = 'm:minimax:MiniMax-M3.1-Flash:v:thinking';
const state = { model, thinkingEffort: 'max' };
const options = () => Object.entries(state).map(([id, value]) => ({ id, name: id, type: 'select',
  currentValue: value, options: [{ value, name: value }] }));
let sessionCwd = null;
readline.createInterface({ input: process.stdin }).on('line', line => {
  const frame = JSON.parse(line);
  if (frame.method === 'initialize') send({ jsonrpc: '2.0', id: frame.id, result: { protocolVersion: 1,
    agentCapabilities: { sessionCapabilities: { close: {}, resume: {} } } } });
  else if (frame.method === 'session/new') {
    sessionCwd = frame.params.cwd;
    send({ jsonrpc: '2.0', id: frame.id, result: { sessionId: 'mcode-host-e2e', configOptions: options() } });
  } else if (frame.method === 'session/resume') {
    sessionCwd = frame.params.cwd;
    send({ jsonrpc: '2.0', id: frame.id, result: { configOptions: options() } });
  } else if (frame.method === 'session/set_config_option') {
    state[frame.params.configId] = frame.params.value;
    send({ jsonrpc: '2.0', id: frame.id, result: { configOptions: options() } });
  } else if (frame.method === 'session/prompt') {
    fs.writeFileSync(require('node:path').join(process.env.HOME, 'sentinel.json'), JSON.stringify({ uid: process.getuid(),
      cwd: process.cwd(), argv: process.argv.slice(2), sessionCwd, home: process.env.HOME,
      dataDir: process.env.MINIMAX_DATA_DIR, region: process.env.MAVIS_REGION, pid: process.pid,
      ppid: process.ppid, pgrp: Number(fs.readFileSync('/proc/self/stat', 'utf8').split(') ')[1].split(' ')[2]) }));
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'mcode-host-e2e', update: {
      sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'mcode host dispatch ok' } } } });
    send({ jsonrpc: '2.0', id: frame.id, result: { stopReason: 'end_turn' } });
  } else if (frame.method === 'session/close') send({ jsonrpc: '2.0', id: frame.id, result: {} });
});
process.stdin.on('end', () => process.exit(0));
`;

test('a selected Mcode host dispatch runs the pinned launch shape as the desktop user', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mcode-host-e2e-'));
  const home = path.join(root, 'home'), project = path.join(root, 'project');
  await fs.mkdir(home, { recursive: true, mode: 0o700 });
  await fs.mkdir(project);
  execFileSync('git', ['init', '-q', project]);
  const cliRoot = path.join(root, 'cli');
  await fs.mkdir(cliRoot, { recursive: true });
  await fs.writeFile(path.join(cliRoot, 'cli.js'), fakeMcodeCli);
  const sentinel = path.join(home, 'sentinel.json');
  let adapter = null;
  t.after(async () => {
    try { await adapter?.shutdown(); } catch {}
    await fs.rm(root, { recursive: true, force: true });
  });

  // The real Node stands in for the pinned one; its digest is computed, not
  // assumed, so the descriptor is held when the executable cannot be proven.
  const node = path.join(root, 'node');
  await fs.copyFile(realpathSync(process.execPath), node);
  await fs.chmod(node, 0o755);
  const descriptor = createMcodeTrustedHostDescriptor({ files: { cliRoot, node }, home,
    nodeSha256: sha(readFileSync(node)), treeSha256: sha(await fs.readFile(path.join(cliRoot, 'cli.js'))) });
  assert.equal(descriptor.ok, true, descriptor.reason);

  // Registration is the production path. It holds, rather than substitutes,
  // when the stand-in Node cannot be proven a trusted retained executable.
  const routes = createTrustedHostRoutes();
  const registered = await registerTrustedHostRuntimeRoute({ routes, descriptor: descriptor.descriptor });
  if (!registered.ok) {
    t.skip(`the test Node cannot be a trusted retained executable here: ${registered.reason}`);
    return;
  }
  assert.equal(registered.route.routeId, 'mcode-trusted-host');
  assert.equal(routes.support('mcode').state, 'ready');
  assert.equal(routes.get('mcode-trusted-host').runtimeDigest, descriptor.descriptor.runtimeDigest);

  let hostLaunches = 0;
  const runtime = {
    verifyRuntime: async () => ({ eligible: true, runtimeIdentityVerified: true, sandboxConfigured: true,
      cliVersion: '0.7.6', runtimeDigest: 'b'.repeat(64), runtimeRevision: revision }),
    createConfinedTransport: async () => {
      const pair = createInMemoryTransportPair();
      pair.client.onLocalWrite = () => {};
      pair.client.reap = async () => ({ status: 'CONFIRMED_EMPTY', runRootRemoved: true });
      mcodePeer(pair);
      return { transport: pair.client, confined: true, revokeBrokerRequests() {},
        async beginPrompt(_jobId, beforeOpen) { await beforeOpen?.(); return {}; }, endPrompt() {},
        brokerSnapshot() { return {}; } };
    },
    trustedHostRuntimeDescriptor: async () => ({ ok: true, reason: null, descriptor: descriptor.descriptor }),
    trustedHostPreflight: async () => ({ ok: true, reason: null, verified: 'file-metadata-only' }),
    shutdown: async () => ({ confirmedEmpty: true }),
  };
  adapter = await createMcodeAdapter({ featureDir, coreDir, runtime,
    createTrustedHostTransport: async ({ trustedHost: host, childId, workspaceClaim, assertTargetCurrent }) => {
      hostLaunches += 1;
      return createTrustedHostTransportForSelection({ selection: host?.selection, routes,
        sessionId: childId, StdioJsonRpcTransport, readyTimeoutMs: 5_000,
        workspaceClaim, assertSelectionCurrent: assertTargetCurrent ?? null });
    } });
  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  const ready = await adapter.readinessCheck();
  assert.equal(ready.eligible, true, ready.reason);

  const selection = hostSelection({ descriptor: descriptor.descriptor });
  const session = await adapter.createSession({ childId: 'e2e', targetMode: 'read-only', target: '/workspace',
    projectRoot: project, selection: { modelId: MODEL, effortId: EFFORT, catalogRevision: ready.catalogRevision,
      runtimeRevision: ready.runtimeRevision }, trustedHost: { selection } });
  assert.equal(session.accessMode, 'trusted-full-host');
  const result = await adapter.sendMessage({ childId: 'e2e', ...session, text: 'return provider-free host evidence' });
  assert.equal(result.turnComplete, true, result.terminalSummary?.reason);
  assert.equal(result.messages[0].text, 'mcode host dispatch ok');
  assert.equal(hostLaunches, 1);

  const seen = JSON.parse(await fs.readFile(sentinel, 'utf8'));
  assert.equal(seen.uid, process.getuid(), 'the agent runs as the desktop user, not root and not a sandbox uid');
  assert.equal(seen.home, home, 'the CLI runs with the owner home, so it finds the owner login');
  assert.equal(seen.dataDir, path.join(home, '.minimax'), 'the CLI reads the owner credential store');
  assert.equal(seen.region, 'en');
  assert.equal(seen.sessionCwd, project, 'the ACP session works in the host project path');
  assert.equal(seen.cwd, project, 'the process starts in the granted workspace');
  assert.deepEqual(seen.argv, ['acp'], 'the pinned ACP entry point, with no sandbox wrapper arguments');
  assert.equal(seen.pgrp, seen.pid, 'the agent leads its own process group for owned-group cleanup');
  assert.notEqual(seen.ppid, 1);

  const refused = await createTrustedHostTransportForSelection({ selection: null, routes,
    sessionId: 'unselected', StdioJsonRpcTransport });
  assert.equal(refused.ok, false);
  assert.equal(refused.reason, 'no-selection');
  assert.equal(hostLaunches, 1);

  const cancelled = await adapter.cancel({ childId: 'e2e', sessionId: session.sessionId, jobId: result.nextJobId });
  assert.equal(cancelled.cancelled, false, 'a stopped owned group does not prove complete host cleanup');
  assert.equal(cancelled.reconciled, false);
});

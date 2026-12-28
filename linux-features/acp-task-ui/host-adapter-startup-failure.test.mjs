// Startup-failure cleanup for trusted assignment channels (Terra #31/#32).
// Pi/MiMo/Vibe declared assignment handles inside `try` but referenced them
// in `catch` (a ReferenceError that masked the original failure and leaked
// the socket); DeepSeek/Mcode reaped the transport on initialize failure
// without closing the already-created assignment socket. These provider-free
// tests drive the production entry points to failures before and after the
// socket exists and assert the original error survives and the socket is gone.
import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createInMemoryTransportPair } from '../../scripts/acp/in-memory-transport.mjs';
import { ScriptedAgent } from '../../scripts/acp/lab/scripted-agent.mjs';
import { rpcError } from '../../scripts/acp/protocol-v1.mjs';
import { createPiMultiReadOnlyAdapter } from './host-pi-adapter.mjs';
import { createMcodeAdapter } from './host-mcode-adapter.mjs';
import { createVibeAdapter } from './host-vibe-adapter.mjs';
import { createDeepSeekAdapter } from './host-deepseek-adapter.mjs';
import { createMimoAdapter } from './host-mimo-adapter.mjs';
import { createPiApiKeyReadOnlyAdapter } from './host-pi-api-key-adapter.mjs';
import { piProductionOutputTokens } from './host-pi-api-key-runtime.mjs';
import { MIMO_MODELS } from './host-mimo-test-fixture.mjs';
import { MIMO_CLI_VERSION } from './host-mimo-contract.mjs';
import { createTrustedHostRoutes, createTrustedHostSelection } from './host-trusted-host-access.mjs';
import { createMcodeTrustedHostDescriptor, mcodeInstallPaths } from './host-mcode-runtime.mjs';
import { createVibeTrustedRuntime } from './host-vibe-trusted.mjs';
import { newRecorder, confinedRuntime, installFixture, grantFor } from './host-vibe-trusted.fixture.mjs';
import { VIBE_FIXTURE_EFFORTS } from './host-vibe-effort.fixture.mjs';
import { resolveAssignmentStateRoot } from './host-assignment-trusted.mjs';

const featureDir = path.dirname(fileURLToPath(import.meta.url));
const sourceCoreDir = path.resolve(featureDir, '../../scripts/acp');
let coreDir, stagedFixture;
// These tests exercise assignment startup, not the packaged Node binary. A
// minimal staged-app fixture makes that setup independent of HOME and mise;
// the in-memory ACP peer never executes the fixture's placeholder executable.
test.before(async () => {
  stagedFixture = await fs.mkdtemp(path.join(os.tmpdir(), 'acp-startup-fixture-'));
  coreDir = path.join(stagedFixture, '.codex-linux/features/acp-task-ui/acp');
  const nodeDir = path.join(stagedFixture, 'resources/cua_node/bin');
  await fs.mkdir(coreDir, { recursive: true });
  await fs.mkdir(nodeDir, { recursive: true });
  for (const name of ['core.mjs', 'project-tools.mjs'])
    await fs.symlink(path.join(sourceCoreDir, name), path.join(coreDir, name));
  await fs.writeFile(path.join(nodeDir, 'node'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const arch = process.arch;
  assert.ok(arch === 'x64' || arch === 'arm64');
  await fs.writeFile(path.join(stagedFixture, 'resources/cua_node/manifest.json'), JSON.stringify({
    platform: 'linux', arch, node_path: 'bin/node', node_binary_version: arch === 'x64' ? '24.18.0' : '24.22.1',
  }));
});
test.after(async () => { if (stagedFixture) await fs.rm(stagedFixture, { recursive: true, force: true }); });
// The Pi adapters resolve the core under `<featureDir>/acp/`, so they take
// the scripts root; the other adapters take the acp directory directly.
const piFeatureDir = path.resolve(featureDir, '../../scripts');

function socksIn(stateRoot) {
  if (!existsSync(stateRoot)) return [];
  return readdirSync(stateRoot).filter((f) => f.endsWith('.sock'));
}

async function withStateHome(t, fn) {
  const stateHome = await fs.mkdtemp(path.join(os.tmpdir(), 'acp-assign-state-'));
  t.after(() => fs.rm(stateHome, { recursive: true, force: true }));
  // Only the socket lives under this private short directory. State and test
  // output remain under the caller's disk-backed TMPDIR.
  const runtime = await fs.mkdtemp('/tmp/acp-assign-run-');
  t.after(() => fs.rm(runtime, { recursive: true, force: true }));
  const prev = process.env.XDG_STATE_HOME;
  const prevRuntime = process.env.XDG_RUNTIME_DIR;
  process.env.XDG_STATE_HOME = stateHome;
  process.env.XDG_RUNTIME_DIR = runtime;
  const stateRoot = path.join(stateHome, 'codex-desktop', 'acp-assignment');
  const runtimeRoot = path.join(runtime, 'codex-acp-assignment');
  try {
    return await fn(stateRoot, runtimeRoot);
  } finally {
    if (prev === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = prev;
    if (prevRuntime === undefined) delete process.env.XDG_RUNTIME_DIR;
    else process.env.XDG_RUNTIME_DIR = prevRuntime;
  }
}

function assignmentSockets(stateRoot, runtimeRoot) {
  return [stateRoot, runtimeRoot].flatMap((root) =>
    socksIn(root).map((name) => path.join(root, name)));
}

function piRoute({ containment, failInitialize = false, counters = null } = {}) {
  const providerId = 'xai';
  const role = { roleId: 'pi-104-xai-readonly-contributor', authority: 'api.x.ai:443',
    modelId: 'xai/grok-4.7', effortId: 'xhigh', revision: 'b'.repeat(64) };
  const efforts = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].map((id) => ({ id, label: id }));
  const offered = [{ id: role.modelId, label: role.modelId, effortOptions: efforts }];
  const proof = { eligible: true, providerId, roleId: role.roleId, adapterVersion: '0.0.34',
    cliVersion: '1.0.4', runtimeIdentityVerified: true, confinementVerified: true,
    providerEgressVerified: true, runtimeRevision: role.revision };
  const admission = { roleId: role.roleId, admitted: true, runtimeRevision: role.revision,
    modelIds: [role.modelId], effortIds: [role.effortId], connectAuthority: role.authority,
    admittedBy: 'fixture', evidence: 'fixture' };
  return { providerId, runtimeRevision: role.revision, admission, runtime: {
    prerequisite: { providerId, roleId: role.roleId },
    verifyRuntime: async () => proof,
    probeModelOptions: async () => ({ providerId, modelOptions: offered,
      acpConfigEchoVerified: true, cleanupComplete: true,
      providerEgress: { connectAuthority: role.authority, acceptedConnections: 0,
        rejectedAuthorities: 0, closed: true, socketRemoved: true },
      modelDiscovery: { source: 'acp-session-config', observedAt: new Date().toISOString() },
      runtimeRevision: role.revision }),
    createConfinedInstance: async ({ targetMode }) => {
      counters?.created.push(providerId);
      const pair = createInMemoryTransportPair();
      const current = { model: role.modelId, thought_level: role.effortId };
      const selections = () => [
        { id: 'model', name: 'Model', type: 'select', currentValue: current.model,
          options: offered.map(({ id, label }) => ({ value: id, name: label })) },
        { id: 'thought_level', name: 'Thought level', type: 'select', currentValue: current.thought_level,
          options: efforts.map(({ id, label }) => ({ value: id, name: label })) },
      ];
      new ScriptedAgent(pair.agent, { handlers: {
        initialize(frame, agent) {
          if (failInitialize) agent.sendRaw(rpcError(frame.id, -32000, 'INIT_BOOM'));
          else agent.sendResult(frame.id, { protocolVersion: 1,
            agentCapabilities: { sessionCapabilities: { close: {} } } });
        },
        'session/new'(frame, scripted) {
          scripted.sendResult(frame.id, { sessionId: providerId + '-session', configOptions: selections() });
        },
        'session/set_config_option'(frame, scripted) {
          current[frame.params.configId] = frame.params.value;
          scripted.sendResult(frame.id, { configOptions: selections() });
        },
        'session/close'(frame, scripted) { scripted.sendResult(frame.id, {}); },
      } });
      return { transport: pair.client,
        attestContainment: async () => containment ?? ({
          workspace: targetMode === 'read-only' ? 'empty-readonly' : 'isolated-worktree',
          repositoryMounted: targetMode !== 'read-only',
          tools: targetMode === 'read-only' ? 'denied' : 'project-write',
          directNetwork: 'unavailable' }),
        cleanup: async () => {
          counters?.cleaned.push(providerId);
          return { status: 'CONFIRMED_EMPTY', runRootRemoved: true, credentialRemoved: true,
            providerEgress: { closed: true, socketRemoved: true } };
        },
      };
    },
    shutdown: async () => ({ confirmedEmpty: true, remainingOwnedInstances: 0 }),
  } };
}

test('Pi containment failure before assignment preserves the original error', async () => {
  const counters = { created: [], cleaned: [] };
  const route = piRoute({ containment: { workspace: 'BROKEN', repositoryMounted: true,
    tools: 'project-write', directNetwork: 'unavailable' }, counters });
  const adapter = await createPiMultiReadOnlyAdapter({ featureDir: piFeatureDir, routes: [route] });
  try {
    await adapter.discoverModelOptions();
    const ready = await adapter.readinessCheck();
    await assert.rejects(
      adapter.createSession({ childId: 'pi-fail-before', targetMode: 'read-only',
        target: '/workspace',
        selection: { modelId: 'xai/grok-4.7', effortId: 'xhigh',
          runtimeRevision: ready.runtimeRevision, catalogRevision: ready.catalogRevision } }),
      /containment changed before session creation/);
    assert.deepEqual(counters.created, ['xai']);
    assert.deepEqual(counters.cleaned, ['xai'],
      'the unbound instance must be cleaned up when startup fails');
  } finally {
    await adapter.shutdown();
  }
});

test('Pi initialize failure after setup preserves the original error', async () => {
  const counters = { created: [], cleaned: [] };
  const route = piRoute({ failInitialize: true, counters });
  const adapter = await createPiMultiReadOnlyAdapter({ featureDir: piFeatureDir, routes: [route] });
  try {
    await adapter.discoverModelOptions();
    const ready = await adapter.readinessCheck();
    await assert.rejects(
      adapter.createSession({ childId: 'pi-fail-init', targetMode: 'read-only',
        target: '/workspace',
        selection: { modelId: 'xai/grok-4.7', effortId: 'xhigh',
          runtimeRevision: ready.runtimeRevision, catalogRevision: ready.catalogRevision } }),
      /INIT_BOOM/);
    assert.deepEqual(counters.cleaned, ['xai']);
  } finally {
    await adapter.shutdown();
  }
});

// --- Mcode trusted initialize failure: the socket created before core must
// be retired (Terra #32). The failure happens inside connect(), before
// session/new, so the socket is observed via the isolated state root.
function mcodeIdentity() {
  const files = mcodeInstallPaths('/owner', '/system/node', '/system/mcode');
  const made = createMcodeTrustedHostDescriptor({ files, home: '/owner',
    nodeSha256: 'c'.repeat(64), treeSha256: 'b'.repeat(64) });
  assert.equal(made.ok, true, made.reason);
  return made.descriptor;
}
function mcodeHostSelection() {
  const routes = createTrustedHostRoutes();
  const id = mcodeIdentity();
  routes.register('mcode', { routeId: 'mcode-trusted-host',
    accessModes: ['trusted-full-host'], runtimeDigest: id.runtimeDigest,
    runtimeDescriptor: id, launchReady: true, launchReason: null });
  const created = createTrustedHostSelection({
    currentGrant: () => ({ active: true, taskId: 'task-1', turnId: 'turn-1', ownerEpoch: 1,
      agentConfigs: [{ kind: 'mcode', modelId: 'minimax/MiniMax-M3.1-Flash', effortId: 'max' }] }),
    route: routes.get('mcode-trusted-host'),
    agentConfig: { kind: 'mcode', modelId: 'minimax/MiniMax-M3.1-Flash', effortId: 'max' },
    osUid: process.getuid(), bootId: 'boot-1' });
  assert.equal(created.ok, true, created.reason);
  return created.selection;
}

for (const failCore of [false, true]) test(failCore
  ? 'Mcode core construction failure closes the assignment socket'
  : 'Mcode initialize failure closes the assignment socket', async t => {
  await withStateHome(t, async (stateRoot, runtimeRoot) => {
    const revision = 'a'.repeat(64);
    const MODEL = 'minimax/MiniMax-M3.1-Flash';
    const WIRE = 'm:minimax:MiniMax-M3.1-Flash:v:thinking';
    const EFFORT = 'max';
    const descriptor = mcodeIdentity();
    const mkOptions = () => [
      { id: 'model', name: 'model', type: 'select', currentValue: WIRE,
        options: [{ value: WIRE, name: WIRE }] },
      { id: 'thinkingEffort', name: 'thinkingEffort', type: 'select', currentValue: EFFORT,
        options: [{ value: EFFORT, name: EFFORT }] },
    ];
    const confined = () => {
      const pair = createInMemoryTransportPair();
      pair.client.onLocalWrite = () => {};
      pair.client.reap = async () => ({ status: 'CONFIRMED_EMPTY', runRootRemoved: true });
      const values = { model: WIRE, thinkingEffort: EFFORT };
      new ScriptedAgent(pair.agent, { handlers: {
        initialize(frame, agent) {
          agent.sendResult(frame.id, { protocolVersion: 1,
            agentCapabilities: { sessionCapabilities: { close: {}, resume: {} } } });
        },
        'session/new'(frame, agent) {
          agent.sendResult(frame.id, { sessionId: 'disc', configOptions: mkOptions() });
        },
        'session/set_config_option'(frame, agent) {
          values[frame.params.configId] = frame.params.value;
          agent.sendResult(frame.id, { configOptions: mkOptions() });
        },
        'session/close'(frame, agent) { agent.sendResult(frame.id, {}); },
      } });
      return { transport: pair.client, confined: true,
        revokeBrokerRequests() {}, beginPrompt: async () => null, endPrompt() {},
        brokerSnapshot: () => ({}), requestSpeed: () => null };
    };
    const runtime = {
      verifyRuntime: async () => ({ eligible: true, runtimeIdentityVerified: true,
        sandboxConfigured: true, cliVersion: '0.7.6', runtimeDigest: 'b'.repeat(64),
        runtimeRevision: revision }),
      createConfinedTransport: async () => confined(),
      trustedHostRuntimeDescriptor: async () => ({ ok: true, reason: null, descriptor }),
      trustedHostPreflight: async () => ({ ok: true }),
      shutdown: async () => ({ confirmedEmpty: true }),
    };
    let socketsAtInitialize = [], trustedReaps = 0;
    const createTrustedHostTransport = async () => {
      const pair = createInMemoryTransportPair();
      pair.client.onLocalWrite = () => {};
      pair.client.reap = async () => {
        trustedReaps++;
        return { status: 'CONFIRMED_EMPTY',
          trustedHost: { confirmed: true, scope: 'owned-process-group', completeHostScope: false } };
      };
      if (failCore) pair.client.onMessage = () => {
        socketsAtInitialize = assignmentSockets(stateRoot, runtimeRoot);
        throw Error('CORE_SETUP_BOOM');
      };
      new ScriptedAgent(pair.agent, { handlers: {
        initialize(frame, agent) {
          socketsAtInitialize = assignmentSockets(stateRoot, runtimeRoot);
          agent.sendRaw(rpcError(frame.id, -32000, 'INIT_BOOM'));
        },
        'session/new'(frame, agent) {
          agent.sendResult(frame.id, { sessionId: 'h', configOptions: mkOptions() });
        },
      } });
      return { ok: true, reason: null, transport: pair.client,
        hostAccess: { runHostCommands: true, readHost: true, writeHost: true, useHostNetwork: true } };
    };
    const adapter = await createMcodeAdapter({ featureDir, coreDir, runtime, createTrustedHostTransport });
    try {
      assert.equal((await adapter.discoverModelOptions()).refreshed, true);
      const ready = await adapter.readinessCheck();
      assert.equal(ready.eligible, true, ready.reason);
      const before = assignmentSockets(stateRoot, runtimeRoot);
      const originalCreateServer = net.createServer;
      net.createServer = () => { throw Error('ASSIGNMENT_START_BOOM'); };
      try {
        await assert.rejects(adapter.createSession({ childId: 'mcode-start-fail',
          targetMode: 'read-only', target: '/workspace', projectRoot: process.cwd(),
          selection: { modelId: MODEL, effortId: EFFORT,
            catalogRevision: ready.catalogRevision, runtimeRevision: ready.runtimeRevision },
          trustedHost: { selection: mcodeHostSelection() },
          assignment: { binding: { profile: stateRoot, parentTask: 'p',
            childId: 'mcode-start-fail', assignmentId: 'd'.repeat(32), assignmentRevision: 1,
            jobGeneration: 1, summary: 's' } } }), /ASSIGNMENT_START_BOOM/);
      } finally {
        net.createServer = originalCreateServer;
      }
      assert.equal(trustedReaps, 1, 'assignment startup failure reaps the launched transport');
      assert.deepEqual(assignmentSockets(stateRoot, runtimeRoot), before);
      await assert.rejects(adapter.createSession({ childId: 'mcode-fail',
        targetMode: 'read-only', target: '/workspace', projectRoot: process.cwd(),
        selection: { modelId: MODEL, effortId: EFFORT,
          catalogRevision: ready.catalogRevision, runtimeRevision: ready.runtimeRevision },
        trustedHost: { selection: mcodeHostSelection() },
        assignment: { binding: { profile: stateRoot, parentTask: 'p',
          childId: 'mcode-fail', assignmentId: 'c'.repeat(32), assignmentRevision: 1,
          jobGeneration: 1, summary: 's' } } }), failCore ? /CORE_SETUP_BOOM/ : /INIT_BOOM/);
      assert.equal(socketsAtInitialize.length, 1, 'assignment socket existed when initialization failed');
      assert.equal(trustedReaps, 2, 'initialization failure also reaps its transport');
      assert.deepEqual(assignmentSockets(stateRoot, runtimeRoot), before,
        'initialize failure must unlink the assignment socket');
    } finally {
      await adapter.shutdown();
    }
  });
});

test('Vibe initialize failure closes the assignment socket', async t => {
  await withStateHome(t, async (stateRoot, runtimeRoot) => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'vibe-fail-'));
    t.after(() => fs.rm(home, { recursive: true, force: true }));
    const layout = await installFixture(home);
    const recorder = newRecorder();
    let socketsAtInitialize = [];
    function failingPeer() {
      const pair = createInMemoryTransportPair();
      const sessionId = 'vibe-fail-session';
      let mode = 'ask', model = 'mistral-large-4', thinking = 'high';
      const config = () => [
        { id: 'mode', name: 'Mode', type: 'select', currentValue: mode,
          options: ['ask', 'accept-edits'].map((value) => ({ value, name: value })) },
        { id: 'model', name: 'Model', type: 'select', currentValue: model,
          options: ['mistral-large-4'].map((value) => ({ value, name: value })) },
        { id: 'thinking', name: 'Thinking', type: 'select', currentValue: thinking,
          options: ['high'].map((value) => ({ value, name: value })) },
      ];
      pair.agent.onMessage((frame) => {
        if (frame.method === 'initialize') {
          socketsAtInitialize = assignmentSockets(stateRoot, runtimeRoot);
          pair.agent.send(rpcError(frame.id, -32000, 'INIT_BOOM'));
        }
        else if (frame.method === 'session/new') {
          pair.agent.send({ jsonrpc: '2.0', id: frame.id, result: { sessionId, configOptions: config() } });
        } else if (frame.method === 'session/set_config_option') {
          pair.agent.send({ jsonrpc: '2.0', id: frame.id, result: { configOptions: config() } });
        } else if (frame.method === 'session/close') {
          pair.agent.send({ jsonrpc: '2.0', id: frame.id, result: {} });
        } else if (frame.method === '_identity/read') {
          pair.agent.send({ jsonrpc: '2.0', id: frame.id, result: { id: 'synthetic-trusted-account' } });
        } else if (frame.method === '_account/read') {
          pair.agent.send({ jsonrpc: '2.0', id: frame.id, result: { status: 'ready', plan: { kind: 'api', name: 'synthetic-plan' } } });
        }
      });
      const client = pair.client;
      client.onLocalWrite = () => {};
      client.reap = async () => { client.close(); return { status: 'CONFIRMED_EMPTY', remainingMembers: 0 }; };
      return client;
    }
    const inspect = async () => ({ root: layout.tool, entry: layout.entry, interpreter: layout.interpreter,
      pythonRoot: layout.python, siteDirectories: [path.join(layout.tool, 'lib', 'site-packages')],
      version: '3.1.1', nativeArchitecture: 'linux-amd64' });
    const { CREDENTIAL_SOURCE, CREDENTIAL_BINDING } = await import('./host-vibe-trusted.fixture.mjs');
    const trustedRuntime = createVibeTrustedRuntime({ home, env: {}, coreDir, inspect,
      probeEffort: async () => VIBE_FIXTURE_EFFORTS,
      readCredential: async () => Object.freeze({ source: CREDENTIAL_SOURCE, credentialBindingDigest: CREDENTIAL_BINDING }),
      createTrustedHostTransport: async ({ trustedHost }) => {
        const granted = trustedHost?.selection?.snapshot?.();
        if (granted?.accessMode !== 'trusted-full-host') return { ok: false, reason: 'VIBE_TRUSTED_SELECTION_MISSING' };
        return { ok: true, transport: failingPeer(),
          hostAccess: { runHostCommands: true, readHost: true, writeHost: true } };
      } });
    const confined = confinedRuntime({ recorder });
    const adapter = await createVibeAdapter({ featureDir, coreDir, runtime: confined.runtime, trustedRuntime });
    try {
      const project = path.join(home, 'project');
      await fs.mkdir(project, { recursive: true });
      const descriptor = (await trustedRuntime.trustedHostRuntimeDescriptor({ fresh: true })).descriptor;
      const trustedHost = grantFor({ descriptor });
      assert.equal((await adapter.discoverModelOptions()).refreshed, true);
      const ready = await adapter.readinessCheck();
      const selection = { modelId: 'mistral-large-4', effortId: 'high',
        catalogRevision: ready.catalogRevision, runtimeRevision: ready.runtimeRevision };
      const before = assignmentSockets(stateRoot, runtimeRoot);
      await assert.rejects(adapter.createSession({ childId: 'vibe-fail', parentTaskId: 'task',
        projectRoot: project, targetMode: 'read-only', target: '/workspace', selection,
        trustedHost, assignment: { binding: { profile: home, parentTask: 'task',
          childId: 'vibe-fail', assignmentId: 'c'.repeat(32), assignmentRevision: 1,
          jobGeneration: 1, summary: 's' } } }), /INIT_BOOM/);
      assert.equal(socketsAtInitialize.length, 1, 'assignment socket existed when initialization failed');
      assert.deepEqual(assignmentSockets(stateRoot, runtimeRoot), before,
        'initialize failure must unlink the assignment socket');
    } finally {
      await adapter.shutdown({ deadlineMs: 5_000 });
    }
  });
});

for (const failCore of [false, true]) test(failCore
  ? 'DeepSeek core construction failure closes the assignment socket'
  : 'DeepSeek initialize failure closes the assignment socket', async t => {
  await withStateHome(t, async (stateRoot, runtimeRoot) => {
    const revision = 'a'.repeat(64);
    const runtimeDigest = 'b'.repeat(64);
    const agentConfig = Object.freeze({ kind: 'deepseek', modelId: 'deepseek-flash', effortId: 'high' });
    const bootId = (await fs.readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim();
    const routes = createTrustedHostRoutes();
    routes.register('deepseek', { routeId: 'deepseek-trusted-host',
      accessModes: ['trusted-full-host'], runtimeDigest,
      runtimeDescriptor: { runtimeDigest }, launchReady: true, launchReason: null });
    const hostSelectionMade = createTrustedHostSelection({ currentGrant: () => ({
      active: true, taskId: 'task-1', turnId: 'turn-1', ownerEpoch: 1, agentConfigs: [agentConfig] }),
      route: routes.get('deepseek-trusted-host'), agentConfig, osUid: process.getuid(), bootId });
    assert.equal(hostSelectionMade.ok, true, hostSelectionMade.reason);
    const wire = (id) => JSON.stringify(['deepseek-official', id]);
    const discoveryOptions = (model, effort) => [
      { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: model,
        options: ['deepseek-flash', 'deepseek-v4-pro'].map((id) => ({ value: wire(id), name: id })) },
      { id: 'reasoning_effort', name: 'Effort', category: 'thought_level', type: 'select', currentValue: effort,
        options: ['off', 'low', 'high', 'max'].map((value) => ({ value, name: value })) },
    ];
    const confinedDiscovery = () => {
      const pair = createInMemoryTransportPair();
      let model = wire('deepseek-flash'), effort = 'high';
      pair.agent.onMessage((frame) => {
        if (frame.method === 'initialize') {
          pair.agent.send({ jsonrpc: '2.0', id: frame.id, result: { protocolVersion: 1,
            authMethods: [], agentCapabilities: { sessionCapabilities: { close: {}, resume: {} } } } });
        } else if (frame.method === 'session/new') {
          pair.agent.send({ jsonrpc: '2.0', id: frame.id, result: { sessionId: 'disc', configOptions: discoveryOptions(model, effort) } });
        } else if (frame.method === 'session/set_config_option') {
          if (frame.params.configId === 'model') model = frame.params.value; else effort = frame.params.value;
          pair.agent.send({ jsonrpc: '2.0', id: frame.id, result: { configOptions: discoveryOptions(model, effort) } });
        } else if (frame.method === 'session/close') {
          pair.agent.send({ jsonrpc: '2.0', id: frame.id, result: {} });
        }
      });
      pair.client.reap = async () => { pair.client.close(); return { status: 'CONFIRMED_EMPTY', runRootRemoved: true }; };
      return { confined: true, transport: pair.client, brokerSnapshot: () => ({}),
        beginPrompt: async () => null, endPrompt: async () => {}, revokeBrokerRequests: () => {} };
    };
    const runtime = {
      verifyRuntime: async () => ({ eligible: true, prerequisitesVerified: true, runtimeIdentityVerified: true,
        sandboxConfigured: true, cliVersion: '0.2.2-rc.2', runtimeDigest, runtimeRevision: revision, reason: null }),
      createConfinedTransport: async () => confinedDiscovery(),
      trustedHostRuntimeDescriptor: async () => ({ ok: true, reason: null, descriptor: { runtimeDigest }, runtimeRevision: revision }),
      trustedHostPreflight: async () => ({ ok: true, reason: null }),
      shutdown: async () => ({ confirmedEmpty: true }),
    };
    let socketsAtInitialize = [], trustedReaps = 0;
    const createTrustedHostTransport = async () => {
      const pair = createInMemoryTransportPair();
      pair.client.onLocalWrite = () => {};
      pair.client.reap = async () => {
        trustedReaps++;
        return { status: 'CONFIRMED_EMPTY',
          trustedHost: { confirmed: true, scope: 'owned-process-group', completeHostScope: false } };
      };
      if (failCore) pair.client.onMessage = () => {
        socketsAtInitialize = assignmentSockets(stateRoot, runtimeRoot);
        throw Error('CORE_SETUP_BOOM');
      };
      let model = wire('deepseek-flash'), effort = 'high';
      pair.agent.onMessage((frame) => {
        if (frame.method === 'initialize') {
          socketsAtInitialize = assignmentSockets(stateRoot, runtimeRoot);
          pair.agent.send(rpcError(frame.id, -32000, 'INIT_BOOM'));
        }
        else if (frame.method === 'session/new') {
          pair.agent.send({ jsonrpc: '2.0', id: frame.id, result: { sessionId: 'h', configOptions: discoveryOptions(model, effort) } });
        } else if (frame.method === 'session/set_config_option') {
          if (frame.params.configId === 'model') model = frame.params.value; else effort = frame.params.value;
          pair.agent.send({ jsonrpc: '2.0', id: frame.id, result: { configOptions: discoveryOptions(model, effort) } });
        } else if (frame.method === 'session/close') {
          pair.agent.send({ jsonrpc: '2.0', id: frame.id, result: {} });
        }
      });
      return { ok: true, reason: null, transport: pair.client,
        hostAccess: { runHostCommands: true, readHost: true, writeHost: true } };
    };
    const adapter = await createDeepSeekAdapter({ featureDir, coreDir, runtime, createTrustedHostTransport });
    try {
      assert.equal((await adapter.discoverModelOptions()).refreshed, true);
      const ready = await adapter.readinessCheck();
      assert.equal(ready.eligible, true, ready.reason);
      const workRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ds-wt-'));
      t.after(() => fs.rm(workRoot, { recursive: true, force: true }));
      const before = assignmentSockets(stateRoot, runtimeRoot);
      await assert.rejects(adapter.createSession({ childId: 'ds-fail', parentTaskId: 'task-1',
        targetMode: 'isolated-worktree', target: workRoot, projectRoot: workRoot,
        worktree: { lifecycleState: 'active', path: workRoot },
        selection: { modelId: 'deepseek-flash', effortId: 'high',
          catalogRevision: ready.catalogRevision, runtimeRevision: ready.runtimeRevision },
        trustedHost: { selection: hostSelectionMade.selection },
        writerScopeAuthority: { schema: 1, isCurrent: () => true },
        assignment: { binding: { profile: stateRoot, parentTask: 'p',
          childId: 'ds-fail', assignmentId: 'c'.repeat(32), assignmentRevision: 1,
          jobGeneration: 1, summary: 's' } } }), failCore ? /CORE_SETUP_BOOM/ : /INIT_BOOM/);
      assert.equal(socketsAtInitialize.length, 1, 'assignment socket existed when initialization failed');
      assert.equal(trustedReaps, 1, 'startup failure reaps the launched transport');
      assert.deepEqual(assignmentSockets(stateRoot, runtimeRoot), before,
        'initialize failure must unlink the assignment socket');
    } finally {
      await adapter.shutdown();
    }
  });
});

test('MiMo selection failure before assignment preserves the original error', async () => {
  const revision = 'a'.repeat(64);
  const modelEfforts = ['high'];
  const runtime = {
    verifyRuntime: async () => ({ eligible: true, cliVersion: MIMO_CLI_VERSION,
      runtimeRevision: revision,
      admission: { readOnlyRole: { roleId: 'mimo-native-readonly-contributor',
        admittedBy: 'fixture', evidence: 'synthetic' } } }),
    createConfinedTransport: async () => {
      const pair = createInMemoryTransportPair();
      let model = MIMO_MODELS[0] + '/high', mode = 'build';
      const config = () => [
        { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: model,
          options: MIMO_MODELS.flatMap((id) => modelEfforts.map((effort) => ({ value: id + '/' + effort, name: id }))) },
        { id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: mode,
          options: ['build', 'plan'].map((value) => ({ value, name: value })) },
      ];
      pair.agent.onMessage((frame) => {
        if (frame.method === 'initialize') {
          pair.agent.send({ jsonrpc: '2.0', id: frame.id, result: { protocolVersion: 1,
            authMethods: [], agentCapabilities: { sessionCapabilities: { close: {}, resume: {} } } } });
        } else if (frame.method === 'session/new') {
          pair.agent.send({ jsonrpc: '2.0', id: frame.id, result: { sessionId: 'mimo-s', configOptions: config() } });
        } else if (frame.method === 'session/set_config_option') {
          if (frame.params.configId === 'model') model = frame.params.value;
          else mode = frame.params.value;
          pair.agent.send({ jsonrpc: '2.0', id: frame.id, result: { configOptions: config() } });
        } else if (frame.method === 'session/close') {
          pair.agent.send({ jsonrpc: '2.0', id: frame.id, result: {} });
        }
      });
      pair.client.reap = async () => { pair.client.close(); return { status: 'CONFIRMED_EMPTY', runRootRemoved: true }; };
      return { transport: pair.client, confined: true,
        runtimeRevision: (await runtime.verifyRuntime()).runtimeRevision, attestExecution: async () => {},
        beginPrompt() {}, endPrompt() {}, stopNewBrokerRequests() {}, revokeBrokerRequests() {} };
    },
    shutdown: async () => ({ confirmedEmpty: true }),
  };
  const adapter = await createMimoAdapter({ featureDir, coreDir, runtime });
  try {
    assert.equal((await adapter.discoverModelOptions()).refreshed, true);
    const ready = await adapter.readinessCheck();
    assert.equal(ready.eligible, true, ready.reason);
    // Stale catalog revision fails inside openSession's try, before the
    // assignment handles exist. Before the hoist this surfaced as a
    // ReferenceError instead of the selection error.
    await assert.rejects(adapter.createSession({ childId: 'mimo-stale',
      targetMode: 'read-only', target: '/workspace',
      selection: { modelId: MIMO_MODELS[0], effortId: 'high',
        catalogRevision: 'f'.repeat(64), runtimeRevision: ready.runtimeRevision } }),
      /MIMO_EXACT_READ_SELECTION_REQUIRED/);
  } finally {
    await adapter.shutdown();
  }
});

test('Pi API-key containment failure before assignment preserves the original error', async t => {
  const revision = 'a'.repeat(64);
  const providerId = 'deepseek';
  const modelId = 'deepseek/deepseek-flash';
  const effortId = 'off';
  const maxOutputTokens = piProductionOutputTokens(providerId);
  const featureDir2 = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-api-key-fail-'));
  t.after(() => fs.rm(featureDir2, { recursive: true, force: true }));
  await fs.mkdir(path.join(featureDir2, 'acp'));
  await fs.writeFile(path.join(featureDir2, 'acp', 'core.mjs'), `
    export function appendSessionUpdate(list, row) { list.push(row); }
    export class AcpControlCore {
      constructor() {}
      async initialize() {}
      async createSession() { return { jobId: 'job-0', sessionId: 'session-0',
        configSelections: [{ id: 'model', type: 'select', currentValue: null,
          options: [{ value: '${modelId}' }] }, { id: 'thought_level', type: 'select', currentValue: null,
          options: [{ value: '${effortId}' }] }] }; }
      async setConfigOption(_j, id, value) { return { jobId: 'job-0', sessionId: 'session-0', configSelections: [] }; }
      shutdown() {}
    }
  `);
  const roleId = 'pi-104-deepseek-api-key-readonly-contributor';
  const authority = 'api.deepseek.com:443';
  const modelOptions = [{ id: modelId, label: modelId,
    effortOptions: [{ id: effortId, label: effortId }] }];
  let cleaned = false;
  const adapter = await createPiApiKeyReadOnlyAdapter({ featureDir: featureDir2, providerId,
    verifyRuntime: async () => ({ eligible: true, providerId, roleId, adapterVersion: '0.0.34',
      cliVersion: '1.0.4', runtimeIdentityVerified: true, confinementVerified: true,
      providerEgressVerified: true, runtimeRevision: revision }),
    probeModelOptions: async () => ({ providerId, modelOptions,
      acpConfigEchoVerified: true, cleanupComplete: true,
      providerEgress: { connectAuthority: authority, acceptedConnections: 0,
        rejectedAuthorities: 0, closed: true, socketRemoved: true },
      modelDiscovery: { source: 'acp-session-config', observedAt: new Date().toISOString() },
      runtimeRevision: revision }),
    createConfinedInstance: async () => ({ transport: { onLocalWrite() {} },
      selectionCatalog: { maxOutputTokens },
      attestContainment: async () => ({ workspace: 'BROKEN', repositoryMounted: false,
        tools: 'denied', directNetwork: 'unavailable', maxOutputTokens }),
      cleanup: async () => { cleaned = true;
        return { status: 'CONFIRMED_EMPTY', runRootRemoved: true, credentialRemoved: true,
          providerEgress: { closed: true, socketRemoved: true } }; } }),
    shutdownRuntime: async () => ({ confirmedEmpty: true, remainingOwnedInstances: 0 }),
    runtimeRevision: revision, ownerHome: os.tmpdir() });
  try {
    assert.equal((await adapter.discoverModelOptions()).refreshed, true);
    const ready = await adapter.readinessCheck();
    assert.equal(ready.eligible, true, ready.reason);
    await assert.rejects(adapter.createSession({ childId: 'pi-api-fail',
      targetMode: 'read-only', target: '/workspace',
      selection: { modelId, effortId, runtimeRevision: ready.runtimeRevision,
        catalogRevision: ready.catalogRevision } }),
      /containment changed before session creation/);
    assert.equal(cleaned, true, 'the unbound instance must be cleaned up');
  } finally {
    await adapter.shutdown();
  }
});

test('Mcode failure after job attachment closes the assignment socket', async t => {
  await withStateHome(t, async (stateRoot) => {
    const revision = 'a'.repeat(64);
    const MODEL = 'minimax/MiniMax-M3.1-Flash';
    const WIRE = 'm:minimax:MiniMax-M3.1-Flash:v:thinking';
    const EFFORT = 'max';
    const descriptor = mcodeIdentity();
    const peerLog = {};
    const mkOptions = () => [
      { id: 'model', name: 'model', type: 'select', currentValue: WIRE,
        options: [{ value: WIRE, name: WIRE }] },
      { id: 'thinkingEffort', name: 'thinkingEffort', type: 'select', currentValue: EFFORT,
        options: [{ value: EFFORT, name: EFFORT }] },
    ];
    const runtime = {
      verifyRuntime: async () => ({ eligible: true, runtimeIdentityVerified: true,
        sandboxConfigured: true, cliVersion: '0.7.6', runtimeDigest: 'b'.repeat(64),
        runtimeRevision: revision }),
      createConfinedTransport: async () => {
        const pair = createInMemoryTransportPair();
        pair.client.onLocalWrite = () => {};
        pair.client.reap = async () => ({ status: 'CONFIRMED_EMPTY', runRootRemoved: true });
        new ScriptedAgent(pair.agent, { handlers: {
          initialize(frame, agent) {
            agent.sendResult(frame.id, { protocolVersion: 1,
              agentCapabilities: { sessionCapabilities: { close: {}, resume: {} } } });
          },
          'session/new'(frame, agent) {
            agent.sendResult(frame.id, { sessionId: 'disc', configOptions: mkOptions() });
          },
          'session/set_config_option'(frame, agent) {
            agent.sendResult(frame.id, { configOptions: mkOptions() });
          },
          'session/close'(frame, agent) { agent.sendResult(frame.id, {}); },
        } });
        return { transport: pair.client, confined: true,
          revokeBrokerRequests() {}, beginPrompt: async () => null, endPrompt() {},
          brokerSnapshot: () => ({}), requestSpeed: () => null };
      },
      trustedHostRuntimeDescriptor: async () => ({ ok: true, reason: null, descriptor }),
      trustedHostPreflight: async () => ({ ok: true }),
      shutdown: async () => ({ confirmedEmpty: true }),
    };
    const createTrustedHostTransport = async () => {
      const pair = createInMemoryTransportPair();
      pair.client.onLocalWrite = () => {};
      pair.client.reap = async () => ({ status: 'CONFIRMED_EMPTY',
        trustedHost: { confirmed: true, scope: 'owned-process-group', completeHostScope: false } });
      new ScriptedAgent(pair.agent, { handlers: {
        initialize(frame, agent) {
          agent.sendResult(frame.id, { protocolVersion: 1,
            agentCapabilities: { sessionCapabilities: { close: {}, resume: {} } } });
        },
        'session/new'(frame, agent) {
          peerLog.mcpServers = frame.params.mcpServers ?? null;
          agent.sendResult(frame.id, { sessionId: 'h', configOptions: mkOptions() });
        },
        'session/set_config_option'(frame, agent) {
          agent.sendRaw(rpcError(frame.id, -32000, 'CONFIG_BOOM'));
        },
        'session/close'(frame, agent) { agent.sendResult(frame.id, {}); },
      } });
      return { ok: true, reason: null, transport: pair.client,
        hostAccess: { runHostCommands: true, readHost: true, writeHost: true, useHostNetwork: true } };
    };
    const adapter = await createMcodeAdapter({ featureDir, coreDir, runtime, createTrustedHostTransport });
    try {
      assert.equal((await adapter.discoverModelOptions()).refreshed, true);
      const ready = await adapter.readinessCheck();
      assert.equal(ready.eligible, true, ready.reason);
      await assert.rejects(adapter.createSession({ childId: 'mcode-after-attach',
        targetMode: 'read-only', target: '/workspace', projectRoot: process.cwd(),
        selection: { modelId: MODEL, effortId: EFFORT,
          catalogRevision: ready.catalogRevision, runtimeRevision: ready.runtimeRevision },
        trustedHost: { selection: mcodeHostSelection() },
        assignment: { binding: { profile: stateRoot, parentTask: 'p',
          childId: 'mcode-after-attach', assignmentId: 'c'.repeat(32), assignmentRevision: 1,
          jobGeneration: 1, summary: 's' } } }), /CONFIG_BOOM/);
      const mcpServers = peerLog.mcpServers;
      assert.deepEqual(mcpServers?.map((s) => s.name), ['codex-assignment'],
        'the session must have attached the job before failing');
      const socketPath = mcpServers[0].env.find((e) => e.name === 'ACP_ASSIGNMENT_MCP_SOCKET').value;
      assert.equal(existsSync(socketPath), false, 'failure after attachment must unlink the socket');
    } finally {
      await adapter.shutdown();
    }
  });
});

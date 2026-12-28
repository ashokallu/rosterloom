// Provider-free coverage of the Qwen trusted-full-host route. Only the Qwen Max
// model fixture is used; no provider, credential or installed CLI is contacted.
import assert from 'node:assert/strict';
import { beforeTransportRefusal, isBeforeTransportRefusal } from './host-catalog-lease.mjs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { readFileSync, realpathSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { createInMemoryTransportPair } from '../../scripts/acp/in-memory-transport.mjs';
import { ScriptedAgent } from '../../scripts/acp/lab/scripted-agent.mjs';
import { StdioJsonRpcTransport } from '../../scripts/acp/stdio-transport.mjs';
import { createQwenAdapter, qwenTrustedHostPermission, QWEN_TRUSTED_HOST_TARGET_MODES } from './host-qwen-adapter.mjs';
import { holdPromptResponse } from './host-assignment-startup.fixture.mjs';
import {
  createQwenLaunchApprovals, createQwenRuntime, createQwenTrustedHostDescriptor, createTrustedHostIsolationGate, ensureQwenTrustedHostProfile,
  qwenInstallPaths, qwenTrustedHostArgs, qwenTrustedHostClosureDigest, qwenTrustedHostEnv,
  qwenTrustedHostProfile, qwenTrustedHostProfilePath, qwenTrustedHostProfileSha256,
} from './host-qwen-runtime.mjs';
import { qwenSocketWorkspace } from './host-qwen-runtime.mjs';
import { QWEN_AUTH_ENV, QWEN_BASE_URL, readQwenModels } from './host-qwen-credentials.mjs';
import { createChildTaskStore } from './child-task-store-v2.mjs';
import { createAcpChildTaskHost } from './host-child-task-service.mjs';
import { createTrustedHostActiveRegistry, createTrustedHostRoutes } from './host-trusted-host-access.mjs';
import {
  createTrustedHostTransportForSelection, registerTrustedHostRuntimeRoute,
} from './host-trusted-host-launch.mjs';
import { assertRuntimeChangeStopsSession } from "./session-runtime.fixture.mjs";

const featureDir = path.dirname(fileURLToPath(import.meta.url));
const coreDir = path.resolve(featureDir, '../../scripts/acp');
const PROJECT = realpathSync(path.resolve(featureDir, '../..'));
const revision = 'a'.repeat(64);
const MODEL = 'qwen3.8-max';
const MODEL_ROWS = Object.freeze([{ id: MODEL, name: 'Qwen Max',
  reasoning: { profile: 'dashscope-effort', efforts: ['medium', 'xhigh'], defaultEffort: 'xhigh' } }]);
const EFFORT = 'xhigh';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const selectionFor = ready => ({ modelId: MODEL, effortId: EFFORT, runtimeRevision: revision,
  catalogRevision: ready.catalogRevision });

async function tempHome(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'qwh-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  return home;
}

function qwenPeer(pair, log = {}) {
  const values = { model: `${MODEL}(openai)`, reasoning_effort: EFFORT };
  const selections = () => Object.entries(values).map(([id, value]) => ({ id, name: id, type: 'select',
    currentValue: value, options: (id === 'reasoning_effort' && log.efforts ? log.efforts : [value])
      .map(option => ({ value: option, name: option })) }));
  let held = null;
  new ScriptedAgent(pair.agent, { handlers: {
    initialize(frame, agent) { agent.sendResult(frame.id, { protocolVersion: 1,
      agentCapabilities: { sessionCapabilities: { close: {}, resume: {} } } }); },
    'session/resume'(frame, agent) { agent.sendResult(frame.id, { configOptions: selections() }); },
    'session/new'(frame, agent) {
      log.sessionCwd = frame.params.cwd;
      agent.sendResult(frame.id, { sessionId: 'qwen-host-fixture', configOptions: selections() });
    },
    'session/set_config_option'(frame, agent) {
      values[frame.params.configId] = frame.params.value;
      agent.sendResult(frame.id, { configOptions: selections() });
    },
    'session/prompt'(frame, agent) {
      log.prompts = (log.prompts ?? 0) + 1;
      if (log.holdPrompt) { held = frame; log.promptHeld?.(); return; }
      agent.sendNotification('session/update', { sessionId: 'qwen-host-fixture', update: {
        sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'host answer' } } });
      agent.sendResult(frame.id, { stopReason: log.stopReason ?? 'end_turn' });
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

function harness({ profile = { ok: true }, isolation = { ok: true }, host = true, hostFactory = null, advertisedEfforts = null } = {}) {
  const calls = { confined: 0, host: [], profile: 0, isolation: 0, hostPeers: [] };
  const runtime = {
    verifyRuntime: async () => ({ eligible: true, cliVersion: 'fixture', runtimeRevision: revision }),
    configuredModels: async () => MODEL_ROWS,
    createConfinedTransport: async () => {
      calls.confined += 1;
      const pair = createInMemoryTransportPair();
      pair.client.onLocalWrite = () => {};
      pair.client.reap = async () => ({ status: 'CONFIRMED_EMPTY', runRootRemoved: true });
      qwenPeer(pair, { efforts: advertisedEfforts });
      return { transport: pair.client, confined: true, revokeBrokerRequests() {},
        async beginPrompt(_jobId, beforeOpen) { await beforeOpen?.(); return {}; }, endPrompt() {},
        brokerSnapshot() { return {}; } };
    },
    shutdown: async () => ({ confirmedEmpty: true }),
    ...(profile === null ? {} : { verifyTrustedHostProfile: async () => { calls.profile += 1; return profile; } }),
    ...(isolation === null ? {} : { trustedHostIsolationProof: async () => { calls.isolation += 1; return isolation; } }),
  };
  const createTrustedHostTransport = async options => {
    calls.host.push(options);
    if (hostFactory) return hostFactory(options, calls);
    const pair = createInMemoryTransportPair();
    const log = { efforts: advertisedEfforts }; calls.hostPeers.push(log);
    qwenPeer(pair, log);
    return hostLaunchResult(pair);
  };
  return { calls, runtime, createTrustedHostTransport: host ? createTrustedHostTransport : null };
}

async function readyAdapter(t, options = {}) {
  const h = harness(options);
  const adapter = await createQwenAdapter({ featureDir, coreDir, runtime: h.runtime,
    ...(options.ownerHome ? { ownerHome: options.ownerHome } : {}),
    ...(h.createTrustedHostTransport ? { createTrustedHostTransport: h.createTrustedHostTransport } : {}) });
  t.after(() => adapter.shutdown());
  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  const ready = await adapter.readinessCheck();
  assert.equal(ready.eligible, true);
  return { ...h, adapter, ready };
}

const trustedHost = Object.freeze({ selection: Object.freeze({ fixture: 'selection' }) });

test('the trusted-host profile and launch are static, secret-free and not a sandbox', () => {
  const profile = qwenTrustedHostProfile({ models: MODEL_ROWS });
  assert.equal(profile.tools.approvalMode, 'yolo');
  assert.equal(profile.general.enableAutoUpdate, false);
  assert.equal(profile.disableAllHooks, true);
  const text = JSON.stringify(profile);
  for (const forbidden of ['DESKTOP_QWEN_GUEST_TOKEN', '127.0.0.1', 'apiKey'])
    assert.ok(!text.includes(forbidden), forbidden);
  assert.equal(qwenTrustedHostProfileSha256({ models: MODEL_ROWS }), sha(text));

  const home = '/fixture/home', files = qwenInstallPaths(home);
  const args = qwenTrustedHostArgs(files);
  assert.deepEqual([...args], [`${files.cliRoot}/lib/cli-entry.js`, '--acp', '--extensions', 'none']);
  assert.ok(!args.some(arg => /bwrap|--core-tools|--exclude-tools|--unshare|--allowed-mcp/.test(arg)));
  const env = qwenTrustedHostEnv({ home, profilePath: `${home}/p.json` });
  assert.equal(env.HOME, home);
  assert.equal(env.QWEN_CODE_SYSTEM_SETTINGS_PATH, `${home}/p.json`);
  assert.ok(!('DESKTOP_QWEN_GUEST_TOKEN' in env));
  assert.ok(!Object.keys(env).some(key => /API_?KEY|SECRET|PASSWORD|GUEST_TOKEN|AUTH/i.test(key)));
  assert.throws(() => qwenTrustedHostEnv({ home: 'relative', profilePath: '/p' }), /ENV_INVALID/);
  assert.throws(() => qwenTrustedHostEnv({ home, profilePath: '/p', maxOutputTokens: 1e9 }), /ENV_INVALID/);
});

test('the Desktop-owned runtime closure binds the descriptor digest', () => {
  const home = '/fixture/home', files = qwenInstallPaths(home), profilePath = `${home}/p.json`;
  const base = { files, home, profilePath, profileSha256: 'f'.repeat(64), treeSha256: 'b'.repeat(64), nodeSha256: 'c'.repeat(64) };
  const first = createQwenTrustedHostDescriptor(base);
  assert.equal(first.ok, true, first.reason);
  const descriptor = first.descriptor;
  assert.equal(descriptor.agentKind, 'qwen-code');
  assert.equal(descriptor.command, files.node);
  assert.equal(descriptor.command, `${files.cliRoot}/node/bin/node`, 'the Desktop-owned pinned Node, never PATH');
  assert.equal(descriptor.cwd, home);
  assert.equal(descriptor.executableSha256, 'c'.repeat(64));
  assert.equal(descriptor.dependencyClosureDigest,
    qwenTrustedHostClosureDigest({ treeSha256: 'b'.repeat(64), nodeSha256: 'c'.repeat(64), profileSha256: 'f'.repeat(64) }));
  for (const changed of [{ treeSha256: 'd'.repeat(64) }, { nodeSha256: 'd'.repeat(64) }, { profileSha256: 'e'.repeat(64) },
    { profilePath: `${home}/other.json` }, { home: '/fixture/other' }]) {
    const other = createQwenTrustedHostDescriptor({ ...base, ...changed });
    assert.equal(other.ok, true);
    assert.notEqual(other.descriptor.runtimeDigest, descriptor.runtimeDigest, JSON.stringify(Object.keys(changed)));
  }
  assert.equal(createQwenTrustedHostDescriptor({ ...base, files: null }).ok, false);
  assert.equal(createQwenTrustedHostDescriptor({ ...base, home: 'relative' }).ok, false);
  assert.equal(createQwenTrustedHostDescriptor({ ...base, nodeSha256: 'short' }).ok, false);
  assert.equal(createQwenTrustedHostDescriptor({ ...base, profileSha256: undefined }).ok, false, 'no unbound profile');
});

test('the profile is content-addressed, private and never replaced', async t => {
  const home = await tempHome(t);
  const models = MODEL_ROWS;
  await assert.rejects(ensureQwenTrustedHostProfile({ home, models }), /PROFILE_MISSING/, 'verification never creates');
  const made = await ensureQwenTrustedHostProfile({ home, models, create: true });
  const root = await qwenSocketWorkspace({ home });
  assert.equal(made.path, qwenTrustedHostProfilePath(root, made.sha256));
  assert.equal(made.sha256, qwenTrustedHostProfileSha256({ models }));
  assert.equal((await fs.stat(made.path)).mode & 0o777, 0o600);
  assert.equal(await fs.readFile(made.path, 'utf8'), JSON.stringify(qwenTrustedHostProfile({ models })));
  assert.deepEqual(await ensureQwenTrustedHostProfile({ home, models }), made);

  // A different catalog is a different file; the old profile never launches it.
  const changed = [...models, { id: 'glm-5.3', name: 'GLM' }];
  await assert.rejects(ensureQwenTrustedHostProfile({ home, models: changed }), /PROFILE_MISSING/);

  await fs.chmod(made.path, 0o644);
  await assert.rejects(ensureQwenTrustedHostProfile({ home, models, create: true }), /PROFILE_UNSAFE/);
  await fs.chmod(made.path, 0o600);
  await fs.writeFile(made.path, '{"tools":{"approvalMode":"default"}}');
  await assert.rejects(ensureQwenTrustedHostProfile({ home, models, create: true }), /PROFILE_UNSAFE/,
    'tampered bytes are refused, not repaired');
  assert.equal(await fs.readFile(made.path, 'utf8'), '{"tools":{"approvalMode":"default"}}');
  await fs.rm(made.path);
  const target = path.join(home, 'elsewhere.json');
  await fs.writeFile(target, JSON.stringify(qwenTrustedHostProfile({ models })), { mode: 0o600 });
  await fs.symlink(target, made.path);
  await assert.rejects(ensureQwenTrustedHostProfile({ home, models, create: true }), /PROFILE_UNSAFE/, 'a symlink is not the profile');
});

test('a digest-named profile that was re-serialized, lost its marker or changed endpoint is refused and left as found', async t => {
  // Observed in the field: the CLI rewrote a digest-named profile in place. Parsed content may still
  // match, so the content address must hold on exact bytes, and the pinned endpoint must not move.
  const endpoint = 'https://token-plan.maas.qwencloudapi.com';
  const shapes = {
    reserialized: text => JSON.stringify(JSON.parse(text), null, 2),
    markerDropped: text => { const { $version: _marker, ...rest } = JSON.parse(text); return JSON.stringify(rest); },
    endpointSwapped: text => text.split(endpoint).join('https://endpoint.invalid'),
  };
  for (const [name, rewrite] of Object.entries(shapes)) {
    const home = await tempHome(t);
    const made = await ensureQwenTrustedHostProfile({ home, models: MODEL_ROWS, create: true });
    const original = await fs.readFile(made.path, 'utf8');
    const rewritten = rewrite(original);
    assert.notEqual(rewritten, original, name);
    await fs.writeFile(made.path, rewritten);
    await assert.rejects(ensureQwenTrustedHostProfile({ home, models: MODEL_ROWS }), /PROFILE_UNSAFE/, name);
    await assert.rejects(ensureQwenTrustedHostProfile({ home, models: MODEL_ROWS, create: true }), /PROFILE_UNSAFE/, name);
    assert.equal(await fs.readFile(made.path, 'utf8'), rewritten, `${name}: the file is not repaired or replaced`);
  }
});

test('an unprovable Qwen runtime holds the route and returns no descriptor', async t => {
  const home = await tempHome(t);
  const runtime = createQwenRuntime({ featureDir, coreDir, home });
  t.after(() => runtime.shutdown());
  const held = await runtime.trustedHostRuntimeDescriptor({ fresh: true });
  assert.equal(held.ok, false);
  assert.equal(held.descriptor, null);
  assert.equal(typeof held.reason, 'string');
  assert.ok(held.reason.length > 0);
  assert.deepEqual(await runtime.verifyTrustedHostProfile(), { ok: false, reason: 'QWEN_CREDENTIAL_NOT_CONFIGURED' });
  const unproven = await runtime.trustedHostIsolationProof();
  assert.equal(unproven.ok, false, 'no recorded verdict exists for an unverifiable runtime');
  // No fallback created a sandbox profile as a side effect of the refusal.
  assert.deepEqual(await fs.readdir(await qwenSocketWorkspace({ home })), []);
});

test('the trusted-host permission answers only the exact live session once', () => {
  const job = { jobId: 'j', sessionId: 's', stopIntent: 'NONE' };
  const permission = { sessionId: 's', toolCall: { toolCallId: 'c' },
    options: [{ optionId: 'once', kind: 'allow_once' }, { optionId: 'never', kind: 'reject_once' }] };
  assert.equal(qwenTrustedHostPermission(permission, job), 'once');
  assert.equal(qwenTrustedHostPermission({ ...permission, sessionId: 'other' }, job), null);
  assert.equal(qwenTrustedHostPermission(permission, { ...job, stopIntent: 'CANCEL' }), null);
  assert.equal(qwenTrustedHostPermission({ ...permission, toolCall: {} }, job), null);
  assert.equal(qwenTrustedHostPermission({ ...permission, options: [] }, job), null);
  assert.equal(qwenTrustedHostPermission({ ...permission, options: [permission.options[0], permission.options[0]] }, job), null);
  assert.equal(qwenTrustedHostPermission(null, job), null);
});

test('a host session opens in the project, reports its access and never touches the confined route', async t => {
  const { adapter, ready, calls } = await readyAdapter(t);
  assert.equal(adapter.trustedHost, true);
  const confinedBefore = calls.confined;
  const session = await adapter.createSession({ childId: 'host-1', targetMode: 'read-only', target: '/workspace',
    projectRoot: PROJECT, selection: selectionFor(ready), trustedHost });
  assert.equal(session.accessMode, 'trusted-full-host');
  assert.equal(session.model, MODEL);
  assert.equal(session.observedEffortId, EFFORT);
  assert.equal(calls.confined, confinedBefore, 'no sandbox was started for the host request');
  assert.equal(calls.host.length, 1);
  assert.equal(calls.host[0].trustedHost, trustedHost);
  assert.equal(calls.host[0].projectRoot, PROJECT);
  assert.deepEqual({ ...calls.host[0].workspaceClaim }, { targetMode: 'read-only', root: PROJECT });
  assert.equal(calls.host[0].childId, 'host-1');
  assert.equal(calls.host[0].modelId, MODEL);
  assert.equal(calls.profile, 1, 'the profile is re-verified before every host launch');
  assert.equal(calls.hostPeers[0].sessionCwd, PROJECT, 'ACP works in the real project, not /workspace');

  const first = await adapter.sendMessage({ ...session, childId: 'host-1', text: 'inspect the host' });
  assert.equal(first.turnComplete, true);
  assert.equal(first.messages[0].text, 'host answer');
  assert.equal(first.usageCaptured, undefined, 'the caller owns the capture; this turn asked for none');
  const second = await adapter.sendMessage({ childId: 'host-1', sessionId: session.sessionId,
    jobId: first.nextJobId, text: 'again' });
  assert.equal(second.turnComplete, true);
  assert.equal(calls.hostPeers[0].prompts, 2);
  const stopped = await adapter.cancel({ childId: 'host-1', sessionId: session.sessionId, jobId: second.nextJobId });
  assert.equal(stopped.cancelled, false);
  assert.equal(stopped.reconciled, false);
});

test('Qwen trusted assignment is available only during each active prompt', { timeout: 60000 }, async t => {
  const root = await tempHome(t);
  const previousState = process.env.XDG_STATE_HOME, previousRuntime = process.env.XDG_RUNTIME_DIR;
  process.env.XDG_STATE_HOME = root;
  process.env.XDG_RUNTIME_DIR = root;
  t.after(() => {
    if (previousState === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previousState;
    if (previousRuntime === undefined) delete process.env.XDG_RUNTIME_DIR;
    else process.env.XDG_RUNTIME_DIR = previousRuntime;
  });
  let registration, hold;
  const { adapter, ready } = await readyAdapter(t, { hostFactory: async () => {
    const pair = createInMemoryTransportPair();
    qwenPeer(pair);
    const send = pair.client.send.bind(pair.client);
    pair.client.send = frame => {
      if (frame?.method === 'session/new') registration = frame.params.mcpServers;
      return send(frame);
    };
    hold = holdPromptResponse(pair.client);
    return hostLaunchResult(pair);
  } });
  t.after(() => hold?.release());
  const childId = 'qwen-assignment';
  const session = await adapter.createSession({ childId, targetMode: 'read-only', target: '/workspace',
    projectRoot: PROJECT, selection: selectionFor(ready), trustedHost,
    assignment: { binding: { profile: root, parentTask: 'qwen-assignment-parent', childId,
      assignmentId: 'c'.repeat(32), assignmentRevision: 1, jobGeneration: 1, summary: 'Qwen probe' } } });
  assert.deepEqual(registration?.map(server => server.name), ['codex-assignment']);
  const endpoint = registration[0].env.find(entry => entry.name === 'ACP_ASSIGNMENT_MCP_SOCKET').value;
  const token = registration[0].env.find(entry => entry.name === 'ACP_ASSIGNMENT_MCP_TOKEN').value;
  const readAssignment = () => new Promise((resolve, reject) => {
    const socket = net.connect(endpoint);
    const timer = setTimeout(() => { socket.destroy(); reject(Error('assignment call timed out')); }, 8000);
    let buffer = '';
    socket.on('error', error => { clearTimeout(timer); reject(error); });
    socket.once('connect', () => {
      socket.write(JSON.stringify({ token }) + '\n');
      socket.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: 'task_assignment_read', arguments: {} } }) + '\n');
    });
    socket.on('data', chunk => {
      buffer += chunk.toString('utf8');
      const end = buffer.indexOf('\n');
      if (end < 0) return;
      clearTimeout(timer); socket.end();
      try { resolve(JSON.parse(JSON.parse(buffer.slice(0, end)).result.content[0].text)); }
      catch (error) { reject(error); }
    });
  });
  assert.equal((await readAssignment()).code, 'mcp_peer_unverified');
  const first = adapter.sendMessage({ ...session, childId, text: 'first prompt' });
  await hold.wait();
  assert.equal((await readAssignment()).assignmentSummary, 'Qwen probe');
  hold.release();
  const completed = await first;
  assert.equal((await readAssignment()).code, 'mcp_peer_unverified');
  const second = adapter.sendMessage({ childId, sessionId: session.sessionId,
    jobId: completed.nextJobId, text: 'second prompt' });
  await hold.wait();
  assert.equal((await readAssignment()).assignmentSummary, 'Qwen probe');
  hold.release();
  const next = await second;
  assert.equal((await readAssignment()).code, 'mcp_peer_unverified');
  await adapter.cancel({ childId, sessionId: session.sessionId, jobId: next.nextJobId });
});

test('a host session names the owner\'s own history as its usage artifact', async t => {
  const ownerHome = await tempHome(t);
  const { adapter, ready } = await readyAdapter(t, { ownerHome });
  const session = await adapter.createSession({ childId: 'host-usage', targetMode: 'read-only', target: '/workspace',
    projectRoot: PROJECT, selection: selectionFor(ready), trustedHost });
  assert.equal(session.accessMode, 'trusted-full-host');
  // A host session has no private usage home of its own: the CLI writes into
  // the owner's Qwen history, and the session id names this child's own chat
  // file there and no other child's.
  assert.deepEqual(session.usageArtifact,
    { agentKind: 'qwen', root: ownerHome, sessionId: session.sessionId });
});

test('an ordinary request on the same adapter stays confined', async t => {
  const { adapter, ready, calls } = await readyAdapter(t);
  const confinedBefore = calls.confined;
  const session = await adapter.createSession({ childId: 'plain-1', targetMode: 'read-only', target: '/workspace',
    selection: selectionFor(ready) });
  assert.equal(session.accessMode, undefined);
  assert.equal(calls.confined, confinedBefore + 1);
  assert.equal(calls.host.length, 0, 'host authority is never inferred from the adapter capability');
  assert.equal((await adapter.cancel({ childId: 'plain-1', sessionId: session.sessionId, jobId: session.jobId })).cancelled, true);
});

test('Qwen discovers and selects a newly advertised effort without a packaged list', async t => {
  const { adapter, ready } = await readyAdapter(t, { advertisedEfforts: [EFFORT, 'future-effort'] });
  assert.deepEqual(ready.modelOptions[0].effortOptions.map(option => option.id), [EFFORT, 'future-effort']);
  const session = await adapter.createSession({ childId: 'future-effort', targetMode: 'read-only', target: '/workspace',
    selection: { ...selectionFor(ready), effortId: 'future-effort' } });
  assert.equal(session.observedEffortId, 'future-effort');
  assert.equal((await adapter.cancel({ childId: 'future-effort', sessionId: session.sessionId, jobId: session.jobId })).cancelled, true);
});

test('missing host capability is a visible refusal, never a sandbox fallback', async t => {
  for (const options of [{ host: false }, { profile: null }, { isolation: null }]) {
    const { adapter, ready, calls } = await readyAdapter(t, options);
    assert.equal(adapter.trustedHost, false, 'the dispatcher sees an unsupported adapter');
    assert.deepEqual([...adapter.trustedHostTargetModes], [], 'no target mode is advertised without a launch path');
    const confinedBefore = calls.confined;
    await assert.rejects(adapter.createSession({ childId: 'held', targetMode: 'read-only', target: '/workspace',
      projectRoot: PROJECT, selection: selectionFor(ready), trustedHost }), /trusted-host launch is unavailable/);
    assert.equal(calls.confined, confinedBefore);
    assert.equal(calls.host.length, 0);
  }
  await assert.rejects(createQwenAdapter({ featureDir, coreDir, runtime: harness().runtime,
    createTrustedHostTransport: 'not a function' }), /trusted-host transport must be a function/);
});

test('an unverifiable profile or a refused launch holds the session without a fallback', async t => {
  const missing = await readyAdapter(t, { profile: { ok: false, reason: 'QWEN_TRUSTED_HOST_PROFILE_UNSAFE' } });
  const request = (h, childId) => ({ childId, targetMode: 'read-only', target: '/workspace',
    projectRoot: PROJECT, selection: selectionFor(h.ready), trustedHost });
  const confinedBefore = missing.calls.confined;
  await assert.rejects(missing.adapter.createSession(request(missing, 'p1')), /profile is unavailable: QWEN_TRUSTED_HOST_PROFILE_UNSAFE/);
  assert.equal(missing.calls.host.length, 0, 'the host process was never started');

  // The owner's credential is never handed to a process whose project
  // configuration could redirect it, so an unproven runtime holds every launch.
  for (const isolation of [{ ok: false, reason: 'project-configuration-redirected-provider-traffic' },
    { ok: false, reason: 'isolation-not-proven' }, null, undefined, { ok: 'yes' }]) {
    const held = await readyAdapter(t, { isolation: { ok: false, reason: 'seed' } });
    held.runtime.trustedHostIsolationProof = async () => isolation;
    await assert.rejects(held.adapter.createSession(request(held, 'iso')), /credential isolation is unproven/);
    assert.equal(held.calls.host.length, 0, 'no host process started without the isolation verdict');
    assert.equal(held.calls.confined, confinedBefore, 'and no sandbox was substituted');
  }

  const refusing = await readyAdapter(t, { hostFactory: async () => ({ ok: false, reason: 'grant-revoked',
    detail: 'private detail', transport: null }) });
  await assert.rejects(refusing.adapter.createSession(request(refusing, 'r1')), error => {
    assert.match(error.message, /launch refused: grant-revoked/);
    assert.ok(!error.message.includes('private detail'));
    return true;
  });
  assert.equal(refusing.calls.confined, confinedBefore, 'a refused host launch does not start a confined one');
  assert.equal(refusing.calls.host.length, 1);

  // Only the launcher's own proof that nothing started passes through.
  for (const [startupError, proven] of [[beforeTransportRefusal(Error('fixture overlapping workspace reservation')), true],
    [Error('unproven lookalike'), false]]) {
    const unstarted = await readyAdapter(t, { hostFactory: async () => ({ ok: false, reason: 'concurrency-refused', plan: null, startupError }) });
    await assert.rejects(unstarted.adapter.createSession(request(unstarted, 'unstarted')), error =>
      (error === startupError) === proven && isBeforeTransportRefusal(error) === proven);
  }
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
    const { adapter, ready } = await readyAdapter(t, { hostFactory: async () => {
      const pair = createInMemoryTransportPair();
      const result = make(pair);
      const reap = pair.client.reap;
      pair.client.reap = async (...args) => { reaped.push(name); return reap(...args); };
      return result;
    } });
    await assert.rejects(adapter.createSession({ childId: 'x', targetMode: 'read-only', target: '/workspace',
      projectRoot: PROJECT, selection: selectionFor(ready), trustedHost }), /trusted-host launch refused/, name);
    assert.ok(reaped.includes(name), `${name}: the started process was reaped`);
  }
});

test('host authority never changes the requested workspace target or a stale selection', async t => {
  const { adapter, ready, calls } = await readyAdapter(t);
  const base = { childId: 'bad', target: '/workspace', selection: selectionFor(ready), trustedHost };
  const worktree = { path: '/fixture/wt', lifecycleState: 'active' };
  for (const patch of [
    { targetMode: 'isolated-worktree', target: worktree.path, worktree, projectRoot: PROJECT },
    { targetMode: 'current-branch', projectRoot: PROJECT },
    { targetMode: 'read-only' },
    { targetMode: 'read-only', projectRoot: 'relative/project' },
    { targetMode: 'read-only', projectRoot: '/fixture/../escape' },
    { targetMode: 'read-only', projectRoot: PROJECT, selection: { ...selectionFor(ready), catalogRevision: 'stale' } },
    { targetMode: 'read-only', projectRoot: PROJECT, selection: { ...selectionFor(ready), runtimeRevision: 'b'.repeat(64) } },
    { targetMode: 'read-only', projectRoot: PROJECT, selection: { ...selectionFor(ready), modelId: 'qwen3.8-flash' } },
  ]) {
    await assert.rejects(adapter.createSession({ ...base, ...patch }), /stale/, JSON.stringify(Object.keys(patch)));
  }
  assert.equal(calls.host.length, 0, 'no refused request reached the host launcher');
});

async function workspaceFixture(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'qwt-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const worktree = path.join(root, 'wt'), checkout = path.join(root, 'checkout');
  for (const dir of [worktree, checkout]) await fs.mkdir(path.join(dir, '.git'), { recursive: true });
  return { root, worktree, checkout };
}

test('advertised host target modes are exactly the implemented ones', async t => {
  const { adapter } = await readyAdapter(t);
  assert.deepEqual([...adapter.trustedHostTargetModes], ['read-only', 'isolated-worktree', 'current-branch']);
  assert.throws(() => { adapter.trustedHostTargetModes.push('anything'); }, TypeError);
  assert.equal(QWEN_TRUSTED_HOST_TARGET_MODES, adapter.trustedHostTargetModes);
});

test('an isolated-worktree host session works in the exact worktree and declares its workspace claim', async t => {
  const { worktree } = await workspaceFixture(t);
  const { adapter, ready, calls } = await readyAdapter(t);
  const confinedBefore = calls.confined;
  let authorityCurrent = true;
  const writerScopeAuthority = { schema: 1, isCurrent: () => authorityCurrent };
  const diagnostics = { categories: ['host-resource-summary'] };
  const session = await adapter.createSession({ childId: 'iso-1', targetMode: 'isolated-worktree', target: worktree,
    worktree: { path: worktree, lifecycleState: 'active' }, projectRoot: '/fixture/main-checkout',
    selection: selectionFor(ready), writerScopeAuthority, diagnostics, trustedHost });
  assert.equal(session.accessMode, 'trusted-full-host');
  assert.equal(calls.confined, confinedBefore);
  assert.equal(calls.hostPeers[0].sessionCwd, worktree, 'session/new uses the canonical worktree, not /workspace or the main checkout');
  const launch = calls.host[0];
  assert.deepEqual({ ...launch.workspaceClaim }, { targetMode: 'isolated-worktree', root: worktree });
  assert.equal(Object.isFrozen(launch.workspaceClaim), true);
  assert.equal(launch.targetMode, 'isolated-worktree');
  assert.equal(launch.worktree.path, worktree);
  assert.equal(launch.diagnostics, diagnostics);
  assert.equal(typeof launch.assertTargetCurrent, 'function');
  launch.assertTargetCurrent();
  authorityCurrent = false;
  assert.throws(() => launch.assertTargetCurrent(), /ACP_WRITER_TARGET_AUTHORIZATION_CHANGED/);
  await assert.rejects(adapter.sendMessage({ ...session, childId: 'iso-1', text: 'revoked work' }),
    /ACP_WRITER_TARGET_AUTHORIZATION_CHANGED/);
  assert.equal(calls.hostPeers[0].prompts ?? 0, 0);
  authorityCurrent = true;
  // The directory is replaced by a different one at the same path.
  await fs.rename(worktree, `${worktree}-old`);
  await fs.mkdir(path.join(worktree, '.git'), { recursive: true });
  assert.throws(() => launch.assertTargetCurrent(), /workspace target changed/);
  await fs.rm(worktree, { recursive: true });
  assert.throws(() => launch.assertTargetCurrent(), /workspace target changed/);
  await adapter.shutdown();
  assert.throws(() => launch.assertTargetCurrent(), /shutting down|target changed/);
});

test('a current-checkout host session needs its exact proof and re-verifies it for every prompt', async t => {
  const { checkout } = await workspaceFixture(t);
  const { adapter, ready, calls } = await readyAdapter(t);
  const proof = { checkoutPath: checkout, head: 'fixture-head', epoch: 1 };
  let live = proof, verifications = 0;
  const verifyCurrentCheckout = async () => { verifications += 1; return live; };
  const request = (childId, patch = {}) => ({ childId, targetMode: 'current-branch', target: checkout,
    projectRoot: checkout, checkoutWriterProof: proof, verifyCurrentCheckout, selection: selectionFor(ready),
    trustedHost, ...patch });
  const session = await adapter.createSession(request('cur-1'));
  assert.equal(session.accessMode, 'trusted-full-host');
  assert.equal(calls.hostPeers[0].sessionCwd, checkout);
  assert.deepEqual({ ...calls.host[0].workspaceClaim }, { targetMode: 'current-branch', root: checkout });
  assert.ok(verifications >= 1, 'the current-checkout authority was verified before launch');

  const before = verifications;
  const first = await adapter.sendMessage({ ...session, childId: 'cur-1', text: 'edit the checkout', verifyCurrentCheckout });
  assert.equal(first.turnComplete, true);
  assert.ok(verifications > before, 'the authority was re-verified for the prompt');
  live = { ...proof, head: 'moved' };
  const promptsBefore = calls.hostPeers[0].prompts;
  await assert.rejects(adapter.sendMessage({ childId: 'cur-1', sessionId: session.sessionId, jobId: first.nextJobId,
    text: 'after the branch moved', verifyCurrentCheckout }), /CURRENT_CHECKOUT_PROMPT_AUTHORIZATION_CHANGED/);
  assert.equal(calls.hostPeers[0].prompts, promptsBefore, 'a changed checkout never reached the agent');

  live = proof;
  const hostBefore = calls.host.length;
  for (const patch of [{ checkoutWriterProof: undefined }, { checkoutWriterProof: { ...proof, checkoutPath: `${checkout}-x` } },
    { verifyCurrentCheckout: undefined }, { projectRoot: `${checkout}/` }, { target: '/workspace' },
    { verifyCurrentCheckout: async () => ({ ...proof, head: 'other' }) }]) {
    await assert.rejects(adapter.createSession(request('cur-bad', patch)), /stale|CHECKOUT/, JSON.stringify(Object.keys(patch)));
  }
  assert.equal(calls.host.length, hostBefore, 'no refused request reached the host launcher');
});

test('host target modes refuse anything that is not the exact canonical active target', async t => {
  const { root, worktree } = await workspaceFixture(t);
  const { adapter, ready, calls } = await readyAdapter(t);
  const link = path.join(root, 'link');
  await fs.symlink(worktree, link);
  const bare = path.join(root, 'bare'); await fs.mkdir(bare);
  const base = { childId: 'bad', targetMode: 'isolated-worktree', selection: selectionFor(ready), trustedHost };
  for (const patch of [
    { target: worktree, worktree: { path: worktree, lifecycleState: 'retired' } },
    { target: worktree, worktree: { path: `${worktree}/`, lifecycleState: 'active' } },
    { target: '/workspace', worktree: { path: worktree, lifecycleState: 'active' } },
    { target: link, worktree: { path: link, lifecycleState: 'active' } },
    { target: bare, worktree: { path: bare, lifecycleState: 'active' } },
    { target: path.join(root, 'missing'), worktree: { path: path.join(root, 'missing'), lifecycleState: 'active' } },
    { target: worktree },
  ]) await assert.rejects(adapter.createSession({ ...base, ...patch }), /stale/, JSON.stringify(patch));
  assert.equal(calls.host.length, 0);
});

test('host cleanup is reported as an owned process group, never as the whole host', async t => {
  const { adapter, ready } = await readyAdapter(t);
  const session = await adapter.createSession({ childId: 'scope', targetMode: 'read-only', target: '/workspace',
    projectRoot: PROJECT, selection: selectionFor(ready), trustedHost });
  const result = await adapter.cancel({ childId: 'scope', sessionId: session.sessionId, jobId: session.jobId });
  assert.equal(result.cancelled, false);
  assert.equal(result.reconciled, false);
  assert.deepEqual({ ...result.hostCleanup }, { scope: 'owned-process-group', completeHostScope: false,
    descendantsOutsideScope: 'not-observed', ownedProcessGroupEmpty: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    const drained = await adapter.shutdown();
    assert.equal(drained.confirmedEmpty, false);
    assert.ok(drained.unreconciledChildIds.includes('scope'));
  }
  // A launcher that over-claims does not widen what the adapter reports.
  const over = await readyAdapter(t, { hostFactory: async () => {
    const pair = createInMemoryTransportPair(); qwenPeer(pair);
    return hostLaunchResult(pair, { cleanup: { status: 'CONFIRMED_EMPTY',
      trustedHost: { confirmed: true, scope: 'whole-host', completeHostScope: true } } });
  } });
  const claimed = await over.adapter.createSession({ childId: 'over', targetMode: 'read-only', target: '/workspace',
    projectRoot: PROJECT, selection: selectionFor(over.ready), trustedHost });
  const done = await over.adapter.sendMessage({ ...claimed, childId: 'over', text: 'x' });
  const stopped = await over.adapter.cancel({ childId: 'over', sessionId: claimed.sessionId, jobId: done.nextJobId });
  assert.equal(stopped.hostCleanup.completeHostScope, false);
  assert.equal(stopped.hostCleanup.scope, 'owned-process-group');
});

test('revocation after launch stops the host turn and confirms its owned process group', async t => {
  let revoked = false, reaps = 0;
  const { adapter, ready } = await readyAdapter(t, { hostFactory: async () => {
    const pair = createInMemoryTransportPair();
    qwenPeer(pair);
    const result = hostLaunchResult(pair);
    const send = pair.client.send.bind(pair.client);
    // The shared launcher refuses new work frames once the grant is revoked.
    pair.client.send = frame => {
      if (revoked && frame?.method === 'session/prompt') throw new Error('trusted-host authority changed: grant-revoked');
      return send(frame);
    };
    const reap = pair.client.reap;
    pair.client.reap = async (...args) => { reaps += 1; return reap(...args); };
    return result;
  } });
  const session = await adapter.createSession({ childId: 'rev', targetMode: 'read-only', target: '/workspace',
    projectRoot: PROJECT, selection: selectionFor(ready), trustedHost });
  revoked = true;
  const outcome = await adapter.sendMessage({ ...session, childId: 'rev', text: 'late work' }).then(
    value => ({ value }), error => ({ error }));
  if (outcome.error) assert.match(outcome.error.message, /authority changed|grant-revoked/);
  else {
    assert.equal(outcome.value.turnComplete, false);
    assert.equal(outcome.value.sessionClosed, true);
    assert.equal(outcome.value.cleanupComplete, false);
  }
  assert.ok(reaps >= 1, 'the host process was reaped after the refused turn');
  await assert.rejects(adapter.sendMessage({ ...session, childId: 'rev', text: 'again' }),
    /does not own the available session/, 'the retired session accepts no more work');
});

test('cancelling a running host turn needs a confirmed owned-group cleanup, not just a closed wire', async t => {
  let unconfirmed = false;
  const log = {};
  const { adapter, ready } = await readyAdapter(t, { hostFactory: async () => {
    const pair = createInMemoryTransportPair();
    log.holdPrompt = true; qwenPeer(pair, log);
    const result = hostLaunchResult(pair);
    pair.client.reap = async () => unconfirmed
      ? { status: 'UNPROVEN', trustedHost: { confirmed: false, reason: 'owned-group-not-empty' } }
      : { status: 'CONFIRMED_EMPTY', trustedHost: { confirmed: true, scope: 'owned-process-group', completeHostScope: false } };
    return result;
  } });
  const session = await adapter.createSession({ childId: 'cancel', targetMode: 'read-only', target: '/workspace',
    projectRoot: PROJECT, selection: selectionFor(ready), trustedHost });
  const inPrompt = new Promise(resolve => { log.promptHeld = resolve; });
  const sending = adapter.sendMessage({ ...session, childId: 'cancel', text: 'long host work' });
  await inPrompt;
  unconfirmed = true;
  const cancelled = await adapter.cancel({ ...session, childId: 'cancel' });
  assert.equal(cancelled.cancelled, false, 'an unconfirmed cleanup is not reported as cancelled');
  assert.equal(cancelled.reconciled, false);
  assert.equal(log.cancels, 1);
  const result = await sending.catch(error => error);
  assert.equal(result?.cleanupComplete === true, false);
  // The session stays owned so it can be reconciled later.
  unconfirmed = false;
  const shutdown = await adapter.shutdown();
  assert.equal(shutdown.confirmedEmpty, false, 'an empty group cannot prove detached descendants stopped');
  assert.ok(shutdown.unreconciledChildIds.includes('cancel'));
});

test('a failed trusted-host turn closes its group without claiming full cleanup', async t => {
  const { adapter, ready } = await readyAdapter(t, { hostFactory: async () => {
    const pair = createInMemoryTransportPair();
    qwenPeer(pair, { stopReason: 'refusal' });
    return hostLaunchResult(pair);
  } });
  const session = await adapter.createSession({ childId: 'failed', targetMode: 'read-only', target: '/workspace',
    projectRoot: PROJECT, selection: selectionFor(ready), trustedHost });
  const result = await adapter.sendMessage({ ...session, childId: 'failed', text: 'work' });
  assert.equal(result.turnComplete, false);
  assert.equal(result.sessionClosed, true);
  assert.equal(result.cleanupComplete, false);
  assert.equal(result.reconciled, false);
  assert.equal(result.hostCleanup.ownedProcessGroupEmpty, true);
  assert.ok((await adapter.shutdown()).unreconciledChildIds.includes('failed'));
});

// ---- The real launcher, the real stdio transport and the real dispatcher ----

const fakeQwenCli = String.raw`
const fs = require('node:fs');
const readline = require('node:readline');
const send = value => process.stdout.write(JSON.stringify(value) + '\n');
const model = 'qwen3.8-max(openai)';
const state = { model, reasoning_effort: 'xhigh' };
const options = () => Object.entries(state).map(([id, value]) => ({ id, name: id, type: 'select',
  currentValue: value, options: [{ value, name: value }] }));
let sessionCwd = null;
readline.createInterface({ input: process.stdin }).on('line', line => {
  const frame = JSON.parse(line);
  if (frame.method === 'initialize') send({ jsonrpc: '2.0', id: frame.id, result: { protocolVersion: 1,
    agentCapabilities: { sessionCapabilities: { close: {} } } } });
  else if (frame.method === 'session/new') {
    sessionCwd = frame.params.cwd;
    send({ jsonrpc: '2.0', id: frame.id, result: { sessionId: 'qwen-e2e', configOptions: options() } });
  } else if (frame.method === 'session/set_config_option') {
    state[frame.params.configId] = frame.params.value;
    send({ jsonrpc: '2.0', id: frame.id, result: { configOptions: options() } });
  } else if (frame.method === 'session/prompt') {
    const settings = JSON.parse(fs.readFileSync(process.env.QWEN_CODE_SYSTEM_SETTINGS_PATH, 'utf8'));
    fs.writeFileSync(require('node:path').join(process.env.HOME, 'sentinel.json'),JSON.stringify({ uid: process.getuid(), cwd: process.cwd(),
      argv: process.argv.slice(2), sessionCwd, home: process.env.HOME, approvalMode: settings.tools.approvalMode,
      guestToken: 'DESKTOP_QWEN_GUEST_TOKEN' in process.env, pid: process.pid, ppid: process.ppid,
      pgrp: Number(fs.readFileSync('/proc/self/stat', 'utf8').split(') ')[1].split(' ')[2]) }));
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'qwen-e2e', update: {
      sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'qwen host dispatch ok' } } } });
    send({ jsonrpc: '2.0', id: frame.id, result: { stopReason: 'end_turn' } });
  } else if (frame.method === 'session/close') send({ jsonrpc: '2.0', id: frame.id, result: {} });
});
process.stdin.on('end', () => process.exit(0));
`;

test('a selected Qwen host dispatch runs the pinned launch shape as the desktop user through the real launcher', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwh-e2e-'));
  const home = path.join(root, 'home'), project = path.join(root, 'project');
  await fs.mkdir(home, { recursive: true, mode: 0o700 });
  await fs.mkdir(project);
  execFileSync('git', ['init', '-q', project]);
  const cliRoot = path.join(root, 'cli');
  await fs.mkdir(path.join(cliRoot, 'lib'), { recursive: true });
  await fs.writeFile(path.join(cliRoot, 'lib/cli-entry.js'), fakeQwenCli);
  const sentinel = path.join(home, 'sentinel.json');
  let service = null, adapter = null;
  t.after(async () => {
    try { if (service) await service.shutdown(); else await adapter?.shutdown(); } catch {}
    await fs.rm(root, { recursive: true, force: true });
  });

  // The real Node stands in for the pinned one; its digest is computed, not
  // assumed, so the descriptor is held when the executable cannot be proven.
  // A private copy is owned by the test user, which is what a Desktop-owned
  // retained Node is; a distribution-owned test runner Node may not be.
  const node = path.join(root, 'node');
  await fs.copyFile(realpathSync(process.execPath), node);
  await fs.chmod(node, 0o755);
  const profile = await ensureQwenTrustedHostProfile({ home, models: MODEL_ROWS, create: true });
  const minted = createQwenTrustedHostDescriptor({ files: { cliRoot, node }, home, profilePath: profile.path,
    profileSha256: profile.sha256,
    treeSha256: 'e'.repeat(64), nodeSha256: sha(readFileSync(node)) });
  assert.equal(minted.ok, true, minted.reason);
  // Registration is the production path. It holds, rather than substitutes,
  // when the stand-in Node cannot be proven a trusted retained executable.
  const qwenRoutes = createTrustedHostRoutes();
  const registered = await registerTrustedHostRuntimeRoute({ routes: qwenRoutes, descriptor: minted.descriptor });
  if (!registered.ok) {
    t.skip(`the test Node cannot be a trusted retained executable here: ${registered.reason}`);
    return;
  }
  assert.equal(registered.route.routeId, 'qwen-code-trusted-host');
  assert.equal(qwenRoutes.support('qwen-code').state, 'ready');
  assert.equal(qwenRoutes.get('qwen-code-trusted-host').runtimeDigest, minted.descriptor.runtimeDigest);

  let hostLaunches = 0;
  const activeRegistry = createTrustedHostActiveRegistry();
  const runtime = {
    verifyRuntime: async () => ({ eligible: true, cliVersion: 'fixture', runtimeRevision: revision }),
    configuredModels: async () => MODEL_ROWS,
    createConfinedTransport: async () => {
      const pair = createInMemoryTransportPair();
      pair.client.onLocalWrite = () => {};
      pair.client.reap = async () => ({ status: 'CONFIRMED_EMPTY', runRootRemoved: true });
      qwenPeer(pair);
      return { transport: pair.client, confined: true, revokeBrokerRequests() {},
        async beginPrompt(_jobId, beforeOpen) { await beforeOpen?.(); return {}; }, endPrompt() {},
        brokerSnapshot() { return {}; } };
    },
    trustedHostIsolationProof: async () => ({ ok: true }),
    verifyTrustedHostProfile: async () => ensureQwenTrustedHostProfile({ home, models: MODEL_ROWS }).then(() => ({ ok: true }),
      error => ({ ok: false, reason: error.message })),
    shutdown: async () => ({ confirmedEmpty: true }),
  };
  adapter = await createQwenAdapter({ featureDir, coreDir, runtime,
    createTrustedHostTransport: async ({ trustedHost: host, childId }) => {
      hostLaunches += 1;
      return createTrustedHostTransportForSelection({ selection: host?.selection, routes: qwenRoutes,
        sessionId: childId, StdioJsonRpcTransport, activeRegistry, readyTimeoutMs: 5_000 });
    } });
  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  const ready = await adapter.readinessCheck();
  assert.equal(ready.eligible, true, ready.reason);

  service = createAcpChildTaskHost({ rootDir: path.join(root, 'state'), storeFactory: createChildTaskStore,
    trustedHostRoutes: qwenRoutes, trustedHostOwnedGroupsEmpty: () => activeRegistry.list().length === 0 });
  service.registerAgentAdapter(adapter);
  const agentConfig = { kind: 'qwen-code', modelId: MODEL, effortId: EFFORT,
    catalogRevision: ready.catalogRevision, runtimeRevision: revision };
  const grantInput = { conversationId: 'qwen-host-task', projectRoot: project, agentKinds: ['qwen-code'],
    agentConfigs: [agentConfig], diagnostics: [],
    trustedHost: { accessMode: 'trusted-full-host', routeId: 'qwen-code-trusted-host' } };
  const prepared = await service.prepareGrant(grantInput);
  assert.equal(prepared.ok, true, prepared.error);
  const committed = await service.grantCommit({ ...grantInput, threadId: 'qwen-host-task',
    turnId: 'qwen-host-turn', intentId: prepared.json.intentId });
  assert.equal(committed.ok, true, committed.error);
  assert.equal(committed.json.trustedHost.launchState, 'ready');

  const request = { conversationId: 'qwen-host-task', agentKind: 'qwen-code', targetMode: 'read-only',
    projectRoot: project, agentConfig, message: 'return provider-free host evidence' };
  const direct = await service.commitOwnerDirectSend(request);
  assert.equal(direct.ok, true, direct.error);
  const sent = await service.send({ ...request, ownerDirectToken: direct.json.ownerDirectToken });
  assert.equal(sent.ok, true, sent.error);
  const observed = await service.codexRead({ conversationId: 'qwen-host-task', childId: sent.json.childId,
    sourceThreadId: 'qwen-host-task', sourceTurnId: 'qwen-host-turn', sourceHostId: 'local',
    sourceCallId: 'read-after-qwen-host-dispatch' });
  assert.equal(observed.ok, true, observed.error);
  assert.match(JSON.stringify(observed.json), /qwen host dispatch ok/u);
  assert.equal(observed.json.child.accessMode, 'trusted-full-host');
  assert.equal(observed.json.child.effectiveAccess.readOnly, false);
  assert.equal(observed.json.child.effectiveAccess.hostCapable, true);
  assert.equal(hostLaunches, 1);
  assert.equal(activeRegistry.list().length, 1);

  const seen = JSON.parse(await fs.readFile(sentinel, 'utf8'));
  assert.equal(seen.uid, process.getuid(), 'the agent runs as the desktop user, not root and not a sandbox uid');
  assert.equal(seen.cwd, home);
  assert.equal(seen.sessionCwd, project, 'the ACP session works in the host project path');
  assert.equal(seen.home, home);
  assert.equal(seen.approvalMode, 'yolo');
  assert.equal(seen.guestToken, false, 'no broker credential placeholder exists on this route');
  assert.deepEqual(seen.argv, ['--acp', '--extensions', 'none']);
  assert.equal(seen.pgrp, seen.pid, 'the agent leads its own process group for owned-group cleanup');
  assert.notEqual(seen.ppid, 1);

  const refused = await createTrustedHostTransportForSelection({ selection: null, routes: qwenRoutes,
    sessionId: 'unselected', StdioJsonRpcTransport });
  assert.equal(refused.ok, false);
  assert.equal(refused.reason, 'no-selection');
  assert.equal(hostLaunches, 1);

  const cancelled = await service.cancel({ conversationId: 'qwen-host-task', childId: sent.json.childId });
  assert.equal(cancelled.ok, false);
  assert.equal(cancelled.status, 'reconciliation-required');
  assert.match(cancelled.error, /process group stopped; descendants outside it remain unconfirmed/);
  assert.equal(activeRegistry.list().length, 0);
  const drained = await service.shutdown();
  assert.equal(drained.confirmedEmpty, false);
  assert.equal(drained.confirmedDrainedWithHostHolds, true);
  assert.equal(drained.pendingChildren, 0);
});

test('an installed Qwen upgrade invalidates the old catalog and can be rediscovered', async t => {
  const h = harness();
  let currentRevision = revision;
  h.runtime.verifyRuntime = async () => ({ eligible: true, cliVersion: currentRevision === revision ? 'old' : 'new',
    runtimeRevision: currentRevision });
  const adapter = await createQwenAdapter({ featureDir, coreDir, runtime: h.runtime });
  t.after(() => adapter.shutdown());
  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  const before = await adapter.readinessCheck();
  assert.equal(before.eligible, true);
  currentRevision = 'b'.repeat(64);
  assert.equal((await adapter.readinessCheck()).eligible, false, 'old choices cannot be used with the new installation');
  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  const after = await adapter.readinessCheck();
  assert.equal(after.eligible, true);
  assert.equal(after.runtimeRevision, currentRevision);
  assert.equal(after.installedCliVersion, 'new');
  assert.notEqual(after.expectedCliVersion, after.installedCliVersion, 'a version difference does not block discovery');
  await assert.rejects(adapter.createSession({ childId: 'old', projectRoot: PROJECT, targetMode: 'read-only',
    target: '/workspace', selection: selectionFor(before) }), /stale/);
});

test('a Qwen session is not prompted after its installed runtime changes', async t => {
  const { adapter, ready, runtime, calls } = await readyAdapter(t);
  const session = await adapter.createSession({ childId: 'drift', targetMode: 'read-only', target: '/workspace',
    projectRoot: PROJECT, selection: selectionFor(ready), trustedHost });
  const verify = runtime.verifyRuntime;
  await assertRuntimeChangeStopsSession(adapter, { childId: 'drift', ...session }, { prompts: () => calls.hostPeers[0].prompts ?? 0,
    change: runtimeRevision => { runtime.verifyRuntime = async () => ({ ...await verify(), runtimeRevision }); } });
});

// The real approval check, profile files, isolation gate and adapter over a
// synthetic Qwen configuration.
async function approvalFixture(t) {
  const home = await tempHome(t);
  const settingsFile = path.join(home, '.qwen/settings.json');
  await fs.mkdir(path.dirname(settingsFile), { recursive: true, mode: 0o700 });
  const row = (id, extra = {}) => ({ id, name: id, baseUrl: QWEN_BASE_URL, envKey: QWEN_AUTH_ENV,
    capabilities: { reasoning: { profile: 'dashscope-effort', efforts: ['medium', 'xhigh'], defaultEffort: 'xhigh' } }, ...extra });
  const configure = rows => fs.writeFile(settingsFile, JSON.stringify({ env: { [QWEN_AUTH_ENV]: 'synthetic-value' },
    security: { auth: { selectedType: 'openai' } }, modelProviders: { openai: rows } }), { mode: 0o600 });
  await configure([row(MODEL), row('qwen-other')]);
  const state = { proof: { eligible: true, runtimeRevision: revision, runtimeDigest: 'c'.repeat(64),
    cliDigest: 'e'.repeat(64), nodeSha256: 'f'.repeat(64), files: { node: '/opt/fixture/node', cliRoot: '/opt/fixture/cli' } },
  onVerify: null };
  const isolation = createTrustedHostIsolationGate();
  const approvals = createQwenLaunchApprovals({ home, isolation });
  // What minting a route records, without the installed CLI or its probe.
  const offer = async ({ isolated = true } = {}) => {
    const { proof } = state, models = await readQwenModels(home);
    const profile = await ensureQwenTrustedHostProfile({ home, models, create: true });
    const minted = createQwenTrustedHostDescriptor({ files: proof.files, home, profilePath: profile.path,
      profileSha256: profile.sha256, treeSha256: proof.cliDigest, nodeSha256: proof.nodeSha256 });
    assert.equal(minted.ok, true, minted.reason);
    await isolation.ensure(`${proof.runtimeDigest}:${profile.sha256}`, async () => ({ ok: isolated }));
    approvals.remember(minted.descriptor.runtimeDigest, { profile, models, proofDigest: proof.runtimeDigest,
      node: proof.files.node, nodeSha256: proof.nodeSha256 });
    return { runtimeDigest: minted.descriptor.runtimeDigest, profile };
  };
  const h = harness();
  const verifyApproved = async input => {
    const result = await approvals.verify({ proof: state.proof, ...input });
    state.onVerify?.();
    return result;
  };
  const adapter = await createQwenAdapter({ featureDir, coreDir, createTrustedHostTransport: h.createTrustedHostTransport,
    runtime: { ...h.runtime, verifyApprovedTrustedHostLaunch: verifyApproved } });
  t.after(() => adapter.shutdown());
  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  const ready = await adapter.readinessCheck();
  const approve = runtimeDigest => {
    const held = { revoked: false };
    return { held, selection: { snapshot: () => ({ runtimeDigest }), assertCurrent: () => {
      if (held.revoked) throw Error('fixture selection revoked');
    } } };
  };
  const binding = runtimeDigest => adapter.verifyTrustedHostBinding({ runtimeDigest, agentConfig: { modelId: MODEL, effortId: EFFORT } });
  let children = 0;
  const open = (approval, sessionId = null) => {
    const request = { childId: `approval-${++children}`, targetMode: 'read-only', target: '/workspace', projectRoot: PROJECT,
      selection: selectionFor(ready), trustedHost: { selection: approval.selection } };
    return sessionId === null ? adapter.createSession(request) : adapter.resumeSession({ ...request, sessionId });
  };
  return { calls: h.calls, state, row, configure, offer, approve, binding, open };
}

test('a Qwen approval launches and resumes on its own profile after another model row changes', async t => {
  const f = await approvalFixture(t);
  const { runtimeDigest, profile } = await f.offer();
  const approval = f.approve(runtimeDigest), bytes = await fs.readFile(profile.path, 'utf8');
  const first = await f.open(approval);
  await f.configure([f.row(MODEL, { name: 'Renamed' }), f.row('qwen-other', { capabilities: undefined }), f.row('qwen-added')]);
  // Both before and after a refresh offers the changed catalog.
  assert.deepEqual(await f.binding(runtimeDigest), { state: 'current' });
  await f.open(approval);
  const refreshed = await f.offer();
  assert.notEqual(refreshed.runtimeDigest, runtimeDigest);
  assert.deepEqual(await f.binding(runtimeDigest), { state: 'current' });
  await Promise.all([f.open(approval), f.open(approval), f.open(approval, first.sessionId)]);
  assert.equal(f.calls.host.length, 5);
  assert.equal(await fs.readFile(profile.path, 'utf8'), bytes);
});

test('a Qwen approval ends when its model, profile, installation, isolation proof or authority changes', async t => {
  const f = await approvalFixture(t);
  const { runtimeDigest, profile } = await f.offer();
  const approval = f.approve(runtimeDigest);
  const refused = async (state, changedInput) => {
    const result = await f.binding(runtimeDigest);
    assert.equal(result.state, state);
    assert.equal(result.changedInput, changedInput);
    await assert.rejects(f.open(approval), /approval cannot be used/u);
    await assert.rejects(f.open(approval, 'saved-session'), /approval cannot be used/u);
  };
  const original = [f.row(MODEL), f.row('qwen-other')];
  for (const rows of [
    [f.row(MODEL, { capabilities: { reasoning: { profile: 'dashscope-effort', efforts: ['medium'], defaultEffort: 'medium' } } })],
    [f.row(MODEL, { capabilities: { reasoning: { profile: 'openai-effort', efforts: ['medium', 'xhigh'], defaultEffort: 'xhigh' } } })],
    [f.row(MODEL, { baseUrl: 'https://moved.example.test/v1' }), f.row('qwen-other')],
    [f.row('qwen-other')],
  ]) {
    await f.configure(rows);
    await refused('stale', 'provider-settings');
    await f.offer();
    await refused('stale', 'provider-settings');
  }
  await f.configure(original);
  assert.deepEqual(await f.binding(runtimeDigest), { state: 'current' });

  const bytes = await fs.readFile(profile.path);
  await fs.writeFile(profile.path, bytes + ' ');
  await refused('stale', 'approved-snapshot');
  await fs.writeFile(profile.path, bytes);
  const { proof } = f.state;
  for (const [change, input] of [[{ nodeSha256: '1'.repeat(64) }, 'node'], [{ runtimeDigest: '1'.repeat(64) }, 'installation'],
    [{ cliDigest: '1'.repeat(64) }, 'installation']]) {
    f.state.proof = { ...proof, ...change };
    await refused('stale', input);
  }
  f.state.proof = { eligible: false, reason: 'fixture' };
  await refused('unavailable');
  f.state.proof = proof;
  await f.configure([f.row(MODEL), f.row('qwen-unproven')]);
  const unproven = await f.offer({ isolated: false });
  assert.equal((await f.binding(unproven.runtimeDigest)).state, 'unavailable');
  assert.deepEqual(await f.binding('9'.repeat(64)), { state: 'stale' }, 'an unknown launch is never accepted');

  f.state.onVerify = () => { approval.held.revoked = true; };
  await assert.rejects(f.open(approval), /revoked/u);
  assert.equal(f.calls.host.length, 0, 'nothing was launched');
});

// Regression: a live Claude Code session across an official CLI and adapter
// update, for host-access and sandboxed sessions. Provider-free: local ACP
// peers run through the real adapter and host service, and host sessions also
// through the real routes and launcher. The policy itself is shared; see
// host-runtime-update-policy.test.mjs.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { chmod, copyFile, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { createChildTaskStore } from './child-task-store-v2.mjs';
import { createAcpChildTaskHost } from './host-child-task-service.mjs';
import { createClaudeReadOnlyAdapter } from './host-claude-adapter.mjs';
import { CLAUDE_TRUSTED_HOST_ROUTE_ID as ROUTE, claudeLaunchUpdateAnchor, claudeUpdateIdentity, createClaudeRuntime } from './host-claude-runtime.mjs';
import { createTrustedHostRoutes, evaluateRuntimeUpdate } from './host-trusted-host-access.mjs';
import { createTrustedHostTransportForSelection, mintTrustedHostRuntimeDescriptor,
  registerTrustedHostRuntimeRoute } from './host-trusted-host-launch.mjs';
import { createInMemoryTransportPair } from '../../scripts/acp/in-memory-transport.mjs';
import { ScriptedAgent } from '../../scripts/acp/lab/scripted-agent.mjs';
import { StdioJsonRpcTransport } from '../../scripts/acp/stdio-transport.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const scriptsDir = fileURLToPath(new URL('../../scripts', import.meta.url));
const MODEL = 'opus[1m]';
const linux = process.platform === 'linux' && typeof process.getuid === 'function';
const CONFIG = { source: 'source-one', modelSelectionSettings: null };
const ACCOUNT = { accountUuid: 'account-one' };

// Replies name the CLI this process was started on, and every prompt received
// is counted on disk. "hold" waits for a release; "vanish" exits unanswered.
const peer = `const fs = require('node:fs');
const path = require('node:path');
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = value => process.stdout.write(JSON.stringify(value) + '\\n');
const root = process.env.PEER_ROOT, version = path.basename(process.env.CLAUDE_CODE_EXECUTABLE);
const session = 'peer-' + process.pid, state = { mode: 'default', model: '${MODEL}', effort: 'high' };
const select = (id, category, values) => ({ id, name: id, category, type: 'select', currentValue: state[id],
  options: values.map(value => ({ value, name: value })) });
const configOptions = () => [select('mode', 'mode', ['default', 'bypassPermissions']),
  select('model', 'model', ['${MODEL}']), select('effort', 'thought_level', ['high'])];
let turns = 0;
rl.on('line', async line => {
  const frame = JSON.parse(line), reply = result => send({ jsonrpc: '2.0', id: frame.id, result });
  const update = value => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: session, update: value } });
  if (frame.method === 'initialize') reply({ protocolVersion: 1, agentCapabilities: { sessionCapabilities: { close: {} } } });
  else if (frame.method === 'session/new') reply({ sessionId: session, configOptions: configOptions() });
  else if (frame.method === 'session/set_config_option') {
    state[frame.params.configId] = frame.params.value; reply({ configOptions: configOptions() });
  } else if (frame.method === 'session/prompt') {
    fs.appendFileSync(path.join(root, 'prompts'), 'prompt\\n');
    const text = JSON.stringify(frame.params.prompt);
    if (text.includes('vanish')) process.exit(1);
    while (text.includes('hold') && !fs.existsSync(path.join(root, 'release'))) await new Promise(r => setTimeout(r, 20));
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'cli ' + version + ' turn ' + ++turns } });
    update({ sessionUpdate: 'usage_update', used: 1, size: 100, cost: { amount: 0.01, currency: 'USD' } });
    reply({ stopReason: 'end_turn' });
  } else if (frame.method === 'session/close') reply({});
});
process.stdin.on('end', () => process.exit(0));
`;

// The same peer for a sandboxed launch, in process: its version is likewise
// fixed when it starts.
function sandboxedPeer(root, version, sessionId) {
  const pair = createInMemoryTransportPair(), state = { mode: 'default', model: MODEL, effort: 'high' };
  const select = (id, category, values) => ({ id, name: id, category, type: 'select', currentValue: state[id],
    options: values.map(value => ({ value, name: value })) });
  const configOptions = () => [select('mode', 'mode', ['default', 'bypassPermissions']),
    select('model', 'model', [MODEL]), select('effort', 'thought_level', ['high'])];
  let turns = 0;
  pair.client.reap = async () => ({ status: 'CONFIRMED_EMPTY' });
  new ScriptedAgent(pair.agent, { handlers: {
    'session/new': (frame, peer) => peer.sendResult(frame.id, { sessionId, configOptions: configOptions() }),
    'session/set_config_option': (frame, peer) => {
      state[frame.params.configId] = frame.params.value;
      peer.sendResult(frame.id, { configOptions: configOptions() });
    },
    'session/prompt': (frame, peer) => {
      appendFileSync(path.join(root, 'prompts'), 'prompt\n');
      const update = value => peer.sendRaw({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: value } });
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `cli ${version} turn ${++turns}` } });
      update({ sessionUpdate: 'usage_update', used: 1, size: 100, cost: { amount: 0.01, currency: 'USD' } });
      peer.sendResult(frame.id, { stopReason: 'end_turn' });
    } } });
  return pair.client;
}

async function fixture(t, { sandboxed = false, launchUpdates = false, routeChecksBeforeRegister = 1 } = {}) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'claude-up-')));
  const node = path.join(root, 'node'), versions = path.join(root, '.local/share/claude/versions');
  const adapterPackage = path.join(root, 'lib/node_modules/adapter');
  await Promise.all([mkdir(versions, { recursive: true }), mkdir(adapterPackage, { recursive: true }),
    copyFile(process.execPath, node)]);
  await chmod(node, 0o755);
  const nodeSha256 = hash(await readFile(node));
  const routes = createTrustedHostRoutes();
  const proof = { eligible: true, runtimeIdentityVerified: true, confinementVerified: true };
  const models = [{ id: MODEL, label: 'Opus', effortOptions: [{ id: 'high', label: 'High' }] }];
  let pendingRoute = null, routeChecks = 0, initialized = false;
  const registerDescriptor = async descriptor => {
    const registered = await registerTrustedHostRuntimeRoute({ routes, routeId: ROUTE,
      descriptor, replaceExisting: true });
    assert.equal(registered.ok, true, registered.reason);
  };

  // Install one observed Claude runtime the way the native installer does:
  // a new versioned CLI path, and adapter bytes replaced in place.
  const install = async (cliVersion, { system: changed = {}, config = CONFIG, account = ACCOUNT, env = {} } = {}) => {
    const adapterVersion = changed.adapterVersion ?? '0.118.0';
    const system = { root: path.join(root, 'lib'), adapterPackage, adapter: path.join(adapterPackage, 'index.js'),
      cli: path.join(versions, cliVersion), node, bwrap: '/usr/bin/bwrap', socat: '/usr/bin/socat',
      nodeSha256, bwrapSha256: hash('bwrap'), socatSha256: hash('socat'), cliSha256: hash(cliVersion),
      adapterSha256: hash(`adapter-entry-${adapterVersion}`), packageSha256: hash(`adapter-pkg-${adapterVersion}`), adapterTreeSha256: hash(`adapter for ${adapterVersion}`), adapterVersion, cliVersion, ...changed };
    await Promise.all([writeFile(system.cli, cliVersion), writeFile(system.adapter, adapterVersion)]);
    const identity = hash(JSON.stringify(system));
    const runtimeRevision = hash(JSON.stringify({ identity, config, account }));
    const updateIdentity = await claudeUpdateIdentity(system, { home: root, config, account });
    const minted = mintTrustedHostRuntimeDescriptor({ agentKind: 'claude-code', command: node, args: ['-e', peer],
      cwd: root, cwdMode: 'workspace', executableSha256: nodeSha256,
      dependencyClosureDigest: hash(JSON.stringify([identity, runtimeRevision])), runtimeRevision,
      env: { PATH: '/usr/bin:/bin', PEER_ROOT: root, CLAUDE_CODE_EXECUTABLE: system.cli, ...env }, updateIdentity,
      updateSystem: system, updateAnchor: launchUpdates ? claudeLaunchUpdateAnchor(updateIdentity) : null });
    assert.equal(minted.ok, true, minted.reason);
    if (!initialized || routeChecksBeforeRegister <= 1) {
      await registerDescriptor(minted.descriptor);
      initialized = true;
    } else {
      pendingRoute = minted.descriptor;
    }
    Object.assign(proof, { runtimeRevision, updateIdentity, cliVersion, adapterVersion: system.adapterVersion });
  };
  await install('2.1.347');

  let launches = 0;
  const adapter = await createClaudeReadOnlyAdapter({ featureDir: scriptsDir, ownerHome: root,
    runtimeRole: { roleId: 'claude-readonly-contributor', admittedBy: 'fixture', evidence: 'fixture' },
    verifyRuntime: async () => ({ ...proof }), resolveReadOnlyTarget: async () => '/workspace',
    probeModelOptions: async () => ({ modelOptions: models, runtimeRevision: proof.runtimeRevision,
      modelDiscovery: { source: 'acp-session-config', observedAt: new Date().toISOString() } }),
    createConfinedTransport: async ({ childId }) => {
      assert.equal(sandboxed, true, 'a host session never uses the confined launcher');
      await mkdir(path.join(root, 'state/session-homes', childId), { recursive: true, mode: 0o700 });
      launches++;
      return { confined: true, transport: sandboxedPeer(root, proof.cliVersion, `sandboxed-${launches}`) };
    },
    createTrustedHostTransport: ({ trustedHost, childId, workspaceClaim }) => {
      assert.equal(sandboxed, false, 'a sandboxed session never uses the host launcher');
      launches++;
      return createTrustedHostTransportForSelection({ selection: trustedHost.selection,
        resolveCurrentSelection: trustedHost.resolveCurrentSelection, routes, workspaceClaim,
        sessionId: childId, StdioJsonRpcTransport, readyTimeoutMs: 10_000 });
    },
    shutdownRuntime: async () => ({ confirmedEmpty: true }) });
  const service = createAcpChildTaskHost({ rootDir: path.join(root, 'state'), storeFactory: createChildTaskStore,
    trustedHostRoutes: routes, readAcpControlState: () => ({ enabled: true, generation: 1 }),
    refreshTrustedHostRouteForModel: async () => {
      if (pendingRoute !== null && ++routeChecks >= routeChecksBeforeRegister) {
        const next = pendingRoute;
        pendingRoute = null;
        await registerDescriptor(next);
      }
      return { ok: true };
    } });
  service.registerAgentAdapter(adapter);
  // One hook, so nothing is still writing when the fixture is removed.
  t.after(async () => {
    try { await service.shutdown?.(); await adapter.shutdown(); }
    finally { await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
  });

  let turn = null, calls = 0;
  // Refresh the catalog for the installed runtime and grant it to a new turn.
  const grant = async turnId => {
    assert.equal((await adapter.discoverModelOptions()).refreshed, true);
    const ready = await adapter.readinessCheck();
    const draft = { conversationId: 'task', projectRoot: root, agentKinds: ['claude-code'], diagnostics: [],
      agentConfigs: [{ kind: 'claude-code', modelId: MODEL, effortId: 'high',
        catalogRevision: ready.catalogRevision, runtimeRevision: ready.runtimeRevision }],
      ...(sandboxed ? {} : { trustedHost: { accessMode: 'trusted-full-host', routeId: ROUTE } }) };
    const prepared = await service.prepareGrant(draft);
    assert.equal(prepared.ok, true, prepared.error);
    const committed = await service.grantCommit({ ...draft, threadId: 'task', turnId, intentId: prepared.json.intentId });
    assert.equal(committed.ok, true, committed.error);
    turn = turnId;
  };
  await grant('turn-1');
  const source = () => ({ conversationId: 'task', sourceThreadId: 'task', sourceTurnId: turn,
    sourceHostId: 'local', sourceCallId: `call-${++calls}` });
  const send = overrides => service.codexSend({ ...source(), agentKind: 'claude-code', modelId: MODEL,
    effortId: 'high', targetMode: 'read-only', message: 'provider-free request', ...overrides });
  const read = async selector => (await service.codexRead({ ...source(), ...selector })).json;
  const until = async (what, probe) => {
    for (const deadline = Date.now() + 15_000; Date.now() < deadline;) {
      const value = await probe();
      if (value) return value;
      await new Promise(resolve => setTimeout(resolve, 40));
    }
    return assert.fail(`timed out waiting for ${what}`);
  };
  const store = createChildTaskStore({ rootDir: path.join(root, 'state') });
  return { root, install, grant, send, read,
    refresh: () => service.codexRefreshAgentModels({ ...source(), kind: 'claude-code' }), until, adapter, launches: () => launches,
    replied: (childId, text) => until('the expected reply', async () => {
      const { child } = await read({ childId });
      return JSON.stringify(child).includes(text) && child.progress?.status === 'idle' ? child : null;
    }),
    prompts: async () => (await readFile(path.join(root, 'prompts'), 'utf8')).trim().split('\n').length,
    stages: async (childId, text) => {
      const { child } = await store.read({ childId });
      const message = child.messages.findLast(entry => JSON.stringify(entry).includes(text));
      return child.activity.filter(entry => entry.messageId === message.messageId)
        .map(entry => entry.prelaunchInterrupted === true ? `${entry.stage}:unsent` : entry.stage);
    } };
}

const start = async (f, version = '2.1.347') => {
  const first = await f.send();
  assert.equal(first.ok, true, first.error);
  return f.replied(first.json.childId, `cli ${version} turn 1`);
};
const bound = child => ({ model: child.modelId, effort: child.effortId, route: child.trustedHostRouteId,
  workspace: child.trustedWorkspaceIdentity, target: child.target, runtimeRevision: child.runtimeRevision,
  sessionId: child.binding.sessionId });

for (const sandboxed of [false, true]) test(`a live ${sandboxed ? 'sandboxed' : 'host-access'} Claude session takes a granted follow-up after a verified CLI and adapter update`, { skip: !linux }, async t => {
  const f = await fixture(t, { sandboxed });
  const before = await start(f);
  await f.install('2.1.348');
  await f.grant('turn-2');
  const sent = await f.send({ childId: before.childId, intentId: 'after_update' });
  assert.equal(sent.ok, true, sent.error);
  // Its own process answers, under the same model, effort, route and workspace.
  assert.deepEqual(bound(await f.replied(before.childId, 'cli 2.1.347 turn 2')), bound(before));
  assert.equal(f.launches(), 1);
});

test('a Claude follow-up queued before the update is delivered once after it', { skip: !linux }, async t => {
  const f = await fixture(t);
  const before = await start(f);
  const running = f.send({ childId: before.childId, message: 'hold this turn' });
  await f.until('the held turn', async () => await f.prompts() === 2);
  const queued = await f.send({ childId: before.childId, message: 'queued request', intentId: 'queued_update' });
  assert.equal(queued.ok, true, queued.error);
  await f.install('2.1.348');
  assert.equal((await f.adapter.discoverModelOptions()).refreshed, true);
  await writeFile(path.join(f.root, 'release'), '');
  await running;
  await f.replied(before.childId, 'cli 2.1.347 turn 3');
  assert.equal(await f.prompts(), 3);
  assert.equal(f.launches(), 1);
});

test('Claude model refresh keeps the exact trusted grant usable for a compatible new launch', { skip: !linux }, async t => {
  const f = await fixture(t, { launchUpdates: true });
  await f.install('2.1.348');
  const refreshed = await f.refresh();
  assert.equal(refreshed.ok, true);
  assert.equal(refreshed.json.grantMatches, true);
  assert.equal(refreshed.json.trustedHostRouteReady, true);
  assert.equal(f.launches(), 0);
  await start(f, '2.1.348');
  assert.equal(f.launches(), 1);
});

test('Claude model refresh retries a stale unchanged route once before reporting unavailable', { skip: !linux }, async t => {
  const f = await fixture(t, { launchUpdates: true, routeChecksBeforeRegister: 2 });
  await f.install('2.1.348');
  const refreshed = await f.refresh();
  assert.equal(refreshed.ok, true, refreshed.error);
  assert.equal(refreshed.json.nextAction, 'ready');
  assert.equal(refreshed.json.grantMatches, true);
  assert.equal(refreshed.json.trustedHostRouteReady, true);
  assert.equal(f.launches(), 0);
  await start(f, '2.1.348');
  assert.equal(f.launches(), 1);
});

test('Claude model refresh and launch refuse when the second route check stays on the old runtime', { skip: !linux }, async t => {
  const f = await fixture(t, { launchUpdates: true, routeChecksBeforeRegister: Infinity });
  await f.install('2.1.348');
  const refreshed = await f.refresh();
  assert.equal(refreshed.ok, true, refreshed.error);
  assert.equal(refreshed.json.nextAction, 'trusted-host-route-unavailable');
  assert.equal(refreshed.json.grantMatches, false);
  assert.equal(refreshed.json.trustedHostRouteReady, false);
  const refused = await f.send();
  assert.equal(refused.ok, false);
  assert.match(refused.error, /route-runtime-unchanged/);
  assert.equal(f.launches(), 0);
});

test('a Claude update without a launch anchor does not let the earlier grant launch the new runtime', { skip: !linux }, async t => {
  const f = await fixture(t);
  await start(f);
  await f.install('2.1.348');
  const refreshed = await f.refresh();
  assert.equal(refreshed.ok, true, refreshed.error);
  assert.equal(refreshed.json.grantMatches, false, 'the refresh does not offer a launch that is refused');
  const refused = await f.send();
  assert.equal(refused.ok, false);
  assert.equal(f.launches(), 1);
  assert.equal(await f.prompts(), 1);
});

for (const sandboxed of [false, true]) for (const [name, change] of [
  ['a changed account', () => ({ account: { accountUuid: 'account-two' } })],
  ['an unobserved account', () => ({ account: null })],
  ['changed model settings', () => ({ config: { ...CONFIG, modelSelectionSettings: { model: 'other' } } })],
  ['changed integration source', () => ({ config: { ...CONFIG, source: 'source-two' } })],
  ['a different sandbox executable', () => ({ system: { bwrapSha256: hash('other') } })],
  ['a CLI outside its install location', f => ({ system: { cli: path.join(f.root, '2.1.348') } })],
  ['an unidentified CLI version', () => ({ system: { cliVersion: 'unknown' } })],
  // The sandbox launch is derived from the integration source above.
  ...(sandboxed ? [] : [['a changed launch environment', () => ({ env: { EXTRA: '1' } })]]),
]) {
  test(`a live ${sandboxed ? 'sandboxed' : 'host-access'} Claude session is refused unsent past ${name}`, { skip: !linux }, async t => {
    const f = await fixture(t, { sandboxed });
    const before = await start(f);
    await f.install('2.1.348', change(f));
    await f.grant('turn-2');
    const refused = await f.send({ childId: before.childId, message: 'refused request', intentId: 'refused_update' });
    assert.equal(refused.ok, false);
    assert.match(refused.error, /runtime (identity )?changed/u);
    // Nothing was invoked, so neither the receipt, the durable intent nor the
    // journal may call the delivery uncertain.
    assert.equal(refused.delivery, 'not-dispatched');
    assert.notEqual(refused.uncertain, true);
    assert.deepEqual(await f.stages(before.childId, 'refused request'), ['recorded', 'failed-unconfirmed:unsent']);
    const replay = await f.send({ childId: before.childId, message: 'refused request', intentId: 'refused_update' });
    assert.equal(replay.ok, false);
    assert.equal(replay.delivery, 'not-dispatched');
    assert.equal(await f.prompts(), 1);
    assert.equal((await f.read({ childId: before.childId })).child.status, 'running');
  });
}

// The real runtime and its 30-second proof cache, over a stand-in CLI and
// adapter package. The sandbox checks run; no agent process is started.
test('a cached Claude proof never outlives the signed-in account', { skip: !linux, timeout: 60_000 }, async t => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'claude-id-')));
  const home = path.join(root, 'home'), bin = path.join(root, 'system/bin');
  const versions = path.join(home, '.local/share/claude/versions');
  const adapterPackage = path.join(root, 'system/lib/node_modules/@agentclientprotocol/claude-agent-acp');
  await Promise.all([mkdir(bin, { recursive: true }), mkdir(versions, { recursive: true }),
    mkdir(path.join(home, '.claude'), { recursive: true }), mkdir(path.join(adapterPackage, 'dist'), { recursive: true })]);
  const run = { mode: 0o755 }, script = '#!/bin/sh\nprintf \'{"loggedIn":true}\'\n';
  await Promise.all([writeFile(path.join(versions, '2.1.347'), script, run), writeFile(path.join(versions, '2.1.348'), script + '#\n', run),
    writeFile(path.join(adapterPackage, 'package.json'), '{"name":"@agentclientprotocol/claude-agent-acp","version":"0.118.0"}'),
    writeFile(path.join(adapterPackage, 'dist/index.js'), '#!/usr/bin/env node\n', run), copyFile(process.execPath, path.join(bin, 'node')),
    writeFile(path.join(home, '.claude/.credentials.json'), '{}', { mode: 0o600 }), writeFile(path.join(home, '.claude/settings.json'), '{}')]);
  await chmod(path.join(bin, 'node'), 0o755);
  await symlink(path.join(adapterPackage, 'dist/index.js'), path.join(bin, 'claude-agent-acp'));
  const use = async version => { await rm(path.join(bin, 'claude'), { force: true }); await symlink(path.join(versions, version), path.join(bin, 'claude')); };
  const signIn = accountUuid => writeFile(path.join(home, '.claude.json'),
    JSON.stringify(accountUuid === null ? {} : { userID: 'user', machineID: 'machine', oauthAccount: { accountUuid } }));
  const runtime = createClaudeRuntime({ featureDir: fileURLToPath(new URL('.', import.meta.url)), coreDir: path.join(scriptsDir, 'acp'),
    home, env: { PATH: bin + ':/usr/bin:/bin' } });
  t.after(async () => { await runtime.shutdown(); await rm(root, { recursive: true, force: true }); });
  await use('2.1.347'); await signIn('account-one');
  const launched = await runtime.verifyRuntime();
  assert.equal(launched.runtimeIdentityVerified, true, 'the stand-in runtime verifies');
  await use('2.1.348');
  const updated = await runtime.verifyRuntime({ fresh: true });
  assert.equal(evaluateRuntimeUpdate(launched.updateIdentity, updated.updateIdentity).reason, null);
  // Unchanged, the proof is served from the cache: same observation, no new check.
  const credential = path.join(home, '.claude/.credentials.json');
  await chmod(credential, 0o644);
  assert.deepEqual(await runtime.verifyRuntime(), updated);
  await chmod(credential, 0o600);
  for (const [account, reason] of [['account-two', 'account-changed'], [null, 'account-evidence-unavailable'], ['account-one', null]]) {
    await signIn(account);
    const now = await runtime.verifyRuntime();
    assert.equal(evaluateRuntimeUpdate(launched.updateIdentity, now.updateIdentity).reason, reason);
    assert.equal(now.runtimeRevision === updated.runtimeRevision, account === 'account-one');
  }
});

test('a Claude prompt lost after contact stays uncertain and is never replayed', { skip: !linux }, async t => {
  const f = await fixture(t);
  const before = await start(f);
  await f.install('2.1.348');
  await f.grant('turn-2');
  const request = { childId: before.childId, message: 'vanish now', intentId: 'lost_update' };
  const lost = await f.send(request);
  assert.equal(lost.ok, false);
  assert.equal(lost.delivery, 'uncertain');
  assert.equal(await f.prompts(), 2);
  assert.ok(!(await f.stages(before.childId, 'vanish now')).some(stage => stage.endsWith(':unsent')));
  const replay = await f.send(request);
  assert.equal(replay.ok, false);
  assert.notEqual(replay.delivery, 'not-dispatched');
  assert.equal(await f.prompts(), 2);
});

test('a live Claude follow-up refuses same-version CLI/adapter tampering and version downgrades', { skip: !linux }, async t => {
  for (const [label, upgrade] of [
    ['same-version-cli-tamper', f => f.install('2.1.100', { system: { cliSha256: hash('tampered-cli') } })],
    ['same-version-adapter-tamper', f => f.install('2.1.100', { system: { adapterTreeSha256: hash('tampered-adapter') } })],
    ['cli-downgrade', f => f.install('2.1.99')],
  ]) {
    await t.test(label, async st => {
      const f = await fixture(st);
      const child = await start(f);
      await upgrade(f);
      const sent = await f.send({ childId: child.childId, message: 'follow-up after tamper or downgrade' });
      assert.equal(sent.ok, false);
      assert.equal(sent.delivery, 'not-dispatched');
    });
  }
});

const settings = (options, extra = {}) => ({ config: { ...CONFIG, modelSelectionSettings: { ...extra,
  ...(options === null ? {} : { modelPicker: { options } }) } } });
const PICKER = [{ model: MODEL, label: 'Opus' }, { model: 'sonnet', label: 'Sonnet' }];
// Nothing here changes what the selected model is or may do.
const UNRELATED_SETTINGS = [
  ['labels, descriptions and order', settings([{ model: 'sonnet', label: 'Renamed' }, { model: MODEL, label: 'Mine', description: 'new' }])],
  ['another picker row', settings([...PICKER, { model: 'haiku', label: 'Haiku' }])],
  ['how another model behaves', settings([PICKER[0], { model: 'sonnet', behavesAs: 'other-model' }])],
  ['another allowed model', settings(PICKER, { availableModels: [MODEL, 'haiku'] })],
];
const SELECTED_SETTINGS = [
  ['how the selected model behaves', settings([{ ...PICKER[0], behavesAs: 'other-model' }, PICKER[1]])],
  ['the selected model through its base name', settings([...PICKER, { model: 'opus', behavesAs: 'other-model' }])],
  ['a full model ID the selected alias may mean', settings([...PICKER, { model: 'claude-opus-5-6', behavesAs: 'other-model' }])],
  ['an allowlist without the selected model', settings(PICKER, { availableModels: ['haiku'] })],
];

for (const [name, change] of UNRELATED_SETTINGS) {
  test(`Claude keeps an approval and its live sessions when the owner changes ${name}`, { skip: !linux }, async t => {
    for (const sandboxed of [false, true]) {
      const f = await fixture(t, { sandboxed, launchUpdates: true });
      await f.install('2.1.347', settings(PICKER));
      await f.grant('turn-1b');
      const before = await start(f);
      await f.install('2.1.347', change);
      if (!sandboxed) {
        // A refresh judges the approved model, as the next launch does.
        const refresh = await f.refresh();
        assert.equal(refresh.ok, true, refresh.error);
        assert.equal(refresh.json.grantMatches, true);
        // The same approval launches again without being granted again.
        const again = await f.send({ intentId: 'second_batch' });
        assert.equal(again.ok, true, again.error);
        await f.replied(again.json.childId, 'cli 2.1.347 turn 1');
        assert.equal(f.launches(), 2);
      }
      await f.grant('turn-2');
      const sent = await f.send({ childId: before.childId, intentId: 'after_settings' });
      assert.equal(sent.ok, true, sent.error);
      assert.deepEqual(bound(await f.replied(before.childId, 'cli 2.1.347 turn 2')), bound(before));
    }
  });
}

for (const [name, change] of SELECTED_SETTINGS) {
  test(`Claude ends an approval and its live sessions when the owner changes ${name}`, { skip: !linux }, async t => {
    for (const sandboxed of [false, true]) {
      const f = await fixture(t, { sandboxed, launchUpdates: true });
      await f.install('2.1.347', settings(PICKER));
      await f.grant('turn-1b');
      const before = await start(f);
      await f.install('2.1.347', change);
      if (!sandboxed) {
        const refresh = await f.refresh();
        assert.equal(refresh.ok, true, refresh.error);
        assert.equal(refresh.json.grantMatches, false);
        const again = await f.send({ intentId: 'second_batch' });
        assert.equal(again.ok, false);
        assert.equal(again.delivery, 'not-dispatched');
        assert.equal(f.launches(), 1);
      }
      await f.grant('turn-2');
      const refused = await f.send({ childId: before.childId, message: 'refused request', intentId: 'after_settings' });
      assert.equal(refused.ok, false);
      assert.equal(refused.delivery, 'not-dispatched');
      assert.equal(await f.prompts(), 1);
    }
  });
}

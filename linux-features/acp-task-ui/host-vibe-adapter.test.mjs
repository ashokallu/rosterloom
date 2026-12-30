import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { createInMemoryTransportPair } from '../../scripts/acp/in-memory-transport.mjs';
import { AcpControlCore } from '../../scripts/acp/core.mjs';
import { assertBindingPersists } from './child-task-binding.fixture.mjs';
import { createAcpChildTaskHost } from './host-child-task-service.mjs';
import { createVibeAdapter, vibeProjectToolPermission } from './host-vibe-adapter.mjs';
import { VIBE_CATALOG_MAX_AGE_MS } from './host-vibe-catalog.mjs';
import { VIBE_FIXTURE_EFFORTS } from './host-vibe-effort.fixture.mjs';
import { observeVibeSessionAccount, vibeAccountBinding } from './host-vibe-acp-session.mjs';
import { isBeforeTransportRefusal, witnessResume } from './host-catalog-lease.mjs';
import { assertRuntimeChangeStopsSession } from "./session-runtime.fixture.mjs";

const featureDir = path.dirname(fileURLToPath(import.meta.url));
const coreDir = path.resolve(featureDir, '../../scripts/acp');
const SYNTHETIC_IDENTITY = Object.freeze({ id: 'synthetic-account' });
const SYNTHETIC_ACCOUNT = Object.freeze({ status: 'ready', plan: { kind: 'chat', name: 'synthetic-plan' } });
const CREDENTIAL_BINDING = '1'.repeat(64);
const DIGEST = Object.freeze({ admission: 'a'.repeat(64), runtime: 'b'.repeat(64),
  account: vibeAccountBinding({ identity: SYNTHETIC_IDENTITY, account: SYNTHETIC_ACCOUNT,
    credentialSource: 'vibe-home-env', credentialBindingDigest: CREDENTIAL_BINDING }), record: 'd'.repeat(64) });
const REQUESTS = Object.freeze({
  'mistral-large-4': ['high'],
  'zai-glm-5-3': ['high', 'max'],
  'zai-glm-5-3-flash': ['high', 'max'],
  'deepseek-v4-1-flash-1017': ['high', 'xhigh', 'max'],
});

function fixture() {
  const state = { calls: [], peers: [], cleanup: 'CONFIRMED_EMPTY', confined: true,
    identity: structuredClone(SYNTHETIC_IDENTITY), account: structuredClone(SYNTHETIC_ACCOUNT),
    mount: true, holdPrompt: false, requestPermission: false, nativePermission: false, projectTool: null,
    controller: null, attested: 0,
    pendingPrompt: null, permissionOutcome: null,
    outputChunks: ['synthetic reply'], usageUpdates: [], offered: structuredClone(REQUESTS), readProbe: null,
    proof: { eligible: true, confinementVerified: true, cliVersion: '3.0.4', effortCapabilities: VIBE_FIXTURE_EFFORTS,
      runtimeDigest: DIGEST.runtime, accountBindingDigest: DIGEST.account,
      runtimeRevision: DIGEST.admission },
    snapshot: { schema: 1, source: 'vibe-account-catalog', runtimeDigest: DIGEST.runtime,
      accountBindingDigest: DIGEST.account, observedAt: new Date().toISOString(),
      payload: { models: Object.entries(REQUESTS).map(([id, levels]) => ({ id, label: id,
        capabilities: { function_calling: true }, parameters: { reasoning: levels } })) } },
  };
  let promptStarted;
  const ownedTransports = new WeakSet();
  state.promptStarted = new Promise(resolve => { promptStarted = resolve; });
  const runtime = {
    nativeController() { return state.controller; },
    async verifyRuntime() { return structuredClone(state.proof); },
    async readCatalog() { return structuredClone(state.snapshot); },
    async confirmSessionAccount({ transport, core, jobId }) {
      if (!ownedTransports.has(transport) || !AcpControlCore.ownsTransport(core, transport)) {
        throw Error('VIBE_ACCOUNT_OBSERVER_UNAVAILABLE');
      }
      const result = await observeVibeSessionAccount({ core, jobId, credentialSource: 'vibe-home-env',
        credentialBindingDigest: CREDENTIAL_BINDING });
      if (result.accountBindingDigest !== state.proof.accountBindingDigest) throw Error('VIBE_ACCOUNT_BINDING_MISMATCH');
      return { confirmed: true };
    },
    async observeSessionCatalog({ transport }) {
      if (!ownedTransports.has(transport)) throw Error('VIBE_CATALOG_SESSION_UNAVAILABLE');
      return { observed: true };
    },
    async createConfinedTransport(options) {
      const pair = createInMemoryTransportPair();
      ownedTransports.add(pair.client);
      const sessionId = `vibe-fixture-${state.peers.length + 1}`;
      const offered = structuredClone(state.offered);
      let mode = 'accept-edits', model = 'mistral-large-4', thinking = 'high', writeHandler = null;
      const config = () => [
        { id: 'mode', name: 'Mode', type: 'select', currentValue: mode,
          options: ['ask', 'accept-edits'].map(value => ({ value, name: value })) },
        { id: 'model', name: 'Model', type: 'select', currentValue: model,
          options: Object.keys(offered).map(value => ({ value, name: value })) },
        { id: 'thinking', name: 'Thinking', type: 'select', currentValue: thinking,
          options: offered[model].map(value => ({ value, name: value })) },
      ];
      const reply = (id, result) => pair.agent.send({ jsonrpc: '2.0', id, result });
      const finish = frame => {
        for (const update of state.usageUpdates) pair.agent.send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } });
        for (const text of state.outputChunks) pair.agent.send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
        reply(frame.id, { stopReason: 'end_turn' });
      };
      pair.agent.onMessage(frame => {
        state.calls.push({ connection: sessionId, ...frame });
        if (frame.id === 'permission-fixture' && frame.result) {
          state.permissionOutcome = frame.result.outcome;
          finish(state.pendingPrompt); state.pendingPrompt = null;
        } else if (frame.method === 'initialize') reply(frame.id, { protocolVersion: 1,
          agentCapabilities: { sessionCapabilities: { close: {}, resume: {} } } });
        else if (frame.method === 'session/new') reply(frame.id, { sessionId, configOptions: config() });
        else if (frame.method === 'session/resume') reply(frame.id, { configOptions: config() });
        else if (frame.method === '_identity/read') reply(frame.id, structuredClone(state.identity));
        else if (frame.method === '_account/read') reply(frame.id, structuredClone(state.account));
        else if (frame.method === 'session/set_config_option') {
          if (frame.params.configId === 'mode') mode = frame.params.value;
          if (frame.params.configId === 'model') { model = frame.params.value; thinking = 'high'; }
          if (frame.params.configId === 'thinking') thinking = frame.params.value;
          reply(frame.id, { configOptions: config() });
        } else if (frame.method === 'session/prompt') {
          if (state.holdPrompt) { state.pendingPrompt = frame; promptStarted(); return; }
          if (state.readProbe) {
            const index = state.readProbe.prompts++;
            if (index < 2) {
              pair.agent.send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId,
                update: { sessionUpdate: 'tool_call', toolCallId: `read-${index}`, title: 'read_file', status: 'in_progress' } } });
              pair.agent.send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId,
                update: { sessionUpdate: 'tool_call_update', toolCallId: `read-${index}`, status: 'completed' } } });
              state.outputChunks = [state.readProbe.values[index]];
              finish(frame);
            } else {
              state.pendingPrompt = frame;
              pair.agent.send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId,
                update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'stream started' } } } });
            }
            return;
          }
          if (state.requestPermission) {
            state.pendingPrompt = frame;
            if (state.nativePermission) pair.agent.send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId,
              update: { sessionUpdate: 'tool_call', toolCallId: 'fixture-tool', kind: 'edit', status: 'in_progress',
                title: 'Write fixture', rawInput: { file_path: '/workspace/subscription-qualified-write.txt', content: 'fixture' },
                _meta: { tool_name: 'write_file', effect_kind: 'file_edit' } } } });
            else if (state.projectTool) pair.agent.send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId,
              update: { sessionUpdate: 'tool_call', toolCallId: 'fixture-tool', kind: 'other', status: 'in_progress',
                title: state.projectTool, rawInput: { operation: 'host-resource-summary' },
                _meta: { tool_name: state.projectTool, effect_kind: 'tool' } } } });
            pair.agent.send({ jsonrpc: '2.0', id: 'permission-fixture', method: 'session/request_permission',
              params: { sessionId, toolCall: state.nativePermission || state.projectTool ? { toolCallId: 'fixture-tool' }
                : { toolCallId: 'fixture-tool', kind: 'execute', status: 'pending' },
                options: [{ optionId: 'allow', name: 'Allow once', kind: 'allow_once' },
                  { optionId: 'always', name: 'Always', kind: 'allow_always' },
                  { optionId: 'reject', name: 'Reject once', kind: 'reject_once' }] } });
          } else finish(frame);
        } else if (frame.method === 'session/cancel' && state.pendingPrompt) {
          reply(state.pendingPrompt.id, { stopReason: 'cancelled' }); state.pendingPrompt = null;
        } else if (frame.method === 'session/close') reply(frame.id, {});
      });
      const send = pair.client.send.bind(pair.client);
      pair.client.send = frame => {
        send(frame);
        if (frame.method === 'session/prompt') writeHandler?.({ method: 'session/prompt', completed: true });
      };
      pair.client.onLocalWrite = handler => { writeHandler = handler; };
      pair.client.reap = async () => {
        if (state.cleanup === 'CONFIRMED_EMPTY') pair.client.close();
        return { status: state.cleanup, runRootRemoved: state.cleanup === 'CONFIRMED_EMPTY' };
      };
      const peer = { options, sessionId, sendLate() {
        pair.agent.send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'late-private-content' } } } });
      }, driftMode(value) {
        mode = value;
        pair.agent.send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId,
          update: { sessionUpdate: 'config_option_update', configOptions: config() } } });
      } };
      state.peers.push(peer);
      return { confined: state.confined, readOnlyMountVerified: state.mount,
        isolatedWorktreeMountVerified: state.mount, transport: pair.client,
        async attestExecution() { state.attested++; } };
    },
    async shutdown() { return { confirmedEmpty: state.cleanup === 'CONFIRMED_EMPTY' }; },
  };
  return { state, runtime };
}

async function ready(f, options = {}) {
  const adapter = await createVibeAdapter({ featureDir, coreDir, runtime: f.runtime, ...options });
  const discovery = await adapter.discoverModelOptions();
  assert.equal(discovery.refreshed, true, discovery.reason);
  const status = await adapter.readinessCheck();
  assert.equal(status.eligible, true, status.reason);
  return { adapter, status };
}

const selection = (status, modelId = 'deepseek-v4-1-flash-1017', effortId = 'xhigh') =>
  ({ modelId, effortId, catalogRevision: status.catalogRevision, runtimeRevision: status.runtimeRevision });
const selectedRow = f => f.state.snapshot.payload.models.find(model => model.id === 'deepseek-v4-1-flash-1017');
const offersSelected = status => status.modelOptions.some(model => model.id === 'deepseek-v4-1-flash-1017');
const start = (adapter, status, extra = {}) => adapter.createSession({ childId: 'child-1', parentTaskId: 'parent-1',
  targetMode: 'read-only', target: '/workspace', selection: selection(status), ...extra });

test('Vibe offers model discovery on a fresh host and keeps invalid runtimes unavailable', async () => {
  const f = fixture();
  const adapter = await createVibeAdapter({ featureDir, coreDir, runtime: f.runtime });
  const host = createAcpChildTaskHost({ rootDir: '/unused-vibe-discovery',
    storeFactory: () => Object.fromEntries(['create', 'appendMessage', 'setBinding', 'setStatus', 'setProgress',
      'read', 'list'].map(name => [name, async () => ({})])) });
  host.registerAgentAdapter(adapter);
  try {
    let row = (await host.eligibleAgents()).json.agents.find(agent => agent.kind === 'vibe');
    assert.equal(row.status, 'model-discovery-required');
    assert.equal(row.eligible, false);
    const refreshed = await host.refreshAgentModels({ kind: 'vibe' });
    assert.equal(refreshed.ok, true, refreshed.error);
    row = (await host.eligibleAgents()).json.agents.find(agent => agent.kind === 'vibe');
    assert.equal(row.eligible, true);
    assert.ok(row.modelOptions.length > 0);
    f.state.proof.eligible = false;
    row = (await host.eligibleAgents()).json.agents.find(agent => agent.kind === 'vibe');
    assert.equal(row.eligible, false);
    assert.equal(row.status, 'not-ready');
  } finally { await host.shutdown(); }
});

test('Vibe retains its observed catalog beyond ten minutes but rejects an account change', async t => {
  const f = fixture();
  const { adapter } = await ready(f);
  t.after(() => adapter.shutdown());
  const now = Date.now();
  t.mock.method(Date, 'now', () => now + 11 * 60_000);
  assert.equal((await adapter.readinessCheck()).eligible, true);
  f.state.proof.accountBindingDigest = 'f'.repeat(64);
  assert.equal((await adapter.readinessCheck()).eligible, false);
});

test('sending while Vibe model discovery is running waits for that discovery', async () => {
  const f = fixture();
  const previous = await ready(f);
  await previous.adapter.shutdown();

  let releaseDiscovery, discoveryStarted, prepareReadinessStarted;
  const gate = new Promise(resolve => { releaseDiscovery = resolve; });
  const started = new Promise(resolve => { discoveryStarted = resolve; });
  const prepareReadiness = new Promise(resolve => { prepareReadinessStarted = resolve; });
  const launch = f.runtime.createConfinedTransport;
  f.runtime.createConfinedTransport = async options => {
    discoveryStarted();
    await gate;
    return launch(options);
  };
  const actual = await createVibeAdapter({ featureDir, coreDir, runtime: f.runtime });
  // The host joins an in-flight discovery instead of launching a second
  // adapter call, so the second caller is observed through readiness, not
  // a second discoverModelOptions invocation. Only the prepare's readiness
  // signals; any earlier inventory probe does not.
  let watchForPrepare = false;
  const adapter = { ...actual,
    readinessCheck: (...args) => {
      if (watchForPrepare) prepareReadinessStarted();
      return actual.readinessCheck(...args);
    },
    discoverModelOptions: (...args) => actual.discoverModelOptions(...args) };
  const host = createAcpChildTaskHost({ rootDir: '/unused-vibe-overlapping-discovery',
    storeFactory: () => Object.fromEntries(['create', 'appendMessage', 'setBinding', 'setStatus', 'setProgress',
      'read', 'list'].map(name => [name, async () => ({})])) });
  host.registerAgentAdapter(adapter);
  try {
    const refresh = host.refreshAgentModels({ kind: 'vibe' });
    await started;
    watchForPrepare = true;
    const prepared = host.prepareGrant({ conversationId: 'vibe-overlap', agentKinds: ['vibe'],
      agentConfigs: [{ kind: 'vibe', ...selection(previous.status, 'mistral-large-4', 'high') }] });
    await prepareReadiness;
    // Let the prepare's readiness settle into the shared discovery join
    // before the launch is released, so both callers share one launch.
    await new Promise(resolve => setImmediate(resolve));
    releaseDiscovery();
    const [refreshResult, prepareResult] = await Promise.all([refresh, prepared]);
    assert.equal(refreshResult.ok, true, refreshResult.error);
    assert.equal(prepareResult.ok, true, prepareResult.error);
    assert.equal(f.state.peers.length, 2, 'the overlapping requests share one new Vibe launch');
    host.abortGrant({ intentId: prepareResult.json.intentId });
  } finally {
    releaseDiscovery();
    await host.shutdown();
  }
});

test('Vibe discovery publishes models with their advertised efforts', async () => {
  const f = fixture();
  f.state.snapshot.payload.models = f.state.snapshot.payload.models.filter(model => model.id !== 'deepseek-v4-1-flash-1017');
  f.state.snapshot.payload.models.find(model => model.id === 'zai-glm-5-3').parameters.reasoning = ['low'];
  const { adapter, status } = await ready(f);
  const host = createAcpChildTaskHost({ rootDir: '/unused-vibe-selectable-models',
    storeFactory: () => Object.fromEntries(['create', 'appendMessage', 'setBinding', 'setStatus', 'setProgress',
      'read', 'list'].map(name => [name, async () => ({})])) });
  host.registerAgentAdapter(adapter);
  try {
    assert.deepEqual(status.modelOptions.map(model => model.id), ['mistral-large-4', 'zai-glm-5-3', 'zai-glm-5-3-flash']);
    assert.deepEqual(status.modelOptions.find(model => model.id === 'zai-glm-5-3').effortOptions.map(option => option.id), ['low']);
    assert.ok(status.modelOptions.every(model => model.effortOptions.length > 0));
    const row = (await host.eligibleAgents()).json.agents.find(agent => agent.kind === 'vibe');
    assert.equal(row.eligible, true, row.reason);
    assert.deepEqual(row.modelOptions.map(model => model.id), status.modelOptions.map(model => model.id));
  } finally { await host.shutdown(); }

  const unavailable = fixture();
  unavailable.state.snapshot.payload.models = [];
  const adapterWithoutModels = await createVibeAdapter({ featureDir, coreDir, runtime: unavailable.runtime });
  try {
    assert.deepEqual(await adapterWithoutModels.discoverModelOptions(), { refreshed: false, reason: 'VIBE_MODELS_UNAVAILABLE' });
  } finally { await adapterWithoutModels.shutdown(); }
});

test('Vibe discovers and opens an effort added by the installed SDK', async () => {
  const f = fixture(), modelId = 'deepseek-v4-1-flash-1017', effortId = 'Future-Effort';
  f.state.proof.effortCapabilities = { ...VIBE_FIXTURE_EFFORTS,
    wireEfforts: [...VIBE_FIXTURE_EFFORTS.wireEfforts, effortId] };
  f.state.snapshot.payload.models.find(model => model.id === modelId).parameters.reasoning = ['high', effortId];
  f.state.offered[modelId] = ['high', effortId];
  const { adapter, status } = await ready(f);
  try {
    assert.deepEqual(status.modelOptions.find(model => model.id === modelId).effortOptions.map(option => option.id), ['high', effortId]);
    const child = await start(adapter, status, { selection: selection(status, modelId, effortId) });
    assert.equal(child.observedEffortId, effortId);
    assert.equal((await adapter.cancel({ childId: 'child-1', sessionId: child.sessionId, jobId: child.jobId })).reconciled, true);
  } finally { assert.equal((await adapter.shutdown()).confirmedEmpty, true); }
});

test('Vibe adapter discovers, binds, prompts and closes through the ACP core', async () => {
  const f = fixture(); const { adapter, status } = await ready(f);
  try {
    assert.deepEqual(status.modelOptions.map(row => [row.id, row.effortOptions.map(e => e.id)]), Object.entries(REQUESTS));
    const responses = [];
    const child = await start(adapter, status, { onPromptResponse: value => responses.push(value) });
    await assertBindingPersists('vibe', child);
    let writes = 0;
    const result = await adapter.sendMessage({ childId: 'child-1', sessionId: child.sessionId,
      jobId: child.jobId, text: 'fixture', onLocalWrite: () => { writes++; } });
    assert.equal(result.turnComplete, true);
    assert.equal(result.messages[0].text, 'synthetic reply');
    assert.equal(responses.length, 1);
    assert.equal(responses[0].jobId, child.jobId);
    assert.equal(responses[0].wireStopReason, 'end_turn');
    assert.equal(writes, 1);
    assert.notEqual(result.nextJobId, child.jobId);
    assert.equal((await adapter.cancel({ childId: 'child-1', sessionId: child.sessionId,
      jobId: result.nextJobId })).reconciled, true);
  } finally { assert.equal((await adapter.shutdown()).confirmedEmpty, true); }
});

test('Vibe retains the same session after a verified empty result and continues it', async () => {
  const f = fixture(); const { adapter, status } = await ready(f);
  try {
    const child = await start(adapter, status);
    const peersBefore = f.state.peers.length;
    f.state.outputChunks = [];
    const empty = await adapter.sendMessage({ childId: 'child-1', sessionId: child.sessionId,
      jobId: child.jobId, text: 'fixture empty' });
    assert.equal(empty.turnComplete, false);
    assert.equal(empty.sessionClosed, false);
    assert.equal(empty.sessionRetained, true);
    assert.equal(empty.terminalSummary.reason, 'EMPTY_RESULT');
    assert.ok(empty.nextJobId && empty.nextJobId !== child.jobId);
    assert.equal(f.state.peers.length, peersBefore, 'empty recovery does not launch a new session');
    f.state.outputChunks = ['synthetic reply'];
    const continued = await adapter.sendMessage({ childId: 'child-1', sessionId: child.sessionId,
      jobId: empty.nextJobId, text: 'continue' });
    assert.equal(continued.turnComplete, true);
    assert.equal(continued.messages[0].text, 'synthetic reply');
    assert.equal(f.state.peers.length, peersBefore);
  } finally { assert.equal((await adapter.shutdown()).confirmedEmpty, true); }
});

test('Vibe reports its session token split and labels its calculated cost as estimated', async () => {
  const f = fixture(); const { adapter, status } = await ready(f);
  try {
    const child = await start(adapter, status);
    f.state.usageUpdates = [{ sessionUpdate: 'usage_update', used: 450, size: 100000,
      cost: { amount: 0.0123, currency: 'USD' },
      _meta: { promptTokens: 1000, completionTokens: 200, cachedTokens: 800 } }];
    const result = await adapter.sendMessage({ childId: 'child-1', sessionId: child.sessionId,
      jobId: child.jobId, text: 'fixture' });
    assert.equal(result.usageObservation.update.used, 450);
    assert.deepEqual({ input: result.usageCaptured.tokens.inputTokens,
      output: result.usageCaptured.tokens.outputTokens, cache: result.usageCaptured.tokens.cacheReadTokens },
    { input: 200, output: 200, cache: 800 });
    assert.equal(result.usageUsd, 0.0123);
    assert.equal(result.usageSource, 'estimated');
  } finally { await adapter.shutdown(); }
});

test('Vibe speed measures cumulative output deltas across complete turns', async () => {
  const f = fixture();
  let time = 1000;
  const { adapter, status } = await ready(f, { clock: { now: () => { const result = time; time += 2000; return result; } } });
  try {
    const child = await start(adapter, status);
    const usage = output => [{ sessionUpdate: 'usage_update', used: 10, size: 1000,
      _meta: { promptTokens: 1000, cachedTokens: 500, completionTokens: output } }];
    f.state.usageUpdates = usage(200);
    const first = await adapter.sendMessage({ childId: 'child-1', sessionId: child.sessionId, jobId: child.jobId, text: 'first' });
    assert.deepEqual({ mean: first.usageCaptured.speed.meanTokensPerSecond,
      median: first.usageCaptured.speed.medianTokensPerSecond, count: first.usageCaptured.speed.requestCount,
      method: first.usageCaptured.speed.method },
    { mean: 100, median: 100, count: 1, method: 'vibe-turn-window-v1' });
    f.state.usageUpdates = usage(320);
    const second = await adapter.sendMessage({ childId: 'child-1', sessionId: child.sessionId, jobId: first.nextJobId, text: 'second' });
    assert.deepEqual({ mean: second.usageCaptured.speed.meanTokensPerSecond,
      median: second.usageCaptured.speed.medianTokensPerSecond, count: second.usageCaptured.speed.requestCount },
    { mean: 80, median: 80, count: 2 });
    f.state.usageUpdates = [];
    const missing = await adapter.sendMessage({ childId: 'child-1', sessionId: child.sessionId, jobId: second.nextJobId, text: 'missing usage' });
    assert.equal(missing.usageCaptured, undefined);
    f.state.usageUpdates = usage(500);
    const rebase = await adapter.sendMessage({ childId: 'child-1', sessionId: child.sessionId, jobId: missing.nextJobId, text: 'rebase' });
    assert.equal(rebase.usageCaptured.speed, undefined, 'a missing observation must not assign multiple turns of tokens to one turn');
    f.state.usageUpdates = usage(600);
    const next = await adapter.sendMessage({ childId: 'child-1', sessionId: child.sessionId, jobId: rebase.nextJobId, text: 'next' });
    assert.equal(next.usageCaptured.speed.requestCount, 3);
    assert.equal(next.usageCaptured.speed.medianTokensPerSecond, 60);
  } finally { await adapter.shutdown(); }
});

test('Vibe reports between-turn output with the prior job and without its content', async () => {
  const f = fixture(); const { adapter, status } = await ready(f);
  const chunks = [], notices = [];
  try {
    const child = await start(adapter, status, { onOutputChunk: text => { chunks.push(text); },
      onUnexpectedOutput: notice => { notices.push(notice); } });
    const result = await adapter.sendMessage({ childId: 'child-1', sessionId: child.sessionId,
      jobId: child.jobId, text: 'fixture' });
    assert.equal(result.turnComplete, true);
    f.state.peers.at(-1).sendLate();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(notices, [{ reason: 'BETWEEN_TURNS_OUTPUT', jobId: child.jobId }]);
    assert.deepEqual(chunks, ['synthetic reply']);
  } finally { assert.equal((await adapter.shutdown()).confirmedEmpty, true); }
});

test('catalog provenance drift refuses discovery before configuration or prompt', async () => {
  for (const mutate of [
    f => { f.state.snapshot.runtimeDigest = 'e'.repeat(64); },
    f => { f.state.snapshot.accountBindingDigest = 'e'.repeat(64); },
    f => { f.state.snapshot.observedAt = new Date(Date.now() + 60_000).toISOString(); },
  ]) {
    const f = fixture(); mutate(f);
    const adapter = await createVibeAdapter({ featureDir, coreDir, runtime: f.runtime });
    assert.equal((await adapter.discoverModelOptions()).refreshed, false);
    assert.equal(f.state.peers.length, 1);
    assert.equal(f.state.calls.some(frame => ['session/set_config_option', 'session/prompt'].includes(frame.method)), false);
    assert.equal((await adapter.readinessCheck()).eligible, false);
    await adapter.shutdown();
  }
  const unavailable = fixture(); unavailable.state.proof.runtimeDigest = null;
  await assert.rejects(createVibeAdapter({ featureDir, coreDir, runtime: unavailable.runtime }), /VIBE_RUNTIME_UNAVAILABLE/u);
  assert.equal(unavailable.state.peers.length, 0);
});

test('a catalog changed by the newly launched session prevents configuration and prompting', async () => {
  const f = fixture(); const { adapter, status } = await ready(f);
  const observe = f.runtime.observeSessionCatalog;
  f.runtime.observeSessionCatalog = async options => {
    await observe(options);
    selectedRow(f).provider = 'changed-synthetic-route';
  };
  const priorCalls = f.state.calls.length;
  try {
    await assert.rejects(start(adapter, status), /VIBE_CATALOG_CHANGED/u);
    assert.equal(f.state.calls.slice(priorCalls).some(frame =>
      ['session/set_config_option', 'session/prompt'].includes(frame.method)), false);
  } finally { await adapter.shutdown(); }
});

test('a different live account prevents configuration and prompting', async () => {
  const f = fixture(); const { adapter, status } = await ready(f);
  f.state.identity.id = 'different-synthetic-account';
  const priorCalls = f.state.calls.length;
  try {
    await assert.rejects(start(adapter, status), /VIBE_ACCOUNT_BINDING_MISMATCH/u);
    assert.equal(f.state.calls.slice(priorCalls).some(frame =>
      ['session/set_config_option', 'session/prompt'].includes(frame.method)), false);
  } finally { await adapter.shutdown(); }
});

test('changed catalog identity invalidates an old selection even when visible efforts stay the same', async () => {
  const f = fixture(); const { adapter, status } = await ready(f);
  try {
    selectedRow(f).aliases = ['another-alias'];
    assert.equal(offersSelected(await adapter.readinessCheck()), false);
    assert.equal((await adapter.discoverModelOptions()).refreshed, true);
    const changed = await adapter.readinessCheck();
    assert.notEqual(changed.catalogRevision, status.catalogRevision);
    const count = f.state.peers.length;
    await assert.rejects(start(adapter, status), /VIBE_SELECTION_STALE/u);
    assert.equal(f.state.peers.length, count);
  } finally { await adapter.shutdown(); }
});

test('non-display catalog metadata changes invalidate a Vibe selection', async () => {
  const f = fixture(); selectedRow(f).provider = 'route-one';
  const { adapter, status } = await ready(f);
  try {
    selectedRow(f).provider = 'route-two';
    assert.equal(offersSelected(await adapter.readinessCheck()), false);
    assert.equal((await adapter.discoverModelOptions()).refreshed, true);
    const changed = await adapter.readinessCheck();
    assert.deepEqual(changed.modelOptions, status.modelOptions);
    assert.notEqual(changed.catalogRevision, status.catalogRevision);
    await assert.rejects(start(adapter, status), /VIBE_SELECTION_STALE/u);
  } finally { await adapter.shutdown(); }
});

test('the child host preserves the account-bound Vibe catalog revision', async () => {
  const f = fixture(); const { adapter, status } = await ready(f);
  const host = createAcpChildTaskHost({ rootDir: '/unused-vibe-adapter-fixture',
    storeFactory: () => Object.fromEntries(['create', 'appendMessage', 'setBinding', 'setStatus', 'setProgress',
      'read', 'list'].map(name => [name, async () => ({})])) });
  host.registerAgentAdapter(adapter);
  try {
    const row = (await host.eligibleAgents()).json.agents.find(agent => agent.kind === 'vibe');
    assert.equal(row.eligible, true);
    assert.equal(row.catalogRevision, status.catalogRevision);
    assert.equal(row.capabilities.isolatedWorktree, true);
    const child = await start(adapter, row);
    assert.equal((await adapter.cancel({ childId: 'child-1', sessionId: child.sessionId, jobId: child.jobId })).reconciled, true);
  } finally { await host.shutdown(); }
});

test('a refreshed selector catalog retires an in-flight session startup', async () => {
  const f = fixture(); const { adapter, status } = await ready(f);
  const originalLaunch = f.runtime.createConfinedTransport;
  let signalLaunch, releaseLaunch;
  const launched = new Promise(resolve => { signalLaunch = resolve; });
  const gate = new Promise(resolve => { releaseLaunch = resolve; });
  f.runtime.createConfinedTransport = async options => {
    const result = await originalLaunch(options);
    if (options.childId) { signalLaunch(); await gate; }
    return result;
  };
  const pending = start(adapter, status);
  try {
    await launched;
    f.state.offered['deepseek-v4-1-flash-1017'] = ['high', 'max'];
    f.state.snapshot.payload.models.find(model => model.id === 'deepseek-v4-1-flash-1017').parameters.reasoning = ['high', 'max'];
    assert.equal((await adapter.discoverModelOptions()).refreshed, true);
    assert.notEqual((await adapter.readinessCheck()).catalogRevision, status.catalogRevision);
  } finally { releaseLaunch(); }
  try {
    await assert.rejects(pending, /VIBE_(?:SELECTION_STALE|CATALOG_CHANGED)/u);
    assert.equal(f.state.calls.some(frame => frame.method === 'session/prompt'), false);
  } finally { await adapter.shutdown(); }
});

test('mutating the caller selection during startup does not change the bound model', async () => {
  const f = fixture(); const { adapter, status } = await ready(f);
  const originalLaunch = f.runtime.createConfinedTransport;
  let signalLaunch, releaseLaunch;
  const launched = new Promise(resolve => { signalLaunch = resolve; });
  const gate = new Promise(resolve => { releaseLaunch = resolve; });
  f.runtime.createConfinedTransport = async options => {
    const result = await originalLaunch(options);
    if (options.childId) { signalLaunch(); await gate; }
    return result;
  };
  const selected = selection(status);
  const pending = start(adapter, status, { selection: selected });
  try {
    await launched;
    selected.modelId = 'mistral-large-4'; selected.effortId = 'high';
  } finally { releaseLaunch(); }
  try {
    const child = await pending;
    assert.equal(child.observedModelId, 'deepseek-v4-1-flash-1017');
    assert.equal(child.observedEffortId, 'xhigh');
    await adapter.cancel({ childId: 'child-1', sessionId: child.sessionId, jobId: child.jobId });
  } finally { await adapter.shutdown(); }
});

test('the child host refuses a malformed Vibe catalog revision', async () => {
  const f = fixture(); const { adapter } = await ready(f);
  const host = createAcpChildTaskHost({ rootDir: '/unused-vibe-invalid-revision',
    storeFactory: () => Object.fromEntries(['create', 'appendMessage', 'setBinding', 'setStatus', 'setProgress',
      'read', 'list'].map(name => [name, async () => ({})])) });
  host.registerAgentAdapter({ ...adapter, readinessCheck: async () => ({ ...await adapter.readinessCheck(),
    catalogRevision: 'not-a-digest' }) });
  try {
    const row = (await host.eligibleAgents()).json.agents.find(agent => agent.kind === 'vibe');
    assert.equal(row.eligible, false);
    assert.match(row.reason, /catalog revision/u);
  } finally { await host.shutdown(); }
});

test('a saved Vibe readiness row cannot bypass an account change', async () => {
  const f = fixture(); const { adapter } = await ready(f);
  let saved = null, reads = 0;
  const cache = { async read() { reads++; return saved; }, async save(_kind, value) {
    if (value.readiness) saved = { readiness: value.readiness, readinessObservedAt: new Date().toISOString() };
    return true;
  }, async delete() {} };
  const hostOptions = { rootDir: '/unused-vibe-saved-readiness', readinessCache: cache,
    storeFactory: () => Object.fromEntries(['create', 'appendMessage', 'setBinding', 'setStatus', 'setProgress',
      'read', 'list'].map(name => [name, async () => ({})])) };
  const first = createAcpChildTaskHost(hostOptions); first.registerAgentAdapter(adapter);
  const second = createAcpChildTaskHost(hostOptions); second.registerAgentAdapter(adapter);
  try {
    assert.equal((await first.eligibleAgents()).json.agents[0].eligible, true);
    assert.ok(saved?.readiness, 'the first host must produce a reusable-looking cache row');
    f.state.proof.accountBindingDigest = 'e'.repeat(64);
    assert.equal((await second.eligibleAgents()).json.agents[0].eligible, false);
    assert.ok(reads > 0, 'the second host must consult its readiness cache');
  } finally { await second.shutdown(); await first.shutdown(); }
});

test('a cached Vibe picker cannot start a task after the account changes', async () => {
  const f = fixture();
  const originalVerify = f.runtime.verifyRuntime, originalLaunch = f.runtime.createConfinedTransport;
  let cached;
  f.runtime.verifyRuntime = async ({ fresh = false } = {}) => {
    if (fresh || !cached) cached = await originalVerify();
    return structuredClone(cached);
  };
  f.runtime.createConfinedTransport = async options => {
    await f.runtime.verifyRuntime({ fresh: true });
    return originalLaunch(options);
  };
  const { adapter, status } = await ready(f);
  try {
    f.state.proof.accountBindingDigest = 'e'.repeat(64);
    assert.equal((await adapter.readinessCheck()).eligible, true, 'a cached picker may remain visible briefly');
    await assert.rejects(start(adapter, status), /VIBE_RUNTIME_UNAVAILABLE/u);
    assert.equal(f.state.calls.some(frame => frame.method === 'session/prompt'), false);
  } finally { await adapter.shutdown(); }
});

test('Vibe rediscovery adopts an upgraded system runtime and rejects an old selection', async () => {
  const f = fixture(); const { adapter, status } = await ready(f);
  try {
    f.state.proof.cliVersion = '3.1.0';
    f.state.proof.runtimeDigest = 'e'.repeat(64);
    f.state.proof.runtimeRevision = 'f'.repeat(64);
    f.state.snapshot.runtimeDigest = f.state.proof.runtimeDigest;
    assert.equal((await adapter.readinessCheck()).eligible, false);
    assert.equal((await adapter.discoverModelOptions()).refreshed, true);
    assert.equal((await adapter.readinessCheck()).installedCliVersion, '3.1.0');
    await assert.rejects(start(adapter, status), /VIBE_SELECTION_STALE/u);
  } finally { await adapter.shutdown(); }
});

test('a non-finite discovery clock cannot keep the Vibe catalog eligible', async t => {
  const f = fixture(); const { adapter } = await ready(f);
  const clock = t.mock.method(Date, 'now', () => NaN);
  try { assert.equal((await adapter.readinessCheck()).eligible, false); }
  finally { clock.mock.restore(); await adapter.shutdown(); }
});

test('a Vibe discovery lease expires by monotonic elapsed time', async t => {
  let tick = 1_000_000_000n;
  const clock = t.mock.method(process.hrtime, 'bigint', () => tick);
  let adapter;
  try {
    const f = fixture(); ({ adapter } = await ready(f));
    tick += BigInt(VIBE_CATALOG_MAX_AGE_MS) * 1_000_000n;
    assert.equal((await adapter.readinessCheck()).eligible, false);
  } finally { clock.mock.restore(); await adapter?.shutdown(); }
});

test('unsupported efforts and invalid writable targets are refused before creating a transport', async () => {
  const f = fixture(); const { adapter, status } = await ready(f);
  try {
    const count = f.state.peers.length;
    await assert.rejects(start(adapter, status, { selection: selection(status, 'mistral-large-4', 'max') }), /VIBE_SELECTION_STALE/u);
    await assert.rejects(start(adapter, status, { targetMode: 'isolated-worktree' }), /VIBE_TARGET_MODE_UNSUPPORTED/u);
    await assert.rejects(start(adapter, status, { targetMode: 'current-branch' }), /VIBE_TARGET_MODE_UNSUPPORTED/u);
    await assert.rejects(adapter.resolveTarget({ targetMode: 'explore' }), /VIBE_TARGET_MODE_UNSUPPORTED/u);
    assert.equal(f.state.peers.length, count);
  } finally { await adapter.shutdown(); }
});

test('a mode drift refuses the prompt and never reaches the peer', async () => {
  const f = fixture(); const { adapter, status } = await ready(f);
  try {
    const child = await start(adapter, status); f.state.peers.at(-1).driftMode('accept-edits');
    await Promise.resolve(); await Promise.resolve();
    await assert.rejects(adapter.sendMessage({ childId: 'child-1', sessionId: child.sessionId,
      jobId: child.jobId, text: 'fixture' }), /VIBE_MODE_ECHO_MISMATCH/u);
    assert.equal(f.state.calls.some(frame => frame.method === 'session/prompt'), false);
  } finally { await adapter.shutdown(); }
});

test('an active Vibe prompt is cancelled and its scope is reconciled', async () => {
  const f = fixture(); const { adapter, status } = await ready(f);
  try {
    const child = await start(adapter, status); f.state.holdPrompt = true;
    const pending = adapter.sendMessage({ childId: 'child-1', sessionId: child.sessionId,
      jobId: child.jobId, text: 'fixture' });
    await f.state.promptStarted;
    const cancelled = await adapter.cancel({ childId: 'child-1', sessionId: child.sessionId, jobId: child.jobId });
    const result = await pending;
    assert.equal(cancelled.reconciled, true);
    assert.equal(result.cancelled, true);
    assert.equal(result.turnComplete, false);
  } finally { await adapter.shutdown(); }
});

test('an unconfirmed scope stays owned until a later cleanup succeeds', async () => {
  const f = fixture(); const { adapter, status } = await ready(f);
  await start(adapter, status);
  f.state.cleanup = 'UNCONFIRMED';
  assert.equal((await adapter.shutdown()).confirmedEmpty, false);
  f.state.cleanup = 'CONFIRMED_EMPTY';
  assert.equal((await adapter.shutdown()).confirmedEmpty, true);
});

test('an unverified read-only mount is reaped and never prompted', async () => {
  const f = fixture(); const { adapter, status } = await ready(f);
  try {
    f.state.mount = false;
    await assert.rejects(start(adapter, status), /VIBE_CONFINEMENT_UNVERIFIED/u);
    assert.equal(f.state.calls.some(frame => frame.method === 'session/prompt'), false);
  } finally { assert.equal((await adapter.shutdown()).confirmedEmpty, true); }
});

test('read-only Vibe refuses a tool permission request', async () => {
  const f = fixture(); const { adapter, status } = await ready(f);
  try {
    const child = await start(adapter, status); f.state.requestPermission = true;
    f.state.projectTool = 'codex-project-tools_host_diagnostics';
    const result = await adapter.sendMessage({ childId: 'child-1', sessionId: child.sessionId,
      jobId: child.jobId, text: 'fixture' });
    assert.equal(result.turnComplete, true);
    assert.deepEqual(f.state.permissionOutcome, { outcome: 'selected', optionId: 'reject' });
  } finally { await adapter.shutdown(); }
});

test('a granted Vibe read-only project approves only the exact host diagnostics call', async () => {
  const f = fixture(); const { adapter, status } = await ready(f);
  const diagnostics = { request: async () => ({ ok: true, result: { fixture: true } }), close: async () => ({ closed: true }) };
  try {
    const child = await start(adapter, status, { projectRoot: '/private/vibe-project', diagnostics });
    assert.equal(f.state.peers.at(-1).options.diagnostics, diagnostics);
    f.state.requestPermission = true;
    f.state.projectTool = 'codex-project-tools_host_diagnostics';
    const result = await adapter.sendMessage({ childId: 'child-1', sessionId: child.sessionId,
      jobId: child.jobId, text: 'fixture' });
    assert.equal(result.turnComplete, true);
    assert.deepEqual(f.state.permissionOutcome, { outcome: 'selected', optionId: 'allow' });
  } finally { await adapter.shutdown(); }
});

test('a Vibe read-only project can use its managed shell', async () => {
  const f = fixture(); const { adapter, status } = await ready(f);
  const diagnostics = { request: async () => ({ ok: true, result: { fixture: true } }), close: async () => ({ closed: true }) };
  try {
    const child = await start(adapter, status, { projectRoot: '/private/vibe-project', diagnostics });
    f.state.requestPermission = true;
    f.state.projectTool = 'mcp_codex_project_tools.shell';
    const result = await adapter.sendMessage({ childId: 'child-1', sessionId: child.sessionId,
      jobId: child.jobId, text: 'fixture' });
    assert.equal(result.turnComplete, true);
    assert.deepEqual(f.state.permissionOutcome, { outcome: 'selected', optionId: 'allow' });
  } finally { await adapter.shutdown(); }
});

test('Vibe diagnostics refuse projectless session shapes before launch', async () => {
  const f = fixture(); const { adapter, status } = await ready(f);
  const diagnostics = { request: async () => ({ ok: false, reason: 'denied' }), close: async () => ({ closed: true }) };
  const count = f.state.peers.length;
  try {
    await assert.rejects(start(adapter, status, { diagnostics }), /ACP_DIAGNOSTICS_PROJECT_REQUIRED/u);
    assert.equal(f.state.peers.length, count);
  } finally { await adapter.shutdown(); }
});

test('an isolated Vibe session uses its recorded worktree and approves only this request', async () => {
  const f = fixture(); const { adapter, status } = await ready(f);
  const target = '/private/vibe-fixture-worktree';
  const worktree = { path: target, lifecycleState: 'active' };
  const diagnostics = { request: async () => ({ ok: true }), close: async () => ({ closed: true }) };
  try {
    const selected = selection(status);
    const child = await start(adapter, status, { targetMode: 'isolated-worktree', target, worktree,
      projectRoot: '/private/vibe-project', diagnostics, selection: selected });
    const launch = f.state.peers.at(-1).options;
    assert.equal(launch.target, target);
    assert.deepEqual(launch.worktree, worktree);
    assert.deepEqual(launch.selection, { ...selected, toolNetworkDisabled: false });
    assert.equal(launch.diagnostics, diagnostics);
    f.state.requestPermission = true;
    const result = await adapter.sendMessage({ childId: 'child-1', sessionId: child.sessionId,
      jobId: child.jobId, text: 'fixture' });
    assert.equal(result.turnComplete, true);
    assert.deepEqual(f.state.permissionOutcome, { outcome: 'selected', optionId: 'allow' });
  } finally { assert.equal((await adapter.shutdown()).confirmedEmpty, true); }
});

test('Vibe project diagnostics permission cannot borrow another job or tool', () => {
  const job = { jobId: 'job-1', sessionId: 'session-1', stopIntent: 'NONE' };
  const update = { sessionUpdate: 'tool_call', toolCallId: 'tool-1', kind: 'other', status: 'in_progress',
    rawInput: { operation: 'host-resource-summary' },
    _meta: { tool_name: 'codex-project-tools_host_diagnostics', effect_kind: 'tool' } };
  const permission = { sessionId: job.sessionId, toolCall: { toolCallId: 'tool-1' },
    options: [{ optionId: 'allow', name: 'Allow once', kind: 'allow_once' },
      { optionId: 'reject', name: 'Reject once', kind: 'reject_once' }] };
  const approved = new Set();
  assert.equal(vibeProjectToolPermission({ permission, job,
    updates: [{ jobId: job.jobId, update }], approved }), 'allow');
  assert.equal(vibeProjectToolPermission({ permission, job,
    updates: [{ jobId: job.jobId, update }], approved }), null);
  assert.equal(vibeProjectToolPermission({ permission, job,
    updates: [{ jobId: 'other-job', update }], approved: new Set() }), null);
  assert.equal(vibeProjectToolPermission({ permission, job,
    updates: [{ jobId: job.jobId, update: { ...update, _meta: { ...update._meta, tool_name: 'codex-project-tools_shell' } } }],
    approved: new Set() }), null);
  // Vibe 3.0.4's real session journal names its managed MCP tool this way.
  assert.equal(vibeProjectToolPermission({ permission, job,
    updates: [{ jobId: job.jobId, update: { ...update, _meta: { ...update._meta,
      tool_name: 'mcp_codex_project_tools.host_diagnostics' } } }], approved: new Set() }), 'allow');
  const remote = { ...update, _meta: { ...update._meta,
    tool_name: 'mcp_context7_remote.resolve-library-id' } };
  assert.equal(vibeProjectToolPermission({ permission, job,
    updates: [{ jobId: job.jobId, update: remote }], approved: new Set(),
    ownerMcpServers: ['context7_remote'] }), 'allow');
  assert.equal(vibeProjectToolPermission({ permission, job,
    updates: [{ jobId: job.jobId, update: remote }], approved: new Set(),
    ownerMcpServers: ['parallel-search'] }), null);
  assert.equal(vibeProjectToolPermission({ permission, job,
    updates: [{ jobId: job.jobId, update: remote }], approved: new Set() }), null);
  const docs = { ...update, _meta: { ...update._meta,
    tool_name: 'mcp_openai_developer_docs.search' } };
  assert.equal(vibeProjectToolPermission({ permission, job,
    updates: [{ jobId: job.jobId, update: docs }], approved: new Set(),
    ownerMcpServers: ['openaiDeveloperDocs'] }), 'allow');
});

test('a Vibe turn waits for durable output acknowledgement before succeeding', async () => {
  const f = fixture(); const { adapter, status } = await ready(f);
  let signalOutput, releaseOutput;
  const observed = new Promise(resolve => { signalOutput = resolve; });
  const gate = new Promise(resolve => { releaseOutput = resolve; });
  try {
    const child = await start(adapter, status, { onOutputChunk() { signalOutput(); return gate; } });
    const pending = adapter.sendMessage({ childId: 'child-1', sessionId: child.sessionId,
      jobId: child.jobId, text: 'fixture' });
    await observed;
    const timeout = Symbol('waiting'); let timer;
    const early = await Promise.race([pending, new Promise(resolve => { timer = setTimeout(() => resolve(timeout), 25); })]);
    clearTimeout(timer);
    assert.equal(early, timeout, 'the turn returned before its output acknowledgement');
    releaseOutput();
    assert.equal((await pending).turnComplete, true);
  } finally { releaseOutput(); await adapter.shutdown(); }
});

test('failed Vibe output persistence does not report a successful turn', async () => {
  const f = fixture(); const { adapter, status } = await ready(f);
  try {
    const child = await start(adapter, status, { onOutputChunk() { return Promise.reject(Error('fixture output failure')); } });
    await assert.rejects(adapter.sendMessage({ childId: 'child-1', sessionId: child.sessionId,
      jobId: child.jobId, text: 'fixture' }), /fixture output failure/u);
  } finally { await adapter.shutdown(); }
});

test('a failed output waits for other outstanding acknowledgements before returning', async () => {
  const f = fixture(); const { adapter, status } = await ready(f);
  f.state.outputChunks = ['first', 'second'];
  let signalSecond, releaseSecond;
  const secondObserved = new Promise(resolve => { signalSecond = resolve; });
  const secondDone = new Promise(resolve => { releaseSecond = resolve; });
  try {
    const child = await start(adapter, status, { onOutputChunk(text) {
      if (text === 'first') return Promise.reject(Error('fixture output failure'));
      signalSecond(); return secondDone;
    } });
    const pending = adapter.sendMessage({ childId: 'child-1', sessionId: child.sessionId,
      jobId: child.jobId, text: 'fixture' });
    await secondObserved;
    const timeout = Symbol('waiting'); let timer;
    const early = await Promise.race([pending.then(() => 'resolved', () => 'rejected'),
      new Promise(resolve => { timer = setTimeout(() => resolve(timeout), 25); })]);
    clearTimeout(timer);
    assert.equal(early, timeout, 'failure returned while another output acknowledgement remained pending');
    releaseSecond();
    await assert.rejects(pending, /fixture output failure/u);
  } finally { releaseSecond(); await adapter.shutdown(); }
});

test('a paused Vibe route sends no prompt', async () => {
  const f = fixture(); const { adapter, status } = await ready(f);
  try {
    const child = await start(adapter, status);
    await assert.rejects(adapter.sendMessage({ childId: 'child-1', sessionId: child.sessionId,
      jobId: child.jobId, text: 'fixture', assertPromptRouteNotPaused() { throw Error('ROUTE_PAUSED'); } }), /ROUTE_PAUSED/u);
    assert.equal(f.state.calls.some(frame => frame.method === 'session/prompt'), false);
  } finally { await adapter.shutdown(); }
});

test('shutdown during preflight prevents a later transport launch', async () => {
  const f = fixture(); const { adapter, status } = await ready(f);
  const previousRead = f.runtime.readCatalog;
  let signalEntered, unblock;
  const entered = new Promise(resolve => { signalEntered = resolve; });
  const gate = new Promise(resolve => { unblock = resolve; });
  f.runtime.readCatalog = async () => { signalEntered(); await gate; return previousRead(); };
  const count = f.state.peers.length;
  const pending = start(adapter, status);
  try {
    await entered;
    assert.equal((await adapter.shutdown({ deadlineMs: 1000 })).confirmedEmpty, false);
  } finally { unblock(); }
  await assert.rejects(pending, /VIBE_ADAPTER_CLOSING/u);
  assert.equal(f.state.peers.length, count, 'no runtime launch may begin after shutdown');
});

test('a transport returned after shutdown is reaped before any session is created', async () => {
  const f = fixture(); const { adapter, status } = await ready(f);
  const originalLaunch = f.runtime.createConfinedTransport;
  let signalLaunch, releaseLaunch;
  const launched = new Promise(resolve => { signalLaunch = resolve; });
  const gate = new Promise(resolve => { releaseLaunch = resolve; });
  f.runtime.createConfinedTransport = async options => {
    const result = await originalLaunch(options);
    if (options.childId) { signalLaunch(); await gate; }
    return result;
  };
  const pending = start(adapter, status);
  try {
    await launched;
    assert.equal((await adapter.shutdown({ deadlineMs: 1000 })).confirmedEmpty, false);
  } finally { releaseLaunch(); }
  await assert.rejects(pending, /VIBE_ADAPTER_CLOSING/u);
  assert.equal(f.state.calls.filter(frame => frame.connection === f.state.peers.at(-1).sessionId).length, 0);
  assert.equal((await adapter.shutdown()).confirmedEmpty, true);
});

test('a returned transport without a reap capability leaves shutdown unconfirmed', async () => {
  const f = fixture(); const { adapter, status } = await ready(f);
  f.runtime.createConfinedTransport = async () => ({ confined: true, readOnlyMountVerified: true, transport: {} });
  await assert.rejects(start(adapter, status), /VIBE_CONFINEMENT_UNVERIFIED/u);
  assert.equal((await adapter.shutdown({ deadlineMs: 1000 })).confirmedEmpty, false);
});

test('shutdown remains bounded when the runtime does not finish cleanup', async () => {
  const f = fixture(); const { adapter, status } = await ready(f);
  await start(adapter, status);
  f.runtime.shutdown = () => new Promise(() => {});
  const timeout = Symbol('shutdown-timeout');
  let timer;
  const result = await Promise.race([adapter.shutdown({ deadlineMs: 1000 }),
    new Promise(resolve => { timer = setTimeout(() => resolve(timeout), 1800); })]);
  clearTimeout(timer);
  assert.notEqual(result, timeout, 'shutdown must honor its deadline');
  assert.equal(result.confirmedEmpty, false);
});

test('shutdown deadline does not grow when the wall clock moves backward', async t => {
  const f = fixture(); const { adapter, status } = await ready(f);
  await start(adapter, status);
  let signalRuntime, releaseRuntime;
  const runtimeStarted = new Promise(resolve => { signalRuntime = resolve; });
  f.runtime.shutdown = () => new Promise(resolve => { releaseRuntime = resolve; signalRuntime(); });
  const wall = Date.now(); let calls = 0;
  const clock = t.mock.method(Date, 'now', () => calls++ === 0 ? wall : wall - 3_600_000);
  let result, pending;
  try {
    pending = adapter.shutdown({ deadlineMs: 1000 });
    await runtimeStarted;
    const timeout = Symbol('shutdown-timeout'); let timer;
    result = await Promise.race([pending, new Promise(resolve => { timer = setTimeout(() => resolve(timeout), 1800); })]);
    clearTimeout(timer);
    if (result === timeout) { releaseRuntime({ confirmedEmpty: false }); await pending; }
    assert.notEqual(result, timeout, 'wall-clock rollback extended the shutdown deadline');
    assert.equal(result.confirmedEmpty, false);
  } finally { clock.mock.restore(); releaseRuntime?.({ confirmedEmpty: false }); }
});

test('Vibe can resume a prior sessionId without a new session/new', async () => {
  const f = fixture();
  const adapter = await createVibeAdapter({ featureDir, coreDir, runtime: f.runtime });
  try {
    assert.equal((await adapter.discoverModelOptions()).refreshed, true);
    const ready = await adapter.readinessCheck();
    const selection = { modelId: ready.modelOptions[0].id, effortId: ready.modelOptions[0].effortOptions[0].id,
      runtimeRevision: ready.runtimeRevision, catalogRevision: ready.catalogRevision };
    const first = await adapter.createSession({ childId: 'vibe-resume-source', parentTaskId: 'vibe-parent',
      targetMode: 'read-only', target: '/workspace', selection });
    const resumed = await adapter.resumeSession({ childId: 'vibe-resume-target', sessionId: first.sessionId,
      parentTaskId: 'vibe-parent', targetMode: 'read-only', target: '/workspace', selection });
    assert.equal(resumed.resumed, true);
    assert.equal(resumed.sessionId, first.sessionId);
    await assert.rejects(adapter.resumeSession({ childId: 'vibe-resume-bad', sessionId: '',
      parentTaskId: 'vibe-parent', targetMode: 'read-only', target: '/workspace', selection }), /prior sessionId/);
    const staleResume = { childId: 'vibe-resume-stale', sessionId: 'saved-session', parentTaskId: 'vibe-parent', targetMode: 'read-only', target: '/workspace',
      selection: { ...selection, runtimeRevision: 'f'.repeat(64) } };
    // Refused before it asked for a transport, so the host may retry the claim.
    await assert.rejects(adapter.resumeSession(staleResume), error => /VIBE_SELECTION_STALE/.test(error.message) &&
      isBeforeTransportRefusal(error));
    // Once an accepted resume asks for its transport, a later failure is not such a refusal.
    await assert.rejects(witnessResume(async () => {
      await adapter.resumeSession({ ...staleResume, selection: selection });
      throw Error('after launch');
    })(), error => error.message === 'after launch' && !isBeforeTransportRefusal(error));
  } finally { assert.equal((await adapter.shutdown()).confirmedEmpty, true); }
});

test('Vibe readinessCheck forwards fresh: true while defaulting to cached verification', async () => {
  const f = fixture();
  const seenFresh = [];
  const baseVerify = f.runtime.verifyRuntime;
  f.runtime.verifyRuntime = async (options) => {
    seenFresh.push(options?.fresh === true);
    return baseVerify(options);
  };
  const { adapter } = await ready(f);
  try {
    seenFresh.length = 0;
    await adapter.readinessCheck();
    await adapter.readinessCheck({ fresh: true });
    assert.equal(seenFresh[0], false);
    assert.ok(seenFresh.includes(true));
  } finally { assert.equal((await adapter.shutdown()).confirmedEmpty, true); }
});

test('a Vibe session is not prompted after its installed runtime changes', async () => {
  const f = fixture(); const { adapter, status } = await ready(f);
  try {
    const child = await start(adapter, status);
    await assertRuntimeChangeStopsSession(adapter, { childId: 'child-1', ...child }, {
      change: runtimeRevision => { f.state.proof.runtimeRevision = runtimeRevision; },
      prompts: () => f.state.calls.filter(frame => frame.method === 'session/prompt').length });
  } finally { await adapter.shutdown(); }
});

const changeOtherModels = f => {
  const { models } = f.state.snapshot.payload;
  models[0].provider = 'moved-route';
  models[0].aliases = ['another-alias'];
  models.push({ ...structuredClone(models[0]), id: 'added-later', label: 'added-later', aliases: [] });
  selectedRow(f).label = 'renamed by the provider';
};

test('changes to other Vibe models keep the selected model through launch, prompts and a refresh', async () => {
  const f = fixture(); const { adapter, status } = await ready(f);
  const observe = f.runtime.observeSessionCatalog;
  let changed = false;
  // The launched session itself fetches the changed catalog.
  f.runtime.observeSessionCatalog = async options => {
    const result = await observe(options);
    if (!changed) { changed = true; changeOtherModels(f); }
    return result;
  };
  try {
    const child = await start(adapter, status);
    assert.equal(changed, true);
    const prompt = async jobId => {
      const turn = await adapter.sendMessage({ childId: 'child-1', sessionId: child.sessionId, jobId, text: 'synthetic' });
      assert.equal(turn.turnComplete, true);
      return turn.nextJobId;
    };
    const next = await prompt(child.jobId);
    // Before a refresh only the model that changed is withdrawn.
    const remaining = await adapter.readinessCheck();
    assert.equal(remaining.eligible, true);
    assert.equal(offersSelected(remaining), true);
    assert.equal(remaining.modelOptions.length, status.modelOptions.length - 1);
    assert.notEqual(remaining.catalogRevision, status.catalogRevision);
    const second = await adapter.createSession({ childId: 'child-2', parentTaskId: 'parent-1', targetMode: 'read-only',
      target: '/workspace', selection: selection(remaining) });
    await adapter.cancel({ childId: 'child-2', sessionId: second.sessionId, jobId: second.jobId });
    assert.equal((await adapter.discoverModelOptions()).refreshed, true);
    const last = await prompt(next);
    selectedRow(f).provider = 'moved-route';
    await assert.rejects(prompt(last), /VIBE_SELECTION_STALE/u);
  } finally { await adapter.shutdown(); }
});

test('a Vibe refresh keeps the catalog revision when no offered model changed', async () => {
  const f = fixture(); const { adapter, status } = await ready(f);
  try {
    f.state.snapshot.payload.models.reverse();
    f.state.snapshot.payload.models.push({ id: '', label: '' });
    assert.equal((await adapter.readinessCheck()).catalogRevision, status.catalogRevision);
  } finally { await adapter.shutdown(); }
});

test('removing the selected Vibe model or giving its name to another row withdraws the selection', async () => {
  for (const change of [
    models => { models[0].aliases = ['deepseek-v4-1-flash-1017']; },
    models => { models.splice(models.findIndex(model => model.id === 'deepseek-v4-1-flash-1017'), 1); },
  ]) {
    const f = fixture(); const { adapter, status } = await ready(f);
    try {
      change(f.state.snapshot.payload.models);
      assert.equal(offersSelected(await adapter.readinessCheck()), false);
      await assert.rejects(start(adapter, status), /VIBE_SELECTION_STALE/u);
    } finally { await adapter.shutdown(); }
  }
});

test('Vibe identifies each offered model by its own entry, account and runtime', async () => {
  const f = fixture(); const { adapter, status } = await ready(f);
  const chosen = 'deepseek-v4-1-flash-1017', other = status.modelOptions.find(model => model.id !== chosen).id;
  const refresh = async () => {
    assert.equal((await adapter.discoverModelOptions()).refreshed, true);
    return adapter.readinessCheck();
  };
  try {
    assert.deepEqual(Object.keys(status.modelIdentities), status.modelOptions.map(model => model.id));
    assert.equal(Object.values(status.modelIdentities).every(value => /^[0-9a-f]{64}$/u.test(value)), true);
    changeOtherModels(f);
    const remaining = await adapter.readinessCheck();
    assert.equal(remaining.modelIdentities[chosen], status.modelIdentities[chosen]);
    assert.deepEqual(Object.keys(remaining.modelIdentities), remaining.modelOptions.map(model => model.id));
    const refreshed = await refresh();
    assert.notEqual(refreshed.catalogRevision, status.catalogRevision);
    assert.equal(refreshed.modelIdentities[chosen], status.modelIdentities[chosen]);
    assert.notEqual(refreshed.modelIdentities[other], status.modelIdentities[other]);
    selectedRow(f).provider = 'moved-route';
    const moved = await refresh();
    assert.deepEqual(moved.modelOptions.find(model => model.id === chosen).effortOptions,
      status.modelOptions.find(model => model.id === chosen).effortOptions, 'the visible efforts hide the change');
    assert.notEqual(moved.modelIdentities[chosen], status.modelIdentities[chosen]);
    f.state.proof.accountBindingDigest = 'f'.repeat(64);
    const signedOut = await adapter.readinessCheck();
    assert.equal(signedOut.eligible, false);
    assert.deepEqual(signedOut.modelIdentities, {});
  } finally { await adapter.shutdown(); }
});

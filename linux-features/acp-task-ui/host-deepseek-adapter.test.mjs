import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createInMemoryTransportPair } from '../../scripts/acp/in-memory-transport.mjs';
import { createDeepSeekAdapter, deepSeekUsageLocator } from './host-deepseek-adapter.mjs';
import { createDeepSeekPromptBudget } from './host-deepseek-prompt-budget.mjs';
import { TESTED_ACP_VERSIONS } from './host-system-runtime.mjs';
import { DISPATCH_ACK_TIMEOUT_MS } from './host-release-contracts.mjs';
import { createAcpChildTaskHost } from './host-child-task-service.mjs';
import { createChildTransferLedger } from './host-child-transfer-ledger.mjs';
import { isBeforeTransportRefusal, witnessResume } from './host-catalog-lease.mjs';
import { createChildTaskStore } from './child-task-store-v2.mjs';
import { assertRuntimeChangeStopsSession } from "./session-runtime.fixture.mjs";

const featureDir = path.dirname(fileURLToPath(import.meta.url));
const coreDir = path.resolve(featureDir, '../../scripts/acp');
const revision = 'a'.repeat(64);
const runtimeDigest = 'b'.repeat(64);
function fixture({ holdPrompt = false, wrongEcho = false, stopReason = 'end_turn', controller = null,
  writerScopeController = null, onBeginPrompt = null, customChoices = false, childHomesRoot = null,
  delayedCustom = false } = {}) {
  const transports = [], calls = [], reaps = [], launches = [], peers = [];
  let changed = false, prompts = 0;
  const runtime = {
    nativeController: () => controller,
    verifyRuntime: async () => ({ eligible: true, runtimeIdentityVerified: true, sandboxConfigured: true,
      cliVersion: '0.3.0-rc.4', runtimeDigest,
      runtimeRevision: changed ? 'c'.repeat(64) : revision }),
    createConfinedTransport: async launchOptions => {
      launches.push(launchOptions);
      if (childHomesRoot && launchOptions.childId)
        await mkdir(path.join(childHomesRoot, launchOptions.childId), { recursive: true, mode: 0o700 });
      const budget = createDeepSeekPromptBudget();
      const pair = createInMemoryTransportPair(); transports.push(pair.client);
      let model = JSON.stringify(['deepseek-official', wrongEcho ? 'deepseek-v4-pro' : 'deepseek-flash']), effort = 'high', prompt;
      let customReady = !delayedCustom || launchOptions.discovery;
      const sessionId = 'deepseek-session-' + transports.length;
      peers.push({ agent: pair.agent, sessionId });
      const options = () => [
        { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: model,
          options: [
            ...['deepseek-flash', 'deepseek-v4-pro'].map(id => ({ value: JSON.stringify(['deepseek-official', id]), name: id })),
            ...(customChoices && customReady ? ['fixture-one', 'fixture-two'].map(id => ({ value: JSON.stringify([id, 'same-model']), name: 'same-model' })) : []),
          ] },
        ...(customChoices && JSON.parse(model)[0] === 'fixture-two' ? [] : [
        { id: 'reasoning_effort', name: 'Effort', category: 'thought_level', type: 'select', currentValue: effort,
          options: (customChoices && JSON.parse(model)[0] === 'fixture-one'
            ? ['', 'high'] : ['off', 'low', 'high', 'max']).map(value => ({ value, name: value || 'Provider default' })) },
        ]),
      ];
      const reply = (frame, result) => pair.agent.send({ jsonrpc: '2.0', id: frame.id, result });
      pair.agent.onMessage(frame => {
        calls.push(frame);
        if (frame.method === 'initialize') reply(frame, { protocolVersion: 1, authMethods: [],
          agentCapabilities: { sessionCapabilities: { close: {}, resume: {} } } });
        else if (frame.method === 'session/new') reply(frame, { sessionId, configOptions: options() });
        else if (frame.method === 'session/resume') reply(frame, { configOptions: options() });
        else if (frame.method === 'session/set_config_option') {
          if (!wrongEcho) {
            if (frame.params.configId === 'model') {
              model = frame.params.value;
              customReady = true;
              effort = customChoices && JSON.parse(model)[0] === 'fixture-one' ? '' : 'high';
            }
            else effort = frame.params.value;
          }
          reply(frame, { configOptions: options() });
        } else if (frame.method === 'session/prompt') {
          assert.equal(budget.reserve(), true, 'adapter binds its prompt before invoking ACP');
          prompts++; prompt = frame;
          if (!holdPrompt) {
            pair.agent.send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId,
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'native response' } } } });
            reply(frame, { stopReason });
          }
        } else if (frame.method === 'session/cancel' && prompt) reply(prompt, { stopReason: 'cancelled' });
        else if (frame.method === 'session/close') reply(frame, {});
      });
      pair.client.reap = async options => { reaps.push(options); pair.client.close(); return { status: 'CONFIRMED_EMPTY', runRootRemoved: true }; };
      return { confined: true, transport: pair.client, brokerSnapshot: () => ({ requests: prompts }),
        ...(customChoices ? { providerConfigDigests: { 'fixture-one': '1'.repeat(64), 'fixture-two': '2'.repeat(64) } } : {}),
        usageHome: '/host/deepseek-usage-home',
        ...(writerScopeController === null || launchOptions.discovery ? {} : { writerScopeController }),
        attestExecution: async () => controller?.observe({ type: 'execution' }),
        beginPrompt: async (jobId, beforeOpen) => { await onBeginPrompt?.(jobId); await beforeOpen?.(); return budget.begin(jobId); },
        endPrompt: token => budget.end(token),
        revokeBrokerRequests: () => { budget.revoke(); calls.push('broker-revoked'); } };
    },
    shutdown: async () => { transports.forEach(t => t.close()); return { confirmedEmpty: true }; },
  };
  return { runtime, calls, transports, reaps, launches, get prompts() { return prompts; }, change: () => { changed = true; },
    emitLate() { const { agent, sessionId } = peers.at(-1); agent.send({ jsonrpc: '2.0', method: 'session/update',
      params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'late-private-content' } } } }); } };
}
async function prepared(options) {
  const f = fixture(options);
  const adapter = await createDeepSeekAdapter({ featureDir, coreDir, runtime: f.runtime });
  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  const ready = await adapter.readinessCheck();
  assert.equal(ready.eligible, true);
  assert.deepEqual(ready.verifiedRuntimeInputs, { provider: 'deepseek-official', runtimeDigest });
  const selection = { modelId: 'deepseek-flash', effortId: 'high', catalogRevision: ready.catalogRevision, runtimeRevision: ready.runtimeRevision };
  return { f, adapter, selection };
}

test('DeepSeek passes the selected tool network setting to the confined runtime', async t => {
  const { f, adapter, selection } = await prepared();
  t.after(() => adapter.shutdown());
  const start = await adapter.createSession({ childId: 'offline-tool-fixture', targetMode: 'read-only',
    target: '/workspace', selection: { ...selection, toolNetworkDisabled: true } });
  assert.ok(start.sessionId);
  const launched = f.launches.find(options => options.childId === 'offline-tool-fixture');
  assert.equal(launched.selection.toolNetworkDisabled, true);
});

test('selected DeepSeek discovers its catalog immediately with its startup proof and no prompt', async t => {
  const f = fixture(), checks = [], events = [];
  const verify = f.runtime.verifyRuntime;
  let startupProof;
  f.runtime.verifyRuntime = async options => { checks.push(options); const result = await verify(options);
    if (options?.fresh === true) startupProof = result; return result; };
  f.runtime.createStartupDiscoveryTransport = async proof => {
    assert.equal(proof, startupProof);
    return f.runtime.createConfinedTransport({ discovery: true });
  };
  const adapter = await createDeepSeekAdapter({ featureDir, coreDir, runtime: f.runtime,
    eagerStartupDiscovery: true, onStartupDiscovery: (...event) => events.push(event) });
  t.after(() => adapter.shutdown());
  assert.equal(checks.filter(check => check?.fresh === true).length, 2);
  assert.equal(f.launches.length, 1);
  assert.equal(f.launches[0].discovery, true);
  assert.equal(f.prompts, 0);
  assert.equal((await adapter.readinessCheck()).eligible, true);
  assert.deepEqual(events, [['begin'], ['settled', true]]);
});

test('failed DeepSeek startup discovery remains visible without exposing exception content', async t => {
  const f = fixture(), events = [];
  f.runtime.createConfinedTransport = async () => { throw Error('fixture private exception'); };
  const adapter = await createDeepSeekAdapter({ featureDir, coreDir, runtime: f.runtime,
    eagerStartupDiscovery: true, onStartupDiscovery: (...event) => events.push(event) });
  t.after(() => adapter.shutdown());
  const ready = await adapter.readinessCheck();
  assert.deepEqual(events, [['begin'], ['settled', false]]);
  assert.equal(ready.eligible, false);
  assert.equal(ready.status, 'model-discovery-required');
  assert.match(ready.reason, /model discovery failed/);
  assert.doesNotMatch(ready.reason, /private exception/);
});

test('DeepSeek keeps discovered models available across the normal cache window', async t => {
  const { adapter } = await prepared();
  t.after(() => adapter.shutdown());
  const now = Date.now();
  let elapsed = 11 * 60_000;
  t.mock.method(Date, 'now', () => now + elapsed);
  assert.equal((await adapter.readinessCheck()).eligible, true);
  elapsed = 25 * 60 * 60_000;
  const expired = await adapter.readinessCheck();
  assert.equal(expired.eligible, false);
  assert.equal(expired.confinementVerified, true);
});

test('DeepSeek reports late output and observes a rejected asynchronous persistence callback', async t => {
  const { f, adapter, selection } = await prepared();
  t.after(() => adapter.shutdown());
  let resolveOutput, calls = 0; const notices = [];
  const output = new Promise(resolve => { resolveOutput = resolve; });
  const session = await adapter.createSession({ childId: 'output-rejection', targetMode: 'read-only',
    target: '/workspace', selection, onOutputChunk: () => ++calls === 1 ? output : Promise.reject(Error('synthetic persistence failure')),
    onUnexpectedOutput: notice => notices.push(notice) });
  const pending = adapter.sendMessage({ childId: 'output-rejection', ...session, text: 'first' });
  let settled = false; pending.then(() => { settled = true; }, () => { settled = true; });
  await new Promise(resolve => setImmediate(resolve));
  try { assert.equal(calls, 1); assert.equal(settled, false); } finally { resolveOutput(); }
  const first = await pending;
  assert.equal(first.turnComplete, true);
  assert.equal(calls, 1);
  f.emitLate();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(notices, [{ reason: 'BETWEEN_TURNS_OUTPUT', jobId: session.jobId }]);
  assert.equal(calls, 1);
  const followUp = await adapter.sendMessage({ childId: 'output-rejection', ...session,
    jobId: first.nextJobId, text: 'follow-up' });
  assert.equal(calls, 2);
  assert.equal(followUp.turnComplete, false);
});

test('the adapter declares a dispatch acknowledgement window of its own', async () => {
  const { adapter } = await prepared({});
  assert.ok(Number.isSafeInteger(adapter.dispatchAckTimeoutMs), 'the adapter declares its own dispatch window');
  assert.ok(adapter.dispatchAckTimeoutMs > DISPATCH_ACK_TIMEOUT_MS,
    'the prompt path re-verifies the frozen dependency closure, so its window must exceed the shared default');
});
test('DeepSeek drains pending output before closing an incomplete turn', async t => {
  const { f, adapter, selection } = await prepared({ stopReason: 'max_tokens' });
  t.after(() => adapter.shutdown());
  let acknowledge, observed;
  const output = new Promise(resolve => { acknowledge = resolve; });
  const received = new Promise(resolve => { observed = resolve; });
  const session = await adapter.createSession({ childId: 'output-drain', targetMode: 'read-only',
    target: '/workspace', selection, onOutputChunk: () => { observed(); return output; } });
  const reapsBefore = f.reaps.length;
  const pending = adapter.sendMessage({ childId: 'output-drain', ...session, text: 'first' });
  let settled = false; pending.then(() => { settled = true; }, () => { settled = true; });
  try {
    await received;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(settled, false);
    assert.equal(f.reaps.length, reapsBefore, 'the transport stays open while output persistence is pending');
  } finally { acknowledge(); }
  const result = await pending;
  assert.equal(result.turnComplete, false);
  assert.equal(result.terminalSummary.completeness, 'INCOMPLETE');
  assert.equal(result.messages[0].text, 'native response');
  assert.equal(result.cleanupComplete, true);
  assert.equal(result.sessionClosed, true);
});

test('DeepSeek changes and resets effort on one advertised ACP session', async t => {
  const { f, adapter, selection } = await prepared();
  t.after(() => adapter.shutdown());
  const childId = 'deepseek-effort-fixture';
  const session = await adapter.createSession({ childId, targetMode: 'read-only', target: '/workspace', selection });
  const control = { childId, sessionId: session.sessionId, jobId: session.jobId, authorize: () => true };
  // Stale identity is reported before the requested effort is judged.
  for (const stale of [{ sessionId: 'stale-session' }, { jobId: 'stale-job' }]) {
    for (const effortId of ['unavailable', 'max']) {
      const refused = await adapter.setSessionEffort({ ...control, ...stale, effortId });
      assert.equal(refused.outcome, 'not-idle', JSON.stringify({ ...stale, effortId }));
    }
  }
  const unsupported = await adapter.setSessionEffort({ ...control, effortId: 'unavailable' });
  assert.equal(unsupported.outcome, 'unsupported');
  const changed = await adapter.setSessionEffort({ ...control, effortId: 'max' });
  assert.equal(changed.outcome, 'confirmed');
  assert.equal(changed.observedEffortId, 'max');
  const result = await adapter.sendMessage({ ...control, text: 'Fixture continuation' });
  assert.equal(result.turnComplete, true);
  const reset = await adapter.setSessionEffort({ ...control, jobId: result.nextJobId, effortId: null });
  assert.equal(reset.observedEffortId, 'high');
  assert.equal(reset.sessionId, session.sessionId);
  assert.equal(f.calls.filter(call => call.method === 'session/new').length, 2);
  assert.equal(f.prompts, 1);
});

test('discovery uses the native selectors and never submits a prompt', async () => {
  const { f, adapter } = await prepared();
  try {
    const ready = await adapter.readinessCheck();
    assert.equal(ready.eligible, true); assert.deepEqual(ready.modelOptions.map(row => row.id), ['deepseek-flash', 'deepseek-v4-pro']);
    assert.equal(f.calls.some(row => row.method === 'session/set_config_option' && row.params.value === JSON.stringify(['deepseek-official', 'deepseek-v4-pro'])), true);
    assert.equal(f.prompts, 0); assert.ok(f.transports.every(t => t.closed));
    assert.ok(f.reaps.every(options => options?.allowEscalated !== true));
  } finally { assert.equal((await adapter.shutdown()).confirmedEmpty, true); }
});

test('custom models with the same name select their own provider and native default effort', async () => {
  const f = fixture({ customChoices: true });
  const adapter = await createDeepSeekAdapter({ featureDir, coreDir, runtime: f.runtime });
  try {
    assert.equal((await adapter.discoverModelOptions()).refreshed, true);
    const ready = await adapter.readinessCheck();
    const custom = ready.modelOptions.filter(row => row.id.startsWith('fixture-'));
    assert.deepEqual(custom.map(row => row.id), ['fixture-one/same-model', 'fixture-two/same-model']);
    assert.equal(custom[0].effortOptions[0].id, 'provider-default');
    assert.deepEqual(custom[1].effortOptions, [{ id: 'provider-default', label: 'Provider default' }]);
    for (const [index, row] of custom.entries()) {
      const childId = `custom-${index}`;
      const selection = { modelId: row.id, effortId: 'provider-default',
        catalogRevision: ready.catalogRevision, runtimeRevision: ready.runtimeRevision };
      const session = await adapter.createSession({ childId, targetMode: 'read-only', target: '/workspace', selection });
      assert.equal(session.provider, `fixture-${index ? 'two' : 'one'}`);
      const launch = f.launches.at(-1);
      assert.equal(launch.upstreamModelId, 'same-model');
      assert.equal(launch.providerId, session.provider);
      assert.equal(launch.providerConfigDigest, (index ? '2' : '1').repeat(64));
      const control = { childId, sessionId: session.sessionId, jobId: session.jobId, authorize: () => true };
      const switched = await adapter.setSessionEffort({ ...control, effortId: 'high' });
      if (index === 0) {
        assert.equal(switched.observedEffortId, 'high');
        const reset = await adapter.setSessionEffort({ ...control, effortId: null });
        assert.equal(reset.observedEffortId, 'provider-default');
      } else {
        assert.equal(switched.outcome, 'unsupported');
      }
      assert.equal((await adapter.sendMessage({ childId, ...session, text: 'fixture' })).turnComplete, true);
      await adapter.cancel({ childId, ...session });
    }
    assert.ok(f.calls.some(frame => frame.method === 'session/set_config_option' &&
      frame.params.configId === 'reasoning_effort' && frame.params.value === ''));
    assert.equal(JSON.stringify(custom).includes('providerConfigDigest'), false);
  } finally { await adapter.shutdown(); }
});

test('a custom model that appears after native credential initialization is selected without prompting early', async t => {
  const f = fixture({ customChoices: true, delayedCustom: true });
  const adapter = await createDeepSeekAdapter({ featureDir, coreDir, runtime: f.runtime });
  t.after(() => adapter.shutdown());
  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  const ready = await adapter.readinessCheck(), start = f.calls.length;
  const selection = { modelId: 'fixture-one/same-model', effortId: 'provider-default',
    catalogRevision: ready.catalogRevision, runtimeRevision: ready.runtimeRevision };
  const session = await adapter.createSession({ childId: 'delayed-fixture', targetMode: 'read-only', target: '/workspace', selection });
  const modelSets = f.calls.slice(start).filter(frame => frame.method === 'session/set_config_option' && frame.params.configId === 'model');
  assert.deepEqual(modelSets.map(frame => JSON.parse(frame.params.value)[0]), ['deepseek-official', 'fixture-one']);
  assert.equal(session.provider, 'fixture-one');
  assert.equal(f.prompts, 0);
});

test('the child-task host can start and follow up on a selected custom DeepSeek model', async t => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'ds-custom-child-'));
  const f = fixture({ customChoices: true, childHomesRoot: path.join(rootDir, 'session-homes') });
  const adapter = await createDeepSeekAdapter({ featureDir, coreDir, runtime: f.runtime });
  const host = createAcpChildTaskHost({ rootDir, storeFactory: createChildTaskStore });
  host.registerAgentAdapter(adapter);
  t.after(async () => { await host.shutdown(); await rm(rootDir, { recursive: true, force: true }); });
  const refreshed = await host.refreshAgentModels({ kind: 'deepseek' });
  assert.equal(refreshed.ok, true, refreshed.error);
  const agentConfig = { kind: 'deepseek', modelId: 'fixture-one/same-model', effortId: 'provider-default',
    catalogRevision: refreshed.json.catalogRevision, runtimeRevision: refreshed.json.runtimeRevision };
  const request = { conversationId: 'fixture-parent', agentKind: 'deepseek', targetMode: 'read-only',
    projectRoot: rootDir, intentId: 'fixture-intent-one', completion: 'settled',
    agentConfig, message: 'First fixture prompt' };
  const grant = await host.commitOwnerDirectSend(request);
  assert.equal(grant.ok, true, grant.error);
  const started = await host.send({ ...request, ownerDirectToken: grant.json.ownerDirectToken });
  assert.equal(started.ok, true, started.error);
  assert.equal(started.json.routeHealth.status, 'selected');
  const follow = { ...request, childId: started.json.childId, intentId: 'fixture-intent-two', message: 'Second fixture prompt' };
  const followGrant = await host.commitOwnerDirectSend(follow);
  assert.equal(followGrant.ok, true, followGrant.error);
  const followed = await host.send({ ...follow, ownerDirectToken: followGrant.json.ownerDirectToken });
  assert.equal(followed.ok, true, followed.error);
  assert.equal(followed.json.routeHealth.status, 'selected');
  assert.equal(f.prompts, 2);
  const saved = (await createChildTaskStore({ rootDir }).read({ childId: started.json.childId })).child;
  assert.equal(saved.binding.provider, 'fixture-one');
  assert.equal(saved.binding.model, 'fixture-one/same-model');
  assert.equal(saved.binding.runtimeDigest, runtimeDigest);
  const ledger = createChildTransferLedger({ rootDir });
  for (const intentId of ['fixture-intent-one', 'fixture-intent-two']) {
    const intent = await ledger.readSendIntent('fixture-parent', intentId);
    assert.equal(intent.settlementRoute.provider, 'fixture-one');
  }
});
test('DeepSeek readiness exposes the verified provider and runtime digest', async () => {
  const f = fixture();
  const adapter = await createDeepSeekAdapter({ featureDir, coreDir, runtime: f.runtime });
  const calls = [];
  const verify = f.runtime.verifyRuntime;
  f.runtime.verifyRuntime = async options => { calls.push(options); return verify(options); };
  try {
    const ready = await adapter.readinessCheck();
    assert.deepEqual(calls, [{ fresh: false }]);
    assert.deepEqual(ready.verifiedRuntimeInputs, { provider: 'deepseek-official', runtimeDigest });
    assert.deepEqual(Object.keys(ready.verifiedRuntimeInputs).sort(), ['provider', 'runtimeDigest']);
    assert.equal(Object.isFrozen(ready.verifiedRuntimeInputs), true);
    assert.equal(ready.runtimeIdentityVerified, true);
    assert.equal(ready.eligible, false);
    assert.equal(ready.status, 'model-discovery-required');
    assert.equal(f.prompts, 0);
    assert.equal(f.launches.length, 0);
  } finally { assert.equal((await adapter.shutdown()).confirmedEmpty, true); }
});
test('DeepSeek readiness withholds runtime identity for failed, stale, malformed, or ineligible proofs', async () => {
  const f = fixture();
  const adapter = await createDeepSeekAdapter({ featureDir, coreDir, runtime: f.runtime });
  const valid = await f.runtime.verifyRuntime({ fresh: true });
  const cases = [
    ['failed', async () => { throw Error('fixture verification failed'); }],
    ['ineligible', async () => ({ ...valid, eligible: false })],
    ['stale runtime revision', async () => ({ ...valid, runtimeRevision: 'c'.repeat(64) })],
    ['stale digest', async () => ({ ...valid, runtimeDigest: 'c'.repeat(64) })],
    ['missing digest', async () => ({ ...valid, runtimeDigest: undefined })],
    ['malformed digest', async () => ({ ...valid, runtimeDigest: 'not-a-digest' })],
    ['unverified identity', async () => ({ ...valid, runtimeIdentityVerified: false })],
    ['unconfigured sandbox', async () => ({ ...valid, sandboxConfigured: false })],
  ];
  try {
    for (const [name, verify] of cases) {
      f.runtime.verifyRuntime = verify;
      const ready = await adapter.readinessCheck();
      assert.equal(ready.verifiedRuntimeInputs, null, name);
      assert.equal(ready.runtimeIdentityVerified, false, name);
      assert.equal(ready.confinementVerified, false, name);
      assert.equal(ready.eligible, false, name);
      assert.equal(ready.status, 'not-ready', name);
    }
    assert.equal(f.prompts, 0);
    assert.equal(f.launches.length, 0);
  } finally { assert.equal((await adapter.shutdown()).confirmedEmpty, true); }
});
test('DeepSeek hides a discovered catalog when its sandbox is unavailable', async () => {
  const f = fixture();
  const adapter = await createDeepSeekAdapter({ featureDir, coreDir, runtime: f.runtime });
  try {
    assert.equal((await adapter.discoverModelOptions()).refreshed, true);
    const verify = f.runtime.verifyRuntime;
    f.runtime.verifyRuntime = async options => ({ ...await verify(options), sandboxConfigured: false });
    const ready = await adapter.readinessCheck();
    assert.equal(ready.eligible, false);
    assert.equal(ready.confinementVerified, false);
    assert.equal(ready.runtimeRevision, null);
    assert.deepEqual(ready.modelOptions, []);
  } finally { assert.equal((await adapter.shutdown()).confirmedEmpty, true); }
});
test('DeepSeek does not expose runtime inputs without a valid initial runtime revision', async () => {
  const f = fixture();
  const verify = f.runtime.verifyRuntime;
  f.runtime.verifyRuntime = async options => ({ ...await verify(options), runtimeRevision: undefined });
  const adapter = await createDeepSeekAdapter({ featureDir, coreDir, runtime: f.runtime });
  try {
    assert.equal((await adapter.discoverModelOptions()).refreshed, true);
    const ready = await adapter.readinessCheck();
    assert.equal(ready.eligible, false);
    assert.equal(ready.verifiedRuntimeInputs, null);
    assert.equal(ready.runtimeRevision, null);
  } finally { assert.equal((await adapter.shutdown()).confirmedEmpty, true); }
});
test('discovery reuses the launch verification and rejects a runtime change', async () => {
  for (const changeDuringLaunch of [false, true]) {
    const f = fixture();
    const verify = f.runtime.verifyRuntime;
    const launch = f.runtime.createConfinedTransport;
    const checks = [];
    f.runtime.verifyRuntime = async options => { checks.push(options.fresh); return verify(options); };
    f.runtime.createConfinedTransport = async options => {
      await f.runtime.verifyRuntime({ fresh: true });
      if (changeDuringLaunch) f.change();
      return launch(options);
    };
    const adapter = await createDeepSeekAdapter({ featureDir, coreDir, runtime: f.runtime });
    checks.length = 0;
    try {
      const result = await adapter.discoverModelOptions();
      assert.equal(result.refreshed, !changeDuringLaunch);
      if (changeDuringLaunch) assert.match(result.reason, /runtime changed/);
      assert.deepEqual(checks, changeDuringLaunch ? [false, true, false] : [false, true, false, true]);
      assert.equal(f.prompts, 0);
      assert.equal(f.reaps.length, 1);
      assert.ok(f.transports.every(transport => transport.closed));
    } finally { assert.equal((await adapter.shutdown()).confirmedEmpty, true); }
  }
});

test('DeepSeek rediscovers an upgraded system runtime and rejects the previous selection', async () => {
  const f = fixture();
  const adapter = await createDeepSeekAdapter({ featureDir, coreDir, runtime: f.runtime });
  try {
    assert.equal((await adapter.discoverModelOptions()).refreshed, true);
    const previous = await adapter.readinessCheck();
    const verify = f.runtime.verifyRuntime;
    f.runtime.verifyRuntime = async options => ({ ...await verify(options), cliVersion: '0.3.0',
      runtimeRevision: 'c'.repeat(64), runtimeDigest: 'd'.repeat(64) });
    assert.equal((await adapter.readinessCheck()).eligible, false);
    assert.equal((await adapter.discoverModelOptions()).refreshed, true);
    assert.equal((await adapter.readinessCheck()).runtimeRevision, 'c'.repeat(64));
    await assert.rejects(adapter.createSession({ childId: 'old-runtime', targetMode: 'read-only', target: '/workspace',
      selection: { modelId: 'deepseek-flash', effortId: 'high', catalogRevision: previous.catalogRevision,
        runtimeRevision: previous.runtimeRevision } }), /stale/);
  } finally { assert.equal((await adapter.shutdown()).confirmedEmpty, true); }
});
test('a confined DeepSeek session passes its fresh verification to the runtime launch', async () => {
  const { f, adapter, selection } = await prepared();
  const verify = f.runtime.verifyRuntime;
  let freshProof, checks = 0;
  f.runtime.verifyRuntime = async options => {
    const result = await verify(options);
    if (options.fresh) { freshProof = result; checks++; }
    return result;
  };
  let receivedProof;
  const startupPhases = [];
  f.runtime.createConfinedTransportWithProof = async (options, proof) => {
    receivedProof = proof;
    return f.runtime.createConfinedTransport(options);
  };
  try {
    await adapter.createSession({ childId: 'fresh-proof', targetMode: 'read-only', target: '/workspace', selection,
      onStartupPhase: phase => startupPhases.push(phase) });
    assert.equal(checks, 1);
    assert.equal(receivedProof, freshProof);
    assert.deepEqual(startupPhases, ['runtime-verification-begin', 'adapter-transport-begin',
      'acp-initialize-begin', 'acp-session-begin', 'acp-configuration-begin']);
  } finally { assert.equal((await adapter.shutdown()).confirmedEmpty, true); }
});
test('read-only DeepSeek sessions pass the host diagnostics capability into the confined runtime', async () => {
  const { f, adapter, selection } = await prepared();
  const diagnostics = { request: async () => ({ ok: true, result: {} }), close: async () => ({ closed: true }) };
  try {
    await adapter.createSession({ childId: 'diagnostics', targetMode: 'read-only', target: '/workspace',
      projectRoot: featureDir, selection, diagnostics });
    assert.equal(f.launches.at(-1).diagnostics, diagnostics);
    assert.equal(f.launches.at(-1).projectRoot, featureDir);
  } finally { assert.equal((await adapter.shutdown()).confirmedEmpty, true); }
});
test('DeepSeek requires an absolute project for diagnostics and passes it to a writer', async () => {
  const { f, adapter, selection } = await prepared();
  const diagnostics = { request: async () => ({ ok: true, result: {} }), close: async () => ({ closed: true }) };
  try {
    const before = f.launches.length;
    await assert.rejects(adapter.createSession({ childId: 'missing-project', targetMode: 'read-only',
      target: '/workspace', selection, diagnostics }), /ACP_DIAGNOSTICS_PROJECT_REQUIRED/);
    assert.equal(f.launches.length, before);
    await adapter.createSession({ childId: 'writable-project', targetMode: 'isolated-worktree', target: '/exact/clone',
      worktree: { path: '/exact/clone', lifecycleState: 'active' }, projectRoot: featureDir, selection, diagnostics });
    assert.equal(f.launches.at(-1).diagnostics, diagnostics);
  } finally { assert.equal((await adapter.shutdown()).confirmedEmpty, true); }
});
test('DeepSeek catalogs preserve runtime revisions through session creation', async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'deepseek-host-catalog-'));
  const f = fixture();
  const adapter = await createDeepSeekAdapter({ featureDir, coreDir, runtime: f.runtime });
  const host = createAcpChildTaskHost({ rootDir, storeFactory: createChildTaskStore });
  host.registerAgentAdapter(adapter);
  try {
    const refreshed = await host.refreshAgentModels({ kind: 'deepseek' });
    assert.equal(refreshed.ok, true, refreshed.error);
    assert.deepEqual(refreshed.json.modelOptions.map(model => [model.id, model.effortOptions.map(effort => effort.id)]),
      [['deepseek-flash', ['off', 'low', 'high', 'max']], ['deepseek-v4-pro', ['off', 'low', 'high', 'max']]]);
    const ready = await adapter.readinessCheck();
    assert.equal(ready.expectedCliVersion, TESTED_ACP_VERSIONS.deepseek.cli);
    assert.equal(ready.installedCliVersion, '0.3.0-rc.4');
    assert.equal(ready.modelDiscovery.source, 'acp-session-config');
    assert.equal(ready.catalogRevision, refreshed.json.catalogRevision);
    for (const modelId of ['deepseek-flash', 'deepseek-v4-pro']) {
      const worktree = { path: '/exact/host-owned-clone', lifecycleState: 'active' };
      const selection = { modelId, effortId: 'max', catalogRevision: refreshed.json.catalogRevision,
        runtimeRevision: refreshed.json.runtimeRevision };
      const childId = 'host-catalog-' + modelId;
      const session = await adapter.createSession({ childId, targetMode: 'isolated-worktree',
        target: worktree.path, worktree, selection });
      assert.equal(session.observedModelId, modelId);
      assert.equal(session.observedEffortId, 'max');
      assert.equal(f.launches.at(-1).target, worktree.path);
      assert.equal((await adapter.cancel({ childId, ...session })).reconciled, true);
      const before = f.launches.length;
      await assert.rejects(adapter.createSession({ childId: childId + '-stale', targetMode: 'isolated-worktree',
        target: worktree.path, worktree, selection: { ...selection, catalogRevision: '0'.repeat(64) } }),
      /selection or target is stale/);
      assert.equal(f.launches.length, before, 'mutated host revisions must fail before transport creation');
    }
    assert.equal(f.prompts, 0);
  } finally {
    assert.equal((await host.shutdown()).confirmedEmpty, true);
    await rm(rootDir, { recursive: true, force: true });
  }
});
test('Flash Max accepts only the host-bound active clone as their writable target', async () => {
  for (const modelId of ['deepseek-flash']) {
    const { f, adapter, selection } = await prepared();
    const worktree = { path: '/exact/host-owned-clone', lifecycleState: 'active' };
    const selected = { ...selection, modelId, effortId: 'max' };
    try {
      const session = await adapter.createSession({ childId: 'bound-clone', targetMode: 'isolated-worktree',
        target: worktree.path, worktree, projectRoot: '/exact/private-base', selection: selected });
      assert.equal(f.launches.at(-1).target, worktree.path);
      assert.equal(f.launches.at(-1).projectRoot, '/exact/private-base');
      assert.equal((await adapter.cancel({ childId: 'bound-clone', ...session })).reconciled, true);
      const before = f.launches.length;
      for (const invalid of [
        { target: '/workspace', worktree },
        { target: '/different-clone', worktree },
        { target: worktree.path, worktree: { ...worktree, lifecycleState: 'invalid' } },
        { target: worktree.path, worktree: null },
        { target: 'relative-clone', worktree: { path: 'relative-clone', lifecycleState: 'active' } },
      ]) await assert.rejects(adapter.createSession({ childId: 'wrong-clone', targetMode: 'isolated-worktree',
        selection: selected, ...invalid }), /selection or target is stale/);
      assert.equal(f.launches.length, before, 'invalid targets must fail before transport creation');
      assert.equal(f.prompts, 0);
    } finally { assert.equal((await adapter.shutdown()).confirmedEmpty, true); }
  }
});

test('DeepSeek releases held writer scope before initializing its ACP session', async () => {
  const events = [];
  const generation = { scopeId: 'scope_deepseek_fixture', scopeDigest: 'd'.repeat(64) };
  const writerScopeController = {
    async release() {
      events.push('release');
      return { ok: true, writeCompleted: true, intentRecorded: true, authoritative: false };
    },
    snapshot: () => generation,
    observe: async () => ({ ...generation, closed: false, membershipComplete: true }),
    releaseObservation: async () => ({ ok: false, blockers: ['effect-inventory-incomplete'] }),
    retire: async () => { events.push('retire'); },
  };
  const { f, adapter, selection } = await prepared({ writerScopeController });
  const worktree = { path: '/exact/deepseek-clone', lifecycleState: 'active' };
  const authority = {
    schema: 1,
    generationId: `grant_${'a'.repeat(32)}`,
    isCurrent: () => true,
  };
  try {
    const session = await adapter.createSession({ childId: 'deepseek-writer-scope',
      parentTaskId: 'parent-task', writerScopeAuthority: authority,
      targetMode: 'isolated-worktree', target: worktree.path, worktree,
      selection: { ...selection, effortId: 'max' } });
    assert.deepEqual(events, ['release']);
    assert.equal(f.calls[0].method, 'initialize');
    assert.equal(f.launches.at(-1).parentTaskId, 'parent-task');
    assert.equal(f.launches.at(-1).writerScopeAuthority, authority);
    assert.deepEqual(session.writerScopeGeneration, generation);
    assert.deepEqual(await session.observeWriterScope(), {
      ...generation, closed: false, membershipComplete: true,
    });
    assert.deepEqual(await session.releaseWriterScopeObservation(), {
      ok: false, blockers: ['effect-inventory-incomplete'],
    });
    assert.equal((await adapter.cancel({ childId: 'deepseek-writer-scope', ...session })).reconciled, true);
  } finally {
    assert.equal((await adapter.shutdown()).confirmedEmpty, true);
  }
});

test('unknown versions do not block a verified runtime; unsupported catalog provenance still does', async () => {
  for (const [changed, expected, reason] of [
    [{ installedVersion: null, installedCliVersion: null }, true, null],
    [{ modelDiscovery: { source: 'official-acp-session-config', observedAt: new Date().toISOString() } }, false, /source .* is not accepted/],
  ]) {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), 'deepseek-host-reject-'));
    const f = fixture();
    const adapter = await createDeepSeekAdapter({ featureDir, coreDir, runtime: f.runtime });
    const host = createAcpChildTaskHost({ rootDir, storeFactory: createChildTaskStore });
    host.registerAgentAdapter({ ...adapter, readinessCheck: async () => ({ ...await adapter.readinessCheck(), ...changed }) });
    try {
      const refreshed = await host.refreshAgentModels({ kind: 'deepseek' });
      assert.equal(refreshed.ok, expected);
      if (reason) assert.match(refreshed.error, reason);
      assert.equal(f.prompts, 0);
    } finally {
      assert.equal((await host.shutdown()).confirmedEmpty, true);
      await rm(rootDir, { recursive: true, force: true });
    }
  }
});
test('Flash Max selection echoes survive durable child-store reload', async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'deepseek-binding-'));
  const f = fixture();
  const adapter = await createDeepSeekAdapter({ featureDir, coreDir, runtime: f.runtime });
  const store = createChildTaskStore({ rootDir });
  try {
    assert.equal((await adapter.discoverModelOptions()).refreshed, true);
    const ready = await adapter.readinessCheck();
    for (const modelId of ['deepseek-flash']) {
      const child = await store.create({ parentTaskId: 'parent', agentKind: 'deepseek', targetMode: 'read-only',
        target: '/workspace', actor: 'codex', text: 'synthetic selection persistence fixture' });
      const session = await adapter.createSession({ childId: child.childId, targetMode: 'read-only', target: '/workspace',
        selection: { modelId, effortId: 'max', catalogRevision: ready.catalogRevision, runtimeRevision: ready.runtimeRevision } });
      const binding = Object.fromEntries(['sessionId', 'connectionId', 'provider', 'model', 'observedModelId',
        'observedEffortId', 'observedConfigSource', 'observedConfigAt'].map(key => [key, session[key]]));
      await store.setBinding({ childId: child.childId, ...binding });
      const saved = (await createChildTaskStore({ rootDir }).read({ childId: child.childId })).child;
      assert.equal(saved.binding.observedModelId, modelId);
      assert.equal(saved.binding.observedEffortId, 'max');
      assert.equal(saved.binding.observedConfigSource, 'acp-session-config-echo');
      await assert.rejects(store.setBinding({ childId: child.childId, ...binding,
        observedConfigSource: 'official-acp-session-config-echo' }), /observed config needs ACP echo provenance/);
      assert.equal((await adapter.cancel({ childId: child.childId, ...session })).reconciled, true);
    }
    assert.equal(f.prompts, 0);
  } finally {
    assert.equal((await adapter.shutdown()).confirmedEmpty, true);
    await rm(rootDir, { recursive: true, force: true });
  }
});
test('same-session follow-up keeps identity, advances the job, and rejects stale job ownership', async () => {
  const { adapter, selection } = await prepared();
  try {
    const start = await adapter.createSession({ childId: 'child', targetMode: 'read-only', target: '/workspace', selection });
    const first = await adapter.sendMessage({ childId: 'child', ...start, text: 'one' });
    assert.equal(first.turnComplete, true); assert.equal(first.messages[0].text, 'native response');
    assert.notEqual(first.nextJobId, start.jobId);
    await assert.rejects(adapter.sendMessage({ childId: 'child', ...start, text: 'stale' }));
    const next = { ...start, jobId: first.nextJobId };
    const second = await adapter.sendMessage({ childId: 'child', ...next, text: 'two' });
    assert.equal(second.turnComplete, true);
    assert.equal((await adapter.cancel({ childId: 'child', ...start, jobId: second.nextJobId })).reconciled, true);
  } finally { assert.equal((await adapter.shutdown()).confirmedEmpty, true); }
});
test('a stale catalog or changed runtime cannot dispatch an inference request', async () => {
  const { f, adapter, selection } = await prepared();
  try {
    await assert.rejects(adapter.createSession({ childId: 'stale', targetMode: 'read-only', target: '/workspace', selection: { ...selection, catalogRevision: 'bad' } }));
    f.change();
    await assert.rejects(adapter.createSession({ childId: 'changed', targetMode: 'read-only', target: '/workspace', selection }));
    assert.equal(f.prompts, 0);
  } finally { assert.equal((await adapter.shutdown()).confirmedEmpty, true); }
});
test('a wrong native selection echo fails discovery and releases its transport', async () => {
  const f = fixture({ wrongEcho: true });
  const adapter = await createDeepSeekAdapter({ featureDir, coreDir, runtime: f.runtime });
  try { assert.equal((await adapter.discoverModelOptions()).refreshed, false); assert.equal(f.prompts, 0); }
  finally { assert.equal((await adapter.shutdown()).confirmedEmpty, true); }
});
test('active cancellation waits for terminal acknowledgement and closes the exact session', async () => {
  const { f, adapter, selection } = await prepared({ holdPrompt: true });
  try {
    const start = await adapter.createSession({ childId: 'cancel', targetMode: 'read-only', target: '/workspace', selection });
    const sending = adapter.sendMessage({ childId: 'cancel', ...start, text: 'wait' });
    while (f.prompts === 0) await new Promise(resolve => setImmediate(resolve));
    const cancel = await adapter.cancel({ childId: 'cancel', ...start });
    assert.equal(cancel.cancelled, true); assert.equal(cancel.reconciled, true);
    assert.deepEqual(cancel.descendants, []);
    const revoked = f.calls.lastIndexOf('broker-revoked', f.calls.findIndex(frame => frame.method === 'session/cancel'));
    assert.ok(revoked >= 0, 'provider egress is revoked before protocol cancellation');
    assert.equal((await sending).sessionClosed, true);
    assert.equal((await adapter.cancel({ childId: 'different', ...start })).reconciled, false);
  } finally { assert.equal((await adapter.shutdown()).confirmedEmpty, true); }
});

test('cancellation while a prompt boundary is settling never invokes the prompt', async () => {
  let entered, unblock;
  const waiting = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { unblock = resolve; });
  const { f, adapter, selection } = await prepared({ onBeginPrompt: async () => { entered(); await gate; } });
  try {
    const start = await adapter.createSession({ childId: 'boundary-cancel', targetMode: 'read-only', target: '/workspace', selection });
    const sending = adapter.sendMessage({ childId: 'boundary-cancel', ...start, text: 'wait' });
    const rejected = assert.rejects(sending, /retired before invocation/);
    await waiting;
    const cancellation = adapter.cancel({ childId: 'boundary-cancel', ...start });
    unblock();
    await rejected;
    assert.deepEqual(await cancellation, { cancelled: true, reconciled: true, jobId: start.jobId, descendants: [] });
    assert.equal(f.prompts, 0);
    assert.equal(f.calls.some(frame => frame.method === 'session/cancel'), false);
  } finally { unblock(); assert.equal((await adapter.shutdown()).confirmedEmpty, true); }
});

test('current-checkout authority is rechecked after a delayed prompt boundary', async () => {
  let entered, unblock, valid = true;
  const waiting = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { unblock = resolve; });
  const { f, adapter, selection } = await prepared({ onBeginPrompt: async () => { entered(); await gate; } });
  const proof = { checkoutPath: '/exact/checkout', revision: 'fixture' };
  const verifyCurrentCheckout = async () => valid ? proof : null;
  try {
    const start = await adapter.createSession({ childId: 'boundary-revoked', targetMode: 'current-branch',
      target: proof.checkoutPath, projectRoot: proof.checkoutPath, checkoutWriterProof: proof, verifyCurrentCheckout, selection });
    const sending = adapter.sendMessage({ childId: 'boundary-revoked', ...start, text: 'wait', verifyCurrentCheckout });
    const rejected = assert.rejects(sending, /CURRENT_CHECKOUT/);
    await waiting;
    valid = false; unblock();
    await rejected;
    assert.equal(f.prompts, 0, 'revoked authority must not reach ACP');
  } finally { unblock(); assert.equal((await adapter.shutdown()).confirmedEmpty, true); }
});

test('the DeepSeek adapter names the child usage home and captures the provider token split', async () => {
  const { adapter, selection } = await prepared();
  const responses = [];
  const session = await adapter.createSession({ childId: 'usage-child', targetMode: 'read-only',
    target: '/workspace', selection, onPromptResponse: value => responses.push(value) });
  let captured = null;
  const result = await adapter.sendMessage({ childId: 'usage-child', sessionId: session.sessionId,
    jobId: session.jobId, text: 'one',
    captureUsageArtifact: async (locator) => {
      captured = locator;
      return { tokens: { inputTokens: 25, outputTokens: 150, cacheReadTokens: 1024,
        source: 'agent-artifact', observedAt: '2026-10-30T22:41:25.912Z' } };
    } });
  assert.equal(captured.agentKind, 'deepseek');
  assert.equal(captured.root, '/host/deepseek-usage-home');
  assert.equal(result.usageArtifact.root, '/host/deepseek-usage-home');
  assert.equal(result.usageCaptured.tokens.outputTokens, 150);
  assert.equal(responses.length, 1);
  assert.equal(responses[0].wireStopReason, 'end_turn');
});

test('a cancel that lands during the usage capture is confirmed instead of latching the session', async () => {
  const { adapter, selection } = await prepared();
  const session = await adapter.createSession({ childId: 'capture-cancel', targetMode: 'read-only',
    target: '/workspace', selection });
  let enteredCapture;
  const captureEntered = new Promise(resolve => { enteredCapture = resolve; });
  let releaseCapture;
  const captureReleased = new Promise(resolve => { releaseCapture = resolve; });
  const sending = adapter.sendMessage({ childId: 'capture-cancel', sessionId: session.sessionId,
    jobId: session.jobId, text: 'one',
    captureUsageArtifact: async () => { enteredCapture(); await captureReleased;
      return { tokens: { inputTokens: 25, outputTokens: 150, source: 'agent-artifact' } }; } });
  await captureEntered;
  const cancelling = adapter.cancel({ childId: 'capture-cancel', sessionId: session.sessionId,
    jobId: session.jobId });
  releaseCapture();
  const [result, cancellation] = await Promise.all([sending, cancelling]);
  // The turn is not continued and does not report a success the owner never
  // asked for.
  assert.equal(result.turnComplete, false);
  assert.equal(result.cancelled, true);
  assert.equal(result.sessionClosed, true);
  assert.equal(result.cleanupComplete, true);
  // The cancel is confirmed against the exact job that was cancelled.
  assert.equal(cancellation.cancelled, true);
  assert.equal(cancellation.reconciled, true);
  assert.equal(cancellation.jobId, session.jobId);
  // The child is not latched: the cancelled session was closed, so the next
  // prompt starts from a fresh session instead of being refused by a stale
  // cancel flag on a session that was never released.
  const restarted = await adapter.createSession({ childId: 'capture-cancel', targetMode: 'read-only',
    target: '/workspace', selection });
  const next = await adapter.sendMessage({ childId: 'capture-cancel', sessionId: restarted.sessionId,
    jobId: restarted.jobId, text: 'two', captureUsageArtifact: async () => null });
  assert.equal(next.turnComplete, true);
});

test('DeepSeek can resume a prior sessionId without a new session/new', async () => {
  const { f, adapter, selection } = await prepared();
  try {
    const first = await adapter.createSession({ childId: 'resume-source', targetMode: 'read-only',
      target: '/workspace', selection });
    const callsBefore = f.calls.length;
    const resumed = await adapter.resumeSession({ childId: 'resume-target', sessionId: first.sessionId,
      targetMode: 'read-only', target: '/workspace', selection });
    assert.equal(resumed.resumed, true);
    assert.equal(resumed.resumedFromSessionId, first.sessionId);
    assert.equal(resumed.sessionId, first.sessionId);
    const wire = f.calls.slice(callsBefore);
    assert.equal(wire.some(call => call.method === 'session/resume' && call.params.sessionId === first.sessionId), true);
    assert.equal(wire.some(call => call.method === 'session/new'), false);
    const result = await adapter.sendMessage({ childId: 'resume-target', ...resumed, text: 'follow-up' });
    assert.equal(result.turnComplete, true);
    assert.equal((await adapter.cancel({ childId: 'resume-target', ...resumed, jobId: result.nextJobId })).reconciled, true);
    await assert.rejects(adapter.resumeSession({ childId: 'resume-bad', sessionId: '',
      targetMode: 'read-only', target: '/workspace', selection }), /prior sessionId/);
    const staleResume = { childId: 'resume-stale', sessionId: 'saved-session', targetMode: 'read-only', target: '/workspace',
      selection: { ...selection, runtimeRevision: 'f'.repeat(64) } };
    // Refused before it asked for a transport, so the host may retry the claim.
    await assert.rejects(adapter.resumeSession(staleResume), error => /selection or target is stale/.test(error.message) &&
      isBeforeTransportRefusal(error));
    // Once an accepted resume asks for its transport, a later failure is not such a refusal.
    await assert.rejects(witnessResume(async () => {
      await adapter.resumeSession({ ...staleResume, selection: selection });
      throw Error('after launch');
    })(), error => error.message === 'after launch' && !isBeforeTransportRefusal(error));
  } finally { assert.equal((await adapter.shutdown()).confirmedEmpty, true); }
});

test("a trusted-host DeepSeek session names the harness's own store as its usage artifact", () => {
  // The harness writes its own session store into the owner's own DeepSeek
  // data directory on this route, and the session id names this child's store
  // inside it.
  assert.deepEqual(deepSeekUsageLocator({ usageHome: '/owner/.dsh', sharedUsageHome: true }, 'sess_child'),
    { agentKind: 'deepseek', root: '/owner/.dsh', sessionId: 'sess_child', store: 'session' });
  // A confined session reads the broker's own record, which holds every
  // request of the session and names no session file.
  assert.deepEqual(deepSeekUsageLocator({ usageHome: '/child/usage' }, 'sess_child'),
    { agentKind: 'deepseek', root: '/child/usage' });
  // A session without a home names no artifact at all.
  assert.equal(deepSeekUsageLocator({ sharedUsageHome: true }, 'sess_child'), null);
});

test('a DeepSeek session is not prompted after its installed runtime changes', async () => {
  const { f, adapter, selection } = await prepared();
  const session = await adapter.createSession({ childId: 'drift', targetMode: 'read-only', target: '/workspace', selection });
  const verify = f.runtime.verifyRuntime;
  await assertRuntimeChangeStopsSession(adapter, { childId: 'drift', ...session }, { prompts: () => f.prompts,
    change: runtimeRevision => { f.runtime.verifyRuntime = async () => ({ ...await verify(), runtimeRevision, runtimeDigest: 'f'.repeat(64) }); } });
  await adapter.shutdown();
});

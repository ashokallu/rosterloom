import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInMemoryTransportPair } from '../../scripts/acp/in-memory-transport.mjs';
import { createMcodeAdapter, mcodeUsageLocator } from './host-mcode-adapter.mjs';
import { isBeforeTransportRefusal, witnessResume } from './host-catalog-lease.mjs';
import { assertRuntimeChangeStopsSession } from "./session-runtime.fixture.mjs";

const featureDir = path.dirname(fileURLToPath(import.meta.url));
const coreDir = path.resolve(featureDir, '../../scripts/acp');
const revision = 'a'.repeat(64);
const runtimeDigest = 'b'.repeat(64);
const MODEL = 'minimax/MiniMax-M3.1-Flash';
const WIRE_VALUE = 'minimax/MiniMax-M3.1-Flash';
const OTHER_MODEL = 'minimax/MiniMax-M3';
const OTHER_WIRE = 'minimax/MiniMax-M3#thinking';
const USAGE_HOME = '/host/mcode-usage-home';

function fixture({ stopReason = 'end_turn', liveUsageHome = null } = {}) {
  const transports = [], calls = [], peers = [];
  let model = WIRE_VALUE, effort = 'max', prompts = 0;
  const runtime = {
    verifyRuntime: async () => ({ eligible: true, runtimeIdentityVerified: true, sandboxConfigured: true,
      cliVersion: '0.8.8', runtimeDigest,
      runtimeRevision: revision }),
    createConfinedTransport: async () => {
      const pair = createInMemoryTransportPair();
      transports.push(pair.client);
      const sessionId = 'mcode-session-' + transports.length;
      peers.push({ agent: pair.agent, sessionId });
      const options = () => [
        { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: model,
          options: [{ value: 'minimax/MiniMax-M3#none-thinking', name: 'MiniMax M3' },
            { value: OTHER_WIRE, name: 'MiniMax M3 thinking' }, { value: WIRE_VALUE, name: MODEL }] },
        ...(model.startsWith('minimax/MiniMax-M3#') ? [] :
          [{ id: 'thinkingEffort', name: 'Effort', category: 'thought_level', type: 'select',
            currentValue: effort, options: [{ value: 'high', name: 'High' }, { value: 'max', name: 'Max' }] }]),
      ];
      const reply = (frame, result) => pair.agent.send({ jsonrpc: '2.0', id: frame.id, result });
      pair.agent.onMessage(frame => {
        calls.push(frame);
        if (frame.method === 'initialize') reply(frame, { protocolVersion: 1, authMethods: [],
          agentCapabilities: { sessionCapabilities: { close: {}, resume: {} } } });
        else if (frame.method === 'session/new') reply(frame, { sessionId, configOptions: options() });
        else if (frame.method === 'session/resume') reply(frame, { configOptions: options() });
        else if (frame.method === 'session/set_config_option') {
          if (frame.params.configId === 'model') model = frame.params.value;
          if (frame.params.configId === 'thinkingEffort') effort = frame.params.value;
          reply(frame, { configOptions: options() });
        } else if (frame.method === 'session/prompt') {
          prompts += 1;
          pair.agent.send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'answer' } } } });
          reply(frame, { stopReason });
        } else if (frame.method === 'session/close') reply(frame, {});
      });
      pair.client.reap = async () => { pair.client.close(); return { status: 'CONFIRMED_EMPTY', runRootRemoved: true }; };
      return { confined: true, transport: pair.client, usageHome: USAGE_HOME,
        ...(liveUsageHome === null ? {} : { liveUsageHome }),
        brokerSnapshot: () => ({ requests: prompts }),
        requestSpeed: () => ({ meanTokensPerSecond: 100, medianTokensPerSecond: 90, requestCount: 2 }),
        beginPrompt: async () => ({}), endPrompt: async () => {},
        revokeBrokerRequests: () => { calls.push('broker-revoked'); } };
    },
    shutdown: async () => { transports.forEach(t => t.close()); return { confirmedEmpty: true }; },
  };
  return { runtime, calls, get prompts() { return prompts; },
    emitLate() { const { agent, sessionId } = peers.at(-1); agent.send({ jsonrpc: '2.0', method: 'session/update',
      params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'late-private-content' } } } }); } };
}

async function prepared(options) {
  const f = fixture(options);
  const adapter = await createMcodeAdapter({ featureDir, coreDir, runtime: f.runtime });
  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  const ready = await adapter.readinessCheck();
  assert.equal(ready.eligible, true);
  assert.deepEqual(ready.verifiedRuntimeInputs, { provider: 'mcode-official', runtimeDigest });
  const selection = { modelId: MODEL, effortId: 'max', catalogRevision: ready.catalogRevision,
    runtimeRevision: ready.runtimeRevision };
  return { f, adapter, selection };
}

test('Mcode discovery identifies a missing sign-in and recovers after login', async t => {
  const authHome = await mkdtemp(path.join(os.tmpdir(), 'mcode-discovery-auth-'));
  t.after(() => rm(authHome, { recursive: true, force: true }));
  const credential = path.join(authHome, 'auth.json');
  const f = fixture();
  const verifyRuntime = f.runtime.verifyRuntime;
  f.runtime.verifyRuntime = async () => ({ ...await verifyRuntime(), files: { authHome, credential } });
  const adapter = await createMcodeAdapter({ featureDir, coreDir, runtime: f.runtime });
  const missing = await adapter.readinessCheck();
  assert.equal(missing.eligible, false);
  assert.match(missing.reason, /mcode login/);

  await writeFile(credential, JSON.stringify({ schemaVersion: 1, records: {} }), { mode: 0o600 });
  const empty = await adapter.discoverModelOptions();
  assert.equal(empty.refreshed, false);
  assert.match(empty.reason, /mcode login/);
  assert.equal(f.calls.length, 0);

  const namespace = 'com.minimax.mcode.oauth.prod.en\0' + createHash('sha256')
    .update(authHome + '\0mcode-public').digest('base64url');
  const account = { schemaVersion: 1, clientId: 'mcode-public', audience: 'agent-backend',
    scopes: ['agent.default'], generation: 0, tokenType: 'Bearer',
    accessToken: 'test-access', loginEpoch: 'test-login', expiresAtMs: Date.now() + 60_000 };
  const writeAccount = () => writeFile(credential, JSON.stringify({ schemaVersion: 1, records: { [namespace]: account } }));
  await writeAccount();
  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  assert.equal((await adapter.readinessCheck()).eligible, true);

  account.expiresAtMs = Date.now() - 1;
  await writeAccount();
  const expired = await adapter.readinessCheck();
  assert.equal(expired.eligible, false);
  assert.match(expired.reason, /expired.*Refresh session/);
  assert.equal(expired.modelOptions.length, 0);
});

test('Mcode keeps discovered models available across the normal cache window', async t => {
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

test('MiniMax Code changes and resets effort on one advertised ACP session', async t => {
  const { f, adapter, selection } = await prepared();
  t.after(() => adapter.shutdown());
  const childId = 'mcode-effort-fixture';
  const session = await adapter.createSession({ childId, targetMode: 'read-only', target: '/workspace', selection });
  const control = { childId, sessionId: session.sessionId, jobId: session.jobId, authorize: () => true };
  const denied = await adapter.setSessionEffort({ ...control, effortId: 'high', authorize: () => false });
  assert.equal(denied.outcome, 'authority-changed');
  const changed = await adapter.setSessionEffort({ ...control, effortId: 'high' });
  assert.equal(changed.outcome, 'confirmed');
  assert.equal(changed.observedEffortId, 'high');
  const result = await adapter.sendMessage({ ...control, text: 'Fixture continuation' });
  assert.equal(result.turnComplete, true);
  const reset = await adapter.setSessionEffort({ ...control, jobId: result.nextJobId, effortId: null });
  assert.equal(reset.observedEffortId, 'max');
  assert.equal(reset.sessionId, session.sessionId);
  assert.equal(f.calls.filter(call => call.method === 'session/new').length, 2);
  assert.equal(f.prompts, 1);
});

test('the native catalog offers multiple models and advertised efforts', async () => {
  const { f, adapter, selection } = await prepared();
  try {
    const ready = await adapter.readinessCheck();
    assert.deepEqual(ready.modelOptions.find(row => row.id === MODEL).effortOptions.map(row => row.id), ['high', 'max']);
    assert.deepEqual(ready.modelOptions.find(row => row.id === OTHER_MODEL).effortOptions, [{ id: 'default', label: 'Default' }]);
    const defaultSelection = { ...selection, modelId: OTHER_MODEL, effortId: 'default' };
    const session = await adapter.createSession({ childId: 'native-default', targetMode: 'read-only', target: '/workspace', selection: defaultSelection });
    const callsBefore = f.calls.length;
    const result = await adapter.sendMessage({ childId: 'native-default', ...session, text: 'hello' });
    assert.equal(result.turnComplete, true);
    assert.equal(f.calls.slice(callsBefore).some(call => call.params?.configId === 'thinkingEffort'), false);
    assert.equal((await adapter.cancel({ childId: 'native-default', ...session, jobId: result.nextJobId })).reconciled, true);
    const high = { ...selection, effortId: 'high' };
    const highSession = await adapter.createSession({ childId: 'native-high', targetMode: 'read-only', target: '/workspace', selection: high });
    assert.ok(f.calls.some(call => call.params?.configId === 'thinkingEffort' && call.params.value === 'high'));
    const highResult = await adapter.sendMessage({ childId: 'native-high', ...highSession, text: 'hello' });
    assert.equal(highResult.turnComplete, true);
    assert.equal((await adapter.cancel({ childId: 'native-high', ...highSession, jobId: highResult.nextJobId })).reconciled, true);
  } finally { assert.equal((await adapter.shutdown()).confirmedEmpty, true); }
});

test('a selected isolated worktree can send without a qualification controller', async () => {
  const { f, adapter, selection } = await prepared();
  const worktree = { path: '/exact/worktree', lifecycleState: 'active' };
  try {
    const session = await adapter.createSession({ childId: 'writer', targetMode: 'isolated-worktree',
      target: worktree.path, worktree, selection });
    const result = await adapter.sendMessage({ childId: 'writer', ...session, text: 'update the project' });
    assert.equal(result.turnComplete, true);
    assert.equal(f.prompts, 1);
    assert.equal((await adapter.cancel({ childId: 'writer', ...session, jobId: result.nextJobId })).reconciled, true);
  } finally { assert.equal((await adapter.shutdown()).confirmedEmpty, true); }
});

test('MiniMax Code readiness exposes the verified provider and runtime digest', async () => {
  const f = fixture();
  const adapter = await createMcodeAdapter({ featureDir, coreDir, runtime: f.runtime });
  const calls = [];
  const verify = f.runtime.verifyRuntime;
  f.runtime.verifyRuntime = async options => { calls.push(options); return verify(options); };
  try {
    const ready = await adapter.readinessCheck();
    assert.deepEqual(calls, [{ fresh: false }]);
    assert.deepEqual(ready.verifiedRuntimeInputs, { provider: 'mcode-official', runtimeDigest });
    assert.deepEqual(Object.keys(ready.verifiedRuntimeInputs).sort(), ['provider', 'runtimeDigest']);
    assert.equal(Object.isFrozen(ready.verifiedRuntimeInputs), true);
    assert.equal(ready.runtimeIdentityVerified, true);
    assert.equal(ready.eligible, false);
    assert.equal(ready.status, 'model-discovery-required');
    assert.equal(f.prompts, 0);
    assert.equal(f.calls.length, 0);
  } finally { assert.equal((await adapter.shutdown()).confirmedEmpty, true); }
});
test('MiniMax Code readiness withholds runtime identity for failed, stale, malformed, or ineligible proofs', async () => {
  const f = fixture();
  const adapter = await createMcodeAdapter({ featureDir, coreDir, runtime: f.runtime });
  const valid = await f.runtime.verifyRuntime({ fresh: true });
  const cases = [
    ['failed', async () => { throw Error('fixture verification failed'); }],
    ['ineligible', async () => ({ ...valid, eligible: false })],
    ['stale admission', async () => ({ ...valid, runtimeRevision: 'c'.repeat(64) })],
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
    assert.equal(f.calls.length, 0);
  } finally { assert.equal((await adapter.shutdown()).confirmedEmpty, true); }
});
test('MiniMax Code hides a discovered catalog when its sandbox is unavailable', async () => {
  const f = fixture();
  const adapter = await createMcodeAdapter({ featureDir, coreDir, runtime: f.runtime });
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

test('MiniMax Code rediscovers a changed system runtime and refuses the old selection', async () => {
  const f = fixture();
  const adapter = await createMcodeAdapter({ featureDir, coreDir, runtime: f.runtime });
  try {
    assert.equal((await adapter.discoverModelOptions()).refreshed, true);
    const previous = await adapter.readinessCheck();
    const verify = f.runtime.verifyRuntime;
    f.runtime.verifyRuntime = async options => ({ ...await verify(options), cliVersion: '0.8.0',
      runtimeRevision: 'c'.repeat(64), runtimeDigest: 'd'.repeat(64) });
    assert.equal((await adapter.readinessCheck()).eligible, false);
    assert.equal((await adapter.discoverModelOptions()).refreshed, true);
    const current = await adapter.readinessCheck();
    assert.equal(current.eligible, true);
    assert.equal(current.runtimeRevision, 'c'.repeat(64));
    await assert.rejects(adapter.createSession({ childId: 'old-install', targetMode: 'read-only', target: '/workspace',
      selection: { modelId: MODEL, effortId: 'max', catalogRevision: previous.catalogRevision,
        runtimeRevision: previous.runtimeRevision } }), /stale/);
  } finally { assert.equal((await adapter.shutdown()).confirmedEmpty, true); }
});
test('MiniMax Code does not expose runtime inputs without a valid initial runtime revision', async () => {
  const f = fixture();
  const verify = f.runtime.verifyRuntime;
  f.runtime.verifyRuntime = async options => ({ ...await verify(options), runtimeRevision: undefined });
  const adapter = await createMcodeAdapter({ featureDir, coreDir, runtime: f.runtime });
  try {
    assert.equal((await adapter.discoverModelOptions()).refreshed, true);
    const ready = await adapter.readinessCheck();
    assert.equal(ready.eligible, false);
    assert.equal(ready.verifiedRuntimeInputs, null);
    assert.equal(ready.runtimeRevision, null);
  } finally { assert.equal((await adapter.shutdown()).confirmedEmpty, true); }
});
test('MCode drains pending output before closing an incomplete turn', async t => {
  const { adapter, selection } = await prepared({ stopReason: 'max_tokens' });
  t.after(() => adapter.shutdown());
  let acknowledge, observed;
  const output = new Promise(resolve => { acknowledge = resolve; });
  const received = new Promise(resolve => { observed = resolve; });
  const session = await adapter.createSession({ childId: 'output-drain', targetMode: 'read-only',
    target: '/workspace', selection, onOutputChunk: () => { observed(); return output; } });
  const pending = adapter.sendMessage({ childId: 'output-drain', ...session, text: 'first' });
  let settled = false; pending.then(() => { settled = true; }, () => { settled = true; });
  try {
    await received;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(settled, false);
  } finally { acknowledge(); }
  const result = await pending;
  assert.equal(result.turnComplete, false);
  assert.equal(result.terminalSummary.completeness, 'INCOMPLETE');
  assert.equal(result.messages[0].text, 'answer');
  assert.equal(result.cleanupComplete, true);
  assert.equal(result.sessionClosed, true);
});

test('MCode reports late output and observes a rejected asynchronous persistence callback', async t => {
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

test('the MiniMax adapter names the child usage home and captures the provider token split', async () => {
  const { adapter, selection } = await prepared();
  const responses = [];
  const session = await adapter.createSession({ childId: 'usage-child', targetMode: 'read-only',
    target: '/workspace', selection, onPromptResponse: value => responses.push(value) });
  let captured = null;
  const result = await adapter.sendMessage({ childId: 'usage-child', sessionId: session.sessionId,
    jobId: session.jobId, text: 'one',
    captureUsageArtifact: async (locator) => {
      captured = locator;
      return { tokens: { inputTokens: 25, outputTokens: 150, source: 'agent-artifact' } };
    } });
  // The adapter names the child's own home and the child's own session; it
  // never reads the artifact itself.
  assert.deepEqual(captured, { agentKind: 'mcode', root: USAGE_HOME, sessionId: session.sessionId });
  assert.deepEqual(result.usageArtifact, captured);
  assert.equal(result.usageCaptured.tokens.outputTokens, 150);
  assert.equal(result.usageCaptured.speed.method, 'mcode-broker-v1');
  assert.equal(result.usageCaptured.speed.source, 'broker-observed');
  assert.equal(result.usageCaptured.speed.requestCount, 2);
  assert.equal(result.turnComplete, true);
  assert.equal(responses.length, 1);
  assert.equal(responses[0].wireStopReason, 'end_turn');
});

test('the MiniMax locator names the host home that holds the live measurement', async t => {
  const { adapter, selection } = await prepared({ liveUsageHome: '/host/mcode-live-home' });
  t.after(() => adapter.shutdown());
  const session = await adapter.createSession({ childId: 'live-home-child', targetMode: 'read-only',
    target: '/workspace', selection });
  // The settled artifact lives in the harness's own home, so the locator also
  // names the host's own home for the measurement of the running request.
  assert.deepEqual(session.usageArtifact, { agentKind: 'mcode', root: USAGE_HOME,
    sessionId: session.sessionId, liveRoot: '/host/mcode-live-home' });
  let captured = null;
  await adapter.sendMessage({ childId: 'live-home-child', sessionId: session.sessionId,
    jobId: session.jobId, text: 'one',
    captureUsageArtifact: async (locator) => { captured = locator; return null; } });
  assert.deepEqual(captured, { agentKind: 'mcode', root: USAGE_HOME,
    sessionId: session.sessionId, liveRoot: '/host/mcode-live-home' });
});

test('MiniMax keeps measured speed when no token artifact is available', async t => {
  const { adapter, selection } = await prepared();
  t.after(() => adapter.shutdown());
  const session = await adapter.createSession({ childId: 'speed-only', targetMode: 'read-only',
    target: '/workspace', selection });
  const result = await adapter.sendMessage({ childId: 'speed-only', ...session, text: 'one',
    captureUsageArtifact: async () => null });
  assert.equal(result.usageCaptured, undefined);
  assert.equal(result.usageSpeed.method, 'mcode-broker-v1');
  assert.equal(result.usageSpeed.meanTokensPerSecond, 100);
  assert.equal(result.usageSpeed.requestCount, 2);
});

test('MiniMax reports the rate its broker measured while the turn is still running', async t => {
  const { adapter, selection } = await prepared();
  t.after(() => adapter.shutdown());
  // A child that owns no session has measured no request.
  assert.equal(adapter.liveUsage({ childId: 'absent' }), null);
  const session = await adapter.createSession({ childId: 'live-rate', targetMode: 'read-only',
    target: '/workspace', selection });
  const measured = adapter.liveUsage({ childId: 'live-rate' });
  assert.equal(measured.meanTokensPerSecond, 100);
  assert.equal(measured.medianTokensPerSecond, 90);
  assert.equal(measured.requestCount, 2);
  // The rate is the broker's own measurement, labelled as such.
  assert.equal(measured.method, 'mcode-broker-v1');
  assert.equal(measured.source, 'broker-observed');
  assert.ok(Number.isFinite(Date.parse(measured.observedAt)));
});

test('MiniMax captures only its own session after a prompt failure', async t => {
  const { adapter, selection } = await prepared();
  t.after(() => adapter.shutdown());
  const session = await adapter.createSession({ childId: 'usage-failure', targetMode: 'read-only',
    target: '/workspace', selection });
  let captured;
  await assert.rejects(adapter.sendMessage({ childId: 'usage-failure', ...session, text: 'one',
    assertPromptRouteNotPaused: () => { throw Error('prompt failed'); },
    captureUsageArtifact: async locator => {
      captured = locator;
      return { tokens: { inputTokens: 25, outputTokens: 150, source: 'agent-artifact' } };
    } }), error => {
      assert.deepEqual(error.usageArtifact, { agentKind: 'mcode', root: USAGE_HOME, sessionId: session.sessionId });
      return true;
    });
  assert.deepEqual(captured, { agentKind: 'mcode', root: USAGE_HOME, sessionId: session.sessionId });
});

test('MiniMax forwards the owner-selected diagnostics endpoint to its project runtime', async t => {
  const { f, adapter, selection } = await prepared();
  t.after(() => adapter.shutdown());
  const original = f.runtime.createConfinedTransport;
  let forwarded;
  f.runtime.createConfinedTransport = async options => { forwarded = options.diagnostics; return original(options); };
  const diagnostics = { request() {}, close() {} };
  await adapter.createSession({ childId: 'mcode-diagnostics', targetMode: 'read-only', target: '/workspace',
    projectRoot: '/fixture/project', selection, diagnostics });
  assert.equal(forwarded, diagnostics);
});

test('a cancel that lands during the MiniMax usage capture is confirmed instead of latching the session', async () => {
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

test('MiniMax can resume a prior sessionId without a new session/new', async () => {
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

test("a trusted-host Mcode session names the owner's own store as its usage artifact", () => {
  // The CLI writes into the owner's own MiniMax Code store on this route, and
  // that store holds every session the owner has run.
  assert.deepEqual(mcodeUsageLocator({ usageHome: '/owner/.minimax', sharedUsageHome: true }, 'mvs_child'),
    { agentKind: 'mcode', root: '/owner/.minimax', sessionId: 'mvs_child', store: 'shared' });
  // A confined session keeps its own private home, which is copied before the
  // parser sees it.
  assert.deepEqual(mcodeUsageLocator({ usageHome: '/child/home' }, 'mvs_child'),
    { agentKind: 'mcode', root: '/child/home', sessionId: 'mvs_child' });
  // A session without a home names no artifact at all.
  assert.equal(mcodeUsageLocator({ sharedUsageHome: true }, 'mvs_child'), null);
});

test('Mcode discovery maps a vanished sign-in store to sign-in guidance instead of leaking the filesystem error', async () => {
  const f = fixture();
  const verifyRuntime = f.runtime.verifyRuntime;
  let failure = null;
  f.runtime.verifyRuntime = async (...args) => {
    if (failure !== null) throw failure;
    return verifyRuntime(...args);
  };
  const adapter = await createMcodeAdapter({ featureDir, coreDir, runtime: f.runtime });
  failure = Object.assign(Error("ENOENT: no such file or directory, open '/private/home/auth.json'"), { code: 'ENOENT' });
  const result = await adapter.discoverModelOptions();
  assert.equal(result.refreshed, false);
  assert.match(result.reason, /mcode login/);
  assert.doesNotMatch(result.reason, /ENOENT|\/private\/home/);
  failure = 'plain failure';
  const odd = await adapter.discoverModelOptions();
  assert.equal(odd.refreshed, false);
  assert.equal(typeof odd.reason, 'string');
});

test('a Mcode session is not prompted after its installed runtime changes', async () => {
  const { f, adapter, selection } = await prepared();
  const session = await adapter.createSession({ childId: 'drift', targetMode: 'read-only', target: '/workspace', selection });
  const verify = f.runtime.verifyRuntime;
  await assertRuntimeChangeStopsSession(adapter, { childId: 'drift', ...session }, { prompts: () => f.prompts,
    change: runtimeRevision => { f.runtime.verifyRuntime = async () => ({ ...await verify(), runtimeRevision, runtimeDigest: 'f'.repeat(64) }); } });
  await adapter.shutdown();
});

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createChildTaskStore } from './child-task-store-v2.mjs';
import { createChildTransferLedger } from './host-child-transfer-ledger.mjs';
import { createAcpChildTaskHost, settleFailedSendIntent } from './host-child-task-service.mjs';
import { beforeTransportRefusal } from './host-catalog-lease.mjs';
import { bindTrustedHostCheckoutReservation, createTrustedHostActiveRegistry, createTrustedHostRoutes, findTrustedHostOverlap,
  trustedHostCheckoutClaimForLaunch, trustedWorkspaceIdentity } from './host-trusted-host-access.mjs';

const ROOT = '/work/checkout';
const folder = name => ({ targetMode: 'current-branch', root: `${ROOT}/${name}` });
const checkout = { targetMode: 'current-branch', root: ROOT };

function registryWith(activity = {}) {
  const registry = createTrustedHostActiveRegistry({ readTurnActivity: id => activity[id] });
  const open = (sessionId, workspaceClaim) => {
    const reserved = registry.reserve({ sessionId, workspaceClaim, agentKind: 'test-agent', modelId: 'first' });
    assert.equal(reserved.ok, true, reserved.reason);
    reserved.lease.running();
    return reserved.lease;
  };
  return { registry, activity, open };
}

test('a checkout-wide launch is admitted beside four idle folder sessions', () => {
  const { registry, activity, open } = registryWith();
  for (const name of ['a', 'b', 'c', 'd']) { open(name, folder(name)); activity[name] = 'idle'; }
  const admitted = registry.admit({ workspaceClaim: checkout, sharedCheckout: true });
  assert.equal(admitted.ok, true);
  admitted.admission.bind('wide');
  assert.equal(registry.reserve({ sessionId: 'wide', workspaceClaim: checkout }).ok, true);
});

test('any peer state other than a proven idle turn keeps the workspace protected', () => {
  for (const state of ['active', 'queued', 'starting', 'uncertain', undefined, 'IDLE', true]) {
    const { registry, activity, open } = registryWith();
    open('a', folder('a'));
    activity.a = state;
    const refused = registry.admit({ workspaceClaim: checkout, sharedCheckout: true });
    assert.equal(refused.ok, false, String(state));
    assert.equal(refused.blocking[0].sessionId, 'a');
    assert.equal(refused.blocking[0].state, ['active', 'queued', 'starting'].includes(state) ? state : 'uncertain');
    assert.equal('workspaceClaim' in refused.blocking[0], false);
    assert.equal(registry.reserve({ sessionId: 'wide', workspaceClaim: checkout }).ok, false);
  }
  const throwing = createTrustedHostActiveRegistry({ readTurnActivity: () => { throw new Error('unavailable'); } });
  throwing.reserve({ sessionId: 'a', workspaceClaim: folder('a') }).lease.running();
  assert.equal(throwing.admit({ workspaceClaim: checkout }).ok, false);
});

test('starting and cleanup-unconfirmed peers block even when their turn reads idle', () => {
  const { registry, activity } = registryWith({ a: 'idle' });
  const { lease } = registry.reserve({ sessionId: 'a', workspaceClaim: folder('a') });
  assert.equal(registry.admit({ workspaceClaim: checkout }).blocking[0].state, 'starting');
  lease.running();
  lease.settle({ confirmed: false, reason: 'scope-unknown' });
  activity.a = 'idle';
  assert.equal(registry.admit({ workspaceClaim: checkout }).blocking[0].state, 'cleanup-unconfirmed');
});

test('an idle session keeps sole custody of its isolated copy', () => {
  const { registry, open } = registryWith({ a: 'idle' });
  const copy = { targetMode: 'isolated-worktree', root: `${ROOT}/tmp/worktrees/a` };
  open('a', copy);
  assert.equal(registry.admit({ workspaceClaim: copy, sourceRoot: ROOT }).ok, false);
  const sibling = { targetMode: 'isolated-worktree', root: `${ROOT}/tmp/worktrees/b` };
  assert.equal(registry.admit({ workspaceClaim: sibling, sourceRoot: ROOT }).ok, true);
});

test('a planned isolated copy does not conflict with a busy session on its source checkout', () => {
  const { registry, open } = registryWith({ wide: 'active' });
  open('wide', checkout);
  const copy = { targetMode: 'isolated-worktree', root: `${ROOT}/tmp/worktrees/pending` };
  assert.equal(registry.admit({ workspaceClaim: copy }).ok, false);
  assert.equal(registry.admit({ workspaceClaim: copy, sourceRoot: ROOT }).ok, true);
});

test('overlapping launches admitted together cannot both proceed', () => {
  const { registry } = registryWith();
  const first = registry.admit({ workspaceClaim: folder('a') });
  assert.equal(first.ok, true);
  const second = registry.admit({ workspaceClaim: checkout });
  assert.equal(second.ok, false);
  assert.equal(second.blocking[0].state, 'starting');
  assert.deepEqual(registry.list(), [], 'an admission is not an active session');
  assert.equal(registry.reserve({ sessionId: 'unadmitted', workspaceClaim: checkout }).ok, false);
  first.admission.release();
  first.admission.release();
  assert.equal(registry.admit({ workspaceClaim: checkout }).ok, true);
});

test('an admitted launch fences its idle peers until it settles', () => {
  const { registry, activity, open } = registryWith({ a: 'idle' });
  open('a', folder('a'));
  const { admission } = registry.admit({ workspaceClaim: checkout });
  assert.equal(registry.turnConflicts('a').length, 1);
  admission.bind('wide');
  // A message queued on the peer after admission waits; it cannot refuse the
  // launch once its session record exists.
  activity.a = 'queued';
  const reserved = registry.reserve({ sessionId: 'wide', workspaceClaim: checkout });
  assert.equal(reserved.ok, true);
  reserved.lease.running();
  activity.wide = 'active';
  assert.equal(registry.turnConflicts('a')[0].state, 'active');
  activity.wide = 'idle';
  assert.deepEqual(registry.turnConflicts('a'), []);
  activity.a = 'active';
  assert.equal(registry.turnConflicts('wide').length, 1);
});

test('verified writers in one shared checkout still run side by side', () => {
  const { registry, activity } = registryWith();
  const claim = childId => trustedHostCheckoutClaimForLaunch(checkout,
    bindTrustedHostCheckoutReservation(() => null, childId, ROOT), childId);
  const first = registry.admit({ workspaceClaim: checkout, sharedCheckout: true });
  const second = registry.admit({ workspaceClaim: checkout, sharedCheckout: true });
  assert.equal(first.ok && second.ok, true);
  first.admission.bind('one');
  second.admission.bind('two');
  registry.reserve({ sessionId: 'one', workspaceClaim: claim('one') }).lease.running();
  activity.one = 'active';
  assert.equal(registry.reserve({ sessionId: 'two', workspaceClaim: claim('two') }).ok, true);
  assert.deepEqual(registry.turnConflicts('one'), []);
});

test('an admitted shared writer joins a starting peer without a startup wait', () => {
  const { registry } = registryWith();
  const claim = childId => trustedHostCheckoutClaimForLaunch(checkout,
    bindTrustedHostCheckoutReservation(() => null, childId, ROOT), childId);
  const admit = childId => {
    const admitted = registry.admit({ workspaceClaim: checkout, sharedCheckout: true });
    assert.equal(admitted.ok, true);
    admitted.admission.bind(childId);
  };
  for (const childId of ['one', 'two', 'three', 'unverified']) admit(childId);
  const one = registry.reserve({ sessionId: 'one', workspaceClaim: claim('one') });
  assert.equal(one.ok, true);
  // `one` never reports running: the launch check and the reservation both pass.
  const own = claim('two');
  assert.deepEqual(findTrustedHostOverlap({ claim: own, sessionId: 'two',
    activeSessions: registry.list({ sessionId: 'two', workspaceClaim: own }) }).blocking, []);
  assert.equal(registry.reserve({ sessionId: 'two', workspaceClaim: own }).ok, true);
  // Joining needs both an admission and the host's own checkout proof.
  assert.equal(registry.reserve({ sessionId: 'unadmitted', workspaceClaim: claim('unadmitted') }).ok, false);
  assert.equal(registry.reserve({ sessionId: 'unverified', workspaceClaim: checkout }).ok, false);
  // An uncertain peer still refuses a launch that was admitted earlier.
  one.lease.settle({ confirmed: false, reason: 'scope-unknown' });
  assert.equal(registry.reserve({ sessionId: 'three', workspaceClaim: claim('three') }).ok, false);
});

// Service level: two trusted read-only sessions in one project declare the same
// workspace and are not verified shared writers, so their turns must not overlap.
const HASH = 'a'.repeat(64);
const models = ['first'].map(id => ({ id, label: id, effortOptions: [{ id: 'high', label: 'High' }] }));
const catalogRevision = createHash('sha256').update(JSON.stringify(models)).digest('hex');
const config = { kind: 'test-agent', modelId: 'first', effortId: 'high', catalogRevision, runtimeRevision: HASH };

async function fixture(t, { trusted = true, options = {} } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'launch-readiness-'));
  execFileSync('git', ['init', '-q', root]);
  const stateRoot = path.join(root, '.state');
  const routes = createTrustedHostRoutes();
  routes.register('test-agent', { routeId: 'test-host', accessModes: ['trusted-full-host'], runtimeDigest: HASH,
    launchReady: true, runtimeDescriptor: { runtimeDigest: HASH } });
  const controls = { opened: [], prompts: [], gates: new Map(), openGate: null, forcedConflicts: null };
  let service;
  const registry = createTrustedHostActiveRegistry({ readTurnActivity: id => service.trustedHostTurnActivity(id) });
  service = createAcpChildTaskHost({ rootDir: stateRoot, trustedHostRoutes: routes, storeFactory: createChildTaskStore,
    trustedHostWorkspaces: { admit: registry.admit,
      turnConflicts: id => controls.forcedConflicts ?? registry.turnConflicts(id) }, ...options });
  t.after(async () => {
    for (const release of controls.gates.values()) release();
    await service.shutdown();
    await rm(root, { recursive: true, force: true });
  });
  const open = async ({ childId, trustedHost, sessionId = `s-${childId}` }) => {
    if (controls.openGate) await controls.openGate;
    if (trustedHost) {
      const reserved = registry.reserve({ sessionId: childId, workspaceClaim: { targetMode: 'read-only', root } });
      if (!reserved.ok) throw beforeTransportRefusal(Object.assign(new Error('overlap'), { code: 'TRUSTED_HOST_REFUSED' }));
      reserved.lease.running();
    }
    controls.opened.push(childId);
    return { sessionId, connectionId: `c-${childId}`, jobId: 'job-1', provider: 'test-agent', model: 'first' };
  };
  service.registerAgentAdapter({ kind: 'test-agent', label: 'Test agent', role: { roleId: 'test-read' }, readOnlyRole: { roleId: 'test-read' },
    trustedHost: true,
    readinessCheck: async () => ({ eligible: true, status: 'ready', installedVersion: '1', installedCliVersion: '1',
      runtimeIdentityVerified: true, confinementVerified: true, runtimeRevision: HASH, modelOptions: models,
      modelDiscovery: { source: 'acp-session-config', observedAt: new Date().toISOString() } }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async ({ target }) => ({ target: target ?? '/workspace' }),
    createSession: open, resumeSession: open,
    sendMessage: async ({ childId, text }) => {
      controls.prompts.push({ childId, text });
      if (text.includes('HOLD')) await new Promise(resolve => controls.gates.set(childId, resolve));
      return { messages: [{ messageId: `r-${controls.prompts.length}`, actor: 'agent', text: 'reply' }],
        turnComplete: true, sessionClosed: false, nextJobId: 'job-2' };
    },
    cancel: async ({ jobId }) => ({ cancelled: true, reconciled: true, jobId, descendants: [] }),
    shutdown: async () => ({ confirmedEmpty: true }) });
  const draft = { conversationId: 'task', projectRoot: root, agentKinds: ['test-agent'], diagnostics: [],
    agentConfigs: [config], ...(trusted ? { trustedHosts: [{ agentKind: 'test-agent', modelId: 'first', effortId: 'high',
      accessMode: 'trusted-full-host', routeId: 'test-host' }] } : {}) };
  const prepared = await service.prepareGrant(draft);
  assert.equal(prepared.ok, true, 'grant prepared');
  const committed = await service.grantCommit({ ...draft, threadId: 'task', turnId: 'turn', intentId: prepared.json.intentId });
  assert.equal(committed.ok, true, 'grant committed');
  let call = 0;
  const send = (message, extra = {}) => service.codexSend({ conversationId: 'task', sourceThreadId: 'task',
    sourceTurnId: 'turn', sourceHostId: 'local', sourceCallId: `call-${++call}`, agentKind: 'test-agent',
    modelId: 'first', effortId: 'high', targetMode: 'read-only', message, ...extra });
  const store = createChildTaskStore({ rootDir: stateRoot });
  const rows = async () => (await store.list({ parentTaskId: 'task' })).children;
  return { service, registry, controls, send, store, rows, root };
}

async function until(predicate, label, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (!await predicate()) {
    if (Date.now() > deadline) assert.fail(`timed out: ${label}`);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

function assertBusyLaunch(result) {
  assert.equal(result.ok, false);
  assert.equal(result.code, 'checkout_writer_busy');
  assert.equal(result.delivery, 'not-dispatched');
  assert.equal(result.sessionCreated, false);
  assert.equal(result.ownerDecisionRequired, true);
  assert.equal(result.blockers.length, 1);
}

test('an idle open session allows an overlapping launch', async t => {
  const f = await fixture(t);
  const first = await f.send('one');
  assert.equal(first.ok, true, first.code);
  const second = await f.send('two');
  assert.equal(second.ok, true, second.code);
  assert.equal(f.controls.prompts.length, 2);
  assert.equal(f.registry.list().length, 2);
});

test('an active turn blocks an overlapping launch before any session record exists', async t => {
  const f = await fixture(t);
  const active = f.send('HOLD');
  await until(() => f.controls.gates.size === 1, 'first prompt');
  const [holder] = f.controls.opened;
  const blocked = await f.send('two');
  assertBusyLaunch(blocked);
  const [blocker] = blocked.blockers;
  assert.equal(blocker.childId === holder && blocker.sameTask && blocker.state === 'active', true);
  assert.equal(JSON.stringify(blocked).includes(f.root), false, 'no workspace path is reported');
  assert.equal((await f.rows()).length, 1, 'no phantom record');
  assert.equal(f.controls.opened.length, 1);
  assert.equal(f.registry.list().length, 1, 'the active session was left alone');
  f.controls.gates.get(holder)();
  assert.equal((await active).ok, true);
  assert.equal((await f.send('two')).ok, true, 'the same launch succeeds once the peer settles');
});

test('simultaneous overlapping launches leave one session and no failed record', async t => {
  const f = await fixture(t);
  let openNow;
  f.controls.openGate = new Promise(resolve => { openNow = resolve; });
  const launches = [f.send('one'), f.send('two')];
  const early = await Promise.race(launches);
  assertBusyLaunch(early);
  openNow();
  const results = await Promise.all(launches);
  assert.equal(results.filter(result => result.ok).length, 1);
  assert.equal((await f.rows()).length, 1);
});

test('a follow-up reacquires the workspace before it is sent', async t => {
  const f = await fixture(t);
  const first = await f.send('one');
  const childId = first.json.childId;
  const active = f.send('HOLD');
  await until(() => f.controls.gates.size === 1, 'peer prompt');
  const sent = f.controls.prompts.length;
  const refused = await f.send('next', { childId });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'checkout_writer_busy');
  assert.equal(refused.delivery, 'not-dispatched');
  assert.equal(f.controls.prompts.length, sent);
  [...f.controls.gates.values()][0]();
  await active;
  const retried = await f.send('next', { childId });
  assert.equal(retried.ok, true, retried.code);
  assert.equal(f.controls.prompts.length, sent + 1);
});

test('a queued follow-up is held while a peer is busy and sent once it settles', async t => {
  const f = await fixture(t);
  const active = f.send('HOLD');
  await until(() => f.controls.gates.size === 1, 'first prompt');
  const [childId] = f.controls.opened;
  const queued = f.send('next', { childId, intentId: 'queued-busy' });
  await until(() => f.service.trustedHostTurnActivity(childId) === 'active', 'active turn');
  await new Promise(resolve => setTimeout(resolve, 200));
  f.controls.forcedConflicts = [{ sessionId: null, reason: 'workspace-overlap', state: 'active',
    agentKind: 'test-agent', modelId: 'first', targetMode: 'read-only' }];
  f.controls.gates.get(childId)();
  await active;
  await new Promise(resolve => setTimeout(resolve, 1_500));
  assert.equal(f.controls.prompts.length, 1, 'held while the peer is busy');
  assert.equal(f.service.trustedHostTurnActivity(childId), 'queued');
  const held = await createChildTransferLedger({ rootDir: path.join(f.root, '.state') }).readSendIntent('task', 'queued-busy');
  assert.equal(held.receipt == null && held.contactPossible !== true, true, 'the held message keeps its intent open');
  f.controls.forcedConflicts = null;
  await until(() => f.controls.prompts.length === 2, 'held message sent');
  await queued;
});

function assertFinalBusy(result) {
  assert.equal(result.ok, false);
  assert.equal(result.code, 'checkout_writer_busy');
  assert.equal(result.delivery, 'not-dispatched');
  assert.equal(result.beforeContact, true);
  assert.equal(result.newIntentIdRequired, true);
  assert.equal('intentDeliveryUnresolved' in result, false);
  assert.match(result.error, /new intentId/);
}

for (const followUp of [false, true]) {
  test(`a busy ${followUp ? 'follow-up' : 'launch'} succeeds once with a new intent after the peer settles`, async t => {
    const f = await fixture(t);
    const target = followUp ? { childId: (await f.send('one')).json.childId } : {};
    const active = f.send('HOLD');
    await until(() => f.controls.gates.size === 1, 'peer prompt');
    const sent = f.controls.prompts.length;
    const rows = (await f.rows()).length;
    assertFinalBusy(await f.send('next', { ...target, intentId: 'busy-first' }));
    [...f.controls.gates.values()][0]();
    assert.equal((await active).ok, true);
    // The finished intent repeats its receipt and never contacts the agent.
    assertFinalBusy(await f.send('next', { ...target, intentId: 'busy-first' }));
    assert.equal(f.controls.prompts.length, sent);
    const fresh = await f.send('next', { ...target, intentId: 'busy-second' });
    assert.equal(fresh.ok, true, fresh.code);
    assert.equal('newIntentIdRequired' in fresh, false);
    await f.send('next', { ...target, intentId: 'busy-second' });
    assert.equal(f.controls.prompts.length, sent + 1, 'delivered exactly once');
    assert.equal((await f.rows()).length, rows + (followUp ? 0 : 1));
  });
}

test('only a recorded no-contact busy refusal asks for a new intent', async () => {
  const busy = () => ({ ok: false, error: 'busy.', code: 'checkout_writer_busy', delivery: 'not-dispatched', beforeContact: true });
  const settle = async (sendResult, { intent = {}, fail = false } = {}) => {
    let saved = null;
    await settleFailedSendIntent({ parentTaskId: 'task', intentId: 'intent', sendResult, transferLedger: {
      readSendIntent: async () => ({ state: 'preparing', dispatcherCurrent: true, contactPossible: false, ...intent }),
      updateSendIntent: async (parent, id, update) => { if (fail) throw new Error('write failed'); saved = update; },
    } });
    return { sendResult, saved };
  };
  const recorded = await settle(busy());
  assert.equal(recorded.sendResult.newIntentIdRequired && recorded.saved.receipt.newIntentIdRequired, true);
  for (const options of [{ fail: true }, { intent: { dispatcherCurrent: false } }, { intent: { state: 'held' } }]) {
    const { sendResult } = await settle(busy(), options);
    assert.notEqual(sendResult.delivery, 'not-dispatched');
    assert.equal('newIntentIdRequired' in sendResult, false);
  }
  const contacted = await settle(busy(), { intent: { contactPossible: true } });
  assert.equal(contacted.saved.held && contacted.saved.receipt.intentDeliveryUnresolved, true);
  const other = await settle({ ...busy(), code: 'route_health_ineligible' });
  assert.equal('newIntentIdRequired' in other.sendResult || 'newIntentIdRequired' in other.saved.receipt, false);
});

test('a blocked prompt-free resume leaves the saved session unclaimed', async t => {
  const f = await fixture(t);
  const prior = await f.store.create({ parentTaskId: 'task', agentKind: 'test-agent', targetMode: 'read-only',
    accessMode: 'trusted-full-host', target: '/workspace', projectRoot: f.root, trustedHostRouteId: 'test-host',
    trustedWorkspaceIdentity: trustedWorkspaceIdentity(f.root), modelId: 'first', effortId: 'high', catalogRevision,
    runtimeRevision: HASH, actor: 'user', text: 'Prior work' });
  await f.store.setBinding({ childId: prior.childId, sessionId: 'saved', connectionId: 'old', provider: 'test-agent', model: 'first' });
  await f.store.setStatus({ childId: prior.childId, status: 'failed' });
  const resume = async () => {
    const request = { conversationId: 'task', projectRoot: f.root, agentKind: 'test-agent', agentConfig: config,
      targetMode: 'read-only', resumeChildId: prior.childId, message: '' };
    const committed = await f.service.commitOwnerDirectSend(request);
    assert.equal(committed.ok, true, 'owner resume committed');
    return f.service.send({ ...request, ownerDirectToken: committed.json.ownerDirectToken });
  };
  const active = f.send('HOLD');
  await until(() => f.controls.gates.size === 1, 'peer prompt');
  const before = (await f.store.read({ childId: prior.childId })).child;
  assertBusyLaunch(await resume());
  const after = (await f.store.read({ childId: prior.childId })).child;
  assert.equal(after.status, 'failed');
  assert.equal(JSON.stringify(after) === JSON.stringify(before), true, 'no resume claim was recorded');
  [...f.controls.gates.values()][0]();
  await active;
  const resumed = await resume();
  assert.equal(resumed.ok, true, resumed.code);
  assert.equal(f.controls.prompts.length, 1, 'resume sent no prompt');
});

test('a sandboxed launch is not held by a busy trusted workspace claim', async t => {
  const f = await fixture(t, { trusted: false });
  f.registry.reserve({ sessionId: 'elsewhere', workspaceClaim: { targetMode: 'read-only', root: f.root } });
  assert.equal((await f.send('one')).ok, true);
});

test('authority revoked while readiness is checked leaves no session record', async t => {
  for (const trusted of [true, false]) await t.test(trusted ? 'trusted' : 'sandboxed', async t => {
    let service;
    let armed = false;
    const f = await fixture(t, { trusted, options: { readProjectAgentConfig: async () => {
      if (armed) service.revokeGrant({ conversationId: 'task', threadId: 'task', turnId: 'turn' });
      return { 'test-agent': 'enabled' };
    } } });
    service = f.service;
    armed = true;
    const refused = await f.send('one');
    assert.equal(refused.ok, false);
    assert.equal(refused.delivery, 'not-dispatched');
    assert.equal((await f.rows()).length, 0, 'no phantom record');
    assert.equal(f.controls.opened.length, 0);
    assert.deepEqual(f.registry.list(), []);
  });
});

test('a disabled project agent is refused before any session record exists', async t => {
  let state = 'enabled';
  const f = await fixture(t, { options: { readProjectAgentConfig: async () => ({ 'test-agent': state }) } });
  const base = { conversationId: 'task', agentKind: 'test-agent', agentConfig: config, targetMode: 'read-only',
    message: 'one', projectRoot: f.root };
  const committed = await f.service.commitOwnerDirectSend(base);
  assert.equal(committed.ok, true, 'owner send committed');
  state = 'disabled';
  const refused = await f.service.send({ ...base, ownerDirectToken: committed.json.ownerDirectToken });
  assert.equal(refused.ok, false);
  assert.equal(refused.delivery, 'not-dispatched');
  assert.equal(refused.code, 'project_agent_unavailable');
  assert.equal((await f.rows()).length, 0);
});

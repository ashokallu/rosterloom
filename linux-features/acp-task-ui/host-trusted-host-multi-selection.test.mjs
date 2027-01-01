import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { lstat, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import vm from 'node:vm';
import { createChildTaskStore } from './child-task-store-v2.mjs';
import { createChildTransferLedger } from './host-child-transfer-ledger.mjs';
import { createAcpChildTaskHost } from './host-child-task-service.mjs';
import { createPlanApprovalStore } from './host-plan-approval-store.mjs';
import { readProjectAgentConfig } from './host-agent-config.mjs';
import { loadProjectCouncilDefaults } from './host-council-defaults.mjs';
import { dispatchNative } from './host-native-dispatch.mjs';
import { catalogSelectionRefused, beforeTransportRefusal } from './host-catalog-lease.mjs';
import { createTrustedHostRoutes, trustedWorkspaceIdentity } from './host-trusted-host-access.mjs';
import { createTrustedHostScopeManager } from './host-trusted-host-scopes.mjs';

const require = createRequire(import.meta.url);
const { rendererBridgeSource } = require('./host-renderer-bridge.js');
const { ROUTES } = require('./host-main-bridge.js');
const { checkPlanApproval, coreIngress, explainPlanApproval, mcpIngress, observeMcpSource, observePlanApproval } = require('./host-native-origin.js');

const HASH = 'a'.repeat(64);
const models = ['first', 'second', 'ordinary', 'opus[1m]'].map(id => ({ id, label: id,
  effortOptions: [{ id: 'high', label: 'High' }] }));
const catalogRevision = createHash('sha256').update(JSON.stringify(models)).digest('hex');
const config = (modelId, targetMode) => ({ kind: 'test-agent', modelId, effortId: 'high',
  catalogRevision, runtimeRevision: HASH, ...(targetMode ? { targetMode } : {}) });
const hostChoice = modelId => ({ agentKind: 'test-agent', modelId, effortId: 'high',
  accessMode: 'trusted-full-host', routeId: 'test-host' });

// Hosts write their state during shutdown, so a root is removed only after every host on it stops.
const fixtureRoots = [];
after(async () => {
  for (const root of fixtureRoots)
    await assert.rejects(lstat(root), { code: 'ENOENT' }, 'a fixture root was left behind');
});

async function fixture(t, targetModes = ['read-only', 'isolated-worktree', 'current-branch'],
  hostOptionsFactory = null, adapterOptions = {}, directBranch = false) {
  const { kind = 'test-agent', ...roles } = adapterOptions;
  const root = await mkdtemp(path.join(os.tmpdir(), 'multi-host-selection-'));
  fixtureRoots.push(root);
  const hosts = [], roots = [root];
  t.after(async () => {
    try { for (const host of hosts) await host.shutdown(); }
    finally { for (const made of roots) await rm(made, { recursive: true, force: true }); }
  });
  execFileSync('git', ['init', '-q', root]);
  const stateRoot = path.join(root, 'state');
  const routes = createTrustedHostRoutes();
  routes.register(kind, { routeId: 'test-host', accessModes: ['trusted-full-host'],
    runtimeDigest: HASH, launchReady: true, runtimeDescriptor: { runtimeDigest: HASH } });
  const hostOptions = hostOptionsFactory === null ? {} : await hostOptionsFactory(stateRoot);
  if (hostOptions.rootDir) { roots.push(hostOptions.rootDir); fixtureRoots.push(hostOptions.rootDir); }
  const service = createAcpChildTaskHost({ rootDir: stateRoot, trustedHostRoutes: routes,
    storeFactory: createChildTaskStore, ...hostOptions });
  hosts.push(service);
  const sessions = [];
  const controls = { preflightError: null, startupError: null, onCreate: null, sendResult: null,
    sendGate: null, checkoutPathOverride: null, prompts: [], checkTrustedResolver: false, resolveTrusted: null };
  service.registerCheckoutWriterProver(kind, async () => ({ verified: true,
    writerId: 'writer-1', checkoutPath: controls.checkoutPathOverride ?? base.projectRoot,
    headCommit: execFileSync('git', ['-C', base.projectRoot, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim() }));
  service.registerAgentAdapter({ kind, label: 'Test agent', trustedHost: true,
    trustedHostTargetModes: targetModes,
    role: { roleId: 'test-readonly' }, readOnlyRole: { roleId: 'test-readonly' },
    worktreeRole: { roleId: 'test-worktree' }, nativeCurrentBranchRole: { roleId: 'test-checkout' },
    ...(directBranch ? { directBranchRole: { roleId: 'test-direct' } } : {}),
    ...(roles ?? {}),
    readinessCheck: async () => ({ eligible: true, status: 'ready', installedVersion: '1', installedCliVersion: '1',
      runtimeIdentityVerified: true, confinementVerified: true, runtimeRevision: HASH, modelOptions: models,
      modelDiscovery: { source: 'acp-session-config', observedAt: new Date().toISOString() } }),
    discoverModelOptions: async () => ({ refreshed: controls.discovers === true }),
    resolveTarget: async ({ target, targetMode }) => ({ target: targetMode === 'current-branch' ? root : (target ?? '/workspace') }),
    createSession: async (input) => {
      const { childId, selection, trustedHost } = input;
      if (controls.onCreate) await controls.onCreate(childId, input);
      if (controls.preflightError) throw controls.preflightError;
      if (controls.startupError) throw controls.startupError;
      sessions.push({ model: selection.modelId, host: trustedHost != null });
      return { sessionId: 'session-' + childId, connectionId: 'connection-' + childId,
        jobId: 'job-1', provider: kind, model: selection.modelId };
    },
    resumeSession: async ({ childId, sessionId, selection, trustedHost }) => {
      sessions.push({ model: selection.modelId, host: trustedHost != null, resumed: true });
      if (controls.checkTrustedResolver && trustedHost) {
        controls.resolveTrusted = trustedHost.resolveCurrentSelection;
        assert.equal(controls.resolveTrusted(), trustedHost.selection);
      }
      return { sessionId, connectionId: 'connection-' + childId,
        jobId: 'job-1', provider: kind, model: selection.modelId };
    },
    sendMessage: async ({ childId, text }) => {
      controls.prompts.push(text);
      if (controls.sendGate) await controls.sendGate;
      if (controls.checkTrustedResolver && controls.resolveTrusted) controls.resolveTrusted();
      return controls.sendResult ?? ({ messages: [{ messageId: 'reply-' + childId,
        actor: 'agent', text: 'fixture reply' }], turnComplete: true, sessionClosed: false, nextJobId: 'job-2' });
    },
    cancel: async ({ jobId }) => ({ cancelled: true, reconciled: true, jobId, descendants: [] }),
    shutdown: async () => ({ confirmedEmpty: true }) });
  const base = { conversationId: 'task', projectRoot: root, agentKinds: [kind], diagnostics: [] };
  return { service, sessions, base, controls, routes, root, stateRoot, hosts };
}

test('refreshing the route does not block a follow-up on an existing grant', async t => {
  const { service, base, routes } = await fixture(t);
  const draft = { ...base, agentConfigs: [config('first')], trustedHosts: [hostChoice('first')] };
  const prepared = await service.prepareGrant(draft);
  const committed = await service.grantCommit({ ...draft, threadId: 'task', turnId: 'turn', intentId: prepared.json.intentId });
  assert.equal(committed.ok, true, committed.error);
  const send = (call, childId) => service.codexSend({ conversationId: 'task', sourceThreadId: 'task',
    sourceTurnId: 'turn', sourceHostId: 'local', sourceCallId: call, agentKind: 'test-agent',
    modelId: 'first', effortId: 'high', targetMode: 'read-only', message: 'fixture request',
    ...(childId ? { childId } : {}) });
  const started = await send('first-call');
  assert.equal(started.ok, true, started.error);
  const updated = 'b'.repeat(64);
  routes.register('test-agent', { routeId: 'test-host', accessModes: ['trusted-full-host'],
    runtimeDigest: updated, launchReady: true, runtimeDescriptor: { runtimeDigest: updated }, replace: true });
  const follow = await send('follow-call', started.json.childId);
  assert.equal(follow.ok, true, follow.error);
});

test('same-turn steering preserves unchanged trusted-host selections but replaces changed ones', async t => {
  const { service, base } = await fixture(t);
  const draft = { ...base, agentConfigs: [config('first'), config('second')],
    trustedHosts: [hostChoice('first'), hostChoice('second')] };
  const commit = async choice => {
    const prepared = await service.prepareGrant(choice);
    assert.equal(prepared.ok, true, prepared.error);
    const committed = await service.grantCommit({ ...choice, threadId: 'task', turnId: 'turn',
      intentId: prepared.json.intentId });
    assert.equal(committed.ok, true, committed.error);
    return committed.json.trustedHosts;
  };
  const first = await commit(draft);
  const same = await commit(draft);
  assert.equal(same.every((row, index) => row.selectionId === first[index].selectionId), true,
    'an identical selection must retain the handles used by running sessions and recovery');
  const changed = await commit({ ...draft, trustedHosts: [hostChoice('first')] });
  assert.equal(changed.length, 1);
  assert.notEqual(changed[0].selectionId, first[0].selectionId,
    'a real access change must replace the old selection');
});

test('same-turn steering also preserves an unchanged legacy trusted-host selection', async t => {
  const { service, base } = await fixture(t);
  const draft = { ...base, agentConfigs: [config('first')],
    trustedHost: { accessMode: 'trusted-full-host', routeId: 'test-host' } };
  const commit = async () => {
    const prepared = await service.prepareGrant(draft);
    assert.equal(prepared.ok, true, prepared.error);
    const result = await service.grantCommit({ ...draft, threadId: 'task', turnId: 'turn',
      intentId: prepared.json.intentId });
    assert.equal(result.ok, true, result.error);
    return result.json;
  };
  const first = await commit(), same = await commit();
  assert.equal(same.trustedHost.selectionId === first.trustedHost.selectionId, true);
  assert.equal(same.trustedHosts.length, 1);
});

test('a proven trusted-host preflight refusal does not hold shutdown', async t => {
  const { service, sessions, base, controls } = await fixture(t);
  const draft = { ...base, agentConfigs: [config('first')], trustedHosts: [hostChoice('first')] };
  const prepared = await service.prepareGrant(draft);
  assert.equal(prepared.ok, true, prepared.error);
  const committed = await service.grantCommit({ ...draft, threadId: 'task', turnId: 'turn', intentId: prepared.json.intentId });
  assert.equal(committed.ok, true, committed.error);
  controls.preflightError = catalogSelectionRefused('fixture catalog changed before launch');
  const result = await service.codexSend({ conversationId: 'task', sourceThreadId: 'task', sourceTurnId: 'turn',
    sourceHostId: 'local', sourceCallId: 'preflight', agentKind: 'test-agent', modelId: 'first',
    effortId: 'high', targetMode: 'read-only', message: 'fixture request' });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'session_preflight_rejected');
  assert.equal(result.delivery, 'not-dispatched');
  assert.equal(sessions.length, 0);
  const stopped = await service.shutdown();
  assert.equal(stopped.confirmedEmpty, true);
});

test('a verified pre-transport trusted-host refusal reports no dispatch or cleanup hold', async t => {
  const { service, sessions, base, controls } = await fixture(t);
  const draft = { ...base, agentConfigs: [config('first')], trustedHosts: [hostChoice('first')] };
  const prepared = await service.prepareGrant(draft);
  assert.equal(prepared.ok, true, prepared.error);
  const committed = await service.grantCommit({ ...draft, threadId: 'task', turnId: 'turn', intentId: prepared.json.intentId });
  assert.equal(committed.ok, true, committed.error);
  controls.preflightError = beforeTransportRefusal(Object.assign(new Error('runtime changed before launch'), {
    code: 'TRUSTED_HOST_REFUSED', reason: 'runtime-mismatch',
  }));
  const result = await service.codexSend({ conversationId: 'task', sourceThreadId: 'task', sourceTurnId: 'turn',
    sourceHostId: 'local', sourceCallId: 'preflight-host-runtime', agentKind: 'test-agent', modelId: 'first',
    effortId: 'high', targetMode: 'read-only', message: 'fixture request' });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'session_preflight_rejected');
  assert.equal(result.delivery, 'not-dispatched');
  assert.equal(sessions.length, 0);
  assert.equal((await service.shutdown()).confirmedEmpty, true);
});

test('an unbranded trusted-host error remains uncertain even with the same error code', async t => {
  const { service, base, controls } = await fixture(t);
  const draft = { ...base, agentConfigs: [config('first')], trustedHosts: [hostChoice('first')] };
  const prepared = await service.prepareGrant(draft);
  assert.equal(prepared.ok, true, prepared.error);
  const committed = await service.grantCommit({ ...draft, threadId: 'task', turnId: 'turn', intentId: prepared.json.intentId });
  assert.equal(committed.ok, true, committed.error);
  controls.preflightError = Object.assign(new Error('runtime changed'), {
    code: 'TRUSTED_HOST_REFUSED', reason: 'runtime-mismatch',
  });
  const result = await service.codexSend({ conversationId: 'task', sourceThreadId: 'task', sourceTurnId: 'turn',
    sourceHostId: 'local', sourceCallId: 'unproven-host-runtime', agentKind: 'test-agent', modelId: 'first',
    effortId: 'high', targetMode: 'read-only', message: 'fixture request' });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'session_create_failed');
  assert.equal(result.delivery, 'uncertain');
  assert.equal(result.status, 'reconciliation-required');
});

test('a trusted-host startup refusal records confirmed scope cleanup without a binding', async t => {
  let scopeManager = null;
  const { service, base, controls, stateRoot } = await fixture(t,
    ['read-only', 'isolated-worktree', 'current-branch'], async (root) => {
      scopeManager = await createTrustedHostScopeManager({ rootDir: root });
      return scopeManager === null ? {} : { trustedHostScopes: scopeManager,
        confirmTrustedHostScopeRetired: () => true };
    });
  if (scopeManager === null) {
    t.skip('a systemd user manager is unavailable');
    return;
  }
  const draft = { ...base, agentConfigs: [config('first')], trustedHosts: [hostChoice('first')] };
  const prepared = await service.prepareGrant(draft);
  assert.equal(prepared.ok, true, prepared.error);
  const committed = await service.grantCommit({ ...draft, threadId: 'task', turnId: 'turn',
    intentId: prepared.json.intentId });
  assert.equal(committed.ok, true, committed.error);
  controls.onCreate = async (childId) => {
    const scope = await scopeManager.prepare(childId);
    await scopeManager.markSpawnPossible(scope);
    const child = spawn(scope.run, [...scope.args, '/bin/true'],
      { env: { ...process.env, ...scope.env }, stdio: ['ignore', 'ignore', 'ignore'] });
    await new Promise((resolve, reject) => {
      child.once('exit', resolve);
      child.once('error', reject);
    });
    const proof = await scopeManager.abortUnbound(scope, { launcherReaped: true });
    assert.equal(proof?.childId, childId);
  };
  controls.startupError = Object.assign(
    new Error('Claude ACP advertised unclassified session controls: agent/persona'),
    { sessionClosed: true, cleanupComplete: true });
  const result = await service.codexSend({ conversationId: 'task', sourceThreadId: 'task',
    sourceTurnId: 'turn', sourceHostId: 'local', sourceCallId: 'startup-scope-cleanup',
    agentKind: 'test-agent', modelId: 'first', effortId: 'high', targetMode: 'read-only',
    message: 'fixture request' });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'session_create_failed');
  const childId = result.childId ?? result.json?.childId;
  assert.equal(typeof childId, 'string');
  const child = (await createChildTaskStore({ rootDir: stateRoot }).read({ childId })).child;
  assert.equal(child.binding, undefined, 'the startup never bound a provider session');
  assert.equal(child.lastFailure.diagnostic.sessionClosed, true);
  assert.equal(child.lastFailure.diagnostic.cleanupComplete, true,
    'the drained startup scope is recorded as cleanup-complete');
  assert.equal(await service.recoverUnboundTrustedHostCleanup(childId), true,
    'confirmed startup cleanup leaves no in-memory host hold');
});

test('host grants reject target modes the registered adapter does not implement', async t => {
  const { service, base } = await fixture(t, ['read-only']);
  const routes = service.trustedHostRoutes();
  assert.deepEqual(routes.json.routes[0].targetModes, ['read-only']);
  const draft = { ...base, agentConfigs: [config('first', 'isolated-worktree')], trustedHosts: [hostChoice('first')] };
  const refused = await service.prepareGrant(draft);
  assert.equal(refused.ok, false);
  assert.match(refused.error, /unavailable.*isolated-worktree/);
  const allowed = await service.prepareGrant({ ...draft, agentConfigs: [config('first')] });
  assert.equal(allowed.ok, true, allowed.error);
});

test('native checkout support does not advertise direct owner-panel checkout support', async t => {
  const { service } = await fixture(t);
  const inventory = await service.eligibleAgents({ kind: 'test-agent' });
  const agent = inventory.json.agents.find(row => row.kind === 'test-agent');
  assert.equal(agent.capabilities.nativeCurrentBranch, true);
  assert.equal(agent.capabilities.currentBranch, false);
  assert.ok(service.trustedHostRoutes().json.routes[0].targetModes.includes('current-branch'));
});

test('per-model host selections coexist with ordinary models and retain their own write targets', async t => {
  const { service, base } = await fixture(t);
  const draft = { ...base, agentConfigs: [config('first', 'current-branch'), config('second', 'isolated-worktree'),
    config('ordinary')], trustedHosts: [hostChoice('first'), hostChoice('second')] };
  const prepared = await service.prepareGrant(draft);
  assert.equal(prepared.ok, true, prepared.error);
  assert.equal(prepared.json.trustedHosts.length, 2);
  const committed = await service.grantCommit({ ...draft, threadId: 'task', turnId: 'turn', intentId: prepared.json.intentId });
  assert.equal(committed.ok, true, committed.error);
  assert.equal(committed.json.trustedHosts.length, 2);
  const grant = await service.codexGrant({ conversationId: 'task', sourceThreadId: 'task',
    sourceTurnId: 'turn', sourceHostId: 'local' });
  assert.equal(grant.ok, true, grant.error);
  const rows = Object.fromEntries(grant.json.agents.map(row => [row.modelId, row]));
  assert.equal(rows.first.targetMode, 'current-branch');
  assert.equal(rows.second.targetMode, 'isolated-worktree');
  assert.equal(rows.first.accessMode, 'trusted-full-host');
  assert.equal(rows.second.accessMode, 'trusted-full-host');
  assert.equal(rows.ordinary.accessMode, 'ordinary');
  const revoked = service.revokeGrant({ conversationId: 'task', threadId: 'task', turnId: 'turn' });
  assert.equal(revoked.ok, true);
  assert.equal(revoked.json.trustedHosts.length, 2);
  assert.ok(revoked.json.trustedHosts.every(row => row.launchState === 'revoked'));
});

test('a first-send intent grants host access only to its selected tuple and exact turn', async t => {
  const { service, sessions, base } = await fixture(t);
  const draft = { ...base, conversationId: null,
    agentConfigs: [config('first'), config('ordinary')], trustedHosts: [hostChoice('first')] };
  const prepared = await service.prepareGrant(draft);
  assert.equal(prepared.ok, true, prepared.error);
  const actual = { ...draft, conversationId: 'new-task', threadId: 'new-task', turnId: 'first-turn',
    intentId: prepared.json.intentId };
  const committed = await service.grantCommit(actual);
  assert.equal(committed.ok, true, committed.error);
  assert.equal((await service.grantCommit(actual)).ok, false, 'the intent is single-use');
  const send = (modelId, call) => service.codexSend({ conversationId: 'new-task', sourceThreadId: 'new-task',
    sourceTurnId: 'first-turn', sourceHostId: 'local', sourceCallId: call, agentKind: 'test-agent',
    modelId, effortId: 'high', targetMode: 'read-only', message: 'fixture request' });
  assert.equal((await send('ordinary', 'ordinary-first')).ok, true);
  assert.equal((await send('first', 'trusted-first')).ok, true);
  assert.deepEqual(sessions, [{ model: 'ordinary', host: false }, { model: 'first', host: true }]);
  const other = await service.codexGrant({ conversationId: 'other-task', sourceThreadId: 'other-task',
    sourceTurnId: 'other-turn', sourceHostId: 'local' });
  assert.equal(other.ok, false);
});

test('an unbound host intent cannot replace an existing task grant', async t => {
  const { service, base } = await fixture(t);
  const current = { ...base, agentConfigs: [config('ordinary')], trustedHosts: [] };
  const existing = await service.prepareGrant(current);
  assert.equal((await service.grantCommit({ ...current, threadId: 'task', turnId: 'existing',
    intentId: existing.json.intentId })).ok, true);
  const draft = { ...base, conversationId: null, agentConfigs: [config('first')], trustedHosts: [hostChoice('first')] };
  const prepared = await service.prepareGrant(draft);
  assert.equal(prepared.ok, true, prepared.error);
  const refused = await service.grantCommit({ ...draft, conversationId: 'task', threadId: 'task',
    turnId: 'other-turn', intentId: prepared.json.intentId });
  assert.equal(refused.ok, false);
  assert.match(refused.error, /exact task-bound submission/);
  const grant = await service.codexGrant({ conversationId: 'task', sourceThreadId: 'task',
    sourceTurnId: 'existing', sourceHostId: 'local' });
  assert.equal(grant.ok, true, grant.error);
  assert.equal(grant.json.agents[0].accessMode, 'ordinary');
});

test('dispatch attaches host access only to its exact selected tuple', async t => {
  const { service, sessions, base } = await fixture(t);
  const draft = { ...base, agentConfigs: [config('first'), config('ordinary')], trustedHosts: [hostChoice('first')] };
  const prepared = await service.prepareGrant(draft);
  assert.equal(prepared.ok, true, prepared.error);
  const committed = await service.grantCommit({ ...draft, threadId: 'task', turnId: 'turn', intentId: prepared.json.intentId });
  assert.equal(committed.ok, true, committed.error);
  const send = (modelId, call) => service.codexSend({ conversationId: 'task', sourceThreadId: 'task',
    sourceTurnId: 'turn', sourceHostId: 'local', sourceCallId: call, agentKind: 'test-agent',
    modelId, effortId: 'high', targetMode: 'read-only', message: 'fixture request' });
  const ordinary = await send('ordinary', 'ordinary-call');
  assert.equal(ordinary.ok, true, ordinary.error);
  const trusted = await send('first', 'trusted-call');
  assert.equal(trusted.ok, true, trusted.error);
  const store = createChildTaskStore({ rootDir: path.join(base.projectRoot, 'state') });
  const recorded = (await store.read({ childId: trusted.json.childId })).child;
  assert.equal(recorded.trustedWorkspaceIdentity, trustedWorkspaceIdentity(base.projectRoot));
  assert.deepEqual(sessions, [{ model: 'ordinary', host: false }, { model: 'first', host: true }]);
  const changedDraft = { ...draft, trustedHosts: [hostChoice('ordinary')] };
  const preparedAgain = await service.prepareGrant(changedDraft);
  assert.equal(preparedAgain.ok, true, preparedAgain.error);
  const committedAgain = await service.grantCommit({ ...changedDraft, threadId: 'task', turnId: 'turn', intentId: preparedAgain.json.intentId });
  assert.equal(committedAgain.ok, true, committedAgain.error);
  const follow = (childId, modelId, call) => service.codexSend({ conversationId: 'task', sourceThreadId: 'task',
    sourceTurnId: 'turn', sourceHostId: 'local', sourceCallId: call, childId,
    agentKind: 'test-agent', modelId, effortId: 'high', targetMode: 'read-only', message: 'fixture follow-up' });
  const hostToOrdinary = await follow(trusted.json.childId, 'first', 'host-to-ordinary');
  assert.equal(hostToOrdinary.ok, false);
  assert.equal(hostToOrdinary.code, 'process_access_mismatch');
  const ordinaryToHost = await follow(ordinary.json.childId, 'ordinary', 'ordinary-to-host');
  assert.equal(ordinaryToHost.ok, false);
  assert.equal(ordinaryToHost.code, 'process_access_mismatch');
  const replace = (childId, modelId, call) => service.codexSend({ conversationId: 'task', sourceThreadId: 'task',
    sourceTurnId: 'turn', sourceHostId: 'local', sourceCallId: call, reopenChildId: childId,
    agentKind: 'test-agent', modelId, effortId: 'high', targetMode: 'read-only', message: 'fixture follow-up' });
  await store.setStatus({ childId: trusted.json.childId, status: 'failed' });
  await store.setStatus({ childId: ordinary.json.childId, status: 'failed' });
  const hostReplacement = await replace(trusted.json.childId, 'first', 'host-to-ordinary');
  assert.equal(hostReplacement.ok, false);
  assert.equal(hostReplacement.code, 'process_access_mismatch');
  const ordinaryReplacement = await replace(ordinary.json.childId, 'ordinary', 'ordinary-to-host');
  assert.equal(ordinaryReplacement.ok, false);
  assert.equal(ordinaryReplacement.code, 'process_access_mismatch');
});

test('owner-panel bridge preserves the project for a trusted-host read-only send', async t => {
  const { service, sessions, base } = await fixture(t);
  const draft = { ...base, agentConfigs: [config('first')], trustedHosts: [hostChoice('first')] };
  const prepared = await service.prepareGrant(draft);
  const committed = await service.grantCommit({ ...draft, threadId: 'task', turnId: 'turn', intentId: prepared.json.intentId });
  assert.equal(committed.ok, true, committed.error);
  const post = async (route, payload) => {
    if (route === ROUTES.commitOwnerDirectSend) return service.commitOwnerDirectSend(payload.params);
    if (route === ROUTES.send) return service.send(payload.params);
    if (route === ROUTES.eligibleAgents) return { ok: true, json: { eligibleAgents: [], agents: [] } };
    throw Error('unexpected fixture route');
  };
  const source = rendererBridgeSource({ initialEnabledForTests: true, requestAsset: 'fake.js', requestExportName: 'post' })
    .replace('import("./fake.js")', 'Promise.resolve({post:post})');
  const context = { post }; vm.runInNewContext(source, context);
  const result = await context.__codexLinuxAcpTaskUiBridge.send({ conversationId: 'task', agentKind: 'test-agent',
    targetMode: 'read-only', projectRoot: base.projectRoot, agentConfig: config('first'), message: 'Inspect the project' });
  assert.equal(result.error, undefined);
  assert.ok(result.childId);
  assert.deepEqual(sessions, [{ model: 'first', host: true }]);
  const recorded = (await createChildTaskStore({ rootDir: path.join(base.projectRoot, 'state') }).read({ childId: result.childId })).child;
  assert.equal(recorded.trustedWorkspaceIdentity, trustedWorkspaceIdentity(base.projectRoot));
});

async function waitForCondition(predicate, label, timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("timed out waiting for " + label);
}

async function ownerResumeTrustedChild(f) {
  f.controls.checkTrustedResolver = true;
  const childId = await seedClosedChild(f.stateRoot, f.base, { trusted: true, routeId: 'test-host' });
  const request = { conversationId: 'task', projectRoot: f.base.projectRoot, agentKind: 'test-agent',
    agentConfig: config('first'), targetMode: 'read-only', resumeChildId: childId, message: '' };
  const committed = await f.service.commitOwnerDirectSend(request);
  assert.equal(committed.ok, true, committed.error);
  const resumed = await f.service.send({ ...request, ownerDirectToken: committed.json.ownerDirectToken });
  assert.equal(resumed.ok, true, resumed.error);
  return { childId, request };
}

test('Queue compact drains with retained owner authority before a main Send', async (t) => {
  const f = await fixture(t);
  const { childId } = await ownerResumeTrustedChild(f);
  let release;
  f.controls.sendGate = new Promise((resolve) => { release = resolve; });
  const blocker = f.service.sendGrantedFollowUp({ conversationId: 'task', childId,
    message: 'Hold this turn for the queue.' });
  await waitForCondition(() => f.controls.prompts.includes('Hold this turn for the queue.'), 'the held turn');
  const compact = await f.service.sendGrantedFollowUp({ conversationId: 'task', childId,
    message: '/compact', queueCompact: true });
  assert.equal(compact.ok, true, compact.error);
  assert.equal(compact.json.queued, true);
  assert.equal(compact.json.grantedFollowUp.accessMode, 'trusted-full-host');
  const behind = await f.service.sendGrantedFollowUp({ conversationId: 'task', childId,
    message: 'Ordinary message behind the queued compact.' });
  assert.equal(behind.ok, true, behind.error);
  f.controls.sendGate = null;
  release();
  await blocker;
  await waitForCondition(() => f.controls.prompts.filter((text) => text === '/compact').length === 1,
    'the retained Queue compact to drain');
  let row = null;
  for (let attempt = 0; attempt < 200 && row?.state !== 'delivered'; attempt++) {
    const view = (await f.service.read({ conversationId: 'task', childId })).json.followUps;
    row = view.recent.find((entry) => entry.text === '/compact') ?? null;
    if (row?.state !== 'delivered') await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(row);
  assert.equal(row.state, 'delivered');
  assert.equal(row.delivery, 'delivered');
  assert.ok(f.controls.resolveTrusted, 'the fixture used the live transport resolver');
  await new Promise((resolve) => setTimeout(resolve, 500));
});

test('Queue compact refuses retained authority when an ordinary grant lands before drain', async (t) => {
  const f = await fixture(t);
  const { childId } = await ownerResumeTrustedChild(f);
  let release;
  f.controls.sendGate = new Promise((resolve) => { release = resolve; });
  const blocker = f.service.sendGrantedFollowUp({ conversationId: 'task', childId,
    message: 'Hold this turn for the superseded queue.' });
  await waitForCondition(() => f.controls.prompts.includes('Hold this turn for the superseded queue.'),
    'the held turn');
  const compact = await f.service.sendGrantedFollowUp({ conversationId: 'task', childId,
    message: '/compact', queueCompact: true });
  assert.equal(compact.ok, true, compact.error);
  assert.equal(compact.json.queued, true);
  const behind = await f.service.sendGrantedFollowUp({ conversationId: 'task', childId,
    message: 'Ordinary message behind the superseded compact.' });
  assert.equal(behind.ok, true, behind.error);
  await commitTrustedGrant(f.service, f.base, { trusted: false });
  f.controls.sendGate = null;
  release();
  await blocker.catch(() => {});
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal(f.controls.prompts.filter((text) => text === '/compact').length, 0,
    'the compact must not reach the provider after grant supersession');
  const view = (await f.service.read({ conversationId: 'task', childId })).json.followUps;
  assert.equal(view.queueLength, 0, 'the superseded queued compact is retired');
  assert.equal(view.recent.some((entry) => entry.text === '/compact' && entry.state === 'delivered'), false,
    'the superseded compact is not reported as delivered');
});

test('owner-panel resume after restart retains trusted-host access without a new prompt', async t => {
  const { service, sessions, base, stateRoot, controls } = await fixture(t);
  controls.checkTrustedResolver = true;
  const store = createChildTaskStore({ rootDir: stateRoot });
  const prior = await store.create({ parentTaskId: 'task', agentKind: 'test-agent', targetMode: 'read-only',
    accessMode: 'trusted-full-host', target: '/workspace', projectRoot: base.projectRoot,
    trustedWorkspaceIdentity: trustedWorkspaceIdentity(base.projectRoot),
    modelId: 'first', effortId: 'high', catalogRevision, runtimeRevision: HASH, actor: 'user', text: 'Prior work' });
  await store.setBinding({ childId: prior.childId, sessionId: 'old-session', connectionId: 'old-connection',
    provider: 'test-agent', model: 'first' });
  await store.setStatus({ childId: prior.childId, status: 'failed' });
  const post = async (route, payload) => {
    if (route === ROUTES.commitOwnerDirectSend) return service.commitOwnerDirectSend(payload.params);
    if (route === ROUTES.send) return service.send(payload.params);
    if (route === ROUTES.eligibleAgents) return { ok: true, json: { eligibleAgents: [], agents: [] } };
    throw Error('unexpected fixture route');
  };
  const source = rendererBridgeSource({ initialEnabledForTests: true, requestAsset: 'fake.js', requestExportName: 'post' })
    .replace('import("./fake.js")', 'Promise.resolve({post:post})');
  const context = { post }; vm.runInNewContext(source, context);
  const result = await context.__codexLinuxAcpTaskUiBridge.send({ conversationId: 'task', agentKind: 'test-agent',
    targetMode: 'read-only', agentConfig: config('first'), resumeChildId: prior.childId, message: '' });
  assert.equal(result.error, undefined);
  assert.equal(result.resumed, true);
  assert.equal(result.childId, prior.childId);
  assert.deepEqual(sessions, [{ model: 'first', host: true, resumed: true }]);
  assert.deepEqual(controls.prompts, [], 'resuming must not replay the prior prompt');
  const follow = await context.__codexLinuxAcpTaskUiBridge.send({ conversationId: 'task', agentKind: 'test-agent',
    targetMode: 'read-only', agentConfig: config('first'), childId: prior.childId, message: 'Continue' });
  assert.equal(follow.error, undefined);
  assert.deepEqual(controls.prompts, ['Continue']);
});

test('owner-panel resume can reopen several prior trusted-host sessions without replay', async t => {
  const { service, sessions, base, stateRoot, controls } = await fixture(t);
  const store = createChildTaskStore({ rootDir: stateRoot });
  const prior = [];
  for (const model of ['first', 'second', 'ordinary']) {
    const child = await store.create({ parentTaskId: 'task', agentKind: 'test-agent', targetMode: 'read-only',
      accessMode: 'trusted-full-host', target: '/workspace', projectRoot: base.projectRoot,
      trustedWorkspaceIdentity: trustedWorkspaceIdentity(base.projectRoot), modelId: model, effortId: 'high',
      catalogRevision, runtimeRevision: HASH, actor: 'user', text: 'Prior work' });
    await store.setBinding({ childId: child.childId, sessionId: `saved-${model}`, connectionId: `old-${model}`,
      provider: 'test-agent', model });
    await store.setStatus({ childId: child.childId, status: 'failed' });
    prior.push({ child, model });
  }
  for (const { child, model } of prior) {
    const request = { conversationId: 'task', agentKind: 'test-agent', targetMode: 'read-only',
      agentConfig: config(model), resumeChildId: child.childId, message: '' };
    const grant = await service.commitOwnerDirectSend(request);
    assert.equal(grant.ok, true, grant.error);
    const resumed = await service.send({ ...request, ownerDirectToken: grant.json.ownerDirectToken });
    assert.equal(resumed.ok, true, resumed.error);
    assert.equal(resumed.json.childId, child.childId);
  }
  assert.deepEqual(sessions.map(session => session.model), ['first', 'second', 'ordinary']);
  assert.equal(sessions.every(session => session.host && session.resumed), true);
  assert.deepEqual(controls.prompts, [], 'opening several sessions must not replay any prompt');
});

for (const scenario of ['disabled', 'disabled-after-commit', 'current-ordinary-grant']) {
  test(`owner resume never widens trusted-host access when ${scenario}`, async t => {
    const control = { enabled: scenario !== 'disabled', generation: 0 };
    const { service, sessions, base, stateRoot } = await fixture(t, undefined,
      async () => ({ readAcpControlState: () => ({ ...control }) }));
    const store = createChildTaskStore({ rootDir: stateRoot });
    const prior = await store.create({ parentTaskId: 'task', agentKind: 'test-agent', targetMode: 'read-only',
      accessMode: 'trusted-full-host', target: '/workspace', projectRoot: base.projectRoot,
      trustedWorkspaceIdentity: trustedWorkspaceIdentity(base.projectRoot),
      modelId: 'first', effortId: 'high', catalogRevision, runtimeRevision: HASH, actor: 'user', text: 'Prior work' });
    await store.setBinding({ childId: prior.childId, sessionId: 'old-session', connectionId: 'old-connection',
      provider: 'test-agent', model: 'first' });
    await store.setStatus({ childId: prior.childId, status: 'failed' });
    if (scenario === 'current-ordinary-grant') {
      const draft = { ...base, agentConfigs: [config('first')], trustedHosts: [] };
      const prepared = await service.prepareGrant(draft);
      assert.equal((await service.grantCommit({ ...draft, threadId: 'task', turnId: 'turn',
        intentId: prepared.json.intentId })).ok, true);
    }
    const request = { conversationId: 'task', agentKind: 'test-agent', targetMode: 'read-only',
      agentConfig: config('first'), resumeChildId: prior.childId, message: '' };
    const committed = await service.commitOwnerDirectSend(request);
    if (scenario === 'current-ordinary-grant') {
      assert.equal(committed.ok, false, 'a current ordinary grant cannot authorize a trusted-session resume');
      assert.equal(committed.code, 'resume_tuple_mismatch');
    } else if (scenario === 'disabled') assert.equal(committed.ok, false);
    else {
      assert.equal(committed.ok, true, committed.error);
      if (scenario === 'disabled-after-commit') { control.enabled = false; control.generation++; }
      const result = await service.send({ ...request, ownerDirectToken: committed.json.ownerDirectToken });
      assert.equal(result.ok, false);
      assert.equal(result.code, 'acp_chat_off');
    }
    assert.equal(sessions.length, 0, 'the provider must not be contacted');
  });
}

for (const scenario of ['unchanged', 'replaced', 'legacy']) {
  test(`trusted host resume checks its retained workspace identity: ${scenario}`, async t => {
    const { service, sessions, base } = await fixture(t);
    const project = path.join(base.projectRoot, 'project');
    await mkdir(project);
    execFileSync('git', ['init', '-q', project]);
    const identity = trustedWorkspaceIdentity(project);
    const store = createChildTaskStore({ rootDir: path.join(base.projectRoot, 'state') });
    const prior = await store.create({ parentTaskId: 'task', agentKind: 'test-agent', targetMode: 'read-only',
      accessMode: 'trusted-full-host', target: '/workspace', projectRoot: project,
      ...(scenario === 'legacy' ? {} : { trustedWorkspaceIdentity: identity }),
      modelId: 'first', effortId: 'high', catalogRevision, runtimeRevision: HASH, actor: 'user', text: 'Prior work' });
    await store.setBinding({ childId: prior.childId, sessionId: 'old-session', connectionId: 'old-connection',
      provider: 'test-agent', model: 'first' });
    await store.setStatus({ childId: prior.childId, status: 'failed' });
    assert.equal((await store.read({ childId: prior.childId })).child.trustedWorkspaceIdentity,
      scenario === 'legacy' ? undefined : identity);
    const draft = { ...base, projectRoot: project, agentConfigs: [config('first')], trustedHosts: [hostChoice('first')] };
    const prepared = await service.prepareGrant(draft);
    assert.equal(prepared.ok, true, prepared.error);
    const committed = await service.grantCommit({ ...draft, threadId: 'task', turnId: 'turn', intentId: prepared.json.intentId });
    assert.equal(committed.ok, true, committed.error);
    if (scenario === 'replaced') {
      await rename(project, project + '-original');
      await mkdir(project);
      execFileSync('git', ['init', '-q', project]);
    }
    const result = await service.codexSend({ conversationId: 'task', sourceThreadId: 'task', sourceTurnId: 'turn',
      sourceHostId: 'local', sourceCallId: 'resume-call', resumeChildId: prior.childId,
      agentKind: 'test-agent', modelId: 'first', effortId: 'high', targetMode: 'read-only', message: 'Continue' });
    if (scenario === 'unchanged') {
      assert.equal(result.ok, true, result.error);
      assert.equal(result.json.resumed, true);
      assert.equal(result.json.childId, prior.childId, 'resume keeps the original child record');
      assert.equal(sessions.at(-1)?.resumed, true);
      const resumed = (await store.read({ childId: result.json.childId })).child;
      assert.equal(resumed.trustedWorkspaceIdentity, identity);
    } else {
      assert.equal(result.ok, false);
      assert.equal(result.code, 'resume_workspace_identity_unavailable');
      assert.equal(sessions.length, 0, 'no adapter session starts for a replaced or unproven workspace');
    }
  });
}

test('per-model trusted-host choice cannot be forged, duplicated or changed at commit', async t => {
  const { service, base } = await fixture(t);
  const draft = { ...base, agentConfigs: [config('first'), config('second')], trustedHosts: [hostChoice('first')] };
  const forged = await service.prepareGrant({ ...draft, trustedHosts: [{ ...hostChoice('first'), osUid: 0 }] });
  assert.equal(forged.ok, false);
  const duplicate = await service.prepareGrant({ ...draft, trustedHosts: [hostChoice('first'), hostChoice('first')] });
  assert.equal(duplicate.ok, false);
  const unselected = await service.prepareGrant({ ...draft, trustedHosts: [hostChoice('ordinary')] });
  assert.equal(unselected.ok, false);
  const prepared = await service.prepareGrant(draft);
  assert.equal(prepared.ok, true, prepared.error);
  const changed = await service.grantCommit({ ...draft, trustedHosts: [hostChoice('second')],
    threadId: 'task', turnId: 'turn', intentId: prepared.json.intentId });
  assert.equal(changed.ok, false);
  assert.match(changed.error, /differ from the pre-submit selection/);
});

test('a selected bracketed model identifier survives the host grant boundary', async t => {
  const { service, base } = await fixture(t);
  const draft = { ...base, agentConfigs: [config('opus[1m]')], trustedHosts: [hostChoice('opus[1m]')] };
  const prepared = await service.prepareGrant(draft);
  assert.equal(prepared.ok, true, prepared.error);
  const committed = await service.grantCommit({ ...draft, threadId: 'task', turnId: 'turn', intentId: prepared.json.intentId });
  assert.equal(committed.ok, true, committed.error);
  assert.equal(committed.json.trustedHosts[0].modelId, 'opus[1m]');
});

test('renderer confirms exact per-model host selections across prepare, commit and readback', async t => {
  const { service, base } = await fixture(t);
  const actions = new Map(Object.entries(ROUTES).map(([name, route]) => [route, name]));
  let alterEcho = false;
  const post = async (route, { params }) => {
    const action = actions.get(route), result = await service[action](params);
    if (alterEcho && action === 'prepareGrant' && result.ok)
      return { ...result, json: { ...result.json, trustedHosts: [] } };
    return result;
  };
  const context = { post, setTimeout, clearTimeout };
  vm.runInNewContext(rendererBridgeSource({ initialEnabledForTests: true, requestAsset: 'fake.js', requestExportName: 'post' })
    .replace('import("./fake.js")', 'Promise.resolve({post:post})'), context);
  const bridge = context.__codexLinuxAcpTaskUiBridge;
  const draft = { ...base, agentConfigs: [config('first'), config('ordinary')], trustedHosts: [hostChoice('first')] };
  alterEcho = true;
  const rejected = await bridge.prepareGrant(draft);
  assert.match(rejected.error, /did not confirm/);
  alterEcho = false;
  const prepared = await bridge.prepareGrant(draft);
  assert.equal(prepared.prepared, true, prepared.error);
  const committed = await bridge.grantCommit({ ...draft, threadId: 'task', turnId: 'turn', intentId: prepared.intentId });
  assert.equal(committed.committed, true, committed.error);
  assert.equal(committed.trustedHosts.length, 1);
  assert.equal(committed.trustedHosts[0].modelId, 'first');
  const status = await bridge.getGrantStatus({ conversationId: 'task' });
  assert.equal(status.state, 'active', status.error);
  assert.equal(status.trustedHosts[0].modelId, 'first');
});

async function ownerTrustedSend(service, base, child, message, targetMode, modelId = 'first') {
  const request = { conversationId: base.conversationId, agentKind: 'test-agent', targetMode,
    agentConfig: config(modelId, targetMode === 'isolated-worktree' || targetMode === 'current-branch' ? targetMode : undefined),
    message, ...(targetMode === 'current-branch' ? { acknowledgedDirectBranch: true } : {}),
    ...(child === null ? { sourceCheckout: base.projectRoot } : { childId: child }) };
  const token = await service.commitOwnerDirectSend(request);
  if (token.ok !== true) return token;
  return service.send({ ...request, ownerDirectToken: token.json.ownerDirectToken });
}

test('a trusted isolated-worktree dispatch and follow-up preserve the retained tuple', async t => {
  const { service, sessions, base } = await fixture(t);
  execFileSync('git', ['-C', base.projectRoot, 'commit', '--allow-empty', '-qm', 'init']);
  const draft = { ...base, agentConfigs: [config('first', 'isolated-worktree')], trustedHosts: [hostChoice('first')] };
  const prepared = await service.prepareGrant(draft);
  assert.equal(prepared.ok, true, prepared.error);
  const committed = await service.grantCommit({ ...draft, threadId: 'task', turnId: 'turn', intentId: prepared.json.intentId });
  assert.equal(committed.ok, true, committed.error);
  const created = await ownerTrustedSend(service, base, null, 'work', 'isolated-worktree');
  assert.equal(created.ok, true, created.error);
  assert.ok(created.json.childId);
  assert.deepEqual(sessions, [{ model: 'first', host: true }]);
  // A follow-up on the same child with the retained tuple dispatches normally.
  const followed = await ownerTrustedSend(service, base, created.json.childId, 'follow-up', 'isolated-worktree');
  assert.equal(followed.ok, true, followed.error);
  assert.equal(followed.json.childId, created.json.childId);
  const store = createChildTaskStore({ rootDir: path.join(base.projectRoot, 'state') });
  const recorded = (await store.read({ childId: created.json.childId })).child;
  assert.equal(recorded.accessMode, 'trusted-full-host');
  assert.equal(recorded.targetMode, 'isolated-worktree');
  // A follow-up reuses the live session (no duplicate launch).
  assert.equal(sessions.length, 1);
  assert.ok(sessions.every(row => row.host === true), 'the retained tuple ran on the trusted route');
});

test('independent native settled trusted-host starts bind while a same-child send stays queued', async t => {
  const kind = 'codex-acp', targetMode = 'isolated-worktree';
  const { service, sessions, base, controls, root, stateRoot } = await fixture(t, [targetMode], null, { kind });
  const threadId = randomUUID(), turnId = randomUUID();
  const role = 'code-reviewer';
  const modelIds = ['first', 'second'];
  const seats = modelIds.map(model => ({ agent: kind, model, 'reasoning-effort': 'high' }));
  const roles = Object.fromEntries(['investigator', 'planner', 'architect', 'workhorse', 'critic', role]
    .map(name => [name, { quorum: 1, width: name === role ? 2 : 1, seats: name === role ? seats : seats.slice(0, 1) }]));
  const council = path.join(root, '.codex-council');
  await mkdir(council);
  await writeFile(path.join(council, 'config.jsonc'), JSON.stringify({ version: 2, roles }));
  await writeFile(path.join(council, role + '.md'), `---\nrole: ${role}\n---\nBounded fixture review.\n`);
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
  git('add', '.codex-council');
  git('commit', '-qm', 'fixture checkout');
  const sourceRevision = git('rev-parse', 'HEAD');
  const { turnPolicy } = await loadProjectCouncilDefaults({ projectRoot: root });
  const draft = { ...base, conversationId: threadId, agentConfigs: modelIds.map(id => ({ ...config(id, targetMode), kind })),
    trustedHosts: modelIds.map(id => ({ ...hostChoice(id), agentKind: kind })),
    councilPreferences: { version: 1, revision: turnPolicy.revision, rankWorkhorses: false,
      parallelAgents: Object.fromEntries(Object.keys(roles).map(name => [name, name === role ? 2 : 0])) } };
  const prepared = await service.prepareGrant(draft);
  assert.equal(prepared.ok, true, prepared.error);
  const committed = await service.grantCommit({ ...draft, threadId, turnId, intentId: prepared.json.intentId });
  assert.equal(committed.ok, true, committed.error);

  const turn = { id: turnId, status: 'inProgress', items: [] };
  const connection = { hostId: 'local', connection: {}, disposed: false, isLocalAppServerConnection: () => true,
    captureRequestLifetime: () => () => {}, registerInternalNotificationHandler: () => () => {},
    readThread: async () => ({ id: threadId, cwd: root, turns: [turn] }) };
  observeMcpSource(connection, { method: 'turn/started', params: { threadId, turn } });
  const calls = [];
  function send(modelId, message, overrides = {}) {
    const callId = randomUUID();
    const args = { agent_kind: kind, model_id: modelId, effort_id: 'high', target_mode: targetMode,
      message, completion: 'settled', council_role: role, phase_id: 'concurrency-fixture',
      source_revision: sourceRevision, purpose_label: '[code-reviewer] Fixture review',
      intent_id: 'parallel_' + (calls.length + 1), write_scope: { prefixes: ['reviews/' + modelId] }, ...overrides };
    const item = { type: 'mcpToolCall', id: callId, server: 'codex_app',
      tool: 'acp_send_child_task', status: 'inProgress', arguments: structuredClone(args) };
    turn.items.push(item);
    observeMcpSource(connection, { method: 'item/started', params: { threadId, turnId, item } });
    const response = mcpIngress(() => connection, { callerSource: 'codex', hostId: 'local',
      params: { namespace: item.server, tool: item.tool, threadId, turnId, callId, arguments: args } },
    new AbortController().signal, (origin, input, witnesses) => dispatchNative(service, origin, input, witnesses), coreIngress)
      .then(frame => JSON.parse(frame.contentItems[0].text));
    calls.push(response);
    return response;
  }

  const store = createChildTaskStore({ rootDir: stateRoot });
  const ledger = createChildTransferLedger({ rootDir: stateRoot });
  const hasPrompt = message => controls.prompts.some(text => text.includes(message));
  const { resolve: release, promise: gate } = Promise.withResolvers();
  controls.sendGate = gate;
  try {
    let firstResult;
    const first = send('first', 'first prompt').then(result => { firstResult = result; return result; });
    await waitForCondition(() => firstResult !== undefined || hasPrompt('first prompt'), 'the first prompt reaches the held adapter');
    assert.equal(firstResult === undefined, true, firstResult?.code);
    // The first invocation already captured the gate. Future prompts can finish.
    controls.sendGate = null;
    const { children: [firstRow] } = await store.list({ parentTaskId: threadId });
    const firstChild = (await store.read({ childId: firstRow.childId })).child;
    assert.ok(firstChild.binding);
    assert.equal(firstChild.accessMode, 'trusted-full-host');

    let secondResult;
    send('second', 'second prompt').then(result => { secondResult = result; });
    await waitForCondition(() => secondResult !== undefined, 'the independent send settles before release');
    assert.equal(secondResult.ok, true, secondResult.code);
    assert.equal(hasPrompt('second prompt'), true);
    assert.equal(firstResult === undefined, true);
    const secondChild = (await store.read({ childId: secondResult.childId })).child;
    assert.equal(secondChild.accessMode, 'trusted-full-host');
    assert.equal(secondChild.targetMode, targetMode);
    assert.ok(firstChild.worktree?.path && secondChild.worktree?.path);
    assert.notEqual(secondChild.worktree.path, firstChild.worktree.path);
    assert.ok(secondChild.binding?.sessionId);
    assert.equal(secondChild.binding.sessionId === firstChild.binding.sessionId, false);

    let followUpResult;
    const followUp = send('first', 'same-child follow-up', { child_id: firstChild.childId })
      .then(result => { followUpResult = result; return result; });
    await waitForCondition(async () => {
      const state = await service.read({ conversationId: threadId, childId: firstChild.childId });
      return followUpResult !== undefined || state.json?.followUps?.queueLength === 1;
    }, 'the same-child send is queued during the held prompt');
    assert.equal(followUpResult === undefined, true, followUpResult?.code);
    assert.equal(controls.prompts.length, 2);
    assert.equal(hasPrompt('same-child follow-up'), false);
    const wrongModel = await send('ordinary', 'ungranted model');
    assert.equal(wrongModel.ok, false);
    const wrongTarget = await send('first', 'ungranted branch', { target_mode: 'current-branch' });
    assert.equal(wrongTarget.ok, false);
    assert.deepEqual(sessions, [{ model: 'first', host: true }, { model: 'second', host: true }]);

    release();
    assert.equal((await first).ok, true);
    await waitForCondition(() => hasPrompt('same-child follow-up'), 'the queued prompt runs after release');
    const continued = await followUp;
    assert.equal(continued.ok, true, continued.code);
    assert.equal(continued.childId === firstChild.childId, true);
    for (const [intent, child] of [['parallel_1', firstChild], ['parallel_2', secondChild]]) {
      const row = await ledger.readSendIntent(threadId, intent);
      assert.equal(row?.state, 'settled');
      assert.equal(row?.childId === child.childId, true);
    }
    assert.equal(git('rev-parse', 'HEAD'), sourceRevision);
  } finally {
    release();
    await Promise.allSettled(calls);
    await service.shutdown();
  }
});

// The reported failure: unassigned DeepSeek sessions with trusted full-host access and
// isolated worktrees, started while the granted project is checked out at a commit without a Council.
for (const automatic of [true, false])
test(`unassigned trusted DeepSeek worktrees start from each policy-free snapshot under one ${automatic ? 'automatic' : 'manually approved'} grant`, async t => {
  const kind = 'deepseek', targetMode = 'isolated-worktree', role = 'code-reviewer';
  const home = await mkdtemp(path.join(os.tmpdir(), 'trusted-snapshot-home-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const { service, sessions, base, controls, root } = await fixture(t, [targetMode], async stateRoot => ({
    planApprovalStore: createPlanApprovalStore({ rootDir: stateRoot }), readProjectAgentConfig, explainPlanApproval,
    checkPlanApproval: (params, context) => checkPlanApproval(params, home, context) }), { kind });
  const threadId = randomUUID(), turnId = randomUUID(), council = path.join(root, '.codex-council');
  const git = (...args) => execFileSync('git', ['-C', root, '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { encoding: 'utf8', stdio: 'pipe' }).trim();
  const roleNames = ['investigator', 'planner', 'architect', 'workhorse', 'critic', role];
  await mkdir(council);
  await writeFile(path.join(council, 'config.jsonc'), JSON.stringify({ version: 2, roles: Object.fromEntries(roleNames.map(name =>
    [name, { quorum: 0, width: 1, seats: name === role ? [{ agent: kind, model: 'second', 'reasoning-effort': 'high' }] : [] }])) }));
  await writeFile(path.join(council, 'agents.json'), JSON.stringify({ schemaVersion: 1, agents: { [kind]: 'enabled' } }));
  await writeFile(path.join(council, role + '.md'), '# Code Reviewer\n\nBounded fixture review.\n');
  await writeFile(path.join(council, '.gitignore'), '/model-catalog.jsonc\n');
  await writeFile(path.join(root, '.git/info/exclude'), '/state/\n');
  git('checkout', '-q', '-B', 'main'); git('add', '.'); git('commit', '-qm', 'council');
  const commits = { main: git('rev-parse', 'HEAD') };
  git('checkout', '-q', '--orphan', 'snapshot-a'); git('rm', '-rfq', '.');
  for (const name of ['a', 'b']) {
    if (name === 'b') git('checkout', '-q', '-b', 'snapshot-b');
    await writeFile(path.join(root, 'skill.md'), 'snapshot ' + name + '\n'); git('add', 'skill.md'); git('commit', '-qm', name);
    commits['snapshot-' + name] = git('rev-parse', 'HEAD');
  }
  git('checkout', '-q', 'main');
  await writeFile(path.join(council, 'model-catalog.jsonc'), '{}\n');

  const turn = { id: turnId, status: 'inProgress', items: [] };
  const connection = { hostId: 'local', connection: {}, disposed: false, isLocalAppServerConnection: () => true,
    captureRequestLifetime: () => () => {}, registerInternalNotificationHandler: () => () => {},
    readThread: async () => ({ id: threadId, cwd: root, turns: [turn] }) };
  const started = { method: 'turn/started', params: { threadId, turn } };
  observeMcpSource(connection, started); observePlanApproval(connection, started);
  const { turnPolicy } = await loadProjectCouncilDefaults({ projectRoot: root });
  if (automatic) assert.equal(service.setPlanAutoApproval({ conversationId: threadId, enabled: true, operationId: 'a'.repeat(32),
    expectedRevision: service.readPlanAutoApproval({ conversationId: threadId }).json.revision }).ok, true);
  const modelIds = ['first', 'second'];
  const draft = { ...base, conversationId: threadId, agentConfigs: modelIds.map(id => ({ ...config(id, targetMode), kind })),
    trustedHosts: modelIds.map(id => ({ ...hostChoice(id), agentKind: kind })),
    councilPreferences: { version: 1, revision: turnPolicy.revision, rankWorkhorses: false, autoApprovePlans: automatic,
      parallelAgents: Object.fromEntries(roleNames.map(name => [name, name === role ? 1 : 0])) } };
  const prepared = await service.prepareGrant(draft); assert.equal(prepared.ok, true, prepared.error);
  const committed = await service.grantCommit({ ...draft, threadId, turnId, intentId: prepared.json.intentId });
  assert.equal(committed.ok, true, committed.error);

  // What the adapter is actually handed, read from the workspace at provider contact.
  const reached = [];
  controls.onCreate = (childId, input) => {
    const cwd = input.target, at = (...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
    reached.push({ childId, cwd, head: at('rev-parse', 'HEAD'), files: at('ls-files').split('\n'), targetMode: input.targetMode,
      accessMode: input.trustedHost?.selection?.snapshot().accessMode ?? null, model: input.selection.modelId });
  };
  let sent = 0;
  const send = (message, overrides = {}) => {
    const callId = randomUUID();
    const args = { agent_kind: kind, model_id: 'first', effort_id: 'high', target_mode: targetMode, message, completion: 'settled',
      purpose_label: '[task:benchmark] ' + message, intent_id: 'snapshot_' + ++sent, ...overrides };
    const item = { type: 'mcpToolCall', id: callId, server: 'codex_app', tool: 'acp_send_child_task', status: 'inProgress',
      arguments: structuredClone(args) };
    turn.items.push(item);
    observeMcpSource(connection, { method: 'item/started', params: { threadId, turnId, item } });
    return mcpIngress(() => connection, { callerSource: 'codex', hostId: 'local',
      params: { namespace: item.server, tool: item.tool, threadId, turnId, callId, arguments: args } },
    new AbortController().signal, (origin, input, witnesses) => dispatchNative(service, origin, input, witnesses), coreIngress)
      .then(frame => JSON.parse(frame.contentItems[0].text));
  };
  const source = { conversationId: threadId, sourceThreadId: threadId, sourceTurnId: turnId, sourceHostId: 'local' };
  const grant = async () => (await service.codexGrant(source)).json;
  const original = await grant();
  assert.equal(original.orchestrationPolicy.autoApprovePlans, automatic);

  if (!automatic) {
    git('checkout', '-q', 'snapshot-a');
    const unapproved = await send('unapproved');
    assert.equal(unapproved.ok, false); assert.equal(unapproved.planStatus, 'plan-not-observed'); assert.equal(reached.length, 0);
    const text = ['ACP round plan:', '', '- Objective: Compare the snapshots.', '- Council this turn: Unassigned DeepSeek.',
      '- Who gets what, and why: One fresh session per snapshot.', '- Access: Trusted host, isolated worktrees.', '- Bounds: Six prompts.'].join('\n');
    const scope = { threadId, turnId }, profile = 'a'.repeat(64), itemId = 'decision-call';
    observePlanApproval(connection, { method: 'item/completed', params: { ...scope, item: { type: 'agentMessage', id: 'plan', text } } });
    observePlanApproval(connection, { id: 7, method: 'item/tool/requestUserInput', params: { ...scope, itemId, questions: [{ id: 'decision',
      header: 'Approval', question: 'Approve?', isOther: false, isSecret: false,
      options: ['Approve', 'Decline', 'Give feedback'].map(label => ({ label })) }] } });
    observePlanApproval(connection, { id: 7, result: { answers: { decision: { answers: ['Approve'] } } } }, true);
    const journal = path.join(home, 'structured-user-decisions', profile);
    await mkdir(journal, { recursive: true, mode: 0o700 });
    const digest = value => 'sha256:' + createHash('sha256').update(value).digest('hex');
    await writeFile(path.join(journal, 'journal.json'), JSON.stringify({ schema_version: 2, records: [{ key: 'fixture',
      binding: { schema_version: 1, namespace: 'codex_app', tool: 'request_user_decision', mode: 'approval', profile_id: profile,
        auth_mode: 'fixture', auth_revision: 0, host_id: 'fixture', thread_id: threadId, turn_id: turnId, call_id: itemId,
        decision_id: 'snapshots', version: '1', artifact_digest: digest(text), request_digest: digest('request') },
      state: { status: 'resolved', disposition: 'approved', answers: ['Approve'], resolved_at_ms: Date.now() } }] }), { mode: 0o600 });
  }

  const worktrees = new Set();
  for (const branch of ['snapshot-a', 'snapshot-b', 'main']) {
    git('checkout', '-q', branch);
    const before = reached.length, report = await grant();
    assert.equal(report.orchestrationPolicy.autoApprovePlans, automatic, branch + ' reports the owner\'s own setting');
    assert.match(report.orchestrationPolicy.planApproval, automatic ? /The owner enabled automatic/ : /approval is off for this turn/);
    assert.deepEqual(report.agents, original.agents, branch + ' changes no granted tuple, target or access');
    const results = await Promise.all([send(branch + ' one'), send(branch + ' two')]);
    for (const result of results) assert.equal(result.ok, true, branch + ': ' + (result.error ?? result.code));
    const arrived = reached.slice(before); assert.equal(arrived.length, 2);
    for (const contact of arrived) {
      assert.equal(contact.head, commits[branch], branch + ' is the commit the adapter works in');
      assert.equal(contact.files.includes('skill.md'), branch !== 'main');
      assert.equal(contact.files.some(file => file.startsWith('.codex-council/')), branch === 'main');
      assert.equal(contact.accessMode, 'trusted-full-host'); assert.equal(contact.targetMode, targetMode);
      assert.notEqual(contact.cwd, root); worktrees.add(contact.cwd);
    }
    assert.equal(git('branch', '--show-current'), branch, 'the project checkout itself is untouched');
  }
  assert.equal(worktrees.size, 6); assert.equal(controls.prompts.length, 6);
  assert.ok(sessions.every(session => session.host === true));

  // The same grant still refuses what it never covered.
  git('checkout', '-q', 'snapshot-a');
  for (const [name, overrides] of Object.entries({ 'council role': { model_id: 'second', council_role: role, phase_id: 'review',
    source_revision: commits['snapshot-a'], purpose_label: '[code-reviewer] Review', write_scope: { prefixes: ['reviews'] } },
  'shared checkout': { target_mode: 'current-branch' }, 'ungranted model': { model_id: 'ordinary' } })) {
    const refused = await send(name, overrides);
    assert.equal(refused.ok, false, name); if (name === 'council role') assert.equal(refused.planStatus, 'council-policy-changed');
  }
  await mkdir(path.join(council, 'config'));
  assert.equal((await send('leftover policy')).planStatus, 'council-policy-changed');
  assert.equal(reached.length, 6); assert.equal(controls.prompts.length, 6);
});

test('a trusted send refuses a tuple whose config drops the worktree ceiling', async t => {
  const { service, sessions, base } = await fixture(t);
  // The pre-fix panel resume built this shape: a read-only config beside an
  // isolated-worktree target. The host must refuse it, never dispatch it.
  const wrongDraft = { ...base, agentConfigs: [config('first')], trustedHosts: [hostChoice('first')] };
  const prepared = await service.prepareGrant(wrongDraft);
  assert.equal(prepared.ok, true, prepared.error);
  const committed = await service.grantCommit({ ...wrongDraft, threadId: 'task', turnId: 'turn', intentId: prepared.json.intentId });
  assert.equal(committed.ok, true, committed.error);
  const request = { conversationId: base.conversationId, agentKind: 'test-agent',
    targetMode: 'isolated-worktree', agentConfig: config('first'),
    message: 'work', sourceCheckout: base.projectRoot };
  const token = await service.commitOwnerDirectSend(request);
  assert.equal(token.ok, true, token.error);
  const refused = await service.send({ ...request, ownerDirectToken: token.json.ownerDirectToken });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'trusted_host_selection_mismatch');
  assert.equal(refused.delivery, 'not-dispatched');
  assert.equal(sessions.length, 0, 'nothing was launched on a mismatched tuple');
});

test('a trusted worktree follow-up preserves the retained tuple and never replays the prompt', async t => {
  const { service, sessions, base } = await fixture(t);
  execFileSync('git', ['-C', base.projectRoot, 'commit', '--allow-empty', '-qm', 'init']);
  const draft = { ...base, agentConfigs: [config('first', 'isolated-worktree')], trustedHosts: [hostChoice('first')] };
  const prepared = await service.prepareGrant(draft);
  assert.equal(prepared.ok, true, prepared.error);
  const committed = await service.grantCommit({ ...draft, threadId: 'task', turnId: 'turn', intentId: prepared.json.intentId });
  assert.equal(committed.ok, true, committed.error);
  const ownerSend = (call, child, message) => {
    const request = { conversationId: base.conversationId, agentKind: 'test-agent',
      targetMode: 'isolated-worktree', agentConfig: config('first', 'isolated-worktree'), message,
      ...(child === null ? { sourceCheckout: base.projectRoot } : { childId: child }) };
    return service.commitOwnerDirectSend(request).then(token => {
      if (token.ok !== true) return token;
      return service.send({ ...request, ownerDirectToken: token.json.ownerDirectToken });
    });
  };
  const created = await ownerSend('work', null, 'work');
  assert.equal(created.ok, true, created.error);
  const childId = created.json.childId;
  // The prompt ran once; a follow-up reuses the session instead of a new one.
  const followed = await ownerSend('follow', childId, 'follow-up');
  assert.equal(followed.ok, true, followed.error);
  assert.equal(followed.json.childId, childId);
  const store = createChildTaskStore({ rootDir: path.join(base.projectRoot, 'state') });
  const recorded = (await store.read({ childId })).child;
  const promptCount = recorded.messages.filter(m => m.actor !== 'agent').length;
  assert.equal(promptCount, 2, 'exactly two prompts were dispatched; none replayed');
  assert.equal(recorded.accessMode, 'trusted-full-host');
  assert.equal(recorded.targetMode, 'isolated-worktree');
  assert.ok(sessions.every(row => row.host === true), 'both sends ran on the trusted route');
  assert.equal(sessions.length, 1, 'follow-up reused the live session');
});

test('ordinary read-only session resumes same-child without replay', async t => {
  // Same-session identity on the ordinary (confined) path: the session
  // opens once, an empty resume re-enters it, history is preserved, and
  // no prior prompt replays.
  const { service, sessions, base } = await fixture(t);
  const draft = { ...base, agentConfigs: [config('ordinary')] };
  const prepared = await service.prepareGrant(draft);
  assert.equal(prepared.ok, true, prepared.error);
  const committed = await service.grantCommit({ ...draft, threadId: 'task', turnId: 'turn', intentId: prepared.json.intentId });
  assert.equal(committed.ok, true, committed.error);
  const send = (call, child) => service.codexSend({ conversationId: 'task', sourceThreadId: 'task',
    sourceTurnId: 'turn', sourceHostId: 'local', sourceCallId: call, childId: child?.childId ?? null,
    agentKind: 'test-agent', modelId: 'ordinary', effortId: 'high', targetMode: 'read-only', message: 'work' });
  const created = await send('ro-create', null);
  assert.equal(created.ok, true, created.error);
  const childId = created.json.childId;
  assert.equal(sessions.length, 1);
  const resumed = await ownerTrustedSend(service, base, childId, 'follow-up', 'read-only', 'ordinary');
  assert.equal(resumed.ok, true, resumed.error);
  assert.equal(resumed.json.childId, childId);
  const store = createChildTaskStore({ rootDir: path.join(base.projectRoot, 'state') });
  const recorded = (await store.read({ childId })).child;
  const prompts = recorded.messages.filter(m => m.actor !== 'agent');
  assert.equal(prompts.length, 2, 'exactly two prompts; resume replays nothing');
  assert.equal(recorded.accessMode, undefined, 'ordinary access records no trusted mark');
  // Trusted route never engaged for an ordinary child.
  assert.equal(sessions.filter(row => row.host).length, 0);
});

test('ordinary current-branch session resumes same-child without a worktree hold', async t => {
  const { service, sessions, base } = await fixture(t, ['read-only', 'isolated-worktree', 'current-branch'], null, {}, true);
  execFileSync('git', ['-C', base.projectRoot, 'commit', '--allow-empty', '-qm', 'init']);
  const draft = { ...base, agentConfigs: [config('ordinary', 'current-branch')] };
  const prepared = await service.prepareGrant(draft);
  assert.equal(prepared.ok, true, prepared.error);
  const committed = await service.grantCommit({ ...draft, threadId: 'task', turnId: 'turn', intentId: prepared.json.intentId });
  assert.equal(committed.ok, true, committed.error);
  // Current-branch writes go through the owner grant, not the codex tool.
  const send = (call, child) => {
    const request = { conversationId: base.conversationId, agentKind: 'test-agent', targetMode: 'current-branch',
      agentConfig: config('ordinary', 'current-branch'), message: 'work', acknowledgedDirectBranch: true,
      ...(child === null ? { sourceCheckout: base.projectRoot } : { childId: child }) };
    const grantRequest = { ...request };
    return service.commitOwnerDirectSend(request).then(token => {
      if (token.ok !== true) return token;
      return service.send({ ...request, ownerDirectToken: token.json.ownerDirectToken });
    });
  };
  const created = await send('cc-create', null);
  assert.equal(created.ok, true, created.error);
  const childId = created.json.childId;
  assert.equal(sessions.length, 1);
  const followed = await ownerTrustedSend(service, base, childId, 'follow-up', 'current-branch', 'ordinary');
  assert.equal(followed.ok, true, followed.error);
  assert.equal(followed.json.childId, childId);
  // No isolated worktree was needed for a current-branch resume.
  assert.equal(sessions.filter(row => row.host).length, 0);
});

test('a closed current-branch session resumes with its verified checkout and no replay', async t => {
  const { service, sessions, base, controls } = await fixture(t,
    ['read-only', 'isolated-worktree', 'current-branch'], null, {}, true);
  execFileSync('git', ['-C', base.projectRoot, 'commit', '--allow-empty', '-qm', 'init']);
  controls.sendResult = { messages: [], turnComplete: false, sessionClosed: true, cleanupComplete: true,
    terminalSummary: { outcome: 'FAILED', completeness: 'COMPLETE', reason: 'REMOTE_ERROR' } };
  const request = { conversationId: base.conversationId, agentKind: 'test-agent', targetMode: 'current-branch',
    agentConfig: config('ordinary', 'current-branch'), message: 'work', acknowledgedDirectBranch: true,
    sourceCheckout: base.projectRoot };
  const grant = await service.commitOwnerDirectSend(request);
  assert.equal(grant.ok, true, grant.error);
  const failed = await service.send({ ...request, ownerDirectToken: grant.json.ownerDirectToken });
  assert.equal(failed.status, 'failed', failed.error);
  const childId = failed.childId ?? failed.json?.childId;
  const before = (await service.read({ conversationId: base.conversationId, childId })).json.child;
  const resume = { ...request, resumeChildId: childId, message: '' };
  controls.checkoutPathOverride = path.join(base.projectRoot, 'wrong-checkout');
  const badGrant = await service.commitOwnerDirectSend(resume);
  assert.equal(badGrant.ok, true, badGrant.error);
  const refused = await service.send({ ...resume, ownerDirectToken: badGrant.json.ownerDirectToken });
  assert.equal(refused.ok, false);
  // With the full durable inspection, a nonexistent checkout path is
  // unavailable (prover/inspection failure) rather than a stored-mismatch
  // changed. A real HEAD move on an existing checkout is changed (see
  // host-owner-current-branch-prover.test).
  assert.equal(refused.code, 'resume_checkout_unavailable');
  assert.equal(sessions.length, 1);
  controls.checkoutPathOverride = null;
  const resumeGrant = await service.commitOwnerDirectSend(resume);
  assert.equal(resumeGrant.ok, true, resumeGrant.error);
  const resumed = await service.send({ ...resume, ownerDirectToken: resumeGrant.json.ownerDirectToken });
  assert.equal(resumed.ok, true, resumed.error);
  assert.equal(resumed.json.childId, childId);
  assert.equal(resumed.json.resumed, true);
  assert.equal(sessions.filter(row => row.resumed).length, 1);
  const after = (await service.read({ conversationId: base.conversationId, childId })).json.child;
  assert.deepEqual(after.messages, before.messages);
});

test('trusted current-branch resume does not start while host cleanup is unconfirmed', async t => {
  const { service, sessions, base, controls } = await fixture(t,
    ['read-only', 'isolated-worktree', 'current-branch'], null, {}, true);
  execFileSync('git', ['-C', base.projectRoot, 'commit', '--allow-empty', '-qm', 'init']);
  const selected = { ...base, agentConfigs: [config('first', 'current-branch')], trustedHosts: [hostChoice('first')] };
  const prepared = await service.prepareGrant(selected);
  assert.equal(prepared.ok, true, prepared.error);
  const committed = await service.grantCommit({ ...selected, threadId: 'task', turnId: 'turn', intentId: prepared.json.intentId });
  assert.equal(committed.ok, true, committed.error);
  controls.sendResult = { messages: [], turnComplete: false, sessionClosed: true, cleanupComplete: true,
    terminalSummary: { outcome: 'FAILED', completeness: 'COMPLETE', reason: 'REMOTE_ERROR' } };
  const request = { conversationId: base.conversationId, agentKind: 'test-agent', targetMode: 'current-branch',
    agentConfig: config('first', 'current-branch'), message: 'work', acknowledgedDirectBranch: true,
    sourceCheckout: base.projectRoot };
  const grant = await service.commitOwnerDirectSend(request);
  assert.equal(grant.ok, true, grant.error);
  const failed = await service.send({ ...request, ownerDirectToken: grant.json.ownerDirectToken });
  assert.equal(failed.status, 'reconciliation-required', failed.error);
  const childId = failed.childId ?? failed.json?.childId;
  const resume = { ...request, resumeChildId: childId, message: '' };
  const resumeGrant = await service.commitOwnerDirectSend(resume);
  assert.equal(resumeGrant.ok, true, resumeGrant.error);
  const resumed = await service.send({ ...resume, ownerDirectToken: resumeGrant.json.ownerDirectToken });
  assert.equal(resumed.ok, false);
  assert.equal(resumed.code, 'resume_reconciliation_required');
  assert.equal(sessions.filter(row => row.resumed).length, 0);
});


test('host restart preserves the trusted child without launching a session', async t => {
  const first = await fixture(t);
  const { service, sessions, base, hosts } = first;
  execFileSync('git', ['-C', base.projectRoot, 'commit', '--allow-empty', '-qm', 'init']);
  const draft = { ...base, agentConfigs: [config('first', 'isolated-worktree')], trustedHosts: [hostChoice('first')] };
  const prepared = await service.prepareGrant(draft);
  assert.equal(prepared.ok, true, prepared.error);
  const committed = await service.grantCommit({ ...draft, threadId: 'task', turnId: 'turn', intentId: prepared.json.intentId });
  assert.equal(committed.ok, true, committed.error);
  const created = await ownerTrustedSend(service, base, null, 'work', 'isolated-worktree');
  assert.equal(created.ok, true, created.error);
  const childId = created.json.childId;
  assert.equal(sessions.length, 1);
  // Simulate a host restart: tear the service down and rebuild it on the
  // same state. The task lease does not survive a restart, so the stranded
  // child must still resume on its preserved session home and tuple.
  await service.shutdown();
  const stateRoot = path.join(base.projectRoot, 'state');
  const routes = createTrustedHostRoutes();
  routes.register('test-agent', { routeId: 'test-host', accessModes: ['trusted-full-host'],
    runtimeDigest: HASH, launchReady: true, runtimeDescriptor: { runtimeDigest: HASH } });
  const second = createAcpChildTaskHost({ rootDir: stateRoot, trustedHostRoutes: routes,
    storeFactory: createChildTaskStore });
  hosts.push(second);
  second.registerCheckoutWriterProver('test-agent', async () => ({ verified: true,
    writerId: 'writer-1', checkoutPath: base.projectRoot,
    headCommit: execFileSync('git', ['-C', base.projectRoot, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim() }));
  const secondSessions = [];
  second.registerAgentAdapter({ kind: 'test-agent', label: 'Test agent', trustedHost: true,
    trustedHostTargetModes: ['read-only', 'isolated-worktree', 'current-branch'],
    role: { roleId: 'test-readonly' }, readOnlyRole: { roleId: 'test-readonly' },
    worktreeRole: { roleId: 'test-worktree' }, nativeCurrentBranchRole: { roleId: 'test-checkout' },
    readinessCheck: async () => ({ eligible: true, status: 'ready', installedVersion: '1', installedCliVersion: '1',
      runtimeIdentityVerified: true, confinementVerified: true, runtimeRevision: HASH, modelOptions: models,
      modelDiscovery: { source: 'acp-session-config', observedAt: new Date().toISOString() } }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async ({ target, targetMode }) => ({ target: targetMode === 'current-branch' ? root2() : (target ?? '/workspace') }),
    createSession: async ({ childId, selection, trustedHost }) => {
      secondSessions.push({ model: selection.modelId, host: trustedHost != null, created: true });
      return { sessionId: 'session-' + childId, connectionId: 'connection-' + childId,
        jobId: 'job-1', provider: 'test-agent', model: selection.modelId };
    },
    resumeSession: async ({ childId, sessionId, selection, trustedHost }) => {
      secondSessions.push({ model: selection.modelId, host: trustedHost != null, resumed: true });
      return { sessionId, connectionId: 'connection-' + childId,
        jobId: 'job-1', provider: 'test-agent', model: selection.modelId };
    },
    sendMessage: async ({ childId }) => ({ messages: [{ messageId: 'reply-' + childId,
      actor: 'agent', text: 'fixture reply' }], turnComplete: true, sessionClosed: false, nextJobId: 'job-2' }),
    cancel: async ({ jobId }) => ({ cancelled: true, reconciled: true, jobId, descendants: [] }),
    shutdown: async () => ({ confirmedEmpty: true }) });
  function root2() { return base.projectRoot; }
  const restarted = await second.codexSend({ conversationId: 'task', sourceThreadId: 'task',
    sourceTurnId: 'turn', sourceHostId: 'local', sourceCallId: 'post-restart', childId,
    agentKind: 'test-agent', modelId: 'first', effortId: 'high', targetMode: 'isolated-worktree', message: 'x' });
  // No turn grant survives restart, so codex cannot resume here; assert the
  // durable child and its tuple survive the restart boundary instead.
  const store = createChildTaskStore({ rootDir: stateRoot });
  const recorded = (await store.read({ childId })).child;
  assert.equal(recorded.targetMode, 'isolated-worktree');
  assert.equal(recorded.accessMode, 'trusted-full-host');
  assert.equal(recorded.modelId, 'first');
  assert.equal(secondSessions.length, 0, 'no session launched across the restart boundary without a fresh grant');
});

test('trusted read-only session follows up under the same tuple', async t => {
  const { service, sessions, base } = await fixture(t);
  const draft = { ...base, agentConfigs: [config('first')], trustedHosts: [hostChoice('first')] };
  const prepared = await service.prepareGrant(draft);
  assert.equal(prepared.ok, true, prepared.error);
  const committed = await service.grantCommit({ ...draft, threadId: 'task', turnId: 'turn', intentId: prepared.json.intentId });
  assert.equal(committed.ok, true, committed.error);
  const created = await service.codexSend({ conversationId: 'task', sourceThreadId: 'task',
    sourceTurnId: 'turn', sourceHostId: 'local', sourceCallId: 'tr-ro', agentKind: 'test-agent',
    modelId: 'first', effortId: 'high', targetMode: 'read-only', message: 'work' });
  assert.equal(created.ok, true, created.error);
  assert.deepEqual(sessions, [{ model: 'first', host: true }]);
  const followed = await ownerTrustedSend(service, base, created.json.childId, 'follow-up', 'read-only');
  assert.equal(followed.ok, true, followed.error);
  assert.equal(followed.json.childId, created.json.childId);
  assert.equal(sessions.length, 1, 'follow-up reuses the live session');
});

test('trusted current-branch session follows up under the same tuple', async t => {
  const { service, sessions, base } = await fixture(t, ['read-only', 'isolated-worktree', 'current-branch'], null, {}, true);
  execFileSync('git', ['-C', base.projectRoot, 'commit', '--allow-empty', '-qm', 'init']);
  const draft = { ...base, agentConfigs: [config('first', 'current-branch')], trustedHosts: [hostChoice('first')],
    acknowledgedDirectBranch: true };
  const prepared = await service.prepareGrant(draft);
  assert.equal(prepared.ok, true, prepared.error);
  const committed = await service.grantCommit({ ...draft, threadId: 'task', turnId: 'turn', intentId: prepared.json.intentId });
  assert.equal(committed.ok, true, committed.error);
  const created = await ownerTrustedSend(service, base, null, 'work', 'current-branch');
  assert.equal(created.ok, true, created.error);
  const followed = await ownerTrustedSend(service, base, created.json.childId, 'follow-up', 'current-branch');
  assert.equal(followed.ok, true, followed.error);
  assert.equal(followed.json.childId, created.json.childId);
  assert.ok(sessions.length >= 1 && sessions.every(row => row.host === true), 'both sends ran trusted');
});

function registerAlternateRoute(routes) {
  routes.register('test-agent', { routeId: 'alt-host', accessModes: ['trusted-full-host'],
    runtimeDigest: HASH, launchReady: true, runtimeDescriptor: { runtimeDigest: HASH } });
}

async function commitTrustedGrant(service, base, { routeId = 'test-host', trusted = true } = {}) {
  const draft = { ...base, agentConfigs: [config('first')],
    ...(trusted ? { trustedHosts: [{ ...hostChoice('first'), routeId }] } : {}) };
  const prepared = await service.prepareGrant(draft);
  assert.equal(prepared.ok, true, prepared.error);
  const committed = await service.grantCommit({ ...draft, threadId: 'task', turnId: 'turn',
    intentId: prepared.json.intentId });
  assert.equal(committed.ok, true, committed.error);
}

async function seedClosedChild(stateRoot, base, { trusted = true, routeId = null } = {}) {
  const store = createChildTaskStore({ rootDir: stateRoot });
  const child = await store.create({ parentTaskId: 'task', agentKind: 'test-agent', targetMode: 'read-only',
    ...(trusted ? { accessMode: 'trusted-full-host', target: '/workspace', projectRoot: base.projectRoot,
      trustedWorkspaceIdentity: trustedWorkspaceIdentity(base.projectRoot),
      ...(routeId === null ? {} : { trustedHostRouteId: routeId }) }
      : { target: '/workspace', projectRoot: base.projectRoot }),
    modelId: 'first', effortId: 'high', catalogRevision, runtimeRevision: HASH,
    actor: 'user', text: 'Prior work' });
  await store.setBinding({ childId: child.childId, sessionId: `saved-${child.childId}`,
    connectionId: `old-${child.childId}`, provider: 'test-agent', model: 'first' });
  await store.setStatus({ childId: child.childId, status: 'failed' });
  return child.childId;
}

function codexSend(service, call, overrides = {}) {
  return service.codexSend({ conversationId: 'task', sourceThreadId: 'task', sourceTurnId: 'turn',
    sourceHostId: 'local', sourceCallId: call, agentKind: 'test-agent', modelId: 'first',
    effortId: 'high', targetMode: 'read-only', message: 'Replace', ...overrides });
}

test('Codex linked replacement preserves the prior process access mode', async t => {
  const scenarios = [
    { priorTrusted: false, grantTrusted: true, accepted: false },
    { priorTrusted: true, grantTrusted: false, accepted: false },
    { priorTrusted: true, grantTrusted: true, accepted: true },
    { priorTrusted: false, grantTrusted: false, accepted: true },
  ];
  for (const scenario of scenarios) {
    await t.test(`${scenario.priorTrusted ? 'trusted' : 'ordinary'} prior / ${scenario.grantTrusted ? 'trusted' : 'ordinary'} grant`, async t => {
      const { service, sessions, base, stateRoot } = await fixture(t);
      const priorChildId = await seedClosedChild(stateRoot, base, { trusted: scenario.priorTrusted });
      await commitTrustedGrant(service, base, { trusted: scenario.grantTrusted });
      const result = await codexSend(service, 'codex-linked-replacement', { reopenChildId: priorChildId });
      if (!scenario.accepted) {
        assert.equal(result.ok, false);
        assert.equal(result.code, 'process_access_mismatch');
        assert.deepEqual(sessions, [], 'a refused access change must not launch a session');
        return;
      }
      assert.equal(result.ok, true, result.error);
      assert.notEqual(result.json.childId, priorChildId);
      const next = (await createChildTaskStore({ rootDir: stateRoot }).read({ childId: result.json.childId })).child;
      assert.equal(next.accessMode === 'trusted-full-host', scenario.grantTrusted);
      assert.equal(sessions.length, 1);
    });
  }
});

test('Codex linked replacement may deliberately choose a different trusted route', async t => {
  const { service, base, routes, stateRoot, sessions } = await fixture(t);
  registerAlternateRoute(routes);
  const priorChildId = await seedClosedChild(stateRoot, base, { trusted: true, routeId: 'test-host' });
  await commitTrustedGrant(service, base, { routeId: 'alt-host' });
  const result = await codexSend(service, 'codex-route-handoff', { reopenChildId: priorChildId });
  assert.equal(result.ok, true, result.error);
  const next = (await createChildTaskStore({ rootDir: stateRoot }).read({ childId: result.json.childId })).child;
  assert.equal(next.accessMode, 'trusted-full-host');
  assert.equal(next.trustedHostRouteId, 'alt-host');
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].host, true);
});

test('a queued follow-up rejected for a route mismatch settles its reserved intent', async t => {
  const { service, base, routes, controls, stateRoot } = await fixture(t);
  registerAlternateRoute(routes);
  await commitTrustedGrant(service, base);
  let releaseGate;
  const gate = new Promise(resolve => { releaseGate = resolve; });
  let released = false;
  const release = () => { if (!released) { released = true; releaseGate(); } };
  t.after(release);
  controls.sendGate = gate;
  const started = codexSend(service, 'queued-route-start', { message: 'work' });
  const store = createChildTaskStore({ rootDir: stateRoot });
  let childId = null;
  const deadline = Date.now() + 5_000;
  while ((childId === null || controls.prompts.length === 0) && Date.now() < deadline) {
    const children = (await store.list({ parentTaskId: 'task' })).children;
    childId = children[0]?.childId ?? null;
    if (childId === null || controls.prompts.length === 0)
      await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.ok(childId, 'the gated first child record must be visible');
  assert.equal(controls.prompts.length, 1, 'the first prompt must be active before the follow-up is queued');
  await commitTrustedGrant(service, base, { routeId: 'alt-host' });
  const rejected = await codexSend(service, 'queued-route-follow-up', {
    childId, message: 'Continue', intentId: 'queued_route_intent',
  });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.code, 'process_access_mismatch');
  const ledger = createChildTransferLedger({ rootDir: stateRoot });
  const settled = await ledger.readSendIntent('task', 'queued_route_intent');
  assert.equal(settled.state, 'settled');
  assert.equal(settled.delivery, 'not-dispatched');
  assert.equal(settled.receipt?.code, 'process_access_mismatch');
  await commitTrustedGrant(service, base);
  const replay = await codexSend(service, 'queued-route-follow-up-retry', {
    childId, message: 'Continue', intentId: 'queued_route_intent',
  });
  assert.equal(replay.ok, false);
  assert.notEqual(replay.code, 'intent-pending');
  assert.equal(replay.code, 'process_access_mismatch');
  assert.equal(controls.prompts.length, 1, 'the refused follow-up must not reach the provider');
  release();
  await started;
});

test('session preflight holds a follow-up the current grant selects only on another target', async t => {
  const { service, base, controls } = await fixture(t);
  const grant = async (turnId, agentConfigs) => {
    const draft = { ...base, agentConfigs };
    const prepared = await service.prepareGrant(draft);
    assert.equal(prepared.ok, true, prepared.error);
    const committed = await service.grantCommit({ ...draft, threadId: 'task', turnId, intentId: prepared.json.intentId });
    assert.equal(committed.ok, true, committed.error);
  };
  const call = (turnId, callId, extra) => ({ conversationId: 'task', sourceThreadId: 'task', sourceTurnId: turnId,
    sourceHostId: 'local', sourceCallId: callId, ...extra });
  const preflight = async (turnId, callId, childId) => {
    const read = await service.codexRead(call(turnId, callId, { childId, sessionPreflight: true }));
    assert.equal(read.ok, true, read.error);
    return read.json.sessionContinuation;
  };
  await grant('turn-1', [config('first')]);
  const started = await service.codexSend(call('turn-1', 'start', { agentKind: 'test-agent', modelId: 'first',
    effortId: 'high', targetMode: 'read-only', message: 'fixture request' }));
  assert.equal(started.ok, true, started.error);
  const { childId } = started.json;
  assert.equal((await preflight('turn-1', 'exact-preflight', childId)).mode, 'follow-up');

  // The same live tuple granted only on another target: dispatch refuses, so
  // the preflight holds and names both exact choices.
  await grant('turn-2', [config('first', 'current-branch')]);
  const prompts = controls.prompts.length;
  const held = await preflight('turn-2', 'moved-preflight', childId);
  assert.equal(held.mode, 'held');
  assert.equal(held.code, 'grant_tuple_missing');
  assert.equal(held.delivery, 'not-dispatched');
  assert.deepEqual(held.sessionChoice, { accessMode: 'sandboxed', targetMode: 'read-only' });
  assert.deepEqual(held.grantedChoices, [{ accessMode: 'sandboxed', targetMode: 'current-branch' }]);
  // The fixture project is a Git checkout, which the picker names as such.
  assert.match(held.reason, /This session uses Sandboxed · Current checkout · Read-only\./);
  assert.match(held.reason, /selects test-agent first \/ high as Sandboxed · Edit current checkout\./);
  const refused = await service.codexSend(call('turn-2', 'moved-follow', { childId, message: 'follow-up' }));
  assert.equal(refused.ok, false);
  assert.equal(refused.code, held.code);
  assert.equal(refused.delivery, 'not-dispatched');
  assert.equal(controls.prompts.length, prompts, 'neither the preflight nor the refused send reaches the provider');

  // The exact session choice granted beside the other target stays ready.
  await grant('turn-3', [config('first'), config('first', 'current-branch')]);
  assert.equal((await preflight('turn-3', 'repeated-preflight', childId)).mode, 'follow-up');
  const followed = await service.codexSend(call('turn-3', 'repeated-follow', { childId, message: 'follow-up' }));
  assert.equal(followed.ok, true, followed.error);
  assert.equal(controls.prompts.length, prompts + 1);
});

async function trustedTurn(service, base, agentConfig) {
  const draft = { ...base, agentConfigs: [agentConfig], trustedHosts: [hostChoice('first')] };
  const prepared = await service.prepareGrant(draft);
  assert.equal(prepared.ok, true, prepared.error);
  const committed = await service.grantCommit({ ...draft, threadId: 'task', turnId: 'turn', intentId: prepared.json.intentId });
  assert.equal(committed.ok, true, committed.error);
  return (sourceCallId, request) => service.codexSend({ conversationId: 'task', sourceThreadId: 'task',
    sourceTurnId: 'turn', sourceHostId: 'local', sourceCallId, ...request });
}

test('a stale trusted-host binding is refused before an intent or session and never rebound', async t => {
  let observation = { state: 'stale' }, refreshes = 0;
  const checked = [];
  const { service, sessions, base, controls, stateRoot } = await fixture(t, undefined, () => ({
    refreshTrustedHostRouteForModel: async () => { refreshes++; return { ok: true }; },
  }), { verifyTrustedHostBinding: async input => { checked.push(input); return observation; } });
  const send = await trustedTurn(service, base, config('first'));
  const request = { agentKind: 'test-agent', modelId: 'first', effortId: 'high', targetMode: 'read-only',
    message: 'fixture request' };
  const before = refreshes;
  const stale = await send('stale-binding', { ...request, intentId: 'stale_binding' });
  assert.equal(stale.ok, false);
  assert.equal(stale.code, 'trusted_host_runtime_stale');
  assert.equal(stale.delivery, 'not-dispatched');
  assert.equal(stale.routeRefreshed, true);
  assert.match(stale.error, /No session was created/u);
  assert.match(stale.error, /Select first \(high\) with trusted full host again/u);
  assert.equal(refreshes, before + 1, 'the next selection can bind the current route');
  assert.equal(checked.at(-1).runtimeDigest, HASH, 'the approved binding is compared, not replaced');
  assert.equal(sessions.length, 0);
  assert.equal(await createChildTransferLedger({ rootDir: stateRoot }).readSendIntent('task', 'stale_binding'), null);

  observation = { state: 'unavailable', reason: 'fixture verifier stopped' };
  const unavailable = await send('unverified-binding', request);
  assert.equal(unavailable.code, 'trusted_host_runtime_unverified');
  assert.equal(unavailable.delivery, 'not-dispatched');
  assert.match(unavailable.error, /fixture verifier stopped/u);
  assert.equal(sessions.length, 0);

  observation = { state: 'current' };
  const started = await send('current-binding', request);
  assert.equal(started.ok, true, started.error);
  assert.deepEqual(sessions, [{ model: 'first', host: true }]);

  // A live session keeps the runtime it was launched with.
  observation = { state: 'stale' };
  const calls = checked.length;
  const followed = await send('live-follow-up', { childId: started.json.childId, message: 'follow-up' });
  assert.equal(followed.ok, true, followed.error);
  assert.equal(checked.length, calls);
  assert.equal(controls.prompts.length, 2);
});

test('a short trusted current-checkout follow-up is delivered from a checkout with thousands of changes', async t => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'multi-host-large-state-'));
  const kind = 'codex-acp', threadId = randomUUID(), turnId = randomUUID();
  const { service, sessions, base, controls, root } = await fixture(t, undefined, () => ({ rootDir: stateDir }), { kind });
  execFileSync('git', ['-C', root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    'commit', '--allow-empty', '-qm', 'fixture']);

  const draft = { ...base, conversationId: threadId, agentConfigs: [{ ...config('first', 'current-branch'), kind }],
    trustedHosts: [{ ...hostChoice('first'), agentKind: kind }] };
  const prepared = await service.prepareGrant(draft);
  assert.equal(prepared.ok, true, prepared.error);
  const committed = await service.grantCommit({ ...draft, threadId, turnId, intentId: prepared.json.intentId });
  assert.equal(committed.ok, true, committed.error);

  // Writes need the native caller's verified origin, so use the same ingress as
  // a live tool call. A direct service call is refused as read-only.
  const turn = { id: turnId, status: 'inProgress', items: [] };
  const connection = { hostId: 'local', connection: {}, disposed: false, isLocalAppServerConnection: () => true,
    captureRequestLifetime: () => () => {}, registerInternalNotificationHandler: () => () => {},
    readThread: async () => ({ id: threadId, cwd: root, turns: [turn] }) };
  observeMcpSource(connection, { method: 'turn/started', params: { threadId, turn } });
  const send = async args => {
    const callId = randomUUID();
    const item = { type: 'mcpToolCall', id: callId, server: 'codex_app', tool: 'acp_send_child_task',
      status: 'inProgress', arguments: structuredClone(args) };
    turn.items.push(item);
    observeMcpSource(connection, { method: 'item/started', params: { threadId, turnId, item } });
    const frame = await mcpIngress(() => connection, { callerSource: 'codex', hostId: 'local',
      params: { namespace: item.server, tool: item.tool, threadId, turnId, callId, arguments: args } },
    new AbortController().signal, (origin, input, witnesses) => dispatchNative(service, origin, input, witnesses), coreIngress);
    return { success: frame.success, text: frame.contentItems[0].text };
  };
  const common = { agent_kind: kind, target_mode: 'current-branch', completion: 'settled',
    write_scope: { prefixes: ['owned'] } };
  const started = await send({ ...common, model_id: 'first', effort_id: 'high', purpose_label: 'Large checkout',
    intent_id: 'large_start', message: 'fixture request' });
  assert.equal(started.success, true, started.text);
  const { childId } = JSON.parse(started.text);

  // The checkout grows after the session starts, outside this writer's scope.
  const bulk = path.join(root, 'bulk', 'nested-directory'.repeat(4));
  await mkdir(bulk, { recursive: true });
  for (let index = 0; index < 2400; index++) await writeFile(path.join(bulk, `changed-${index}.txt`), `${index}\n`);
  const message = 'm'.repeat(882);
  const request = { ...common, child_id: childId, intent_id: 'large_follow_up', message };
  const followed = await send(request);
  assert.equal(followed.success, true, followed.text);
  assert.equal(controls.prompts.length, 2);
  assert.ok(controls.prompts.at(-1).includes(message));
  assert.deepEqual(sessions, [{ model: 'first', host: true }], 'the follow-up stays in its trusted session');

  // Read the result back from disk through a separate ledger and store.
  const saved = await createChildTransferLedger({ rootDir: stateDir }).readSendIntent(threadId, 'large_follow_up');
  assert.equal(saved.childId, childId);
  assert.equal(saved.state, 'settled');
  assert.equal(saved.delivery, 'response-observed');
  assert.equal(saved.targetReceipt.mode, 'current-branch');
  assert.equal(Object.keys(saved.baseline.states).filter(name => name.startsWith('bulk/')).length, 2400);
  assert.ok(Buffer.byteLength(JSON.stringify(saved.baseline)) > 512 * 1024, 'the full baseline is retained');
  const { child } = await createChildTaskStore({ rootDir: stateDir }).read({ childId });
  assert.ok(child.messages.some(entry => entry.text === message), 'the prompt is in the child record');

  // The persisted receipt answers a repeat; the prompt is not sent again.
  assert.equal((await send(request)).success, true);
  assert.equal(controls.prompts.length, 2);
});

// Two trusted models on one route whose approved launch digest has moved on.
async function movedRoute(t, verify, refresh = async () => ({ ok: true })) {
  const checked = [];
  const f = await fixture(t, undefined, () => ({ refreshTrustedHostRouteForModel: refresh }),
    { verifyTrustedHostBinding: async input => { checked.push(input); return await verify(input.agentConfig.modelId); } });
  f.controls.discovers = true;
  const draft = { ...f.base, agentConfigs: [config('first'), config('second')],
    trustedHosts: [hostChoice('first'), hostChoice('second')] };
  const prepared = await f.service.prepareGrant(draft);
  assert.equal(prepared.ok, true, prepared.error);
  const committed = await f.service.grantCommit({ ...draft, threadId: 'task', turnId: 'turn', intentId: prepared.json.intentId });
  assert.equal(committed.ok, true, committed.error);
  const source = sourceCallId => ({ conversationId: 'task', sourceThreadId: 'task', sourceTurnId: 'turn',
    sourceHostId: 'local', sourceCallId });
  const move = (launchReady = true) => f.routes.register('test-agent', { routeId: 'test-host', replace: true,
    accessModes: ['trusted-full-host'], runtimeDigest: 'b'.repeat(64), launchReady,
    runtimeDescriptor: launchReady ? { runtimeDigest: 'b'.repeat(64) } : null,
    launchReason: launchReady ? null : 'fixture disabled' });
  const refreshed = async id => {
    const result = await f.service.codexRefreshAgentModels({ ...source(id), kind: 'test-agent' });
    assert.equal(result.ok, true, result.error);
    return { ...result.json, row: modelId => result.json.selections.find(entry => entry.modelId === modelId) };
  };
  const send = (id, modelId) => f.service.codexSend({ ...source(id), agentKind: 'test-agent', modelId, effortId: 'high',
    targetMode: 'read-only', message: 'fixture request' });
  move();
  return { ...f, checked, move, refreshed, send };
}

test('refresh and Send judge a retained approval separately for each selected model', async t => {
  let second = { state: 'stale', changedInput: 'provider-settings' };
  const f = await movedRoute(t, modelId => modelId === 'first' ? { state: 'current' } : second);
  const mixed = await f.refreshed('mixed');
  assert.deepEqual(f.checked.map(input => input.agentConfig.modelId).sort(), ['first', 'second']);
  assert.ok(f.checked.every(input => input.runtimeDigest === HASH), 'the approved launch is checked, not the new route');
  assert.equal(mixed.row('first').grantMatches, true);
  assert.equal(mixed.row('first').trustedHostBinding, 'current');
  assert.equal(mixed.row('second').grantMatches, false);
  assert.equal(mixed.row('second').changedInput, 'provider-settings');
  assert.equal(mixed.nextAction, 'trusted-host-route-unavailable');
  const started = await f.send('first-send', 'first');
  assert.equal(started.ok, true, started.error);
  const refused = await f.send('second-send', 'second');
  assert.equal(refused.code, 'trusted_host_runtime_stale');
  assert.equal(refused.changedInput, 'provider-settings');
  assert.match(refused.error, /settings for the selected provider changed/u);
  assert.equal(f.sessions.length, 1);
  second = { state: 'current' };
  assert.equal((await f.refreshed('ready')).nextAction, 'ready');
});

test('a retained approval is refused without a ready route, a successful refresh or a clear answer', async t => {
  let answer = { state: 'stale', changedInput: '/home/fixture/private' }, onVerify = null, ok = true;
  const f = await movedRoute(t, () => { onVerify?.(); return answer; }, async () => ({ ok }));
  const unknown = (await f.refreshed('unknown')).row('first');
  assert.equal(unknown.grantMatches, false);
  assert.equal(Object.hasOwn(unknown, 'changedInput'), false, 'an unknown input name is not repeated');
  answer = { state: 'unavailable', reason: "ENOENT: open '/home/fixture/private file' and /home/fixture/private" };
  const unverified = await f.send('unverified', 'first');
  assert.equal(unverified.code, 'trusted_host_runtime_unverified');
  assert.match(unverified.error, /ENOENT/u);
  assert.doesNotMatch(unverified.error, /private/u);
  answer = { state: 'current' };
  ok = false;
  assert.equal((await f.refreshed('failed')).row('first').grantMatches, false);
  ok = true;
  onVerify = () => { onVerify = null; f.move(false); };
  assert.equal((await f.refreshed('disabled')).row('first').grantMatches, false, 'the route was disabled during the check');
  assert.equal((await f.send('disabled-send', 'first')).ok, false);
  assert.equal(f.sessions.length, 0);
});

test('revoking the grant while a retained approval is verified refuses refresh and Send', async t => {
  for (const operation of ['refresh', 'send']) {
    let onVerify = null, revoked = null;
    const f = await movedRoute(t, async () => { await onVerify?.(); return { state: 'current' }; });
    onVerify = async () => { revoked ??= f.service.revokeGrant({ conversationId: 'task', threadId: 'task', turnId: 'turn' }); await revoked; };
    if (operation === 'send') {
      const refused = await f.send('revoked-send', 'first');
      assert.equal(refused.ok, false);
      assert.equal(refused.delivery ?? 'not-dispatched', 'not-dispatched');
    } else {
      const refused = await f.service.codexRefreshAgentModels({ conversationId: 'task', sourceThreadId: 'task',
        sourceTurnId: 'turn', sourceHostId: 'local', sourceCallId: 'revoked-refresh', kind: 'test-agent' });
      assert.equal(refused.ok, false);
    }
    assert.equal((await revoked)?.ok, true, 'the grant was really revoked');
    assert.equal(f.sessions.length, 0);
  }
});

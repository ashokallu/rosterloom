import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

import { createAcpChildTaskHost } from './host-child-task-service.mjs';
import { createTrustedHostRoutes, TRUSTED_HOST_LAUNCH_HOLD } from './host-trusted-host-access.mjs';
import { createChildTaskStore } from './child-task-store-v2.mjs';

const require = createRequire(import.meta.url);
const { rendererBridgeSource } = require('./host-renderer-bridge.js');
const { ROUTES } = require('./host-main-bridge.js');

const HASH = 'a'.repeat(64);
const MODEL_OPTIONS = [{ id: 'trusted-model', label: 'Trusted model',
  effortOptions: [{ id: 'high', label: 'High' }] }];
const CONFIG = Object.freeze({
  kind: 'test-agent',
  modelId: 'trusted-model',
  effortId: 'high',
  catalogRevision: createHash('sha256').update(JSON.stringify(MODEL_OPTIONS)).digest('hex'),
  runtimeRevision: HASH,
});

function routeRegistry({ ready = false } = {}) {
  const routes = createTrustedHostRoutes();
  routes.register('test-agent', {
    routeId: 'test-agent-trusted-host',
    runtimeDigest: HASH,
    accessModes: ['trusted-full-host'],
    launchReady: ready,
    runtimeDescriptor: ready ? { runtimeDigest: HASH } : null,
  });
  return routes;
}

function fixture(trustedHostRoutes, rootDir, { turnResult = null, turnError = null,
  groupsEmpty, groupEmptyForChild, shutdownResult = { confirmedEmpty: true }, cancelResult = null,
  storeFactory = createChildTaskStore, checkTransportAuthority = false, fixtureKind = 'test-agent' } = {}) {
  let providerStarts = 0;
  let providerSends = 0;
  const transportSelections = new Map();
  const service = createAcpChildTaskHost({
    rootDir,
    trustedHostRoutes,
    storeFactory,
    ...(groupsEmpty ? { trustedHostOwnedGroupsEmpty: groupsEmpty } : {}),
    ...(groupEmptyForChild ? { trustedHostOwnedGroupEmpty: groupEmptyForChild } : {}),
  });
  service.registerAgentAdapter({
    kind: fixtureKind,
    label: 'Test agent',
    trustedHost: true,
    admission: { admittedBy: 'provider-free test', roleId: 'test-readonly', evidence: 'mock' },
    readOnlyRole: { admittedBy: 'provider-free test', roleId: 'test-readonly', evidence: 'mock' },
    readinessCheck: async () => ({
      eligible: true,
      status: 'ready',
      expectedVersion: '1',
      installedVersion: '1',
      expectedCliVersion: '1',
      installedCliVersion: '1',
      runtimeIdentityVerified: true,
      confinementVerified: true,
      runtimeRevision: HASH,
      modelOptions: MODEL_OPTIONS,
      modelDiscovery: { source: 'acp-session-config', observedAt: new Date().toISOString() },
    }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => ({ target: '/workspace' }),
    createSession: async ({ childId, trustedHost }) => {
      providerStarts += 1;
      if (checkTransportAuthority) transportSelections.set(childId, trustedHost.resolveCurrentSelection);
      return { sessionId: `session-${childId}`, connectionId: `connection-${childId}`,
        jobId: 'job-1', provider: 'test-agent', model: 'trusted-model' };
    },
    sendMessage: async ({ childId }) => {
      providerSends += 1;
      if (checkTransportAuthority) transportSelections.get(childId)().assertCurrent();
      if (turnError) throw turnError;
      if (turnResult) return turnResult;
      return { messages: [{ messageId: `reply-${childId}${checkTransportAuthority ? `-${providerSends}` : ''}`, actor: 'agent', text: 'ordinary reply' }],
        turnComplete: true, sessionClosed: false, nextJobId: 'job-2' };
    },
    cancel: async ({ jobId }) => cancelResult ? { jobId, ...cancelResult } :
      ({ cancelled: true, reconciled: true, jobId, descendants: [] }),
    shutdown: async () => shutdownResult,
  });
  return { service, providerStarts: () => providerStarts, providerSends: () => providerSends, transportSelections };
}

test('DeepSeek trusted-host grant requires the pinned route for the selected teamwork mode', async t => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'deepseek-team-grant-'));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  const routes = createTrustedHostRoutes();
  for (const [routeId, digest] of [['deepseek-trusted-host', 'a'.repeat(64)],
    ['deepseek-teamwork-trusted-host', 'b'.repeat(64)]])
    routes.register('deepseek', { routeId, runtimeDigest: digest, accessModes: ['trusted-full-host'],
      launchReady: true, runtimeDescriptor: { runtimeDigest: digest } });
  const { service } = fixture(routes, rootDir, { fixtureKind: 'deepseek' });
  t.after(() => service.shutdown());
  const config = { ...CONFIG, kind: 'deepseek' };
  const grant = (teamwork, routeId) => ({ conversationId: 'team-grant', agentKinds: ['deepseek'],
    agentConfigs: [{ ...config, ...(teamwork ? { deepSeekTeamwork: true } : {}) }],
    trustedHost: { accessMode: 'trusted-full-host', routeId } });
  assert.equal((await service.prepareGrant(grant(false, 'deepseek-trusted-host'))).ok, true);
  assert.equal((await service.prepareGrant(grant(true, 'deepseek-teamwork-trusted-host'))).ok, true);
  for (const input of [grant(true, 'deepseek-trusted-host'), grant(false, 'deepseek-teamwork-trusted-host')]) {
    const result = await service.prepareGrant(input);
    assert.equal(result.ok, false);
    assert.match(result.error, /teamwork mode/);
  }
});

test('trusted-host cleanup is never widened from an adapter claim into automatic resume authority', async t => {
  const projectRoot = await mkdtemp(path.join(os.tmpdir(), 'trusted-host-cleanup-gate-'));
  t.after(() => rm(projectRoot, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', projectRoot]);
  const failedTurn = { messages: [], turnComplete: false, sessionClosed: true, cleanupComplete: true,
    terminalSummary: { outcome: 'FAILED', completeness: 'COMPLETE', reason: 'REMOTE_ERROR' } };
  const { service, providerStarts, providerSends } = fixture(routeRegistry({ ready: true }),
    path.join(projectRoot, 'state'), { turnResult: failedTurn });
  t.after(() => service.shutdown());
  const selection = { conversationId: 'trusted-task', projectRoot, agentKinds: ['test-agent'],
    agentConfigs: [CONFIG], diagnostics: [],
    trustedHost: { accessMode: 'trusted-full-host', routeId: 'test-agent-trusted-host' } };
  const prepared = await service.prepareGrant(selection);
  assert.equal(prepared.ok, true, prepared.error);
  const grant = await service.grantCommit({ ...selection, threadId: 'trusted-task',
    turnId: 'trusted-turn', intentId: prepared.json.intentId });
  assert.equal(grant.ok, true, grant.error);
  const result = await service.codexSend({ conversationId: 'trusted-task', sourceThreadId: 'trusted-task',
    sourceTurnId: 'trusted-turn', sourceHostId: 'local', sourceCallId: 'trusted-failed-turn',
    agentKind: 'test-agent', targetMode: 'read-only', modelId: 'trusted-model', effortId: 'high', message: 'work' });
  assert.equal(result.ok, false);
  assert.equal(result.status, 'reconciliation-required');
  const detail = await service.read({ conversationId: 'trusted-task', childId: result.childId });
  assert.equal(detail.ok, true, detail.error);
  assert.equal(detail.json.child.automaticResume?.status, 'held');
  assert.equal(detail.json.child.automaticResume?.reason, 'host-descendants-unconfirmed');
  assert.equal(providerStarts(), 1);
  assert.equal(providerSends(), 1);
});

test('trusted-host cancellation cannot claim detached descendants were cleaned up', async t => {
  const projectRoot = await mkdtemp(path.join(os.tmpdir(), 'trusted-host-cancel-gate-'));
  t.after(() => rm(projectRoot, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', projectRoot]);
  const { service } = fixture(routeRegistry({ ready: true }), path.join(projectRoot, 'state'));
  t.after(() => service.shutdown());
  const selection = { conversationId: 'trusted-task', projectRoot, agentKinds: ['test-agent'],
    agentConfigs: [CONFIG], diagnostics: [],
    trustedHost: { accessMode: 'trusted-full-host', routeId: 'test-agent-trusted-host' } };
  const prepared = await service.prepareGrant(selection);
  assert.equal(prepared.ok, true, prepared.error);
  const grant = await service.grantCommit({ ...selection, threadId: 'trusted-task',
    turnId: 'trusted-turn', intentId: prepared.json.intentId });
  assert.equal(grant.ok, true, grant.error);
  const started = await service.codexSend({ conversationId: 'trusted-task', sourceThreadId: 'trusted-task',
    sourceTurnId: 'trusted-turn', sourceHostId: 'local', sourceCallId: 'trusted-open-turn',
    agentKind: 'test-agent', targetMode: 'read-only', modelId: 'trusted-model', effortId: 'high', message: 'work' });
  assert.equal(started.ok, true, started.error);
  const cancelled = await service.cancel({ conversationId: 'trusted-task', childId: started.json.childId });
  assert.equal(cancelled.ok, false);
  assert.equal(cancelled.status, 'reconciliation-required');
  assert.notEqual(cancelled.json?.cancelled, true);
});

test('a trusted-host adapter exception cannot persist a complete cleanup claim', async t => {
  const projectRoot = await mkdtemp(path.join(os.tmpdir(), 'trusted-host-failure-gate-'));
  t.after(() => rm(projectRoot, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', projectRoot]);
  const turnError = Object.assign(new Error('fixture adapter failure'), { sessionClosed: true, cleanupComplete: true });
  const { service } = fixture(routeRegistry({ ready: true }), path.join(projectRoot, 'state'), { turnError });
  t.after(() => service.shutdown());
  const selection = { conversationId: 'trusted-task', projectRoot, agentKinds: ['test-agent'],
    agentConfigs: [CONFIG], diagnostics: [],
    trustedHost: { accessMode: 'trusted-full-host', routeId: 'test-agent-trusted-host' } };
  const prepared = await service.prepareGrant(selection);
  assert.equal(prepared.ok, true, prepared.error);
  const grant = await service.grantCommit({ ...selection, threadId: 'trusted-task',
    turnId: 'trusted-turn', intentId: prepared.json.intentId });
  assert.equal(grant.ok, true, grant.error);
  const failed = await service.codexSend({ conversationId: 'trusted-task', sourceThreadId: 'trusted-task',
    sourceTurnId: 'trusted-turn', sourceHostId: 'local', sourceCallId: 'trusted-error-turn',
    agentKind: 'test-agent', targetMode: 'read-only', modelId: 'trusted-model', effortId: 'high', message: 'work' });
  assert.equal(failed.ok, false);
  const detail = await service.read({ conversationId: 'trusted-task', childId: failed.childId });
  assert.equal(detail.ok, true, detail.error);
  assert.equal(detail.json.child.lastFailure.diagnostic.cleanupComplete, false);
});

test('shutdown does not publish full cleanup proof for a trusted-host child', async t => {
  const projectRoot = await mkdtemp(path.join(os.tmpdir(), 'trusted-host-shutdown-gate-'));
  t.after(() => rm(projectRoot, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', projectRoot]);
  const rootDir = path.join(projectRoot, 'state');
  const { service } = fixture(routeRegistry({ ready: true }), rootDir);
  const selection = { conversationId: 'trusted-task', projectRoot, agentKinds: ['test-agent'],
    agentConfigs: [CONFIG], diagnostics: [],
    trustedHost: { accessMode: 'trusted-full-host', routeId: 'test-agent-trusted-host' } };
  const prepared = await service.prepareGrant(selection);
  assert.equal(prepared.ok, true, prepared.error);
  const grant = await service.grantCommit({ ...selection, threadId: 'trusted-task',
    turnId: 'trusted-turn', intentId: prepared.json.intentId });
  assert.equal(grant.ok, true, grant.error);
  const started = await service.codexSend({ conversationId: 'trusted-task', sourceThreadId: 'trusted-task',
    sourceTurnId: 'trusted-turn', sourceHostId: 'local', sourceCallId: 'trusted-shutdown-turn',
    agentKind: 'test-agent', targetMode: 'read-only', modelId: 'trusted-model', effortId: 'high', message: 'work' });
  assert.equal(started.ok, true, started.error);
  const drained = await service.shutdown();
  assert.equal(drained.confirmedEmpty, false);
  assert.ok(drained.unconfirmedAdapters.includes('test-agent'));
  const store = createChildTaskStore({ rootDir });
  const history = await store.readHistory({ childId: started.json.childId, limit: 128 });
  assert.equal(history.entries.some(entry => entry.body?.kind === 'cleanup-proof'), false,
    'an empty owned group is not recorded as complete host cleanup');
});

async function startTrustedFixture(service, projectRoot) {
  const selection = { conversationId: 'trusted-task', projectRoot, agentKinds: ['test-agent'],
    agentConfigs: [CONFIG], diagnostics: [],
    trustedHost: { accessMode: 'trusted-full-host', routeId: 'test-agent-trusted-host' } };
  const prepared = await service.prepareGrant(selection);
  assert.equal(prepared.ok, true, prepared.error);
  const grant = await service.grantCommit({ ...selection, threadId: 'trusted-task',
    turnId: 'trusted-turn', intentId: prepared.json.intentId });
  assert.equal(grant.ok, true, grant.error);
  return service.codexSend({ conversationId: 'trusted-task', sourceThreadId: 'trusted-task',
    sourceTurnId: 'trusted-turn', sourceHostId: 'local', sourceCallId: 'trusted-new-test',
    agentKind: 'test-agent', targetMode: 'read-only', modelId: 'trusted-model', effortId: 'high', message: 'work' });
}

test('Autopilot supplies the existing trusted-host transport selection after ordinary grant revocation', async t => {
  const projectRoot = await mkdtemp(path.join(os.tmpdir(), 'trusted-host-autopilot-'));
  t.after(() => rm(projectRoot, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', projectRoot]);
  const { service, providerStarts, providerSends } = fixture(routeRegistry({ ready: true }),
    path.join(projectRoot, 'state'), { checkTransportAuthority: true });
  t.after(() => service.shutdown());
  const started = await startTrustedFixture(service, projectRoot);
  assert.equal(started.ok, true, started.error);
  const childId = started.json.childId;
  const mode = service.readAutopilotMode({ conversationId: 'trusted-task' }).json;
  assert.equal(mode.choices.length, 1);
  assert.equal(mode.choices[0].accessMode, 'trusted-full-host');
  assert.equal(mode.choices[0].liveSessionCount, 1);
  assert.equal(service.setAutopilotMode({ conversationId: 'trusted-task', enabled: true, allowAll: false,
    choices: [{ kind: CONFIG.kind, modelId: CONFIG.modelId, effortId: CONFIG.effortId }],
    expectedRevision: mode.revision }).ok, true);
  assert.equal((await service.revokeGrant({ conversationId: 'trusted-task', threadId: 'trusted-task', turnId: 'trusted-turn' })).ok, true);
  const origin = { tool: 'acp_autopilot', hostId: 'local', threadId: 'trusted-task', turnId: 'next-turn',
    callId: 'trusted-follow-up', assertCurrent() {} };
  const sent = await service.nativeAutopilot({ conversationId: 'trusted-task', sourceThreadId: 'trusted-task',
    sourceTurnId: 'next-turn', sourceHostId: 'local', sourceCallId: 'trusted-follow-up',
    action: 'send', childId, message: 'Continue the existing work', completion: 'settled' }, origin);
  assert.equal(sent.ok, true, sent.error);
  assert.equal(providerStarts(), 1, 'the existing session is reused');
  assert.equal(providerSends(), 2, 'the existing trusted-host transport accepted the follow-up');
});

test('a one-prompt trusted session continues until a newer grant drops its host access', async t => {
  const projectRoot = await mkdtemp(path.join(os.tmpdir(), 'trusted-host-prompt-'));
  let service = null;
  // Shutdown writes state, so remove the root only after it.
  t.after(async () => {
    try { await service?.shutdown(); } finally { await rm(projectRoot, { recursive: true, force: true }); }
  });
  execFileSync('git', ['init', '-q', projectRoot]);
  const f = fixture(routeRegistry({ ready: true }), path.join(projectRoot, 'state'), { checkTransportAuthority: true });
  service = f.service;
  const grant = async (turnId, choice) => {
    const selection = { conversationId: 'trusted-task', projectRoot, agentKinds: ['test-agent'],
      agentConfigs: [CONFIG], diagnostics: [], ...choice };
    const prepared = await service.prepareGrant(selection);
    assert.equal(prepared.ok, true, prepared.error);
    const committed = await service.grantCommit({ ...selection, threadId: 'trusted-task', turnId,
      intentId: prepared.json.intentId });
    assert.equal(committed.ok, true, committed.error);
  };
  const send = (turnId, params) => {
    const callId = `${turnId}-send`;
    return service.nativeSend({ conversationId: 'trusted-task', sourceThreadId: 'trusted-task', sourceTurnId: turnId,
      sourceHostId: 'local', sourceCallId: callId, agentKind: 'test-agent', targetMode: 'read-only',
      modelId: CONFIG.modelId, effortId: CONFIG.effortId, ...params },
    { tool: 'acp_send_child_task', hostId: 'local', threadId: 'trusted-task', turnId, callId,
      assertCurrent() {}, assertSource: async () => {} });
  };

  await grant('prompt-turn', { councilSelectionScope: 'prompt',
    trustedHost: { accessMode: 'trusted-full-host', routeId: 'test-agent-trusted-host' } });
  const started = await send('prompt-turn', { message: 'work' });
  assert.equal(started.ok, true, started.error);
  const childId = started.json.childId;

  // The next turn selects no agent, so only the retained session's own access applies.
  await grant('empty-turn', { agentKinds: [], agentConfigs: [] });
  const followed = await send('empty-turn', { childId, message: 'continue' });
  assert.equal(followed.ok, true, followed.error);
  assert.equal(followed.json.childId, childId);
  assert.equal(f.providerStarts(), 1, 'the existing session is reused');
  assert.equal(f.providerSends(), 2, 'the trusted transport accepted the follow-up');

  // A newer grant for the same model without host access governs instead.
  await grant('sandboxed-turn', {});
  const refused = await send('sandboxed-turn', { childId, message: 'do not deliver' });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'process_access_mismatch');
  assert.equal(refused.delivery, 'not-dispatched');
  assert.equal(f.providerStarts(), 1);
  assert.equal(f.providerSends(), 2, 'nothing reached the provider');
});

// Each registered agent uses one of these names for children it could not settle.
for (const unsettled of ['unconfirmedChildIds', 'unreconciledChildIds', 'remainingChildIds'])
test(`shutdown drains stopped owned groups and persists the host hold across restart: ${unsettled}`, async t => {
  const projectRoot = await mkdtemp(path.join(os.tmpdir(), 'trusted-host-drain-'));
  t.after(() => rm(projectRoot, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', projectRoot]);
  const rootDir = path.join(projectRoot, 'state');
  const options = { groupsEmpty: () => true,
    shutdownResult: { confirmedEmpty: false, ownedProcessesConfirmedEmpty: true } };
  const { service } = fixture(routeRegistry({ ready: true }), rootDir, options);
  const started = await startTrustedFixture(service, projectRoot);
  assert.equal(started.ok, true, started.error);
  options.shutdownResult[unsettled] = [started.json.childId];
  const drained = await service.shutdown();
  assert.equal(drained.confirmedEmpty, false);
  assert.equal(drained.confirmedDrainedWithHostHolds, true);
  assert.equal(drained.pendingChildren, 0);
  assert.equal(drained.hostHoldCount, 1);
  const restarted = fixture(routeRegistry({ ready: true }), rootDir, options).service;
  t.after(() => restarted.shutdown());
  const detail = await restarted.read({ conversationId: 'trusted-task', childId: started.json.childId });
  assert.equal(detail.ok, true, detail.error);
  assert.equal(detail.json.child.status, 'reconciliation-required');
  assert.equal(detail.json.child.automaticResume?.reason, 'host-descendants-unconfirmed');
  assert.equal(detail.json.child.automaticResume?.status, 'held');
  const history = await createChildTaskStore({ rootDir }).readHistory({ childId: started.json.childId, limit: 128 });
  assert.equal(history.entries.some(entry => entry.body?.kind === 'cleanup-proof'), false);
});

test('shutdown holds when an agent does not account for exactly the held children', async t => {
  for (const report of [() => ({}), () => ({ remainingChildIds: [] }), id => ({ remainingChildIds: [id, 'another-child'] })]) {
    const projectRoot = await mkdtemp(path.join(os.tmpdir(), 'trusted-host-unaccounted-'));
    t.after(() => rm(projectRoot, { recursive: true, force: true }));
    execFileSync('git', ['init', '-q', projectRoot]);
    const shutdownResult = { confirmedEmpty: false, ownedProcessesConfirmedEmpty: true };
    const { service } = fixture(routeRegistry({ ready: true }), path.join(projectRoot, 'state'),
      { groupsEmpty: () => true, shutdownResult });
    const started = await startTrustedFixture(service, projectRoot);
    assert.equal(started.ok, true, started.error);
    Object.assign(shutdownResult, report(started.json.childId));
    const drained = await service.shutdown({ deadlineMs: 1500 });
    assert.equal(drained.confirmedEmpty, false);
    assert.equal(drained.confirmedDrainedWithHostHolds, false);
  }
});

test('shutdown holds when a trusted owned group or its durable hold is unconfirmed', async t => {
  for (const mode of ['group', 'persistence']) {
    const projectRoot = await mkdtemp(path.join(os.tmpdir(), 'trusted-host-unconfirmed-'));
    t.after(() => rm(projectRoot, { recursive: true, force: true }));
    execFileSync('git', ['init', '-q', projectRoot]);
    const storeFactory = options => {
      const store = createChildTaskStore(options);
      return { ...store, setProgress: async params => {
        if (mode === 'persistence' && params.progress?.title?.startsWith('Host process group stopped'))
          throw new Error('fixture durable progress failure');
        return store.setProgress(params);
      } };
    };
    const shutdownResult = { confirmedEmpty: false, ownedProcessesConfirmedEmpty: true };
    const { service } = fixture(routeRegistry({ ready: true }), path.join(projectRoot, 'state'), {
      groupsEmpty: () => mode !== 'group', storeFactory, shutdownResult,
    });
    const started = await startTrustedFixture(service, projectRoot);
    assert.equal(started.ok, true, started.error);
    shutdownResult.unreconciledChildIds = [started.json.childId];
    const drained = await service.shutdown({ deadlineMs: 1500 });
    assert.equal(drained.confirmedEmpty, false, mode);
    assert.equal(drained.confirmedDrainedWithHostHolds, false, mode);
    assert.equal(drained.pendingChildren, 1, mode);
  }
});

test('trusted-host cancel releases only a positively stopped transport and retains the durable hold', async t => {
  const projectRoot = await mkdtemp(path.join(os.tmpdir(), 'trusted-host-cancel-drain-'));
  t.after(() => rm(projectRoot, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', projectRoot]);
  const rootDir = path.join(projectRoot, 'state');
  const options = { groupsEmpty: () => true,
    shutdownResult: { confirmedEmpty: false, ownedProcessesConfirmedEmpty: true },
    cancelResult: { cancelled: false, reconciled: false, descendants: [],
      hostCleanup: { scope: 'owned-process-group', ownedProcessGroupEmpty: true, completeHostScope: false } } };
  const { service } = fixture(routeRegistry({ ready: true }), rootDir, options);
  const started = await startTrustedFixture(service, projectRoot);
  assert.equal(started.ok, true, started.error);
  const cancelled = await service.cancel({ conversationId: 'trusted-task', childId: started.json.childId });
  assert.equal(cancelled.ok, false);
  assert.equal(cancelled.status, 'reconciliation-required');
  options.shutdownResult.unreconciledChildIds = [started.json.childId];
  const drained = await service.shutdown();
  assert.equal(drained.pendingChildren, 0);
  assert.equal(drained.confirmedDrainedWithHostHolds, true);
  const child = (await createChildTaskStore({ rootDir }).read({ childId: started.json.childId })).child;
  assert.equal(child.status, 'reconciliation-required');
  assert.match(child.progress.title, /descendants outside it remain unconfirmed/);
});

test('a failed trusted-host turn retires its stopped local transport while preserving its fence', async t => {
  const projectRoot = await mkdtemp(path.join(os.tmpdir(), 'trusted-host-error-drain-'));
  t.after(() => rm(projectRoot, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', projectRoot]);
  const rootDir = path.join(projectRoot, 'state');
  const turnError = new Error('fixture failure');
  const { service } = fixture(routeRegistry({ ready: true }), rootDir, { turnError,
    groupsEmpty: () => false, groupEmptyForChild: () => true,
    shutdownResult: { confirmedEmpty: false, ownedProcessesConfirmedEmpty: false } });
  const failed = await startTrustedFixture(service, projectRoot);
  assert.equal(failed.ok, false);
  const child = (await createChildTaskStore({ rootDir }).read({ childId: failed.childId })).child;
  assert.equal(child.status, 'reconciliation-required');
  assert.match(child.progress.title, /descendants outside it remain unconfirmed/);
  const drained = await service.shutdown({ deadlineMs: 1500 });
  assert.equal(drained.pendingChildren, 0);
  assert.equal(drained.confirmedDrainedWithHostHolds, false, 'other adapter cleanup remains unconfirmed');
});

test('a trusted-host result with an unconfirmed group keeps its live transport registered', async t => {
  const projectRoot = await mkdtemp(path.join(os.tmpdir(), 'trusted-host-group-live-'));
  t.after(() => rm(projectRoot, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', projectRoot]);
  const turnResult = { messages: [], turnComplete: false, sessionClosed: true, cleanupComplete: false,
    hostCleanup: { scope: 'owned-process-group', ownedProcessGroupEmpty: false, completeHostScope: false },
    terminalSummary: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'REMOTE_ERROR' } };
  const { service } = fixture(routeRegistry({ ready: true }), path.join(projectRoot, 'state'), {
    turnResult, groupsEmpty: () => false,
    shutdownResult: { confirmedEmpty: false, ownedProcessesConfirmedEmpty: false },
  });
  const failed = await startTrustedFixture(service, projectRoot);
  assert.equal(failed.ok, false);
  const drained = await service.shutdown({ deadlineMs: 1500 });
  assert.equal(drained.confirmedDrainedWithHostHolds, false);
  assert.equal(drained.pendingChildren, 1);
});

test('cancellation uses the exact launcher record when an adapter omits group details', async t => {
  const projectRoot = await mkdtemp(path.join(os.tmpdir(), 'trusted-host-exact-cancel-'));
  t.after(() => rm(projectRoot, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', projectRoot]);
  const { service } = fixture(routeRegistry({ ready: true }), path.join(projectRoot, 'state'), {
    groupsEmpty: () => false, groupEmptyForChild: () => true,
    cancelResult: { cancelled: true, reconciled: true, descendants: [] },
    shutdownResult: { confirmedEmpty: false, ownedProcessesConfirmedEmpty: false },
  });
  const started = await startTrustedFixture(service, projectRoot);
  assert.equal(started.ok, true, started.error);
  const cancelled = await service.cancel({ conversationId: 'trusted-task', childId: started.json.childId });
  assert.equal(cancelled.ok, false);
  assert.equal(cancelled.transportStopped, true);
  const drained = await service.shutdown({ deadlineMs: 1500 });
  assert.equal(drained.pendingChildren, 0);
  assert.equal(drained.confirmedDrainedWithHostHolds, false, 'an unrelated owned group still blocks shutdown');
});

function bridgeFor(service) {
  const actionByRoute = new Map(Object.entries(ROUTES).map(([action, route]) => [route, action]));
  const post = async (route, payload) => {
    const action = actionByRoute.get(route);
    if (action === undefined || typeof service[action] !== 'function')
      throw new Error(`unexpected fixture route: ${route}`);
    return service[action](payload?.params ?? {});
  };
  const source = rendererBridgeSource({ initialEnabledForTests: true, requestAsset: 'fake.js', requestExportName: 'post' })
    .replace('import("./fake.js")', 'Promise.resolve({post:post})');
  const context = { post };
  vm.runInNewContext(source, context);
  return context.__codexLinuxAcpTaskUiBridge;
}

test('a held trusted-host route is visible but cannot be selected', async t => {
  const projectRoot = await mkdtemp(path.join(os.tmpdir(), 'trusted-host-selection-'));
  t.after(() => rm(projectRoot, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', projectRoot]);
  const { service, providerStarts, providerSends } = fixture(routeRegistry(), path.join(projectRoot, 'state'));
  t.after(() => service.shutdown());
  const bridge = bridgeFor(service);

  const inventory = await bridge.trustedHostRoutes();
  assert.equal(inventory.launchState, 'held');
  assert.deepEqual(JSON.parse(JSON.stringify(inventory.routes[0])), {
    routeId: 'test-agent-trusted-host', agentKind: 'test-agent',
    accessModes: ['trusted-full-host'], targetModes: ['read-only'], selectable: false, runtimeDigest: HASH,
    launchState: 'held', launchReason: TRUSTED_HOST_LAUNCH_HOLD,
  });
  const selection = {
    conversationId: 'trusted-task', projectRoot, agentKinds: ['test-agent'],
    agentConfigs: [CONFIG], diagnostics: [],
    trustedHost: { accessMode: 'trusted-full-host', routeId: 'test-agent-trusted-host' },
  };
  const prepared = await bridge.prepareGrant(selection);
  assert.match(prepared.error, /unavailable/u);
  const current = await bridge.getGrantStatus({ conversationId: 'trusted-task' });
  assert.equal(current.state, 'none');
  assert.equal(providerStarts(), 0);
  assert.equal(providerSends(), 0);
});
test('trusted-host selection refuses caller authority and held routes', async t => {
  const projectRoot = await mkdtemp(path.join(os.tmpdir(), 'trusted-host-refusal-'));
  t.after(() => rm(projectRoot, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', projectRoot]);
  const routes = createTrustedHostRoutes();
  routes.register('test-agent', {
    routeId: 'test-agent-unqualified',
    runtimeDigest: HASH,
    accessModes: ['trusted-full-host'],
    evidence: {
      kind: 'test-agent',
      accessModes: ['trusted-full-host'],
      sourceDigest: HASH,
      qualifiedAt: 1_700_000_000_000,
    },
  });
  const { service } = fixture(routes, path.join(projectRoot, 'state'));
  t.after(() => service.shutdown());
  const inventory = await service.trustedHostRoutes();
  assert.equal(inventory.ok, true, inventory.error);
  assert.equal(inventory.json.routes.length, 1);
  assert.equal(inventory.json.routes[0].selectable, false);
  assert.equal(inventory.json.routes[0].launchState, 'held');
  assert.equal(inventory.json.routes[0].launchReason, TRUSTED_HOST_LAUNCH_HOLD);
  const selection = {
    conversationId: 'trusted-task',
    projectRoot,
    agentKinds: ['test-agent'],
    agentConfigs: [CONFIG],
    diagnostics: [],
  };

  const forged = await service.prepareGrant({
    ...selection,
    trustedHost: {
      accessMode: 'trusted-full-host',
      routeId: 'test-agent-trusted-host',
      selectionId: 'caller-minted',
      taskId: 'trusted-task',
      turnId: 'trusted-turn',
    },
  });
  assert.equal(forged.ok, false);
  assert.match(forged.error, /must name only trusted-full-host and one exact host route ID/u);

  const unbound = await service.prepareGrant({
    ...selection,
    conversationId: null,
    trustedHost: { accessMode: 'trusted-full-host', routeId: 'test-agent-unqualified' },
  });
  assert.equal(unbound.ok, false);
  assert.match(unbound.error, /unavailable/u);

  const unqualified = await service.prepareGrant({
    ...selection,
    trustedHost: { accessMode: 'trusted-full-host', routeId: 'test-agent-unqualified' },
  });
  assert.equal(unqualified.ok, false);
  assert.match(unqualified.error, /unavailable/u);
});

test('a refused held route leaves the ordinary grant usable', async t => {
  const projectRoot = await mkdtemp(path.join(os.tmpdir(), 'trusted-host-send-gate-'));
  t.after(() => rm(projectRoot, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', projectRoot]);
  const { service, providerStarts, providerSends } = fixture(routeRegistry(), path.join(projectRoot, 'state'));
  t.after(() => service.shutdown());
  const base = {
    conversationId: 'send-task',
    projectRoot,
    agentKinds: ['test-agent'],
    agentConfigs: [CONFIG],
    diagnostics: [],
  };

  let prepared = await service.prepareGrant(base);
  assert.equal(prepared.ok, true, prepared.error);
  let committed = await service.grantCommit({ ...base, threadId: 'send-task',
    turnId: 'read-only-turn', intentId: prepared.json.intentId });
  assert.equal(committed.ok, true, committed.error);
  const ordinary = await service.codexSend({
    conversationId: 'send-task',
    sourceThreadId: 'send-task',
    sourceTurnId: 'read-only-turn',
    sourceHostId: 'local',
    sourceCallId: 'ordinary-send',
    agentKind: 'test-agent',
    targetMode: 'read-only',
    modelId: 'trusted-model',
    effortId: 'high',
    message: 'ordinary read-only request',
  });
  assert.equal(ordinary.ok, true, ordinary.error);
  assert.ok(ordinary.json.childId);
  assert.equal(providerStarts(), 1);
  assert.equal(providerSends(), 1);

  const trusted = {
    ...base,
    trustedHost: { accessMode: 'trusted-full-host', routeId: 'test-agent-trusted-host' },
  };
  prepared = await service.prepareGrant(trusted);
  assert.equal(prepared.ok, false);
  assert.match(prepared.error, /unavailable/u);
  const current = await service.list({ conversationId: 'send-task', grantOnly: true });
  assert.equal(current.ok, true, current.error);
  assert.equal(current.json.trustedHost, null);
  const followup = await service.codexSend({
    conversationId: 'send-task', sourceThreadId: 'send-task', sourceTurnId: 'read-only-turn',
    sourceHostId: 'local', sourceCallId: 'ordinary-followup', agentKind: 'test-agent',
    targetMode: 'read-only', modelId: 'trusted-model', effortId: 'high',
    childId: ordinary.json.childId, message: 'continue the ordinary session',
  });
  assert.equal(followup.ok, true, followup.error);
  assert.equal(providerStarts(), 1);
  assert.equal(providerSends(), 2);
});

test('a later ordinary read-only grant retires the ready trusted-host selection', async t => {
  const projectRoot = await mkdtemp(path.join(os.tmpdir(), 'trusted-host-readonly-'));
  t.after(() => rm(projectRoot, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', projectRoot]);
  const { service, providerStarts } = fixture(routeRegistry({ ready: true }), path.join(projectRoot, 'state'));
  t.after(() => service.shutdown());
  const selection = {
    conversationId: 'trusted-task',
    projectRoot,
    agentKinds: ['test-agent'],
    agentConfigs: [CONFIG],
    diagnostics: [],
  };
  let prepared = await service.prepareGrant({
    ...selection,
    trustedHost: { accessMode: 'trusted-full-host', routeId: 'test-agent-trusted-host' },
  });
  assert.equal(prepared.ok, true, prepared.error);
  let committed = await service.grantCommit({
    ...selection,
    trustedHost: { accessMode: 'trusted-full-host', routeId: 'test-agent-trusted-host' },
    threadId: 'trusted-task',
    turnId: 'trusted-turn',
    intentId: prepared.json.intentId,
  });
  assert.equal(committed.ok, true, committed.error);
  assert.equal(committed.json.trustedHost.launchState, 'ready');

  prepared = await service.prepareGrant(selection);
  assert.equal(prepared.ok, true, prepared.error);
  assert.equal(prepared.json.trustedHost, null);
  committed = await service.grantCommit({
    ...selection,
    threadId: 'trusted-task',
    turnId: 'trusted-turn',
    intentId: prepared.json.intentId,
  });
  assert.equal(committed.ok, true, committed.error);
  assert.equal(committed.json.trustedHost, null);
  const current = await service.list({ conversationId: 'trusted-task', grantOnly: true });
  assert.equal(current.ok, true, current.error);
  assert.equal(current.json.trustedHost, null);
  assert.equal(providerStarts(), 0);
});

test('an owner shared-browser grant reaches the trusted selection that starts the session', async t => {
  const base = path.join(os.homedir(), '.cache', 'codex-desktop-dev', 'pt');
  await mkdir(base, { recursive: true, mode: 0o700 });
  const projectRoot = await mkdtemp(path.join(base, 'sb-'));
  execFileSync('git', ['init', '-q', projectRoot]);
  const { service, transportSelections } = fixture(routeRegistry({ ready: true }),
    path.join(projectRoot, 'state'), { checkTransportAuthority: true });
  // After-hooks run in registration order: stop the service before removing its state.
  t.after(() => service.shutdown());
  t.after(() => rm(projectRoot, { recursive: true, force: true }));
  const trustedHost = (extra = {}) => ({ accessMode: 'trusted-full-host', routeId: 'test-agent-trusted-host', ...extra });
  const refused = await service.prepareGrant({ conversationId: 'browser-bad', projectRoot, agentKinds: ['test-agent'],
    agentConfigs: [CONFIG], diagnostics: [], trustedHost: trustedHost({ sharedBrowser: 'yes' }) });
  assert.equal(refused.ok, false);
  assert.match(refused.error, /trusted-full-host and one exact host route ID/);
  const startSession = async (conversationId, extra) => {
    const selection = { conversationId, projectRoot, agentKinds: ['test-agent'], agentConfigs: [CONFIG],
      diagnostics: [], trustedHost: trustedHost(extra) };
    const prepared = await service.prepareGrant(selection);
    assert.equal(prepared.ok, true, prepared.error);
    const grant = await service.grantCommit({ ...selection, threadId: conversationId,
      turnId: `${conversationId}-turn`, intentId: prepared.json.intentId });
    assert.equal(grant.ok, true, grant.error);
    const result = await service.codexSend({ conversationId, sourceThreadId: conversationId,
      sourceTurnId: `${conversationId}-turn`, sourceHostId: 'local', sourceCallId: `${conversationId}-call`,
      agentKind: 'test-agent', targetMode: 'read-only', modelId: 'trusted-model', effortId: 'high', message: 'work' });
    assert.equal(result.ok, true, result.error);
    const resolveSelection = transportSelections.get(result.json.childId);
    assert.ok(resolveSelection, 'the session transport received the trusted selection');
    return resolveSelection().snapshot();
  };
  assert.equal((await startSession('browser-granted', { sharedBrowser: true })).sharedBrowser, true);
  assert.equal((await startSession('browser-plain', {})).sharedBrowser, false);
});

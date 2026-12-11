import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createAcpChildTaskHost } from './host-child-task-service.mjs';
import { createChildTaskStore } from './child-task-store.mjs';
import { createChildTaskStore as createChildTaskStoreV2 } from './child-task-store-v2.mjs';
import { createTrustedHostRoutes } from './host-trusted-host-access.mjs';

test('multiple exact tuples dispatch independent sessions and preserve child bindings', async () => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'acp-multi-grant-'));
  const options = ['model-a', 'model-b', 'model-unselected'].map(id => ({ id, label: id,
    effortOptions: [{ id: 'low', label: 'Low' }, { id: 'high', label: 'High' }] }));
  const revision = createHash('sha256').update(JSON.stringify(options)).digest('hex');
  const configs = ['model-a', 'model-b'].map(modelId => ({ kind: 'test-agent', modelId,
    effortId: 'low', catalogRevision: revision, runtimeRevision: 'a'.repeat(64) }));
  configs.push({ ...configs[0], effortId: 'high' });
  const starts = [], sends = [];
  let installedRuntime = configs[0].runtimeRevision;
  let installedOptions = options;
  let sequence = 0;
  const host = createAcpChildTaskHost({ rootDir, storeFactory: createChildTaskStore });
  host.registerAgentAdapter({ kind: 'test-agent', label: 'Test',
    admission: { admittedBy: 'test', roleId: 'test-readonly', evidence: 'mock' },
    readOnlyRole: { admittedBy: 'test', roleId: 'test-readonly', evidence: 'mock' },
    readinessCheck: async () => ({ eligible: true, status: 'ready', expectedVersion: '1', installedVersion: '1', expectedCliVersion: '1', installedCliVersion: '1',
      runtimeIdentityVerified: true, confinementVerified: true, runtimeRevision: installedRuntime,
      modelOptions: installedOptions, modelDiscovery: { source: 'acp-session-config', observedAt: new Date().toISOString() } }),
    discoverModelOptions: async () => ({ refreshed: true }),
    resolveTarget: async () => ({ target: '/workspace' }),
    createSession: async ({ selection }) => {
      starts.push(selection); const n = ++sequence;
      return { sessionId: `session-${n}`, connectionId: `connection-${n}`, jobId: `job-${n}`, provider: 'test-agent', model: selection.modelId };
    },
    sendMessage: async request => {
      sends.push(request);
      return { messages: [{ messageId: `reply-${++sequence}`, actor: 'agent', text: 'done' }],
        turnComplete: true, sessionClosed: false, cleanupComplete: false, nextJobId: `next-${sequence}` };
    },
    cancel: async request => ({ cancelled: true, reconciled: true, jobId: request.jobId, descendants: [] }),
    shutdown: async () => ({ confirmedEmpty: true }),
  });
  const selection = { conversationId: 'thread', agentKinds: ['test-agent'], agentConfigs: configs };
  const source = call => ({ conversationId: 'thread', sourceThreadId: 'thread', sourceTurnId: 'turn',
    sourceHostId: 'local', sourceCallId: call });
  try {
    const duplicate = await host.prepareGrant({ ...selection, agentConfigs: [configs[0], configs[0]] });
    assert.equal(duplicate.ok, false);
    const beforeTamper = await host.prepareGrant(selection);
    assert.equal(beforeTamper.ok, true, beforeTamper.error);
    const tampered = await host.grantCommit({ ...selection, agentConfigs: [configs[0]],
      threadId: 'thread', turnId: 'tampered', intentId: beforeTamper.json.intentId });
    assert.equal(tampered.ok, false, 'commit cannot drop a prepared pair');
    const prepared = await host.prepareGrant(selection);
    assert.equal(prepared.ok, true, prepared.error);
    const commit = await host.grantCommit({ ...selection, threadId: 'thread', turnId: 'turn', intentId: prepared.json.intentId });
    assert.equal(commit.ok, true, commit.error);
    const grant = await host.codexGrant(source('grant'));
    assert.deepEqual(grant.json.agents.map(x => x.modelId), ['model-a', 'model-b', 'model-a']);
    for (const [call, pair] of [['ambiguous', {}], ['unselected', { modelId: 'model-unselected', effortId: 'low' }],
      ['wrong-effort', { modelId: 'model-b', effortId: 'high' }], ['partial', { modelId: 'model-a' }]]) {
      const refused = await host.codexSend({ ...source(call), agentKind: 'test-agent', message: 'reject', ...pair });
      assert.equal(refused.ok, false, call);
    }
    assert.equal(starts.length, 0);
    const children = await Promise.all(configs.map((config, i) => host.codexSend({ ...source(`start-${i}`),
      agentKind: 'test-agent', modelId: config.modelId, effortId: config.effortId, message: 'start' })));
    for (const result of children) assert.equal(result.ok, true, result.error);
    assert.notEqual(children[0].json.childId, children[1].json.childId);
    const read = await Promise.all(children.map(result => host.read({ conversationId: 'thread', childId: result.json.childId })));
    assert.deepEqual(read.map(result => result.json.child.modelId), ['model-a', 'model-b', 'model-a']);
    assert.notEqual(read[0].json.child.binding.sessionId, read[1].json.child.binding.sessionId);
    const childId = children[0].json.childId;
    const switched = await host.codexSend({ ...source('switch'), childId, modelId: 'model-b', effortId: 'low', message: 'reject' });
    assert.equal(switched.ok, false);
    const follow = await host.codexSend({ ...source('follow'), childId, message: 'continue' });
    assert.equal(follow.ok, true, follow.error);
    assert.equal(starts.length, 3);
    assert.equal(sends.at(-1).sessionId, read[0].json.child.binding.sessionId);
    const cancelled = await host.cancel({ conversationId: 'thread', childId });
    assert.equal(cancelled.ok, true, cancelled.error);
    const replacement = await host.codexSend({ ...source('reopen'), reopenChildId: childId, label: 'replacement', message: 'continue' });
    assert.equal(replacement.ok, true, replacement.error);
    assert.equal(starts.at(-1).modelId, 'model-a');
    const shrink = { ...selection, agentConfigs: [configs[1]] };
    const next = await host.prepareGrant(shrink);
    assert.equal(next.ok, true, next.error);
    const changed = await host.grantCommit({ ...shrink, threadId: 'thread', turnId: 'turn', intentId: next.json.intentId });
    assert.equal(changed.ok, true, 'a freshly prepared task-bound steering selection replaces the council');
    const later = await host.prepareGrant(shrink);
    const laterCommit = await host.grantCommit({ ...shrink, threadId: 'thread', turnId: 'later', intentId: later.json.intentId });
    assert.equal(laterCommit.ok, true, laterCommit.error);
    const removedFollow = await host.codexSend({ ...source('removed-follow'), sourceTurnId: 'later',
      childId: replacement.json.childId, message: 'reject removed tuple' });
    assert.equal(removedFollow.ok, false);
    assert.match(removedFollow.error, /exact model and effort was not selected/);

    installedRuntime = 'b'.repeat(64);
    installedOptions = options.filter(model => model.id === 'model-b');
    const updatedSource = call => ({ ...source(call), sourceTurnId: 'later' });
    const refresh = await host.codexRefreshAgentModels({ ...updatedSource('refresh-runtime'), kind: 'test-agent' });
    assert.equal(refresh.ok, true, refresh.error);
    assert.equal(refresh.json.nextAction, 'ready');
    assert.equal(refresh.json.selections[0].runtimeChanged, true);
    assert.equal(refresh.json.selections[0].catalogChanged, true);
    const fresh = await host.codexSend({ ...updatedSource('start-updated-runtime'), agentKind: 'test-agent',
      modelId: 'model-b', effortId: 'low', message: 'start on current runtime' });
    assert.equal(fresh.ok, true, fresh.error);
    assert.equal(starts.at(-1).runtimeRevision, installedRuntime);
    assert.equal(starts.at(-1).modelId, 'model-b');
    assert.equal(starts.at(-1).effortId, 'low');
    const unchangedGrant = await host.codexGrant(updatedSource('grant-after-refresh'));
    assert.equal(unchangedGrant.json.agents[0].runtimeRevision, configs[1].runtimeRevision);
    const followUpdated = await host.codexSend({ ...updatedSource('follow-updated-runtime'),
      childId: fresh.json.childId, message: 'continue the same session' });
    assert.equal(followUpdated.ok, true, followUpdated.error);
    assert.equal(starts.at(-1).runtimeRevision, installedRuntime);
    const closed = await host.cancel({ conversationId: 'thread', childId: fresh.json.childId });
    assert.equal(closed.ok, true, closed.error);
    installedRuntime = 'c'.repeat(64);
    const reopened = await host.codexSend({ ...updatedSource('reopen-updated-runtime'),
      reopenChildId: fresh.json.childId, label: 'linked replacement', message: 'continue on updated runtime' });
    assert.equal(reopened.ok, true, reopened.error);
    assert.equal(starts.at(-1).runtimeRevision, installedRuntime);

    installedOptions = options.filter(model => model.id !== 'model-b');
    const unavailable = await host.codexRefreshAgentModels({ ...updatedSource('refresh-unavailable'), kind: 'test-agent' });
    assert.equal(unavailable.json.grantMatches, false);
    const priorStarts = starts.length;
    const refused = await host.codexSend({ ...updatedSource('start-unavailable'), agentKind: 'test-agent',
      modelId: 'model-b', effortId: 'low', message: 'do not dispatch' });
    assert.equal(refused.ok, false);
    assert.equal(starts.length, priorStarts);
  } finally { await fs.rm(rootDir, { recursive: true, force: true }); }
});

test('model refresh names the exact access and target of each choice sharing one tuple', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'acp-refresh-choice-'));
  execFileSync('git', ['init', '-q', root]);
  const runtime = 'a'.repeat(64);
  const models = [{ id: 'first', label: 'first', effortOptions: [{ id: 'high', label: 'High' }] }];
  const route = launchReady => ({ routeId: 'test-host', accessModes: ['trusted-full-host'], runtimeDigest: runtime,
    launchReady, launchReason: 'fixture route', runtimeDescriptor: { runtimeDigest: runtime } });
  const routes = createTrustedHostRoutes();
  routes.register('test-agent', route(true));
  const host = createAcpChildTaskHost({ rootDir: path.join(root, 'state'), trustedHostRoutes: routes,
    storeFactory: createChildTaskStoreV2 });
  host.registerCheckoutWriterProver('test-agent', async () => ({ verified: true, writerId: 'writer',
    checkoutPath: root, headCommit: '0'.repeat(40) }));
  host.registerAgentAdapter({ kind: 'test-agent', label: 'Test', trustedHost: true,
    trustedHostTargetModes: ['read-only', 'isolated-worktree', 'current-branch'],
    role: { roleId: 'test-readonly' }, readOnlyRole: { roleId: 'test-readonly' },
    worktreeRole: { roleId: 'test-worktree' }, nativeCurrentBranchRole: { roleId: 'test-checkout' },
    readinessCheck: async () => ({ eligible: true, status: 'ready', installedVersion: '1', installedCliVersion: '1',
      runtimeIdentityVerified: true, confinementVerified: true, runtimeRevision: runtime, modelOptions: models,
      modelDiscovery: { source: 'acp-session-config', observedAt: new Date().toISOString() } }),
    discoverModelOptions: async () => ({ refreshed: true }),
    resolveTarget: async ({ target, targetMode }) => ({ target: targetMode === 'current-branch' ? root : (target ?? '/workspace') }),
    createSession: async () => { throw Error('refresh never starts a session'); },
    sendMessage: async () => { throw Error('refresh never sends a prompt'); },
    cancel: async () => ({ cancelled: true }), shutdown: async () => ({ confirmedEmpty: true }) });
  const tuple = { kind: 'test-agent', modelId: 'first', effortId: 'high', runtimeRevision: runtime,
    catalogRevision: createHash('sha256').update(JSON.stringify(models)).digest('hex') };
  const selection = { conversationId: 'task', projectRoot: root, agentKinds: ['test-agent'], diagnostics: [],
    agentConfigs: [{ ...tuple, accessMode: 'sandboxed' },
      { ...tuple, targetMode: 'current-branch', accessMode: 'trusted-full-host' }],
    trustedHosts: [{ agentKind: 'test-agent', modelId: 'first', effortId: 'high',
      accessMode: 'trusted-full-host', routeId: 'test-host' }] };
  const source = call => ({ conversationId: 'task', sourceThreadId: 'task', sourceTurnId: 'turn',
    sourceHostId: 'local', sourceCallId: call, kind: 'test-agent' });
  const choices = rows => rows.map(row => [row.modelId, row.effortId, row.accessMode, row.targetMode]).sort();
  try {
    const prepared = await host.prepareGrant(selection);
    assert.equal(prepared.ok, true, prepared.error);
    const committed = await host.grantCommit({ ...selection, threadId: 'task', turnId: 'turn',
      intentId: prepared.json.intentId });
    assert.equal(committed.ok, true, committed.error);
    const grant = await host.codexGrant(source('grant'));
    assert.deepEqual(choices(grant.json.agents), [['first', 'high', 'ordinary', 'read-only'],
      ['first', 'high', 'trusted-full-host', 'current-branch']]);

    routes.register('test-agent', { ...route(false), replace: true });
    const refresh = await host.codexRefreshAgentModels(source('refresh-route-down'));
    assert.equal(refresh.ok, true, refresh.error);
    assert.deepEqual(choices(refresh.json.selections), choices(grant.json.agents),
      'each refreshed row names one granted choice');
    const byChoice = Object.fromEntries(refresh.json.selections.map(row => [row.accessMode, row]));
    assert.deepEqual([byChoice.ordinary.targetMode, byChoice.ordinary.offered, byChoice.ordinary.grantMatches],
      ['read-only', true, true]);
    assert.deepEqual([byChoice['trusted-full-host'].targetMode, byChoice['trusted-full-host'].offered,
      byChoice['trusted-full-host'].grantMatches], ['current-branch', true, false]);
    assert.equal(refresh.json.grantMatches, false);
    assert.equal(refresh.json.trustedHostRouteReady, false);
    assert.equal(refresh.json.nextAction, 'trusted-host-route-unavailable');
  } finally {
    await host.shutdown();
    await fs.rm(root, { recursive: true, force: true });
  }
});

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createChildTaskStore } from './child-task-store-v2.mjs';
import { createAcpChildTaskHost } from './host-child-task-service.mjs';
import { createCatalogLease, catalogSelectionRefused, isCatalogSelectionRefused,
  beforeTransportRefusal, isBeforeTransportRefusal } from './host-catalog-lease.mjs';
const runtimeRevision = 'a'.repeat(64), oldRevision = 'b'.repeat(64), newRevision = 'c'.repeat(64);
const models = ids => ids.map(id => ({ id, effortOptions: [{ id: 'max' }] }));
test('a known catalog survives sibling changes, never selected-tuple or admission revocation', () => {
  let now = Date.now();
  const lease = createCatalogLease({ now: () => now });
  const proof = { runtimeRevision, catalogRevision: oldRevision, modelOptions: models(['chosen', 'sibling']),
    modelDiscovery: { observedAt: new Date(now).toISOString() } };
  lease.remember(proof);
  const selected = { runtimeRevision, catalogRevision: oldRevision, modelId: 'chosen', effortId: 'max' };
  const current = { ...proof, catalogRevision: newRevision, modelOptions: models(['chosen']) };
  lease.remember(current);
  assert.equal(lease.permits(selected, current), true);
  for (const changed of [{ ...selected, catalogRevision: 'd'.repeat(64) }, { ...selected, modelId: 'never-offered' },
    { ...selected, effortId: 'high' }]) assert.equal(lease.permits(changed, current), false);
  assert.equal(lease.permits(selected, { ...current, runtimeRevision: 'e'.repeat(64) }), false);
  assert.equal(lease.permits(selected, { ...current, modelOptions: models(['sibling']) }), false);
  now += 24 * 60 * 60_000;
  assert.equal(lease.permits(selected, current), false);
});
test('only a locally branded pre-instance refusal can prove non-delivery', () => {
  const refusal = catalogSelectionRefused('catalog changed before instance creation');
  assert.equal(isCatalogSelectionRefused(refusal), true);
  assert.equal(isCatalogSelectionRefused({ ...refusal }), false);
  assert.equal(isCatalogSelectionRefused(Object.assign(new Error(refusal.message), { code: refusal.code })), false);
});
test('pre-transport proof cannot be reconstructed from an error code or copied fields', () => {
  const error = beforeTransportRefusal(Object.assign(new Error('runtime changed'), { code: 'TRUSTED_HOST_REFUSED' }));
  assert.equal(isBeforeTransportRefusal(error), true);
  assert.equal(isBeforeTransportRefusal({ ...error }), false);
  assert.equal(isBeforeTransportRefusal(Object.assign(new Error(error.message), { code: error.code })), false);
});

const row = (id, extra = {}) => ({ id, label: id, contextLimit: 1000,
  effortOptions: [{ id: 'high', label: 'High' }, { id: 'max', label: 'Max' }], ...extra });
const revisionOf = rows => createHash('sha256').update(JSON.stringify(rows)).digest('hex');
const SELECTED_CHANGES = [
  ['its efforts', [row('chosen', { effortOptions: [{ id: 'high', label: 'High' }] }), row('sibling')]],
  ['its context limit', [row('chosen', { contextLimit: 2000 }), row('sibling')]],
  ['its verification', [row('chosen', { verificationStatus: 'experimental' }), row('sibling')]],
];

test('a lease proves one model unchanged only from two catalogs it observed itself', () => {
  let now = Date.now();
  const lease = createCatalogLease({ now: () => now });
  const observe = (rows, extra = {}) => ({ runtimeRevision, catalogRevision: revisionOf(rows), modelOptions: rows,
    modelDiscovery: { observedAt: new Date(now).toISOString() }, ...extra });
  const before = observe([row('chosen'), row('sibling')]);
  const selection = { runtimeRevision, catalogRevision: before.catalogRevision, modelId: 'chosen', effortId: 'high' };
  const after = observe([row('new'), row('chosen', { label: 'Renamed' })]);
  assert.equal(lease.unchanged(selection, after), false, 'the selected catalog was never observed');
  lease.remember(before);
  assert.equal(lease.unchanged(selection, after), false, 'the current catalog was never observed');
  lease.remember(after);
  assert.equal(lease.unchanged(selection, after), true);
  assert.equal(lease.unchanged({ ...selection, effortId: 'low' }, after), false);
  assert.equal(lease.unchanged({ ...selection, modelId: 'sibling' }, after), false);
  for (const rows of [...SELECTED_CHANGES.map(([, changed]) => changed), [row('chosen', { providerId: 'other' })],
    [row('chosen'), row('chosen')]]) {
    const changed = observe(rows);
    lease.remember(changed);
    assert.equal(lease.unchanged(selection, changed), false);
  }
  const updated = { ...after, runtimeRevision: 'd'.repeat(64) };
  lease.remember(updated);
  assert.equal(lease.unchanged(selection, updated), false);
  lease.remember(after);
  now += 24 * 60 * 60_000 + 1;
  assert.equal(lease.unchanged(selection, after), false, 'evidence expires');
});

// A provider-free host whose agent accepts only its own current catalog.
async function catalogHost(t, { fullHost = false } = {}) {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-drift-'));
  const state = { rows: [row('chosen'), row('sibling')], runtimeRevision, adapterRevision: null, onReadiness: null,
    created: [], prompts: 0 };
  const host = createAcpChildTaskHost({ rootDir, storeFactory: createChildTaskStore,
    checkPlanApproval: () => true });
  const role = { admittedBy: 'fixture', roleId: 'fixture', evidence: 'provider-free fixture' };
  host.registerAgentAdapter({ kind: 'test-agent', label: 'Test agent', admission: role, readOnlyRole: role,
    readinessCheck: async () => {
      await state.onReadiness?.();
      return { eligible: true, status: 'ready', expectedVersion: '1', installedVersion: '1', expectedCliVersion: '1',
        installedCliVersion: '1', runtimeIdentityVerified: true, confinementVerified: true,
        runtimeRevision: state.runtimeRevision, modelOptions: state.rows,
        ...(state.adapterRevision === null ? {} : { catalogRevision: state.adapterRevision }),
        verifiedRuntimeInputs: { provider: 'test-provider', runtimeDigest: state.runtimeRevision },
        modelDiscovery: { source: 'acp-session-config', observedAt: new Date().toISOString() } };
    },
    discoverModelOptions: async () => ({ refreshed: true }),
    resolveTarget: async () => ({ target: '/workspace' }),
    createSession: async ({ selection }) => {
      state.created.push(selection);
      return { sessionId: `session-${state.created.length}`, connectionId: 'connection', jobId: 'job',
        provider: 'test-provider', model: selection.modelId };
    },
    sendMessage: async () => ({ messages: [{ messageId: `reply-${++state.prompts}`, actor: 'agent', text: 'done' }],
      turnComplete: true, sessionClosed: false, cleanupComplete: false, nextJobId: `next-${state.prompts}` }),
    cancel: async () => ({ cancelled: true, reconciled: true, jobId: 'job', descendants: [] }),
    shutdown: async () => ({ confirmedEmpty: true }) });
  t.after(async () => {
    try { await host.shutdown(); } finally { fs.rmSync(rootDir, { recursive: true, force: true }); }
  });
  const observed = await host.refreshAgentModels({ kind: 'test-agent' });
  assert.equal(observed.ok, true, observed.error);
  // The revision this host gives the rows its agent reports now.
  const currentRevision = async () => (await host.refreshAgentModels({ kind: 'test-agent' })).json.catalogRevision;
  const config = { kind: 'test-agent', modelId: 'chosen', effortId: 'high', runtimeRevision,
    catalogRevision: observed.json.catalogRevision };
  const request = { conversationId: 'owner-parent', agentKind: 'test-agent', agentConfig: config,
    targetMode: 'read-only', projectRoot: rootDir, message: 'synthetic request' };
  const send = async (beforeSend = null, extra = {}) => {
    const approval = await host.commitOwnerDirectSend({ ...request, ...extra });
    if (!approval.ok) return approval;
    beforeSend?.();
    return host.send({ ...request, ...extra, ownerDirectToken: approval.json.ownerDirectToken });
  };
  return { host, state, config, rootDir, send, currentRevision };
}
const siblingChange = () => [row('new'), row('chosen', { label: 'Renamed' })];

test('an owner send survives a change to other models before or after its approval, once', async t => {
  for (const when of ['before', 'after']) {
    const f = await catalogHost(t);
    const change = () => { f.state.rows = siblingChange(); };
    if (when === 'before') change();
    const intentId = `owner-${when}`;
    const sent = await f.send(when === 'after' ? change : null, { intentId });
    assert.equal(sent.ok, true, sent.error);
    assert.equal(f.state.created.length, 1);
    assert.equal(f.state.created[0].modelId, 'chosen');
    assert.equal(f.state.created[0].effortId, 'high');
    assert.notEqual(f.state.created[0].catalogRevision, f.config.catalogRevision);
    assert.equal(f.state.created[0].catalogRevision, await f.currentRevision(), 'the agent is given its own current catalog');
    await f.send(null, { intentId });
    assert.equal(f.state.created.length, 1, 'the same intent is never delivered twice');
    assert.equal(f.state.prompts, 1);
  }
});

test('an owner send refuses a changed selected model, runtime or unproven catalog', async t => {
  const changes = [
    ...SELECTED_CHANGES.map(([, rows]) => state => { state.rows = rows; }),
    state => { state.rows = [row('sibling')]; },
    state => { state.runtimeRevision = 'd'.repeat(64); },
    state => { state.rows = siblingChange(); state.runtimeRevision = 'd'.repeat(64); },
    // The agent binds its catalog to more than the rows it reports.
    state => { state.rows = siblingChange(); state.adapterRevision = 'e'.repeat(64); },
  ];
  for (const change of changes) {
    for (const when of ['before', 'after']) {
      const f = await catalogHost(t);
      if (when === 'before') change(f.state);
      const sent = await f.send(when === 'after' ? () => change(f.state) : null);
      assert.equal(sent.ok, false);
      assert.equal(f.state.created.length, 0);
    }
  }
  const f = await catalogHost(t);
  f.state.rows = siblingChange();
  const unseen = await f.host.commitOwnerDirectSend({ conversationId: 'owner-parent', agentKind: 'test-agent',
    agentConfig: { ...f.config, catalogRevision: 'f'.repeat(64) }, targetMode: 'read-only', projectRoot: f.rootDir,
    message: 'synthetic request' });
  assert.equal(unseen.ok, false, 'a catalog this host never observed is no evidence');
});

test('a selection group skips only a member whose own model changed', async t => {
  const wide = id => row(id, { contextLimit: 2000 });
  for (const [rows, picked] of [[[row('new'), row('chosen'), wide('sibling')], 'chosen'],
    [[wide('chosen'), row('sibling')], 'sibling'], [[wide('chosen'), wide('sibling')], null]]) {
    const f = await catalogHost(t);
    const group = { id: 'main', members: ['chosen', 'sibling'].map(modelId => (
      { kind: 'test-agent', modelId, effortId: 'high' })) };
    const selection = { conversationId: 'group-parent', projectRoot: f.rootDir, agentKinds: ['test-agent'],
      agentConfigs: [f.config, { ...f.config, modelId: 'sibling' }], selectionGroups: [group] };
    const prepared = await f.host.prepareGrant(selection);
    assert.equal(prepared.ok, true, prepared.error);
    const committed = await f.host.grantCommit({ ...selection, threadId: 'group-parent', turnId: 'turn-1',
      intentId: prepared.json.intentId });
    assert.equal(committed.ok, true, committed.error);
    f.state.rows = rows;
    const sent = await f.host.codexSend({ conversationId: 'group-parent', sourceThreadId: 'group-parent',
      sourceTurnId: 'turn-1', sourceHostId: 'local', sourceCallId: 'group-call', message: 'synthetic request',
      targetMode: 'read-only', selectionGroupId: 'main' });
    assert.equal(sent.ok, picked !== null, sent.error);
    assert.deepEqual(f.state.created.map(selection => selection.modelId), picked === null ? [] : [picked]);
    if (picked !== null) assert.equal(f.state.created[0].catalogRevision, await f.currentRevision());
  }
});

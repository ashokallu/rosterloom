import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createInMemoryTransportPair } from '../../scripts/acp/in-memory-transport.mjs';
import { createChildTaskStore } from './child-task-store-v2.mjs';
import { createDeepSeekAdapter } from './host-deepseek-adapter.mjs';
import { createMcodeAdapter } from './host-mcode-adapter.mjs';
import { createMimoAdapter } from './host-mimo-adapter.mjs';
import { createQwenAdapter } from './host-qwen-adapter.mjs';
import { createAcpChildTaskHost } from './host-child-task-service.mjs';
import { createCatalogLease, catalogSelectionRefused, isCatalogSelectionRefused,
  beforeTransportRefusal, isBeforeTransportRefusal, witnessLaunch, witnessResume } from './host-catalog-lease.mjs';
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
async function catalogHost(t, { fullHost = false, kind = 'test-agent', identities = null, hostOptions = {} } = {}) {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-drift-'));
  const state = { rows: [row('chosen'), row('sibling')], runtimeRevision, adapterRevision: null, onReadiness: null, identities,
    created: [], prompts: 0 };
  const host = createAcpChildTaskHost({ rootDir, storeFactory: createChildTaskStore,
    checkPlanApproval: () => true, ...hostOptions });
  const role = { admittedBy: 'fixture', roleId: 'fixture', evidence: 'provider-free fixture' };
  host.registerAgentAdapter({ kind, label: 'Test agent', admission: role, readOnlyRole: role,
    readinessCheck: async () => {
      await state.onReadiness?.();
      return { eligible: true, status: 'ready', expectedVersion: '1', installedVersion: '1', expectedCliVersion: '1',
        installedCliVersion: '1', runtimeIdentityVerified: true, confinementVerified: true,
        runtimeRevision: state.runtimeRevision, modelOptions: state.rows,
        ...(state.adapterRevision === null ? {} : { catalogRevision: state.adapterRevision }),
        ...(state.identities === null ? {} : { modelIdentities: state.identities }),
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
  const observed = await host.refreshAgentModels({ kind });
  assert.equal(observed.ok, true, observed.error);
  // The revision this host gives the rows its agent reports now.
  const currentRevision = async () => (await host.refreshAgentModels({ kind })).json.catalogRevision;
  const config = { kind, modelId: 'chosen', effortId: 'high', runtimeRevision,
    catalogRevision: observed.json.catalogRevision };
  const request = { conversationId: 'owner-parent', agentKind: kind, agentConfig: config,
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

test('model refresh and Send agree about a changed catalog', async t => {
  const wide = id => row(id, { contextLimit: 2000 });
  const newer = 'd'.repeat(64);
  for (const [name, change, current] of [
    ['another model changed', state => { state.rows = [row('new'), row('chosen'), row('sibling')]; }, true],
    ['the selected models changed', state => { state.rows = [wide('chosen'), wide('sibling')]; }, false],
    ['the runtime changed', state => { state.runtimeRevision = newer; }, false],
  ]) for (const grouped of [true, false]) {
    const label = `${name}, ${grouped ? 'group' : 'direct'}`;
    const f = await catalogHost(t);
    const selection = { conversationId: 'parent', projectRoot: f.rootDir, agentKinds: ['test-agent'],
      agentConfigs: [f.config, { ...f.config, modelId: 'sibling' }],
      ...(grouped ? { selectionGroups: [{ id: 'main', members: ['chosen', 'sibling'].map(modelId => (
        { kind: 'test-agent', modelId, effortId: 'high' })) }] } : {}) };
    const prepared = await f.host.prepareGrant(selection);
    assert.equal(prepared.ok, true, prepared.error);
    const committed = await f.host.grantCommit({ ...selection, threadId: 'parent', turnId: 'turn-1',
      intentId: prepared.json.intentId });
    assert.equal(committed.ok, true, committed.error);
    change(f.state);
    const source = { conversationId: 'parent', sourceThreadId: 'parent', sourceTurnId: 'turn-1', sourceHostId: 'local' };
    const refreshed = await f.host.codexRefreshAgentModels({ ...source, sourceCallId: 'refresh', kind: 'test-agent' });
    assert.equal(refreshed.ok, true, refreshed.error);
    // A direct launch may adopt what changed; only a group needs the original model.
    assert.equal(refreshed.json.grantMatches, true, label);
    assert.deepEqual(refreshed.json.selections.map(item => item.selectionGroupMatches),
      grouped ? [current, current] : [undefined, undefined], label);
    const ready = !grouped || current;
    assert.equal(refreshed.json.nextAction, ready ? 'ready' : 'selection-group-refresh-required', label);
    const sent = await f.host.codexSend({ ...source, sourceCallId: 'send', message: 'synthetic request',
      targetMode: 'read-only', ...(grouped ? { selectionGroupId: 'main' }
        : { agentKind: 'test-agent', modelId: 'chosen', effortId: 'high' }) });
    assert.equal(sent.ok, ready, `${label}: ${sent.error}`);
    assert.equal(f.state.created.length, ready ? 1 : 0, label);
  }
});

const featureDir = path.dirname(fileURLToPath(import.meta.url));
const coreDir = path.resolve(featureDir, '../../scripts/acp');
// One provider-free ACP agent. `route` holds what a catalog row never shows.
function agentRuntime(route) {
  const transports = [];
  return {
    verifyRuntime: async () => ({ eligible: true, runtimeIdentityVerified: true, sandboxConfigured: true,
      cliVersion: '1', runtimeDigest: 'b'.repeat(64), runtimeRevision }),
    ...(route.settings === undefined ? {} : { configuredModels: async () => structuredClone(route.settings) }),
    createConfinedTransport: async () => {
      const pair = createInMemoryTransportPair(); transports.push(pair.client);
      const values = { model: route.options[0].value, [route.effort]: 'high', mode: 'build' };
      const select = (id, options) => ({ id, name: id, type: 'select', currentValue: values[id], options });
      const configOptions = () => [select('model', route.options),
        ...(route.effort === 'none' ? [] : [select(route.effort, [{ value: 'high', name: 'High' }])]),
        select('mode', [{ value: 'build', name: 'build' }])];
      pair.agent.onMessage(frame => {
        const reply = result => pair.agent.send({ jsonrpc: '2.0', id: frame.id, result });
        if (frame.method === 'initialize') reply({ protocolVersion: 1, authMethods: [],
          agentCapabilities: { sessionCapabilities: { close: {}, resume: {} } } });
        else if (frame.method === 'session/new') reply({ sessionId: 'route-session', configOptions: configOptions() });
        else if (frame.method === 'session/set_config_option') {
          values[frame.params.configId] = frame.params.value; reply({ configOptions: configOptions() });
        } else if (frame.id !== undefined) reply({});
      });
      pair.client.reap = async () => { pair.client.close(); return { status: 'CONFIRMED_EMPTY', runRootRemoved: true }; };
      return { confined: true, transport: pair.client, usageHome: '/host/usage', runtimeRevision,
        ...(route.digests === undefined ? {} : { providerConfigDigests: { ...route.digests } }),
        brokerSnapshot: () => ({ requests: 0 }), revokeBrokerRequests: () => {},
        beginPrompt: async () => ({}), endPrompt: async () => {} };
    },
    shutdown: async () => { transports.forEach(transport => transport.close()); return { confirmedEmpty: true }; },
  };
}
const wire = (value, name) => ({ value, name });
const HIDDEN_ROUTES = [
  { kind: 'deepseek', create: createDeepSeekAdapter, revisionChanges: true,
    route: { effort: 'reasoning_effort', digests: { acme: '1'.repeat(64), beta: '2'.repeat(64) },
      options: [wire('["deepseek-official","deepseek-flash"]', 'Flash'), wire('["acme","r1"]', 'R1'), wire('["beta","m2"]', 'M2')] },
    selected: /acme/u, edit: route => { route.digests.acme = '3'.repeat(64); } },
  { kind: 'qwen-code', create: createQwenAdapter, revisionChanges: false,
    route: { effort: 'reasoning_effort', options: [wire('chosen(openai)', 'Chosen'), wire('other(openai)', 'Other')],
      settings: [{ id: 'chosen', name: 'Chosen', reasoning: { profile: 'first' } }, { id: 'other', name: 'Other' }] },
    selected: /^chosen$/u, edit: route => { route.settings[0].reasoning.profile = 'second'; } },
  { kind: 'mimo', create: createMimoAdapter, revisionChanges: false,
    route: { effort: 'none', options: [wire('xiaomi/chosen', 'Chosen'), wire('xiaomi/other/high', 'Other')] },
    selected: /chosen/u, edit: route => { route.options[0] = wire('xiaomi/chosen/default', 'Chosen'); } },
  { kind: 'mcode', create: createMcodeAdapter, revisionChanges: false,
    route: { effort: 'thinkingEffort', options: [wire('minimax/MiniMax-M3#none-thinking', 'M3'), wire('minimax/MiniMax-M3.1-Flash', 'Flash')] },
    selected: /M3$/u, edit: route => { route.options[0] = wire('minimax/MiniMax-M3#thinking', 'M3'); } },
];

for (const { kind, create, route: initial, selected, edit, revisionChanges } of HIDDEN_ROUTES)
  test(`${kind} proves each model's hidden route without showing it`, async t => {
    const route = structuredClone(initial);
    const adapter = await create({ featureDir, coreDir, runtime: agentRuntime(route) });
    t.after(() => adapter.shutdown());
    assert.equal(adapter.kind, kind);
    const observe = async () => {
      const found = await adapter.discoverModelOptions();
      assert.equal(found.refreshed, true, found.reason);
      return adapter.readinessCheck({ fresh: true });
    };
    const before = await observe(), again = await observe();
    const ids = before.modelOptions.map(model => model.id), chosen = ids.find(id => selected.test(id));
    assert.ok(chosen && ids.length > 1);
    assert.deepEqual(Object.keys(before.modelIdentities).sort(), [...ids].sort());
    assert.ok(Object.values(before.modelIdentities).every(value => /^[0-9a-f]{64}$/u.test(value)));
    assert.deepEqual(again.modelIdentities, before.modelIdentities);
    assert.equal(again.catalogRevision, before.catalogRevision);
    edit(route);
    const after = await observe();
    assert.deepEqual(after.modelOptions, before.modelOptions, 'the public rows cannot show this edit');
    for (const id of ids) (id === chosen ? assert.notEqual : assert.equal)(after.modelIdentities[id], before.modelIdentities[id]);
    assert.equal(after.catalogRevision !== before.catalogRevision, revisionChanges);
  });

test('a DeepSeek catalog without custom providers keeps its public revision', async t => {
  const adapter = await createDeepSeekAdapter({ featureDir, coreDir, runtime: agentRuntime({ effort: 'reasoning_effort',
    options: [wire('["deepseek-official","deepseek-flash"]', 'Flash')] }) });
  t.after(() => adapter.shutdown());
  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  const ready = await adapter.readinessCheck({ fresh: true });
  assert.equal(ready.catalogRevision, createHash('sha256').update(JSON.stringify(ready.modelOptions)).digest('hex'));
});

const proof = (chosen, ...others) => Object.fromEntries([['chosen', chosen], ...others.map(id => [id, 'sibling'])]
  .map(([id, value]) => [id, createHash('sha256').update(value).digest('hex')]));
test('an owner send needs proof of the hidden route and refuses a changed one', async t => {
  for (const kind of ['deepseek', 'qwen-code', 'mimo', 'mcode']) for (const [identities, ok] of [
    [proof('route', 'new'), true], [proof('other route', 'new'), false], [proof('route'), false], [null, false]]) {
    const f = await catalogHost(t, { kind, identities: proof('route', 'sibling') });
    f.state.rows = siblingChange(); f.state.identities = identities;
    const sent = await f.send();
    assert.equal(sent.ok, ok, kind);
    assert.equal(f.state.created.length, ok ? 1 : 0, kind);
  }
  // A custom provider edit alone changes no row. DeepSeek reports it as a new revision.
  const f = await catalogHost(t, { kind: 'deepseek', identities: proof('route', 'sibling') });
  f.state.adapterRevision = 'e'.repeat(64); f.state.identities = proof('other route', 'sibling');
  assert.equal(await f.currentRevision(), 'e'.repeat(64));
  assert.equal((await f.send()).ok, false);
  assert.equal(f.state.created.length, 0);
});

test('a model refresh reports a match only for a selection a new launch accepts', async t => {
  const cases = [
    // The rows alone still offer a model whose hidden provider route changed.
    ...['deepseek', 'qwen-code', 'mimo', 'mcode'].flatMap(kind => [
      [kind, proof('route', 'new'), siblingChange(), true],
      [kind, proof('other route', 'new'), siblingChange(), false],
    ]),
    ['test-agent', null, siblingChange(), true],
    ['test-agent', null, [row('chosen', { contextLimit: 2000 }), row('sibling')], true],
    ['test-agent', null, [row('new'), row('sibling')], false],
    ['test-agent', null, [row('chosen', { effortOptions: [{ id: 'max', label: 'Max' }] }), row('sibling')], false],
    ['opencode', null, siblingChange(), true],
  ];
  for (const [kind, identities, rows, matches] of cases) {
    const f = await catalogHost(t, { kind, identities: identities === null ? null : proof('route', 'sibling'),
      hostOptions: { readAcpControlState: () => ({ enabled: true, generation: 1 }) } });
    const choice = { conversationId: 'parent', agentKinds: [kind], agentConfigs: [f.config] };
    const prepared = await f.host.prepareGrant(choice);
    assert.equal(prepared.ok, true, prepared.error);
    const granted = await f.host.grantCommit({ ...choice, threadId: 'parent', turnId: 'turn', intentId: prepared.json.intentId });
    assert.equal(granted.ok, true, granted.error);
    f.state.rows = rows; f.state.identities = identities;
    const refreshed = await f.host.codexRefreshAgentModels({ conversationId: 'parent', sourceThreadId: 'parent',
      sourceTurnId: 'turn', sourceHostId: 'local', sourceCallId: 'refresh-call', kind });
    assert.equal(refreshed.ok, true, refreshed.error);
    assert.equal(refreshed.json.selections[0].catalogChanged, true, kind);
    assert.equal(refreshed.json.grantMatches, matches, kind);
    assert.equal(refreshed.json.nextAction === 'selection-refresh-required', !matches, kind);
    const sent = await f.host.codexSend({ conversationId: 'parent', sourceThreadId: 'parent', sourceTurnId: 'turn',
      sourceHostId: 'local', sourceCallId: 'send-call', message: 'synthetic request', targetMode: 'read-only',
      agentKind: kind, modelId: 'chosen', effortId: 'high' });
    assert.equal(sent.ok, matches, `${kind}: ${sent.error}`);
    assert.equal(f.state.created.length, matches ? 1 : 0, kind);
    if (matches) assert.equal(f.state.created[0].catalogRevision, await f.currentRevision(), kind);
  }
});

test('only a resume that asked for no transport is branded as never launched', async () => {
  const branded = async open => {
    try { await witnessResume(open)(); } catch (error) { return isBeforeTransportRefusal(error); }
    throw Error('the resume did not fail');
  };
  const fail = () => { throw Error('failed'); };
  const launched = witnessLaunch(async () => ({ transport: {} }));
  const refusal = startupError => witnessLaunch(async () => ({ transport: null, startupError }));
  assert.equal(await branded(async () => fail()), true);
  assert.equal(await branded(async () => { await launched(); fail(); }), false);
  assert.equal(await branded(async () => { await witnessLaunch(fail)(); }), false, 'a launch that threw');
  assert.equal(await branded(async () => { await refusal(beforeTransportRefusal(Error('refused')))(); fail(); }), true);
  assert.equal(await branded(async () => { await refusal(Error('refused'))(); fail(); }), false, 'an unproven refusal');
  assert.equal(await branded(witnessResume(async () => { await launched(); fail(); })), false, 'a nested adapter');
  await launched();
});

"use strict";
const assert = require("node:assert/strict");
const test = require("node:test");
const vm = require("node:vm");
const { rendererBridgeSource } = require("./host-renderer-bridge.js");
const { ROUTES } = require("./host-main-bridge.js");

const tick = () => new Promise(resolve => setImmediate(resolve));
const staleCatalogTime = () => new Date(Date.now() - 6 * 60 * 60 * 1000).toISOString();
function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}
function row(model = "old") {
  return { kind: "claude-code", label: "Claude", eligible: true, status: "ready",
    catalogRevision: "a".repeat(64), runtimeRevision: "b".repeat(64),
    modelOptions: [{ id: model, label: model, effortOptions: [{ id: "high", label: "High" }] }] };
}
function inventory(agent = row()) {
  return { ok: true, json: { agents: [agent], eligibleAgents: agent.eligible ? [agent] : [] } };
}
function models(agent = row("new")) {
  return { ok: true, json: { refreshed: true, kind: agent.kind, agent, eligibleAgent: agent } };
}
function bridge(post, timeout = 1000) {
  const context = { post, setTimeout, clearTimeout };
  vm.runInNewContext(rendererBridgeSource({ initialEnabledForTests: true, requestAsset: "fake.js", requestExportName: "post",
    inventoryTimeoutMs: timeout }).replace('import("./fake.js")', "Promise.resolve({post:post})"), context);
  return context.__codexLinuxAcpTaskUiBridge;
}

test('slow-model preferences cross the renderer bridge with exact model identity', async () => {
  const calls = [];
  const api = bridge(async (route, { params }) => {
    calls.push({ route, params });
    if (route === ROUTES.readModelWaitPreferences) return { ok: true, json: { models: [] } };
    if (route === ROUTES.setModelWaitPreference) return { ok: true, json: {
      models: params.slow ? [{ kind: params.kind, modelId: params.modelId }] : [] } };
    throw Error('unexpected route');
  });
  assert.equal((await api.readModelWaitPreferences()).models.length, 0);
  const result = await api.setModelWaitPreference({ kind: 'deepseek', modelId: 'longcat', slow: true });
  assert.equal(result.models[0].modelId, 'longcat');
  const sent = calls.find(call => call.route === ROUTES.setModelWaitPreference);
  assert.equal(sent.params.kind, 'deepseek');
  assert.equal(sent.params.slow, true);
  assert.ok((await api.setModelWaitPreference({ kind: 'deepseek', modelId: '', slow: true })).error);
  assert.equal(calls.filter(call => call.route === ROUTES.setModelWaitPreference).length, 1);
});

test('host-managed readiness does not start a second renderer catalog pass', async () => {
  const agent = { ...row("saved-model"),
    modelDiscovery: { source: "acp-session-config", observedAt: staleCatalogTime() } };
  let refreshes = 0;
  const api = bridge(async route => {
    if (route === ROUTES.eligibleAgents) return { ok: true, json: {
      startupReadinessManaged: true, agents: [agent], eligibleAgents: [agent],
    } };
    if (route === ROUTES.refreshAgentModels) { refreshes++; return models(agent); }
    throw Error("unexpected route");
  });
  await api.refreshEligibleAgents();
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(api.agents[0].modelOptions[0].id, "saved-model");
  assert.equal(refreshes, 0);
  assert.equal((await api.refreshAgentModels({ kind: agent.kind })).refreshed, true);
  assert.equal(refreshes, 1);
});

test('startup submits saved model catalogs for host pacing without delaying Send', async () => {
  const discoveredAt = staleCatalogTime();
  const kinds = ['claude-code', 'muse', 'mcode'];
  const agents = kinds.map(kind => ({ ...row('old-' + kind), kind, label: kind,
    modelDiscovery: { source: 'acp-session-config', observedAt: discoveredAt } }));
  const flights = new Map(kinds.map(kind => [kind, deferred()]));
  const starts = [];
  const api = bridge(async (route, { params }) => {
    if (route === ROUTES.eligibleAgents) return { ok: true, json: { agents, eligibleAgents: agents } };
    if (route === ROUTES.refreshAgentModels) {
      assert.equal(params.background, true);
      starts.push(params.kind);
      return flights.get(params.kind).promise;
    }
    if (route === ROUTES.prepareGrant) return { ok: false, error: 'fixture send reached host' };
    throw Error('unexpected route');
  });
  await api.refreshEligibleAgents();
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(starts.length, 3, 'a slow request cannot block submission of the next family');
  assert.equal(api.agents.find(agent => agent.kind === 'claude-code').modelOptions[0].id, 'old-claude-code');
  const prepared = await Promise.race([
    api.prepareGrant({ conversationId: 'fixture', agentKinds: ['claude-code'],
      agentConfigs: [{ kind: 'claude-code', modelId: 'old-claude-code', effortId: 'high',
        catalogRevision: 'a'.repeat(64), runtimeRevision: 'b'.repeat(64) }] }),
    new Promise(resolve => setTimeout(() => resolve({ error: 'send waited for discovery' }), 100)),
  ]);
  assert.match(prepared.error, /fixture send reached host/);
  const first = starts[0];
  const fresh = { ...agents.find(agent => agent.kind === first),
    modelOptions: row('new-' + first).modelOptions,
    modelDiscovery: { source: 'acp-session-config', observedAt: new Date().toISOString() } };
  flights.get(first).resolve(models(fresh));
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(api.agents.find(agent => agent.kind === first).modelOptions[0].id, 'new-' + first);
  for (const kind of starts.slice(1)) {
    const next = { ...agents.find(agent => agent.kind === kind),
      modelDiscovery: { source: 'acp-session-config', observedAt: new Date().toISOString() } };
    flights.get(kind).resolve(models(next));
  }
  await tick();
});

test('a host pacing deferral keeps the saved catalog and requeues startup discovery', async () => {
  const refreshed = deferred();
  const agent = { ...row("saved-model"), kind: "claude-code", label: "Claude Code",
    modelDiscovery: { source: "acp-session-config", observedAt: staleCatalogTime() } };
  let attempts = 0;
  const api = bridge(async (route, { params }) => {
    if (route === ROUTES.eligibleAgents) return { ok: true, json: { agents: [agent], eligibleAgents: [agent] } };
    if (route === ROUTES.refreshAgentModels) {
      assert.equal(params.background, true);
      if (++attempts === 1) return { ok: true, json: { retryAfterMs: 20 } };
      return refreshed.promise;
    }
    throw Error("unexpected route");
  });
  await api.refreshEligibleAgents();
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(attempts, 2);
  assert.equal(api.agents[0].modelOptions[0].id, "saved-model");
  refreshed.resolve(models(agent));
  await tick();
});

test('a startup discovery from the previous project cannot replace the current project catalog', async () => {
  const observedAt = staleCatalogTime();
  const agent = model => ({ ...row(model), modelDiscovery: { source: 'acp-session-config', observedAt } });
  const oldFlight = deferred(), newFlight = deferred(), starts = [];
  const api = bridge(async (route, { params }) => {
    if (route === ROUTES.eligibleAgents) return inventory(agent(params.projectRoot === '/new' ? 'new-cached' : 'old-cached'));
    if (route === ROUTES.refreshAgentModels) {
      starts.push(params.projectRoot);
      return params.projectRoot === '/new' ? newFlight.promise : oldFlight.promise;
    }
    throw Error('unexpected route');
  });
  api.setAgentProjectRoot('/old');
  await api.refreshEligibleAgents({ waitForCompletion: true });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(starts, ['/old']);
  api.setAgentProjectRoot('/new');
  await api.refreshEligibleAgents({ waitForCompletion: true });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(starts, ['/old', '/new']);
  oldFlight.resolve(models(agent('old-refreshed')));
  await tick();
  assert.equal(api.agents[0].modelOptions[0].id, 'new-cached');
  newFlight.resolve(models(agent('new-refreshed')));
  await tick();
  assert.equal(api.agents[0].modelOptions[0].id, 'new-refreshed');
});

test('a transient startup discovery failure retains the saved catalog without retry loops', async () => {
  const agent = { ...row('saved'),
    modelDiscovery: { source: 'acp-session-config', observedAt: staleCatalogTime() } };
  let calls = 0;
  const api = bridge(async route => {
    if (route === ROUTES.eligibleAgents) return inventory(agent);
    if (route === ROUTES.refreshAgentModels) { calls++; return { ok: false, error: 'network error' }; }
    throw Error('unexpected route');
  });
  await api.refreshEligibleAgents();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(calls, 1);
  assert.equal(api.agents[0].eligible, true);
  assert.equal(api.agents[0].modelOptions[0].id, 'saved');
  await api.refreshEligibleAgents({ force: true });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(calls, 1, 'a later inventory event does not spin on the failed startup attempt');
});

test('agent inventory stays scoped to its project when another composer loads', async () => {
  const api = bridge(async (route, { params }) => {
    if (route !== ROUTES.eligibleAgents) throw Error('unexpected route');
    const isA = params.projectRoot === '/project-a';
    const agent = { ...row(isA ? 'model-a' : 'model-b'), kind: isA ? 'muse' : 'deepseek',
      label: isA ? 'Muse' : 'DeepSeek' };
    return { ok: true, json: { agents: [agent], eligibleAgents: [agent],
      agentStates: isA ? { muse: 'enabled', deepseek: 'disabled' } : { muse: 'paused', deepseek: 'enabled' } } };
  });
  api.setAgentProjectRoot('/project-a');
  await api.refreshEligibleAgents({ waitForCompletion: true });
  await tick();
  await api.refreshEligibleAgents({ waitForCompletion: true });
  api.setAgentProjectRoot('/project-b');
  await api.refreshEligibleAgents({ waitForCompletion: true });
  await tick();
  await api.refreshEligibleAgents({ waitForCompletion: true });
  assert.equal(api.agentInventoryForProject('/project-a').agents[0].kind, 'muse');
  assert.equal(api.agentInventoryForProject('/project-a').agentStates.muse, 'enabled');
  assert.equal(api.agentInventoryForProject('/project-b').agents[0].kind, 'deepseek');
  assert.equal(api.agentInventoryForProject('/project-b').agentStates.muse, 'paused');
  assert.equal(api.agentInventoryForProject('/other'), null);
});

test('retry rechecks only the requested agent and preserves the other inventory row', async () => {
  const calls = [];
  const healthy = {...row('healthy'), kind:'muse', label:'Muse', capabilities:{readOnly:true,isolatedWorktree:true}};
  const failed = {...row('failed'), eligible:false, status:'readiness-check-failed', reason:'login check failed', capabilities:{}};
  const recovered = {...row('recovered'), capabilities:{readOnly:true,isolatedWorktree:false}};
  const api = bridge(async (route, {params}) => {
    if (route !== ROUTES.eligibleAgents) throw Error('unexpected route');
    calls.push(params);
    if (params.retry) return {ok:true,json:{agents:[recovered],eligibleAgents:[recovered]}};
    return {ok:true,json:{agents:[healthy,failed],eligibleAgents:[healthy]}};
  });
  await api.refreshEligibleAgents();
  const before = api.agents.find(agent => agent.kind === 'muse');
  assert.equal((await api.retryAgent({kind:'claude-code'})).refreshed, true, 'a healthy read-only agent can recover');
  assert.equal(api.agents.find(agent => agent.kind === 'muse'), before);
  assert.equal(api.agents.find(agent => agent.kind === 'claude-code').eligible, true);
  assert.deepEqual(calls.map(call => call.retry === true ? call.kind : 'inventory'), ['inventory','claude-code']);
});

test('a scoped retry updates only that agent in the project state snapshot', async () => {
  const failed = { ...row('failed'), eligible: false, status: 'readiness-check-failed', capabilities: {} };
  const recovered = { ...row('recovered'), capabilities: { readOnly: true } };
  const api = bridge(async (route, { params }) => {
    if (route !== ROUTES.eligibleAgents) throw Error('unexpected route');
    return params.retry
      ? { ok: true, json: { agents: [recovered], eligibleAgents: [recovered],
        agentStates: { 'claude-code': 'enabled', muse: 'disabled' } } }
      : { ok: true, json: { agents: [failed], eligibleAgents: [],
        agentStates: { 'claude-code': 'paused', muse: 'enabled' } } };
  });
  api.setAgentProjectRoot('/project');
  await api.refreshEligibleAgents({ waitForCompletion: true });
  assert.equal((await api.retryAgent({ kind: 'claude-code' })).refreshed, true);
  const states = api.agentInventoryForProject('/project').agentStates;
  assert.equal(states['claude-code'], 'enabled');
  assert.equal(states.muse, 'enabled', 'a single-agent retry must not replace another agent state');
});

test('renderer requests and validates content-free turn history', async () => {
  const calls = [];
  const api = bridge(async (route, { params }) => {
    if (route === ROUTES.eligibleAgents) return inventory();
    if (route === ROUTES.turnHistory) {
      calls.push(params);
      return { ok: true, json: { turns: [{ turnId: 'turn-2', status: 'completed' }], nextCursor: null } };
    }
    return { ok: false, error: 'unexpected' };
  });
  const page = await api.turnHistory({ conversationId: 'chat', cursor: null });
  assert.equal(page.turns[0].turnId, 'turn-2');
  assert.equal(page.nextCursor, null);
  assert.equal(calls[0].conversationId, 'chat');
  assert.equal(calls[0].cursor, null);
});

test("ACP-off bridge permits saved activity and turn metadata but blocks dispatch", async () => {
  const calls = [];
  const context = { setTimeout, clearTimeout, post: async (route, { params }) => {
    calls.push(route);
    if (route === ROUTES.acpStartupStatus) return { ok: true, json: { enabled: false, revision: 0 } };
    if (route === ROUTES.list) return { ok: true, json: { children: [], storedOnly: true } };
    if (route === ROUTES.read) return { ok: true, json: { child: { childId: params.childId }, storedOnly: true } };
    if (route === ROUTES.turnHistory) return { ok: true, json: { turns: [], nextCursor: null } };
    throw Error("unexpected request: " + route);
  } };
  vm.runInNewContext(rendererBridgeSource({ requestAsset: "fake.js", requestExportName: "post" })
    .replace('import("./fake.js")', "Promise.resolve({post:post})"), context);
  const api = context.__codexLinuxAcpTaskUiBridge;
  await tick();
  assert.equal((await api.list({ conversationId: "task" })).storedOnly, true);
  assert.equal((await api.turnHistory({ conversationId: "task" })).turns.length, 0);
  assert.equal((await api.read({ conversationId: "task", childId: "child" })).storedOnly, true);
  assert.match((await api.getGrantStatus({ conversationId: "task" })).error, /ACP is off/);
  assert.equal(calls.filter(route => route === ROUTES.list).length, 1);
  assert.equal(calls.includes(ROUTES.read), true);
  assert.equal(calls.includes(ROUTES.eligibleAgents), false);
});

test("ACP starts off and ignores an old inventory across disable and re-enable", async () => {
  const calls = [], first = deferred(), second = deferred();
  let inventories = 0, enabled = false, revision = 0;
  const post = (route, { params }) => {
    calls.push(route);
    if (route === ROUTES.acpStartupStatus) return Promise.resolve({ ok: true, json: { enabled, revision } });
    if (route === ROUTES.setAcpStartupEnabled) return Promise.resolve({ ok: true, json: { enabled: enabled = params.enabled, revision: ++revision } });
    if (route === ROUTES.eligibleAgents) return ++inventories === 1 ? first.promise : second.promise;
    throw Error("unexpected host request");
  };
  const context = { post, setTimeout, clearTimeout };
  vm.runInNewContext(rendererBridgeSource({ requestAsset: "fake.js", requestExportName: "post", inventoryTimeoutMs: 1000 })
    .replace('import("./fake.js")', "Promise.resolve({post:post})"), context);
  const api = context.__codexLinuxAcpTaskUiBridge;
  assert.equal(api.acpEnabled, false);
  assert.equal(api.agents.length, 0);
  assert.equal(api.eligibleAgents.length, 0);
  await tick(); assert.deepEqual(calls, [ROUTES.acpStartupStatus]);
  assert.equal((await api.setAcpEnabled({ enabled: true })).enabled, true);
  await tick(); assert.equal(inventories, 1);
  assert.equal((await api.setAcpEnabled({ enabled: false })).enabled, false);
  assert.equal((await api.setAcpEnabled({ enabled: true })).enabled, true);
  assert.equal(inventories, 2, "re-enabling must not wait for an older inventory");
  second.resolve(inventory(row("current")));
  await tick(); await tick();
  assert.equal(api.agents[0].modelOptions[0].id, "current");
  first.resolve(inventory(row("stale")));
  await tick(); await tick();
  assert.equal(api.agents[0].modelOptions[0].id, "current", "the pre-disable inventory cannot replace the current result");
});

test("an unconfirmed ACP enable stays off and does not start inventory", async () => {
  let calls = 0;
  const context = { setTimeout, clearTimeout, post: async () => { calls++; return { ok: false, error: "switch failed" }; } };
  vm.runInNewContext(rendererBridgeSource({ requestAsset: "fake.js", requestExportName: "post" })
    .replace('import("./fake.js")', "Promise.resolve({post:post})"), context);
  const api = context.__codexLinuxAcpTaskUiBridge;
  await tick();
  assert.match((await api.setAcpEnabled({ enabled: true })).error, /switch failed/);
  assert.equal(api.acpEnabled, false);
  assert.equal(api.acpStartupError, "switch failed");
  await api.refreshEligibleAgents();
  assert.equal(calls, 2);
});

test("renderer windows synchronize the process switch without applying a stale status reply", async () => {
  let enabled = false, revision = 0, statusCalls = 0;
  const oldStatus = deferred();
  const post = (route, { params }) => {
    if (route === ROUTES.acpStartupStatus) {
      if (++statusCalls === 1) return oldStatus.promise;
      return Promise.resolve({ ok: true, json: { enabled, revision } });
    }
    if (route === ROUTES.setAcpStartupEnabled)
      return Promise.resolve({ ok: true, json: { enabled: enabled = params.enabled, revision: ++revision } });
    if (route === ROUTES.eligibleAgents) return Promise.resolve(inventory());
    throw Error("unexpected host request");
  };
  const create = () => {
    const context = { post, setTimeout, clearTimeout };
    vm.runInNewContext(rendererBridgeSource({ requestAsset: "fake.js", requestExportName: "post" })
      .replace('import("./fake.js")', "Promise.resolve({post:post})"), context);
    return context.__codexLinuxAcpTaskUiBridge;
  };
  const first = create();
  await tick();
  assert.equal((await first.setAcpEnabled({ enabled: true })).enabled, true);
  oldStatus.resolve({ ok: true, json: { enabled: false, revision: 0 } });
  await tick();
  assert.equal(first.acpEnabled, true, "an older status reply cannot undo a successful toggle");
  const second = create();
  await tick(); await tick();
  assert.equal(second.acpEnabled, true, "another renderer picks up the process selection");
  assert.equal((await second.setAcpEnabled({ enabled: false })).enabled, false);
  assert.equal((await first.syncAcpEnabled()).enabled, false);
  assert.equal(first.acpEnabled, false, "a later process toggle is observed before plain Send");
});

test("partial startup inventory refreshes until each family settles", async () => {
  const timers = [], pendingAgent = { ...row(), eligible: false, status: "startup-pending", reason: "Checking this agent" };
  let inventories = 0;
  const context = { post: async route => {
    assert.equal(route, ROUTES.eligibleAgents);
    const agent = ++inventories === 1 ? pendingAgent : row("ready-model");
    return { ...inventory(agent), json: { ...inventory(agent).json, startupPending: inventories === 1,
      trustedHostRoutesRevision: inventories - 1 } };
  },
  setTimeout(callback, ms) { const timer = { callback, ms, cancelled: false }; timers.push(timer); return timer; },
  clearTimeout(timer) { timer.cancelled = true; } };
  vm.runInNewContext(rendererBridgeSource({ initialEnabledForTests: true, requestAsset: "fake.js",
    requestExportName: "post", inventoryTimeoutMs: 5000 }).replace('import("./fake.js")', "Promise.resolve({post:post})"), context);
  const api = context.__codexLinuxAcpTaskUiBridge;
  await api.refreshEligibleAgents(); await tick();
  assert.equal(api.agents[0].status, "startup-pending");
  assert.equal(api.agentInventoryInitializing, true);
  assert.equal(api.trustedHostRoutesRevision, 0);
  const fullInventoryAt = api.agentInventoryObservedAtMs;
  const retry = timers.find(timer => timer.ms === 1000 && !timer.cancelled);
  assert.ok(retry, "startup owns one scheduled refresh while families are pending");
  retry.callback(); await tick(); await tick();
  assert.equal(inventories, 2);
  assert.equal(api.agentInventoryInitializing, false);
  assert.equal(api.agents[0].modelOptions[0].id, "ready-model");
  assert.equal(api.trustedHostRoutesRevision, 1);
  assert.equal(api.agentInventoryObservedAtMs, fullInventoryAt, "scoped readiness is not a full inventory");
  assert.equal(timers.filter(timer => timer.ms === 1000 && !timer.cancelled).length, 1,
    "no further startup refresh is scheduled after the final snapshot");
});

test("trusted-host route revision resets across ACP disable and re-enable", async () => {
  let enabled = true, revision = 0, hostRoutesRevision = 9;
  const post = async (route, { params }) => {
    if (route === ROUTES.setAcpStartupEnabled)
      return { ok: true, json: { enabled: enabled = params.enabled, revision: ++revision } };
    assert.equal(route, ROUTES.eligibleAgents);
    const value = inventory();
    return { ...value, json: { ...value.json, trustedHostRoutesRevision: hostRoutesRevision } };
  };
  const api = bridge(post);
  await api.refreshEligibleAgents(); await tick();
  assert.equal(api.trustedHostRoutesRevision, 9);
  assert.equal((await api.setAcpEnabled({ enabled: false })).enabled, false);
  assert.equal(api.trustedHostRoutesRevision, 0);
  hostRoutesRevision = 1;
  assert.equal((await api.setAcpEnabled({ enabled: true })).enabled, true);
  await api.refreshEligibleAgents(); await tick();
  assert.equal(api.trustedHostRoutesRevision, 1);
});

test("startup settlement distinguishes active checks from timed-out Pi routes", async () => {
  const timers = [];
  let timedOut = false;
  const pi = () => ({ kind: "pi", label: "Pi", eligible: false, status: "unavailable", modelOptions: [],
    routeStates: [{ providerId: "deepseek", state: "pending", timedOut }] });
  const context = { post: async () => ({ ok: true, json: { agents: [pi()], eligibleAgents: [], startupPending: false } }),
    setTimeout(callback, ms) { const timer = { callback, ms, cancelled: false }; timers.push(timer); return timer; },
    clearTimeout(timer) { timer.cancelled = true; } };
  vm.runInNewContext(rendererBridgeSource({ initialEnabledForTests: true, requestAsset: "fake.js",
    requestExportName: "post", inventoryTimeoutMs: 5000 }).replace('import("./fake.js")', "Promise.resolve({post:post})"), context);
  const api = context.__codexLinuxAcpTaskUiBridge;
  await api.refreshEligibleAgents(); await tick();
  assert.equal(api.agentInventoryStartupSettled, false);
  timedOut = true;
  const retry = timers.find(timer => timer.ms === 1000 && !timer.cancelled);
  assert.ok(retry);
  retry.callback(); await tick(); await tick();
  assert.equal(api.agentInventoryInitializing, true, "the host still owns the timed-out check");
  assert.equal(api.agentInventoryStartupSettled, true, "a reported timeout is a visible startup outcome");
});

test("progressive inventory publishes a selected agent while another model discovery is still running", async () => {
  const timers = [], model = deferred();
  const deepseek = { ...row('deepseek-flash'), kind: 'deepseek', label: 'DeepSeek' };
  const pendingDeepseek = { ...deepseek, eligible: false, status: 'startup-pending', modelOptions: [] };
  let inventories = 0, scoped = 0, enabled = false, revision = 0;
  const context = { post: async (route, { params }) => {
    if (route === ROUTES.acpStartupStatus) return { ok: true, json: { enabled, revision } };
    if (route === ROUTES.setAcpStartupEnabled) return { ok: true, json: { enabled: enabled = params.enabled, revision: ++revision } };
    if (route === ROUTES.refreshAgentModels) return model.promise;
    assert.equal(route, ROUTES.eligibleAgents);
    if (params.kind === 'deepseek') { scoped++; return { ...inventory(deepseek),
      json: { ...inventory(deepseek).json, startupPending: true } }; }
    inventories++;
    return { ok: true, json: { agents: [row(), pendingDeepseek], eligibleAgents: [row()], startupPending: true } };
  }, setTimeout(callback, ms) { const timer = { callback, ms, cancelled: false }; timers.push(timer); return timer; },
  clearTimeout(timer) { timer.cancelled = true; } };
  vm.runInNewContext(rendererBridgeSource({ requestAsset: 'fake.js',
    requestExportName: 'post', inventoryTimeoutMs: 5000 }).replace('import("./fake.js")', 'Promise.resolve({post:post})'), context);
  const api = context.__codexLinuxAcpTaskUiBridge;
  await tick();
  await api.setAcpEnabled({ enabled: true, priorityKinds: ['deepseek'] });
  await api.refreshEligibleAgents(); await tick();
  const discovery = api.refreshAgentModels({ kind: 'claude-code' });
  const retry = timers.find(timer => timer.ms === 1000 && !timer.cancelled);
  assert.ok(retry);
  retry.callback(); await tick(); await tick(); await tick();
  assert.equal(inventories, 1);
  assert.equal(scoped, 1, 'selected startup inventory did not wait for the unrelated model flight');
  assert.equal(api.agents.find(agent => agent.kind === 'deepseek').eligible, true);
  model.resolve(models(row('new')));
  assert.equal((await discovery).refreshed, true);
  assert.equal(api.agents.find(agent => agent.kind === 'claude-code').modelOptions[0].id, 'new');
});

test("startup refreshes unselected rows after the selected family settles last", async () => {
  const timers = [], requests = [];
  const selected = { ...row('deepseek-flash'), kind: 'deepseek', label: 'DeepSeek' };
  const other = row('claude-model');
  const pending = agent => ({ ...agent, eligible: false, status: 'startup-pending', modelOptions: [] });
  let enabled = false, revision = 0;
  const context = { post: async (route, { params }) => {
    if (route === ROUTES.acpStartupStatus) return { ok: true, json: { enabled, revision } };
    if (route === ROUTES.setAcpStartupEnabled) return { ok: true, json: { enabled: enabled = params.enabled, revision: ++revision } };
    assert.equal(route, ROUTES.eligibleAgents);
    requests.push(params.kind || 'all');
    if (!params.kind) return { ok: true, json: { agents: [pending(selected), pending(other)], eligibleAgents: [], startupPending: true } };
    const agent = params.kind === selected.kind ? selected : other;
    return { ...inventory(agent), json: { ...inventory(agent).json, startupPending: false } };
  }, setTimeout(callback, ms) { const timer = { callback, ms, cancelled: false }; timers.push(timer); return timer; },
  clearTimeout(timer) { timer.cancelled = true; } };
  vm.runInNewContext(rendererBridgeSource({ requestAsset: 'fake.js', requestExportName: 'post', inventoryTimeoutMs: 5000 })
    .replace('import("./fake.js")', 'Promise.resolve({post:post})'), context);
  const api = context.__codexLinuxAcpTaskUiBridge;
  await tick();
  await api.setAcpEnabled({ enabled: true, priorityKinds: ['deepseek'] });
  await api.refreshEligibleAgents(); await tick();
  const retry = timers.find(timer => timer.ms === 1000 && !timer.cancelled);
  assert.ok(retry);
  retry.callback(); await tick(); await tick(); await tick();
  for (const timer of timers.filter(timer => timer.ms === 1000 && !timer.cancelled && timer !== retry)) timer.callback();
  await tick(); await tick(); await tick();
  assert.equal(api.agents.find(agent => agent.kind === 'deepseek').status, 'ready');
  assert.equal(api.agents.find(agent => agent.kind === 'claude-code').status, 'ready',
    'unselected rows must not remain stuck after the host finishes startup');
  assert.ok(requests.includes('claude-code'), 'the remaining family was checked');
});

test('a timed-out Pi route does not slow checks for other unfinished rows', async () => {
  const timers = [];
  const pi = { ...row(), kind: 'pi', label: 'Pi', routeStates: [
    { providerId: 'deepseek', state: 'pending', timedOut: true },
  ] };
  const other = { ...row(), eligible: false, status: 'startup-pending', modelOptions: [] };
  const context = { post: async () => ({ ok: true, json: {
    agents: [pi, other], eligibleAgents: [pi], startupPending: false,
  } }), setTimeout(callback, ms) { const timer = { callback, ms, cancelled: false }; timers.push(timer); return timer; },
  clearTimeout(timer) { timer.cancelled = true; } };
  vm.runInNewContext(rendererBridgeSource({ initialEnabledForTests: true, requestAsset: 'fake.js',
    requestExportName: 'post', inventoryTimeoutMs: 5000 }).replace('import("./fake.js")', 'Promise.resolve({post:post})'), context);
  const api = context.__codexLinuxAcpTaskUiBridge;
  await api.refreshEligibleAgents(); await tick();
  assert.ok(timers.some(timer => timer.ms === 1000 && !timer.cancelled),
    'other pending families should continue on the normal startup interval');
});

test("pause metadata survives the renderer bridge", async () => {
  const agent = { ...row(), modelOptions: [], pausePolicy: { state: "paused", scope: "all" } };
  const api = bridge(() => Promise.resolve(inventory(agent)));
  await api.refreshEligibleAgents({ force: true });
  assert.equal(api.agents[0].pausePolicy.state, "paused");
  assert.equal(api.agents[0].pausePolicy.scope, "all");
  assert.equal(api.agents[0].eligible, false);
});

test("automatic inventory prefers checked choices while manual refresh rechecks", async () => {
  const calls = [];
  const api = bridge((_route, request) => { calls.push(request.params); return Promise.resolve(inventory()); });
  await api.refreshEligibleAgents();
  await api.refreshEligibleAgents({ force: true });
  assert.equal(calls[0].preferCached, true);
  assert.equal(calls[1].preferCached, undefined);
});

// Runs every bridge interval on a simulated clock. Selecting one timer by its
// period would silently exercise a different poll when a cadence changes.
async function pausePolicyPanel() {
  const state = { revision: 'a'.repeat(64), paused: false, fullScans: 0, modelScans: 0, polls: 0 };
  const intervals = [], document = { visibilityState: 'visible' };
  let now = 0;
  const post = async (route, { params }) => {
    if (route === ROUTES.refreshAgentModels) state.modelScans++;
    if (route !== ROUTES.eligibleAgents) return { ok: false, error: 'unused fixture route' };
    if (params.pausePolicyOnly === true) {
      state.polls++;
      return { ok: true, json: { pausePolicyRevision: state.revision } };
    }
    state.fullScans++;
    const reply = inventory(state.paused ? { ...row(), eligible: false, modelOptions: [],
      pausePolicy: { state: 'paused', scope: 'all' } } : row());
    return { ...reply, json: { ...reply.json, pausePolicyRevision: state.revision } };
  };
  const context = { post, document, setTimeout, clearTimeout, clearInterval() {},
    setInterval: (fn, ms) => { intervals.push({ fn, ms, due: ms }); return intervals.length; } };
  vm.runInNewContext(rendererBridgeSource({ initialEnabledForTests: true, requestAsset: 'fake.js', requestExportName: 'post', inventoryTimeoutMs: 1000 })
    .replace('import("./fake.js")', 'Promise.resolve({post:post})'), context);
  const api = context.__codexLinuxAcpTaskUiBridge;
  await api.refreshEligibleAgents({ force: true });
  async function advance(ms) {
    const end = now + ms;
    for (;;) {
      const next = intervals.reduce((first, timer) => timer.due < first.due ? timer : first);
      if (next.due > end) break;
      now = next.due;
      next.due += next.ms;
      next.fn();
      for (let i = 0; i < 4; i++) await tick();
    }
    now = end;
  }
  return { api, state, document, advance };
}

test("a changed pause policy refreshes the cached panel without periodic model scans", async () => {
  const { api, state, advance } = await pausePolicyPanel();
  assert.equal(state.fullScans, 1);
  await advance(10 * 60_000);
  assert.ok(state.polls > 0, "the idle panel checks the policy revision");
  assert.ok(state.polls <= 20, "idle policy checks run at most every 30 seconds");
  assert.equal(state.fullScans, 1, "an unchanged policy never rescans the inventory");

  state.paused = true; state.revision = 'b'.repeat(64);
  await advance(30_000);
  assert.equal(state.fullScans, 2);
  assert.equal(api.agents[0].eligible, false);
  assert.equal(api.agents[0].pausePolicy.state, 'paused');

  state.paused = false; state.revision = 'c'.repeat(64);
  await advance(30_000);
  assert.equal(state.fullScans, 3);
  assert.equal(api.agents[0].eligible, true);
  assert.equal(api.agents[0].modelOptions[0].id, 'old');

  await advance(10 * 60_000);
  assert.equal(state.fullScans, 3, "one policy change causes one inventory refresh");
  assert.equal(state.modelScans, 0);
});

test("a pause policy changed while the window is hidden applies after it is shown", async () => {
  const { api, state, document, advance } = await pausePolicyPanel();
  document.visibilityState = 'hidden';
  state.paused = true; state.revision = 'b'.repeat(64);
  await advance(10 * 60_000);
  assert.equal(state.polls, 0, "a hidden window does not poll");
  assert.equal(state.fullScans, 1);

  document.visibilityState = 'visible';
  await advance(30_000);
  assert.equal(state.fullScans, 2);
  assert.equal(api.agents[0].pausePolicy.state, 'paused');
});

test("a delayed preference enable cannot pass the renderer and host after disable", async t => {
  const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
  const { createAcpChildTaskHost } = await import("./host-child-task-service.mjs");
  const { createPlanApprovalStore } = await import("./host-plan-approval-store.mjs");
  const { createChildTaskStore } = await import("./child-task-store-v2.mjs");
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "approval-bridge-fence-"));
  const store = createPlanApprovalStore({ rootDir });
  const host = createAcpChildTaskHost({ rootDir, planApprovalStore: store, storeFactory: createChildTaskStore });
  t.after(async () => { await host.shutdown(); fs.rmSync(rootDir, { recursive: true, force: true }); });
  let late;
  const api = bridge(async (route, { params }) => {
    if (route === ROUTES.readPlanAutoApproval) return host.readPlanAutoApproval(params);
    if (route === ROUTES.setPlanAutoApproval) {
      late = () => host.setPlanAutoApproval(params);
      return { ok: false, error: "reply lost before delivery" };
    }
    if (route === ROUTES.disablePlanAutoApproval) return host.disablePlanAutoApproval(params);
    return { ok: false, error: "fixture route unavailable" };
  });
  const before = await api.readPlanAutoApproval({ conversationId: "task" });
  assert.equal(before.available, true);
  assert.match((await api.setPlanAutoApproval({ conversationId: "task", enabled: true, expectedRevision: before.revision, operationId: 'a'.repeat(32) })).error, /reply lost/);
  assert.equal((await api.disablePlanAutoApproval({ conversationId: "task", expectedRevision: before.revision })).disabled, true);
  assert.equal(late().ok, false, "the old set must be rejected after the disable");
  assert.equal((await api.readPlanAutoApproval({ conversationId: "task" })).enabled, false);
});

for (const success of [true, false]) test(`older full inventory preserves newer model ${success ? "success" : "failure"}`, async () => {
  const old = deferred();
  let requests = 0;
  const api = bridge(route => route === ROUTES.eligibleAgents
    ? (++requests === 1 ? Promise.resolve(inventory()) : old.promise)
    : Promise.resolve(success ? models() : { ok: false, error: "identity changed" }));
  await api.refreshEligibleAgents({ force: true });
  const pending = api.refreshEligibleAgents({ force: true });
  await api.refreshAgentModels({ kind: "claude-code" });
  old.resolve(inventory());
  await pending;
  assert.equal(api.agents[0].eligible, success);
  assert.equal(api.agents[0].modelOptions[0]?.id, success ? "new" : undefined);
  assert.equal(api.eligibleAgents.length, success ? 1 : 0);
});

for (const success of [true, false]) test(`full inventory waits for model refresh before inventory ${success ? "success" : "failure"}`, async () => {
  const old = deferred();
  let requests = 0;
  const api = bridge(route => route === ROUTES.refreshAgentModels ? old.promise :
    Promise.resolve(++requests === 1 ? inventory() : success ? inventory(row("latest")) :
      { ok: false, error: "new inventory failed" }));
  await api.refreshEligibleAgents({ force: true });
  const pending = api.refreshAgentModels({ kind: "claude-code" });
  const inventoryPending = api.refreshEligibleAgents({ force: true });
  await tick();
  assert.equal(requests, 1);
  old.resolve(models(row("stale")));
  assert.equal((await pending).refreshed, true);
  await inventoryPending;
  assert.equal(api.agents[0].modelOptions[0].id, success ? "latest" : "stale");
  assert.equal(api.unavailableReason, success ? null : "new inventory failed");
});

test("model-only success cannot clear an inventory timeout or advance its timestamp", async () => {
  const pending = deferred();
  let requests = 0;
  const api = bridge(route => route === ROUTES.refreshAgentModels ? Promise.resolve(models()) :
    ++requests === 1 ? Promise.resolve(inventory()) : pending.promise, 10);
  await api.refreshEligibleAgents({ force: true });
  const observed = api.agentInventoryObservedAtMs;
  await api.refreshEligibleAgents({ force: true });
  await api.refreshAgentModels({ kind: "claude-code" });
  assert.match(api.unavailableReason, /request still running/);
  assert.equal(api.agentInventoryObservedAtMs, observed);
  await api.refreshEligibleAgents({ force: true });
  assert.equal(requests, 2);
  pending.resolve(inventory());
  await tick();
  assert.equal(api.unavailableReason, null);
  assert.ok(api.agentInventoryObservedAtMs > observed);
  assert.equal(api.agents[0].modelOptions[0].id, "new");
});

test("model refresh remains single-flight and a failed current check revokes old options", async () => {
  const pending = deferred();
  let calls = 0;
  const api = bridge(route => {
    if (route === ROUTES.eligibleAgents) return Promise.resolve(inventory());
    calls++;
    return pending.promise;
  });
  await api.refreshEligibleAgents({ force: true });
  const first = api.refreshAgentModels({ kind: "claude-code" });
  assert.equal(api.refreshAgentModels({ kind: "claude-code" }), first);
  await tick();
  assert.equal(calls, 1);
  pending.resolve({ ok: false, error: "confinement changed" });
  await first;
  assert.equal(api.eligibleAgents.length, 0);
  assert.equal(api.agents[0].modelOptions.length, 0);
  assert.equal(api.agents[0].reason, "confinement changed");
});





test("transient OpenCode discovery failure preserves exact cached choices", async () => {
  const agent = { ...row("opencode-go/deepseek-v4.1-flash"), kind: "opencode", label: "OpenCode",
    capabilities: { readOnly: true } };
  const api = bridge(route => Promise.resolve(route === ROUTES.eligibleAgents ? inventory(agent) :
    { ok: false, error: "metadata refresh timed out" }));
  await api.refreshEligibleAgents({ force: true });
  const before = JSON.stringify(api.agents[0]);
  const result = await api.refreshAgentModels({ kind: "opencode" });
  assert.equal(result.cached, true);
  assert.equal(JSON.stringify(api.agents[0]), before);
  assert.equal(api.eligibleAgents.length, 1);
});

test("an unclassified discovery failure revokes the catalog instead of serving it stale", async () => {
  const agent = { ...row("opencode-go/deepseek-v4.1-flash"), kind: "opencode", label: "OpenCode",
    capabilities: { readOnly: true } };
  const api = bridge(route => Promise.resolve(route === ROUTES.eligibleAgents ? inventory(agent) :
    { ok: false, error: "unexpected catalog shape from discovery" }));
  await api.refreshEligibleAgents({ force: true });
  const result = await api.refreshAgentModels({ kind: "opencode" });
  assert.equal(result.cached, undefined);
  assert.equal(api.agents[0].eligible, false);
  assert.equal(api.agents[0].modelOptions.length, 0);
  assert.equal(api.eligibleAgents.length, 0);
});

test("a timeout without an admitted cache cannot create eligible choices", async () => {
  const agent = { ...row(), eligible: false, status: "model-discovery-required", modelOptions: [] };
  const api = bridge(route => Promise.resolve(route === ROUTES.eligibleAgents ? inventory(agent) :
    { ok: false, error: "metadata refresh timed out" }));
  await api.refreshEligibleAgents({ force: true });
  assert.match((await api.refreshAgentModels({ kind: "claude-code" })).error, /timed out/);
  assert.equal(api.eligibleAgents.length, 0);
  assert.equal(api.agents[0].modelOptions.length, 0);
});

test("a verified tool-network policy flag survives renderer normalization", async () => {
  const agent = { ...row(), eligible: false, status: "model-discovery-required", modelOptions: [],
    capabilities: { readOnly: true, isolatedWorktree: true, toolNetworkIsolation: true, toolNetworkPolicyPending: true } };
  const api = bridge(route => Promise.resolve(route === ROUTES.eligibleAgents ? inventory(agent) :
    { ok: false, error: "metadata refresh timed out" }));
  await api.refreshEligibleAgents({ force: true });
  assert.equal(api.agents[0].capabilities.toolNetworkIsolation, true);
  assert.equal(api.agents[0].capabilities.toolNetworkPolicyPending, true);
  assert.equal(api.eligibleAgents.length, 0);
});

test("Pi discovery failure keeps its existing unavailable display policy", async () => {
  const agent = { ...row(), kind: "pi", label: "Pi" };
  const api = bridge(route => Promise.resolve(route === ROUTES.eligibleAgents ? inventory(agent) :
    { ok: false, error: "metadata refresh timed out" }));
  await api.refreshEligibleAgents({ force: true });
  assert.match((await api.refreshAgentModels({ kind: "pi" })).error, /timed out/);
  assert.equal(api.eligibleAgents.length, 0);
  assert.equal(api.agents[0].status, "readiness-check-timed-out");
  assert.equal(api.agents[0].modelOptions.length, 1);
});

test("a runtime failure mentioning a timeout cannot retain cached eligibility", async () => {
  const api = bridge(route => Promise.resolve(route === ROUTES.eligibleAgents ? inventory() :
    { ok: false, error: "confinement changed after a network timeout" }));
  await api.refreshEligibleAgents({ force: true });
  assert.match((await api.refreshAgentModels({ kind: "claude-code" })).error, /confinement changed/);
  assert.equal(api.eligibleAgents.length, 0);
  assert.equal(api.agents[0].modelOptions.length, 0);
});

test('an exact OpenCode refresh does not wait for an unrelated full refresh', async () => {
  const pending = deferred();
  const option = Object.assign(row(), { kind: 'opencode' });
  let calls = 0;
  const api = bridge((route) => {
    if (route === ROUTES.eligibleAgents) return Promise.resolve(inventory(option));
    if (route === ROUTES.refreshAgentModels) {
      calls += 1;
      return calls === 1 ? pending.promise : Promise.resolve(models(option));
    }
    return Promise.resolve(inventory(option));
  });
  await api.refreshEligibleAgents();
  const full = api.refreshAgentModels({ kind: 'opencode' });
  const exact = api.refreshAgentModels({ kind: 'opencode', automatic: true, modelIds: ['fixture/selected'] });
  await new Promise(resolve => setImmediate(resolve));
  const dispatchedBeforeFullSettled = calls === 2;
  pending.resolve(models(option));
  await Promise.all([full, exact]);
  assert.equal(dispatchedBeforeFullSettled, true);
});

test('an exact automatic OpenCode refresh is not suppressed by an unrelated cached catalog', async () => {
  const option = Object.assign(row(), { kind: 'opencode' });
  let calls = 0;
  const api = bridge((route) => {
    if (route === ROUTES.eligibleAgents) return Promise.resolve(inventory(option));
    if (route === ROUTES.refreshAgentModels) {
      calls += 1;
      return Promise.resolve(models(option));
    }
    return Promise.resolve(inventory(option));
  });
  await api.refreshEligibleAgents();
  await api.refreshAgentModels({ kind: 'opencode', automatic: true, modelIds: ['fixture/selected'] });
  assert.equal(calls, 1);
});

test('background OpenCode refresh does not supersede an exact refresh in progress', async () => {
  const pending = deferred();
  const option = Object.assign(row(), { kind: 'opencode' });
  const api = bridge((route) => route === ROUTES.eligibleAgents
    ? Promise.resolve(inventory(option)) : pending.promise);
  await api.refreshEligibleAgents();
  const exact = api.refreshAgentModels({ kind: 'opencode', modelIds: ['fixture/selected'] });
  const background = api.refreshAgentModels({ kind: 'opencode', automatic: true });
  assert.equal(background, exact);
  pending.resolve(models(option));
  await exact;
});

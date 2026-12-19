import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { createAcpChildTaskHost } from "./host-child-task-service.mjs";

test("a progressive candidate stays ineligible until a verified adapter is registered", async () => {
  const candidate = { kind: "progressive", label: "Progressive", eligible: false,
    status: "startup-pending", reason: "Checking the retained runtime" };
  const service = createAcpChildTaskHost({ rootDir: "/unused-progressive-inventory-state",
    storeFactory: () => Object.fromEntries(["create", "appendMessage", "setBinding", "setStatus",
      "setProgress", "read", "list"].map(name => [name, async () => ({})])), agentCandidates: [candidate] });
  let inventory = await service.eligibleAgents();
  assert.equal(inventory.json.agents[0].status, "startup-pending");
  assert.deepEqual(inventory.json.eligibleAgents, []);
  assert.throws(() => service.updateAgentCandidate({ ...candidate, eligible: true }), /cannot claim ACP eligibility/);
  assert.throws(() => service.updateAgentCandidate({ ...candidate, kind: "unknown" }), /not registered/);
  service.updateAgentCandidate({ ...candidate, status: "not-ready", reason: "Runtime check failed" });
  inventory = await service.eligibleAgents();
  assert.equal(inventory.json.agents[0].reason, "Runtime check failed");
  assert.deepEqual(inventory.json.eligibleAgents, []);
  service.registerAgentAdapter({ kind: candidate.kind, label: candidate.label, role: { roleId: "test-readonly" },
    readinessCheck: async () => ({ eligible: true, status: "ready", installedVersion: "1", installedCliVersion: "1",
      runtimeIdentityVerified: true, confinementVerified: true, runtimeRevision: "a".repeat(64),
      modelOptions: [{ id: "model", label: "Model", effortOptions: [{ id: "high", label: "High" }] }],
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
    discoverModelOptions: async () => ({ refreshed: false }), resolveTarget: async () => ({ target: "/workspace" }),
    createSession: async () => { throw Error("unexpected provider start"); },
    sendMessage: async () => { throw Error("unexpected provider send"); },
    cancel: async () => ({ cancelled: false }), shutdown: async () => ({ confirmedEmpty: true }) });
  inventory = await service.eligibleAgents();
  assert.deepEqual(inventory.json.eligibleAgents.map(agent => agent.kind), ["progressive"]);
  assert.equal(inventory.json.agents[0].status, "ready");
  assert.equal(inventory.json.agents[0].capabilities.isolatedWorktree, false,
    'an omitted adapter worktree role is normalized to unavailable');
});

test("ACP inventory retains a broad advertised catalog and experimental labels", async () => {
  const service = createAcpChildTaskHost({ rootDir: "/unused-model-inventory-state",
    storeFactory: () => Object.fromEntries([
      "create", "appendMessage", "setBinding", "setStatus", "setProgress", "read", "list",
    ].map((name) => [name, async () => ({})])) });
  const modelOptions = Array.from({ length: 128 }, (_, index) => ({
    id: `provider/model-${index}`, label: `Model ${index}`,
    verificationStatus: "experimental",
    effortOptions: [{ id: "default", label: "Provider default" }],
  }));
  service.registerAgentAdapter({ kind: "test-agent", label: "Test agent",
    role: { roleId: "test-readonly" },
    readinessCheck: async () => ({ eligible: true, status: "ready",
      expectedVersion: "1", installedVersion: "1", expectedCliVersion: "1", installedCliVersion: "1",
      runtimeIdentityVerified: true, confinementVerified: true,
      runtimeRevision: "a".repeat(64), modelOptions,
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => ({ target: "/workspace" }),
    createSession: async () => { throw new Error("unexpected provider start"); },
    sendMessage: async () => { throw new Error("unexpected provider send"); },
    cancel: async () => ({ cancelled: false }),
    shutdown: async () => ({ confirmedEmpty: true }),
  });
  const inventory = await service.eligibleAgents();
  assert.equal(inventory.ok, true);
  assert.equal(inventory.json.agents[0].eligible, true);
  assert.equal(inventory.json.agents[0].modelOptions.length, 128);
  assert.equal(inventory.json.agents[0].modelOptions[127].verificationStatus, "experimental");
});

test("Grok inventory accepts its merged CLI discovery without admitting another agent's source", async () => {
  const service = createAcpChildTaskHost({ rootDir: "/unused-grok-model-inventory-state",
    storeFactory: () => Object.fromEntries([
      "create", "appendMessage", "setBinding", "setStatus", "setProgress", "read", "list",
    ].map((name) => [name, async () => ({})])) });
  for (const kind of ["grok-build", "other-agent"]) {
    const discoveredModels = [{ id: "grok-4.7", label: "Grok 4.7",
      verificationStatus: "live-verified",
      effortOptions: [{ id: "xhigh", label: "Extra high",
        verificationStatus: "live-verified" }] }];
    const adapterRevision = createHash("sha256").update(JSON.stringify(discoveredModels)).digest("hex");
    service.registerAgentAdapter({ kind, label: kind,
      role: { roleId: "test-readonly" },
      readinessCheck: async () => ({ eligible: true, status: "ready",
        installedVersion: "1", installedCliVersion: "1",
        runtimeIdentityVerified: true, confinementVerified: true,
        runtimeRevision: "a".repeat(64),
        modelOptions: discoveredModels, catalogRevision: adapterRevision,
        modelDiscovery: { source: "grok-initialize-model-state+current-cli-list",
          observedAt: new Date().toISOString() } }),
      discoverModelOptions: async () => ({ refreshed: false }),
      resolveTarget: async () => ({ target: "/workspace" }),
      createSession: async () => { throw new Error("unexpected provider start"); },
      sendMessage: async () => { throw new Error("unexpected provider send"); },
      cancel: async () => ({ cancelled: false }),
      shutdown: async () => ({ confirmedEmpty: true }),
    });
  }
  const inventory = await service.eligibleAgents();
  assert.deepEqual(inventory.json.eligibleAgents.map((agent) => agent.kind), ["grok-build"]);
  assert.equal(inventory.json.agents[0].modelOptions[0].id, "grok-4.7");
  assert.equal(inventory.json.agents[0].catalogRevision,
    createHash("sha256").update(JSON.stringify([{
      id: "grok-4.7", label: "Grok 4.7",
      verificationStatus: "live-verified",
      effortOptions: [{ id: "xhigh", label: "Extra high",
        verificationStatus: "live-verified" }],
    }])).digest("hex"));
  assert.match(inventory.json.agents[1].reason, /model discovery source/);
});



test("the AGY host catalog is accepted only from the AGY adapter", async () => {
  const service = createAcpChildTaskHost({ rootDir: "/unused-agy-model-inventory-state",
    storeFactory: () => Object.fromEntries([
      "create", "appendMessage", "setBinding", "setStatus", "setProgress", "read", "list",
    ].map(name => [name, async () => ({})])) });
  const modelOptions = [{ id: "gemini-4-neon", label: "Gemini 4 Neon",
    effortOptions: [{ id: "xhigh", label: "XHigh" }] }];
  const catalogRevision = createHash("sha256").update(JSON.stringify(modelOptions)).digest("hex");
  for (const kind of ["agy", "other-agent"]) {
    service.registerAgentAdapter({ kind, label: kind, role: { roleId: "test-readonly" },
      readinessCheck: async () => ({ eligible: true, status: "ready", installedVersion: "1",
        runtimeIdentityVerified: true, confinementVerified: true, runtimeRevision: "a".repeat(64),
        modelOptions, catalogRevision,
        modelDiscovery: { source: "agy-host-models", observedAt: new Date().toISOString() } }),
      discoverModelOptions: async () => ({ refreshed: true }),
      resolveTarget: async () => ({ target: "/workspace" }),
      createSession: async () => { throw new Error("unexpected provider start"); },
      sendMessage: async () => { throw new Error("unexpected provider send"); },
      cancel: async () => ({ cancelled: false }),
      shutdown: async () => ({ confirmedEmpty: true }),
    });
  }
  const inventory = await service.eligibleAgents();
  assert.deepEqual(inventory.json.eligibleAgents.map(agent => agent.kind), ["agy"]);
  const refresh = await service.refreshAgentModels({ kind: "agy" });
  assert.equal(refresh.ok, true);
  assert.equal(refresh.json.modelOptions[0].id, "gemini-4-neon");
});

test("Grok inventory rejects a claimed catalog revision that does not match its source", async () => {
  const service = createAcpChildTaskHost({ rootDir: "/unused-grok-revision-state",
    storeFactory: () => Object.fromEntries([
      "create", "appendMessage", "setBinding", "setStatus", "setProgress", "read", "list",
    ].map((name) => [name, async () => ({})])) });
  service.registerAgentAdapter({ kind: "grok-build", label: "Grok Build",
    role: { roleId: "test-readonly" },
    readinessCheck: async () => ({ eligible: true, status: "ready",
      installedVersion: "1", installedCliVersion: "1",
      runtimeIdentityVerified: true, confinementVerified: true,
      runtimeRevision: "a".repeat(64), catalogRevision: "b".repeat(64),
      modelOptions: [{ id: "grok-4.7", label: "Grok 4.7",
        effortOptions: [{ id: "xhigh", label: "Extra high" }] }],
      modelDiscovery: { source: "grok-initialize-model-state",
        observedAt: new Date().toISOString() } }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => ({ target: "/workspace" }),
    createSession: async () => { throw new Error("unexpected provider start"); },
    sendMessage: async () => { throw new Error("unexpected provider send"); },
    cancel: async () => ({ cancelled: false }),
    shutdown: async () => ({ confirmedEmpty: true }),
  });
  const inventory = await service.eligibleAgents();
  assert.equal(inventory.json.agents[0].eligible, false);
  assert.match(inventory.json.agents[0].reason, /catalog revision/);
});

test("ACP inventory names runtime checks an adapter report failed", async () => {
  // Regression: the installed 2026-09-17 OpenCode row said only "not
  // verified" while its aggregate adapter called itself admitted.
  const service = createAcpChildTaskHost({ rootDir: "/unused-readiness-gap-state",
    storeFactory: () => Object.fromEntries([
      "create", "appendMessage", "setBinding", "setStatus", "setProgress", "read", "list",
    ].map((name) => [name, async () => ({})])) });
  service.registerAgentAdapter({ kind: "opencode", label: "OpenCode",
    role: { roleId: "test-readonly" },
    readinessCheck: async () => ({ eligible: true, status: "ready", reason: null,
      expectedVersion: "1.0.0", installedVersion: "1.0.0",
      expectedCliVersion: "2.0.12", installedCliVersion: "2.0.12",
      runtimeIdentityVerified: false, confinementVerified: false,
      runtimeRevision: "c".repeat(64),
      modelOptions: [{ id: "deepseek/deepseek-flash", label: "deepseek/deepseek-flash",
        effortOptions: [{ id: "default", label: "Provider default" }] }],
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => ({ target: "/workspace" }),
    createSession: async () => { throw new Error("unexpected provider start"); },
    sendMessage: async () => { throw new Error("unexpected provider send"); },
    cancel: async () => ({ cancelled: false }),
    shutdown: async () => ({ confirmedEmpty: true }),
  });
  const inventory = await service.eligibleAgents();
  const row = inventory.json.agents[0];
  assert.equal(row.eligible, false);
  assert.equal(row.status, "ready");
  assert.match(row.reason, /^OpenCode reported ready but host validation failed: /);
  assert.match(row.reason, /runtime identity unverified; confinement unverified/);
  assert.doesNotMatch(row.reason, /model inventory|discovery/);
  assert.deepEqual(inventory.json.eligibleAgents, []);
});

test("ACP inventory accepts runtime-verified adapter and CLI updates without hiding model choices", async () => {
  const service = createAcpChildTaskHost({ rootDir: "/unused-cli-update-state",
    storeFactory: () => Object.fromEntries([
      "create", "appendMessage", "setBinding", "setStatus", "setProgress", "read", "list",
    ].map((name) => [name, async () => ({})])) });
  service.registerAgentAdapter({ kind: "claude-code", label: "Claude Code",
    role: { roleId: "test-readonly" },
    readinessCheck: async () => ({ eligible: true, status: "ready",
      expectedVersion: "0.78.0", installedVersion: "0.79.0",
      expectedCliVersion: "2.1.273", installedCliVersion: "2.1.274",
      runtimeIdentityVerified: true, confinementVerified: true,
      runtimeRevision: "a".repeat(64),
      modelOptions: [{ id: "sonnet", label: "Sonnet 5",
        effortOptions: [{ id: "high", label: "High" }] }],
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => ({ target: "/workspace" }),
    createSession: async () => { throw new Error("unexpected provider start"); },
    sendMessage: async () => { throw new Error("unexpected provider send"); },
    cancel: async () => ({ cancelled: false }),
    shutdown: async () => ({ confirmedEmpty: true }),
  });
  const inventory = await service.eligibleAgents();
  assert.equal(inventory.ok, true);
  const claude = inventory.json.agents[0];
  assert.equal(claude.eligible, true);
  assert.equal(claude.modelOptions[0].id, "sonnet");
  assert.equal(claude.components.adapter.expectedVersion, "0.78.0");
  assert.equal(claude.components.adapter.installedVersion, "0.79.0");
  assert.equal(claude.components.cli.expectedVersion, "2.1.273");
  assert.equal(claude.components.cli.installedVersion, "2.1.274");
});

test("Pi informational provider status cannot create a callable route", async () => {
  const service = createAcpChildTaskHost({ rootDir: "/unused-pi-provider-state",
    storeFactory: () => Object.fromEntries([
      "create", "appendMessage", "setBinding", "setStatus", "setProgress", "read", "list",
    ].map((name) => [name, async () => ({})])) });
  service.registerAgentAdapter({ kind: "pi", label: "Pi",
    role: { roleId: "test-readonly" },
    readinessCheck: async () => ({ eligible: true, status: "ready",
      expectedVersion: "0.0.34", installedVersion: "0.0.34",
      expectedCliVersion: "1.0.4", installedCliVersion: "1.0.4",
      runtimeIdentityVerified: true, confinementVerified: true,
      runtimeRevision: "b".repeat(64),
      modelOptions: [{ id: "xai/grok-4.7", label: "Grok 4.7",
        effortOptions: [{ id: "xhigh", label: "Xhigh" }] }],
      availableProviderCatalog: [
        { id: "deepseek", label: "DeepSeek", eligible: false, reason: "No confined route" },
        { id: "new.provider", label: "New provider", eligible: false,
          reason: "No confined route" },
      ],
      configuredProviderIds: ["xai", "deepseek", "new.provider"],
      routeGaps: [
        { providerId: "xiaomi-token-plan-sgp", modelId: "xiaomi-token-plan-sgp/mimo-v2.6-pro",
          reason: "synthetic stale xiaomi record" },
        { providerId: "openrouter", modelId: "openrouter/deepseek/deepseek-v4.1-flash",
          reason: "retired provider gaps must not display" },
        { providerId: "new.provider", modelId: "new.provider/current-model",
          reason: "Configured provider has no route" },
      ],
      routeStates: [{ providerId: "new.provider", state: "pending", eligible: false,
        writeState: "checking", timedOut: false, reason: "Checking" }],
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => ({ target: "/workspace" }),
    createSession: async () => { throw new Error("unexpected provider start"); },
    sendMessage: async () => { throw new Error("unexpected provider send"); },
    cancel: async () => ({ cancelled: false }),
    shutdown: async () => ({ confirmedEmpty: true }),
  });
  const inventory = await service.eligibleAgents();
  assert.equal(inventory.ok, true);
  assert.deepEqual(inventory.json.agents[0].availableProviderCatalog.map((entry) =>
    ({ id: entry.id, eligible: entry.eligible })), [
    { id: "deepseek", eligible: false }, { id: "new.provider", eligible: false },
  ]);
  assert.deepEqual(inventory.json.agents[0].modelOptions.map((entry) => entry.id),
    ["xai/grok-4.7"]);
  assert.deepEqual(inventory.json.agents[0].routeGaps, [
    { providerId: "new.provider", modelId: "new.provider/current-model",
      reason: "Configured provider has no route" },
  ]);
  assert.deepEqual(inventory.json.agents[0].routeStates.map(entry => entry.providerId), ["new.provider"]);
});

function inventoryService(options = {}) {
  return createAcpChildTaskHost({ rootDir: "/unused-credential-deadline-state",
    storeFactory: () => Object.fromEntries([
      "create", "appendMessage", "setBinding", "setStatus", "setProgress", "read", "list",
    ].map((name) => [name, async () => ({})])), ...options });
}

test("Pi pending inventory preserves provider and write readiness without implying failed auth", async () => {
  const service = inventoryService();
  service.registerAgentAdapter({ kind: "pi", label: "Pi",
    readOnlyRole: { roleId: "pi-test-read" }, worktreeRole: { roleId: "pi-test-write" },
    readinessCheck: async () => ({ eligible: false, status: "pending", reason: "Pi provider check is pending",
      writeState: "checking", timedOut: true,
      configuredProviderIds: ["kimi-coding"],
      routeStates: [{ providerId: "kimi-coding", state: "pending", eligible: false,
        timedOut: true, writeState: "checking", reason: "Pi provider check is pending" },
      { providerId: "untrusted", state: "ready", eligible: true, writeState: "available" }],
      routeGaps: [{ providerId: "kimi-coding", modelId: null, state: "pending", reason: "Pi provider check is pending" }] }),
    discoverModelOptions: async () => ({ refreshed: false }), resolveTarget: async () => ({ target: "/workspace" }),
    createSession: async () => { throw Error("unexpected session"); }, sendMessage: async () => ({}),
    cancel: async () => ({}), shutdown: async () => ({ confirmedEmpty: true }),
  });
  const row = (await service.eligibleAgents()).json.agents[0];
  assert.equal(row.status, "pending");
  assert.equal(row.writeState, "checking");
  assert.equal(row.timedOut, true);
  assert.equal(row.capabilities.readOnly, true);
  assert.deepEqual(row.routeStates.map(entry => [entry.providerId, entry.state]), [["kimi-coding", "pending"]]);
  assert.equal(row.routeGaps[0].state, "pending");
});

test("cached Pi inventory rechecks timed-out provider work until it settles", async () => {
  const service = inventoryService();
  let settled = false, checks = 0;
  service.registerAgentAdapter({ kind: "pi", label: "Pi",
    readOnlyRole: { roleId: "pi-test-read" }, worktreeRole: { roleId: "pi-test-write" },
    readinessCheck: async () => {
      checks++;
      const modelOptions = [{ id: "kimi-coding/k3.1-pro", label: "Kimi", effortOptions: [{ id: "high", label: "High" }] }];
      if (settled) modelOptions.push({ id: "minimax/MiniMax-M3.1", label: "MiniMax", effortOptions: [{ id: "high", label: "High" }] });
      return { eligible: true, status: "ready", writeState: "available",
        expectedVersion: "1", installedVersion: "1", expectedCliVersion: "1", installedCliVersion: "1",
        runtimeIdentityVerified: true, confinementVerified: true, runtimeRevision: "a".repeat(64), modelOptions,
        modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() },
        routeStates: [{ providerId: "minimax", state: settled ? "ready" : "pending",
          eligible: settled, timedOut: !settled, writeState: settled ? "available" : "checking" }] };
    },
    discoverModelOptions: async () => ({ refreshed: false }), resolveTarget: async () => ({ target: "/workspace" }),
    createSession: async () => { throw Error("unexpected session"); }, sendMessage: async () => ({}),
    cancel: async () => ({}), shutdown: async () => ({ confirmedEmpty: true }),
  });
  assert.equal((await service.eligibleAgents({ preferCached: true })).json.agents[0].modelOptions.length, 1);
  settled = true;
  assert.equal((await service.eligibleAgents({ kind: "pi", preferCached: true })).json.agents[0].modelOptions.length, 2);
  assert.equal(checks, 2, "the pending route must not be hidden behind the ready sibling's cache");
  await service.eligibleAgents({ kind: "pi", preferCached: true });
  assert.equal(checks, 2, "the settled catalog can use the normal cache");
});

test("Pi inventory keeps the private CLI pin distinct from its compatibility minimum", async () => {
  const service = inventoryService({ agentCandidates: [{ kind: "pi", label: "Pi", eligible: false,
    status: "not-ready", reason: "Checking Pi", components: { cli: { expectedVersion: "1.5.0", installedVersion: "1.5.0" } } }] });
  service.registerAgentAdapter({ kind: "pi", label: "Pi", readOnlyRole: { roleId: "pi-test-read" },
    readinessCheck: async () => ({ eligible: true, status: "ready", writeState: "available",
      expectedVersion: "1", installedVersion: "1", expectedCliVersion: "1.0.4", installedCliVersion: "1.5.0",
      runtimeIdentityVerified: true, confinementVerified: true, runtimeRevision: "a".repeat(64),
      modelOptions: [{ id: "kimi-coding/k3.1-pro", label: "Kimi", effortOptions: [{ id: "high", label: "High" }] }],
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
    discoverModelOptions: async () => ({ refreshed: false }), resolveTarget: async () => ({ target: "/workspace" }),
    createSession: async () => { throw Error("unexpected session"); }, sendMessage: async () => ({}),
    cancel: async () => ({}), shutdown: async () => ({ confirmedEmpty: true }),
  });
  const row = (await service.eligibleAgents()).json.agents[0];
  assert.equal(row.eligible, true);
  assert.equal(row.components.cli.expectedVersion, "1.5.0");
  assert.equal(row.components.cli.installedVersion, "1.5.0");
});

test("concurrent DeepSeek model refreshes share the in-flight discovery", async () => {
  const service = inventoryService();
  let discoverCalls = 0, finishDiscovery;
  const adapter = deadlineAdapter("deepseek");
  adapter.discoverModelOptions = () => {
    discoverCalls++;
    return new Promise(resolve => { finishDiscovery = () => resolve({ refreshed: true }); });
  };
  service.registerAgentAdapter(adapter);
  const first = service.refreshAgentModels({ kind: "deepseek" });
  const second = service.refreshAgentModels({ kind: "deepseek" });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(discoverCalls, 1, "overlapping refreshes must not start two runtime scans");
  finishDiscovery();
  const results = await Promise.all([first, second]);
  assert.ok(results.every(result => result.ok && result.json.refreshed));
  const later = service.refreshAgentModels({ kind: "deepseek" });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(discoverCalls, 2, "a later explicit refresh can start a new discovery");
  finishDiscovery();
  assert.equal((await later).ok, true);
});

test("a failed shared DeepSeek discovery stays failed and permits a later retry", async () => {
  const service = inventoryService();
  let discoverCalls = 0;
  const adapter = deadlineAdapter("deepseek");
  adapter.discoverModelOptions = async () => {
    discoverCalls++;
    if (discoverCalls === 1) throw Error("fixture discovery failed");
    return { refreshed: true };
  };
  service.registerAgentAdapter(adapter);
  const results = await Promise.all([
    service.refreshAgentModels({ kind: "deepseek" }), service.refreshAgentModels({ kind: "deepseek" }),
  ]);
  assert.equal(discoverCalls, 1);
  assert.ok(results.every(result => !result.ok && /fixture discovery failed/.test(result.error)));
  assert.equal((await service.refreshAgentModels({ kind: "deepseek" })).ok, true);
  assert.equal(discoverCalls, 2);
});

function deadlineAdapter(kind, { eligible = true } = {}) {
  return { kind, label: `Agent ${kind}`,
    role: { roleId: "test-readonly" },
    readinessCheck: async () => eligible
      ? { eligible: true, status: "ready", runtimeRevision: "a".repeat(64),
          expectedVersion: "1", installedVersion: "1", expectedCliVersion: "1", installedCliVersion: "1",
          runtimeIdentityVerified: true, confinementVerified: true,
          modelOptions: [{ id: "m", label: "M", effortOptions: [{ id: "high", label: "High" }] }],
          modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }
      : { eligible: false, status: "not-ready", reason: "login expired" },
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => ({ target: "/workspace" }),
    createSession: async () => { throw new Error("unexpected provider start"); },
    sendMessage: async () => { throw new Error("unexpected provider send"); },
    cancel: async () => ({ cancelled: false }),
    shutdown: async () => ({ confirmedEmpty: true }) };
}

test("Desktop inventory reports a failed startup probe without launching another check", async () => {
  const service = inventoryService({ desktopInventory: true });
  let discoveries = 0, readinessChecks = 0;
  service.registerAgentAdapter({ ...deadlineAdapter("fixture"), discoverModelOptions: async () => {
    discoveries++;
    return { refreshed: false, reason: "fixture discovery failed" };
  }, readinessCheck: async () => {
    readinessChecks++;
    return { eligible: false };
  } });
  const result = await service.refreshAgentModels({ kind: "fixture", startupCheck: true });
  assert.equal(result.ok, false);
  for (let i = 0; i < 3; i++) {
    const inventory = await service.eligibleAgents({ snapshotOnly: true });
    assert.equal(inventory.json.agents[0].status, "readiness-check-failed");
    assert.equal(inventory.json.agents[0].eligible, false);
  }
  assert.equal(discoveries, 1);
  assert.equal(readinessChecks, 0);
});

test("the inventory carries each route's credential deadline, admitted or not", async () => {
  const asked = [];
  const started = [];
  let releaseChecks;
  const checksReleased = new Promise((resolve) => { releaseChecks = resolve; });
  const service = inventoryService({
    readCredentialExpiry: async (kind) => {
      asked.push(kind);
      return { kind, file: `~/.${kind}/auth.json`, reauth: `${kind} login`,
        expiresAt: "2026-09-18T12:00:00.000Z", minutesLeft: 30, entries: [], reason: null };
    },
  });
  const ready = deadlineAdapter("ready");
  const stale = deadlineAdapter("stale", { eligible: false });
  for (const adapter of [ready, stale]) {
    const readinessCheck = adapter.readinessCheck;
    adapter.readinessCheck = async () => {
      started.push(adapter.kind);
      await checksReleased;
      return readinessCheck();
    };
    service.registerAgentAdapter(adapter);
  }
  const pendingInventory = service.eligibleAgents();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(started.sort(), ["ready", "stale"],
    "independent ACP readiness checks should begin concurrently");
  releaseChecks();
  const inventory = await pendingInventory;
  assert.equal(inventory.ok, true);
  const rows = new Map(inventory.json.agents.map((agent) => [agent.kind, agent]));
  assert.equal(rows.get("ready").credentialExpiry.minutesLeft, 30);
  // A route that is not admitted is exactly when the deadline matters most.
  assert.equal(rows.get("stale").credentialExpiry.reauth, "stale login");
  assert.deepEqual(asked.sort(), ["ready", "stale"]);
});

test("a failing deadline reader never changes admission", async () => {
  const service = inventoryService({
    readCredentialExpiry: async () => { throw new Error("credential store unreadable"); },
  });
  service.registerAgentAdapter(deadlineAdapter("ready"));
  const inventory = await service.eligibleAgents();
  assert.equal(inventory.ok, true);
  assert.equal(inventory.json.agents[0].eligible, true);
  assert.equal(inventory.json.agents[0].credentialExpiry, null);
  assert.deepEqual(inventory.json.eligibleAgents.map((agent) => agent.kind), ["ready"]);
});

test("a host with no deadline reader reports no deadline", async () => {
  const service = inventoryService();
  service.registerAgentAdapter(deadlineAdapter("ready"));
  const inventory = await service.eligibleAgents();
  assert.equal(inventory.json.agents[0].credentialExpiry, null);
});


test("model refresh bounds a hung post-discovery readiness check", async () => {
  const events = [];
  const service = inventoryService({ inventoryAdapterDeadlineMs: 100, diagnostics: event => events.push(event) });
  const adapter = deadlineAdapter("deepseek");
  adapter.discoverModelOptions = async () => ({ refreshed: true });
  let checks = 0;
  adapter.readinessCheck = () => { checks += 1; return new Promise(() => {}); };
  service.registerAgentAdapter(adapter);
  const result = await service.refreshAgentModels({ kind: "deepseek" });
  assert.equal(result.ok, false);
  assert.match(result.error, /readiness check did not finish/i);
  assert.equal(checks, 1);
  assert.ok(events.some(event => event.type === "grant-check" && event.phase === "model-refresh" &&
    event.stage === "readiness" && event.state === "started"));
  assert.ok(events.some(event => event.type === "grant-check" && event.phase === "model-refresh" &&
    event.stage === "readiness" && event.state === "settled" && event.durationMs >= 0));
});

test("model refresh does not reuse readiness started before a later discovery", async () => {
  const service = inventoryService({ inventoryAdapterDeadlineMs: 1000 });
  const adapter = deadlineAdapter("deepseek");
  adapter.discoverModelOptions = async () => ({ refreshed: true });
  const originalReadiness = adapter.readinessCheck.bind(adapter);
  let checks = 0;
  let releaseFirst;
  let firstStarted;
  const started = new Promise(resolve => { firstStarted = resolve; });
  adapter.readinessCheck = (...args) => {
    checks += 1;
    if (checks !== 1) return originalReadiness(...args);
    firstStarted();
    return new Promise(resolve => { releaseFirst = resolve; });
  };
  service.registerAgentAdapter(adapter);
  const first = service.refreshAgentModels({ kind: "deepseek" });
  const start = await Promise.race([started.then(() => true), first.then(() => false)]);
  assert.equal(start, true);
  const second = await service.refreshAgentModels({ kind: "deepseek" });
  assert.equal(second.ok, true);
  assert.equal(checks, 2);
  releaseFirst(await originalReadiness());
  await first;
});

test("model refresh caps hung post-discovery readiness checks", async () => {
  const service = inventoryService({ inventoryAdapterDeadlineMs: 100 });
  const adapter = deadlineAdapter("deepseek");
  adapter.discoverModelOptions = async () => ({ refreshed: true });
  let checks = 0;
  adapter.readinessCheck = () => { checks += 1; return new Promise(() => {}); };
  service.registerAgentAdapter(adapter);
  const first = await service.refreshAgentModels({ kind: "deepseek" });
  const second = await service.refreshAgentModels({ kind: "deepseek" });
  const third = await service.refreshAgentModels({ kind: "deepseek" });
  assert.equal(first.ok, false);
  assert.equal(second.ok, false);
  assert.equal(third.ok, false);
  assert.match(third.error, /readiness checks remain busy/i);
  assert.equal(checks, 2);
});

test("Claude limited discovery expires across inventory caches and rejects legacy unmarked fallback", async () => {
  const kind = "claude-code";
  const adapter = deadlineAdapter(kind);
  const proof = await adapter.readinessCheck();
  const models = ["default", "opus", "sonnet", "haiku", "claude-fable-5-1"]
    .map(id => ({ ...proof.modelOptions[0], id, label: id }));
  let checks = 0;
  let saved;
  const readinessCache = {
    read: async () => saved,
    save: async (_, entry) => {
      saved = structuredClone({ ...entry, readinessObservedAt: new Date().toISOString() });
      return true;
    },
  };
  function host() {
    const service = inventoryService({ readinessCache, desktopInventory: true });
    service.registerAgentAdapter({ ...adapter, inventoryRuntimeRevision: proof.runtimeRevision,
      readinessCheck: async () => {
        checks++;
        return checks === 1 ? { ...proof, modelOptions: models } :
          { eligible: false, status: "model-discovery-required", runtimeIdentityVerified: true,
            confinementVerified: true, runtimeRevision: proof.runtimeRevision };
      } });
    return async options => (await service.eligibleAgents(options)).json.agents[0];
  }
  const read = host();
  const first = await read();
  const until = Date.parse(proof.modelDiscovery.observedAt) + 5 * 60_000;
  assert.equal(first.modelDiscovery.limitedUntilMs, until);
  assert.equal((await read({ preferCached: true })).eligible, true);
  assert.equal((await host()()).eligible, true);
  assert.equal(checks, 1);
  delete saved.readiness.modelDiscovery.limitedUntilMs;
  assert.equal((await host()()).eligible, false);
  assert.equal(checks, 2);
  const originalNow = Date.now;
  try {
    Date.now = () => until;
    assert.equal((await read({ snapshotOnly: true })).status, "model-discovery-required");
    assert.equal((await read({ preferCached: true })).eligible, false);
    assert.equal(checks, 3);
  } finally { Date.now = originalNow; }
});

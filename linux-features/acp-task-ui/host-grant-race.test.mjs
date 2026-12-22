import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { createAcpChildTaskHost } from "./host-child-task-service.mjs";

const modelOptions = [{ id: "test-model", label: "Test model",
  effortOptions: [{ id: "low", label: "Low" }] }];
const config = { kind: "test-agent", modelId: "test-model", effortId: "low",
  catalogRevision: createHash("sha256").update(JSON.stringify(modelOptions)).digest("hex"),
  runtimeRevision: "a".repeat(64) };
const fixtureRoot = mkdtempSync(path.join(tmpdir(), "acp-grant-race-"));
test.after(() => rmSync(fixtureRoot, { recursive: true, force: true }));

function fixture({ readinessCheck, inventoryAdapterDeadlineMs, diagnostics, refreshTrustedHostRouteForModel } = {}) {
  let resolvedTargets = 0;
  let providerStarts = 0;
  let readinessChecks = 0;
  const rootDir = mkdtempSync(path.join(fixtureRoot, "case-"));
  const service = createAcpChildTaskHost({ rootDir, inventoryAdapterDeadlineMs, diagnostics,
    refreshTrustedHostRouteForModel,
    storeFactory: () => Object.fromEntries([
      "appendMessage", "setBinding", "setStatus", "setProgress", "read", "list",
    ].map((name) => [name, async () => ({})]).concat([
      ["create", async () => ({})],
    ])) });
  service.registerAgentAdapter({ kind: "test-agent", label: "Test agent",
    readOnlyRole: { admittedBy: "provider-free test", roleId: "test-readonly", evidence: "mock" },
    readinessCheck: async () => { readinessChecks += 1; return readinessCheck ? readinessCheck() : { eligible: true, status: "ready",
      expectedVersion: "1", installedVersion: "1", expectedCliVersion: "1", installedCliVersion: "1",
      runtimeIdentityVerified: true, confinementVerified: true,
      runtimeRevision: config.runtimeRevision, modelOptions,
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }; },
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => { resolvedTargets += 1; return { target: "/workspace" }; },
    createSession: async () => { providerStarts += 1; throw new Error("unexpected provider start"); },
    sendMessage: async () => { throw new Error("unexpected provider send"); },
    cancel: async () => ({ cancelled: false }),
    shutdown: async () => ({ confirmedEmpty: true }),
  });
  return { service, get resolvedTargets() { return resolvedTargets; },
    get providerStarts() { return providerStarts; },
    get readinessChecks() { return readinessChecks; } };
}

function selection(conversationId) {
  return { conversationId, agentKinds: ["test-agent"], agentConfigs: [config] };
}

function tool(threadId, turnId, callId) {
  return { conversationId: threadId, sourceThreadId: threadId, sourceTurnId: turnId,
    sourceHostId: "local", sourceCallId: callId, agentKind: "test-agent",
    message: "Read-only provider-free test", targetMode: "read-only" };
}

test("grant preparation refreshes an expired catalog once without changing the exact selection", async () => {
  const { service } = fixture();
  let fresh = false;
  let discoveries = 0;
  service.registerAgentAdapter({ kind: "stale-agent", label: "Stale agent",
    readOnlyRole: { admittedBy: "provider-free test", roleId: "test-readonly", evidence: "mock" },
    readinessCheck: async () => ({ eligible: fresh, status: fresh ? "ready" : "model-discovery-required",
      reason: fresh ? null : "catalog expired", expectedVersion: "1", installedVersion: "1",
      expectedCliVersion: "1", installedCliVersion: "1", runtimeIdentityVerified: true,
      confinementVerified: true, runtimeRevision: config.runtimeRevision,
      modelOptions: fresh ? modelOptions : [], modelDiscovery: fresh
        ? { source: "acp-session-config", observedAt: new Date().toISOString() } : null }),
    discoverModelOptions: async () => { discoveries += 1; fresh = true; return { refreshed: true }; },
    resolveTarget: async () => ({ target: "/workspace" }),
    createSession: async () => { throw new Error("unexpected provider start"); },
    sendMessage: async () => { throw new Error("unexpected provider send"); },
    cancel: async () => ({ cancelled: false }), shutdown: async () => ({ confirmedEmpty: true }),
  });
  const selected = { conversationId: "stale-thread", agentKinds: ["stale-agent"],
    agentConfigs: [{ ...config, kind: "stale-agent" }] };
  const prepared = await service.prepareGrant(selected);
  assert.equal(prepared.ok, true);
  assert.equal(prepared.json.agentConfigs[0].modelId, "test-model");
  assert.equal(prepared.json.agentConfigs[0].effortId, "low");
  assert.equal(discoveries, 1);
  assert.equal(service.abortGrant({ intentId: prepared.json.intentId }).ok, true);
});

test("grant preparation retains the exact host catalog when only the adapter discovery lease expires", async () => {
  const { service } = fixture();
  let adapterCatalogCurrent = true;
  let discoveries = 0;
  service.registerAgentAdapter({ kind: "cached-agent", label: "Cached agent",
    readOnlyRole: { admittedBy: "provider-free test", roleId: "test-readonly", evidence: "mock" },
    readinessCheck: async () => ({ eligible: adapterCatalogCurrent,
      status: adapterCatalogCurrent ? "ready" : "model-discovery-required",
      reason: adapterCatalogCurrent ? null : "adapter discovery lease expired",
      expectedVersion: "1", installedVersion: "1", expectedCliVersion: "1", installedCliVersion: "1",
      runtimeIdentityVerified: true, confinementVerified: true,
      runtimeRevision: config.runtimeRevision,
      modelOptions: adapterCatalogCurrent ? modelOptions : [], modelDiscovery: adapterCatalogCurrent
        ? { source: "acp-session-config", observedAt: new Date().toISOString() } : null }),
    discoverModelOptions: async () => { discoveries += 1; return { refreshed: false }; },
    resolveTarget: async () => ({ target: "/workspace" }),
    createSession: async () => { throw new Error("unexpected provider start"); },
    sendMessage: async () => { throw new Error("unexpected provider send"); },
    cancel: async () => ({ cancelled: false }), shutdown: async () => ({ confirmedEmpty: true }),
  });
  const inventory = await service.eligibleAgents();
  assert.equal(inventory.json.eligibleAgents.some((agent) => agent.kind === "cached-agent"), true);
  adapterCatalogCurrent = false;
  const prepared = await service.prepareGrant({ conversationId: "cached-thread",
    agentKinds: ["cached-agent"], agentConfigs: [{ ...config, kind: "cached-agent" }] });
  assert.equal(prepared.ok, true);
  assert.equal(discoveries, 0);
  assert.equal(service.abortGrant({ intentId: prepared.json.intentId }).ok, true);
});

test("a warm Vibe selection does not block Send on another discovery", async () => {
  const { service } = fixture();
  let ready = true, discoveries = 0;
  service.registerAgentAdapter({ kind: "vibe", label: "Vibe",
    readOnlyRole: { admittedBy: "provider-free test", roleId: "vibe-readonly", evidence: "mock" },
    readinessCheck: async () => ({ eligible: ready, status: ready ? "ready" : "model-discovery-required",
      expectedVersion: "1", installedVersion: "1", expectedCliVersion: "1", installedCliVersion: "1",
      runtimeIdentityVerified: true, confinementVerified: true,
      runtimeRevision: config.runtimeRevision, catalogRevision: config.catalogRevision,
      modelOptions: ready ? modelOptions : [], modelDiscovery: ready
        ? { source: "acp-session-config", observedAt: new Date().toISOString() } : null }),
    discoverModelOptions: async () => { discoveries++; return { refreshed: false }; },
    resolveTarget: async () => ({ target: "/workspace" }),
    createSession: async () => { throw new Error("unexpected provider start"); },
    sendMessage: async () => { throw new Error("unexpected provider send"); },
    cancel: async () => ({ cancelled: false }), shutdown: async () => ({ confirmedEmpty: true }),
  });
  assert.equal((await service.eligibleAgents()).json.eligibleAgents.some(agent => agent.kind === "vibe"), true);
  ready = false;
  const prepared = await service.prepareGrant({ conversationId: "vibe-warm-thread",
    agentKinds: ["vibe"], agentConfigs: [{ ...config, kind: "vibe" }] });
  assert.equal(prepared.ok, true, prepared.error);
  assert.equal(discoveries, 0);
  assert.equal(service.abortGrant({ intentId: prepared.json.intentId }).ok, true);
});

test("a warm read-only inventory makes prepare and commit fast while dispatch rechecks runtime readiness", async () => {
  const state = fixture();
  const { service } = state;
  assert.equal((await service.eligibleAgents()).ok, true);
  assert.equal(state.readinessChecks, 1);
  const selected = selection("warm-thread");
  const prepared = await service.prepareGrant(selected);
  assert.equal(prepared.ok, true);
  assert.equal((await service.grantCommit({ ...selected, threadId: "warm-thread",
    turnId: "warm-turn", intentId: prepared.json.intentId })).ok, true);
  assert.equal(state.readinessChecks, 1, "prepare and commit reuse the five-hour host snapshot");
  assert.match((await service.codexSend(tool("warm-thread", "warm-turn", "warm-call"))).error,
    /stable child ID/);
  assert.equal(state.readinessChecks, 2, "a provider call checks the current runtime again");
  assert.equal(state.providerStarts, 0);
});

test("a host snapshot stays warm for five hours and expires at its boundary", async () => {
  const originalNow = Date.now;
  let now = originalNow();
  Date.now = () => now;
  try {
    const state = fixture();
    const { service } = state;
    await service.eligibleAgents();
    assert.equal(state.readinessChecks, 1);
    now += 5 * 60 * 60_000 - 1;
    const warm = await service.prepareGrant(selection("still-warm-thread"));
    assert.equal(warm.ok, true);
    assert.equal(state.readinessChecks, 1);
    service.abortGrant({ intentId: warm.json.intentId });
    now += 1;
    const prepared = await service.prepareGrant(selection("expired-warm-thread"));
    assert.equal(prepared.ok, true);
    assert.equal(state.readinessChecks, 2, "the host checks admission after its warm lease ends");
    service.abortGrant({ intentId: prepared.json.intentId });
  } finally { Date.now = originalNow; }
});







test("timed-out readiness bounds replacement checks and rejects late success", async () => {
  const pending = [];
  const admitted = { eligible: true, status: "ready", expectedVersion: "1", installedVersion: "1",
    expectedCliVersion: "1", installedCliVersion: "1", runtimeIdentityVerified: true,
    confinementVerified: true, runtimeRevision: config.runtimeRevision, modelOptions,
    modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } };
  const state = fixture({ inventoryAdapterDeadlineMs: 100, readinessCheck: () => {
    if (pending.length < 2) return new Promise((resolve) => { pending.push(resolve); });
    return { ...admitted, eligible: false, status: "not-ready", reason: "runtime readiness revoked" };
  } });
  const inventory = await state.service.eligibleAgents();
  assert.equal(inventory.json.agents.find((agent) => agent.kind === "test-agent").status,
    "readiness-check-timed-out");
  const preparedWhilePending = await state.service.prepareGrant(selection("timeout-thread"));
  assert.match(preparedWhilePending.error, /not an eligible ACP agent/);
  assert.equal(state.readinessChecks, 2, "one replacement may run after the first check times out");
  const preparedAtCap = await state.service.prepareGrant(selection("timeout-thread"));
  assert.match(preparedAtCap.error, /not an eligible ACP agent/);
  assert.equal(state.readinessChecks, 2, "two hung checks prevent another replacement");
  pending[0](admitted);
  pending[1]({ ...admitted, eligible: false, status: "not-ready", reason: "runtime readiness revoked" });
  await new Promise((resolve) => setImmediate(resolve));
  const preparedAfterLateReply = await state.service.prepareGrant(selection("timeout-thread"));
  assert.match(preparedAfterLateReply.error, /runtime readiness revoked/);
  assert.equal(state.readinessChecks, 3, "a late success did not restore the warm snapshot");
});

test("overlapping sends and inventory each retain their own readiness result", async () => {
  const admitted = { eligible: true, status: "ready", expectedVersion: "1", installedVersion: "1",
    expectedCliVersion: "1", installedCliVersion: "1", runtimeIdentityVerified: true,
    confinementVerified: true, runtimeRevision: config.runtimeRevision, modelOptions,
    modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } };
  let overlap = false;
  const completions = [];
  const { service } = fixture({ readinessCheck: () => overlap
    ? new Promise((resolve) => completions.push(resolve)) : admitted });
  const selected = selection("overlap-thread");
  const prepared = await service.prepareGrant(selected);
  assert.equal(prepared.ok, true);
  assert.equal((await service.grantCommit({ ...selected, threadId: "overlap-thread",
    turnId: "overlap-turn", intentId: prepared.json.intentId })).ok, true);
  overlap = true;
  const first = service.codexSend(tool("overlap-thread", "overlap-turn", "first-call"));
  const second = service.codexSend(tool("overlap-thread", "overlap-turn", "second-call"));
  const inventory = service.eligibleAgents();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(completions.length, 3);
  completions[2](admitted);
  completions[1](admitted);
  completions[0](admitted);
  const [firstResult, secondResult, inventoryResult] = await Promise.all([first, second, inventory]);
  assert.match(firstResult.error, /stable child ID/);
  assert.match(secondResult.error, /stable child ID/);
  assert.equal(inventoryResult.json.eligibleAgents.some((agent) => agent.kind === "test-agent"), true);
});

test("a hung readiness check gets one bounded replacement without accumulating more", async () => {
  const state = fixture({ inventoryAdapterDeadlineMs: 100,
    readinessCheck: () => new Promise(() => {}) });
  assert.equal((await state.service.eligibleAgents()).json.agents[0].status,
    "readiness-check-timed-out");
  assert.equal(state.readinessChecks, 1);
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal((await state.service.eligibleAgents()).json.agents[0].status,
    "readiness-check-timed-out");
  assert.equal(state.readinessChecks, 2, "one replacement starts after the cooldown");
  await new Promise((resolve) => setTimeout(resolve, 220));
  assert.equal((await state.service.eligibleAgents()).json.agents[0].status,
    "readiness-check-timed-out");
  assert.equal(state.readinessChecks, 2, "two hung checks cap further retries");
});

test("grant preparation refuses a refreshed catalog that dropped the owner's model", async () => {
  const { service } = fixture();
  let fresh = false;
  let discoveries = 0;
  const changedOptions = [{ id: "other-model", label: "Other model",
    effortOptions: [{ id: "low", label: "Low" }] }];
  service.registerAgentAdapter({ kind: "changed-agent", label: "Changed agent",
    readOnlyRole: { admittedBy: "provider-free test", roleId: "test-readonly", evidence: "mock" },
    readinessCheck: async () => ({ eligible: fresh, status: fresh ? "ready" : "model-discovery-required",
      reason: fresh ? null : "catalog expired", expectedVersion: "1", installedVersion: "1",
      expectedCliVersion: "1", installedCliVersion: "1", runtimeIdentityVerified: true,
      confinementVerified: true, runtimeRevision: config.runtimeRevision,
      modelOptions: fresh ? changedOptions : [], modelDiscovery: fresh
        ? { source: "acp-session-config", observedAt: new Date().toISOString() } : null }),
    discoverModelOptions: async () => { discoveries += 1; fresh = true; return { refreshed: true }; },
    resolveTarget: async () => ({ target: "/workspace" }),
    createSession: async () => { throw new Error("unexpected provider start"); },
    sendMessage: async () => { throw new Error("unexpected provider send"); },
    cancel: async () => ({ cancelled: false }), shutdown: async () => ({ confirmedEmpty: true }),
  });
  const selected = { conversationId: "changed-thread", agentKinds: ["changed-agent"],
    agentConfigs: [{ ...config, kind: "changed-agent" }] };
  const prepared = await service.prepareGrant(selected);
  assert.match(prepared.error, /does not offer the selected model and effort/);
  assert.equal(discoveries, 1);
});

test("a fast Codex tool call waits for the exact pre-submit selection commit", async () => {
  const fixtureValue = fixture();
  const { service } = fixtureValue;
  const prepared = await service.prepareGrant(selection("thread-a"));
  assert.equal(prepared.ok, true);
  let settled = false;
  const send = service.codexSend(tool("thread-a", "turn-a", "call-a"))
    .then((result) => { settled = true; return result; });
  await new Promise((resolve) => setTimeout(resolve, 90));
  assert.equal(settled, false);
  assert.equal(service.isAgentGranted({ threadId: "thread-a", turnId: "turn-a",
    agentKind: "test-agent" }), false);
  assert.equal(fixtureValue.providerStarts, 0);
  const commit = await service.grantCommit({ ...selection("thread-a"),
    threadId: "thread-a", turnId: "turn-a", intentId: prepared.json.intentId });
  assert.equal(commit.ok, true);
  const outcome = await send;
  assert.match(outcome.error, /stable child ID/);
  assert.equal(fixtureValue.resolvedTargets, 1);
  assert.equal(fixtureValue.providerStarts, 0);
});

test("a claimed pre-plan grant read returns only this turn's exact council selection", async () => {
  const { service } = fixture();
  const selected = selection("grant-thread");
  const prepared = await service.prepareGrant(selected);
  assert.equal(prepared.ok, true);
  assert.equal((await service.grantCommit({ ...selected, threadId: "grant-thread",
    turnId: "grant-turn", intentId: prepared.json.intentId })).ok, true);
  const source = { conversationId: "grant-thread", sourceThreadId: "grant-thread",
    sourceTurnId: "grant-turn", sourceHostId: "local", sourceCallId: "grant-call" };
  const granted = await service.codexGrant(source);
  assert.equal(granted.ok, true);
  assert.deepEqual(granted.json.agents, [{ kind: "test-agent", modelId: "test-model",
    effortId: "low", allowedReasoningEfforts: ["low"], catalogRevision: config.catalogRevision,
    runtimeRevision: config.runtimeRevision, targetMode: "read-only", accessMode: "ordinary", recommendedWaitSeconds: 600 }]);
  const missingTurn = await service.codexGrant({ ...source, sourceTurnId: "other-turn" });
  assert.equal(missingTurn.code, "council_not_recorded");
  assert.equal(missingTurn.error, "No council selection was recorded for this turn. Select a council and send a message to use ACP agents.");
});

test("project and projectless grants coordinate exact selected tuples without roles", async t => {
  for (const [scope, projectRoot] of [["project", fixtureRoot], ["projectless", null]]) {
    await t.test(scope, async () => {
      const harness = fixture();
      const { service } = harness;
      const selected = { ...selection("direct-thread"), projectRoot };
      const prepared = await service.prepareGrant(selected);
      assert.equal(prepared.ok, true, prepared.error);
      const committed = await service.grantCommit({ ...selected, threadId: "direct-thread",
        turnId: "direct-turn", intentId: prepared.json.intentId });
      assert.equal(committed.ok, true, committed.error);
      const result = await service.codexGrant(tool("direct-thread", "direct-turn", "read-grant"));
      assert.equal(result.ok, true);
      assert.equal(result.json.projectRoot, projectRoot);
      assert.equal(result.json.agents.length, 1);
      assert.equal(result.json.councilWorkflow.selection, "selected");
      assert.equal(result.json.councilWorkflow.roleIntent.mode, "unassigned");
      assert.equal(result.json.councilWorkflow.executionMode, "orchestrator");
      assert.equal(result.json.councilWorkflow.held, false);
      assert.equal(harness.providerStarts, 0);
      const direct = await service.codexSend({ ...tool("direct-thread", "direct-turn", "direct-call"),
        agentKind: config.kind, modelId: config.modelId, effortId: config.effortId, targetMode: "read-only" });
      assert.match(direct.error, /stable child ID/);
      assert.equal(harness.resolvedTargets, 1, "role-free dispatch reaches the pre-launch target check");
      assert.equal(harness.providerStarts, 0);
    });
  }
});

test("an unbound Home intent never grants a different task", async () => {
  const fixtureValue = fixture();
  const { service } = fixtureValue;
  const prepared = await service.prepareGrant(selection(null));
  assert.equal(prepared.ok, true);
  const wrongTask = service.codexSend(tool("wrong-thread", "wrong-turn", "wrong-call"));
  const commit = await service.grantCommit({ ...selection(null), conversationId: "right-thread",
    threadId: "right-thread", turnId: "right-turn", intentId: prepared.json.intentId });
  assert.equal(commit.ok, true);
  const wrongTaskResult = await wrongTask;
  assert.equal(wrongTaskResult.code, "council_not_recorded");
  assert.equal(wrongTaskResult.error, "No council selection was recorded for this turn. Select a council and send a message to use ACP agents.");
  assert.equal(fixtureValue.resolvedTargets, 0);
  assert.equal(service.isAgentGranted({ threadId: "right-thread", turnId: "right-turn",
    agentKind: "test-agent" }), true);
});

test("an unbound Home intent does not stall an existing task's ACP calls", async () => {
  const fixtureValue = fixture();
  const { service } = fixtureValue;
  const existing = await service.prepareGrant(selection("existing-thread"));
  assert.equal((await service.grantCommit({ ...selection("existing-thread"),
    threadId: "existing-thread", turnId: "existing-turn",
    intentId: existing.json.intentId })).ok, true);
  const home = await service.prepareGrant(selection(null));
  assert.equal(home.ok, true);
  const startedAt = Date.now();
  assert.match((await service.codexSend(tool("existing-thread", "existing-turn", "existing-call"))).error,
    /stable child ID/);
  assert.ok(Date.now() - startedAt < 500);
  assert.equal(fixtureValue.resolvedTargets, 1);
  assert.equal(fixtureValue.providerStarts, 0);
});

test("aborted and empty selections never dispatch an ACP agent", async () => {
  const fixtureValue = fixture();
  const { service } = fixtureValue;
  const prepared = await service.prepareGrant(selection("thread-b"));
  assert.equal(prepared.ok, true);
  const send = service.codexSend(tool("thread-b", "turn-b", "call-b"));
  assert.equal((service.abortGrant({ intentId: prepared.json.intentId })).ok, true);
  const abortedSend = await send;
  assert.equal(abortedSend.code, "council_not_recorded");
  assert.equal(abortedSend.error, "No council selection was recorded for this turn. Select a council and send a message to use ACP agents.");
  const empty = { conversationId: "thread-b", agentKinds: [], agentConfigs: [] };
  const emptyIntent = await service.prepareGrant(empty);
  assert.equal(emptyIntent.ok, true);
  assert.equal((await service.grantCommit({ ...empty, threadId: "thread-b",
    turnId: "turn-c", intentId: emptyIntent.json.intentId })).ok, true);
  const emptyGrant = await service.codexGrant(tool("thread-b", "turn-c", "query-empty"));
  assert.equal(emptyGrant.ok, true);
  assert.deepEqual(emptyGrant.json.agents, []);
  const emptySend = await service.codexSend(tool("thread-b", "turn-c", "call-c"));
  assert.equal(emptySend.code, "council_empty");
  assert.equal(emptySend.error, "No council selected for this turn. ACP agents are disabled.");
  assert.equal(fixtureValue.resolvedTargets, 0);
  assert.equal(fixtureValue.providerStarts, 0);
});

test("a repeated pre-submit selection supersedes the earlier intent", async () => {
  const { service } = fixture();
  const first = await service.prepareGrant(selection("thread-c"));
  const second = await service.prepareGrant(selection("thread-c"));
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.match((await service.grantCommit({ ...selection("thread-c"),
    threadId: "thread-c", turnId: "turn-first", intentId: first.json.intentId })).error,
    /pre-submit/);
  assert.equal((await service.grantCommit({ ...selection("thread-c"),
    threadId: "thread-c", turnId: "turn-second", intentId: second.json.intentId })).ok, true);
});

test("an aborted native submission restores the prior turn's ACP access", async () => {
  const fixtureValue = fixture();
  const { service } = fixtureValue;
  const prior = await service.prepareGrant(selection("thread-prior"));
  assert.equal((await service.grantCommit({ ...selection("thread-prior"),
    threadId: "thread-prior", turnId: "prior-turn", intentId: prior.json.intentId })).ok, true);
  const next = await service.prepareGrant(selection("thread-prior"));
  assert.equal(next.ok, true);
  let settled = false;
  const oldTurnSend = service.codexSend(tool("thread-prior", "prior-turn", "prior-call"))
    .then((result) => { settled = true; return result; });
  await new Promise((resolve) => setTimeout(resolve, 90));
  assert.equal(settled, false);
  assert.equal(fixtureValue.resolvedTargets, 0);
  assert.equal((service.abortGrant({ intentId: next.json.intentId })).ok, true);
  assert.match((await oldTurnSend).error, /stable child ID/);
  assert.equal(fixtureValue.resolvedTargets, 1);
  assert.equal(service.isAgentGranted({ threadId: "thread-prior", turnId: "prior-turn",
    agentKind: "test-agent" }), true);
});

test("a committed new turn supersedes the previous turn only at exact commit", async () => {
  const fixtureValue = fixture();
  const { service } = fixtureValue;
  const prior = await service.prepareGrant(selection("thread-replace"));
  assert.equal((await service.grantCommit({ ...selection("thread-replace"),
    threadId: "thread-replace", turnId: "old-turn", intentId: prior.json.intentId })).ok, true);
  const next = await service.prepareGrant(selection("thread-replace"));
  assert.equal(next.ok, true);
  const oldTurnSend = service.codexSend(tool("thread-replace", "old-turn", "old-call"));
  assert.equal((await service.grantCommit({ ...selection("thread-replace"),
    threadId: "thread-replace", turnId: "new-turn", intentId: next.json.intentId })).ok, true);
  const revokedSend = await oldTurnSend;
  assert.match(revokedSend.error, /belongs to a different turn/);
  assert.equal(revokedSend.code, "council_turn_changed");
  assert.equal(service.isAgentGranted({ threadId: "thread-replace", turnId: "old-turn",
    agentKind: "test-agent" }), false);
  assert.equal(service.isAgentGranted({ threadId: "thread-replace", turnId: "new-turn",
    agentKind: "test-agent" }), true);
  assert.equal(fixtureValue.resolvedTargets, 0);
});

test("old-turn list, read and observation explain the exact turn mismatch", async () => {
  const fixtureValue = fixture();
  const { service } = fixtureValue;
  const selected = selection("thread-mismatch");
  for (const turnId of ["old-turn", "new-turn"]) {
    const prepared = await service.prepareGrant(selected);
    assert.equal((await service.grantCommit({ ...selected, threadId: "thread-mismatch",
      turnId, intentId: prepared.json.intentId })).ok, true);
  }
  const source = { ...tool("thread-mismatch", "old-turn", "old-read"), childId: "ct_unread" };
  for (const result of [await service.codexList(source), await service.codexRead(source),
    await service.codexRead({ ...source, mode: "observe" })]) {
    assert.equal(result.ok, false);
    assert.equal(result.code, "council_turn_changed");
    assert.equal(result.error, "This ACP selection belongs to a different turn. Select a council and send a message to use ACP agents in the current turn.");
  }
  assert.equal(fixtureValue.resolvedTargets, 0);
  assert.equal(fixtureValue.providerStarts, 0);
});

test("one Home intent cannot be committed to two different tasks", async () => {
  const { service } = fixture();
  const home = await service.prepareGrant(selection(null));
  assert.equal(home.ok, true);
  const first = service.grantCommit({ ...selection(null), conversationId: "home-first",
    threadId: "home-first", turnId: "home-turn", intentId: home.json.intentId });
  const second = await service.grantCommit({ ...selection(null), conversationId: "home-second",
    threadId: "home-second", turnId: "home-turn", intentId: home.json.intentId });
  assert.match(second.error, /already bound/);
  assert.equal((await first).ok, true);
  assert.equal(service.isAgentGranted({ threadId: "home-second", turnId: "home-turn",
    agentKind: "test-agent" }), false);
});

test("an in-flight Codex call exits promptly on exact tool cancellation", async () => {
  const fixtureValue = fixture();
  const { service } = fixtureValue;
  const prepared = await service.prepareGrant(selection("thread-cancel"));
  assert.equal(prepared.ok, true);
  const startedAt = Date.now();
  const pending = service.codexSend(tool("thread-cancel", "turn-cancel", "call-cancel"));
  const cancellation = service.codexCancel({ ...tool("thread-cancel", "turn-cancel", "call-cancel"),
    cancelSourceCall: true });
  assert.match((await pending).error, /cancelled before ACP dispatch/);
  assert.ok(Date.now() - startedAt < 1_000);
  await cancellation;
  assert.equal(fixtureValue.providerStarts, 0);
});

test("an in-flight Codex call exits promptly when the host drains", async () => {
  const fixtureValue = fixture();
  const { service } = fixtureValue;
  const prepared = await service.prepareGrant(selection("thread-shutdown"));
  assert.equal(prepared.ok, true);
  const startedAt = Date.now();
  const pending = service.codexSend(tool("thread-shutdown", "turn-shutdown", "call-shutdown"));
  const drain = service.shutdown({ deadlineMs: 1_000 });
  assert.match((await pending).error, /No council selection was recorded|different turn|draining/);
  assert.ok(Date.now() - startedAt < 1_000);
  assert.equal((await drain).confirmedEmpty, true);
  assert.equal(fixtureValue.providerStarts, 0);
});

// The intent budget is the renderer's time between receiving a prepared
// selection and committing it, not the host's own eligibility reads. A
// first turn in a new chat used to lose its council to exactly that: prepare
// and commit each re-read five adapters one at a time, and the native thread
// creation in between pushed the total past the budget measured from prepare
// entry.
function slowFixture({ ttlMs, delayMs, readiness, kinds = ["slow-agent"] }) {
  let ready = true;
  const service = createAcpChildTaskHost({ rootDir: "/unused-grant-clock-state", grantIntentTtlMs: ttlMs,
    storeFactory: () => Object.fromEntries([
      "appendMessage", "setBinding", "setStatus", "setProgress", "read", "list",
    ].map((name) => [name, async () => ({})]).concat([["create", async () => ({})]])) });
  for (const kind of kinds) {
    service.registerAgentAdapter({ kind, label: `Slow ${kind}`,
      readOnlyRole: { admittedBy: "provider-free test", roleId: "test-readonly", evidence: "mock" },
      readinessCheck: async () => {
        await (readiness ? readiness() : new Promise((resolve) => setTimeout(resolve, delayMs)));
        return { eligible: ready, status: ready ? "ready" : "not-ready",
          expectedVersion: "1", installedVersion: "1", expectedCliVersion: "1", installedCliVersion: "1",
          runtimeIdentityVerified: true, confinementVerified: true,
          runtimeRevision: config.runtimeRevision, modelOptions,
          modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } };
      },
      discoverModelOptions: async () => ({ refreshed: false }),
      resolveTarget: async () => ({ target: "/workspace" }),
      createSession: async () => { throw new Error("unexpected provider start"); },
      sendMessage: async () => { throw new Error("unexpected provider send"); },
      cancel: async () => ({ cancelled: false }),
      shutdown: async () => ({ confirmedEmpty: true }),
    });
  }
  const configs = kinds.map((kind) => ({ ...config, kind }));
  return { service, configs, kinds, setReady(value) { ready = value; } };
}

test("a slow host eligibility read does not expire the owner's prepared selection", async () => {
  // Preparation alone exceeds the renderer's budget. The budget starts only
  // once the host returns the prepared selection, not when verification starts.
  const { service, configs, kinds } = slowFixture({ ttlMs: 300, delayMs: 450 });
  const prepared = await service.prepareGrant({ conversationId: null, agentKinds: kinds, agentConfigs: configs });
  assert.equal(prepared.ok, true);
  assert.ok(prepared.json.expiresAtMs - Date.now() > 200, "the budget starts when the intent is returned");
  const commit = await service.grantCommit({ conversationId: "thread-clock", threadId: "thread-clock",
    turnId: "turn-clock", intentId: prepared.json.intentId, agentKinds: kinds, agentConfigs: configs });
  assert.equal(commit.ok, true, commit.error);
  const granted = await service.codexGrant({ conversationId: "thread-clock", sourceThreadId: "thread-clock",
    sourceTurnId: "turn-clock", sourceHostId: "local", sourceCallId: "call-clock" });
  assert.equal(granted.ok, true);
  assert.deepEqual(granted.json.agents.map((agent) => agent.kind), kinds);
});

test("another thread's submission cannot prune a selection still being prepared", async () => {
  const { service, configs, kinds } = slowFixture({ ttlMs: 100, delayMs: 300 });
  const preparing = service.prepareGrant({ conversationId: "thread-preparing", agentKinds: kinds, agentConfigs: configs });
  await new Promise((resolve) => setTimeout(resolve, 160));
  const other = await service.prepareGrant({ conversationId: "thread-other", agentKinds: [], agentConfigs: [] });
  assert.equal(other.ok, true);
  const prepared = await preparing;
  assert.equal(prepared.ok, true, prepared.error);
  assert.equal(service.abortGrant({ intentId: prepared.json.intentId }).ok, true);
  assert.equal(service.abortGrant({ intentId: other.json.intentId }).ok, true);
});

test("a newer same-thread submission still supersedes slow preparation", async () => {
  // The test decides when the slow preparation finishes. Racing two timers let a
  // late one deliver the newer selection after, or just before, the old result.
  let entered, release;
  const started = new Promise((resolve) => { entered = resolve; });
  const held = new Promise((resolve) => { release = resolve; });
  const { service, configs, kinds } = slowFixture({ ttlMs: 100, readiness: () => { entered(); return held; } });
  const preparing = service.prepareGrant({ conversationId: "thread-superseded", agentKinds: kinds, agentConfigs: configs });
  await started;
  const newer = await service.prepareGrant({ conversationId: "thread-superseded", agentKinds: [], agentConfigs: [] });
  assert.equal(newer.ok, true);
  // Outlive the newer intent's 100 ms deadline while the old one is still pending.
  // A late timer only lengthens this wait, so it cannot change the outcome.
  await new Promise((resolve) => setTimeout(resolve, 150));
  release();
  const prepared = await preparing;
  assert.equal(prepared.ok, false);
  assert.match(prepared.error, /superseded by a later submission/);
  const late = await service.grantCommit({ conversationId: "thread-superseded", threadId: "thread-superseded",
    turnId: "turn-newer", intentId: newer.json.intentId, agentKinds: [], agentConfigs: [] });
  assert.equal(late.ok, false, "the newer returned selection still has its own renderer deadline");
  assert.match(late.error, /unexpired pre-submit ACP selection/);
});

test("stalled preparation still expires at its separate host deadline", async () => {
  const originalNow = Date.now;
  let now = originalNow();
  Date.now = () => now;
  try {
    const { service, configs, kinds } = slowFixture({ ttlMs: 100, delayMs: 50 });
    const preparing = service.prepareGrant({ conversationId: "thread-stalled", agentKinds: kinds, agentConfigs: configs });
    await new Promise((resolve) => setImmediate(resolve));
    now += 5 * 60_000;
    const other = await service.prepareGrant({ conversationId: "thread-after-stall", agentKinds: [], agentConfigs: [] });
    assert.equal(other.ok, true);
    const prepared = await preparing;
    assert.equal(prepared.ok, false);
    assert.match(prepared.error, /host preparation deadline/);
    assert.equal(service.isAgentGranted({ threadId: "thread-stalled", turnId: "turn-stalled", agentKind: kinds[0] }), false);
    assert.equal(service.abortGrant({ intentId: other.json.intentId }).ok, true);
  } finally { Date.now = originalNow; }
});

test("the renderer's budget still bounds a commit that arrives late", async () => {
  const { service, configs, kinds } = slowFixture({ ttlMs: 200, delayMs: 0 });
  const prepared = await service.prepareGrant({ conversationId: null, agentKinds: kinds, agentConfigs: configs });
  assert.equal(prepared.ok, true);
  await new Promise((resolve) => setTimeout(resolve, 320));
  const commit = await service.grantCommit({ conversationId: "thread-late", threadId: "thread-late",
    turnId: "turn-late", intentId: prepared.json.intentId, agentKinds: kinds, agentConfigs: configs });
  assert.equal(commit.ok, false);
  assert.match(commit.error, /unexpired pre-submit ACP selection/);
  assert.equal(service.isAgentGranted({ threadId: "thread-late", turnId: "turn-late", agentKind: kinds[0] }), false);
});

test("a renderer abort during the host's commit verification is honoured", async () => {
  const { service, configs, kinds, setReady } = slowFixture({ ttlMs: 5_000, delayMs: 150 });
  const prepared = await service.prepareGrant({ conversationId: null, agentKinds: kinds, agentConfigs: configs });
  assert.equal(prepared.ok, true);
  // A later failed inventory invalidates the warm snapshot, so commit must
  // perform a slow fresh check and can still be aborted during that check.
  setReady(false);
  await service.eligibleAgents();
  setReady(true);
  const committing = service.grantCommit({ conversationId: "thread-abort", threadId: "thread-abort",
    turnId: "turn-abort", intentId: prepared.json.intentId, agentKinds: kinds, agentConfigs: configs });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(service.abortGrant({ intentId: prepared.json.intentId }).ok, true);
  const commit = await committing;
  assert.equal(commit.ok, false);
  assert.match(commit.error, /was aborted/);
  assert.equal(service.isAgentGranted({ threadId: "thread-abort", turnId: "turn-abort", agentKind: kinds[0] }), false);
});

test("a council's eligibility reads run together, not one after another", async () => {
  const kinds = ["council-a", "council-b", "council-c", "council-d"];
  const { service, configs } = slowFixture({ ttlMs: 5_000, delayMs: 200, kinds });
  const startedAt = Date.now();
  const prepared = await service.prepareGrant({ conversationId: null, agentKinds: kinds, agentConfigs: configs });
  assert.equal(prepared.ok, true);
  const elapsed = Date.now() - startedAt;
  assert.ok(elapsed < 600, `four 200 ms reads took ${elapsed} ms; they were read one at a time`);
  assert.deepEqual(prepared.json.agentKinds, kinds, "the owner's selection order is preserved");
});


test("an accepted same-turn steering submission replaces the council, including empty selections", async () => {
  const { service } = fixture();
  const empty = { conversationId: "steering-thread", agentKinds: [], agentConfigs: [] };
  const commit = async (choice) => {
    const prepared = await service.prepareGrant(choice);
    assert.equal(prepared.ok, true);
    return service.grantCommit({ ...choice, threadId: "steering-thread", turnId: "steering-turn",
      intentId: prepared.json.intentId });
  };
  assert.equal((await commit(empty)).ok, true);
  const chosen = selection("steering-thread");
  assert.equal((await commit(chosen)).ok, true);
  const source = tool("steering-thread", "steering-turn", "steering-read");
  assert.equal((await service.codexGrant(source)).json.agents[0].kind, "test-agent");
  assert.equal((await commit(empty)).ok, true);
  const cleared = await service.codexGrant(source);
  assert.equal(cleared.ok, true);
  assert.deepEqual(cleared.json.agents, []);
  assert.equal((await service.codexSend(tool("steering-thread", "steering-turn", "send-cleared"))).ok, false);
  assert.equal((await commit(chosen)).ok, true);
  assert.equal((await service.codexGrant(source)).ok, true);
  service.revokeGrant({ conversationId: "steering-thread", threadId: "steering-thread", turnId: "steering-turn" });
  assert.match((await commit(chosen)).error, /revoked/);
});

test('a stale turn cannot report successful revocation of a newer active grant', async () => {
  const { service } = fixture();
  const chosen = selection('revoke-race');
  const commit = async turnId => {
    const prepared = await service.prepareGrant(chosen);
    assert.equal(prepared.ok, true, prepared.error);
    const result = await service.grantCommit({ ...chosen, threadId: 'revoke-race', turnId, intentId: prepared.json.intentId });
    assert.equal(result.ok, true, result.error);
  };
  await commit('older-turn'); await commit('newer-turn');
  const stale = service.revokeGrant({ conversationId: 'revoke-race', threadId: 'revoke-race', turnId: 'older-turn' });
  assert.equal(stale.ok, false, 'the stale turn cannot be reported as the current revocation');
  assert.match(stale.error, /current|active|changed/);
  assert.equal(service.isAgentGranted({ threadId: 'revoke-race', turnId: 'newer-turn', agentKind: 'test-agent' }), true);
  assert.equal(service.revokeGrant({ conversationId: 'revoke-race', threadId: 'revoke-race', turnId: 'newer-turn' }).ok, true);
  assert.equal(service.isAgentGranted({ threadId: 'revoke-race', turnId: 'newer-turn', agentKind: 'test-agent' }), false);
});



test("a new-chat intent cannot overwrite an existing turn's council", async () => {
  const { service } = fixture();
  const chosen = selection("bound-thread");
  const prepared = await service.prepareGrant(chosen);
  assert.equal((await service.grantCommit({ ...chosen, threadId: "bound-thread", turnId: "bound-turn",
    intentId: prepared.json.intentId })).ok, true);
  const emptyHome = { conversationId: null, agentKinds: [], agentConfigs: [] };
  const home = await service.prepareGrant(emptyHome);
  const result = await service.grantCommit({ ...emptyHome, conversationId: "bound-thread",
    threadId: "bound-thread", turnId: "bound-turn", intentId: home.json.intentId });
  assert.match(result.error, /task-bound/);
  assert.equal((await service.codexGrant(tool("bound-thread", "bound-turn", "read-bound"))).ok, true);
});

test("a delayed home intent cannot replace a task-bound pending or committed selection", async () => {
  for (const phase of ["pending", "committed"]) {
    const { service } = fixture();
    const home = await service.prepareGrant(selection(null));
    const chosen = selection("racing-task");
    const later = await service.prepareGrant(chosen);
    if (phase === "committed") assert.equal((await service.grantCommit({ ...chosen, threadId: "racing-task",
      turnId: "later-turn", intentId: later.json.intentId })).ok, true);
    const delayed = await service.grantCommit({ ...selection(null), conversationId: "racing-task",
      threadId: "racing-task", turnId: "home-turn", intentId: home.json.intentId });
    assert.match(delayed.error, /task-bound/, phase);
    if (phase === "pending") assert.equal((await service.grantCommit({ ...chosen, threadId: "racing-task",
      turnId: "later-turn", intentId: later.json.intentId })).ok, true);
    assert.equal(service.isAgentGranted({ threadId: "racing-task", turnId: "later-turn", agentKind: "test-agent" }), true);
    assert.equal(service.isAgentGranted({ threadId: "racing-task", turnId: "home-turn", agentKind: "test-agent" }), false);
  }
});

test("a pending task-bound selection does not block a home intent for another task", async () => {
  const { service } = fixture();
  const pending = await service.prepareGrant(selection("other-task"));
  const home = await service.prepareGrant(selection(null));
  assert.equal((await service.grantCommit({ ...selection(null), conversationId: "new-task",
    threadId: "new-task", turnId: "first-turn", intentId: home.json.intentId })).ok, true);
  assert.equal((await service.grantCommit({ ...selection("other-task"), threadId: "other-task",
    turnId: "other-turn", intentId: pending.json.intentId })).ok, true);
});

test("a failed or aborted newer task selection still fences an older home intent", async () => {
  for (const phase of ["aborted", "failed-commit"]) {
    const { service } = fixture();
    const home = await service.prepareGrant(selection(null));
    const chosen = selection("fenced-task");
    const later = await service.prepareGrant(chosen);
    if (phase === "aborted") assert.equal(service.abortGrant({ intentId: later.json.intentId }).ok, true);
    else {
      const failed = await service.grantCommit({ conversationId: "fenced-task", threadId: "fenced-task",
        turnId: "later-turn", intentId: later.json.intentId, agentKinds: [], agentConfigs: [] });
      assert.equal(failed.ok, false);
    }
    const delayed = await service.grantCommit({ ...selection(null), conversationId: "fenced-task",
      threadId: "fenced-task", turnId: "home-turn", intentId: home.json.intentId });
    assert.match(delayed.error, /task-bound/, phase);
    assert.equal(service.isAgentGranted({ threadId: "fenced-task", turnId: "home-turn", agentKind: "test-agent" }), false);
  }
});

test("evicted task-order evidence fails closed for older unbound home intents", async () => {
  const { service } = fixture();
  const home = await service.prepareGrant(selection(null));
  for (let i = 0; i < 260; i++) {
    const pending = await service.prepareGrant({ conversationId: `ordered-task-${i}`, agentKinds: [], agentConfigs: [] });
    assert.equal(pending.ok, true);
    assert.equal(service.abortGrant({ intentId: pending.json.intentId }).ok, true);
  }
  const delayed = await service.grantCommit({ ...selection(null), conversationId: "unknown-task",
    threadId: "unknown-task", turnId: "home-turn", intentId: home.json.intentId });
  assert.match(delayed.error, /task-bound/);
});

test("a newer task attempt recorded during home eligibility checks fences that commit", async () => {
  const { service } = fixture();
  const emptyHome = { conversationId: null, agentKinds: [], agentConfigs: [] };
  const home = await service.prepareGrant(emptyHome);
  const delayed = service.grantCommit({ ...emptyHome, conversationId: "checking-task",
    threadId: "checking-task", turnId: "home-turn", intentId: home.json.intentId });
  const newer = service.prepareGrant({ ...selection("checking-task"), projectRoot: "/no-such-acp-checkout-fixture" });
  assert.match((await delayed).error, /task-bound|superseded/);
  assert.equal((await newer).ok, false, 'failed project validation still records the newer task attempt');
  assert.equal(service.isAgentGranted({ threadId: "checking-task", turnId: "home-turn", agentKind: "test-agent" }), false);
});

test("a capacity-refused task attempt fences an older home intent", async () => {
  const { service } = fixture();
  const emptyHome = { conversationId: null, agentKinds: [], agentConfigs: [] };
  const home = await service.prepareGrant(emptyHome), extras = [];
  for (let i = 0; i < 31; i++) extras.push((await service.prepareGrant(emptyHome)).json.intentId);
  const refused = await service.prepareGrant({ conversationId: "capacity-task", agentKinds: [], agentConfigs: [] });
  assert.match(refused.error, /too many/);
  for (const intentId of extras) assert.equal(service.abortGrant({ intentId }).ok, true);
  const delayed = await service.grantCommit({ ...emptyHome, conversationId: "capacity-task",
    threadId: "capacity-task", turnId: "home-turn", intentId: home.json.intentId });
  assert.match(delayed.error, /task-bound/);
});

test("a failed newer task preparation fences an older task-bound intent", async () => {
  for (const phase of ["before-commit", "during-commit"]) {
    const { service } = fixture();
    const chosen = selection("task-order");
    const older = await service.prepareGrant(chosen);
    const commit = () => service.grantCommit({ ...chosen, threadId: "task-order", turnId: "older-turn", intentId: older.json.intentId });
    const delayed = phase === "during-commit" ? commit() : null;
    const newer = await service.prepareGrant({ ...chosen, projectRoot: "/no-such-acp-checkout-fixture" });
    assert.equal(newer.ok, false);
    assert.match((await (delayed ?? commit())).error, /superseded/, phase);
    assert.equal(service.isAgentGranted({ threadId: "task-order", turnId: "older-turn", agentKind: "test-agent" }), false);
  }
});

test("reusing an empty turn grant confirms its browser selection", async () => {
  const { service } = fixture();
  const request = { conversationId: "grant-confirmation-test", agentKinds: [], agentConfigs: [] };
  async function commitSelection() {
    const prepared = await service.prepareGrant(request);
    assert.equal(prepared.ok, true);
    return service.grantCommit({ ...request, threadId: request.conversationId,
      turnId: "grant-confirmation-turn", intentId: prepared.json.intentId });
  }
  const first = await commitSelection();
  assert.equal(first.ok, true);
  assert.deepEqual(first.json.browserAgents, []);
  const reused = await commitSelection();
  assert.equal(reused.ok, true);
  assert.deepEqual(reused.json.browserAgents, []);
});

test("grant diagnostics expose in-flight readiness without private request data", async () => {
  const events = [];
  let releaseReadiness, signalStarted;
  const started = new Promise(resolve => { signalStarted = resolve; });
  const blocked = new Promise(resolve => { releaseReadiness = resolve; });
  const { service } = fixture({ readinessCheck: () => blocked, diagnostics: event => {
    events.push(event);
    if (event.type === "grant-check" && event.stage === "readiness" && event.state === "started") signalStarted();
  } });
  const pending = service.prepareGrant(selection("grant-optics-test"));
  let timer;
  const observed = await Promise.race([started.then(() => true), new Promise(resolve => { timer = setTimeout(() => resolve(false), 2000); })]);
  clearTimeout(timer);
  releaseReadiness({ eligible: false });
  await pending;
  assert.equal(observed, true);
  const start = events.find(event => event.type === "grant-prepare-start");
  const stages = events.filter(event => event.type === "grant-check");
  assert.ok(start && stages.length > 0);
  assert.ok(stages.every(event => event.trace === start.trace && !Object.hasOwn(event, "threadId") &&
    !Object.hasOwn(event, "intentId") && !Object.hasOwn(event, "message")));
  assert.ok(stages.some(event => event.stage === "readiness" && event.state === "settled" &&
    Number.isSafeInteger(event.durationMs)));
});

test("grant preparation skips repeat model discovery when post-discovery readiness only drifted catalog revision", async () => {
  const events = [];
  let fresh = false;
  let discoveries = 0;
  const driftedOptions = [...modelOptions, { id: "extra-model", label: "Extra",
    effortOptions: [{ id: "low", label: "Low" }] }];
  const { service } = fixture({ diagnostics: event => events.push(event) });
  service.registerAgentAdapter({ kind: "drift-agent", label: "Drift agent",
    readOnlyRole: { admittedBy: "provider-free test", roleId: "test-readonly", evidence: "mock" },
    readinessCheck: async () => ({ eligible: fresh, status: fresh ? "ready" : "model-discovery-required",
      reason: fresh ? null : "catalog expired", expectedVersion: "1", installedVersion: "1",
      expectedCliVersion: "1", installedCliVersion: "1", runtimeIdentityVerified: true,
      confinementVerified: true, runtimeRevision: config.runtimeRevision,
      modelOptions: fresh ? driftedOptions : [], modelDiscovery: fresh
        ? { source: "acp-session-config", observedAt: new Date().toISOString() } : null }),
    discoverModelOptions: async () => { discoveries += 1; fresh = true; return { refreshed: true }; },
    resolveTarget: async () => ({ target: "/workspace" }),
    createSession: async () => { throw new Error("unexpected provider start"); },
    sendMessage: async () => { throw new Error("unexpected provider send"); },
    cancel: async () => ({ cancelled: false }), shutdown: async () => ({ confirmedEmpty: true }),
  });
  const selected = { conversationId: "drift-thread", agentKinds: ["drift-agent"],
    agentConfigs: [{ ...config, kind: "drift-agent" }] };
  const prepared = await service.prepareGrant(selected);
  assert.equal(prepared.ok, true, prepared.error);
  assert.equal(discoveries, 1);
  assert.equal(events.some(event => event.stage === "model-discovery-selected-refresh"), false);
  assert.notEqual(prepared.json.agentConfigs[0].catalogRevision, config.catalogRevision);
  assert.equal(prepared.json.agentConfigs[0].runtimeRevision, config.runtimeRevision);
});

test("subsequent grant preparation with warm drifted catalog cache re-verifies readiness without running discovery", async () => {
  const events = [];
  let discoveries = 0;
  let readinessCalls = 0;
  let liveOffersExact = true;
  const driftedOptions = [...modelOptions, { id: "extra-model", label: "Extra",
    effortOptions: [{ id: "low", label: "Low" }] }];
  const { service } = fixture({ diagnostics: event => events.push(event) });
  service.registerAgentAdapter({ kind: "warm-drift-agent", label: "Warm drift agent",
    readOnlyRole: { admittedBy: "provider-free test", roleId: "test-readonly", evidence: "mock" },
    readinessCheck: async () => {
      readinessCalls += 1;
      return { eligible: true, status: "ready", reason: null,
        expectedVersion: "1", installedVersion: "1",
        expectedCliVersion: "1", installedCliVersion: "1",
        runtimeIdentityVerified: true, confinementVerified: true,
        runtimeRevision: config.runtimeRevision,
        modelOptions: liveOffersExact ? driftedOptions : [{ id: "other-model", label: "Other",
          effortOptions: [{ id: "low", label: "Low" }] }],
        modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } };
    },
    discoverModelOptions: async () => { discoveries += 1; return { refreshed: true }; },
    resolveTarget: async () => ({ target: "/workspace" }),
    createSession: async () => { throw new Error("unexpected provider start"); },
    sendMessage: async () => { throw new Error("unexpected provider send"); },
    cancel: async () => ({ cancelled: false }), shutdown: async () => ({ confirmedEmpty: true }),
  });
  const selected = { conversationId: "warm-drift-thread", agentKinds: ["warm-drift-agent"],
    agentConfigs: [{ ...config, kind: "warm-drift-agent" }] };
  // First Send populates grantReadinessCache with the drifted catalog.
  const first = await service.prepareGrant(selected);
  assert.equal(first.ok, true, first.error);
  assert.equal(discoveries, 0);
  // Second Send (steer) hits grantReadinessCache with stale config catalogRevision.
  const beforeSecond = readinessCalls;
  const second = await service.prepareGrant(selected);
  assert.equal(second.ok, true, second.error);
  assert.equal(discoveries, 0);
  assert.ok(readinessCalls > beforeSecond);
  assert.equal(events.some(event => event.stage === "model-discovery-selected-refresh"), false);
  assert.ok(events.some(event => event.stage === "readiness-before-revision-adopt" && event.state === "settled"));
  // Fail-closed: if the live readiness check drops the selected model, refuse without committing.
  liveOffersExact = false;
  const refused = await service.prepareGrant(selected);
  assert.equal(refused.ok, false);
  assert.match(refused.error, /does not offer the selected model and effort/);
});

test("runtime revision drift after discovery refreshes trusted-host route without repeating discovery", async () => {
  const events = [];
  let fresh = false;
  let discoveries = 0;
  let routeRefreshes = 0;
  const newRuntime = "b".repeat(64);
  const { service } = fixture({
    diagnostics: event => events.push(event),
    refreshTrustedHostRouteForModel: async () => { routeRefreshes += 1; return { ok: true }; },
  });
  service.registerAgentAdapter({ kind: "runtime-drift-agent", label: "Runtime drift agent",
    readOnlyRole: { admittedBy: "provider-free test", roleId: "test-readonly", evidence: "mock" },
    readinessCheck: async () => ({ eligible: fresh, status: fresh ? "ready" : "model-discovery-required",
      reason: fresh ? null : "catalog expired", expectedVersion: "1", installedVersion: "1",
      expectedCliVersion: "1", installedCliVersion: "1", runtimeIdentityVerified: true,
      confinementVerified: true, runtimeRevision: fresh ? newRuntime : config.runtimeRevision,
      modelOptions: fresh ? modelOptions : [], modelDiscovery: fresh
        ? { source: "acp-session-config", observedAt: new Date().toISOString() } : null }),
    discoverModelOptions: async () => { discoveries += 1; fresh = true; return { refreshed: true }; },
    resolveTarget: async () => ({ target: "/workspace" }),
    createSession: async () => { throw new Error("unexpected provider start"); },
    sendMessage: async () => { throw new Error("unexpected provider send"); },
    cancel: async () => ({ cancelled: false }), shutdown: async () => ({ confirmedEmpty: true }),
  });
  const selected = { conversationId: "runtime-drift-thread", agentKinds: ["runtime-drift-agent"],
    agentConfigs: [{ ...config, kind: "runtime-drift-agent" }] };
  const prepared = await service.prepareGrant(selected);
  assert.equal(prepared.ok, true, prepared.error);
  assert.equal(discoveries, 1);
  assert.equal(routeRefreshes, 1);
  assert.equal(events.some(event => event.stage === "model-discovery-selected-refresh"), false);
  assert.equal(events.some(event => event.stage === "trusted-host-refresh" && event.state === "settled"), true);
  assert.equal(prepared.json.agentConfigs[0].runtimeRevision, newRuntime);
});

test("a fresh grant check does not join a held ordinary readiness read", async () => {
  let liveOffersExact = true;
  let holdNext = false;
  let releaseHeld = null;
  let readinessCalls = 0;
  let freshCalls = 0;
  const drifted = [...modelOptions, { id: "extra-model", label: "Extra",
    effortOptions: [{ id: "low", label: "Low" }] }];
  const withdrawn = [{ id: "other-model", label: "Other", effortOptions: [{ id: "low", label: "Low" }] }];
  const ready = options => ({ eligible: true, status: "ready", reason: null,
    expectedVersion: "1", installedVersion: "1", expectedCliVersion: "1", installedCliVersion: "1",
    runtimeIdentityVerified: true, confinementVerified: true, runtimeRevision: config.runtimeRevision,
    modelOptions: options, modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } });
  const { service } = fixture();
  service.registerAgentAdapter({ kind: "held-read-agent", label: "Held read agent",
    readOnlyRole: { admittedBy: "provider-free test", roleId: "test-readonly", evidence: "mock" },
    readinessCheck: context => {
      readinessCalls += 1;
      if (context?.fresh) freshCalls += 1;
      if (holdNext) {
        holdNext = false;
        return new Promise(resolve => { releaseHeld = () => resolve(ready(drifted)); });
      }
      return Promise.resolve(ready(liveOffersExact ? drifted : withdrawn));
    },
    discoverModelOptions: async () => ({ refreshed: true }),
    resolveTarget: async () => ({ target: "/workspace" }),
    createSession: async () => { throw new Error("unexpected provider start"); },
    sendMessage: async () => { throw new Error("unexpected provider send"); },
    cancel: async () => ({ cancelled: false }), shutdown: async () => ({ confirmedEmpty: true }),
  });
  const selected = { conversationId: "held-read-thread", agentKinds: ["held-read-agent"],
    agentConfigs: [{ ...config, kind: "held-read-agent" }] };
  const warm = await service.prepareGrant(selected);
  assert.equal(warm.ok, true, warm.error);

  holdNext = true;
  const inventory = service.eligibleAgents();
  const deadline = Date.now() + 2_000;
  while (!releaseHeld && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(releaseHeld, "the ordinary inventory read must be in flight");

  liveOffersExact = false;
  const beforeReads = readinessCalls;
  const beforeFresh = freshCalls;
  const refused = await service.prepareGrant(selected);
  assert.equal(refused.ok, false);
  assert.match(refused.error, /does not offer the selected model and effort/);
  assert.equal(readinessCalls - beforeReads, 1);
  assert.equal(freshCalls - beforeFresh, 1);
  releaseHeld();
  await inventory;
});

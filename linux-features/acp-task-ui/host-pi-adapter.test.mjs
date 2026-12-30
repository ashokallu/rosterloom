import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createInMemoryTransportPair } from "../../scripts/acp/in-memory-transport.mjs";
import { ScriptedAgent } from "../../scripts/acp/lab/scripted-agent.mjs";
import { createAcpChildTaskHost } from "./host-child-task-service.mjs";
import { createPiMultiReadOnlyAdapter, createPiReadOnlyAdapter, piMultiRuntimeRevision } from "./host-pi-adapter.mjs";
import { createPiExtendedMultiReadOnlyAdapter } from "./host-pi-api-key-adapter.mjs";
import { isBeforeTransportRefusal, witnessResume } from "./host-catalog-lease.mjs";
import { assertBindingPersists } from "./child-task-binding.fixture.mjs";
import { assertRuntimeChangeStopsSession } from "./session-runtime.fixture.mjs";

const featureDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../scripts");
const roles = {
  xai: { roleId: "pi-104-xai-readonly-contributor", authority: "api.x.ai:443",
    modelId: "xai/grok-4.7", effortId: "xhigh", revision: "b".repeat(64) },
  meta: { roleId: "pi-104-meta-readonly-contributor", authority: "api.meta.ai:443",
    modelId: "meta/muse-spark-1.3", effortId: "max", revision: "c".repeat(64) },
};

function route(providerId, counters = null, onlyBootstrapEffort = false, writerScopeController = null) {
  const role = roles[providerId];
  const efforts = ["off", "minimal", "low", "medium", "high", "xhigh", "max"]
    .map((id) => ({ id, label: id }));
  const offered = [{ id: role.modelId, label: role.modelId,
    effortOptions: onlyBootstrapEffort ? efforts.filter(({ id }) => id === role.effortId) : efforts },
    { id: providerId === "xai" ? "xai/grok-4.5" : "meta/muse-spark-1.2-contributor",
      label: "Informational but not admitted", effortOptions: efforts }];
  const proof = { eligible: true, providerId, roleId: role.roleId,
    adapterVersion: "0.0.34", cliVersion: "1.0.4", runtimeIdentityVerified: true,
    confinementVerified: true, providerEgressVerified: true, runtimeRevision: role.revision };
  const admission = { roleId: role.roleId, admitted: true, runtimeRevision: role.revision,
    liveProofRevision: role.revision,
    modelIds: [role.modelId], effortIds: [role.effortId], connectAuthority: role.authority,
    admittedBy: "fixture", evidence: "fixture" };
  return { providerId, runtimeRevision: role.revision, admission, runtime: {
    prerequisite: { providerId, roleId: role.roleId },
    verifyRuntime: async () => proof,
    probeModelOptions: async () => {
      if (counters) counters.probes = (counters.probes ?? 0) + 1;
      return { providerId, modelOptions: counters?.offered ?? offered,
      acpConfigEchoVerified: true, cleanupComplete: true,
      providerEgress: { connectAuthority: role.authority, acceptedConnections: 0,
        rejectedAuthorities: 0, closed: true, socketRemoved: true },
      modelDiscovery: { source: "acp-session-config", observedAt: new Date(Date.now()).toISOString() },
      runtimeRevision: role.revision };
    },
    createConfinedInstance: async ({ targetMode, target, modelId, effortId }) => {
      counters?.created.push(providerId);
      counters?.selected?.push({ target, modelId, effortId, providerId });
      const pair = createInMemoryTransportPair();
      pair.client.onLocalWrite = () => {};
      const current = { model: role.modelId, thought_level: role.effortId };
      const selections = () => [
        { id: "model", name: "Model", type: "select", currentValue: current.model,
          options: offered.map(({ id, label }) => ({ value: id, name: label })) },
        { id: "thought_level", name: "Thought level", type: "select", currentValue: current.thought_level,
          options: efforts.map(({ id, label }) => ({ value: id, name: label })) },
      ];
      const agent = new ScriptedAgent(pair.agent, { handlers: {
        "session/new"(frame, scripted) {
          scripted.sendResult(frame.id, { sessionId: providerId + "-session", configOptions: selections() });
        },
        "session/resume"(frame, scripted) {
          scripted.sendResult(frame.id, { configOptions: selections() });
        },
        "session/set_config_option"(frame, scripted) {
          current[frame.params.configId] = frame.params.value;
          scripted.sendResult(frame.id, { configOptions: selections() });
        },
        "session/close"(frame, scripted) { scripted.sendResult(frame.id, {}); },
        "session/prompt"(frame, scripted) {
          scripted.sendNotification("session/update", { sessionId: providerId + "-session",
            update: { sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Provider refused this prompt." } } });
          scripted.sendResult(frame.id, { stopReason: "refusal" });
        },
      } });
      return { transport: pair.client, attestContainment: async () => ({
        workspace: targetMode === "read-only" ? "empty-readonly" : "isolated-worktree",
        repositoryMounted: targetMode !== "read-only", tools: targetMode === "read-only" ? "denied" : "project-write",
        directNetwork: "unavailable" }),
      ...(writerScopeController === null ? {} : { writerScopeController }),
      cleanup: async () => {
        agent.assertHealthy();
        counters?.cleaned.push(providerId);
        return { status: "CONFIRMED_EMPTY", runRootRemoved: true, credentialRemoved: true,
          providerEgress: { closed: true, socketRemoved: true } };
      } };
    },
    shutdown: async () => ({ confirmedEmpty: true, remainingOwnedInstances: 0 }),
  } };
}

test("Pi multi-route revision is deterministic and rejects invalid route identities", () => {
  const a = route("xai");
  const b = route("meta");
  assert.equal(piMultiRuntimeRevision([a, b]), piMultiRuntimeRevision([b, a]));
  assert.throws(() => piMultiRuntimeRevision([]), /one or two provider routes/);
  assert.throws(() => piMultiRuntimeRevision([a, b, a]), /one or two provider routes/);
  assert.throws(() => piMultiRuntimeRevision([a, a]), /route runtime|provider identity/);
  assert.throws(() => piMultiRuntimeRevision([{ ...b,
    runtime: { ...b.runtime, prerequisite: { ...b.runtime.prerequisite, providerId: "xai" } } }]), /identity/);
  assert.throws(() => piMultiRuntimeRevision([{ ...b,
    runtimeRevision: "invalid" }]), /identity/);
});

test("Pi exposes advertised provider models after fresh discovery", async () => {
  const adapter = await createPiMultiReadOnlyAdapter({ featureDir,
    routes: [route("xai"), route("meta")] });
  assert.equal((await adapter.readinessCheck()).eligible, false);
  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  const ready = await adapter.readinessCheck();
  assert.equal(ready.eligible, true);
  assert.deepEqual(ready.modelOptions.map(({ id, effortOptions }) =>
    [id, effortOptions.length]), [
    ["meta/muse-spark-1.3", 7],
    ["meta/muse-spark-1.2-contributor", 7],
    ["xai/grok-4.7", 7],
    ["xai/grok-4.5", 7] ]);
  assert.equal(ready.runtimeRevision, piMultiRuntimeRevision([route("xai"), route("meta")]));
  assert.equal(ready.catalogRevision,
    createHash("sha256").update(JSON.stringify(ready.modelOptions)).digest("hex"));
  assert.equal((await adapter.shutdown()).confirmedEmpty, true);
});

test("Pi binds an advertised xAI model to its selected provider route", async () => {
  const counters = { created: [], cleaned: [], selected: [] };
  const adapter = await createPiMultiReadOnlyAdapter({ featureDir,
    routes: [route("xai", counters)] });
  await adapter.discoverModelOptions();
  const ready = await adapter.readinessCheck();
  const request = { childId: "pi-xai-child", targetMode: "read-only", target: "/workspace",
    selection: { modelId: "xai/grok-4.5", effortId: "max",
      runtimeRevision: ready.runtimeRevision, catalogRevision: ready.catalogRevision } };
  await assert.rejects(adapter.createSession({ ...request, selection: {
    ...request.selection, effortId: "unadvertised" } }), /selection|changed/);
  assert.deepEqual(counters.created, []);
  const session = await adapter.createSession(request);
  assert.equal(session.provider, "xai");
  assert.equal(session.model, "xai/grok-4.5");
  assert.equal(session.verificationStatus, undefined);
  // The host persists exactly this shape as the child binding before any
  // prompt is dispatched; a shape the store rejects settles the start into
  // reconciliation with no agent reached.
  await assertBindingPersists("pi", session);
  assert.deepEqual(counters.created, ["xai"]);
  assert.deepEqual(counters.selected, [{ target: "/workspace", modelId: "xai/grok-4.5",
    effortId: "max", providerId: "xai" }]);
  await assert.rejects(adapter.createSession({ ...request, selection: {
    ...request.selection, modelId: "openai-codex/gpt-5.6-luna", effortId: "low" } }), /child/);
  const cancelled = await adapter.cancel({ childId: request.childId,
    sessionId: session.sessionId, jobId: session.jobId });
  assert.equal(cancelled.reconciled, true);
  assert.deepEqual(counters.cleaned, ["xai"]);
  assert.equal((await adapter.shutdown()).confirmedEmpty, true);
});

test("Pi forwards the selected diagnostics endpoint to its project runtime", async () => {
  const selected = route('xai');
  const original = selected.runtime.createConfinedInstance;
  let received;
  selected.runtime.createConfinedInstance = async options => {
    received = options.diagnostics;
    const instance = await original(options);
    return { ...instance, attestContainment: async () => ({ workspace: 'project-readonly',
      repositoryMounted: true, tools: 'project-read', directNetwork: 'unavailable' }) };
  };
  const adapter = await createPiMultiReadOnlyAdapter({ featureDir, routes: [selected] });
  try {
    await adapter.discoverModelOptions();
    const ready = await adapter.readinessCheck();
    const diagnostics = { request() {}, close() {} };
    await adapter.createSession({ childId: 'pi-diagnostics-fixture', targetMode: 'read-only', target: '/workspace',
      projectRoot: '/fixture/project', diagnostics,
      selection: { modelId: 'xai/grok-4.7', effortId: 'xhigh',
        runtimeRevision: ready.runtimeRevision, catalogRevision: ready.catalogRevision } });
    assert.equal(received, diagnostics);
  } finally { await adapter.shutdown(); }
});

test('Pi composite maps only the host-owned writer clone to the sandbox workspace', async () => {
  const counters = { created: [], cleaned: [], selected: [] };
  const xai = route('xai', counters), original = xai.runtime.createConfinedInstance;
  const worktree = { path: '/host/owned-clone', childId: 'pi-writer', lifecycleState: 'active' };
  xai.runtime.createConfinedInstance = async request => ({ ...await original(request),
    attestContainment: async () => ({ workspace: 'isolated-worktree', repositoryMounted: true,
      tools: 'project-write', directNetwork: 'unavailable' }) });
  const adapter = await createPiMultiReadOnlyAdapter({ featureDir, routes: [xai] });
  await adapter.discoverModelOptions(); const ready = await adapter.readinessCheck();
  const request = { childId: worktree.childId, targetMode: 'isolated-worktree', worktree,
    target: worktree.path, selection: { modelId: 'xai/grok-4.7', effortId: 'high',
      runtimeRevision: ready.runtimeRevision, catalogRevision: ready.catalogRevision } };
  await assert.rejects(adapter.createSession({ ...request, target: '/host/sibling-clone' }), /target/);
  assert.deepEqual(counters.created, []);
  const session = await adapter.createSession(request);
  assert.equal(counters.selected[0].target, '/workspace');
  await adapter.cancel({ childId: request.childId, sessionId: session.sessionId, jobId: session.jobId });
  assert.equal((await adapter.shutdown()).confirmedEmpty, true);
});



test("Pi provider refusal keeps the child session and never tries a fallback route", async () => {
  const counters = { created: [], cleaned: [] };
  const responses = [];
  const adapter = await createPiMultiReadOnlyAdapter({ featureDir,
    routes: [route("xai", counters)] });
  await adapter.discoverModelOptions();
  const ready = await adapter.readinessCheck();
  const session = await adapter.createSession({ childId: "refused-child",
    targetMode: "read-only", target: "/workspace", onPromptResponse: value => responses.push(value),
    selection: { modelId: "xai/grok-4.5", effortId: "max",
      runtimeRevision: ready.runtimeRevision, catalogRevision: ready.catalogRevision } });
  const result = await adapter.sendMessage({ childId: "refused-child",
    sessionId: session.sessionId, jobId: session.jobId, text: "Read-only provider test" });
  assert.equal(result.turnComplete, false);
  assert.equal(result.sessionClosed, false);
  assert.equal(result.sessionRetained, true);
  assert.ok(result.nextJobId);
  assert.equal(result.terminalSummary.reason, "AGENT_REFUSAL");
  assert.equal(responses.length, 1);
  assert.equal(responses[0].wireStopReason, "refusal");
  assert.equal(result.terminalSummary.verificationStatus, undefined);
  assert.deepEqual(result.messages.map(({ text }) => text), ["Provider refused this prompt."]);
  assert.deepEqual(counters.created, ["xai"]);
  assert.deepEqual(counters.cleaned, []);
  // The retired job cannot be replayed; the recovered job continues the session.
  await assert.rejects(adapter.sendMessage({ childId: "refused-child",
    sessionId: session.sessionId, jobId: session.jobId, text: "Must not retry" }), /exact idle session/);
  const again = await adapter.sendMessage({ childId: "refused-child",
    sessionId: session.sessionId, jobId: result.nextJobId, text: "Follow-up on the same session" });
  assert.equal(again.sessionRetained, true);
  assert.deepEqual(counters.created, ["xai"]);
  const cancelled = await adapter.cancel({ childId: "refused-child",
    sessionId: session.sessionId, jobId: again.nextJobId });
  assert.equal(cancelled.reconciled, true);
  assert.deepEqual(counters.cleaned, ["xai"]);
  assert.equal((await adapter.shutdown()).confirmedEmpty, true);
});

test("Pi captures usage before cleanup when cancellation races an answered turn", async () => {
  const counters = { created: [], cleaned: [] };
  const selected = route("xai", counters);
  const create = selected.runtime.createConfinedInstance;
  selected.runtime.createConfinedInstance = async options => ({
    ...await create(options), usageHome: "/fixture-pi-home",
  });
  const adapter = await createPiMultiReadOnlyAdapter({ featureDir, routes: [selected] });
  let enteredCapture, releaseCapture;
  const entered = new Promise(resolve => { enteredCapture = resolve; });
  const release = new Promise(resolve => { releaseCapture = resolve; });
  try {
    await adapter.discoverModelOptions();
    const ready = await adapter.readinessCheck();
    const session = await adapter.createSession({ childId: "capture-race", targetMode: "read-only",
      target: "/workspace", selection: { modelId: "xai/grok-4.5", effortId: "max",
        runtimeRevision: ready.runtimeRevision, catalogRevision: ready.catalogRevision } });
    const send = adapter.sendMessage({ childId: "capture-race", sessionId: session.sessionId,
      jobId: session.jobId, text: "Inspect", captureUsageArtifact: async locator => {
        assert.equal(locator.root, "/fixture-pi-home");
        assert.deepEqual(counters.cleaned, []);
        enteredCapture();
        await release;
        return { tokens: { inputTokens: 17, source: "agent-artifact" }, speed: null };
      } });
    await entered;
    const cancel = adapter.cancel({ childId: "capture-race", sessionId: session.sessionId, jobId: session.jobId });
    await new Promise(setImmediate);
    releaseCapture();
    const result = await send;
    const firstCancel = await cancel;
    assert.equal(result.usageCaptured.tokens.inputTokens, 17);
    assert.equal(result.sessionRetained, true, "preserve the refusal before closing the continued session");
    assert.equal(firstCancel.cancelled, false, "the completed turn was not cancelled");
    const nextCancel = await adapter.cancel({ childId: "capture-race", sessionId: session.sessionId,
      jobId: result.nextJobId });
    assert.equal(nextCancel.cancelled, true);
    assert.equal(nextCancel.reconciled, true);
    assert.deepEqual(counters.cleaned, ["xai"]);
  } finally {
    releaseCapture?.();
    await adapter.shutdown();
  }
});



test("Pi source or runtime revision drift removes the callable pair before dispatch", async () => {
  const counters = { created: [], cleaned: [] };
  const xai = route("xai", counters);
  const originalProof = xai.runtime.verifyRuntime;
  let drifted = false;
  xai.runtime.verifyRuntime = async () => ({ ...await originalProof(),
    runtimeRevision: drifted ? "c".repeat(64) : roles.xai.revision });
  const adapter = await createPiMultiReadOnlyAdapter({ featureDir, routes: [xai] });
  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  const ready = await adapter.readinessCheck();
  assert.equal(ready.eligible, true);
  drifted = true;
  const changed = await adapter.readinessCheck();
  assert.equal(changed.eligible, false);
  await assert.rejects(adapter.createSession({ childId: "drifted-child",
    targetMode: "read-only", target: "/workspace",
    selection: { modelId: "xai/grok-4.7", effortId: "high",
      runtimeRevision: ready.runtimeRevision, catalogRevision: ready.catalogRevision } }),
  /changed|selected/);
  assert.deepEqual(counters.created, []);
  assert.equal((await adapter.shutdown()).confirmedEmpty, true);
});

test("Pi refresh skips the probe while its lease is fresh", async () => {
  const xai = route("xai");
  let probes = 0;
  const originalProbe = xai.runtime.probeModelOptions;
  xai.runtime.probeModelOptions = async (...args) => { probes++; return originalProbe(...args); };
  const adapter = await createPiMultiReadOnlyAdapter({ featureDir, routes: [xai] });
  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  assert.equal(probes, 1);
  const ready = await adapter.readinessCheck();
  assert.equal(ready.eligible, true);
  const skipped = await adapter.discoverModelOptions();
  assert.equal(skipped.refreshed, true);
  assert.equal(probes, 1, "a fresh lease must not pay for another probe");
  const still = await adapter.readinessCheck();
  assert.equal(still.eligible, true);
  assert.equal(still.catalogRevision, ready.catalogRevision);
  assert.equal((await adapter.shutdown()).confirmedEmpty, true);
});

test("Pi failed ACP refresh on a stale lease reports retention and recovers", async () => {
  const xai = route("xai");
  const originalProbe = xai.runtime.probeModelOptions;
  let mode = "good";
  xai.runtime.probeModelOptions = async () => {
    if (mode === "throw") throw new Error("probe transport failed");
    const snapshot = await originalProbe();
    return mode === "missing-echo" ? { ...snapshot, acpConfigEchoVerified: false }
      : mode === "future" ? { ...snapshot, modelDiscovery: {
        ...snapshot.modelDiscovery, observedAt: new Date(Date.now() + 60_000).toISOString() } }
        : snapshot;
  };
  const adapter = await createPiMultiReadOnlyAdapter({ featureDir, routes: [xai] });
  const originalNow = Date.now;
  let now = originalNow();
  Date.now = () => now;
  try {
    assert.equal((await adapter.discoverModelOptions()).refreshed, true);
    assert.equal((await adapter.readinessCheck()).eligible, true);
    // A failure can only reach the probe once the lease stops covering it.
    now += 25 * 60 * 60_000;
    for (mode of ["missing-echo", "future", "throw"]) {
      assert.equal((await adapter.discoverModelOptions()).refreshed, false);
      assert.equal((await adapter.readinessCheck()).eligible, false,
        `an expired lease with a failing ${mode} probe must fail closed`);
    }
    mode = "good";
    assert.equal((await adapter.discoverModelOptions()).refreshed, true);
    assert.equal((await adapter.readinessCheck()).eligible, true);
  } finally {
    Date.now = originalNow;
    await adapter.shutdown();
  }
});

test("Pi expired catalog with a failing refresh fails closed without erasing runtime identity", async () => {
  const xai = route("xai");
  const originalProbe = xai.runtime.probeModelOptions;
  let fail = false;
  xai.runtime.probeModelOptions = async (...args) => {
    if (fail) throw new Error("probe transport failed");
    return originalProbe(...args);
  };
  const adapter = await createPiMultiReadOnlyAdapter({ featureDir, routes: [xai] });
  const originalNow = Date.now;
  let now = originalNow();
  Date.now = () => now;
  try {
    assert.equal((await adapter.discoverModelOptions()).refreshed, true);
    assert.equal((await adapter.readinessCheck()).eligible, true);
    fail = true;
    now += 25 * 60 * 60_000;
    assert.equal((await adapter.discoverModelOptions()).refreshed, false);
    const expired = await adapter.readinessCheck();
    assert.equal(expired.eligible, false);
    assert.equal(expired.status, "model-discovery-required");
    assert.equal(expired.runtimeIdentityVerified, true,
      "catalog expiry must not erase the independently verified runtime identity");
    assert.equal(expired.confinementVerified, true,
      "catalog expiry must not erase the independently verified confinement");
  } finally {
    Date.now = originalNow;
    await adapter.shutdown();
  }
});

test("Pi outer adapter keeps the host catalog and refreshes metadata before a new child", async () => {
  const counters = { created: [], cleaned: [], probes: 0 };
  const xai = route("xai", counters);
  const originalProof = xai.runtime.verifyRuntime;
  let drifted = false;
  xai.runtime.verifyRuntime = async () => ({ ...await originalProof(),
    runtimeIdentityVerified: !drifted, eligible: !drifted });
  const adapter = await createPiExtendedMultiReadOnlyAdapter({ featureDir,
    subscriptionRoutes: [xai], apiKeyRoutes: [] });
  const originalNow = Date.now;
  let now = originalNow();
  Date.now = () => now;
  try {
    assert.equal((await adapter.readinessCheck()).runtimeIdentityVerified, true);
    await Promise.all([adapter.discoverModelOptions(), adapter.discoverModelOptions()]);
    // One cold-catalog probe from the first check; the concurrent refresh
    // short-circuits on the fresh lease instead of probing again.
    assert.equal(counters.probes, 1, "concurrent discovery shares one metadata probe");
    const host = createAcpChildTaskHost({ rootDir: "/tmp/pi-host-cache-unused",
      storeFactory: () => Object.fromEntries([
        "create", "appendMessage", "setBinding", "setStatus", "setProgress",
        "read", "list"].map((name) => [name, async () => ({})])) });
    host.registerAgentAdapter(adapter);
    assert.equal((await host.eligibleAgents()).json.agents[0].eligible, true);
    now += 25 * 60 * 60_000;
    const cached = (await host.eligibleAgents()).json.agents[0];
    assert.equal(cached.eligible, true);
    assert.ok(cached.modelOptions.some(({ id }) => id === "xai/grok-4.7"));
    // Cold-catalog auto-discovery already refreshed the lease above; expire it
    // again so the pre-child refresh below is the probe that is counted.
    now += 25 * 60 * 60_000;
    const session = await adapter.createSession({ childId: "cached-new-child",
      targetMode: "read-only", target: "/workspace",
      selection: { modelId: "xai/grok-4.7", effortId: "high",
        runtimeRevision: cached.runtimeRevision, catalogRevision: cached.catalogRevision } });
    assert.equal(counters.probes, 3);
    assert.equal(session.verificationStatus, undefined);
    assert.equal((await adapter.cancel({ childId: "cached-new-child", ...session })).reconciled, true);
    now += 25 * 60 * 60_000;
    drifted = true;
    const degraded = (await host.eligibleAgents()).json.agents[0];
    assert.equal(degraded.eligible, false);
    assert.deepEqual(Object.keys(degraded.routeGaps[0]).sort(), ["modelId", "providerId", "reason", "state"]);
    assert.equal(degraded.routeGaps[0].providerId, "xai");
    await assert.rejects(adapter.createSession({ childId: "drifted-cached-child",
      targetMode: "read-only", target: "/workspace",
      selection: { modelId: "xai/grok-4.7", effortId: "high",
        runtimeRevision: cached.runtimeRevision, catalogRevision: cached.catalogRevision } }), /changed|available/);
    assert.equal(counters.probes, 3, "identity failure cannot trigger a metadata launch");
    assert.deepEqual(counters.created, ["xai"]);
    await host.shutdown();
  } finally {
    Date.now = originalNow;
    await adapter.shutdown();
  }
});

test("Pi stale catalog cannot select an effort removed by current metadata", async () => {
  const counters = { created: [], cleaned: [] };
  const adapter = await createPiExtendedMultiReadOnlyAdapter({ featureDir,
    subscriptionRoutes: [route("xai", counters)], apiKeyRoutes: [] });
  const originalNow = Date.now;
  let now = originalNow();
  Date.now = () => now;
  try {
    await adapter.discoverModelOptions();
    const ready = await adapter.readinessCheck();
    counters.offered = [{ id: "xai/grok-4.7", label: "Grok", effortOptions: [{ id: "high", label: "High" }] }];
    now += 25 * 60 * 60_000;
    await assert.rejects(adapter.createSession({ childId: "removed-effort",
      targetMode: "read-only", target: "/workspace",
      selection: { modelId: "xai/grok-4.7", effortId: "xhigh",
        runtimeRevision: ready.runtimeRevision, catalogRevision: ready.catalogRevision } }), /changed|available/);
    // One initial probe plus one pre-child refresh; the combined recheck
    // honors the failed-refresh backoff instead of probing a third time.
    assert.equal(counters.probes, 2);
    assert.deepEqual(counters.created, []);
  } finally { Date.now = originalNow; await adapter.shutdown(); }
});



test("Pi drops one provider whose subscription proof fails without flipping the sibling route", async () => {
  // Hardening from the 2026-09-17 OpenCode flap: a token nearing expiry on
  // one provider must never mark the whole Pi kind unverified.
  const xai = route("xai");
  const meta = route("meta");
  const good = await meta.runtime.verifyRuntime();
  let metaStale = false;
  meta.runtime.verifyRuntime = async () => metaStale
    ? { ...good, eligible: false, runtimeIdentityVerified: false, confinementVerified: false,
      reason: "Pi Meta subscription OAuth credential is not ready for a bounded turn" }
    : good;
  const adapter = await createPiMultiReadOnlyAdapter({ featureDir, routes: [xai, meta] });
  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  const healthy = await adapter.readinessCheck();
  assert.equal(healthy.eligible, true);
  assert.deepEqual(healthy.routeGaps, []);
  metaStale = true;
  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  const degraded = await adapter.readinessCheck();
  assert.equal(degraded.eligible, true, degraded.reason);
  assert.equal(degraded.runtimeIdentityVerified, true);
  assert.equal(degraded.confinementVerified, true);
  assert.ok(degraded.modelOptions.every(({ id }) => id.startsWith("xai/")));
  assert.equal(degraded.routeGaps.length, 1);
  assert.equal(degraded.routeGaps[0].providerId, "meta");
  assert.match(degraded.routeGaps[0].reason, /not ready for a bounded turn/);
  metaStale = false;
  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  const restored = await adapter.readinessCheck();
  assert.deepEqual(restored.routeGaps, []);
  assert.ok(restored.modelOptions.some(({ id }) => id === "meta/muse-spark-1.3"));
  assert.equal((await adapter.shutdown()).confirmedEmpty, true);
});

test("Pi rejects cross-provider, duplicate, and malformed ACP catalog entries", async () => {
  for (const mutation of [
    (models) => [...models, { ...models[0], id: "meta/muse-spark-1.3" }],
    (models) => [...models, { ...models[0] }],
    (models) => [...models, { ...models[0], id: "xai/../other" }],
    (models) => [{ ...models[0], effortOptions: [models[0].effortOptions[0],
      models[0].effortOptions[0]] }, ...models.slice(1)],
  ]) {
    const xai = route("xai");
    const originalProbe = xai.runtime.probeModelOptions;
    xai.runtime.probeModelOptions = async () => {
      const snapshot = await originalProbe();
      return { ...snapshot, modelOptions: mutation(snapshot.modelOptions) };
    };
    const adapter = await createPiMultiReadOnlyAdapter({ featureDir, routes: [xai] });
    assert.equal((await adapter.discoverModelOptions()).refreshed, false);
    assert.equal((await adapter.readinessCheck()).eligible, false);
    assert.equal((await adapter.shutdown()).confirmedEmpty, true);
  }
});

test("Pi discovery hands its verified proof to the model probe", async () => {
  const xai = route("xai");
  const seen = [];
  const originalProbe = xai.runtime.probeModelOptions;
  xai.runtime.probeModelOptions = async (options) => { seen.push(options); return originalProbe(options); };
  const adapter = await createPiMultiReadOnlyAdapter({ featureDir, routes: [xai] });
  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  assert.equal(seen.length, 1);
  assert.deepEqual(Object.keys(seen[0]).sort(), ["proof"]);
  assert.equal(seen[0].proof.eligible, true);
  assert.equal(seen[0].proof.providerId, "xai");
  assert.match(seen[0].proof.runtimeRevision, /^[0-9a-f]{64}$/);
  assert.equal((await adapter.shutdown()).confirmedEmpty, true);
});

test("Pi forces no fresh verification on the open path", async () => {
  const admitted = route("xai");
  const freshFlags = [];
  const verify = admitted.runtime.verifyRuntime;
  const adapter = await createPiReadOnlyAdapter({ featureDir, providerId: "xai",
    admission: admitted.admission,
    verifyRuntime: async (options) => { freshFlags.push(options?.fresh === true); return verify(options); },
    createConfinedInstance: admitted.runtime.createConfinedInstance,
    probeModelOptions: admitted.runtime.probeModelOptions,
    shutdownRuntime: admitted.runtime.shutdown });
  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  freshFlags.length = 0;
  const ready = await adapter.readinessCheck();
  assert.equal(ready.eligible, true);
  const role = roles.xai;
  const session = await adapter.createSession({ childId: "fresh-pin", targetMode: "read-only",
    target: "/workspace", selection: { modelId: role.modelId, effortId: role.effortId,
      runtimeRevision: ready.runtimeRevision, catalogRevision: ready.catalogRevision } });
  const result = await adapter.sendMessage({ childId: "fresh-pin", sessionId: session.sessionId,
    jobId: session.jobId, text: "prove the path verified" });
  assert.equal(result.turnComplete, false);
  assert.equal(result.sessionClosed, false);
  assert.ok(freshFlags.length >= 3, "every open step must still verify");
  assert.equal(freshFlags.some(Boolean), false,
    "admission, session creation, and pre-prompt checks must reuse the proof window, never force fresh");
  await adapter.shutdown();
});

test("Pi releases held writer scope before initializing an ordinary isolated session", async () => {
  const events = [];
  const generation = { scopeId: "scope_pi_fixture", scopeDigest: "e".repeat(64) };
  const writerScopeController = {
    async release() {
      events.push("release");
      return { ok: true, writeCompleted: true, intentRecorded: true, authoritative: false };
    },
    snapshot: () => generation,
    observe: async () => ({ ...generation, closed: false, membershipComplete: true }),
    releaseObservation: async () => ({ ok: false, blockers: ["effect-inventory-incomplete"] }),
    retire: async () => { events.push("retire"); },
  };
  const admitted = route("xai", null, false, writerScopeController);
  const adapter = await createPiReadOnlyAdapter({ featureDir, providerId: "xai",
    verifyRuntime: admitted.runtime.verifyRuntime,
    createConfinedInstance: async options => {
      const instance = await admitted.runtime.createConfinedInstance(options);
      const attest = instance.attestContainment;
      instance.attestContainment = async () => { events.push('attest'); return attest(); };
      return instance;
    },
    probeModelOptions: admitted.runtime.probeModelOptions,
    shutdownRuntime: admitted.runtime.shutdown });
  const worktree = { path: "/exact/pi-clone", lifecycleState: "active" };
  const authority = { schema: 1, generationId: `grant_${"b".repeat(32)}`, isCurrent: () => true };
  try {
    assert.equal((await adapter.discoverModelOptions()).refreshed, true);
    const ready = await adapter.readinessCheck();
    const session = await adapter.createSession({ childId: "pi-writer-scope",
      parentTaskId: "parent-task", writerScopeAuthority: authority,
      targetMode: "isolated-worktree", target: worktree.path, worktree,
      selection: { modelId: roles.xai.modelId, effortId: roles.xai.effortId,
        runtimeRevision: ready.runtimeRevision, catalogRevision: ready.catalogRevision } });
    assert.deepEqual(events, ["release", "attest"]);
    assert.deepEqual(session.writerScopeGeneration, generation);
    assert.deepEqual(await session.observeWriterScope(), {
      ...generation, closed: false, membershipComplete: true,
    });
    assert.equal((await adapter.cancel({ childId: "pi-writer-scope", ...session })).reconciled, true);
  } finally {
    assert.equal((await adapter.shutdown()).confirmedEmpty, true);
  }
});

// Provider-free readiness: pending, success, failure, and recovery. Every
// proof here is a fixture; no provider, credential, or network is contacted.
function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

test("Pi held provider check stays pending without blocking its sibling or multiplying proofs", async () => {
  const xai = route("xai");
  const meta = route("meta");
  const xaiProof = await xai.runtime.verifyRuntime();
  const hold = deferred();
  let xaiProofs = 0;
  xai.runtime.verifyRuntime = async () => { xaiProofs += 1; await hold.promise; return xaiProof; };
  const adapter = await createPiMultiReadOnlyAdapter({ featureDir, routes: [xai, meta], readinessDeadlineMs: 25 });
  try {
    assert.equal((await adapter.discoverModelOptions()).refreshed, true, "the healthy sibling still refreshes");
    const first = await adapter.readinessCheck();
    const second = await adapter.readinessCheck();
    for (const ready of [first, second]) {
      assert.equal(ready.status, "ready");
      assert.equal(ready.eligible, true);
      assert.equal(ready.timedOut, true);
      assert.deepEqual(ready.routeStates.map(({ providerId, state, writeState }) => [providerId, state, writeState]),
        [["meta", "ready", "available"], ["xai", "pending", "checking"]]);
      assert.deepEqual(ready.routeGaps.map(({ providerId, modelId, state, reason }) => [providerId, modelId, state, reason]),
        [["xai", null, "pending", "Pi provider readiness check is pending (timed out); it is still running"]]);
      assert.ok(ready.modelOptions.length > 0 && ready.modelOptions.every(({ id }) => id.startsWith("meta/")));
    }
    assert.equal(xaiProofs, 1, "concurrent and repeated checks share the held proof");
    const session = await adapter.createSession({ childId: "meta-beside-pending-xai", targetMode: "read-only",
      target: "/workspace", selection: { modelId: roles.meta.modelId, effortId: roles.meta.effortId,
        runtimeRevision: first.runtimeRevision, catalogRevision: first.catalogRevision } });
    assert.equal(session.provider, "meta");
    assert.equal((await adapter.cancel({ childId: "meta-beside-pending-xai", ...session })).reconciled, true);
    const held = await adapter.createSession({ childId: "xai-while-held", targetMode: "read-only",
      target: "/workspace", selection: { modelId: roles.xai.modelId, effortId: roles.xai.effortId,
        runtimeRevision: first.runtimeRevision, catalogRevision: first.catalogRevision } }).then(() => null, (error) => error);
    assert.ok(held instanceof Error, "a pending selected route must not dispatch");
    assert.match(held.message, /has not finished/);
    assert.doesNotMatch(held.message, /unavailable|sign|login/i);
    hold.resolve();
    assert.equal((await adapter.discoverModelOptions()).refreshed, true);
    const recovered = await adapter.readinessCheck();
    assert.equal(recovered.status, "ready");
    assert.equal(recovered.timedOut, false);
    assert.equal(recovered.writeState, "available");
    assert.deepEqual(recovered.routeGaps, []);
    assert.deepEqual(recovered.routeStates.map(({ state }) => state), ["ready", "ready"]);
  } finally {
    hold.resolve();
    assert.equal((await adapter.shutdown()).confirmedEmpty, true);
  }
});

test("Pi held route fails closed on a stale selection and never makes its unverified models callable", async () => {
  const xai = route("xai");
  const meta = route("meta");
  const xaiProof = await xai.runtime.verifyRuntime();
  const hold = deferred();
  let holding = false;
  xai.runtime.verifyRuntime = async () => {
    if (holding) await hold.promise;
    return xaiProof;
  };
  const adapter = await createPiMultiReadOnlyAdapter({ featureDir, routes: [xai, meta], readinessDeadlineMs: 25 });
  try {
    assert.equal((await adapter.discoverModelOptions()).refreshed, true);
    const verified = await adapter.readinessCheck();
    assert.equal(verified.status, "ready");
    assert.deepEqual(verified.routeGaps, []);
    holding = true;
    const stalled = await adapter.readinessCheck();
    assert.equal(stalled.status, "ready");
    assert.equal(stalled.timedOut, true);
    assert.ok(stalled.modelOptions.every(({ id }) => id.startsWith("meta/")), "pending models are never dispatchable");
    assert.equal(stalled.modelOptions.some(({ id }) => id.startsWith("xai/")), false);
    // The revision binds exactly what is dispatchable now, so a selection bound to
    // the catalog verified before the sibling stalled is refused, not honored.
    await assert.rejects(adapter.createSession({ childId: "stale-selection", targetMode: "read-only",
      target: "/workspace", selection: { modelId: roles.meta.modelId, effortId: roles.meta.effortId,
        runtimeRevision: verified.runtimeRevision, catalogRevision: verified.catalogRevision } }),
    /changed before session creation/);
    const session = await adapter.createSession({ childId: "meta-with-held-xai", targetMode: "read-only",
      target: "/workspace", selection: { modelId: roles.meta.modelId, effortId: roles.meta.effortId,
        runtimeRevision: stalled.runtimeRevision, catalogRevision: stalled.catalogRevision } });
    assert.equal(session.provider, "meta");
    assert.equal((await adapter.cancel({ childId: "meta-with-held-xai", ...session })).reconciled, true);
    await assert.rejects(adapter.createSession({ childId: "xai-with-held-proof", targetMode: "read-only",
      target: "/workspace", selection: { modelId: roles.xai.modelId, effortId: roles.xai.effortId,
        runtimeRevision: verified.runtimeRevision, catalogRevision: verified.catalogRevision } }), /has not finished/);
    holding = false;
    hold.resolve();
    const restored = await adapter.readinessCheck();
    assert.equal(restored.status, "ready");
    assert.equal(restored.timedOut, false);
    assert.deepEqual(restored.routeGaps, []);
    assert.equal(restored.catalogRevision, verified.catalogRevision);
  } finally {
    holding = false;
    hold.resolve();
    assert.equal((await adapter.shutdown()).confirmedEmpty, true);
  }
});

test("Pi observed credential failure is auth-failed, not unavailable, and clears when the credential is ready", async () => {
  const xai = route("xai");
  const good = await xai.runtime.verifyRuntime();
  const notReady = { ...good, eligible: false, runtimeIdentityVerified: false, confinementVerified: false,
    providerEgressVerified: false, reason: "Pi xAI subscription OAuth credential is not ready for a bounded turn" };
  let proof = good;
  xai.runtime.verifyRuntime = async () => proof;
  const adapter = await createPiMultiReadOnlyAdapter({ featureDir, routes: [xai] });
  try {
    assert.equal((await adapter.discoverModelOptions()).refreshed, true);
    const ready = await adapter.readinessCheck();
    assert.equal(ready.status, "ready");
    proof = notReady;
    const failed = await adapter.readinessCheck();
    assert.equal(failed.status, "auth-failed");
    assert.equal(failed.eligible, false);
    assert.equal(failed.timedOut, false);
    assert.equal(failed.writeState, "unavailable");
    assert.equal(failed.reason, notReady.reason);
    assert.deepEqual(failed.routeStates.map(({ providerId, state }) => [providerId, state]), [["xai", "auth-failed"]]);
    assert.doesNotMatch(failed.reason, /login|sign[- ]in/i, "the adapter must not invent a login requirement");
    await assert.rejects(adapter.createSession({ childId: "auth-held", targetMode: "read-only", target: "/workspace",
      selection: { modelId: roles.xai.modelId, effortId: roles.xai.effortId,
        runtimeRevision: ready.runtimeRevision, catalogRevision: ready.catalogRevision } }), /credential is not ready/);
    proof = good;
    assert.equal((await adapter.discoverModelOptions()).refreshed, true);
    const restored = await adapter.readinessCheck();
    assert.equal(restored.status, "ready");
    assert.equal(restored.writeState, "available");
    assert.equal(restored.reason, null);
  } finally {
    assert.equal((await adapter.shutdown()).confirmedEmpty, true);
  }
});

test("Pi missing stored sign-in is observed as auth-failed without echoing the file path", async () => {
  const xai = route("xai");
  const good = await xai.runtime.verifyRuntime();
  xai.runtime.verifyRuntime = async () => ({ ...good, eligible: false, runtimeIdentityVerified: false,
    confinementVerified: false, reason: "ENOENT: no such file or directory, stat '/home/tester/.pi/agent/auth.json'" });
  const adapter = await createPiMultiReadOnlyAdapter({ featureDir, routes: [xai] });
  try {
    const missing = await adapter.readinessCheck();
    assert.equal(missing.status, "auth-failed");
    assert.equal(missing.reason, "Pi's stored sign-in file is missing");
    assert.doesNotMatch(JSON.stringify(missing), /tester|auth\.json/);
  } finally {
    assert.equal((await adapter.shutdown()).confirmedEmpty, true);
  }
});

test("Pi unavailable and failed runtime checks stay distinct from pending and sign-in states", async () => {
  const xai = route("xai");
  let mode = "unavailable";
  xai.runtime.verifyRuntime = async () => {
    if (mode === "throw") throw new Error("spawn EACCES");
    return { eligible: false, providerId: "xai", roleId: roles.xai.roleId, runtimeIdentityVerified: false,
      confinementVerified: false, providerEgressVerified: false, reason: "Pi candidate prerequisite failed" };
  };
  const adapter = await createPiMultiReadOnlyAdapter({ featureDir, routes: [xai] });
  try {
    const unavailable = await adapter.readinessCheck();
    assert.equal(unavailable.status, "unavailable");
    assert.equal(unavailable.timedOut, false);
    assert.equal(unavailable.writeState, "unavailable");
    assert.equal(unavailable.reason, "Pi candidate prerequisite failed");
    mode = "throw";
    const failed = await adapter.readinessCheck();
    assert.equal(failed.status, "readiness-check-failed");
    assert.equal(failed.timedOut, false);
    assert.equal(failed.writeState, "unknown");
    assert.match(failed.reason, /spawn EACCES/);
  } finally {
    assert.equal((await adapter.shutdown()).confirmedEmpty, true);
  }
});

test("Pi model discovery auth refusal is observed without echoing provider text, then recovers", async () => {
  const xai = route("xai");
  const originalProbe = xai.runtime.probeModelOptions;
  let probeError = null;
  xai.runtime.probeModelOptions = async (options) => {
    if (probeError) throw probeError;
    return originalProbe(options);
  };
  const adapter = await createPiMultiReadOnlyAdapter({ featureDir, routes: [xai] });
  try {
    probeError = new Error("401 Unauthorized: token sk-test-do-not-echo");
    assert.equal((await adapter.discoverModelOptions()).refreshed, false);
    const failed = await adapter.readinessCheck();
    assert.equal(failed.status, "auth-failed");
    assert.equal(failed.eligible, false);
    assert.equal(failed.reason, "Pi model discovery reported an authentication failure");
    assert.doesNotMatch(JSON.stringify(failed), /sk-test-do-not-echo/);
    probeError = null;
    assert.equal((await adapter.discoverModelOptions()).refreshed, true);
    const restored = await adapter.readinessCheck();
    assert.equal(restored.status, "ready");
    assert.equal(restored.writeState, "available");
  } finally {
    assert.equal((await adapter.shutdown()).confirmedEmpty, true);
  }
});

test("Pi agent status never reads as unavailable while a sibling check is still pending", async () => {
  const xai = route("xai");
  const meta = route("meta");
  const xaiProof = await xai.runtime.verifyRuntime();
  const hold = deferred();
  xai.runtime.verifyRuntime = async () => { await hold.promise; return xaiProof; };
  meta.runtime.verifyRuntime = async () => ({ eligible: false, providerId: "meta", roleId: roles.meta.roleId,
    runtimeIdentityVerified: false, confinementVerified: false, providerEgressVerified: false,
    reason: "Pi candidate prerequisite failed" });
  const adapter = await createPiMultiReadOnlyAdapter({ featureDir, routes: [xai, meta], readinessDeadlineMs: 25 });
  try {
    const mixed = await adapter.readinessCheck();
    assert.equal(mixed.eligible, false);
    assert.equal(mixed.status, "pending");
    assert.equal(mixed.writeState, "checking");
    assert.equal(mixed.timedOut, true);
    assert.match(mixed.reason, /^Pi provider readiness check is pending/);
    assert.match(mixed.reason, /meta: Pi candidate prerequisite failed/);
    assert.deepEqual(mixed.routeStates.map(({ providerId, state, writeState }) => [providerId, state, writeState]),
      [["meta", "unavailable", "unavailable"], ["xai", "pending", "checking"]]);
    hold.resolve();
    assert.equal((await adapter.discoverModelOptions()).refreshed, true);
    const settled = await adapter.readinessCheck();
    assert.equal(settled.status, "ready");
    assert.deepEqual(settled.routeGaps.map(({ providerId, state, reason }) => [providerId, state, reason]),
      [["meta", "unavailable", "Pi candidate prerequisite failed"]]);
  } finally {
    hold.resolve();
    assert.equal((await adapter.shutdown()).confirmedEmpty, true);
  }
});

test("Pi can resume a prior sessionId without a new session/new", async () => {
  const adapter = await createPiMultiReadOnlyAdapter({ featureDir, routes: [route("xai")] });
  try {
    await adapter.discoverModelOptions();
    const ready = await adapter.readinessCheck();
    const selection = ready.modelOptions.find(model => model.id === "xai/grok-4.7");
    const base = { targetMode: "read-only", target: "/workspace",
      selection: { modelId: selection.id, effortId: selection.effortOptions[0].id,
        runtimeRevision: ready.runtimeRevision, catalogRevision: ready.catalogRevision } };
    const first = await adapter.createSession({ childId: "pi-resume-source", ...base });
    const resumed = await adapter.resumeSession({ childId: "pi-resume-target", sessionId: first.sessionId, ...base });
    assert.equal(resumed.resumed, true);
    assert.equal(resumed.sessionId, first.sessionId);
    await assert.rejects(adapter.resumeSession({ childId: "pi-resume-bad", sessionId: "", ...base }), /prior sessionId/);
    const staleResume = { childId: "pi-resume-stale", sessionId: "saved-session", ...base,
      selection: { ...base.selection, runtimeRevision: "f".repeat(64) } };
    // Refused before it asked for a transport, so the host may retry the claim.
    await assert.rejects(adapter.resumeSession(staleResume), error => /effort, or catalog changed/.test(error.message) &&
      isBeforeTransportRefusal(error));
    // Once an accepted resume asks for its transport, a later failure is not such a refusal.
    await assert.rejects(witnessResume(async () => {
      await adapter.resumeSession({ ...staleResume, selection: base.selection });
      throw Error('after launch');
    })(), error => error.message === 'after launch' && !isBeforeTransportRefusal(error));
  } finally { assert.equal((await adapter.shutdown()).confirmedEmpty, true); }
});

test("a Pi session is not prompted after its installed runtime changes", async () => {
  const counters = { created: [], cleaned: [] }, entry = route("xai", counters), answered = [];
  const verify = entry.runtime.verifyRuntime;
  let runtimeRevision = entry.runtimeRevision;
  entry.runtime.verifyRuntime = async () => ({ ...await verify(), runtimeRevision });
  const adapter = await createPiMultiReadOnlyAdapter({ featureDir, routes: [entry] });
  await adapter.discoverModelOptions();
  const ready = await adapter.readinessCheck();
  const session = await adapter.createSession({ childId: "drift", targetMode: "read-only", target: "/workspace",
    onPromptResponse: (value) => answered.push(value), selection: { modelId: "xai/grok-4.5", effortId: "max",
      runtimeRevision: ready.runtimeRevision, catalogRevision: ready.catalogRevision } });
  await assertRuntimeChangeStopsSession(adapter, { childId: "drift", ...session }, {
    change: (revision) => { runtimeRevision = revision; }, prompts: () => answered.length });
  await adapter.shutdown();
});

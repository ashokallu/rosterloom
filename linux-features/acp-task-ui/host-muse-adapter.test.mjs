import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createInMemoryTransportPair } from "../../scripts/acp/in-memory-transport.mjs";
import { ScriptedAgent } from "../../scripts/acp/lab/scripted-agent.mjs";
import * as museAdapters from "./host-muse-adapter.mjs";
import { createAcpChildTaskHost, sanitizeAgentSignals } from "./host-child-task-service.mjs";
import { isBeforeTransportRefusal, witnessResume } from './host-catalog-lease.mjs';
import { createChildTaskStore } from "./child-task-store.mjs";
import { createChildTaskStore as createChildTaskStoreV2 } from "./child-task-store-v2.mjs";
import { assertBindingPersists } from "./child-task-binding.fixture.mjs";
import { assertRuntimeChangeStopsSession } from "./session-runtime.fixture.mjs";

const featureDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../scripts");
const { createMuseReadOnlyAdapter } = museAdapters;
const MODEL = "muse-wonder-full-1.0";   // contributor was retired from the Muse catalog
const REVISION = "a".repeat(64);
const EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"];

function runtime(counters = null, { reply = "MUSE_OK", stopReason = "end_turn", native = true, toolTitle = "read README.md",
  toolStatus = "in_progress", toolRawOutput = undefined, toolUpdate = 'tool_call', remoteError = null, remoteErrors = null,
  providerSnapshots = null, stderr = [], createStderr = [], failConfig = null, usageUpdates = [], holdPrompt = null } = {}) {
  const proof = { eligible: true, providerId: "meta", roleId: "muse-143-readonly-contributor",
    adapterVersion: "1.4.14", cliVersion: "1.4.3", runtimeIdentityVerified: true,
    confinementVerified: true, providerEgressVerified: true, runtimeRevision: REVISION };
  const offered = (native ? ["muse-spark-1.3", "muse-wonder-1.0", MODEL] : ["muse-spark-1.3"]).map(id => ({ id, label: id,
    effortOptions: EFFORTS.map((id) => ({ id, label: id })) }));
  return {
    verifyRuntime: async () => proof,
    probeModelOptions: async () => ({ providerId: "meta", modelOptions: offered, acpCatalogSnapshotVerified: true,
      cleanupComplete: true, providerEgress: { connectAuthority: "api.meta.ai:443", acceptedConnections: 0, evidence: [],
        rejectedAuthorities: 0, closed: true, socketRemoved: true },
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() },
      runtimeRevision: REVISION }),
    createConfinedInstance: async ({ target, modelId, effortId, requestEffortId, projectRoot = null }) => {
      counters?.created.push({ target, modelId, effortId, requestEffortId });
      const pair = createInMemoryTransportPair();
      pair.client.onLocalWrite = () => {};
      let stderrObserver;
      const pendingCreateStderr = [...createStderr];
      // Mirror the real stdio transport: one handler, second install throws.
      pair.client.onSensitiveStderr = handler => {
        if (stderrObserver) throw new Error('sensitive stderr observer is unavailable');
        stderrObserver = handler;
        for (const chunk of pendingCreateStderr.splice(0)) handler(chunk);
      };
      const current = { model: modelId, thought_level: "max" };
      let promptIndex = 0, providerIndex = 0;
      const selections = () => [
        { id: "model", name: "Model", type: "select", currentValue: current.model,
          options: [{ value: modelId, name: "Muse" }] },
        { id: "thought_level", name: "Reasoning effort", type: "select", currentValue: current.thought_level,
          options: EFFORTS.map((id) => ({ value: id, name: id })) },
      ];
      const agent = new ScriptedAgent(pair.agent, { handlers: {
        "session/new"(frame, scripted) { scripted.sendResult(frame.id, { sessionId: "muse-session", configOptions: selections() }); },
        "session/resume"(frame, scripted) { scripted.sendResult(frame.id, { configOptions: selections() }); },
        "session/set_config_option"(frame, scripted) {
          if (failConfig) {
            scripted.sendRaw({ jsonrpc: "2.0", id: frame.id, error: {
              code: -32602, message: failConfig.message ?? "Unknown session",
              ...(failConfig.data ? { data: failConfig.data } : {}),
            } });
            return;
          }
          current[frame.params.configId] = frame.params.value;
          scripted.sendResult(frame.id, { configOptions: selections() });
        },
        "session/close"(frame, scripted) { scripted.sendResult(frame.id, {}); },
        "session/prompt"(frame, scripted) {
          counters?.prompts?.push({ modelId, effortId });
          for (const chunk of stderr) stderrObserver?.(chunk);
          for (const museUsage of usageUpdates) scripted.sendNotification('session/update', { sessionId: 'muse-session',
            update: { sessionUpdate: 'session_info_update', _meta: { museUsage } } });
          scripted.sendNotification("session/update", { sessionId: "muse-session",
            update: { sessionUpdate: toolUpdate, toolCallId: "t1", title: toolTitle, kind: "read", status: toolStatus,
              ...(toolRawOutput === undefined ? {} : { rawOutput: toolRawOutput }) } });
          scripted.sendNotification("session/update", { sessionId: "muse-session",
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply } } });
          // A held turn stays open so the live lane can be observed while the
          // request is still running.
          if (holdPrompt) { holdPrompt(frame, scripted); return; }
          const error = remoteErrors ? remoteErrors[promptIndex++] : remoteError;
          if (error) scripted.sendRaw({ jsonrpc: '2.0', id: frame.id, error });
          else scripted.sendResult(frame.id, { stopReason });
        },
      } });
      return { transport: pair.client,
        ...(providerSnapshots ? { providerSnapshot: () => providerSnapshots[providerIndex++],
          revokeProvider: () => { assert.equal(providerIndex, 2, 'capture the failure before revoking active streams'); } } : {}),
        attestContainment: async () => ({ workspace: projectRoot ? "project-readonly" : "empty-readonly",
          repositoryMounted: projectRoot !== null, tools: projectRoot ? "project-read" : "denied", directNetwork: "unavailable" }),
        cleanup: async () => {
          agent.assertHealthy();
          counters?.cleaned.push(modelId);
          return { status: "CONFIRMED_EMPTY", runRootRemoved: true, credentialRemoved: true,
            providerEgress: { closed: true, socketRemoved: true } };
        } };
    },
    shutdown: async () => ({ confirmedEmpty: true, remainingOwnedInstances: 0 }),
  };
}

async function adapterWith(counters, options) {
  const rt = runtime(counters, options);
  return createMuseReadOnlyAdapter({ featureDir, runtimeRevision: REVISION, verifyRuntime: rt.verifyRuntime,
    createConfinedInstance: rt.createConfinedInstance, probeModelOptions: rt.probeModelOptions, shutdownRuntime: rt.shutdown });
}

test('Muse direct target needs host checkout proof across follow-ups', async () => {
  const rt = runtime(), tuple = { modelId: MODEL, effortId: 'max' };
  const adapter = await createMuseReadOnlyAdapter({ featureDir, runtimeRevision: REVISION,
    verifyRuntime: rt.verifyRuntime, probeModelOptions: rt.probeModelOptions, shutdownRuntime: rt.shutdown,
    createConfinedInstance: async input => {
      assert.equal(typeof input.verifyCurrentCheckout, 'function');
      const instance = await rt.createConfinedInstance(input);
      instance.attestContainment = async () => ({ workspace: 'current-checkout', repositoryMounted: true,
        tools: 'project-file-write-shell', directNetwork: 'unavailable', gitMetadataReadOnly: true, checkoutPath: input.target });
      return instance;
    } });
  try {
    await adapter.discoverModelOptions(); const ready = await adapter.readinessCheck();
    const proof = { checkoutPath: '/fixture/project' };
    assert.deepEqual(await adapter.resolveTarget({ targetMode: 'current-branch', checkoutWriterProof: proof }), { target: proof.checkoutPath });
    const request = { childId: 'direct', targetMode: 'current-branch', target: proof.checkoutPath,
      projectRoot: proof.checkoutPath, checkoutWriterProof: proof,
      selection: { ...tuple, runtimeRevision: REVISION, catalogRevision: ready.catalogRevision } };
    await assert.rejects(adapter.createSession(request), /target or identity/);
    const session = await adapter.createSession({ ...request, verifyCurrentCheckout: async () => proof });
    const first = await adapter.sendMessage({ childId: request.childId, ...session, text: 'first',
      verifyCurrentCheckout: async () => proof });
    assert.equal(first.turnComplete, true);
    const followUp = await adapter.sendMessage({ childId: request.childId, sessionId: session.sessionId,
      jobId: first.nextJobId, text: 'follow-up', verifyCurrentCheckout: async () => proof });
    assert.equal(followUp.turnComplete, true);
  } finally { assert.equal((await adapter.shutdown()).confirmedEmpty, true); }
});

test("the Muse model options carry the advertised context limit of the model", async t => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), "muse-context-limit-"));
  const host = createAcpChildTaskHost({ rootDir, storeFactory: createChildTaskStore });
  const rt = runtime();
  const withLimit = limit => async () => {
    const catalog = await rt.probeModelOptions();
    return { ...catalog, modelOptions: catalog.modelOptions.map(model =>
      model.id === MODEL ? { ...model, contextLimit: limit } : model) };
  };
  const adapter = await createMuseReadOnlyAdapter({ featureDir, runtimeRevision: REVISION,
    verifyRuntime: rt.verifyRuntime, shutdownRuntime: rt.shutdown,
    probeModelOptions: withLimit(1007997), createConfinedInstance: rt.createConfinedInstance });
  try {
    host.registerAgentAdapter(adapter);
    // The host recomputes the revision from the published model options, so
    // the adapter's revision and the host's have to agree on a catalog that
    // carries the limit.
    const refreshed = await host.refreshAgentModels({ kind: "muse" });
    assert.equal(refreshed.ok, true, refreshed.error);
    const row = (await host.eligibleAgents()).json.agents.find(({ kind }) => kind === "muse");
    assert.equal(row.eligible, true, "the host admits the catalog that carries the limit");
    assert.equal(row.modelOptions.find(model => model.id === MODEL).contextLimit, 1007997,
      "the limit of the model reaches the panel");
  } finally {
    await host.shutdown();
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("expired Muse discovery refreshes the unchanged selection for read and writable sessions", async t => {
  let now = Date.now(); t.mock.method(Date, "now", () => now);
  for (const targetMode of ["read-only", "isolated-worktree"]) {
    const counters = { created: [], cleaned: [] }, rt = runtime(counters);
    let probes = 0;
    const adapter = await createMuseReadOnlyAdapter({ featureDir, runtimeRevision: REVISION,
      verifyRuntime: rt.verifyRuntime, shutdownRuntime: rt.shutdown,
      probeModelOptions: async () => {
        probes++; const catalog = await rt.probeModelOptions();
        return { ...catalog, modelDiscovery: { ...catalog.modelDiscovery, observedAt: new Date(now).toISOString() } };
      },
      createConfinedInstance: async input => {
        const instance = await rt.createConfinedInstance(input);
        if (targetMode === "isolated-worktree") instance.attestContainment = async () => ({
          workspace: "isolated-writable", repositoryMounted: true, tools: "project-file-write-shell",
          directNetwork: "unavailable", gitMetadataReadOnly: true, clonePath: input.target });
        return instance;
      } });
    try {
      await adapter.discoverModelOptions(); const ready = await adapter.readinessCheck();
      now += 10 * 60_000 + 1;
      assert.equal((await adapter.readinessCheck()).status, "model-discovery-required");
      const session = await adapter.createSession({ childId: "expired", targetMode,
        target: targetMode === "read-only" ? "/workspace" : "/fixture/clone",
        ...(targetMode === "isolated-worktree" ? { projectRoot: "/fixture/project", worktree: {
          lifecycleState: "active", path: "/fixture/clone", sourcePath: "/fixture/project" } } : {}),
        selection: { modelId: MODEL, effortId: "max", catalogRevision: ready.catalogRevision, runtimeRevision: REVISION } });
      assert.equal(session.model, MODEL); assert.equal(probes, 2);
      assert.equal(counters.created.length, 1);
      assert.equal((await adapter.readinessCheck()).catalogRevision, ready.catalogRevision);
    } finally { assert.equal((await adapter.shutdown()).confirmedEmpty, true); }
  }
});

test("expired Muse discovery still refuses catalog drift, unproved refresh, and changed admission before creation", async t => {
  let now = Date.now(); t.mock.method(Date, "now", () => now);
  for (const failure of ["catalog-drift", "unproved-refresh", "changed-admission"]) {
    const counters = { created: [], cleaned: [] }, rt = runtime(counters);
    let probes = 0, changed = false;
    const adapter = await createMuseReadOnlyAdapter({ featureDir, runtimeRevision: REVISION,
      verifyRuntime: async () => ({ ...await rt.verifyRuntime(),
        ...(changed && failure === "changed-admission" ? { runtimeRevision: "b".repeat(64) } : {}) }),
      createConfinedInstance: rt.createConfinedInstance, shutdownRuntime: rt.shutdown,
      probeModelOptions: async () => {
        probes++; const catalog = await rt.probeModelOptions();
        return { ...catalog, modelDiscovery: { ...catalog.modelDiscovery, observedAt: new Date(now).toISOString() },
          ...(changed && failure === "catalog-drift" ? { modelOptions: catalog.modelOptions.map(m => ({ ...m, label: "changed" })) } : {}),
          ...(changed && failure === "unproved-refresh" ? { cleanupComplete: false } : {}) };
      } });
    try {
      await adapter.discoverModelOptions(); const ready = await adapter.readinessCheck();
      now += 10 * 60_000 + 1; changed = true;
      await assert.rejects(adapter.createSession({ childId: "expired", targetMode: "read-only", target: "/workspace",
        selection: { modelId: MODEL, effortId: "max", catalogRevision: ready.catalogRevision, runtimeRevision: REVISION } }),
      /Muse runtime, owner selection, or catalog changed/);
      assert.equal(counters.created.length, 0);
      assert.equal(probes, failure === "changed-admission" ? 1 : 2);
    } finally { assert.equal((await adapter.shutdown()).confirmedEmpty, true); }
  }
});

// Observed live 2026-10-02: Muse's tool display text (tool name plus up to 200
// characters of arguments) exceeded the store's 120-character progress bound,
// so the host refused the finished turn and the child needed reconciliation.
test("a long Muse tool title yields bounded progress the child store accepts", async () => {
  const adapter = await adapterWith(null, { toolTitle: "read " + "/workspace/".repeat(30) + "README.md" });
  await adapter.discoverModelOptions();
  const ready = await adapter.readinessCheck();
  const progress = [];
  const session = await adapter.createSession({ childId: "muse-long-title", targetMode: "read-only", target: "/workspace",
    selection: { modelId: MODEL, effortId: "max", runtimeRevision: ready.runtimeRevision, catalogRevision: ready.catalogRevision },
    onProgress: (entry) => progress.push(entry) });
  const result = await adapter.sendMessage({ childId: "muse-long-title", sessionId: session.sessionId, jobId: session.jobId, text: "hello" });
  assert.equal(result.turnComplete, true);
  assert.ok(progress.length > 0);
  for (const entry of progress) {
    assert.equal(entry.title, "Agent tool call");
    assert.equal(entry.toolCallEvent, "tool_call");
    assert.ok(entry.title.length <= 120 && /^[a-z_]{1,32}$/.test(entry.status));
  }
  assert.equal((await adapter.shutdown()).confirmedEmpty, true);
});

test('Muse preserves reported token counts, measured request speed and estimated cost', async () => {
  const adapter = await adapterWith(null, { usageUpdates: [{
    promptTokens: 1000, outputTokens: 200, cacheReadTokens: 600, cacheWriteTokens: 100,
    cost: { usd: 0.0123, partial: false }, requestOutputTokens: 200,
    requestReasoningTokens: 80, requestCachedTokens: 600, requestCacheReadTokens: 600, durationMs: 2000,
  }] });
  try {
    await adapter.discoverModelOptions();
    const ready = await adapter.readinessCheck();
    const responses = [];
    const session = await adapter.createSession({ childId: 'muse-usage', targetMode: 'read-only', target: '/workspace',
      onPromptResponse: value => responses.push(value),
      selection: { modelId: MODEL, effortId: 'max', runtimeRevision: ready.runtimeRevision, catalogRevision: ready.catalogRevision } });
    const result = await adapter.sendMessage({ childId: 'muse-usage', ...session, text: 'usage' });
    assert.deepEqual({ input: result.usageCaptured.tokens.inputTokens, output: result.usageCaptured.tokens.outputTokens,
      reasoning: result.usageCaptured.tokens.reasoningTokens, read: result.usageCaptured.tokens.cacheReadTokens,
      write: result.usageCaptured.tokens.cacheWriteTokens },
    { input: 300, output: 200, reasoning: 80, read: 600, write: 100 });
    assert.equal(result.usageCaptured.speed.meanTokensPerSecond, 140);
    // Muse reports its reasoning beside its output, so the non-reasoning
    // count is the output count itself: 200 tokens over the same 2 s window.
    assert.equal(result.usageCaptured.speed.meanNonReasoningTokensPerSecond, 100);
    assert.equal(result.usageCaptured.speed.nonReasoningRequestCount, 1);
    assert.equal(result.usageCaptured.speed.method, 'muse-request-duration-v1');
    assert.equal(result.usageUsd, 0.0123);
    assert.equal(result.usageSource, 'estimated');
    assert.equal(responses.length, 1);
    assert.equal(responses[0].wireStopReason, 'end_turn');
  } finally { await adapter.shutdown(); }
});

test('the Muse live lane reports token counts and request rate while the turn is still running', async () => {
  let release;
  const adapter = await adapterWith(null, { usageUpdates: [{
    promptTokens: 1000, outputTokens: 200, cacheReadTokens: 600, cacheWriteTokens: 100,
    requestOutputTokens: 200, requestReasoningTokens: 80, requestCachedTokens: 600,
    requestCacheReadTokens: 600, durationMs: 2000,
  }], holdPrompt: (frame, scripted) => { release = () => scripted.sendResult(frame.id, { stopReason: 'end_turn' }); } });
  try {
    await adapter.discoverModelOptions();
    const ready = await adapter.readinessCheck();
    const session = await adapter.createSession({ childId: 'muse-live', targetMode: 'read-only', target: '/workspace',
      selection: { modelId: MODEL, effortId: 'max', runtimeRevision: ready.runtimeRevision, catalogRevision: ready.catalogRevision } });
    assert.equal(adapter.liveUsage({ childId: 'muse-live' }), null,
      'a session that measured no request reports nothing rather than a zero rate');
    const turn = adapter.sendMessage({ childId: 'muse-live', ...session, text: 'usage' });
    let live = null;
    for (let attempt = 0; attempt < 100 && live === null; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 10));
      live = adapter.liveUsage({ childId: 'muse-live' });
    }
    assert.ok(live, 'the live lane reports the rate while the turn runs');
    assert.equal(live.speed.method, 'muse-request-duration-v1');
    assert.equal(live.speed.source, 'agent-session');
    assert.equal(live.speed.requestCount, 1, 'the running request is counted once');
    assert.equal(live.speed.meanTokensPerSecond, 140);
    assert.deepEqual({ input: live.tokens?.inputTokens, output: live.tokens?.outputTokens,
      reasoning: live.tokens?.reasoningTokens, read: live.tokens?.cacheReadTokens,
      write: live.tokens?.cacheWriteTokens },
    { input: 300, output: 200, reasoning: 80, read: 600, write: 100 });
    assert.deepEqual(adapter.liveUsage({ childId: 'muse-live' }).tokens, live.tokens,
      'repeated sampling must not count the same usage twice');
    release();
    release = null;
    const result = await turn;
    assert.equal(result.turnComplete, true);
    // The settled measurement is the same one the live lane reported.
    assert.equal(result.usageCaptured.speed.requestCount, 1);
    assert.equal(result.usageCaptured.speed.meanTokensPerSecond, 140);
    assert.deepEqual(result.usageCaptured.tokens, live.tokens);

    const followUp = adapter.sendMessage({ childId: 'muse-live', ...session, jobId: result.nextJobId, text: 'follow up' });
    let nextLive = null;
    for (let attempt = 0; attempt < 100 && nextLive?.tokens?.reasoningTokens !== 160; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 10));
      nextLive = adapter.liveUsage({ childId: 'muse-live' });
    }
    assert.equal(nextLive?.tokens?.reasoningTokens, 160, 'a follow-up adds only its new reasoning');
    assert.equal(nextLive?.speed?.requestCount, 2);
    assert.equal(adapter.liveUsage({ childId: 'muse-live' }).tokens.reasoningTokens, 160);
    release();
    release = null;
    const nextResult = await followUp;
    assert.deepEqual(nextResult.usageCaptured.tokens, nextLive.tokens);
  } finally { release?.(); await adapter.shutdown(); }
});

test('Muse reports live counts even when a request has no usable timing or cache split', async () => {
  let release;
  const adapter = await adapterWith(null, { usageUpdates: [{ promptTokens: 1000, outputTokens: 200,
    cacheReadTokens: 0, cacheWriteTokens: 0, requestCachedTokens: 600,
    requestOutputTokens: 200, requestReasoningTokens: 80 }],
  holdPrompt: (frame, scripted) => { release = () => scripted.sendResult(frame.id, { stopReason: 'end_turn' }); } });
  try {
    await adapter.discoverModelOptions();
    const ready = await adapter.readinessCheck();
    const session = await adapter.createSession({ childId: 'muse-live-untimed', targetMode: 'read-only', target: '/workspace',
      selection: { modelId: MODEL, effortId: 'max', runtimeRevision: ready.runtimeRevision, catalogRevision: ready.catalogRevision } });
    const turn = adapter.sendMessage({ childId: 'muse-live-untimed', ...session, text: 'usage' });
    let live = null;
    for (let attempt = 0; attempt < 100 && live === null; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 10));
      live = adapter.liveUsage({ childId: 'muse-live-untimed' });
    }
    assert.equal(live?.tokens?.inputTokens, null);
    assert.equal(live?.tokens?.cacheReadTokens, null);
    assert.equal(live?.tokens?.outputTokens, 200);
    assert.equal(live?.tokens?.reasoningTokens, 80);
    assert.equal(live?.speed, undefined);
    release();
    release = null;
    assert.deepEqual((await turn).usageCaptured.tokens, live.tokens);
  } finally { release?.(); await adapter.shutdown(); }
});

test('Muse live token counts reach both host detail and list while the turn runs', async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'muse-host-live-'));
  const host = createAcpChildTaskHost({ rootDir, storeFactory: createChildTaskStore, liveUsageIntervalMs: 25 });
  let release, sending;
  try {
    const rt = runtime(null, { usageUpdates: [{ promptTokens: 1000, outputTokens: 200,
      cacheReadTokens: 600, cacheWriteTokens: 100, requestOutputTokens: 200,
      requestReasoningTokens: 80, requestCachedTokens: 600, requestCacheReadTokens: 600, durationMs: 2000 }],
    holdPrompt: (frame, scripted) => { release = () => scripted.sendResult(frame.id, { stopReason: 'end_turn' }); } });
    const adapter = await createMuseReadOnlyAdapter({ featureDir, runtimeRevision: REVISION,
      verifyRuntime: rt.verifyRuntime, probeModelOptions: rt.probeModelOptions, shutdownRuntime: rt.shutdown,
      createConfinedInstance: async options => {
        await mkdir(path.join(rootDir, 'session-homes', options.priorChildId ?? options.childId, 'sessions'),
          { recursive: true, mode: 0o700 });
        return rt.createConfinedInstance(options);
      } });
    host.registerAgentAdapter(adapter);
    assert.equal((await host.refreshAgentModels({ kind: 'muse' })).ok, true);
    const row = (await host.eligibleAgents()).json.agents.find(agent => agent.kind === 'muse');
    const params = { conversationId: 'muse-live-parent', agentKind: 'muse', targetMode: 'read-only',
      agentConfig: { kind: 'muse', modelId: MODEL, effortId: 'max',
        catalogRevision: row.catalogRevision, runtimeRevision: row.runtimeRevision }, message: 'usage' };
    const granted = await host.commitOwnerDirectSend(params);
    assert.equal(granted.ok, true, granted.error);
    sending = host.send({ ...params, ownerDirectToken: granted.json.ownerDirectToken });
    let listed;
    for (let attempt = 0; attempt < 200 && !listed?.usageLive?.tokens; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 10));
      const result = await host.list({ conversationId: params.conversationId });
      listed = result.json.children[0];
    }
    assert.equal(listed?.usageLive?.tokens?.inputTokens, 300);
    assert.equal(listed.usageLive.tokens.outputTokens, 200);
    assert.equal(listed.usageLive.tokens.reasoningTokens, 80);
    assert.equal(listed.usageLive.speed.meanTokensPerSecond, 140);
    assert.equal(listed.usageLive.speed.tokens, undefined);
    const detail = await host.read({ conversationId: params.conversationId, childId: listed.childId });
    assert.deepEqual(detail.json.child.usageLive.tokens, listed.usageLive.tokens);
    release();
    release = null;
    assert.equal((await sending).ok, true);
  } finally {
    release?.();
    if (sending) await sending.catch(() => {});
    await host.shutdown();
    await rm(rootDir, { recursive: true, force: true });
  }
});

test('Muse retains usage evidence if a turn fails after receiving it', async () => {
  const adapter = await adapterWith(null, { reply: 'x'.repeat(65537), usageUpdates: [{
    promptTokens: 1000, outputTokens: 200, cacheReadTokens: 600, cacheWriteTokens: 100,
    cost: { usd: 0.0123, partial: false }, requestOutputTokens: 200,
    requestReasoningTokens: 80, requestCachedTokens: 600, requestCacheReadTokens: 600, durationMs: 2000,
  }] });
  try {
    await adapter.discoverModelOptions();
    const ready = await adapter.readinessCheck();
    const session = await adapter.createSession({ childId: 'muse-failed-usage', targetMode: 'read-only', target: '/workspace',
      selection: { modelId: MODEL, effortId: 'max', runtimeRevision: ready.runtimeRevision, catalogRevision: ready.catalogRevision } });
    await assert.rejects(adapter.sendMessage({ childId: 'muse-failed-usage', ...session, text: 'usage' }), error => {
      assert.match(error.message, /response exceeded its message bound/);
      assert.equal(error.usageCaptured.tokens.inputTokens, 300);
      assert.equal(error.usageCaptured.speed.meanTokensPerSecond, 140);
      assert.equal(error.usageCaptured.cost.amount, 0.0123);
      return true;
    });
  } finally { await adapter.shutdown(); }
});

test('Muse does not invent an uncached input when the provider omits its cache split', async () => {
  const adapter = await adapterWith(null, { usageUpdates: [{ promptTokens: 1000, outputTokens: 200,
    cacheReadTokens: 0, cacheWriteTokens: 0, requestCachedTokens: 600,
    requestOutputTokens: 200, requestReasoningTokens: 80, durationMs: 2000 }] });
  try {
    await adapter.discoverModelOptions(); const ready = await adapter.readinessCheck();
    const session = await adapter.createSession({ childId: 'muse-unsplit-cache', targetMode: 'read-only', target: '/workspace',
      selection: { modelId: MODEL, effortId: 'max', runtimeRevision: ready.runtimeRevision, catalogRevision: ready.catalogRevision } });
    const result = await adapter.sendMessage({ childId: 'muse-unsplit-cache', ...session, text: 'usage' });
    assert.equal(result.usageCaptured.tokens.inputTokens, null);
    assert.equal(result.usageCaptured.tokens.cacheReadTokens, null);
    assert.equal(result.usageCaptured.tokens.outputTokens, 200);
  } finally { await adapter.shutdown(); }
});

test('Muse forwards the owner-selected diagnostics endpoint to its project runtime', async () => {
  const rt = runtime();
  const original = rt.createConfinedInstance;
  let forwarded;
  const adapter = await createMuseReadOnlyAdapter({ featureDir, runtimeRevision: REVISION,
    verifyRuntime: rt.verifyRuntime, probeModelOptions: rt.probeModelOptions, shutdownRuntime: rt.shutdown,
    createConfinedInstance: async input => { forwarded = input.diagnostics; return original(input); } });
  try {
    await adapter.discoverModelOptions(); const ready = await adapter.readinessCheck();
    const diagnostics = { request() {}, close() {} };
    await adapter.createSession({ childId: 'muse-diagnostics', targetMode: 'read-only', target: '/workspace',
      projectRoot: '/fixture/project', diagnostics,
      selection: { modelId: MODEL, effortId: 'max', runtimeRevision: ready.runtimeRevision, catalogRevision: ready.catalogRevision } });
    assert.equal(forwarded, diagnostics);
  } finally { await adapter.shutdown(); }
});

test("Muse binds the exact selection, persists it, completes a turn, and continues the session", async () => {
  const counters = { created: [], cleaned: [] };
  const adapter = await adapterWith(counters);
  await adapter.discoverModelOptions();
  const ready = await adapter.readinessCheck();
  const request = { childId: "muse-child", targetMode: "read-only", target: "/workspace",
    selection: { modelId: MODEL, effortId: "max", runtimeRevision: ready.runtimeRevision, catalogRevision: ready.catalogRevision } };
  await assert.rejects(adapter.createSession({ ...request, selection: { ...request.selection, effortId: "turbo" } }), /selection|changed/);
  await assert.rejects(adapter.createSession({ ...request, targetMode: "isolated-worktree" }), /target|identity/);
  assert.deepEqual(counters.created, []);
  const session = await adapter.createSession(request);
  assert.equal(session.provider, "meta");
  assert.equal(session.model, MODEL);
  assert.equal(session.observedEffortId, "max");
  await assertBindingPersists("muse", session);
  assert.deepEqual(counters.created, [{ target: "/workspace", modelId: MODEL, effortId: "max", requestEffortId: "max" }]);
  const progress = [];
  const result = await adapter.sendMessage({ childId: "muse-child", sessionId: session.sessionId, jobId: session.jobId, text: "hello" });
  void progress;
  assert.equal(result.turnComplete, true);
  assert.equal(result.sessionClosed, false);
  assert.ok(result.nextJobId);
  assert.deepEqual(result.messages.map(({ text }) => text), ["MUSE_OK"]);
  assert.equal(result.terminalSummary.reason, "END_TURN");
  const second = await adapter.sendMessage({ childId: "muse-child", sessionId: session.sessionId, jobId: result.nextJobId, text: "again" });
  assert.equal(second.turnComplete, true);
  const cancelled = await adapter.cancel({ childId: "muse-child", sessionId: session.sessionId, jobId: second.nextJobId });
  assert.equal(cancelled.reconciled, true);
  assert.deepEqual(counters.cleaned, [MODEL]);
  assert.equal((await adapter.shutdown()).confirmedEmpty, true);
});

test("Muse provider refusal reports the reply and keeps the session without fallback", async () => {
  const counters = { created: [], cleaned: [] };
  const adapter = await adapterWith(counters, { reply: "Provider refused.", stopReason: "refusal" });
  await adapter.discoverModelOptions();
  const ready = await adapter.readinessCheck();
  const session = await adapter.createSession({ childId: "refused", targetMode: "read-only", target: "/workspace",
    selection: { modelId: MODEL, effortId: "max", runtimeRevision: ready.runtimeRevision, catalogRevision: ready.catalogRevision } });
  const result = await adapter.sendMessage({ childId: "refused", sessionId: session.sessionId, jobId: session.jobId, text: "x" });
  assert.equal(result.turnComplete, false);
  assert.equal(result.sessionClosed, false);
  assert.equal(result.sessionRetained, true);
  assert.equal(result.terminalSummary.reason, "AGENT_REFUSAL");
  assert.deepEqual(result.messages.map(({ text }) => text), ["Provider refused."]);
  await assert.rejects(adapter.sendMessage({ childId: "refused", sessionId: session.sessionId, jobId: session.jobId, text: "retry" }), /exact idle session/);
  assert.deepEqual(counters.cleaned, []);
  const cancelled = await adapter.cancel({ childId: "refused", sessionId: session.sessionId, jobId: result.nextJobId });
  assert.equal(cancelled.reconciled, true);
  assert.deepEqual(counters.cleaned, [MODEL]);
  assert.equal((await adapter.shutdown()).confirmedEmpty, true);
});

test("Muse version differences do not disable a working installed runtime", async () => {
  const rt = runtime();
  const adapter = await createMuseReadOnlyAdapter({ featureDir, runtimeRevision: REVISION,
    verifyRuntime: async () => ({ ...await rt.verifyRuntime(), adapterVersion: '9.0.0', cliVersion: '8.0.0' }),
    createConfinedInstance: rt.createConfinedInstance, probeModelOptions: rt.probeModelOptions, shutdownRuntime: rt.shutdown });
  try {
    assert.equal((await adapter.discoverModelOptions()).refreshed, true);
    const ready = await adapter.readinessCheck();
    assert.equal(ready.eligible, true);
    assert.equal(ready.installedVersion, '9.0.0');
    assert.equal(ready.installedCliVersion, '8.0.0');
    assert.notEqual(ready.installedVersion, ready.expectedVersion);
    assert.notEqual(ready.installedCliVersion, ready.expectedCliVersion);
  } finally { assert.equal((await adapter.shutdown()).confirmedEmpty, true); }
});

test("Muse runtime revision drift refreshes discovery before dispatch", async () => {
  const rt = runtime();
  let drifted = false;
  const adapter = await createMuseReadOnlyAdapter({ featureDir, runtimeRevision: REVISION,
    verifyRuntime: async () => ({ ...await rt.verifyRuntime(), runtimeRevision: drifted ? "c".repeat(64) : REVISION }),
    createConfinedInstance: rt.createConfinedInstance, probeModelOptions: rt.probeModelOptions, shutdownRuntime: rt.shutdown });
  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  const ready = await adapter.readinessCheck();
  assert.equal(ready.eligible, true);
  drifted = true;
  const after = await adapter.readinessCheck();
  assert.equal(after.eligible, false);
  assert.equal(after.status, "model-discovery-required");
  await assert.rejects(adapter.createSession({ childId: "drift", targetMode: "read-only", target: "/workspace",
    selection: { modelId: MODEL, effortId: "max", runtimeRevision: ready.runtimeRevision, catalogRevision: ready.catalogRevision } }), /changed/);
  assert.equal((await adapter.shutdown()).confirmedEmpty, true);
});

test("Muse public host catalog selection reaches the adapter and completes a granted turn", async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), "muse-host-catalog-"));
  const host = createAcpChildTaskHost({ rootDir, storeFactory: createChildTaskStore });
  const counters = { created: [], cleaned: [] };
  try {
    const rt = runtime(counters);
    const adapter = await createMuseReadOnlyAdapter({ featureDir, runtimeRevision: REVISION,
      verifyRuntime: rt.verifyRuntime, probeModelOptions: rt.probeModelOptions, shutdownRuntime: rt.shutdown,
      createConfinedInstance: async options => {
        await mkdir(path.join(rootDir, 'session-homes', options.priorChildId ?? options.childId, 'sessions'),
          { recursive: true, mode: 0o700 });
        return rt.createConfinedInstance(options);
      } });
    host.registerAgentAdapter(adapter);
    const refreshed = await host.refreshAgentModels({ kind: "muse" });
    assert.equal(refreshed.ok, true, refreshed.error);
    const row = (await host.eligibleAgents()).json.agents.find(({ kind }) => kind === "muse");
    const config = { kind: "muse", modelId: MODEL, effortId: "max",
      catalogRevision: row.catalogRevision, runtimeRevision: row.runtimeRevision };
    const selection = { conversationId: "muse-catalog-parent", agentKinds: ["muse"], agentConfigs: [config] };
    const prepared = await host.prepareGrant(selection);
    assert.equal(prepared.ok, true, prepared.error);
    const committed = await host.grantCommit({ ...selection, threadId: selection.conversationId,
      turnId: "muse-catalog-turn", intentId: prepared.json.intentId });
    assert.equal(committed.ok, true, committed.error);
    const sent = await host.codexSend({ conversationId: selection.conversationId,
      sourceThreadId: selection.conversationId, sourceTurnId: "muse-catalog-turn", sourceHostId: "local", sourceCallId: "catalog-send",
      agentKind: "muse", targetMode: "read-only", modelId: MODEL, effortId: "max", message: "Reply with MUSE_OK" });
    assert.equal(sent.ok, true, sent.error);
    const child = (await host.read({ conversationId: selection.conversationId, childId: sent.json.childId })).json.child;
    assert.equal(child.binding.observedModelId, MODEL);
    assert.equal(child.binding.observedEffortId, "max");
    assert.match(child.binding.sessionHomeIdentity, /^[0-9]+:[0-9]+$/);
    assert.equal(child.messages.find(({ actor }) => actor === "agent")?.text, "MUSE_OK");
    assert.equal(counters.created.length, 1);
  } finally {
    assert.equal((await host.shutdown()).confirmedEmpty, true);
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("Muse forces fresh verification on discovery only, never on the open path", async () => {
  const counters = { created: [], cleaned: [] }, rt = runtime(counters);
  const freshFlags = [];
  const adapter = await createMuseReadOnlyAdapter({ featureDir, runtimeRevision: REVISION,
    verifyRuntime: async (options) => { freshFlags.push(options?.fresh === true); return rt.verifyRuntime(options); },
    createConfinedInstance: rt.createConfinedInstance, probeModelOptions: rt.probeModelOptions,
    shutdownRuntime: rt.shutdown });
  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  assert.ok(freshFlags.some(Boolean), "discovery must force at least one fresh verification");
  freshFlags.length = 0;
  const ready = await adapter.readinessCheck();
  assert.equal(ready.eligible, true);
  const selection = { runtimeRevision: ready.runtimeRevision, catalogRevision: ready.catalogRevision,
    modelId: MODEL, effortId: "max" };
  const session = await adapter.createSession({ childId: "fresh-pin", targetMode: "read-only",
    target: "/workspace", selection });
  const result = await adapter.sendMessage({ childId: "fresh-pin", sessionId: session.sessionId,
    jobId: session.jobId, text: "prove the path verified" });
  assert.equal(result.turnComplete, true);
  assert.ok(freshFlags.length >= 3, "every open step must still verify");
  assert.equal(freshFlags.some(Boolean), false,
    "admission, session creation, and pre-prompt checks must reuse the proof window, never force fresh");
  assert.equal((await adapter.shutdown()).confirmedEmpty, true);
});

test('failed Muse turns retain bounded failure shapes from tool outputs and stderr', async () => {
  const counters = { created: [], cleaned: [] };
  const rt = runtime(counters, { native: true, stopReason: 'remote_error', toolStatus: 'failed',
    toolRawOutput: { error: 'provider returned 429 too many requests', requestId: 'r-1' } });
  const adapter = await createMuseReadOnlyAdapter({ featureDir,
    runtimeRevision: REVISION,
    verifyRuntime: async () => ({ ...await rt.verifyRuntime(), adapterVersion: '1.4.14', cliVersion: '1.4.3' }),
    probeModelOptions: async () => ({ ...await rt.probeModelOptions(),
      modelOptions: [{ id: 'muse-wonder-full-1.0', label: 'Muse', effortOptions: [{ id: 'max', label: 'Max' }] }] }),
    createConfinedInstance: rt.createConfinedInstance, shutdownRuntime: rt.shutdown });
  try {
    await adapter.discoverModelOptions();
    const ready = await adapter.readinessCheck();
    const session = await adapter.createSession({ childId: 'muse-failure', targetMode: 'read-only', target: '/workspace',
      selection: { modelId: 'muse-wonder-full-1.0', effortId: 'max',
        runtimeRevision: ready.runtimeRevision, catalogRevision: ready.catalogRevision } });
    const result = await adapter.sendMessage({ childId: 'muse-failure', sessionId: session.sessionId,
      jobId: session.jobId, text: 'probe' });
    assert.equal(result.turnComplete, false);
    const signals = result.failureSignals;
    assert.equal(signals.calls.length, 1);
    assert.equal(signals.calls[0].shape.classification, 'rate-limit');
    assert.ok(signals.calls[0].shape.bytes > 0 && /^[a-f0-9]{64}$/.test(signals.calls[0].shape.sha256));
    assert.ok(/^[a-f0-9]{64}$/.test(signals.calls[0].callId));
    assert.equal(signals.stderr, null, 'no stderr was emitted');
    assert.equal(JSON.stringify(signals).includes('429'), false, 'raw provider text never persists');
    assert.equal(JSON.stringify(signals).includes('too many requests'), false);
  } finally { assert.equal((await adapter.shutdown()).confirmedEmpty, true); }
});

test('agent failure signals are bounded and never carry raw text', () => {
  const hostile = { calls: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(i => ({
    callId: 'x'.repeat(64 - i), kind: 'read'.repeat(50),
    shape: { kind: 'string', bytes: -1, sha256: 'not-a-hash', classification: 'z'.repeat(99),
      text: 'LEAK 429 too many requests' } })),
    stderr: { bytes: Number.MAX_SAFE_INTEGER + 1, tailBytes: -5, sha256: 'LEAK',
      classification: ['evil', 'x'.repeat(64)] } };
  const clean = sanitizeAgentSignals(hostile);
  assert.equal(clean.calls.length, 8);
  assert.ok(clean.calls.every(call => call.shape.bytes === null && call.shape.sha256 === null &&
    call.shape.classification === 'unknown' && call.kind === null && call.callId === null));
  assert.equal(clean.stderr.bytes, null); assert.equal(clean.stderr.tailBytes, null);
  assert.equal(clean.stderr.sha256, null); assert.equal(clean.stderr.classification, 'unknown');
  assert.equal(JSON.stringify(clean).includes('LEAK'), false, 'injected text never reaches evidence');
});

test('Muse captures the exact RPC failure and failed tool updates without leaking diagnostics', async () => {
  const rt = runtime(null, { toolUpdate: 'tool_call_update', toolStatus: 'failed',
    toolRawOutput: 'connection: ECONNRESET PRIVATE_VALUE',
    providerSnapshots: [{ requests: 1, rejectedAuthorities: 0, upstreamFailures: 0, evidence: [{ sequence: 1, status: 200 }] },
      { requests: 2, rejectedAuthorities: 1, upstreamFailures: 1, evidence: [{ sequence: 1, status: 200 },
        { sequence: 2, status: 429, parseComplete: true, error: { code: 'rate_limit' } }] }],
    remoteError: { code: -32000, message: '429 too many requests PRIVATE_VALUE',
      data: { kind: 'modelError', completion: 'failed', sessionRetained: true } } });
  const adapter = await createMuseReadOnlyAdapter({ featureDir, runtimeRevision: REVISION,
    verifyRuntime: rt.verifyRuntime, probeModelOptions: rt.probeModelOptions,
    createConfinedInstance: rt.createConfinedInstance, shutdownRuntime: rt.shutdown });
  try {
    await adapter.discoverModelOptions(); const ready = await adapter.readinessCheck();
    const session = await adapter.createSession({ childId: 'rpc-failure', targetMode: 'read-only', target: '/workspace',
      selection: { modelId: MODEL, effortId: 'max', runtimeRevision: ready.runtimeRevision,
        catalogRevision: ready.catalogRevision } });
    const result = await adapter.sendMessage({ childId: 'rpc-failure', ...session, text: 'probe' });
    assert.equal(result.turnComplete, false); assert.equal(result.sessionRetained, true);
    const signals = sanitizeAgentSignals(result.failureSignals);
    assert.equal(signals.rpc.code, -32000); assert.equal(signals.rpc.kind, 'modelError');
    assert.equal(signals.rpc.shape.classification, 'rate-limit');
    assert.equal(signals.calls[0].shape.classification, 'connection');
    assert.equal(signals.provider.requests, 1);
    assert.equal(signals.provider.responses.length, 1);
    assert.equal(signals.provider.responses[0].status, 429);
    assert.equal(signals.provider.responses[0].error.classification, 'rate-limit');
    assert.doesNotMatch(JSON.stringify(signals), /PRIVATE_VALUE|too many requests|ECONNRESET/);
  } finally { assert.equal((await adapter.shutdown()).confirmedEmpty, true); }
});

test('Muse stderr tail is byte bounded for huge chunks and clears between turns', async () => {
  const stderr = [Buffer.from('x'.repeat(65536) + '429 too many requests')];
  const rt = runtime(null, { stopReason: 'refusal', stderr });
  const adapter = await createMuseReadOnlyAdapter({ featureDir, runtimeRevision: REVISION,
    verifyRuntime: rt.verifyRuntime, probeModelOptions: rt.probeModelOptions,
    createConfinedInstance: rt.createConfinedInstance, shutdownRuntime: rt.shutdown });
  try {
    await adapter.discoverModelOptions(); const ready = await adapter.readinessCheck();
    const session = await adapter.createSession({ childId: 'stderr-bound', targetMode: 'read-only', target: '/workspace',
      selection: { modelId: MODEL, effortId: 'max', runtimeRevision: ready.runtimeRevision,
        catalogRevision: ready.catalogRevision } });
    const first = await adapter.sendMessage({ childId: 'stderr-bound', ...session, text: 'probe' });
    assert.equal(first.failureSignals.stderr.tailBytes, 8192);
    assert.equal(first.failureSignals.stderr.bytes, stderr[0].length);
    assert.equal(first.failureSignals.stderr.classification, 'rate-limit');
    assert.match(first.failureSignals.stderr.sha256, /^[a-f0-9]{64}$/);
    stderr.length = 0;
    const second = await adapter.sendMessage({ childId: 'stderr-bound', ...session,
      jobId: first.nextJobId, text: 'owner follow-up' });
    assert.equal(second.failureSignals.stderr, null, 'a prior failure cannot contaminate the next turn');
  } finally { assert.equal((await adapter.shutdown()).confirmedEmpty, true); }
});

test('create-window stderr classifies a session-map miss without free-form text', async () => {
  const counters = { created: [], cleaned: [] };
  const rt = runtime(counters, {
    native: true,
    createStderr: [Buffer.from('session/closed reason=provider_model_unavailable PRIVATE_TOKEN')],
    failConfig: { message: 'Unknown session', data: { sessionKnown: false } },
  });
  const adapter = await createMuseReadOnlyAdapter({ featureDir,
    runtimeRevision: REVISION,
    verifyRuntime: async () => ({ ...await rt.verifyRuntime(), adapterVersion: '1.4.14', cliVersion: '1.4.3' }),
    probeModelOptions: async () => ({ ...await rt.probeModelOptions(),
      modelOptions: [{ id: 'muse-wonder-1.0', label: 'Muse', effortOptions: [{ id: 'max', label: 'Max' }] }] }),
    createConfinedInstance: rt.createConfinedInstance, shutdownRuntime: rt.shutdown });
  try {
    await adapter.discoverModelOptions();
    const ready = await adapter.readinessCheck();
    await assert.rejects(adapter.createSession({
      childId: 'create-window', targetMode: 'read-only', target: '/workspace',
      selection: { modelId: 'muse-wonder-1.0', effortId: 'max',
        runtimeRevision: ready.runtimeRevision, catalogRevision: ready.catalogRevision },
    }), (error) => {
      assert.equal(error.sessionKnown, false);
      assert.equal(error.failure.createStderr.classification, 'session-state');
      assert.ok(error.failure.createStderr.bytes > 0);
      assert.match(error.failure.createStderr.sha256, /^[a-f0-9]{64}$/);
      assert.ok(error.failure.createStderr.tailBytes > 0 &&
        error.failure.createStderr.tailBytes <= 8192);
      assert.equal(error.failureSignals.stderr.classification, 'session-state');
      const dump = JSON.stringify({ failure: error.failure, signals: error.failureSignals });
      assert.equal(dump.includes('PRIVATE_TOKEN'), false, 'raw create-window stderr never persists');
      assert.equal(dump.includes('provider_model_unavailable'), false);
      assert.equal(dump.includes('session/closed'), false);
      return true;
    });
  } finally { assert.equal((await adapter.shutdown()).confirmedEmpty, true); }
});

test('Muse only rebinds an explicitly acknowledged failed terminal, and the next prompt keeps the same session', async () => {
  const rt = runtime(null, { remoteErrors: [{ code: -32000, message: 'provider failure',
    data: { completion: 'failed', sessionRetained: true, kind: 'modelError' } }, null] });
  const adapter = await createMuseReadOnlyAdapter({ featureDir, runtimeRevision: REVISION,
    verifyRuntime: rt.verifyRuntime, probeModelOptions: rt.probeModelOptions,
    createConfinedInstance: rt.createConfinedInstance, shutdownRuntime: rt.shutdown });
  try {
    await adapter.discoverModelOptions(); const ready = await adapter.readinessCheck();
    const session = await adapter.createSession({ childId: 'acknowledged', targetMode: 'read-only', target: '/workspace',
      selection: { modelId: MODEL, effortId: 'max', runtimeRevision: ready.runtimeRevision, catalogRevision: ready.catalogRevision } });
    const first = await adapter.sendMessage({ childId: 'acknowledged', ...session, text: 'first' });
    assert.equal(first.sessionRetained, true);
    assert.equal(first.failureSignals.rpc.completion, 'failed');
    assert.equal(first.failureSignals.rpc.sessionRetained, true);
    const second = await adapter.sendMessage({ childId: 'acknowledged', ...session, jobId: first.nextJobId, text: 'new owner follow-up' });
    assert.equal(second.turnComplete, true);
    assert.notEqual(second.nextJobId, first.nextJobId);
  } finally { assert.equal((await adapter.shutdown()).confirmedEmpty, true); }
});

test('Muse unproved RPC failure cannot be presented as a resumable retained session', async () => {
  const rt = runtime(null, { remoteError: { code: -32000, message: 'start uncertain', data: { completion: 'unproved' } } });
  const adapter = await createMuseReadOnlyAdapter({ featureDir, runtimeRevision: REVISION,
    verifyRuntime: rt.verifyRuntime, probeModelOptions: rt.probeModelOptions,
    createConfinedInstance: rt.createConfinedInstance, shutdownRuntime: rt.shutdown });
  try {
    await adapter.discoverModelOptions(); const ready = await adapter.readinessCheck();
    const session = await adapter.createSession({ childId: 'unproved', targetMode: 'read-only', target: '/workspace',
      selection: { modelId: MODEL, effortId: 'max', runtimeRevision: ready.runtimeRevision, catalogRevision: ready.catalogRevision } });
    const result = await adapter.sendMessage({ childId: 'unproved', ...session, text: 'probe' });
    assert.equal(result.turnComplete, false);
    assert.notEqual(result.sessionRetained, true);
    assert.equal(result.cleanupComplete, true);
    assert.equal(result.sessionClosed, true);
  } finally { assert.equal((await adapter.shutdown()).confirmedEmpty, true); }
});

test('Muse can resume a prior sessionId without a new session/new', async () => {
  const rt = runtime();
  const adapter = await createMuseReadOnlyAdapter({ featureDir, runtimeRevision: REVISION,
    verifyRuntime: rt.verifyRuntime, probeModelOptions: rt.probeModelOptions,
    createConfinedInstance: rt.createConfinedInstance, shutdownRuntime: rt.shutdown });
  try {
    await adapter.discoverModelOptions(); const ready = await adapter.readinessCheck();
    const selection = { modelId: MODEL, effortId: 'max', runtimeRevision: ready.runtimeRevision, catalogRevision: ready.catalogRevision };
    const first = await adapter.createSession({ childId: 'muse-resume-source', targetMode: 'read-only', target: '/workspace', selection });
    // The second child needs a fresh instance; the runtime fixture mints a new
    // one per call, so resume targets a new transport for the same sessionId.
    const resumed = await adapter.resumeSession({ childId: 'muse-resume-target', sessionId: first.sessionId,
      targetMode: 'read-only', target: '/workspace', selection });
    // Scripted fixture returns the same sessionId for every new; resume must
    // carry the requested id through, not mint a different one.
    assert.equal(resumed.resumed, true);
    assert.equal(resumed.resumedFromSessionId, first.sessionId);
    await assert.rejects(adapter.resumeSession({ childId: 'muse-resume-bad', sessionId: '',
      targetMode: 'read-only', target: '/workspace', selection }), /prior sessionId/);
    const staleResume = { childId: 'muse-resume-stale', sessionId: 'saved-session', targetMode: 'read-only', target: '/workspace',
      selection: { ...selection, runtimeRevision: 'f'.repeat(64) } };
    // Refused before it asked for a transport, so the host may retry the claim.
    await assert.rejects(adapter.resumeSession(staleResume), error => /owner selection, or catalog changed/.test(error.message) &&
      isBeforeTransportRefusal(error));
    // Once an accepted resume asks for its transport, a later failure is not such a refusal.
    await assert.rejects(witnessResume(async () => {
      await adapter.resumeSession({ ...staleResume, selection: selection });
      throw Error('after launch');
    })(), error => error.message === 'after launch' && !isBeforeTransportRefusal(error));
  } finally { assert.equal((await adapter.shutdown()).confirmedEmpty, true); }
});

test("a Muse session is not prompted after its installed runtime changes", async () => {
  const counters = { created: [], cleaned: [], prompts: [] };
  const rt = runtime(counters);
  let runtimeRevision = REVISION;
  const adapter = await createMuseReadOnlyAdapter({ featureDir, runtimeRevision: REVISION,
    verifyRuntime: async () => ({ ...await rt.verifyRuntime(), runtimeRevision }),
    createConfinedInstance: rt.createConfinedInstance, shutdownRuntime: rt.shutdown,
    probeModelOptions: async () => ({ ...await rt.probeModelOptions(), runtimeRevision }) });
  await adapter.discoverModelOptions();
  const ready = await adapter.readinessCheck();
  const session = await adapter.createSession({ childId: "drift", targetMode: "read-only", target: "/workspace",
    selection: { modelId: MODEL, effortId: "max", runtimeRevision: ready.runtimeRevision, catalogRevision: ready.catalogRevision } });
  await assertRuntimeChangeStopsSession(adapter, { childId: "drift", ...session }, {
    change: (revision) => { runtimeRevision = revision; }, prompts: () => counters.prompts.length });
  await adapter.shutdown();
});

async function refreshingMuse() {
  const counters = { created: [], cleaned: [] }, rt = runtime(counters);
  const state = { revision: REVISION, probe: null, onCreate: null, counters };
  const catalog = async ({ drop = null, ...changes } = {}) => {
    const observed = await rt.probeModelOptions();
    return { ...observed, runtimeRevision: state.revision, ...(drop === null ? {} :
      { modelOptions: observed.modelOptions.filter(model => model.id !== drop) }), ...changes };
  };
  const adapter = await createMuseReadOnlyAdapter({ featureDir, runtimeRevision: REVISION, shutdownRuntime: rt.shutdown,
    verifyRuntime: async () => ({ ...await rt.verifyRuntime(), runtimeRevision: state.revision }),
    probeModelOptions: () => (state.probe ?? catalog)(),
    createConfinedInstance: async options => { await state.onCreate?.(); return rt.createConfinedInstance(options); } });
  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  const ready = await adapter.readinessCheck();
  const open = childId => adapter.createSession({ childId, targetMode: "read-only", target: "/workspace",
    selection: { modelId: MODEL, effortId: "max", runtimeRevision: ready.runtimeRevision, catalogRevision: ready.catalogRevision } });
  return { adapter, state, catalog, ready, open };
}
const heldProbe = () => {
  let release, entered;
  const reached = new Promise(resolve => { entered = resolve; });
  const result = new Promise(resolve => { release = resolve; });
  return { probe: () => { entered(); return result; }, reached, release };
};

test("Muse keeps its verified models usable while a refresh is running or cannot observe any", async () => {
  const { adapter, state, catalog, ready, open } = await refreshingMuse();
  try {
    const held = heldProbe();
    state.probe = held.probe;
    const refresh = adapter.discoverModelOptions();
    await held.reached;
    const during = await adapter.readinessCheck();
    assert.equal(during.eligible, true);
    assert.equal(during.catalogRevision, ready.catalogRevision);
    assert.equal(typeof (await open("during")).sessionId, "string");
    held.release(await catalog());
    assert.equal((await refresh).refreshed, true);
    state.probe = async () => { throw Error("synthetic probe failure"); };
    await assert.rejects(adapter.discoverModelOptions(), /synthetic probe failure/u);
    assert.equal(typeof (await open("after-failure")).sessionId, "string");
  } finally { await adapter.shutdown(); }
});

test("Muse stops offering its models once a refresh contradicts them or its runtime changes", async () => {
  for (const changes of [{ cleanupComplete: false }, { runtimeRevision: "b".repeat(64) }, { drop: MODEL }]) {
    const { adapter, state, catalog, open } = await refreshingMuse();
    try {
      state.probe = () => catalog(changes);
      await adapter.discoverModelOptions();
      await assert.rejects(open("contradicted"), /catalog changed/u);
      assert.equal(state.counters.created.length, 0);
    } finally { await adapter.shutdown(); }
  }
  const { adapter, state, catalog, open } = await refreshingMuse();
  const held = heldProbe();
  try {
    state.probe = held.probe;
    const refresh = adapter.discoverModelOptions();
    await held.reached;
    state.revision = "b".repeat(64);
    await assert.rejects(open("changed-runtime"), /catalog changed/u);
    assert.equal(state.counters.created.length, 0);
    held.release(await catalog());
    assert.equal((await refresh).refreshed, false);
  } finally { await adapter.shutdown(); }
});

test("a slow Muse refresh cannot replace or clear the result of a newer one", async () => {
  for (const late of [{}, { cleanupComplete: false }]) {
    const { adapter, state, catalog } = await refreshingMuse();
    try {
      const held = heldProbe();
      state.probe = held.probe;
      const older = adapter.discoverModelOptions();
      await held.reached;
      state.probe = () => catalog({ drop: MODEL });
      assert.equal((await adapter.discoverModelOptions()).refreshed, true);
      const newest = await adapter.readinessCheck();
      held.release(await catalog(late));
      await older;
      const after = await adapter.readinessCheck();
      assert.equal(after.eligible, true);
      assert.equal(after.catalogRevision, newest.catalogRevision);
    } finally { await adapter.shutdown(); }
  }
});

test("Muse drops a starting session only when a refresh withdraws its model", async () => {
  for (const [drop, opens] of [["muse-spark-1.3", true], [MODEL, false]]) {
    const { adapter, state, catalog, open } = await refreshingMuse();
    try {
      state.onCreate = async () => {
        state.probe = () => catalog({ drop });
        assert.equal((await adapter.discoverModelOptions()).refreshed, true);
      };
      if (opens) assert.equal(typeof (await open("racing")).sessionId, "string");
      else {
        await assert.rejects(open("racing"), /catalog changed/u);
        assert.equal(state.counters.cleaned.length, 1);
      }
    } finally { await adapter.shutdown(); }
  }
});

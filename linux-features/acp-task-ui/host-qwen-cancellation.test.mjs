import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createInMemoryTransportPair } from "../../scripts/acp/in-memory-transport.mjs";
import { ScriptedAgent } from "../../scripts/acp/lab/scripted-agent.mjs";
import { createQwenAdapter } from "./host-qwen-adapter.mjs";
import { isBeforeTransportRefusal, witnessResume } from "./host-catalog-lease.mjs";

const featureDir = path.dirname(fileURLToPath(import.meta.url));
const coreDir = path.resolve(featureDir, "../../scripts/acp");

test("Qwen reconciles cancellation during post-terminal usage capture", { timeout: 10000 }, async () => {
  const revision = "a".repeat(64);
  const proof = { eligible: true, cliVersion: "fixture", runtimeRevision: revision,
    admission: { readOnlyRole: { roleId: "fixture", admittedBy: "fixture" },
      nativeTuples: [{ modelId: "qwen3.8-max", effortId: "xhigh" }] } };
  let remoteCancels = 0, promptCalls = 0, pauseBoundary = null, forwardedDiagnostics = null;
  let stopReason = "end_turn";
  const runtime = {
    configuredModels: async () => ['qwen3.8-max'],
    verifyRuntime: async () => proof,
    createConfinedTransport: async options => {
      if (options.diagnostics) forwardedDiagnostics = options.diagnostics;
      const pair = createInMemoryTransportPair();
      pair.client.onLocalWrite = () => {};
      pair.client.reap = async () => ({ status: "CONFIRMED_EMPTY", runRootRemoved: true });
      const values = { model: "qwen3.8-max(openai)", reasoning_effort: "xhigh" };
      const selections = () => Object.entries(values).map(([id, value]) => ({ id, name: id,
        type: "select", currentValue: value, options: [{ value, name: value }] }));
      new ScriptedAgent(pair.agent, { handlers: {
        initialize(frame, agent) { agent.sendResult(frame.id, { protocolVersion: 1,
          agentCapabilities: { sessionCapabilities: { close: {}, resume: {} } } }); },
        "session/new"(frame, agent) { agent.sendResult(frame.id, { sessionId: "qwen-fixture",
          configOptions: selections() }); },
        "session/resume"(frame, agent) { agent.sendResult(frame.id, { configOptions: selections() }); },
        "session/set_config_option"(frame, agent) {
          values[frame.params.configId] = frame.params.value;
          agent.sendResult(frame.id, { configOptions: selections() });
        },
        "session/prompt"(frame, agent) { promptCalls += 1; agent.sendResult(frame.id, { stopReason }); },
        "session/cancel"() { remoteCancels += 1; },
        "session/close"(frame, agent) { agent.sendResult(frame.id, {}); },
      } });
      return { transport: pair.client, confined: true, usageHome: "/fixture-qwen-home",
        requestSpeed: () => ({ meanTokensPerSecond: 75, medianTokensPerSecond: 75, requestCount: 2 }),
        revokeBrokerRequests() {}, async beginPrompt(_jobId, beforeOpen) { await pauseBoundary?.(); await beforeOpen?.(); return {}; },
        endPrompt() {}, brokerSnapshot() { return {}; } };
    },
    shutdown: async () => ({ confirmedEmpty: true }),
  };
  const adapter = await createQwenAdapter({ featureDir, coreDir, runtime });
  let releaseCapture;
  try {
    assert.equal((await adapter.discoverModelOptions()).refreshed, true);
    const ready = await adapter.readinessCheck();
    const diagnostics = { request() {}, close() {} }, responses = [];
    const session = await adapter.createSession({ childId: "qwen-capture", targetMode: "read-only",
      target: "/workspace", projectRoot: '/fixture/project', diagnostics, onPromptResponse: value => responses.push(value),
      selection: { modelId: "qwen3.8-max", effortId: "xhigh",
        runtimeRevision: revision, catalogRevision: ready.catalogRevision } });
    assert.equal(adapter.liveUsage({ childId: "missing" }), null);
    const liveRate = adapter.liveUsage({ childId: "qwen-capture" });
    assert.equal(liveRate.meanTokensPerSecond, 75);
    assert.equal(liveRate.method, "qwen-broker-v1");
    assert.equal(liveRate.source, "broker-observed");
    assert.equal(forwardedDiagnostics, diagnostics);
    let enteredCapture;
    const entered = new Promise(resolve => { enteredCapture = resolve; });
    const release = new Promise(resolve => { releaseCapture = resolve; });
    const sent = adapter.sendMessage({ ...session, childId: "qwen-capture", text: "review",
      captureUsageArtifact: async () => { enteredCapture(); await release; return { tokens: { outputTokens: 120 } }; } });
    await entered;
    const cancelling = adapter.cancel({ ...session, childId: "qwen-capture" });
    releaseCapture();
    const completed = await sent;
    assert.equal(responses.length, 1);
    assert.equal(responses[0].jobId, session.jobId);
    assert.equal(responses[0].wireStopReason, "end_turn");
    assert.equal(completed.usageCaptured.speed.method, "qwen-broker-v1");
    assert.equal(completed.usageCaptured.speed.meanTokensPerSecond, 75);
    const firstCancel = await cancelling;
    assert.equal(completed.turnComplete, true);
    assert.equal(firstCancel.cancelled, false);
    assert.equal(remoteCancels, 0, "the already terminal prompt must not receive cancel");
    const nextCancel = await adapter.cancel({ childId: "qwen-capture", sessionId: session.sessionId,
      jobId: completed.nextJobId });
    assert.equal(nextCancel.cancelled, true);
    assert.equal(nextCancel.reconciled, true);

    const sourceSession = await adapter.createSession({ childId: "qwen-artifact-capture", targetMode: "read-only",
      target: "/workspace", selection: { modelId: "qwen3.8-max", effortId: "xhigh",
        runtimeRevision: revision, catalogRevision: ready.catalogRevision } });
    const artifactSpeed = { meanTokensPerSecond: 45, medianTokensPerSecond: 45, requestCount: 1,
      method: "qwen-request-duration-v1", source: "agent-artifact", observedAt: new Date().toISOString() };
    const sourceResult = await adapter.sendMessage({ ...sourceSession, childId: "qwen-artifact-capture", text: "review",
      captureUsageArtifact: async () => ({ tokens: { outputTokens: 120 }, speed: artifactSpeed }) });
    assert.deepEqual(sourceResult.usageCaptured.speed, artifactSpeed,
      "settlement retains the same CLI measurement used by live sampling");

    stopReason = "refusal";
    const failedSession = await adapter.createSession({ childId: "qwen-failed-capture", targetMode: "read-only",
      target: "/workspace", selection: { modelId: "qwen3.8-max", effortId: "xhigh",
        runtimeRevision: revision, catalogRevision: ready.catalogRevision } });
    let failedEntered, releaseFailed;
    const failedCapture = new Promise(resolve => { failedEntered = resolve; });
    const failedRelease = new Promise(resolve => { releaseFailed = resolve; });
    const failedSend = adapter.sendMessage({ ...failedSession, childId: "qwen-failed-capture", text: "review",
      captureUsageArtifact: async () => { failedEntered(); await failedRelease; return null; } });
    await failedCapture;
    const failedCancel = adapter.cancel({ ...failedSession, childId: "qwen-failed-capture" });
    releaseFailed();
    const [failed, cleanup] = await Promise.all([failedSend, failedCancel]);
    assert.equal(failed.terminalSummary.outcome, "BLOCKED");
    assert.equal(failed.usageSpeed.method, "qwen-broker-v1");
    assert.equal(failed.usageSpeed.meanTokensPerSecond, 75);
    assert.equal(failed.cleanupComplete, true);
    assert.equal(cleanup.cancelled, false);
    assert.equal(cleanup.reconciled, true);
    assert.equal(remoteCancels, 0);

    const worktree = { path: "/fixture/worktree", lifecycleState: "active" };
    const writer = await adapter.createSession({ childId: "qwen-revoked-writer", targetMode: "isolated-worktree",
      target: worktree.path, worktree, selection: { modelId: "qwen3.8-max", effortId: "xhigh",
        runtimeRevision: revision, catalogRevision: ready.catalogRevision } });
    let enteredBoundary, releaseBoundary;
    const writerEntered = new Promise(resolve => { enteredBoundary = resolve; });
    const gate = new Promise(resolve => { releaseBoundary = resolve; });
    pauseBoundary = async () => { enteredBoundary(); await gate; };
    const countBefore = promptCalls;
    const sendingWriter = adapter.sendMessage({ ...writer, childId: "qwen-revoked-writer", text: "write" });
    await writerEntered;
    releaseBoundary();
    await sendingWriter;
    assert.equal(promptCalls, countBefore + 1, "selected workspace dispatch must reach the adapter");
  } finally {
    releaseCapture?.();
    await adapter.shutdown();
  }
});

test("Qwen reports late output and observes a rejected asynchronous persistence callback", async t => {
  const revision = "a".repeat(64), wires = [], peers = [];
  let stopReason = "end_turn";
  const runtime = {
    configuredModels: async () => ['qwen3.8-max'],
    verifyRuntime: async () => ({ eligible: true, cliVersion: "fixture", runtimeRevision: revision,
      admission: { readOnlyRole: { roleId: "fixture", admittedBy: "fixture" },
        nativeTuples: [{ modelId: "qwen3.8-max", effortId: "xhigh" }] } }),
    createConfinedTransport: async () => {
      const pair = createInMemoryTransportPair(); wires.push(pair.client); peers.push(pair.agent);
      pair.client.onLocalWrite = () => {};
      pair.client.reap = async () => { pair.client.close(); return { status: "CONFIRMED_EMPTY", runRootRemoved: true }; };
      const values = { model: "qwen3.8-max(openai)", reasoning_effort: "xhigh" };
      const selections = () => Object.entries(values).map(([id, value]) => ({ id, name: id,
        type: "select", currentValue: value, options: [{ value, name: value }] }));
      new ScriptedAgent(pair.agent, { handlers: {
        initialize(frame, agent) { agent.sendResult(frame.id, { protocolVersion: 1,
          agentCapabilities: { sessionCapabilities: { close: {}, resume: {} } } }); },
        "session/new"(frame, agent) { agent.sendResult(frame.id, { sessionId: "qwen-output-fixture", configOptions: selections() }); },
        "session/resume"(frame, agent) { agent.sendResult(frame.id, { configOptions: selections() }); },
        "session/set_config_option"(frame, agent) {
          values[frame.params.configId] = frame.params.value;
          agent.sendResult(frame.id, { configOptions: selections() });
        },
        "session/prompt"(frame, agent) {
          agent.sendNotification("session/update", { sessionId: "qwen-output-fixture", update: {
            sessionUpdate: "agent_message_chunk", content: { type: "text", text: "answer" } } });
          agent.sendResult(frame.id, { stopReason });
        },
        "session/close"(frame, agent) { agent.sendResult(frame.id, {}); },
      } });
      return { transport: pair.client, confined: true, revokeBrokerRequests() {},
        async beginPrompt(_jobId, beforeOpen) { await beforeOpen?.(); return {}; }, endPrompt() {}, brokerSnapshot() { return {}; } };
    },
    shutdown: async () => { wires.forEach(wire => wire.close()); return { confirmedEmpty: true }; },
  };
  const adapter = await createQwenAdapter({ featureDir, coreDir, runtime });
  t.after(() => adapter.shutdown());
  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  const ready = await adapter.readinessCheck();
  let resolveOutput, calls = 0; const notices = [];
  const output = new Promise(resolve => { resolveOutput = resolve; });
  const session = await adapter.createSession({ childId: "output-rejection", targetMode: "read-only", target: "/workspace",
    selection: { modelId: "qwen3.8-max", effortId: "xhigh", runtimeRevision: revision,
      catalogRevision: ready.catalogRevision }, onOutputChunk: () => ++calls === 1 ? output : Promise.reject(Error("synthetic persistence failure")),
    onUnexpectedOutput: notice => notices.push(notice) });
  const pending = adapter.sendMessage({ childId: "output-rejection", ...session, text: "first" });
  let settled = false; pending.then(() => { settled = true; }, () => { settled = true; });
  await new Promise(resolve => setImmediate(resolve));
  try { assert.equal(calls, 1); assert.equal(settled, false); } finally { resolveOutput(); }
  const first = await pending;
  assert.equal(first.turnComplete, true);
  assert.equal(calls, 1);
  peers.at(-1).send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "qwen-output-fixture",
    update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "late-private-content" } } } });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(notices, [{ reason: "BETWEEN_TURNS_OUTPUT", jobId: session.jobId }]);
  assert.equal(calls, 1);
  const followUp = await adapter.sendMessage({ childId: "output-rejection", ...session,
    jobId: first.nextJobId, text: "follow-up" });
  assert.equal(calls, 2);
  assert.equal(followUp.turnComplete, false);
  stopReason = "max_tokens";
  let resolveFailedOutput;
  const failedOutput = new Promise(resolve => { resolveFailedOutput = resolve; });
  const failedSession = await adapter.createSession({ childId: "failed-output", targetMode: "read-only", target: "/workspace",
    selection: { modelId: "qwen3.8-max", effortId: "xhigh", runtimeRevision: revision,
      catalogRevision: ready.catalogRevision }, onOutputChunk: () => failedOutput });
  const failedSend = adapter.sendMessage({ childId: "failed-output", ...failedSession, text: "test" });
  let failedSettled = false;
  failedSend.then(() => { failedSettled = true; }, () => { failedSettled = true; });
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(failedSettled, false);
  } finally { resolveFailedOutput(); }
  const failed = await failedSend;
  assert.equal(failed.turnComplete, false);
  assert.equal(failed.terminalSummary.outcome, "FAILED");
  assert.equal(failed.sessionClosed, true);
  assert.equal(failed.cleanupComplete, true);
});

test("Qwen can resume a prior sessionId without a new session/new", async () => {
  const revision = "a".repeat(64);
  const runtime = {
    configuredModels: async () => ['qwen3.8-max'],
    verifyRuntime: async () => ({ eligible: true, cliVersion: "fixture", runtimeRevision: revision,
      admission: { readOnlyRole: { roleId: "fixture", admittedBy: "fixture" },
        nativeTuples: [{ modelId: "qwen3.8-max", effortId: "xhigh" }] } }),
    createConfinedTransport: async () => {
      const pair = createInMemoryTransportPair();
      pair.client.onLocalWrite = () => {};
      pair.client.reap = async () => ({ status: "CONFIRMED_EMPTY", runRootRemoved: true });
      const values = { model: "qwen3.8-max(openai)", reasoning_effort: "xhigh" };
      const selections = () => Object.entries(values).map(([id, value]) => ({ id, name: id,
        type: "select", currentValue: value, options: [{ value, name: value }] }));
      new ScriptedAgent(pair.agent, { handlers: {
        initialize(frame, agent) { agent.sendResult(frame.id, { protocolVersion: 1,
          agentCapabilities: { sessionCapabilities: { close: {}, resume: {} } } }); },
        "session/new"(frame, agent) { agent.sendResult(frame.id, { sessionId: "qwen-resume-fixture", configOptions: selections() }); },
        "session/resume"(frame, agent) { agent.sendResult(frame.id, { configOptions: selections() }); },
        "session/set_config_option"(frame, agent) {
          values[frame.params.configId] = frame.params.value;
          agent.sendResult(frame.id, { configOptions: selections() });
        },
        "session/prompt"(frame, agent) { agent.sendResult(frame.id, { stopReason: "end_turn" }); },
        "session/close"(frame, agent) { agent.sendResult(frame.id, {}); },
      } });
      return { transport: pair.client, confined: true, revokeBrokerRequests() {},
        async beginPrompt(_jobId, beforeOpen) { await beforeOpen?.(); return {}; }, endPrompt() {}, brokerSnapshot() { return {}; } };
    },
    shutdown: async () => ({ confirmedEmpty: true }),
  };
  const adapter = await createQwenAdapter({ featureDir, coreDir, runtime });
  try {
    assert.equal((await adapter.discoverModelOptions()).refreshed, true);
    const ready = await adapter.readinessCheck();
    const selection = { modelId: "qwen3.8-max", effortId: "xhigh", runtimeRevision: revision, catalogRevision: ready.catalogRevision };
    const first = await adapter.createSession({ childId: "qwen-resume-source", targetMode: "read-only", target: "/workspace", selection });
    const resumed = await adapter.resumeSession({ childId: "qwen-resume-target", sessionId: first.sessionId,
      targetMode: "read-only", target: "/workspace", selection });
    assert.equal(resumed.resumed, true);
    assert.equal(resumed.sessionId, first.sessionId);
    const result = await adapter.sendMessage({ childId: "qwen-resume-target", ...resumed, text: "follow-up" });
    assert.equal(result.turnComplete, true);
    await assert.rejects(adapter.resumeSession({ childId: "qwen-resume-bad", sessionId: "",
      targetMode: "read-only", target: "/workspace", selection }), /prior sessionId/);
    const staleResume = { childId: "qwen-resume-stale", sessionId: "saved-session", targetMode: "read-only", target: "/workspace",
      selection: { ...selection, runtimeRevision: "f".repeat(64) } };
    // Refused before it asked for a transport, so the host may retry the claim.
    await assert.rejects(adapter.resumeSession(staleResume), error => /selection or target is stale/.test(error.message) &&
      isBeforeTransportRefusal(error));
    // Once an accepted resume asks for its transport, a later failure is not such a refusal.
    await assert.rejects(witnessResume(async () => {
      await adapter.resumeSession({ ...staleResume, selection: selection });
      throw Error('after launch');
    })(), error => error.message === 'after launch' && !isBeforeTransportRefusal(error));
  } finally { assert.equal((await adapter.shutdown()).confirmedEmpty, true); }
});

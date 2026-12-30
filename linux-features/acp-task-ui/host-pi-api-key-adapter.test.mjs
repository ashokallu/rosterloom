import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createInMemoryTransportPair } from "../../scripts/acp/in-memory-transport.mjs";
import { ScriptedAgent } from "../../scripts/acp/lab/scripted-agent.mjs";
import { createPiApiKeyReadOnlyAdapter,
  createPiExtendedMultiReadOnlyAdapter } from
  "./host-pi-api-key-adapter.mjs";
import { assertBindingPersists } from "./child-task-binding.fixture.mjs";
import { piProductionOutputTokens } from "./host-pi-api-key-runtime.mjs";
import { PI_API_KEY_PROVIDERS as configuredProviders, piReadProbeOutputTokens } from "./host-pi-api-key-providers.mjs";
import { createSlashCommandCatalog } from "./host-slash-commands.mjs";
import { isBeforeTransportRefusal, witnessResume } from "./host-catalog-lease.mjs";
import { assertRuntimeChangeStopsSession } from "./session-runtime.fixture.mjs";

// Synthetic ACP catalogs for these adapter tests, not production model policy.
const fixtureModels = {
  deepseek: [{ id: 'deepseek/deepseek-flash', efforts: ['max'] }],
  'xiaomi-token-plan-sgp': ['mimo-v2.6-pro', 'mimo-v2.6-flash']
    .map(id => ({ id: 'xiaomi-token-plan-sgp/' + id, efforts: ['high'] })),
  'kimi-coding': [{ id: 'kimi-coding/k3.1-pro', efforts: ['high', 'max'] },
    { id: 'kimi-coding/kimi-for-coding', efforts: ['high', 'max'] },
    { id: 'kimi-coding/kimi-for-coding-highspeed', efforts: ['high'] }],
  minimax: [{ id: 'minimax/MiniMax-M3.1-Flash', efforts: ['xhigh', 'max'] }],
  'qwen-token-plan': [{ id: 'qwen-token-plan/qwen3.8-max', efforts: ['medium', 'xhigh'] },
    { id: 'qwen-token-plan/glm-5.3', efforts: ['max'] }],
};
const PI_API_KEY_PROVIDERS = configuredProviders.map(provider => ({
  ...provider, models: fixtureModels[provider.id],
}));

const featureRoot = path.dirname(fileURLToPath(import.meta.url));
const repositoryRoot = path.resolve(featureRoot, "../..");
const revision = "a".repeat(64);
const roles = {
  deepseek: { roleId: "pi-104-deepseek-api-key-readonly-contributor",
    authority: "api.deepseek.com:443", modelIds: ["deepseek/deepseek-flash"],
    effortIds: ["off"], billingDeltaWithinBound: true },
  "xiaomi-token-plan-sgp": { roleId: "pi-104-xiaomi-api-key-readonly-contributor",
    authority: "token-plan-sgp.xiaomimimo.com:443",
    modelIds: ["xiaomi-token-plan-sgp/mimo-v2.6-pro",
      "xiaomi-token-plan-sgp/mimo-v2.6-flash"],
    effortIds: ["high", "high"], billingDeltaWithinBound: false },
};
for (const provider of PI_API_KEY_PROVIDERS.filter(row => !roles[row.id])) {
  roles[provider.id] = { roleId: provider.roleId, authority: provider.authority,
    modelIds: provider.models.map(model => model.id),
    effortIds: provider.models.map(model => model.efforts[0]), billingDeltaWithinBound: false };
}

async function stageCore() {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-api-key-adapter-test-"));
  await mkdir(path.join(root, "acp"));
  for (const relative of ["core.mjs", "claude-usage-limit-policy.mjs", "evidence.mjs", "protocol-v1.mjs", "muse-approval-policy.mjs",
    "schema-v1-validator.mjs", "verify-schema-pin.mjs", "schema-pin.json",
    "schema/v1/meta.json", "schema/v1/schema.json"]) {
    const destination = path.join(root, "acp", relative);
    await mkdir(path.dirname(destination), { recursive: true });
    await copyFile(path.join(repositoryRoot, "scripts/acp", relative), destination);
  }
  return root;
}

async function stageFakeCore({ providerId = 'deepseek', usageUsd = null, replyText = 'fixture',
  modelIds = [roles[providerId].modelIds[0]], effortIds = ['off', 'low', 'high'], holdPrompts = false } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-api-key-budget-test-"));
  await mkdir(path.join(root, "acp"));
  await writeFile(path.join(root, "acp/core.mjs"), `
    export { appendSessionUpdate } from ${JSON.stringify(new URL("../../scripts/acp/core.mjs", import.meta.url).href)};
    export class AcpControlCore {
      constructor(options) { this.onUpdate = options.onSessionUpdate; this.index = 0; }
      async initialize() {}
      async createSession() {
        this.job = { jobId: "job-0", sessionId: "session-0",
          configSelections: [
            { id: "model", type: "select", currentValue: null,
              options: ${JSON.stringify(modelIds.map(value => ({ value })))} },
            { id: "thought_level", type: "select", currentValue: null,
              options: ${JSON.stringify(effortIds.map(value => ({ value })))} },
          ] };
        return this.job;
      }
      async resumeSession() {
        this.job = { jobId: "job-0", sessionId: "session-0",
          configSelections: [
            { id: "model", type: "select", currentValue: null,
              options: ${JSON.stringify(modelIds.map(value => ({ value })))} },
            { id: "thought_level", type: "select", currentValue: null,
              options: ${JSON.stringify(effortIds.map(value => ({ value })))} },
          ] };
        return this.job;
      }
      async setConfigOption(_jobId, id, value) {
        this.job.configSelections.find((entry) => entry.id === id).currentValue = value;
        return this.job;
      }
      observe() { return this.job; }
      async prompt(jobId) {
        globalThis.__piApiKeyFakePrompts = (globalThis.__piApiKeyFakePrompts ?? 0) + 1;
        if (${JSON.stringify(holdPrompts)}) {
          globalThis.__piConcurrencyStarted(${JSON.stringify(providerId)});
          await globalThis.__piConcurrencyGate;
        }
        this.onUpdate({ sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: ${JSON.stringify(replyText)} } }, { jobId });
        if (${JSON.stringify(usageUsd)} !== null) this.onUpdate({ sessionUpdate: "usage_update",
          cost: { currency: "USD", amount: ${JSON.stringify(usageUsd)} } }, { jobId });
        return { outcome: "SUCCEEDED", completeness: "COMPLETE", admissible: true };
      }
      continueSession() {
        this.index += 1;
        this.job = { ...this.job, jobId: "job-" + this.index };
        return this.job;
      }
      async release() { return { released: true }; }
      shutdown() {}
    }
  `, { mode: 0o600 });
  return root;
}



function route(providerId, current = false) {
  const role = roles[providerId];
  const provider = PI_API_KEY_PROVIDERS.find(row => row.id === providerId);
  const admission = { roleId: role.roleId, admitted: true, runtimeRevision: revision,
    liveProofRevision: revision,
    modelIds: [...role.modelIds], effortIds: current
      ? [...new Set(provider.models.flatMap(model => model.efforts))] : [...role.effortIds],
    connectAuthority: role.authority,
    apiKeyAuth: true, boundedSpendVerified: true,
    billingDeltaWithinBound: role.billingDeltaWithinBound,
    maxOutputTokens: current ? piReadProbeOutputTokens(providerId) : 128,
    maxPromptBytes: 2048, maxTurns: current ? 3 : 4, maxUsd: 0.05,
    runtimeMaxUsd: providerId === 'deepseek' ? 5 : null,
    promptTimeoutMs: 90_000, modelTurnConfirmed: true,
    sameSessionFollowUpConfirmed: true, activeCancelConfirmed: true,
    sessionCleanupVerified: true, admittedBy: "fixture-reviewer",
    evidence: "synthetic source-only fixture; not a live admission" };
  const runtime = { prerequisite: { providerId, roleId: role.roleId },
    verifyRuntime: async () => ({ eligible: true, providerId, roleId: role.roleId,
      adapterVersion: "0.0.34", cliVersion: "1.0.4",
      runtimeIdentityVerified: true, confinementVerified: true,
      providerEgressVerified: true, runtimeRevision: revision }),
    probeModelOptions: async () => ({
      providerId, runtimeRevision: revision,
      modelOptions: [
        ...role.modelIds.map((id, index) => ({ id, label: id,
          effortOptions: [...(current ? provider.models[index].efforts : [role.effortIds[index]])
            .map(id => ({ id, label: id[0].toUpperCase() + id.slice(1) })),
            { id: "low", label: "Low" }] })),
        { id: providerId + "/other-model", label: "Other",
          effortOptions: [{ id: "off", label: "Off" }] },
      ],
      acpConfigEchoVerified: true, cleanupComplete: true,
      providerEgress: { connectAuthority: role.authority,
        acceptedConnections: 0, rejectedAuthorities: 0,
        closed: true, socketRemoved: true },
      modelDiscovery: { source: "acp-session-config",
        observedAt: new Date(Date.now()).toISOString() },
    }),
    createConfinedInstance: async () => { throw new Error("source-only test must not start child"); },
    shutdown: async () => ({ confirmedEmpty: true, remainingOwnedInstances: 0 }),
  };
  return { providerId, runtimeRevision: revision, admission, runtime };
}

test('Pi API-key releases held writer scope before initializing an ordinary isolated session', async t => {
  const featureDir = await stageFakeCore(); t.after(() => rm(featureDir, { recursive: true, force: false }));
  const admitted = route('deepseek'), events = [];
  const generation = { scopeId: 'scope_pi_api_fixture', scopeDigest: 'f'.repeat(64) };
  const writerScopeController = {
    async release() {
      events.push('release');
      return { ok: true, writeCompleted: true, intentRecorded: true, authoritative: false };
    },
    snapshot: () => generation,
    observe: async () => ({ ...generation, closed: false, membershipComplete: true }),
    releaseObservation: async () => ({ ok: false, blockers: ['effect-inventory-incomplete'] }),
    retire: async () => { events.push('retire'); },
  };
  let launch = null;
  const adapter = await createPiApiKeyReadOnlyAdapter({ featureDir, providerId: 'deepseek',
    verifyRuntime: admitted.runtime.verifyRuntime, probeModelOptions: admitted.runtime.probeModelOptions,
    shutdownRuntime: admitted.runtime.shutdown,
    worktreeRole: { agentKind: 'pi', providerId: 'deepseek', roleId: 'pi-deepseek-worktree-contributor' },
    billingProbe: async () => ({ providerId: 'deepseek', source: 'deepseek-user-balance',
      remainingUsd: 10, observedAt: new Date().toISOString() }),
    createConfinedInstance: async options => {
      launch = options;
      return {
        transport: { onLocalWrite() {} }, selectionCatalog: { maxOutputTokens: piProductionOutputTokens('deepseek') },
        writerScopeController,
        attestContainment: async () => { events.push('attest'); return { workspace: 'isolated-worktree', repositoryMounted: true,
          tools: 'workspace-write', directNetwork: 'unavailable',
          maxOutputTokens: piProductionOutputTokens('deepseek') }; },
        cleanup: async () => ({ status: 'CONFIRMED_EMPTY', runRootRemoved: true,
          credentialRemoved: true, providerEgress: { closed: true, socketRemoved: true } }),
      };
    } });
  try {
    assert.equal((await adapter.discoverModelOptions()).refreshed, true);
    const ready = await adapter.readinessCheck();
    const worktree = { path: '/host/pi-api-writer', lifecycleState: 'active' };
    const authority = { schema: 1, generationId: `grant_${'c'.repeat(32)}`, isCurrent: () => true };
    const session = await adapter.createSession({ childId: 'pi-api-writer-scope',
      parentTaskId: 'parent-task', writerScopeAuthority: authority,
      targetMode: 'isolated-worktree', target: worktree.path, worktree,
      selection: { modelId: 'deepseek/deepseek-flash', effortId: 'off',
        runtimeRevision: ready.runtimeRevision, catalogRevision: ready.catalogRevision } });
    assert.deepEqual(events, ['release', 'attest']);
    assert.equal(launch.childId, 'pi-api-writer-scope');
    assert.equal(launch.parentTaskId, 'parent-task');
    assert.equal(launch.writerScopeAuthority, authority);
    assert.deepEqual(session.writerScopeGeneration, generation);
    assert.deepEqual(await session.releaseWriterScopeObservation(), {
      ok: false, blockers: ['effect-inventory-incomplete'],
    });
    assert.equal((await adapter.cancel({ childId: 'pi-api-writer-scope', ...session })).reconciled, true);
  } finally {
    assert.equal((await adapter.shutdown()).confirmedEmpty, true);
  }
});

test('Pi checks a newly paused route after preflight on new and follow-up prompts', async t => {
  const providerId = 'minimax', provider = PI_API_KEY_PROVIDERS.find(row => row.id === providerId);
  const modelId = provider.models[0].id, effortId = provider.models[0].efforts[0];
  for (const followUp of [false, true]) {
    const featureDir = await stageFakeCore({ providerId, modelIds: [modelId], effortIds: [effortId] });
    t.after(() => rm(featureDir, { recursive: true, force: false }));
    const admitted = route(providerId, true), outputTokens = piProductionOutputTokens(providerId);
    let paused = false, pauseDuringPreflight = false;
    const adapter = await createPiApiKeyReadOnlyAdapter({ featureDir, providerId, admission: admitted.admission,
      verifyRuntime: async () => { if (pauseDuringPreflight) paused = true; return admitted.runtime.verifyRuntime(); },
      probeModelOptions: admitted.runtime.probeModelOptions, shutdownRuntime: admitted.runtime.shutdown,
      createConfinedInstance: async () => ({ transport: { onLocalWrite() {} },
        selectionCatalog: { maxOutputTokens: outputTokens },
        attestContainment: async () => ({ workspace: 'empty-readonly', repositoryMounted: false,
          tools: 'denied', directNetwork: 'unavailable', maxOutputTokens: outputTokens }),
        cleanup: async () => ({ status: 'CONFIRMED_EMPTY', runRootRemoved: true, credentialRemoved: true,
          providerEgress: { closed: true, socketRemoved: true } }) }) });
    t.after(() => adapter.shutdown());
    await adapter.discoverModelOptions();
    const ready = await adapter.readinessCheck(), childId = `pause-boundary-${followUp}`;
    const child = await adapter.createSession({ childId, targetMode: 'read-only', target: '/workspace',
      selection: { modelId, effortId, runtimeRevision: revision, catalogRevision: ready.catalogRevision } });
    let jobId = child.jobId;
    if (followUp) {
      const first = await adapter.sendMessage({ childId, sessionId: child.sessionId, jobId, text: 'first' });
      jobId = first.nextJobId;
    }
    const before = globalThis.__piApiKeyFakePrompts ?? 0;
    pauseDuringPreflight = true;
    await assert.rejects(adapter.sendMessage({ childId, sessionId: child.sessionId, jobId, text: 'blocked',
      assertPromptRouteNotPaused: () => { if (paused) throw Error('route paused'); } }), /route paused/);
    assert.equal(globalThis.__piApiKeyFakePrompts ?? 0, before);
  }
});

test('Pi DeepSeek checks a newly paused route before the provider prompt', async t => {
  const featureDir = await stageFakeCore();
  t.after(() => rm(featureDir, { recursive: true, force: false }));
  const admitted = route('deepseek');
  let paused = false, pauseDuringPreflight = false;
  const adapter = await createPiApiKeyReadOnlyAdapter({ featureDir, providerId: 'deepseek', admission: admitted.admission,
    verifyRuntime: async () => { if (pauseDuringPreflight) paused = true; return admitted.runtime.verifyRuntime(); },
    probeModelOptions: admitted.runtime.probeModelOptions, shutdownRuntime: admitted.runtime.shutdown,
    createConfinedInstance: async () => ({ transport: { onLocalWrite() {} },
      selectionCatalog: { maxOutputTokens: piProductionOutputTokens('deepseek') },
      attestContainment: async () => ({ workspace: 'empty-readonly', repositoryMounted: false,
        tools: 'denied', directNetwork: 'unavailable', maxOutputTokens: piProductionOutputTokens('deepseek') }),
      cleanup: async () => ({ status: 'CONFIRMED_EMPTY', runRootRemoved: true, credentialRemoved: true,
        providerEgress: { closed: true, socketRemoved: true } }) }) });
  t.after(() => adapter.shutdown());
  await adapter.discoverModelOptions();
  const ready = await adapter.readinessCheck();
  const child = await adapter.createSession({ childId: 'pause-before-billing', targetMode: 'read-only', target: '/workspace',
    selection: { modelId: roles.deepseek.modelIds[0], effortId: 'off', runtimeRevision: revision,
      catalogRevision: ready.catalogRevision } });
  pauseDuringPreflight = true;
  const before = globalThis.__piApiKeyFakePrompts ?? 0;
  await assert.rejects(adapter.sendMessage({ childId: 'pause-before-billing', sessionId: child.sessionId,
    jobId: child.jobId, text: 'blocked', assertPromptRouteNotPaused: () => { if (paused) throw Error('route paused'); } }),
  /route paused/);
  assert.equal(globalThis.__piApiKeyFakePrompts ?? 0, before);
});

test("Pi API-key publishes, replaces, and clears slash commands for the bound session", async t => {
  const featureDir = await stageCore();
  t.after(() => rm(featureDir, { recursive: true, force: true }));
  const admitted = route("deepseek");
  const catalog = createSlashCommandCatalog();
  const childId = randomUUID();
  const sessionId = randomUUID();
  const { client, agent: wire } = createInMemoryTransportPair();
  const transport = Object.assign(client, { onLocalWrite() {} });
  const publish = (agent, availableCommands, owner = sessionId) => agent.sendNotification("session/update", {
    sessionId: owner, update: { sessionUpdate: "available_commands_update", availableCommands },
  });
  let configOptions;
  let stopReason = "end_turn";
  const agent = new ScriptedAgent(wire, {
    handlers: {
      "session/new"(frame, peer) {
        peer.sendResult(frame.id, { sessionId, configOptions });
        publish(peer, [
          { name: "review", description: "Review the changes", input: { hint: "path" } },
          { name: "review", description: "Duplicate" },
        ]);
      },
      "session/set_config_option"(frame, peer) {
        peer.sendResult(frame.id, { configOptions });
      },
      "session/prompt"(frame, peer) {
        peer.sendNotification("session/update", { sessionId, update: {
          sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done" },
        } });
        peer.sendResult(frame.id, { stopReason });
        publish(peer, [{ name: "settling", description: "Published just after the response" }]);
      },
    },
  });
  const adapter = await createPiApiKeyReadOnlyAdapter({
    featureDir, providerId: "deepseek", runtimeRevision: admitted.runtimeRevision,
    verifyRuntime: admitted.runtime.verifyRuntime, probeModelOptions: admitted.runtime.probeModelOptions,
    shutdownRuntime: admitted.runtime.shutdown,
    createConfinedInstance: async () => ({
      transport, usageHome: featureDir,
      selectionCatalog: { maxOutputTokens: piProductionOutputTokens("deepseek") },
      attestContainment: async () => ({ workspace: "empty-readonly", repositoryMounted: false,
        tools: "denied", directNetwork: "unavailable", maxOutputTokens: piProductionOutputTokens("deepseek") }),
      cleanup: async () => ({ status: "complete", runRootRemoved: true, credentialRemoved: true,
        providerEgress: { closed: true, socketRemoved: true } }),
    }),
  });
  t.after(() => adapter.shutdown());
  await adapter.discoverModelOptions();
  const ready = await adapter.readinessCheck();
  const [model] = ready.modelOptions;
  const modelId = model.id;
  const effortId = model.effortOptions[0].id;
  configOptions = [["model", modelId], ["thought_level", effortId]].map(([id, value]) => ({
    id, name: id, type: "select", currentValue: value, options: [{ value, name: value }],
  }));
  let publications = 0;
  const session = await adapter.createSession({
    childId, targetMode: "read-only", target: "/workspace",
    selection: { modelId, effortId, runtimeRevision: ready.runtimeRevision, catalogRevision: ready.catalogRevision },
    onAvailableCommands(update, owner) {
      publications += 1;
      catalog.observe({ childId, sessionId: owner.sessionId, update });
    },
  });
  assert.ok(session.sessionId === sessionId);
  catalog.bind(childId, session.sessionId);
  const read = () => catalog.read({ childId, sessionId });
  assert.deepEqual(read().commands, [{ name: "review", description: "Review the changes", hint: "path" }]);
  assert.equal(read().revision, 1);

  publish(agent, [], randomUUID());
  await new Promise(setImmediate);
  assert.equal(read().revision, 1);
  publish(agent, [{ name: "plan", description: "Plan the changes" }]);
  await new Promise(setImmediate);
  assert.deepEqual(read().commands, [{ name: "plan", description: "Plan the changes", hint: "" }]);
  assert.equal(read().revision, 2);

  publish(agent, []);
  await new Promise(setImmediate);
  assert.deepEqual(read().commands, []);
  assert.equal(read().revision, 3);

  const captureStarted = deferred();
  const releaseCapture = deferred();
  const turn = adapter.sendMessage({ childId, sessionId, jobId: session.jobId, text: "Summarize",
    captureUsageArtifact(artifact) {
      captureStarted.resolve(artifact);
      return releaseCapture.promise;
    },
  });
  let completed;
  try {
    const artifact = await Promise.race([captureStarted.promise, turn.then(() => null)]);
    assert.ok(artifact?.sessionId === sessionId);
    assert.deepEqual(read().commands.map(({ name }) => name), ["settling"]);
    assert.equal(read().revision, 4);

    publish(agent, [], randomUUID());
    await new Promise(setImmediate);
    assert.equal(publications, 4);
    assert.equal(read().revision, 4);

    publish(agent, [{ name: "capturing", description: "Published during usage capture" }]);
    await new Promise(setImmediate);
    assert.deepEqual(read().commands.map(({ name }) => name), ["capturing"]);
    assert.equal(read().revision, 5);
    publish(agent, []);
    await new Promise(setImmediate);
    assert.deepEqual(read().commands, []);
    assert.equal(read().revision, 6);
  } finally {
    releaseCapture.resolve(null);
    completed = await turn;
  }
  assert.equal(completed.turnComplete, true);
  assert.ok(completed.nextJobId !== session.jobId);
  assert.deepEqual(completed.messages.map(({ text }) => text), ["Done"]);

  publish(agent, [{ name: "next", description: "Published after continuation" }]);
  await new Promise(setImmediate);
  assert.deepEqual(read().commands.map(({ name }) => name), ["next"]);
  assert.equal(read().revision, 7);

  stopReason = "refusal";
  const refused = await adapter.sendMessage({ childId, sessionId, jobId: completed.nextJobId, text: "Summarize again" });
  assert.equal(refused.turnComplete, false);
  assert.equal(publications, 7);
  assert.equal(read().revision, 7);
  agent.assertHealthy();
});

test('Pi API-key turns run concurrently across sessions while guarding each session', { timeout: 10000 }, async t => {
  let releaseGate, markKimi, markMinimax;
  globalThis.__piConcurrencyGate = new Promise(resolve => { releaseGate = resolve; });
  const kimiEntered = new Promise(resolve => { markKimi = resolve; });
  const minimaxEntered = new Promise(resolve => { markMinimax = resolve; });
  let kimiStarted = 0;
  globalThis.__piConcurrencyStarted = providerId => {
    if (providerId === 'kimi-coding' && ++kimiStarted === 3) markKimi();
    if (providerId === 'minimax') markMinimax();
  };
  const adapters = [], inFlight = [];
  t.after(async () => {
    releaseGate();
    await Promise.allSettled(inFlight);
    for (const adapter of adapters) await adapter.shutdown();
    delete globalThis.__piConcurrencyGate;
    delete globalThis.__piConcurrencyStarted;
  });
  async function setup(providerId) {
    const admitted = route(providerId, true);
    const provider = PI_API_KEY_PROVIDERS.find(row => row.id === providerId);
    const featureDir = await stageFakeCore({ providerId, modelIds: provider.models.map(row => row.id),
      effortIds: [...new Set(provider.models.flatMap(row => row.efforts))], holdPrompts: true });
    t.after(() => rm(featureDir, { recursive: true, force: false }));
    const outputTokens = piProductionOutputTokens(providerId);
    const adapter = await createPiApiKeyReadOnlyAdapter({ featureDir, providerId, admission: admitted.admission,
      verifyRuntime: admitted.runtime.verifyRuntime, probeModelOptions: admitted.runtime.probeModelOptions,
      shutdownRuntime: admitted.runtime.shutdown,
      createConfinedInstance: async () => ({ transport: { onLocalWrite() {} },
        selectionCatalog: { maxOutputTokens: outputTokens },
        attestContainment: async () => ({ workspace: 'empty-readonly', repositoryMounted: false,
          tools: 'denied', directNetwork: 'unavailable', maxOutputTokens: outputTokens }),
        cleanup: async () => ({ status: 'CONFIRMED_EMPTY', runRootRemoved: true, credentialRemoved: true,
          providerEgress: { closed: true, socketRemoved: true } }) }) });
    adapters.push(adapter);
    await adapter.discoverModelOptions();
    const ready = await adapter.readinessCheck();
    async function session(childId, modelId, effortId) {
      const child = await adapter.createSession({ childId, targetMode: 'read-only', target: '/workspace',
        selection: { modelId, effortId, runtimeRevision: revision, catalogRevision: ready.catalogRevision } });
      return { childId, sessionId: child.sessionId, jobId: child.jobId, text: 'offline concurrency fixture' };
    }
    return { adapter, session };
  }
  const kimi = await setup('kimi-coding');
  const minimax = await setup('minimax');
  const first = await kimi.session('first', 'kimi-coding/k3.1-pro', 'high');
  const sameModel = await kimi.session('same-model', 'kimi-coding/k3.1-pro', 'max');
  const otherModel = await kimi.session('other-model', 'kimi-coding/kimi-for-coding', 'high');
  const otherProvider = await minimax.session('other-provider', 'minimax/MiniMax-M3.1-Flash', 'xhigh');
  const firstSend = kimi.adapter.sendMessage(first); inFlight.push(firstSend);
  const sameSend = kimi.adapter.sendMessage(sameModel); inFlight.push(sameSend);
  const differentSend = kimi.adapter.sendMessage(otherModel); inFlight.push(differentSend);
  const otherSend = minimax.adapter.sendMessage(otherProvider); inFlight.push(otherSend);
  await Promise.all([kimiEntered, minimaxEntered]);
  await assert.rejects(kimi.adapter.sendMessage(first), /exact idle session/);
  releaseGate();
  assert.equal((await firstSend).turnComplete, true);
  assert.equal((await sameSend).turnComplete, true);
  assert.equal((await differentSend).turnComplete, true);
  assert.equal((await otherSend).turnComplete, true);
});



test('ordinary Pi read-only and Workhorse sessions are not capped by historic read-probe limits', async t => {
  const admitted = route('deepseek');
  for (const targetMode of ['read-only', 'isolated-worktree']) {
    const writable = targetMode === 'isolated-worktree';
    const replyText = 'x'.repeat(96 * 1024);
    const featureDir = await stageFakeCore({ replyText, usageUsd: 7 });
    t.after(() => rm(featureDir, { recursive: true, force: false }));
    const outputTokens = piProductionOutputTokens('deepseek');
    const adapter = await createPiApiKeyReadOnlyAdapter({ featureDir, providerId: 'deepseek',
      admission: admitted.admission, verifyRuntime: admitted.runtime.verifyRuntime,
      probeModelOptions: admitted.runtime.probeModelOptions, shutdownRuntime: admitted.runtime.shutdown,
      worktreeRole: { agentKind: 'pi', providerId: 'deepseek', roleId: 'pi-deepseek-worktree-contributor' },
      billingProbe: async () => assert.fail('turns must not make a billing preflight call'),
      createConfinedInstance: async () => ({ transport: { onLocalWrite() {} },
        selectionCatalog: { maxOutputTokens: outputTokens },
        attestContainment: async () => ({ workspace: writable ? 'isolated-worktree' : 'empty-readonly',
          repositoryMounted: writable, tools: writable ? 'workspace-write' : 'denied',
          directNetwork: 'unavailable', maxOutputTokens: outputTokens }),
        cleanup: async () => ({ status: 'CONFIRMED_EMPTY', runRootRemoved: true, credentialRemoved: true,
          providerEgress: { closed: true, socketRemoved: true } }) }) });
    await adapter.discoverModelOptions();
    const ready = await adapter.readinessCheck();
    const worktree = { path: '/host/owned-fixture', lifecycleState: 'active' };
    const childId = 'limits-' + targetMode;
    const child = await adapter.createSession({ childId, targetMode,
      target: writable ? worktree.path : '/workspace', worktree: writable ? worktree : null,
      selection: { modelId: roles.deepseek.modelIds[0], effortId: 'off',
        runtimeRevision: revision, catalogRevision: ready.catalogRevision } });
    let jobId = child.jobId;
    const send = text => adapter.sendMessage({ childId, sessionId: child.sessionId, jobId, text });
    await assert.rejects(send('x'.repeat(64 * 1024 + 1)), /input or turn bound/);
    for (let turn = 0; turn < 6; turn++) {
      const result = await send('x'.repeat(6000));
      assert.equal(result.turnComplete, true);
      assert.equal(result.messages[0].text, replyText);
      assert.equal(result.usageUsd, 7, 'provider-reported usage is retained without a fixed spending ceiling');
      jobId = result.nextJobId;
    }
    assert.equal((await adapter.cancel({ childId, sessionId: child.sessionId, jobId })).reconciled, true);
    assert.equal((await adapter.shutdown()).confirmedEmpty, true);
  }
});

test('Pi MiMo flat-plan cost estimates never consume a synthetic USD allowance', async t => {
  const providerId = 'xiaomi-token-plan-sgp';
  const featureDir = await stageFakeCore({ providerId, usageUsd: 0.5 });
  t.after(() => rm(featureDir, { recursive: true, force: false }));
  const admitted = route(providerId), outputTokens = piProductionOutputTokens(providerId);
  const adapter = await createPiApiKeyReadOnlyAdapter({ featureDir, providerId,
    admission: { ...admitted.admission, runtimeMaxUsd: null }, verifyRuntime: admitted.runtime.verifyRuntime,
    probeModelOptions: admitted.runtime.probeModelOptions, shutdownRuntime: admitted.runtime.shutdown,
    worktreeRole: { agentKind: 'pi', providerId, roleId: 'pi-xiaomi-token-plan-sgp-worktree-contributor' },
    billingProbe: async () => assert.fail('a flat plan must not query a USD balance'),
    createConfinedInstance: async () => ({ transport: { onLocalWrite() {} },
      selectionCatalog: { maxOutputTokens: outputTokens },
      attestContainment: async () => ({ workspace: 'isolated-worktree', repositoryMounted: true,
        tools: 'workspace-write', directNetwork: 'unavailable', maxOutputTokens: outputTokens }),
      cleanup: async () => ({ status: 'CONFIRMED_EMPTY', runRootRemoved: true, credentialRemoved: true,
        providerEgress: { closed: true, socketRemoved: true } }) }) });
  await adapter.discoverModelOptions();
  const ready = await adapter.readinessCheck(), worktree = { path: '/host/flat-fixture', lifecycleState: 'active' };
  const child = await adapter.createSession({ childId: 'flat-fixture', targetMode: 'isolated-worktree',
    target: worktree.path, worktree, selection: { modelId: roles[providerId].modelIds[0], effortId: 'high',
      runtimeRevision: revision, catalogRevision: ready.catalogRevision } });
  let jobId = child.jobId;
  for (let turn = 0; turn < 6; turn++) {
    const result = await adapter.sendMessage({ childId: 'flat-fixture', sessionId: child.sessionId, jobId, text: 'fixture' });
    assert.equal(result.turnComplete, true);
    assert.equal(result.usageUsd, 0.5);
    jobId = result.nextJobId;
  }
  assert.equal((await adapter.shutdown()).confirmedEmpty, true);
});

function subscriptionRoute(providerId) {
  const xai = providerId === "xai";
  const admitted = route("deepseek");
  const roleId = xai ? "pi-104-xai-readonly-contributor" : "pi-104-meta-readonly-contributor";
  const modelId = xai ? "xai/grok-4.7" : "meta/muse-spark-1.3";
  const effortId = xai ? "xhigh" : "max";
  admitted.providerId = providerId;
  Object.assign(admitted.admission, { roleId, connectAuthority: xai ? "api.x.ai:443" : "api.meta.ai:443",
    modelIds: [modelId], effortIds: [effortId] });
  admitted.runtime.prerequisite = { providerId, roleId };
  admitted.runtime.verifyRuntime = async () => ({ eligible: true, providerId, roleId,
    adapterVersion: "0.0.34", cliVersion: "1.0.4", runtimeIdentityVerified: true,
    confinementVerified: true, providerEgressVerified: true, runtimeRevision: revision });
  admitted.runtime.probeModelOptions = async () => ({ providerId, runtimeRevision: revision,
    modelOptions: [{ id: modelId, label: modelId, effortOptions: [{ id: effortId, label: effortId }] }],
    acpConfigEchoVerified: true, cleanupComplete: true,
    providerEgress: { connectAuthority: admitted.admission.connectAuthority,
      acceptedConnections: 0, rejectedAuthorities: 0, closed: true, socketRemoved: true },
    modelDiscovery: { source: "acp-session-config", observedAt: new Date(Date.now()).toISOString() } });
  return admitted;
}

test('Pi retains the advertised DeepSeek max effort', async t => {
  const featureDir = await stageCore(); t.after(() => rm(featureDir, { recursive: true }));
  const admitted = route('deepseek');
  const current = 'c'.repeat(64);
  admitted.runtimeRevision = current;
  const verify = admitted.runtime.verifyRuntime, probe = admitted.runtime.probeModelOptions;
  admitted.runtime.verifyRuntime = async () => ({ ...await verify(), runtimeRevision: current });
  admitted.runtime.probeModelOptions = async () => ({ ...await probe(), runtimeRevision: current,
    modelOptions: [{ id: 'deepseek/deepseek-flash', label: 'DeepSeek Flash',
      effortOptions: ['off', 'high', 'max'].map(id => ({ id, label: id })) }] });
  const adapter = await createPiExtendedMultiReadOnlyAdapter({ featureDir, apiKeyRoutes: [admitted] });
  t.after(() => adapter.shutdown());
  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  const ready = await adapter.readinessCheck();
  assert.equal(ready.eligible, true);
  assert.deepEqual(ready.modelOptions[0].effortOptions.map(option => option.id), ['off', 'high', 'max']);
});

test('Pi exposes advertised API-key models when installed versions differ from the baseline', async t => {
  const featureDir = await stageCore(); t.after(() => rm(featureDir, { recursive: true }));
  const entry = route('deepseek');
  const verify = entry.runtime.verifyRuntime;
  entry.runtime.verifyRuntime = async () => ({ ...await verify(), adapterVersion: '0.1.0', cliVersion: '0.9.0' });
  const adapter = await createPiApiKeyReadOnlyAdapter({ featureDir, providerId: entry.providerId,
    verifyRuntime: entry.runtime.verifyRuntime, createConfinedInstance: entry.runtime.createConfinedInstance,
    probeModelOptions: entry.runtime.probeModelOptions, shutdownRuntime: entry.runtime.shutdown });
  t.after(() => adapter.shutdown());
  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  const ready = await adapter.readinessCheck();
  assert.equal(ready.eligible, true);
  assert.equal(ready.installedVersion, '0.1.0');
  assert.equal(ready.installedCliVersion, '0.9.0');
  assert.ok(ready.modelOptions.length > 0);
});

test('Pi refresh adopts a changed system runtime and rejects a stale selection', async t => {
  const featureDir = await stageCore(); t.after(() => rm(featureDir, { recursive: true }));
  const entry = route('deepseek');
  let current = revision;
  const verify = entry.runtime.verifyRuntime, probe = entry.runtime.probeModelOptions;
  entry.runtime.verifyRuntime = async () => ({ ...await verify(), runtimeRevision: current,
    cliVersion: current === revision ? '1.5.0' : '2.0.0' });
  entry.runtime.probeModelOptions = async () => ({ ...await probe(), runtimeRevision: current });
  const adapter = await createPiExtendedMultiReadOnlyAdapter({ featureDir, apiKeyRoutes: [entry] });
  t.after(() => adapter.shutdown());
  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  const before = await adapter.readinessCheck();
  assert.equal(before.eligible, true);
  const selection = { modelId: before.modelOptions[0].id, effortId: before.modelOptions[0].effortOptions[0].id,
    runtimeRevision: before.runtimeRevision, catalogRevision: before.catalogRevision };
  current = 'b'.repeat(64);
  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  const after = await adapter.readinessCheck();
  assert.equal(after.eligible, true);
  assert.equal(after.installedCliVersion, '2.0.0');
  assert.notEqual(after.runtimeRevision, before.runtimeRevision);
  await assert.rejects(adapter.createSession({ childId: 'stale-system', target: '/workspace', selection }),
    /runtime changed before session creation/);
});



test("Pi cold inventory shares overlapping discovery and rejects a mismatched refreshed catalog", async () => {
  const featureDir = await stageCore();
  const admitted = route("deepseek");
  let probes = 0, proofs = 0, revoked = false;
  const verify = admitted.runtime.verifyRuntime;
  const probe = admitted.runtime.probeModelOptions;
  admitted.runtime.verifyRuntime = async () => {
    proofs++;
    return { ...await verify(), runtimeRevision: revoked ? "b".repeat(64) : revision };
  };
  admitted.runtime.probeModelOptions = async () => { probes++; return probe(); };
  const adapter = await createPiExtendedMultiReadOnlyAdapter({ featureDir, apiKeyRoutes: [admitted] });
  try {
    const results = await Promise.all([adapter.readinessCheck({ fresh: true }), adapter.readinessCheck({ fresh: true }),
      adapter.discoverModelOptions()]);
    assert.equal(results[0].eligible, true);
    assert.equal(results[1].eligible, true);
    assert.equal(results[2].refreshed, true);
    assert.equal(probes, 1);
    // One shared route check verifies identity before discovery, at the
    // metadata probe and again before publishing the discovered catalog.
    assert.equal(proofs, 3);
    revoked = true;
    assert.equal((await adapter.readinessCheck()).eligible, true, "warm catalog is not dispatch authority");
    await assert.rejects(adapter.createSession({ childId: "revoked", targetMode: "read-only",
      selection: { modelId: roles.deepseek.modelIds[0], effortId: "off",
        runtimeRevision: results[0].runtimeRevision, catalogRevision: results[0].catalogRevision } }),
    /changed|unavailable|no longer available/);
    assert.equal((await adapter.discoverModelOptions()).refreshed, false);
    assert.equal((await adapter.readinessCheck()).eligible, false);
    assert.ok(probes >= 2, 'a changed runtime attempts fresh discovery rather than reusing the old catalog');
  } finally { await adapter.shutdown(); await rm(featureDir, { recursive: true }); }
});

test('Pi provider metadata discoveries share only their cohort tree scans', async () => {
  const featureDir = await stageCore();
  const routes = [route('deepseek'), route('xiaomi-token-plan-sgp')];
  let scans = 0;
  const providers = [];
  for (const admitted of routes) {
    const probe = admitted.runtime.probeModelOptions;
    admitted.runtime.probeModelOptions = async options => {
      assert.equal(typeof options.startupTreeDigest, 'function');
      providers.push(admitted.providerId);
      const digest = async root => { scans++; await new Promise(resolve => setImmediate(resolve)); return root; };
      await Promise.all([options.startupTreeDigest('adapter', digest), options.startupTreeDigest('cli', digest)]);
      return probe(options);
    };
  }
  const adapter = await createPiExtendedMultiReadOnlyAdapter({ featureDir, apiKeyRoutes: routes });
  try {
    assert.equal((await adapter.discoverModelOptions()).refreshed, true);
    assert.deepEqual(providers.sort(), ['deepseek', 'xiaomi-token-plan-sgp']);
    assert.equal(scans, 2, 'the adapter and CLI trees are scanned once for this discovery cohort');
  } finally { await adapter.shutdown(); await rm(featureDir, { recursive: true }); }
});

for (const subscription of [false, true]) {
  test(`Pi ${subscription ? "subscription" : "API-key"} hung sibling cannot hide a healthy route or multiply probes`, async () => {
    const featureDir = await stageCore();
    const hung = subscription ? subscriptionRoute("meta") : route("deepseek");
    const healthy = subscription ? subscriptionRoute("xai") : route("xiaomi-token-plan-sgp");
    let calls = 0;
    hung.runtime.verifyRuntime = () => { calls++; return new Promise(() => {}); };
    const adapter = await createPiExtendedMultiReadOnlyAdapter({ featureDir,
      [subscription ? "subscriptionRoutes" : "apiKeyRoutes"]: [hung, healthy], routeReadinessDeadlineMs: 30 });
    try {
      for (let index = 0; index < 3; index++) {
        const ready = await adapter.readinessCheck();
        assert.equal(ready.eligible, true);
        assert.ok(ready.modelOptions.every((model) => model.id.startsWith(`${healthy.providerId}/`)));
        assert.deepEqual(ready.routeGaps.map((gap) => gap.providerId), [hung.providerId]);
        assert.match(ready.routeGaps[0].reason, /pending/);
      }
      assert.equal(calls, 1);
      assert.equal((await adapter.shutdown()).confirmedEmpty, true);
    } finally { await rm(featureDir, { recursive: true }); }
  });
}

test("Pi timed-out catalog discovery stays owned until it settles, then becomes available", async () => {
  const featureDir = await stageCore();
  const admitted = route("deepseek");
  const probe = admitted.runtime.probeModelOptions;
  let complete, probes = 0;
  const pending = new Promise((resolve) => { complete = resolve; });
  admitted.runtime.probeModelOptions = async () => { probes++; await pending; return probe(); };
  const adapter = await createPiExtendedMultiReadOnlyAdapter({ featureDir,
    apiKeyRoutes: [admitted], routeReadinessDeadlineMs: 30 });
  try {
    assert.equal((await adapter.readinessCheck()).eligible, false);
    assert.equal((await adapter.discoverModelOptions()).refreshed, false);
    assert.equal(probes, 1);
    complete();
    const ready = await adapter.readinessCheck();
    assert.equal(ready.eligible, true);
    assert.equal(probes, 1);
  } finally { complete(); await adapter.shutdown(); await rm(featureDir, { recursive: true }); }
});

test("Pi failed automatic discovery backs off, explicit refresh retries without changing admission", async () => {
  const featureDir = await stageCore();
  const admitted = route("deepseek");
  const saved = JSON.stringify(admitted.admission);
  const probe = admitted.runtime.probeModelOptions;
  let probes = 0;
  admitted.runtime.probeModelOptions = async () => { if (++probes === 1) throw Error("probe failed"); return probe(); };
  const adapter = await createPiExtendedMultiReadOnlyAdapter({ featureDir, apiKeyRoutes: [admitted] });
  try {
    assert.equal((await adapter.readinessCheck()).eligible, false);
    assert.equal((await adapter.readinessCheck()).eligible, false);
    assert.equal(probes, 1);
    assert.equal((await adapter.discoverModelOptions()).refreshed, true);
    assert.equal((await adapter.readinessCheck()).eligible, true);
    assert.equal(probes, 2);
    assert.equal(JSON.stringify(admitted.admission), saved);
  } finally { await adapter.shutdown(); await rm(featureDir, { recursive: true }); }
});

test("Pi retains its five-hour catalog projection and explicit refresh still exposes revocation", async () => {
  const featureDir = await stageCore();
  const admitted = route("deepseek");
  const verify = admitted.runtime.verifyRuntime;
  let checks = 0, revoked = false;
  admitted.runtime.verifyRuntime = async () => { checks++; return revoked ? { eligible: false,
    reason: "DeepSeek runtime revoked" } : verify(); };
  const adapter = await createPiExtendedMultiReadOnlyAdapter({ featureDir, apiKeyRoutes: [admitted] });
  try {
    assert.equal((await adapter.readinessCheck()).eligible, true);
    const before = checks;
    revoked = true;
    assert.equal((await adapter.readinessCheck()).eligible, true, "catalog projection keeps its quiet window");
    assert.equal(checks, before);
    const refreshed = await adapter.discoverModelOptions();
    assert.equal(refreshed.refreshed, false);
    assert.match(refreshed.reason, /deepseek: DeepSeek runtime revoked/);
    assert.equal((await adapter.readinessCheck()).eligible, false);
    assert.ok(checks > before);
  } finally { await adapter.shutdown(); await rm(featureDir, { recursive: true }); }
});

test("Pi catalog projection expires at five hours, not while the council is still warm", async () => {
  const featureDir = await stageCore();
  const admitted = route("deepseek");
  const verify = admitted.runtime.verifyRuntime;
  const realNow = Date.now;
  let now = realNow(), checks = 0;
  Date.now = () => now;
  admitted.runtime.verifyRuntime = async () => { checks++; return verify(); };
  const adapter = await createPiExtendedMultiReadOnlyAdapter({ featureDir, apiKeyRoutes: [admitted] });
  try {
    assert.equal((await adapter.readinessCheck()).eligible, true);
    const before = checks;
    now += 5 * 60 * 60_000 - 1;
    assert.equal((await adapter.readinessCheck()).eligible, true);
    assert.equal(checks, before);
    now++;
    assert.equal((await adapter.readinessCheck()).eligible, true);
    assert.ok(checks > before);
  } finally { Date.now = realNow; await adapter.shutdown(); await rm(featureDir, { recursive: true }); }
});

test("Pi reports an initial provider metadata failure instead of a generic empty catalog", async () => {
  const featureDir = await stageCore();
  const admitted = route("deepseek");
  admitted.runtime.probeModelOptions = async () => { throw Error("synthetic metadata failure"); };
  const adapter = await createPiExtendedMultiReadOnlyAdapter({ featureDir, apiKeyRoutes: [admitted] });
  try {
    const result = await adapter.discoverModelOptions();
    assert.equal(result.refreshed, false);
    assert.match(result.reason, /deepseek: Pi ACP metadata probe failed; previous catalog retained/);
    assert.doesNotMatch(result.reason, /No Pi provider returned/);
  } finally { await adapter.shutdown(); await rm(featureDir, { recursive: true }); }
});





test("Pi extended adapter carries API-key models under one Pi kind", async () => {
  const featureDir = await stageCore();
  try {
    const adapter = await createPiExtendedMultiReadOnlyAdapter({ featureDir,
      apiKeyRoutes: [route("deepseek"), route("xiaomi-token-plan-sgp")] });
    assert.equal(adapter.kind, "pi");
    assert.equal((await adapter.discoverModelOptions()).refreshed, true);
    const ready = await adapter.readinessCheck();
    assert.equal(ready.eligible, true);
    assert.deepEqual(ready.modelOptions.map((model) => model.id), [
      roles.deepseek.modelIds[0], "deepseek/other-model",
      ...roles["xiaomi-token-plan-sgp"].modelIds, "xiaomi-token-plan-sgp/other-model",
    ]);
    assert.equal((await adapter.shutdown()).confirmedEmpty, true);
  } finally { await rm(featureDir, { recursive: true, force: false }); }
});

test("Pi extended adapter accepts all five pinned providers together and rejects duplicates", async () => {
  const featureDir = await stageCore();
  const routes = PI_API_KEY_PROVIDERS.map(provider => route(provider.id, true));
  try {
    const adapter = await createPiExtendedMultiReadOnlyAdapter({ featureDir, apiKeyRoutes: routes });
    assert.equal((await adapter.discoverModelOptions()).refreshed, true);
    const ready = await adapter.readinessCheck();
    assert.equal(ready.eligible, true);
    for (const provider of PI_API_KEY_PROVIDERS) for (const model of provider.models)
      for (const effort of model.efforts)
        assert.ok(ready.modelOptions.some(row => row.id === model.id && row.effortOptions.some(option =>
          option.id === effort)), model.id + '/' + effort);
    assert.equal((await adapter.shutdown()).confirmedEmpty, true);
    await assert.rejects(createPiExtendedMultiReadOnlyAdapter({ featureDir,
      apiKeyRoutes: [...routes, routes[0]] }), /exact staged routes/);
    await assert.rejects(createPiExtendedMultiReadOnlyAdapter({ featureDir,
      apiKeyRoutes: [routes[0], routes[0]] }), /identity differs/);
  } finally { await rm(featureDir, { recursive: true, force: false }); }
});

test("Pi API-key discovery keeps a large provider catalog up to the host's 512-model bound", async () => {
  // Regression: OpenRouter advertises 366 models through Pi; a 64-model cap
  // rejected the whole catalog, so the admitted route stayed
  // model-discovery-required in the installed panel while the CLI worked.
  const featureDir = await stageCore();
  const xiaomi = route("xiaomi-token-plan-sgp");
  const base = xiaomi.runtime.probeModelOptions;
  let extra = 0;
  xiaomi.runtime.probeModelOptions = async () => {
    const result = await base();
    return { ...result, modelOptions: [...result.modelOptions,
      ...Array.from({ length: extra }, (_, index) => ({ id: `xiaomi-token-plan-sgp/vendor-${index}/model`,
        label: `Vendor ${index}`, effortOptions: [{ id: "off", label: "Off" }] }))] };
  };
  const originalNow = Date.now;
  let now = originalNow();
  Date.now = () => now;
  try {
    const adapter = await createPiExtendedMultiReadOnlyAdapter({ featureDir, apiKeyRoutes: [xiaomi] });
    extra = 366 - 3;
    assert.equal((await adapter.discoverModelOptions()).refreshed, true);
    const ready = await adapter.readinessCheck();
    assert.equal(ready.eligible, true);
    assert.equal(ready.modelOptions.length, 366);
    assert.equal(ready.modelOptions.find((model) => model.id === roles["xiaomi-token-plan-sgp"].modelIds[0])
      .effortOptions[0].verificationStatus, undefined);
    // A fresh lease short-circuits, so the oversized source is only met
    // once the lease expires.
    now += 25 * 60 * 60_000;
    extra = 513 - 2;
    const rejected = await adapter.discoverModelOptions();
    assert.equal(rejected.refreshed, false);
    assert.equal((await adapter.shutdown()).confirmedEmpty, true);
  } finally {
    Date.now = originalNow;
    await rm(featureDir, { recursive: true, force: false });
  }
});

test("Pi API-key refresh skips the probe while its lease is fresh", async () => {
  const featureDir = await stageCore();
  const admitted = route("deepseek");
  const probe = admitted.runtime.probeModelOptions;
  let calls = 0;
  admitted.runtime.probeModelOptions = async () => {
    calls++;
    if (calls > 1) throw new Error("probe transport failed");
    return probe();
  };
  const adapter = await createPiExtendedMultiReadOnlyAdapter({ featureDir, apiKeyRoutes: [admitted] });
  try {
    assert.equal((await adapter.discoverModelOptions()).refreshed, true);
    const ready = await adapter.readinessCheck();
    assert.equal(ready.eligible, true);
    // The second refresh short-circuits on the fresh lease, so the broken
    // probe is never reached and the picker stays servable.
    assert.equal((await adapter.discoverModelOptions()).refreshed, true);
    assert.equal(calls, 1);
    const still = await adapter.readinessCheck();
    assert.equal(still.eligible, true);
    assert.equal(still.catalogRevision, ready.catalogRevision);
  } finally { await adapter.shutdown(); await rm(featureDir, { recursive: true }); }
});

test("Pi Xiaomi route exposes models advertised by the provider", async () => {
  const featureDir = await stageCore();
  const xiaomi = route("xiaomi-token-plan-sgp");
  const base = xiaomi.runtime.probeModelOptions;
  xiaomi.runtime.probeModelOptions = async () => {
    const result = await base();
    return { ...result, modelOptions: [...result.modelOptions,
      { id: "xiaomi-token-plan-sgp/mimo-v2.5", label: "Mimo v2.5",
        effortOptions: [{ id: "high", label: "High" }] },
      { id: "xiaomi-token-plan-sgp/mimo-v2.5-pro", label: "Mimo v2.5 Pro",
        effortOptions: [{ id: "high", label: "High" }] }] };
  };
  try {
    const adapter = await createPiExtendedMultiReadOnlyAdapter({ featureDir, apiKeyRoutes: [xiaomi] });
    assert.equal((await adapter.discoverModelOptions()).refreshed, true);
    const ready = await adapter.readinessCheck();
    assert.equal(ready.eligible, true);
    const ids = ready.modelOptions.map((model) => model.id);
    assert.ok(ids.includes("xiaomi-token-plan-sgp/mimo-v2.5"));
    assert.ok(ids.includes("xiaomi-token-plan-sgp/mimo-v2.5-pro"));
    assert.ok(ids.includes("xiaomi-token-plan-sgp/mimo-v2.6-pro"));
    assert.ok(ids.includes("xiaomi-token-plan-sgp/mimo-v2.6-flash"));
    assert.equal(ready.modelOptions.find((model) => model.id === roles["xiaomi-token-plan-sgp"].modelIds[0])
      .effortOptions[0].verificationStatus, undefined);
    await adapter.shutdown();
  } finally { await rm(featureDir, { recursive: true, force: false }); }
});

test("Pi extended adapter preserves a selected route across unrelated catalog drift", async () => {
  const featureDir = await stageFakeCore();
  const deepseek = route("deepseek");
  const xiaomi = route("xiaomi-token-plan-sgp");
  let includeExtraXiaomiModel = false;
  const baseXiaomiProbe = xiaomi.runtime.probeModelOptions;
  xiaomi.runtime.probeModelOptions = async () => {
    const result = await baseXiaomiProbe();
    return { ...result, modelOptions: includeExtraXiaomiModel
      ? [...result.modelOptions, { id: "xiaomi-token-plan-sgp/unrelated-new-model", label: "Unrelated new model",
        effortOptions: [{ id: "off", label: "Off" }] }]
      : result.modelOptions };
  };
  for (const admitted of [deepseek, xiaomi]) {
    admitted.runtime.createConfinedInstance = async () => ({
      transport: { closed: false, onLocalWrite() {} },
      selectionCatalog: { maxOutputTokens: piProductionOutputTokens(admitted.runtime.prerequisite.providerId) },
      attestContainment: async () => ({ workspace: "empty-readonly",
        repositoryMounted: false, tools: "denied", directNetwork: "unavailable",
        maxOutputTokens: piProductionOutputTokens(admitted.runtime.prerequisite.providerId) }),
      cleanup: async () => ({ status: "CONFIRMED_EMPTY", runRootRemoved: true,
        credentialRemoved: true, providerEgress: { closed: true, socketRemoved: true } }),
    });
  }
  const originalNow = Date.now;
  let now = originalNow();
  Date.now = () => now;
  try {
    const adapter = await createPiExtendedMultiReadOnlyAdapter({ featureDir,
      apiKeyRoutes: [deepseek, xiaomi] });
    assert.equal((await adapter.discoverModelOptions()).refreshed, true);
    const selected = await adapter.readinessCheck();
    includeExtraXiaomiModel = true;
    // A fresh lease short-circuits, so the drifted source is only met
    // once the lease expires.
    now += 25 * 60 * 60_000;
    assert.equal((await adapter.discoverModelOptions()).refreshed, true);
    const refreshed = await adapter.readinessCheck();
    assert.notEqual(refreshed.catalogRevision, selected.catalogRevision);
    const created = await adapter.createSession({ childId: "stable-selected-route",
      targetMode: "read-only", target: "/workspace",
      selection: { modelId: roles.deepseek.modelIds[0], effortId: "off",
        runtimeRevision: selected.runtimeRevision,
        catalogRevision: selected.catalogRevision } });
    assert.equal(created.provider, "deepseek");
    // The host persists exactly this shape as the child binding before any
    // prompt is dispatched; a shape the store rejects settles the start into
    // reconciliation with no agent reached.
    await assertBindingPersists("pi", created);
    assert.equal((await adapter.shutdown()).confirmedEmpty, true);
  } finally {
    Date.now = originalNow;
    await rm(featureDir, { recursive: true, force: false });
  }
});

test("Pi cancellation during runtime preflight cannot dispatch a prompt", async () => {
  const featureDir = await stageFakeCore();
  globalThis.__piApiKeyFakePrompts = 0;
  const admitted = route("deepseek");
  let verificationEntered;
  let finishVerification;
  let delayVerification = false;
  const entered = new Promise((resolve) => { verificationEntered = resolve; });
  const delayed = new Promise((resolve) => { finishVerification = resolve; });
  admitted.runtime.createConfinedInstance = async () => ({
    transport: { onLocalWrite() {} },
    selectionCatalog: { maxOutputTokens: piProductionOutputTokens('deepseek') },
    attestContainment: async () => ({ workspace: "empty-readonly",
      repositoryMounted: false, tools: "denied", directNetwork: "unavailable",
      maxOutputTokens: piProductionOutputTokens('deepseek') }),
    cleanup: async () => ({ status: "CONFIRMED_EMPTY", runRootRemoved: true,
      credentialRemoved: true, providerEgress: {
        closed: true, socketRemoved: true } }),
  });
  try {
    const adapter = await createPiApiKeyReadOnlyAdapter({ featureDir,
      providerId: "deepseek", admission: admitted.admission,
      verifyRuntime: async () => {
        if (delayVerification) { verificationEntered(); await delayed; }
        return admitted.runtime.verifyRuntime();
      },
      createConfinedInstance: admitted.runtime.createConfinedInstance,
      probeModelOptions: admitted.runtime.probeModelOptions,
      shutdownRuntime: admitted.runtime.shutdown });
    assert.equal((await adapter.discoverModelOptions()).refreshed, true);
    const ready = await adapter.readinessCheck();
    const created = await adapter.createSession({ childId: "cancel-billing-child",
      targetMode: "read-only", target: "/workspace",
      selection: { modelId: roles.deepseek.modelIds[0], effortId: "off",
        runtimeRevision: revision, catalogRevision: ready.catalogRevision } });
    delayVerification = true;
    const turn = adapter.sendMessage({ childId: "cancel-billing-child",
      sessionId: created.sessionId, jobId: created.jobId, text: "fixture" });
    await entered;
    const cancellation = adapter.cancel({ childId: "cancel-billing-child",
      sessionId: created.sessionId, jobId: created.jobId });
    finishVerification();
    await assert.rejects(turn, /runtime changed or child cancelled before prompt/);
    assert.equal((await cancellation).reconciled, false);
    assert.equal(globalThis.__piApiKeyFakePrompts, 0);
    assert.equal((await adapter.shutdown()).confirmedEmpty, true);
  } finally {
    delete globalThis.__piApiKeyFakePrompts;
    await rm(featureDir, { recursive: true, force: false });
  }
});

test("Pi API-key discovery hands its verified proof to the model probe", async () => {
  const featureDir = await stageCore();
  try {
    const admitted = route("deepseek");
    const seen = [];
    const originalProbe = admitted.runtime.probeModelOptions;
    admitted.runtime.probeModelOptions = async (options) => { seen.push(options); return originalProbe(options); };
    const adapter = await createPiApiKeyReadOnlyAdapter({ featureDir,
      providerId: admitted.providerId, admission: admitted.admission,
      verifyRuntime: admitted.runtime.verifyRuntime,
      createConfinedInstance: admitted.runtime.createConfinedInstance,
      probeModelOptions: admitted.runtime.probeModelOptions,
      shutdownRuntime: admitted.runtime.shutdown });
    assert.equal((await adapter.discoverModelOptions()).refreshed, true);
    assert.equal(seen.length, 1);
    assert.deepEqual(Object.keys(seen[0]).sort(), ["proof"]);
    assert.equal(seen[0].proof.eligible, true);
    assert.equal(seen[0].proof.providerId, "deepseek");
    assert.match(seen[0].proof.runtimeRevision, /^[0-9a-f]{64}$/);
    assert.equal((await adapter.shutdown()).confirmedEmpty, true);
  } finally {
    await rm(featureDir, { recursive: true, force: false });
  }
});

test("Pi extended adapter admits a late API-key route into the live catalog", async () => {
  const featureDir = await stageCore();
  try {
    const adapter = await createPiExtendedMultiReadOnlyAdapter({ featureDir,
      apiKeyRoutes: [route("deepseek")] });
    const late = route("xiaomi-token-plan-sgp");
    assert.equal(await adapter.addApiKeyRoute(late), true);
    assert.equal(await adapter.addApiKeyRoute(route("xiaomi-token-plan-sgp")), false,
      "a duplicate provider is not re-registered");
    assert.equal((await adapter.discoverModelOptions()).refreshed, true);
    const ready = await adapter.readinessCheck();
    assert.equal(ready.eligible, true);
    assert.deepEqual(ready.modelOptions.map((model) => model.id), [
      roles.deepseek.modelIds[0], "deepseek/other-model",
      ...roles["xiaomi-token-plan-sgp"].modelIds, "xiaomi-token-plan-sgp/other-model",
    ]);
    assert.equal((await adapter.shutdown()).confirmedEmpty, true);
  } finally {
    await rm(featureDir, { recursive: true, force: false });
  }
});

test("Pi API-key forces no fresh verification on the open path", async () => {
  const featureDir = await stageFakeCore();
  globalThis.__piApiKeyFakePrompts = 0;
  const admitted = route("deepseek");
  const freshFlags = [];
  const verify = admitted.runtime.verifyRuntime;
  admitted.runtime.createConfinedInstance = async () => ({
    transport: { closed: false, onLocalWrite() {} },
    selectionCatalog: { maxOutputTokens: piProductionOutputTokens('deepseek') },
    attestContainment: async () => ({ workspace: "empty-readonly",
      repositoryMounted: false, tools: "denied", directNetwork: "unavailable",
      maxOutputTokens: piProductionOutputTokens('deepseek') }),
    cleanup: async () => ({ status: "CONFIRMED_EMPTY", runRootRemoved: true,
      credentialRemoved: true, providerEgress: { closed: true, socketRemoved: true } }),
  });
  try {
    const adapter = await createPiApiKeyReadOnlyAdapter({ featureDir,
      providerId: "deepseek", admission: admitted.admission,
      verifyRuntime: async (options) => { freshFlags.push(options?.fresh === true); return verify(options); },
      createConfinedInstance: admitted.runtime.createConfinedInstance,
      probeModelOptions: admitted.runtime.probeModelOptions,
      shutdownRuntime: admitted.runtime.shutdown,
      billingProbe: async () => ({ providerId: "deepseek", source: "deepseek-user-balance",
        remainingUsd: 10, observedAt: new Date(Date.now()).toISOString() }) });
    assert.equal((await adapter.discoverModelOptions()).refreshed, true);
    freshFlags.length = 0;
    const ready = await adapter.readinessCheck();
    assert.equal(ready.eligible, true);
    const created = await adapter.createSession({ childId: "fresh-pin",
      targetMode: "read-only", target: "/workspace",
      selection: { modelId: roles.deepseek.modelIds[0], effortId: "off",
        runtimeRevision: revision, catalogRevision: ready.catalogRevision } });
    assert.equal(created.verificationStatus, undefined);
    const result = await adapter.sendMessage({ childId: "fresh-pin",
      sessionId: created.sessionId, jobId: created.jobId, text: "prove the path verified" });
    assert.equal(result.turnComplete, true);
    assert.ok(freshFlags.length >= 3, "every open step must still verify");
    assert.equal(freshFlags.some(Boolean), false,
      "admission, session creation, and pre-prompt checks must reuse the proof window, never force fresh");
    assert.equal((await adapter.shutdown()).confirmedEmpty, true);
  } finally { await rm(featureDir, { recursive: true, force: true }); }
});

test("Pi extended adapter exposes a worktree role from its capable route", async () => {
  const featureDir = await stageCore();
  try {
    const deepseek = route("deepseek");
    deepseek.worktreeRole = { agentKind: "pi", providerId: "deepseek",
      roleId: "pi-deepseek-worktree-contributor", admittedBy: "fixture-owner",
      evidence: "fixture Stage A; not a live admission" };
    const adapter = await createPiExtendedMultiReadOnlyAdapter({ featureDir,
      apiKeyRoutes: [deepseek, route("xiaomi-token-plan-sgp")] });
    assert.deepEqual(adapter.worktreeRole, { agentKind: "pi",
      roleId: "pi-worktree-contributor" });
    assert.equal((await adapter.shutdown()).confirmedEmpty, true);
  } finally { await rm(featureDir, { recursive: true, force: true }); }
});

// Provider-free readiness for the active API-key path: pending, success, failure,
// and recovery. Proofs and probes are fixtures; no provider or credential is read.
function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

test("Pi API-key held proof stays pending, shares one proof, and recovers", async t => {
  const featureDir = await stageCore(); t.after(() => rm(featureDir, { recursive: true, force: true }));
  const admitted = route("deepseek");
  const verify = admitted.runtime.verifyRuntime;
  const hold = deferred();
  let holding = true, proofs = 0;
  admitted.runtime.verifyRuntime = async (options) => {
    proofs += 1;
    if (holding) await hold.promise;
    return verify(options);
  };
  const adapter = await createPiApiKeyReadOnlyAdapter({ featureDir, providerId: "deepseek",
    admission: admitted.admission, verifyRuntime: admitted.runtime.verifyRuntime,
    probeModelOptions: admitted.runtime.probeModelOptions, shutdownRuntime: admitted.runtime.shutdown,
    createConfinedInstance: admitted.runtime.createConfinedInstance, readinessDeadlineMs: 25 });
  try {
    const first = await adapter.readinessCheck();
    const second = await adapter.readinessCheck();
    for (const ready of [first, second]) {
      assert.equal(ready.status, "pending");
      assert.equal(ready.timedOut, true);
      assert.equal(ready.eligible, false);
      assert.equal(ready.writeState, "checking");
      assert.match(ready.reason, /pending/);
      assert.doesNotMatch(ready.reason, /login|sign|unavailable|unsupported|expired|failed/i);
    }
    assert.equal(proofs, 1, "concurrent and repeated checks share one held proof");
    const held = await adapter.discoverModelOptions();
    assert.equal(held.refreshed, false);
    assert.equal(held.state, "pending");
    assert.equal(proofs, 1, "a held discovery joins the same proof");
    holding = false;
    hold.resolve();
    assert.equal((await adapter.discoverModelOptions()).refreshed, true);
    const recovered = await adapter.readinessCheck();
    assert.equal(recovered.status, "ready");
    assert.equal(recovered.writeState, "available");
    assert.equal(recovered.timedOut, false);
  } finally {
    holding = false;
    hold.resolve();
    assert.equal((await adapter.shutdown()).confirmedEmpty, true);
  }
});

test("Pi API-key held sibling never delays or hides an independent ready route", async t => {
  const featureDir = await stageFakeCore({ providerId: "xiaomi-token-plan-sgp",
    modelIds: roles["xiaomi-token-plan-sgp"].modelIds, effortIds: ["high", "low"] });
  t.after(() => rm(featureDir, { recursive: true, force: false }));
  const deepseek = route("deepseek"), healthy = route("xiaomi-token-plan-sgp");
  const verify = deepseek.runtime.verifyRuntime, hold = deferred();
  let holding = true;
  deepseek.runtime.verifyRuntime = async (options) => { if (holding) await hold.promise; return verify(options); };
  const outputTokens = piProductionOutputTokens("xiaomi-token-plan-sgp");
  healthy.runtime.createConfinedInstance = async () => ({
    transport: { onLocalWrite() {} },
    selectionCatalog: { maxOutputTokens: outputTokens },
    attestContainment: async () => ({ workspace: "empty-readonly", repositoryMounted: false,
      tools: "denied", directNetwork: "unavailable", maxOutputTokens: outputTokens }),
    cleanup: async () => ({ status: "CONFIRMED_EMPTY", runRootRemoved: true, credentialRemoved: true,
      providerEgress: { closed: true, socketRemoved: true } }),
  });
  const adapter = await createPiExtendedMultiReadOnlyAdapter({ featureDir,
    apiKeyRoutes: [deepseek, healthy], routeReadinessDeadlineMs: 25 });
  try {
    const ready = await adapter.readinessCheck();
    assert.equal(ready.status, "ready");
    assert.equal(ready.eligible, true);
    assert.equal(ready.timedOut, true);
    assert.ok(ready.modelOptions.length > 0 &&
      ready.modelOptions.every(({ id }) => id.startsWith("xiaomi-token-plan-sgp/")));
    assert.deepEqual(ready.routeStates.map(({ providerId, state }) => [providerId, state]),
      [["deepseek", "pending"], ["xiaomi-token-plan-sgp", "ready"]]);
    assert.deepEqual(ready.routeGaps.map(({ providerId, state }) => [providerId, state]), [["deepseek", "pending"]]);
    assert.equal(ready.writeState, "available");
    assert.equal((await adapter.discoverModelOptions()).refreshed, true);
    const session = await adapter.createSession({ childId: "xiaomi-beside-held-deepseek", targetMode: "read-only",
      target: "/workspace", selection: { modelId: roles["xiaomi-token-plan-sgp"].modelIds[0], effortId: "high",
        runtimeRevision: ready.runtimeRevision, catalogRevision: ready.catalogRevision } });
    assert.equal(session.provider, "xiaomi-token-plan-sgp");
    assert.equal((await adapter.cancel({ childId: "xiaomi-beside-held-deepseek", ...session })).reconciled, true);
    const refused = await adapter.createSession({ childId: "deepseek-while-held", targetMode: "read-only",
      target: "/workspace", selection: { modelId: roles.deepseek.modelIds[0], effortId: "off",
        runtimeRevision: ready.runtimeRevision, catalogRevision: ready.catalogRevision } }).then(() => null, (error) => error);
    assert.ok(refused instanceof Error, "a pending route must not dispatch");
    assert.match(refused.message, /has not finished/);
    assert.doesNotMatch(refused.message, /unavailable|login|sign/i);
  } finally {
    holding = false;
    hold.resolve();
    assert.equal((await adapter.shutdown()).confirmedEmpty, true);
  }
});

test("Pi inventory returns ready providers before a slow sibling finishes", async t => {
  const featureDir = await stageCore();
  t.after(() => rm(featureDir, { recursive: true, force: true }));
  const slow = route("deepseek"), healthy = route("xiaomi-token-plan-sgp");
  const verify = slow.runtime.verifyRuntime, hold = deferred();
  const profile = [];
  let proofs = 0;
  slow.runtime.verifyRuntime = async options => { proofs += 1; await hold.promise; return verify(options); };
  const adapter = await createPiExtendedMultiReadOnlyAdapter({ featureDir, apiKeyRoutes: [slow, healthy],
    routeReadinessDeadlineMs: 10_000, initialInventoryWaitMs: 30,
    onStartupRouteProfile: (phase, provider, outcome) => profile.push([phase, provider, outcome]) });
  try {
    const start = performance.now();
    const first = await adapter.readinessCheck();
    assert.ok(performance.now() - start < 1000, "the first inventory does not wait for the full route deadline");
    assert.equal(first.eligible, true);
    assert.ok(first.modelOptions.every(model => model.id.startsWith("xiaomi-token-plan-sgp/")));
    assert.deepEqual(first.routeStates.map(row => [row.providerId, row.state, row.timedOut]),
      [["deepseek", "pending", false], ["xiaomi-token-plan-sgp", "ready", false]]);
    assert.ok(profile.some(([phase, provider]) => phase === 'begin' && provider === 'deepseek'));
    assert.ok(profile.some(([phase, provider, outcome]) => phase === 'settled' && provider === 'xiaomi-token-plan-sgp' && outcome === 'success'));
    assert.ok(!profile.some(([phase, provider]) => phase === 'settled' && provider === 'deepseek'));
    await adapter.readinessCheck();
    assert.equal(proofs, 1, "refreshes join the still-running provider check");
    assert.equal(adapter.readinessSnapshot().routeStates.find(row => row.providerId === "deepseek").state, "pending");
    hold.resolve();
    const deadline = Date.now() + 1000;
    let snapshot = adapter.readinessSnapshot();
    while (snapshot.routeStates.some(row => row.state === "pending") && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 5));
      snapshot = adapter.readinessSnapshot();
    }
    assert.equal(snapshot.routeStates.find(row => row.providerId === "deepseek").state, "ready");
  } finally {
    hold.resolve();
    assert.equal((await adapter.shutdown()).confirmedEmpty, true);
  }
});

test("Pi progressive inventory marks a stalled route timed out and can recover", async t => {
  const featureDir = await stageCore();
  t.after(() => rm(featureDir, { recursive: true, force: true }));
  const slow = route("deepseek"), healthy = route("xiaomi-token-plan-sgp");
  const verify = slow.runtime.verifyRuntime, hold = deferred();
  let proofs = 0;
  slow.runtime.verifyRuntime = async options => { proofs += 1; await hold.promise; return verify(options); };
  const adapter = await createPiExtendedMultiReadOnlyAdapter({ featureDir, apiKeyRoutes: [slow, healthy],
    routeReadinessDeadlineMs: 50, initialInventoryWaitMs: 5 });
  try {
    const first = await adapter.readinessCheck();
    assert.equal(first.routeStates[0].timedOut, false);
    await new Promise(resolve => setTimeout(resolve, 75));
    const stalled = await adapter.readinessCheck();
    assert.equal(stalled.routeStates[0].state, "pending");
    assert.equal(stalled.routeStates[0].timedOut, true);
    assert.match(stalled.routeStates[0].reason, /timed out/);
    assert.equal(proofs, 1, "a stalled check is shared across refreshes");
    hold.resolve();
    let recovered;
    for (let attempt = 0; attempt < 5; attempt++) {
      recovered = await adapter.readinessCheck();
      if (recovered.routeStates[0].state === "ready") break;
    }
    assert.equal(recovered.routeStates[0].state, "ready");
    assert.equal(recovered.routeStates[0].timedOut, false);
  } finally {
    hold.resolve();
    assert.equal((await adapter.shutdown()).confirmedEmpty, true);
  }
});

test("Pi API-key absent stored key is auth-failed with fixed text and recovers without echoing paths", async t => {
  const featureDir = await stageCore(); t.after(() => rm(featureDir, { recursive: true, force: true }));
  const admitted = route("deepseek");
  const verify = admitted.runtime.verifyRuntime;
  let refusal = "Pi literal API key is not available for this provider";
  admitted.runtime.verifyRuntime = async (options) => refusal === null ? verify(options) : {
    eligible: false, providerId: "deepseek", roleId: roles.deepseek.roleId, adapterVersion: "0.0.34",
    cliVersion: "1.0.4", runtimeIdentityVerified: false, confinementVerified: false,
    providerEgressVerified: false, reason: refusal };
  const adapter = await createPiExtendedMultiReadOnlyAdapter({ featureDir, apiKeyRoutes: [admitted] });
  t.after(() => adapter.shutdown());
  const absent = await adapter.readinessCheck();
  assert.equal(absent.status, "auth-failed");
  assert.equal(absent.reason, "Pi's stored API key is not available for this provider");
  assert.equal(absent.writeState, "unavailable");
  assert.equal(absent.eligible, false);
  assert.equal(absent.timedOut, false);
  assert.deepEqual(absent.routeStates.map(({ providerId, state }) => [providerId, state]), [["deepseek", "auth-failed"]]);
  refusal = "ENOENT: no such file or directory, stat '/home/tester/.pi/agent/auth.json'";
  const missing = await adapter.readinessCheck();
  assert.equal(missing.status, "auth-failed");
  assert.equal(missing.reason, "Pi's stored credential file is missing");
  assert.doesNotMatch(JSON.stringify(missing), /tester|auth\.json|\/home/);
  refusal = null;
  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  const restored = await adapter.readinessCheck();
  assert.equal(restored.status, "ready");
  assert.equal(restored.writeState, "available");
  assert.equal(restored.reason, null);
});

test("Pi API-key discovery refusal is observed as auth-failed without echoing provider text, then recovers", async t => {
  const featureDir = await stageCore(); t.after(() => rm(featureDir, { recursive: true, force: true }));
  const admitted = route("deepseek");
  const probe = admitted.runtime.probeModelOptions;
  let probeError = null;
  admitted.runtime.probeModelOptions = async (options) => {
    if (probeError) throw probeError;
    return probe(options);
  };
  const adapter = await createPiExtendedMultiReadOnlyAdapter({ featureDir, apiKeyRoutes: [admitted] });
  t.after(() => adapter.shutdown());
  probeError = new Error("401 Unauthorized: token sk-test-do-not-echo");
  const refused = await adapter.discoverModelOptions();
  assert.equal(refused.refreshed, false);
  assert.doesNotMatch(JSON.stringify(refused), /sk-test-do-not-echo/);
  const failed = await adapter.readinessCheck();
  assert.equal(failed.status, "auth-failed");
  assert.equal(failed.reason, "Pi model discovery reported an authentication failure");
  assert.equal(failed.eligible, false);
  assert.doesNotMatch(JSON.stringify(failed), /sk-test-do-not-echo/);
  probeError = null;
  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  assert.equal((await adapter.readinessCheck()).status, "ready");
});

test("Pi API-key held metadata probe is bounded, joins one launch, and recovers", async t => {
  const featureDir = await stageCore(); t.after(() => rm(featureDir, { recursive: true, force: true }));
  const admitted = route("deepseek");
  const probe = admitted.runtime.probeModelOptions;
  const hold = deferred();
  let probes = 0, holding = true;
  admitted.runtime.probeModelOptions = async (options) => {
    probes += 1;
    if (holding) await hold.promise;
    return probe(options);
  };
  const adapter = await createPiExtendedMultiReadOnlyAdapter({ featureDir, apiKeyRoutes: [admitted],
    routeReadinessDeadlineMs: 25 });
  try {
    const held = await adapter.discoverModelOptions();
    assert.equal(held.refreshed, false);
    assert.match(held.reason, /pending/);
    assert.equal((await adapter.discoverModelOptions()).refreshed, false);
    assert.equal(probes, 1, "repeated refreshes join the held metadata launch");
    const pending = await adapter.readinessCheck();
    assert.equal(pending.status, "pending");
    assert.equal(pending.writeState, "checking");
    assert.equal(pending.eligible, false);
    holding = false;
    hold.resolve();
    assert.equal((await adapter.discoverModelOptions()).refreshed, true);
    assert.equal(probes, 1);
    assert.equal((await adapter.readinessCheck()).status, "ready");
  } finally {
    holding = false;
    hold.resolve();
    await adapter.shutdown();
  }
});

test("Pi API-key runtime gaps stay unavailable, and a thrown or changing check is a retryable check failure", async t => {
  const featureDir = await stageCore(); t.after(() => rm(featureDir, { recursive: true, force: true }));
  const admitted = route("deepseek");
  let mode = "gap";
  admitted.runtime.verifyRuntime = async () => {
    if (mode === "throw") throw new Error("spawn EACCES");
    if (mode === "source") return { eligible: false, providerId: "deepseek", roleId: roles.deepseek.roleId,
      adapterVersion: "0.0.34", cliVersion: "1.0.4", runtimeIdentityVerified: false, confinementVerified: false,
      providerEgressVerified: false, reason: "Pi API-key source changed before projection" };
    return { eligible: false, providerId: "deepseek", roleId: roles.deepseek.roleId, adapterVersion: "0.0.34",
      cliVersion: "1.0.4", runtimeIdentityVerified: false, confinementVerified: false,
      providerEgressVerified: false, reason: "Pi candidate prerequisite failed" };
  };
  const adapter = await createPiExtendedMultiReadOnlyAdapter({ featureDir, apiKeyRoutes: [admitted] });
  t.after(() => adapter.shutdown());
  const gap = await adapter.readinessCheck();
  assert.equal(gap.status, "unavailable");
  assert.equal(gap.reason, "Pi candidate prerequisite failed");
  assert.equal(gap.writeState, "unavailable");
  mode = "throw";
  const thrown = await adapter.readinessCheck();
  assert.equal(thrown.status, "readiness-check-failed");
  assert.equal(thrown.writeState, "unknown");
  assert.equal(thrown.timedOut, false);
  assert.match(thrown.reason, /spawn EACCES/);
  mode = "source";
  const changing = await adapter.readinessCheck();
  assert.equal(changing.status, "readiness-check-failed");
  assert.equal(changing.reason, "Pi's stored credential changed during the check; retry");
  assert.equal(changing.writeState, "unknown");
});

test('Pi can resume a prior sessionId without a new session/new', async t => {
  const featureDir = await stageFakeCore(); t.after(() => rm(featureDir, { recursive: true, force: false }));
  const admitted = route('deepseek');
  const adapter = await createPiApiKeyReadOnlyAdapter({ featureDir, providerId: 'deepseek',
    verifyRuntime: admitted.runtime.verifyRuntime, probeModelOptions: admitted.runtime.probeModelOptions,
    shutdownRuntime: admitted.runtime.shutdown,
    createConfinedInstance: async () => ({ transport: { onLocalWrite() {} },
      selectionCatalog: { maxOutputTokens: piProductionOutputTokens('deepseek') },
      attestContainment: async () => ({ workspace: 'empty-readonly', repositoryMounted: false,
        tools: 'denied', directNetwork: 'unavailable', maxOutputTokens: piProductionOutputTokens('deepseek') }),
      cleanup: async () => ({ status: 'CONFIRMED_EMPTY', runRootRemoved: true,
        credentialRemoved: true, providerEgress: { closed: true, socketRemoved: true } }) }) });
  try {
    await adapter.discoverModelOptions();
    const ready = await adapter.readinessCheck();
    const base = { targetMode: "read-only", target: "/workspace",
      selection: { modelId: "deepseek/deepseek-flash", effortId: "off",
        runtimeRevision: ready.runtimeRevision, catalogRevision: ready.catalogRevision } };
    const first = await adapter.createSession({ childId: "pi-api-resume-source", ...base });
    const resumed = await adapter.resumeSession({ childId: "pi-api-resume-target", sessionId: first.sessionId, ...base });
    assert.equal(resumed.resumed, true);
    assert.equal(resumed.sessionId, first.sessionId);
    await assert.rejects(adapter.resumeSession({ childId: "pi-api-resume-bad", sessionId: "", ...base }), /prior sessionId/);
    const staleResume = { childId: "pi-api-resume-stale", sessionId: "saved-session", ...base,
      selection: { ...base.selection, runtimeRevision: "f".repeat(64) } };
    // Refused before it asked for a transport, so the host may retry the claim.
    await assert.rejects(adapter.resumeSession(staleResume), error => /runtime or selected catalog changed/.test(error.message) &&
      isBeforeTransportRefusal(error));
    // Once an accepted resume asks for its transport, a later failure is not such a refusal.
    await assert.rejects(witnessResume(async () => {
      await adapter.resumeSession({ ...staleResume, selection: base.selection });
      throw Error('after launch');
    })(), error => error.message === 'after launch' && !isBeforeTransportRefusal(error));
  } finally { assert.equal((await adapter.shutdown()).confirmedEmpty, true); }
});

test('a Pi API-key session is not prompted after its installed runtime changes', async t => {
  const featureDir = await stageFakeCore(); t.after(() => rm(featureDir, { recursive: true, force: false }));
  const entry = route('deepseek'), outputTokens = piProductionOutputTokens('deepseek');
  const verify = entry.runtime.verifyRuntime, probe = entry.runtime.probeModelOptions;
  let runtimeRevision = revision;
  Object.assign(entry.runtime, { verifyRuntime: async () => ({ ...await verify(), runtimeRevision }),
    probeModelOptions: async () => ({ ...await probe(), runtimeRevision }),
    createConfinedInstance: async () => ({ transport: { onLocalWrite() {} }, selectionCatalog: { maxOutputTokens: outputTokens },
      attestContainment: async () => ({ workspace: 'empty-readonly', repositoryMounted: false,
        tools: 'denied', directNetwork: 'unavailable', maxOutputTokens: outputTokens }),
      cleanup: async () => ({ status: 'CONFIRMED_EMPTY', runRootRemoved: true,
        credentialRemoved: true, providerEgress: { closed: true, socketRemoved: true } }) }) });
  // The composite follows runtime updates for new sessions.
  const adapter = await createPiExtendedMultiReadOnlyAdapter({ featureDir, apiKeyRoutes: [entry] });
  await adapter.discoverModelOptions();
  const ready = await adapter.readinessCheck();
  const session = await adapter.createSession({ childId: 'drift', targetMode: 'read-only', target: '/workspace',
    selection: { modelId: 'deepseek/deepseek-flash', effortId: 'off',
      runtimeRevision: ready.runtimeRevision, catalogRevision: ready.catalogRevision } });
  await assertRuntimeChangeStopsSession(adapter, { childId: 'drift', ...session }, {
    change: changed => { runtimeRevision = changed; }, prompts: () => globalThis.__piApiKeyFakePrompts ?? 0 });
  await adapter.shutdown();
});

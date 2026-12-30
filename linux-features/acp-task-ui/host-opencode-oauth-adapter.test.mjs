import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync,
  rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { assertBindingPersists } from "./child-task-binding.fixture.mjs";
import { createChildTaskStore } from "./child-task-store.mjs";
import { resolveSystemExecutable } from './host-system-runtime.mjs';
import { assertRuntimeChangeStopsSession } from "./session-runtime.fixture.mjs";

const featureRoot = path.resolve("linux-features/acp-task-ui");
const binary = await resolveSystemExecutable('opencode');
delete process.env.CODEX_LINUX_ACP_CHILD_TASK_ROOT;
delete process.env.XDG_STATE_HOME;

function stageModules(stage) {
  const source = readFileSync(path.join(featureRoot,
    "host-opencode-oauth-runtime.mjs"), "utf8");
  const body = source.match(/const SOURCE_FILES = Object\.freeze\(\[([\s\S]*?)\]\);/)?.[1];
  assert.ok(body);
  for (const [, relative] of body.matchAll(/["']([^"']+)["']/g)) {
    const original = relative.startsWith("acp/")
      ? path.resolve("scripts", relative) : path.join(featureRoot, relative);
    const destination = path.join(stage, relative);
    mkdirSync(path.dirname(destination), { recursive: true });
    copyFileSync(original, destination);
  }
  cpSync(path.resolve("scripts/acp/schema"), path.join(stage, "acp/schema"),
    { recursive: true, force: true });
  // The imports of these modules are wider than the runtime identity list.
  for (const file of ["host-project-folder.mjs", "host-project-folder-launch.mjs"])
    copyFileSync(path.join(featureRoot, file), path.join(stage, file));
  for (const line of readFileSync(path.join(featureRoot, "acp-core-files.txt"), "utf8").split("\n")) {
    const entry = line.trim();
    if (!entry || entry.startsWith("#")) continue;
    mkdirSync(path.dirname(path.join(stage, "acp", entry)), { recursive: true });
    copyFileSync(path.resolve("scripts/acp", entry), path.join(stage, "acp", entry));
  }
}

test('OAuth current-checkout setup requires a host-bound target', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'opencode-oauth-current-')), stage = path.join(root, 'stage');
  try {
    mkdirSync(stage); stageModules(stage);
    writeFileSync(path.join(stage, 'acp/core.mjs'), `export class AcpControlCore {
      async initialize() { throw Error('STUB_CORE_REACHED'); } shutdown() {}
    } export function appendSessionUpdate() {}`);
    const { createOpenCodeOauthReadOnlyAdapter } = await import(pathToFileURL(path.join(stage, 'host-opencode-oauth-adapter.mjs')).href);
    const revision = 'a'.repeat(64), modelId = 'xai/grok-4.7', checkout = path.join(root, 'checkout');
    const targetProof = { checkoutPath: checkout }, verified = async () => targetProof;
    let starts = 0, readProject = false;
    const diagnostics = { endpoint: 'fixture' };
    const admission = { roleId: 'opencode-current-oauth-readonly-contributor', admitted: true, providerId: 'xai',
      modelIds: [modelId], effortIds: ['high'], connectAuthority: 'api.x.ai:443', runtimeRevision: revision,
      modelTurnConfirmed: true, resumedTurnConfirmed: true, activeCancelConfirmed: true, emptyWorkspaceConfirmed: true,
      networkEgressConfirmed: true, admittedBy: 'fixture', evidence: 'provider-free fixture' };
    const instance = { version: '2.2.5', transport: {}, shellBroker: {}, assertWriteTarget: async () => {},
      attestFileOperations: async () => ({}), attestContainment: async () => ({ workspace: readProject ? 'project-readonly' : 'exact-current-checkout-writable',
        repositoryMounted: true, directNetwork: 'unavailable', developmentShell: 'approved-broker-workspace-no-credentials-no-network',
        tools: readProject ? 'project-read' : undefined, permissions: readProject ? 'project-read' : undefined,
        gitMetadata: 'hidden-run-owned-readonly-placeholder', parentCheckoutMounted: true, siblingWorktreesMounted: false,
        providerEgress: { connectAuthority: 'api.x.ai:443' } }), cleanup: async () => ({}) };
    const runtime = { providerId: 'xai', modelId, prerequisite: { authority: 'api.x.ai:443' },
      verifyRuntime: async () => ({ eligible: true, providerId: 'xai', modelId, adapterVersion: 'current-oauth-v1',
        cliVersion: '2.2.5', runtimeIdentityVerified: true, confinementVerified: true, providerEgressVerified: true, runtimeRevision: revision }),
      probeModelOptions: async () => ({ runtimeRevision: revision,
        modelDiscovery: { source: 'acp-session-config+current-cli-list', observedAt: new Date().toISOString() },
        modelOptions: [{ id: modelId, label: modelId, effortOptions: [{ id: 'high', label: 'High' }] }] }),
      createConfinedInstance: async request => {
        starts++; readProject = request.targetMode === 'read-only';
        assert.equal(request.diagnostics, diagnostics);
        if (!readProject) assert.equal(request.verifyCurrentCheckout, verified);
        return instance;
      },
      drainRetainedInstances: async () => ({ confirmedEmpty: true }) };
    const adapter = await createOpenCodeOauthReadOnlyAdapter({ featureDir: stage, runtime, runtimeRevision: revision });
    await adapter.discoverModelOptions(); const ready = await adapter.readinessCheck();
    await assert.rejects(adapter.createSession({ childId: 'reader', targetMode: 'read-only', target: '/workspace',
      projectRoot: checkout, diagnostics,
      selection: { modelId, effortId: 'high', runtimeRevision: revision, catalogRevision: ready.catalogRevision } }), /STUB_CORE_REACHED/);
    const request = { childId: 'direct', targetMode: 'current-branch', target: checkout, projectRoot: checkout,
      checkoutWriterProof: targetProof, verifyCurrentCheckout: verified, diagnostics,
      selection: { modelId, effortId: 'high', runtimeRevision: revision, catalogRevision: ready.catalogRevision } };
    assert.equal((await adapter.resolveTarget(request)).target, checkout);
    await assert.rejects(adapter.createSession({ ...request, verifyCurrentCheckout: null }), /CURRENT_CHECKOUT_AUTHORIZATION_UNAVAILABLE/);
    await assert.rejects(adapter.createSession(request), /STUB_CORE_REACHED/);
    assert.equal(starts, 2);
    await adapter.shutdown();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('OAuth current-checkout prompts use the fresh send authorization, including follow-ups', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'opencode-oauth-prompt-')), stage = path.join(root, 'stage');
  try {
    mkdirSync(stage); stageModules(stage);
    writeFileSync(path.join(stage, 'acp/core.mjs'), `export const stats = { prompts: 0, outcome: 'SUCCEEDED' };
      export class AcpControlCore {
        constructor() { this.job = { jobId: 'job-1', sessionId: 'session', configSelections: [
          { id: 'mode', type: 'select', options: [{ value: 'isolated-worktree-contributor' }] },
          { id: 'model', type: 'select', options: [{ value: 'xai/grok-4.7' }] },
          { id: 'effort', type: 'select', options: [{ value: 'high' }] }] }; }
        async initialize() {} async createSession() { return this.job; }
        async setConfigOption(_job, id, value) { this.job.configSelections.find(x => x.id === id).currentValue = value; return this.job; }
        observe() { return this.job; }
        async prompt() { stats.prompts++; return { outcome: stats.outcome, completeness: 'COMPLETE',
          admissible: stats.outcome === 'SUCCEEDED', reason: stats.outcome === 'SUCCEEDED' ? null : 'REMOTE_ERROR' }; }
        continueSession() { this.job.jobId = 'job-2'; return this.job; }
        async release() { return { released: true }; } shutdown() {}
      } export function appendSessionUpdate() {}`);
    writeFileSync(path.join(stage, 'acp/opencode-adapter.mjs'),
      'export async function waitForOpenCodeSessionConfig(_core, job) { return job; }\n');
    const { stats } = await import(pathToFileURL(path.join(stage, 'acp/core.mjs')).href);
    const { createOpenCodeOauthReadOnlyAdapter } = await import(pathToFileURL(path.join(stage, 'host-opencode-oauth-adapter.mjs')).href);
    const revision = 'a'.repeat(64), modelId = 'xai/grok-4.7', checkout = path.join(root, 'checkout');
    const targetProof = { checkoutPath: checkout }, verified = async () => targetProof;
    const admission = { roleId: 'opencode-current-oauth-readonly-contributor', admitted: true, providerId: 'xai',
      modelIds: [modelId], effortIds: ['high'], connectAuthority: 'api.x.ai:443', runtimeRevision: revision,
      modelTurnConfirmed: true, resumedTurnConfirmed: true, activeCancelConfirmed: true, emptyWorkspaceConfirmed: true,
      networkEgressConfirmed: true, admittedBy: 'fixture', evidence: 'provider-free fixture' };
    const instance = { version: '2.2.5', transport: {}, usageHome: '/fixture-opencode-home', shellBroker: {}, assertWriteTarget: async () => {},
      attestFileOperations: async () => ({}), attestContainment: async () => ({ workspace: 'exact-current-checkout-writable',
        repositoryMounted: true, directNetwork: 'unavailable', developmentShell: 'approved-broker-workspace-no-credentials-no-network',
        gitMetadata: 'hidden-run-owned-readonly-placeholder', parentCheckoutMounted: true, siblingWorktreesMounted: false,
        providerEgress: { connectAuthority: 'api.x.ai:443' } }), cleanup: async () => ({ status: 'CONFIRMED_EMPTY',
          remainingMembers: 0, runRootRemoved: true, providerEgress: { closed: true, socketRemoved: true, remainingPeers: 0 } }) };
    const runtime = { providerId: 'xai', modelId, prerequisite: { authority: 'api.x.ai:443' },
      verifyRuntime: async () => ({ eligible: true, providerId: 'xai', modelId, adapterVersion: 'current-oauth-v1',
        cliVersion: '2.2.5', runtimeIdentityVerified: true, confinementVerified: true, providerEgressVerified: true, runtimeRevision: revision }),
      probeModelOptions: async () => ({ runtimeRevision: revision,
        modelDiscovery: { source: 'acp-session-config+current-cli-list', observedAt: new Date().toISOString() },
        modelOptions: [{ id: modelId, label: modelId, effortOptions: [{ id: 'high', label: 'High' }] }] }),
      createConfinedInstance: async () => instance,
      drainRetainedInstances: async () => ({ confirmedEmpty: true }) };
    const adapter = await createOpenCodeOauthReadOnlyAdapter({ featureDir: stage, runtime, runtimeRevision: revision });
    await adapter.discoverModelOptions(); const ready = await adapter.readinessCheck();
    const created = await adapter.createSession({ childId: 'direct', targetMode: 'current-branch', target: checkout, projectRoot: checkout,
      checkoutWriterProof: targetProof, verifyCurrentCheckout: verified,
      selection: { modelId, effortId: 'high', runtimeRevision: revision, catalogRevision: ready.catalogRevision } });
    let checks = 0;
    const first = await adapter.sendMessage({ childId: 'direct', sessionId: created.sessionId, jobId: created.jobId,
      text: 'first', verifyCurrentCheckout: async () => { checks++; return targetProof; } });
    assert.equal(first.turnComplete, true); assert.equal(checks, 1); assert.equal(stats.prompts, 1);
    await assert.rejects(adapter.sendMessage({ childId: 'direct', sessionId: created.sessionId, jobId: first.nextJobId,
      text: 'follow-up', verifyCurrentCheckout: async () => { throw Error('revoked grant'); } }), /revoked grant/);
    assert.equal(stats.prompts, 1, 'a revoked follow-up never reaches ACP prompt');
    const verify = runtime.verifyRuntime, probe = runtime.probeModelOptions;
    const drifting = await adapter.createSession({ childId: 'drift', targetMode: 'current-branch', target: checkout, projectRoot: checkout,
      checkoutWriterProof: targetProof, verifyCurrentCheckout: verified,
      selection: { modelId, effortId: 'high', runtimeRevision: revision, catalogRevision: ready.catalogRevision } });
    const install = runtimeRevision => {
      runtime.verifyRuntime = async () => ({ ...await verify(), runtimeRevision });
      runtime.probeModelOptions = async () => ({ ...await probe(), runtimeRevision });
    };
    await assertRuntimeChangeStopsSession(adapter, { childId: 'drift', ...drifting, verifyCurrentCheckout: verified }, {
      change: install, prompts: () => stats.prompts });
    install(revision);
    assert.equal((await adapter.discoverModelOptions()).refreshed, true);
    stats.outcome = 'BLOCKED';
    const failedSession = await adapter.createSession({ childId: 'direct-failure', targetMode: 'current-branch', target: checkout,
      projectRoot: checkout, checkoutWriterProof: targetProof, verifyCurrentCheckout: verified,
      selection: { modelId, effortId: 'high', runtimeRevision: revision, catalogRevision: ready.catalogRevision } });
    let enteredCapture, releaseCapture;
    const entered = new Promise(resolve => { enteredCapture = resolve; });
    const release = new Promise(resolve => { releaseCapture = resolve; });
    const failedSend = adapter.sendMessage({ childId: 'direct-failure', sessionId: failedSession.sessionId,
      jobId: failedSession.jobId, text: 'failed turn', verifyCurrentCheckout: verified,
      captureUsageArtifact: async () => { enteredCapture(); await release; return null; } });
    await entered;
    const cancelling = adapter.cancel({ childId: 'direct-failure', sessionId: failedSession.sessionId, jobId: failedSession.jobId });
    releaseCapture();
    const [failed, cleanup] = await Promise.all([failedSend, cancelling]);
    assert.equal(failed.terminalSummary.outcome, 'BLOCKED');
    assert.equal(failed.cleanupComplete, true);
    assert.equal(cleanup.cancelled, false);
    assert.equal(cleanup.reconciled, true);
    await adapter.shutdown();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

async function openResponseEvidenceSession(t, { resume = false, configuredEffort = null } = {}) {
  const stage = mkdtempSync(path.join(os.tmpdir(), "opencode-oauth-evidence-"));
  t.after(() => rmSync(stage, { recursive: true, force: true }));
  stageModules(stage);
  const { createOpenCodeOauthReadOnlyAdapter } = await import(
    pathToFileURL(path.join(stage, "host-opencode-oauth-adapter.mjs")).href);

  const { isBeforeTransportRefusal, witnessResume } = await import(
    pathToFileURL(path.join(stage, "host-catalog-lease.mjs")).href);
  const childId = "oauth-response-evidence";
  const sessionId = "oauth-wire-binding";
  const providerId = "openai";
  const modelId = "openai/fixture-model";
  const cliVersion = "1.0.0";
  const runtimeRevision = "a".repeat(64);
  const connectAuthority = "chatgpt.com:443";
  const configOptions = [["mode", "readonly-contributor"], ["model", modelId]]
    .map(([id, value]) => ({ id, name: id, type: "select", currentValue: value,
      options: [{ value, name: value }] }));
  if (configuredEffort) {
    configOptions.push({ id: "effort", name: "Effort", type: "select", currentValue: configuredEffort,
      options: [{ value: configuredEffort, name: configuredEffort }] });
  }
  const configWrites = [];
  let transportStarts = 0;
  const prompts = [];
  const promptSent = Promise.withResolvers();
  let receive;
  let disconnect;
  const respond = (id, result) => receive({ jsonrpc: "2.0", id, result });
  const transport = {
    onMessage(handler) { receive = handler; },
    onClose(handler) { disconnect = handler; },
    close() {},
    send(frame) {
      const { id, method } = frame;
      switch (method) {
        case "initialize":
          return respond(id, { protocolVersion: 1,
            agentCapabilities: { sessionCapabilities: { resume: {}, close: {} } } });
        case "session/new":
          return respond(id, { sessionId, configOptions });
        case "session/resume":
          assert.equal(frame.params.sessionId, sessionId);
          return respond(id, { configOptions });
        case "session/set_config_option":
          configWrites.push(frame.params.configId);
          return respond(id, { configOptions });
        case "session/prompt":
          prompts.push(frame);
          promptSent.resolve(frame);
          return;
        case "session/close":
          return respond(id, {});
        default:
          throw new Error("Unexpected ACP method in OAuth fixture");
      }
    },
  };
  const runtime = {
    providerId, modelId, prerequisite: { authority: connectAuthority },
    verifyRuntime: async () => ({ providerId, modelId, cliVersion, runtimeRevision,
      eligible: true, adapterVersion: "current-oauth-v1", runtimeIdentityVerified: true,
      confinementVerified: true, providerEgressVerified: true }),
    probeModelOptions: async () => ({ runtimeRevision,
      modelDiscovery: { source: "acp-session-config+current-cli-list", observedAt: new Date().toISOString() },
      modelOptions: [{ id: modelId, effortOptions: [{ id: configuredEffort ?? "default" }] }] }),
    createConfinedInstance: async () => {
      transportStarts++;
      return {
        version: cliVersion, transport,
        attestContainment: async () => ({ workspace: "empty-readonly", repositoryMounted: false,
          directNetwork: "unavailable", tools: "denied", permissions: "denied",
          providerEgress: { connectAuthority } }),
        cleanup: async () => ({ status: "CONFIRMED_EMPTY", remainingMembers: 0, runRootRemoved: true,
          providerEgress: { closed: true, socketRemoved: true, remainingPeers: 0 } }),
      };
    },
    drainRetainedInstances: async () => ({ confirmedEmpty: true }),
  };
  const adapter = await createOpenCodeOauthReadOnlyAdapter({ featureDir: stage, runtime, runtimeRevision });
  t.after(() => adapter.shutdown());
  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  const { catalogRevision } = await adapter.readinessCheck();
  const responses = [];
  const retries = [];
  const selection = { modelId, effortId: configuredEffort ?? "default", runtimeRevision, catalogRevision };
  // Reports whether an accepted resume that then failed still counts as never launched.
  const resumeThenFail = options => witnessResume(async () => {
    const opened = await adapter.resumeSession(options);
    throw Object.assign(Error("after launch"), { opened });
  })().catch(error => { assert.equal(isBeforeTransportRefusal(error), false); return error.opened; });
  const session = await (resume ? resumeThenFail : adapter.createSession)({
    childId, targetMode: "read-only", target: "/workspace",
    ...(resume ? { sessionId } : {}),
    selection,
    onPromptResponse: (response) => responses.push(response),
    onOpenCodeRetry: (retry, jobId) => retries.push({ retry, jobId }),
  });
  assert.equal(session.sessionId, sessionId);
  return {
    session, responses, retries, prompts, configWrites,
    resumeRetained: retained => adapter.resumeSession({
      targetMode: "read-only", target: "/workspace", ...retained,
    }),
    isBeforeTransportRefusal, catalogSelection: selection, transportStarts: () => transportStarts,
    send: () => adapter.sendMessage({ childId, sessionId, jobId: session.jobId, text: "Respond once." }),
    promptSent: promptSent.promise,
    update: (update) => receive({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } }),
    respond,
    disconnect: () => disconnect({ reason: "stdout-error" }),
  };
}

test("OAuth response evidence binds one terminal response after repeated Agent retry status", async (t) => {
  const fixture = await openResponseEvidenceSession(t);
  const turn = fixture.send();
  const prompt = await Promise.race([fixture.promptSent, turn.then(() => assert.fail("Prompt did not reach transport"))]);
  for (const attempt of [1, 2]) {
    fixture.update({ sessionUpdate: "session_info_update", _meta: { "opencode/retry": { attempt } } });
  }
  const responsesBeforeTerminal = fixture.responses.length;
  fixture.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done." } });
  fixture.respond(prompt.id, { stopReason: "end_turn" });
  const result = await turn;

  const { sessionId, jobId } = fixture.session;
  assert.equal(prompt.params.sessionId, sessionId);
  assert.equal(fixture.prompts.length, 1);
  assert.equal(responsesBeforeTerminal, 0);
  assert.deepEqual(fixture.retries, [
    { retry: { attempt: 1, nextRetryAt: null }, jobId },
    { retry: { attempt: 2, nextRetryAt: null }, jobId },
    { retry: null, jobId },
  ]);
  assert.deepEqual(fixture.responses, [{
    schemaVersion: 1, requestId: prompt.id, jobId, sessionId,
    responseKind: "result", wireStopReason: "end_turn", errorCode: null,
  }]);
  assert.equal(result.turnComplete, true);
  assert.doesNotMatch(result.originalTerminalJson, /opencode\/retry/);
});

test("OAuth response evidence stays absent when a resumed prompt loses its transport", async (t) => {
  const fixture = await openResponseEvidenceSession(t, { resume: true });
  const turn = fixture.send();
  const prompt = await Promise.race([fixture.promptSent, turn.then(() => assert.fail("Prompt did not reach transport"))]);
  fixture.disconnect();
  const result = await turn;

  assert.equal(prompt.params.sessionId, fixture.session.sessionId);
  assert.equal(fixture.prompts.length, 1);
  assert.deepEqual(fixture.responses, []);
  assert.equal(result.turnComplete, false);
  assert.equal(result.terminalSummary.admissible, false);
  assert.equal(result.terminalSummary.failure.code, "TRANSPORT_LOST");
  assert.equal(result.terminalSummary.failure.replaySafe, false);
});

function addCredential(dbPath) {
  const encoded = Buffer.from(JSON.stringify({ type: "oauth",
    access: "synthetic-xai-access", refresh: "synthetic-refresh-not-projected",
    expires: Date.now() + 60 * 60_000 })).toString("hex").toUpperCase();
  execFileSync("/usr/bin/sqlite3", [dbPath,
    `insert into credential(integration_id,active,value) values('xai',1,cast(X'${encoded}' as text));`],
  { stdio: "ignore" });
}

test("OAuth adapter discovers models and closes an idle confined ACP session", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "opencode-oauth-adapter-test-"));
  const stage = path.join(root, "stage");
  const dbPath = path.join(root, "opencode.db");
  mkdirSync(stage);
  let adapter;
  try {
    stageModules(stage);
    execFileSync("/usr/bin/sqlite3", [dbPath,
      "create table credential(integration_id text, active integer, value text);"],
    { stdio: "ignore" });
    addCredential(dbPath);
    const runtimeModule = await import(pathToFileURL(path.join(stage,
      "host-opencode-oauth-runtime.mjs")).href);
    const adapterModule = await import(pathToFileURL(path.join(stage,
      "host-opencode-oauth-adapter.mjs")).href);
    const runtime = runtimeModule.createOpenCodeCurrentOauthRuntime({ featureDir: stage,
      providerId: "xai", modelId: "xai/grok-4.7", binaryPath: binary, dbPath, home: root,
      loadCliListing: async () => ({ observedAt: new Date().toISOString(),
        models: [{ id: "xai/grok-4.7", label: "Grok 4.7" },
          { id: "xai/grok-4.6", label: "Grok 4.6" }] }) });
    const proof = await runtime.verifyRuntime({ fresh: true });
    assert.equal(proof.eligible, true, proof.reason);
    await assert.rejects(() => adapterModule.createOpenCodeOauthReadOnlyAdapter({
      featureDir: stage, runtime, runtimeRevision: "invalid" }), /provider\/model route/);
    adapter = await adapterModule.createOpenCodeOauthReadOnlyAdapter({
      featureDir: stage, runtime, runtimeRevision: proof.runtimeRevision });
    assert.equal((await adapter.readinessCheck()).eligible, false);
    const discovered = await adapter.discoverModelOptions();
    assert.equal(discovered.refreshed, true, discovered.reason);
    const available = await adapter.readinessCheck();
    assert.equal(available.eligible, true);
    assert.equal(available.modelOptions[0].id, "xai/grok-4.7");
    assert.equal(available.modelOptions[0].verificationStatus, undefined);
    assert.equal(available.modelOptions[1].id, "xai/grok-4.6");
    assert.equal(available.modelOptions[1].verificationStatus, undefined);
    const childId = "provider-free-idle-child";
    const selectedEffort = available.modelOptions[0].effortOptions[0];
    const selection = { runtimeRevision: proof.runtimeRevision,
      catalogRevision: available.catalogRevision, modelId: "xai/grok-4.7",
      effortId: selectedEffort.id };
    await assert.rejects(() => adapter.createSession({ childId,
      parentTaskId: "parent-fixture", targetMode: "read-only",
      target: "/workspace", selection: { ...selection,
        modelId: "xai/not-listed" } }), /selected model/);
    const opened = await adapter.createSession({ childId,
      parentTaskId: "parent-fixture", targetMode: "read-only",
      target: "/workspace", selection });
    assert.equal(opened.model, "xai/grok-4.7");
    if (selectedEffort.label === "Provider default (no ACP effort control)") {
      assert.equal(opened.observedEffortId, undefined);
      assert.equal(opened.observedConfigSource, undefined);
    } else {
      assert.equal(opened.observedModelId, selection.modelId);
      assert.equal(opened.observedEffortId, selection.effortId);
      assert.equal(opened.observedConfigSource, "acp-session-config-echo");
    }
    // The host persists exactly this shape as the child binding before any
    // prompt is dispatched; a shape the store rejects settles the start into
    // reconciliation with no agent reached.
    await assertBindingPersists("opencode", opened);
    assert.equal(adapter.hasLiveChild(childId), true);
    const cancelled = await adapter.cancel({ childId,
      sessionId: opened.sessionId, jobId: opened.jobId });
    assert.equal(cancelled.cancelled, true);
    assert.equal(cancelled.reconciled, true);
    assert.equal(adapter.hasLiveChild(childId), false);
    assert.equal((await adapter.shutdown()).confirmedEmpty, true);
    adapter = null;
  } finally {
    if (adapter) {
      const drained = await adapter.shutdown();
      assert.equal(drained.confirmedEmpty, true);
    }
    rmSync(root, { recursive: true });
  }
});

test("OAuth opening leaves unobserved effort unset and holds a retained Step 5 tuple", async t => {
  const fixture = await openResponseEvidenceSession(t);
  assert.deepEqual(fixture.configWrites, ["mode", "model"]);
  assert.equal(fixture.session.model, fixture.catalogSelection.modelId);
  assert.equal(fixture.session.observedEffortId, undefined);
  assert.equal(fixture.session.observedConfigSource, undefined);
  await assertBindingPersists("opencode", fixture.session, fixture.catalogSelection);

  const rootDir = mkdtempSync(path.join(os.tmpdir(), "opencode-step5-retained-"));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const store = createChildTaskStore({ rootDir });
  const oldSelection = { ...fixture.catalogSelection, modelId: "opencode-go/step-5", effortId: "high" };
  const { childId } = await store.create({ parentTaskId: "parent", agentKind: "opencode",
    targetMode: "read-only", target: "/workspace", actor: "codex", text: "Retained selection", ...oldSelection });
  await store.setBinding({ childId, sessionId: fixture.session.sessionId,
    connectionId: fixture.session.connectionId, provider: "opencode-go", model: oldSelection.modelId });
  const before = (await store.read({ childId })).child;
  assert.equal(before.effortId, "high");
  await assert.rejects(fixture.resumeRetained({ childId, sessionId: before.binding.sessionId,
    selection: { modelId: before.modelId, effortId: before.effortId, catalogRevision: before.catalogRevision,
      runtimeRevision: before.runtimeRevision } }), error => {
    assert.equal(error.code, "SESSION_PREFLIGHT_REJECTED");
    assert.match(error.message, /selected model, effort, catalog, or route changed/);
    return fixture.isBeforeTransportRefusal(error);
  });
  assert.deepEqual((await store.read({ childId })).child, before);
  assert.equal(fixture.transportStarts(), 1);
  assert.equal(fixture.prompts.length, 0);
});

test("OAuth opening persists effort when ACP echoes the selected control", async t => {
  const fixture = await openResponseEvidenceSession(t, { configuredEffort: "high" });
  assert.deepEqual(fixture.configWrites, ["mode", "model", "effort"]);
  assert.equal(fixture.session.observedModelId, fixture.catalogSelection.modelId);
  assert.equal(fixture.session.observedEffortId, "high");
  assert.equal(fixture.session.observedConfigSource, "acp-session-config-echo");
  await assertBindingPersists("opencode", fixture.session, fixture.catalogSelection);
});

import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { createInMemoryTransportPair } from "../../scripts/acp/in-memory-transport.mjs";
import { TESTED_ACP_VERSIONS } from "./host-system-runtime.mjs";
import { ScriptedAgent } from "../../scripts/acp/lab/scripted-agent.mjs";
import { assertRuntimeChangeStopsSession } from "./session-runtime.fixture.mjs";

async function stageDiscoverHarness() {
  const root = await mkdtemp(path.join(process.env.TMPDIR || os.tmpdir(), "opencode-discover-"));
  const featureDir = path.join(root, "feature");
  await mkdir(path.join(featureDir, "acp"), { recursive: true });
  await cp(path.resolve("linux-features/acp-task-ui/host-opencode-adapter.mjs"),
    path.join(featureDir, "host-opencode-adapter.mjs"));
  await cp(path.resolve("linux-features/acp-task-ui/host-catalog-lease.mjs"),
    path.join(featureDir, "host-catalog-lease.mjs"));
  await writeFile(path.join(featureDir, "acp/core.mjs"),
    "export class AcpControlCore {}\nexport function appendSessionUpdate() {}\n");
  const { createOpenCodeReadOnlyAdapter, opencodeUsageLocator } =
    await import(pathToFileURL(path.join(featureDir, "host-opencode-adapter.mjs")).href);
  return { root, featureDir, createOpenCodeReadOnlyAdapter, opencodeUsageLocator };
}

function discoverFixture(revision) {
  const modelId = "opencode-go/glm-5.3-flash";
  const proof = { eligible: true, adapterVersion: "2.2.5", cliVersion: "2.2.5",
    runtimeIdentityVerified: true, confinementVerified: true, providerEgressVerified: true,
    runtimeRevision: revision };
  const admission = { roleId: "opencode-2012-readonly-contributor", admitted: true,
    runtimeRevision: revision, modelIds: [modelId], connectAuthority: "opencode.ai:443",
    admittedBy: "fixture", evidence: "no provider requests" };
  return { modelId, proof, admission };
}

test("OpenCode discovery short-circuits a fresh lease without re-probing", async () => {
  const { root, featureDir, createOpenCodeReadOnlyAdapter } = await stageDiscoverHarness();
  try {
    const revision = "b".repeat(64);
    const { modelId, proof, admission } = discoverFixture(revision);
    let probes = 0;
    const verifyArgs = [];
    const adapter = await createOpenCodeReadOnlyAdapter({ featureDir,
      verifyRuntime: async (opts) => { verifyArgs.push(opts); return proof; },
      probeModelOptions: async () => {
        probes += 1;
        return { modelOptions: [{ id: modelId, label: modelId,
            effortOptions: [{ id: "max", label: "Max" }] }],
          modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() },
          runtimeRevision: revision };
      },
      resolveReadOnlyTarget: async () => "/workspace",
      createConfinedInstance: async () => { throw new Error("unexpected start"); },
      drainRetainedInstances: async () => ({}),
      modelId, connectAuthority: admission.connectAuthority, runtimeRevision: revision });
    assert.equal((await adapter.discoverModelOptions()).refreshed, true);
    assert.equal((await adapter.discoverModelOptions()).refreshed, true);
    assert.equal(probes, 1);
    assert.ok(verifyArgs.length >= 2);
    assert.ok(verifyArgs.every((opts) => opts?.fresh !== true));
    await adapter.shutdown();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("OpenCode adapter provider catalog follows its configured route, not a static owner list", async () => {
  const { root, featureDir, createOpenCodeReadOnlyAdapter } = await stageDiscoverHarness();
  try {
    const revision = "c".repeat(64);
    const modelId = "deepseek/deepseek-v4-flash";
    const proof = { eligible: true, adapterVersion: "2.2.5", cliVersion: "2.2.5",
      runtimeIdentityVerified: true, confinementVerified: true, providerEgressVerified: true,
      runtimeRevision: revision };
    const calls = [];
    const adapter = await createOpenCodeReadOnlyAdapter({ featureDir,
      verifyRuntime: async () => proof,
      probeModelOptions: async () => ({ modelOptions: [], modelDiscovery: null }),
      probeProviderModelOptions: async ({ providerId }) => {
        calls.push(providerId);
        return { providerId,
          modelOptions: [{ id: `${providerId}/deepseek-v4-flash`, label: "DeepSeek V4 Flash",
            effortOptions: [{ id: "high", label: "High" }] }],
          modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() },
          runtimeIdentityVerified: true, confinementVerified: true,
          acpConfigEchoVerified: true, cleanupComplete: true,
          providerEgress: { acceptedConnections: 0 }, promptCount: 0 };
      },
      resolveReadOnlyTarget: async () => "/workspace",
      createConfinedInstance: async () => { throw new Error("unexpected start"); },
      drainRetainedInstances: async () => ({ confirmedEmpty: true }),
      modelId, connectAuthority: "api.deepseek.com:443", runtimeRevision: revision });
    assert.deepEqual(adapter.providerOptions().map((provider) => provider.id), ["deepseek"]);
    assert.deepEqual(await adapter.discoverProviderModelOptions({ providerId: "xai" }),
      { refreshed: false, reason: "OpenCode provider is not configured" });
    assert.deepEqual(calls, []);
    assert.equal((await adapter.discoverProviderModelOptions({ providerId: "deepseek" })).refreshed, true);
    assert.deepEqual(calls, ["deepseek"]);
    assert.equal(adapter.providerCatalog("deepseek").modelOptions[0].id, modelId);
    assert.equal(adapter.providerCatalog("xai"), null);
    await adapter.shutdown();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("OpenCode version labels do not gate a proved runtime or replace its isolation proof", async () => {
  const { root, featureDir, createOpenCodeReadOnlyAdapter } = await stageDiscoverHarness();
  try {
    const revision = 'a'.repeat(64), modelId = 'opencode-go/fixture-model';
    const proof = { eligible: true, adapterVersion: '9.9.9', cliVersion: null,
      runtimeIdentityVerified: true, confinementVerified: true, providerEgressVerified: true, runtimeRevision: revision };
    const adapter = await createOpenCodeReadOnlyAdapter({ featureDir, verifyRuntime: async () => proof,
      probeModelOptions: async () => ({ runtimeRevision: revision,
        modelOptions: [{ id: modelId, label: 'Fixture', effortOptions: [{ id: 'high', label: 'High' }] }],
        modelDiscovery: { source: 'acp-session-config', observedAt: new Date().toISOString() } }),
      resolveReadOnlyTarget: async () => '/workspace', createConfinedInstance: async () => { throw Error('unexpected start'); },
      drainRetainedInstances: async () => ({}), modelId, connectAuthority: 'opencode.ai:443', runtimeRevision: revision });
    assert.equal((await adapter.discoverModelOptions()).refreshed, true);
    const ready = await adapter.readinessCheck();
    assert.equal(ready.eligible, true);
    // The adapter reports the feature's owning tested CLI version, so a stale
    // local pin cannot make the panel claim the installed CLI is untested.
    assert.equal(ready.expectedCliVersion, TESTED_ACP_VERSIONS.opencode.cli);
    assert.equal(ready.expectedVersion, TESTED_ACP_VERSIONS.opencode.cli);
    proof.confinementVerified = false;
    assert.equal((await adapter.discoverModelOptions()).refreshed, false, 'isolation proof is still required');
    await adapter.shutdown();
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("OpenCode discovery re-probes past the lease and fails closed on drift", async () => {
  const { root, featureDir, createOpenCodeReadOnlyAdapter } = await stageDiscoverHarness();
  const realNow = Date.now;
  try {
    const revision = "c".repeat(64);
    const { modelId, proof, admission } = discoverFixture(revision);
    let probes = 0;
    let proofRevision = revision;
    const adapter = await createOpenCodeReadOnlyAdapter({ featureDir,
      verifyRuntime: async () => ({ ...proof, runtimeRevision: proofRevision }),
      probeModelOptions: async () => {
        probes += 1;
        return { modelOptions: [{ id: modelId, label: modelId,
            effortOptions: [{ id: "max", label: "Max" }] }],
          modelDiscovery: { source: "acp-session-config", observedAt: new Date(Date.now()).toISOString() },
          runtimeRevision: revision };
      },
      resolveReadOnlyTarget: async () => "/workspace",
      createConfinedInstance: async () => { throw new Error("unexpected start"); },
      drainRetainedInstances: async () => ({}),
      modelId, connectAuthority: admission.connectAuthority, runtimeRevision: revision });
    assert.equal((await adapter.discoverModelOptions()).refreshed, true);
    assert.equal(probes, 1);
    Date.now = () => realNow() + 25 * 3600 * 1000;
    assert.equal((await adapter.discoverModelOptions()).refreshed, true);
    assert.equal(probes, 2);
    proofRevision = "d".repeat(64);
    assert.equal((await adapter.discoverModelOptions()).refreshed, false);
    assert.equal(probes, 3);
    await adapter.shutdown();
  } finally {
    Date.now = realNow;
    await rm(root, { recursive: true, force: true });
  }
});

test('OpenCode discovers an upgraded runtime without accepting an old selection', async () => {
  const { root, featureDir, createOpenCodeReadOnlyAdapter } = await stageDiscoverHarness();
  try {
    const revision = 'a'.repeat(64);
    const { modelId, proof, admission } = discoverFixture(revision);
    let installedRevision = revision, starts = 0;
    const adapter = await createOpenCodeReadOnlyAdapter({ featureDir,
      verifyRuntime: async () => ({ ...proof, runtimeRevision: installedRevision }),
      probeModelOptions: async () => ({ modelOptions: [{ id: modelId, label: modelId,
        effortOptions: [{ id: 'max', label: 'Max' }] }],
        modelDiscovery: { source: 'acp-session-config', observedAt: new Date().toISOString() },
        runtimeRevision: installedRevision }),
      resolveReadOnlyTarget: async () => '/workspace',
      createConfinedInstance: async () => { starts++; throw Error('unexpected start'); },
      drainRetainedInstances: async () => ({ confirmedEmpty: true }),
      modelId, connectAuthority: admission.connectAuthority, runtimeRevision: revision });
    try {
      assert.equal((await adapter.discoverModelOptions()).refreshed, true);
      const old = await adapter.readinessCheck();
      installedRevision = 'b'.repeat(64);
      assert.equal((await adapter.readinessCheck()).eligible, false);
      assert.equal((await adapter.discoverModelOptions()).refreshed, true);
      const ready = await adapter.readinessCheck();
      assert.equal(ready.eligible, true);
      assert.equal(ready.runtimeRevision, installedRevision);
      await assert.rejects(adapter.createSession({ childId: 'old', targetMode: 'read-only', target: '/workspace',
        selection: { modelId, effortId: 'max', runtimeRevision: old.runtimeRevision,
          catalogRevision: old.catalogRevision } }), /selection|catalog|stale/i);
      assert.equal(starts, 0);
    } finally { await adapter.shutdown(); }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("isolated-worktree session setup reaches transport init without a scope error", async () => {
  const scratch = process.env.TMPDIR || os.tmpdir();
  const root = await mkdtemp(path.join(scratch, "opencode-adapter-write-"));
  try {
    const featureDir = path.join(root, "feature");
    await cp(path.resolve("linux-features/acp-task-ui"), featureDir, { recursive: true });
    await mkdir(path.join(featureDir, "acp"), { recursive: true });
    const manifest = (await readFile(path.join(featureDir, "acp-core-files.txt"), "utf8"))
      .split(/\n/).map((s) => s.trim()).filter((s) => s && !s.startsWith("#"));
    for (const f of manifest) {
      await mkdir(path.dirname(path.join(featureDir, "acp", f)), { recursive: true });
      await cp(path.join(path.resolve("scripts/acp"), f), path.join(featureDir, "acp", f));
    }
    await writeFile(path.join(featureDir, "acp/core.mjs"),
      `export class AcpControlCore {
        constructor() {}
        async initialize() { throw new Error("STUB_CORE_REACHED"); }
        shutdown() {}
      }
      export function appendSessionUpdate() {}\n`);
    const { createOpenCodeReadOnlyAdapter } =
      await import(pathToFileURL(path.join(featureDir, "host-opencode-adapter.mjs")).href);
    const revision = "a".repeat(64);
    const modelId = "opencode-go/glm-5.3-flash", effortId = "high";
    const proof = { eligible: true, adapterVersion: "2.2.5", cliVersion: "2.2.5",
      runtimeIdentityVerified: true, confinementVerified: true, providerEgressVerified: true,
      runtimeRevision: revision };
    const discovered = { modelOptions: [{ id: modelId, label: modelId,
        effortOptions: [{ id: effortId, label: "High" }] }],
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() },
      runtimeRevision: revision };
    const transport = { send: async () => ({}),
      onMessage: () => {}, onClose: () => {}, close: () => {} };
    let currentCheckout = false, readProject = false, writerProject = null;
    const diagnostics = { endpoint: 'fixture' };
    const instance = { version: "2.2.5", transport, shellBroker: {},
      assertWriteTarget: async () => {}, attestFileOperations: async () => ({}),
      attestContainment: async () => ({ workspace: readProject ? "project-readonly" : currentCheckout ? "exact-current-checkout-writable" : "exact-working-tree-writable", repositoryMounted: true,
        tools: readProject ? "project-read" : undefined,
        gitMetadata: "hidden-run-owned-readonly-placeholder", parentCheckoutMounted: currentCheckout,
        siblingWorktreesMounted: false, directNetwork: "unavailable",
        permissions: readProject ? "project-read" : "ordered-deny-all-then-allow", bootstrapNetwork: "disabled",
        developmentShell: "approved-broker-workspace-no-credentials-no-network",
        providerEgress: { closed: false, connectAuthority: "opencode.ai:443" } }),
      cleanup: async () => ({ status: "CONFIRMED_EMPTY", remainingMembers: 0, escalated: false,
        runRootRemoved: true, providerEgress: { closed: true, socketRemoved: true } }) };
    const adapter = await createOpenCodeReadOnlyAdapter({ featureDir,
      verifyRuntime: async () => proof, probeModelOptions: async () => discovered,
      createConfinedWriter: async request => { readProject = false; currentCheckout = request.targetMode === 'current-branch'; writerProject = request.projectRoot; return instance; },
      resolveReadOnlyTarget: async () => "/workspace",
      createConfinedInstance: async request => { assert.equal(request.diagnostics, diagnostics); readProject = true; return instance; },
      drainRetainedInstances: async () => ({}),
      modelId, connectAuthority: "opencode.ai:443", runtimeRevision: revision });
    assert.equal((await adapter.discoverModelOptions()).refreshed, true);
    const ready = await adapter.readinessCheck();
    await assert.rejects(adapter.createSession({ childId: 'reader', targetMode: 'read-only', target: '/workspace',
      projectRoot: path.join(root, 'project'), diagnostics,
      selection: { modelId, effortId, runtimeRevision: ready.runtimeRevision, catalogRevision: ready.catalogRevision } }), /STUB_CORE_REACHED/);
    const target = path.join(root, 'worktree'), checkoutWriterProof = { checkoutPath: target };
    assert.equal((await adapter.resolveTarget({ targetMode: 'current-branch', checkoutWriterProof })).target, target);
    await assert.rejects(adapter.resolveTarget({ targetMode: 'current-branch' }), /selected write target/);
    await assert.rejects(adapter.createSession({ childId: "writer", targetMode: "isolated-worktree",
      target: path.join(root, "worktree"), worktree: { path: path.join(root, "worktree") }, projectRoot: path.join(root, "private-base"),
      selection: { modelId, effortId, runtimeRevision: ready.runtimeRevision,
        catalogRevision: ready.catalogRevision } }), /STUB_CORE_REACHED/);
    assert.equal(writerProject, path.join(root, "private-base"));
    const direct = { childId: 'direct', targetMode: 'current-branch', target, projectRoot: target, checkoutWriterProof,
      selection: { modelId, effortId, runtimeRevision: ready.runtimeRevision, catalogRevision: ready.catalogRevision } };
    await assert.rejects(adapter.createSession(direct), /current-checkout authorization/);
    await assert.rejects(adapter.createSession({ ...direct, verifyCurrentCheckout: async () => checkoutWriterProof }), /STUB_CORE_REACHED/);
    await adapter.shutdown();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('OpenCode direct-key current-checkout follow-ups require fresh authorization', async () => {
  const { root, featureDir, createOpenCodeReadOnlyAdapter } = await stageDiscoverHarness();
  try {
    for (const file of ['host-project-context.mjs', 'host-project-folder.mjs', 'host-project-folder-launch.mjs'])
      await cp(path.resolve('linux-features/acp-task-ui', file), path.join(featureDir, file));
    await cp(path.resolve('scripts/acp/opencode-tool-contract.mjs'), path.join(featureDir, 'acp/opencode-tool-contract.mjs'));
    await writeFile(path.join(featureDir, 'acp/opencode-adapter.mjs'),
      'export async function waitForOpenCodeSessionConfig(_core, job) { return job; }\n');
    await writeFile(path.join(featureDir, 'acp/core.mjs'), `export const stats = { prompts: 0 };
      export class AcpControlCore {
        constructor() { this.job = { jobId: 'job-1', sessionId: 'session', configSelections: [
          { id: 'mode', type: 'select', options: [{ value: 'isolated-worktree-contributor' }] },
          { id: 'model', type: 'select', options: [{ value: 'opencode-go/glm-5.3-flash' }] },
          { id: 'effort', type: 'select', options: [{ value: 'max' }] }] }; }
        async initialize() {} async createSession() { return this.job; }
        async setConfigOption(_job, id, value) { this.job.configSelections.find(x => x.id === id).currentValue = value; return this.job; }
        observe() { return this.job; }
        async prompt() { stats.prompts++; return { outcome: 'SUCCEEDED', completeness: 'COMPLETE', admissible: true }; }
        continueSession() { this.job.jobId = 'job-2'; return this.job; }
        async release() { return { released: true }; } shutdown() {}
      } export function appendSessionUpdate() {}`);
    const { stats } = await import(pathToFileURL(path.join(featureDir, 'acp/core.mjs')).href);
    const revision = 'a'.repeat(64), { modelId, proof, admission } = discoverFixture(revision);
    const target = path.join(root, 'checkout'), targetProof = { checkoutPath: target }, verified = async () => targetProof;
    const diagnostics = { request: async () => ({ ok: true }), close: async () => ({ closed: true }) };
    let writerOptions, installed = revision;
    const instance = { version: '2.2.5', transport: {}, shellBroker: {}, assertWriteTarget: async () => {},
      attestFileOperations: async () => ({}), attestContainment: async () => ({ workspace: 'exact-current-checkout-writable',
        repositoryMounted: true, directNetwork: 'unavailable', developmentShell: 'approved-broker-workspace-no-credentials-no-network',
        gitMetadata: 'hidden-run-owned-readonly-placeholder', parentCheckoutMounted: true, siblingWorktreesMounted: false,
        permissions: 'ordered-deny-all-then-allow', bootstrapNetwork: 'disabled',
        providerEgress: { closed: false, connectAuthority: 'opencode.ai:443' } }),
      cleanup: async () => ({ status: 'CONFIRMED_EMPTY', remainingMembers: 0, escalated: false, runRootRemoved: true,
        providerEgress: { closed: true, socketRemoved: true, remainingPeers: 0 } }) };
    const adapter = await createOpenCodeReadOnlyAdapter({ featureDir, modelId, connectAuthority: admission.connectAuthority, runtimeRevision: revision,
      verifyRuntime: async () => ({ ...proof, runtimeRevision: installed }),
      probeModelOptions: async () => ({ runtimeRevision: installed,
        modelDiscovery: { source: 'acp-session-config', observedAt: new Date().toISOString() },
        modelOptions: [{ id: modelId, label: modelId, effortOptions: [{ id: 'max', label: 'Max' }] }] }),
      resolveReadOnlyTarget: async () => '/workspace', createConfinedInstance: async () => instance,
      createConfinedWriter: async options => { writerOptions = options; return instance; },
      drainRetainedInstances: async () => ({ confirmedEmpty: true }) });
    await adapter.discoverModelOptions(); const ready = await adapter.readinessCheck();
    const created = await adapter.createSession({ childId: 'direct', targetMode: 'current-branch', target, projectRoot: target,
      checkoutWriterProof: targetProof, verifyCurrentCheckout: verified, diagnostics,
      selection: { modelId, effortId: 'max', runtimeRevision: revision, catalogRevision: ready.catalogRevision } });
    assert.equal(writerOptions.diagnostics, diagnostics);
    let checks = 0;
    const first = await adapter.sendMessage({ childId: 'direct', sessionId: created.sessionId, jobId: created.jobId,
      text: 'first', verifyCurrentCheckout: async () => { checks++; return targetProof; } });
    assert.equal(first.turnComplete, true); assert.equal(checks, 1); assert.equal(stats.prompts, 1);
    await assert.rejects(adapter.sendMessage({ childId: 'direct', sessionId: created.sessionId, jobId: first.nextJobId,
      text: 'follow-up', verifyCurrentCheckout: async () => ({ checkoutPath: target + '-changed' }) }), /PROMPT_AUTHORIZATION_CHANGED/);
    assert.equal(stats.prompts, 1, 'a changed checkout never reaches ACP prompt');
    const next = await adapter.createSession({ childId: 'drift', targetMode: 'current-branch', target, projectRoot: target,
      checkoutWriterProof: targetProof, verifyCurrentCheckout: verified, diagnostics,
      selection: { modelId, effortId: 'max', runtimeRevision: revision, catalogRevision: ready.catalogRevision } });
    await assertRuntimeChangeStopsSession(adapter, { childId: 'drift', ...next, verifyCurrentCheckout: verified }, {
      change: changed => { installed = changed; }, prompts: () => stats.prompts });
    await adapter.shutdown();
  } finally { await rm(root, { recursive: true, force: true }); }
});



test("OpenCode forces no fresh verification on the open path", async () => {
  const scratch = process.env.TMPDIR || os.tmpdir();
  const root = await mkdtemp(path.join(scratch, "opencode-adapter-fresh-"));
  try {
    const featureDir = path.join(root, "feature");
    await cp(path.resolve("linux-features/acp-task-ui"), featureDir, { recursive: true });
    await mkdir(path.join(featureDir, "acp"), { recursive: true });
    const manifest = (await readFile(path.join(featureDir, "acp-core-files.txt"), "utf8"))
      .split(/\n/).map((s) => s.trim()).filter((s) => s && !s.startsWith("#"));
    for (const f of manifest) {
      await mkdir(path.dirname(path.join(featureDir, "acp", f)), { recursive: true });
      await cp(path.join(path.resolve("scripts/acp"), f), path.join(featureDir, "acp", f));
    }
    const { createOpenCodeReadOnlyAdapter } =
      await import(pathToFileURL(path.join(featureDir, "host-opencode-adapter.mjs")).href);
    const revision = "e".repeat(64);
    const { modelId, proof, admission } = discoverFixture(revision);
    const freshFlags = [];
    const current = { mode: "readonly-contributor", model: modelId, effort: "max" };
    const selections = () => [
      { id: "mode", name: "Mode", type: "select", currentValue: current.mode,
        options: [{ value: "readonly-contributor", name: "Read-only" },
          { value: "isolated-worktree-contributor", name: "Isolated" }] },
      { id: "model", name: "Model", type: "select", currentValue: current.model,
        options: [{ value: modelId, name: modelId }] },
      { id: "effort", name: "Effort", type: "select", currentValue: current.effort,
        options: [{ value: "max", name: "Max" }] },
    ];
    let agent;
    const adapter = await createOpenCodeReadOnlyAdapter({ featureDir,
      verifyRuntime: async (opts) => { freshFlags.push(opts?.fresh === true); return proof; },
      probeModelOptions: async () => ({
        modelOptions: [{ id: modelId, label: modelId, effortOptions: [{ id: "max", label: "Max" }] }],
        modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() },
        runtimeRevision: revision }),
      resolveReadOnlyTarget: async () => "/workspace",
      createConfinedInstance: async () => {
        const pair = createInMemoryTransportPair();
        agent = new ScriptedAgent(pair.agent, { handlers: {
          "session/new"(frame, scripted) {
            scripted.sendResult(frame.id, { sessionId: "fresh-pin-session", configOptions: selections() });
          },
          'session/resume'(frame, scripted) { scripted.sendResult(frame.id, { configOptions: selections() }); },
          "session/set_config_option"(frame, scripted) {
            current[frame.params.configId] = frame.params.value;
            scripted.sendResult(frame.id, { configOptions: selections() });
          },
          "session/prompt"(frame, scripted) {
            scripted.sendNotification("session/update", { sessionId: "fresh-pin-session",
              update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "pinned" } } });
            scripted.sendResult(frame.id, { stopReason: "end_turn" });
          },
          "session/close"(frame, scripted) { scripted.sendResult(frame.id, {}); },
        } });
        return { version: "2.2.5", transport: pair.client,
          attestContainment: async () => ({ workspace: "synthetic-empty-repository-readonly",
            repositoryMounted: false, directNetwork: "unavailable", tools: "denied", permissions: "denied",
            providerEgress: { connectAuthority: "opencode.ai:443" } }),
          cleanup: async () => { agent.assertHealthy(); return { status: "CONFIRMED_EMPTY" }; } };
      },
      drainRetainedInstances: async () => ({}),
      modelId, connectAuthority: admission.connectAuthority, runtimeRevision: revision });
    assert.equal((await adapter.discoverModelOptions()).refreshed, true);
    freshFlags.length = 0;
    const ready = await adapter.readinessCheck();
    assert.equal(ready.eligible, true);
    const session = await adapter.createSession({ childId: "fresh-pin", targetMode: "read-only",
      target: "/workspace", selection: { modelId, effortId: "max",
        runtimeRevision: ready.runtimeRevision, catalogRevision: ready.catalogRevision } });
    const result = await adapter.sendMessage({ childId: "fresh-pin", sessionId: session.sessionId,
      jobId: session.jobId, text: "prove the path verified" });
    assert.equal(result.turnComplete, true);
    assert.equal(JSON.parse(result.originalTerminalJson).admissible, true);
    assert.equal(JSON.parse(result.originalTerminalJson).reason, result.terminalSummary.reason);
    assert.ok(freshFlags.length >= 3, "every open step must still verify");
    assert.equal(freshFlags.some(Boolean), false,
      "admission, session creation, and pre-prompt checks must reuse the proof window, never force fresh");
    await adapter.shutdown();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
test("plain OpenCode names the child's own usage home and captures the token split and speed", async () => {
  const scratch = process.env.TMPDIR || os.tmpdir();
  const root = await mkdtemp(path.join(scratch, "opencode-usage-capture-"));  try {
    const featureDir = path.join(root, "feature");
    await cp(path.resolve("linux-features/acp-task-ui"), featureDir, { recursive: true });
    await mkdir(path.join(featureDir, "acp"), { recursive: true });
    const manifest = (await readFile(path.join(featureDir, "acp-core-files.txt"), "utf8"))
      .split(/\n/).map((s) => s.trim()).filter((s) => s && !s.startsWith("#"));
    for (const f of manifest) {
      await mkdir(path.dirname(path.join(featureDir, "acp", f)), { recursive: true });
      await cp(path.join(path.resolve("scripts/acp"), f), path.join(featureDir, "acp", f));
    }
    const { createOpenCodeReadOnlyAdapter } =
      await import(pathToFileURL(path.join(featureDir, "host-opencode-adapter.mjs")).href);
    const revision = "f".repeat(64);
    const { modelId, proof, admission } = discoverFixture(revision);
    const usageHome = "/host/opencode-usage-home";
    const current = { mode: "readonly-contributor", model: modelId, effort: "max" };
    const selections = () => [
      { id: "mode", name: "Mode", type: "select", currentValue: current.mode,
        options: [{ value: "readonly-contributor", name: "Read-only" }] },
      { id: "model", name: "Model", type: "select", currentValue: current.model,
        options: [{ value: modelId, name: modelId }] },
      { id: "effort", name: "Effort", type: "select", currentValue: current.effort,
        options: [{ value: "max", name: "Max" }] },
    ];
    const order = [];
    let captured = null;
    let agent;
    const adapter = await createOpenCodeReadOnlyAdapter({ featureDir,
      verifyRuntime: async () => proof,
      probeModelOptions: async () => ({
        modelOptions: [{ id: modelId, label: modelId, effortOptions: [{ id: "max", label: "Max" }] }],
        modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() },
        runtimeRevision: revision }),
      resolveReadOnlyTarget: async () => "/workspace",
      createConfinedInstance: async () => {
        const pair = createInMemoryTransportPair();
        agent = new ScriptedAgent(pair.agent, { handlers: {
          "session/new"(frame, scripted) {
            scripted.sendResult(frame.id, { sessionId: "opencode-usage-session", configOptions: selections() });
          },
          'session/resume'(frame, scripted) { scripted.sendResult(frame.id, { configOptions: selections() }); },
          "session/set_config_option"(frame, scripted) {
            current[frame.params.configId] = frame.params.value;
            scripted.sendResult(frame.id, { configOptions: selections() });
          },
          "session/prompt"(frame, scripted) {
            scripted.sendNotification("session/update", { sessionId: "opencode-usage-session",
              update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "answer" } } });
            scripted.sendResult(frame.id, { stopReason: "end_turn" });
          },
          "session/close"(frame, scripted) { scripted.sendResult(frame.id, {}); },
        } });
        return { version: "2.2.5", transport: pair.client, usageHome,
          attestContainment: async () => ({ workspace: "synthetic-empty-repository-readonly",
            repositoryMounted: false, directNetwork: "unavailable", tools: "denied", permissions: "denied",
            providerEgress: { connectAuthority: "opencode.ai:443" } }),
          cleanup: async () => { agent.assertHealthy(); return { status: "CONFIRMED_EMPTY" }; } };
      },
      drainRetainedInstances: async () => ({}),
      modelId, connectAuthority: admission.connectAuthority, runtimeRevision: revision });
    assert.equal((await adapter.discoverModelOptions()).refreshed, true);
    const ready = await adapter.readinessCheck();
    const responses = [];
    const session = await adapter.createSession({ childId: "opencode-usage", targetMode: "read-only",
      target: "/workspace", onPromptResponse: value => responses.push(value), selection: { modelId, effortId: "max",
        runtimeRevision: ready.runtimeRevision, catalogRevision: ready.catalogRevision } });
    order.length = 0;
    const result = await adapter.sendMessage({ childId: "opencode-usage", sessionId: session.sessionId,
      jobId: session.jobId, text: "hello",
      captureUsageArtifact: async (locator) => { order.push("capture"); captured = locator;
        return { tokens: { inputTokens: 1200, outputTokens: 150, cacheReadTokens: 900,
            source: "agent-artifact", observedAt: "2026-10-30T22:41:25.912Z" },
          speed: { requestCount: 1, meanTokensPerSecond: 150, medianTokensPerSecond: 150,
            source: "agent-artifact", observedAt: "2026-10-30T22:41:25.912Z" } }; } });
    // The adapter names the child's own home and the child's own session; it
    // never reads the artifact itself.
    assert.deepEqual(captured, { agentKind: "opencode", root: usageHome, sessionId: session.sessionId });
    assert.deepEqual(result.usageArtifact, captured);
    assert.equal(result.usageCaptured.tokens.inputTokens, 1200);
    assert.equal(result.usageCaptured.tokens.cacheReadTokens, 900);
    assert.equal(result.usageCaptured.speed.meanTokensPerSecond, 150);
    assert.equal(responses.length, 1);
    assert.equal(responses[0].wireStopReason, "end_turn");
    // The capture runs before the run is released, so the artifact is still
    // there when the host persists the result.
    assert.deepEqual(order, ["capture"]);
    const failedCaptures = [];
    await assert.rejects(adapter.sendMessage({ childId: "opencode-usage", sessionId: session.sessionId,
      jobId: result.nextJobId, text: "follow-up", captureUsageArtifact: async locator => {
        failedCaptures.push(locator);
        if (failedCaptures.length === 1) throw Error("capture failed");
        return { tokens: { inputTokens: 1 } };
      } }), error => {
      assert.deepEqual(error.usageArtifact, { agentKind: "opencode", root: usageHome, sessionId: session.sessionId });
      return /capture failed/.test(error.message);
    });
    assert.equal(failedCaptures.length, 2);
    assert.deepEqual(failedCaptures[1], failedCaptures[0]);
    await adapter.shutdown();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
test("OpenCode confirms a cancel that lands during the usage capture instead of latching the session", async () => {
  const scratch = process.env.TMPDIR || os.tmpdir();
  const root = await mkdtemp(path.join(scratch, "opencode-capture-cancel-"));  try {
    const featureDir = path.join(root, "feature");
    await cp(path.resolve("linux-features/acp-task-ui"), featureDir, { recursive: true });
    await mkdir(path.join(featureDir, "acp"), { recursive: true });
    const manifest = (await readFile(path.join(featureDir, "acp-core-files.txt"), "utf8"))
      .split(/\n/).map((s) => s.trim()).filter((s) => s && !s.startsWith("#"));
    for (const f of manifest) {
      await mkdir(path.dirname(path.join(featureDir, "acp", f)), { recursive: true });
      await cp(path.join(path.resolve("scripts/acp"), f), path.join(featureDir, "acp", f));
    }
    const { createOpenCodeReadOnlyAdapter } =
      await import(pathToFileURL(path.join(featureDir, "host-opencode-adapter.mjs")).href);
    const revision = "f".repeat(64);
    const { modelId, proof, admission } = discoverFixture(revision);
    const usageHome = "/host/opencode-usage-home";
    const current = { mode: "readonly-contributor", model: modelId, effort: "max" };
    const selections = () => [
      { id: "mode", name: "Mode", type: "select", currentValue: current.mode,
        options: [{ value: "readonly-contributor", name: "Read-only" }] },
      { id: "model", name: "Model", type: "select", currentValue: current.model,
        options: [{ value: modelId, name: modelId }] },
      { id: "effort", name: "Effort", type: "select", currentValue: current.effort,
        options: [{ value: "max", name: "Max" }] },
    ];
    let agent;
    const adapter = await createOpenCodeReadOnlyAdapter({ featureDir,
      verifyRuntime: async () => proof,
      probeModelOptions: async () => ({
        modelOptions: [{ id: modelId, label: modelId, effortOptions: [{ id: "max", label: "Max" }] }],
        modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() },
        runtimeRevision: revision }),
      resolveReadOnlyTarget: async () => "/workspace",
      createConfinedInstance: async () => {
        const pair = createInMemoryTransportPair();
        agent = new ScriptedAgent(pair.agent, { handlers: {
          "session/new"(frame, scripted) {
            scripted.sendResult(frame.id, { sessionId: "opencode-capture-session", configOptions: selections() });
          },
          'session/resume'(frame, scripted) { scripted.sendResult(frame.id, { configOptions: selections() }); },
          "session/set_config_option"(frame, scripted) {
            current[frame.params.configId] = frame.params.value;
            scripted.sendResult(frame.id, { configOptions: selections() });
          },
          "session/prompt"(frame, scripted) {
            scripted.sendNotification("session/update", { sessionId: "opencode-capture-session",
              update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "answer" } } });
            scripted.sendResult(frame.id, { stopReason: "end_turn" });
          },
          "session/close"(frame, scripted) { scripted.sendResult(frame.id, {}); },
        } });
        return { version: "2.2.5", transport: pair.client, usageHome,
          attestContainment: async () => ({ workspace: "synthetic-empty-repository-readonly",
            repositoryMounted: false, directNetwork: "unavailable", tools: "denied", permissions: "denied",
            providerEgress: { connectAuthority: "opencode.ai:443" } }),
          cleanup: async () => { agent.assertHealthy(); return { status: "CONFIRMED_EMPTY",
            remainingMembers: 0, escalated: false, runRootRemoved: true,
            providerEgress: { closed: true, socketRemoved: true } }; } };
      },
      drainRetainedInstances: async () => ({}),
      modelId, connectAuthority: admission.connectAuthority, runtimeRevision: revision });
    assert.equal((await adapter.discoverModelOptions()).refreshed, true);
    const ready = await adapter.readinessCheck();
    const session = await adapter.createSession({ childId: "opencode-capture", targetMode: "read-only",
      target: "/workspace", selection: { modelId, effortId: "max",
        runtimeRevision: ready.runtimeRevision, catalogRevision: ready.catalogRevision } });
    let enteredCapture;
    const captureEntered = new Promise(resolve => { enteredCapture = resolve; });
    let releaseCapture;
    const captureReleased = new Promise(resolve => { releaseCapture = resolve; });
    const sending = adapter.sendMessage({ childId: "opencode-capture", sessionId: session.sessionId,
      jobId: session.jobId, text: "hello",
      captureUsageArtifact: async () => { enteredCapture(); await captureReleased;
        return { tokens: { inputTokens: 1200, outputTokens: 150, source: "agent-artifact" } }; } });
    await captureEntered;
    const cancelling = adapter.cancel({ childId: "opencode-capture", sessionId: session.sessionId,
      jobId: session.jobId });
    releaseCapture();
    const [result, cancellation] = await Promise.all([sending, cancelling]);
    // The turn is not continued and does not report a success the owner never
    // asked for.
    assert.equal(result.turnComplete, false);
    assert.equal(result.cancelled, true);
    assert.equal(result.sessionClosed, true);
    assert.equal(result.cleanupComplete, true);
    // The cancel is confirmed against the exact job that was cancelled.
    assert.equal(cancellation.cancelled, true);
    assert.equal(cancellation.reconciled, true);
    assert.equal(cancellation.jobId, session.jobId);
    await adapter.shutdown();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("OpenCode can resume a prior sessionId without a new session/new", async () => {
  const scratch = process.env.TMPDIR || os.tmpdir();
  const root = await mkdtemp(path.join(scratch, "opencode-resume-"));
  try {
    const featureDir = path.join(root, "feature");
    await mkdir(path.join(featureDir, "acp"), { recursive: true });
    const manifest = (await readFile(path.join(path.resolve("linux-features/acp-task-ui"), "acp-core-files.txt"), "utf8"))
      .split(/\n/).map((s) => s.trim()).filter((s) => s && !s.startsWith("#"));
    await cp(path.resolve("linux-features/acp-task-ui/host-opencode-adapter.mjs"), path.join(featureDir, "host-opencode-adapter.mjs"));
    await cp(path.resolve("linux-features/acp-task-ui/host-catalog-lease.mjs"), path.join(featureDir, "host-catalog-lease.mjs"));
    await mkdir(path.join(featureDir, "acp"), { recursive: true });
    for (const f of manifest) {
      await mkdir(path.dirname(path.join(featureDir, "acp", f)), { recursive: true });
      if (f !== "core.mjs") await cp(path.join(path.resolve("scripts/acp"), f), path.join(featureDir, "acp", f));
      else await cp(path.join(path.resolve("scripts/acp"), f), path.join(featureDir, "acp", f));
    }
    const { createOpenCodeReadOnlyAdapter } = await import(pathToFileURL(path.join(featureDir, "host-opencode-adapter.mjs")).href);
    const revision = "e".repeat(64);
    const { modelId, proof, admission } = discoverFixture(revision);
    const current = { mode: "readonly-contributor", model: modelId, effort: "max" };
    const selections = () => [
      { id: "mode", name: "Mode", type: "select", currentValue: current.mode, options: [{ value: "readonly-contributor", name: "Read-only" }] },
      { id: "model", name: "Model", type: "select", currentValue: current.model, options: [{ value: modelId, name: modelId }] },
      { id: "effort", name: "Effort", type: "select", currentValue: current.effort, options: [{ value: "max", name: "Max" }] },
    ];
    const adapter = await createOpenCodeReadOnlyAdapter({ featureDir,
      verifyRuntime: async () => proof,
      probeModelOptions: async () => ({ modelOptions: [{ id: modelId, label: modelId, effortOptions: [{ id: "max", label: "Max" }] }],
        modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() }, runtimeRevision: revision }),
      resolveReadOnlyTarget: async () => "/workspace",
      createConfinedInstance: async () => {
        const pair = createInMemoryTransportPair();
        new ScriptedAgent(pair.agent, { handlers: {
          "session/new"(frame, scripted) { scripted.sendResult(frame.id, { sessionId: "opencode-resume-fixture", configOptions: selections() }); },
          "session/resume"(frame, scripted) { scripted.sendResult(frame.id, { configOptions: selections() }); },
          "session/set_config_option"(frame, scripted) { current[frame.params.configId] = frame.params.value; scripted.sendResult(frame.id, { configOptions: selections() }); },
          "session/prompt"(frame, scripted) { scripted.sendResult(frame.id, { stopReason: "end_turn" }); },
          "session/close"(frame, scripted) { scripted.sendResult(frame.id, {}); },
        } });
        return { version: "2.2.5", transport: pair.client,
          attestContainment: async () => ({ workspace: "synthetic-empty-repository-readonly", repositoryMounted: false, directNetwork: "unavailable", tools: "denied", permissions: "denied", providerEgress: { connectAuthority: "opencode.ai:443" } }),
          cleanup: async () => ({ status: "CONFIRMED_EMPTY" }) };
      },
      drainRetainedInstances: async () => ({}),
      modelId, connectAuthority: admission.connectAuthority, runtimeRevision: revision });
    assert.equal((await adapter.discoverModelOptions()).refreshed, true);
    const ready = await adapter.readinessCheck();
    const selection = { modelId, effortId: "max", runtimeRevision: ready.runtimeRevision, catalogRevision: ready.catalogRevision };
    const first = await adapter.createSession({ childId: "opencode-resume-source", targetMode: "read-only", target: "/workspace", selection });
    const resumed = await adapter.resumeSession({ childId: "opencode-resume-target", sessionId: first.sessionId, targetMode: "read-only", target: "/workspace", selection });
    assert.equal(resumed.resumed, true);
    assert.equal(resumed.sessionId, first.sessionId);
    await assert.rejects(adapter.resumeSession({ childId: "opencode-resume-bad", sessionId: "", targetMode: "read-only", target: "/workspace", selection }), /prior sessionId/);
    // The copied adapter brands with its own copy of the lease module.
    const { isBeforeTransportRefusal, witnessResume } =
      await import(pathToFileURL(path.join(featureDir, "host-catalog-lease.mjs")).href);
    const staleResume = { childId: "opencode-resume-stale", sessionId: "saved-session", targetMode: "read-only", target: "/workspace",
      selection: { ...selection, runtimeRevision: "f".repeat(64) } };
    // Refused before it asked for a transport, so the host may retry the claim.
    await assert.rejects(adapter.resumeSession(staleResume), error => /runtime or model catalog changed/.test(error.message) &&
      isBeforeTransportRefusal(error));
    // Once an accepted resume asks for its transport, a later failure is not such a refusal.
    await assert.rejects(witnessResume(async () => {
      await adapter.resumeSession({ ...staleResume, selection: selection });
      throw Error('after launch');
    })(), error => error.message === 'after launch' && !isBeforeTransportRefusal(error));
    await adapter.shutdown();
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("OpenCode publishes the child's own usage home when the session opens", async () => {
  const scratch = process.env.TMPDIR || os.tmpdir();
  const root = await mkdtemp(path.join(scratch, "opencode-usage-home-"));
  try {
    const featureDir = path.join(root, "feature");
    await cp(path.resolve("linux-features/acp-task-ui"), featureDir, { recursive: true });
    await mkdir(path.join(featureDir, "acp"), { recursive: true });
    const manifest = (await readFile(path.join(featureDir, "acp-core-files.txt"), "utf8"))
      .split(/\n/).map((s) => s.trim()).filter((s) => s && !s.startsWith("#"));
    for (const f of manifest) {
      await mkdir(path.dirname(path.join(featureDir, "acp", f)), { recursive: true });
      await cp(path.join(path.resolve("scripts/acp"), f), path.join(featureDir, "acp", f));
    }
    const { createOpenCodeReadOnlyAdapter } =
      await import(pathToFileURL(path.join(featureDir, "host-opencode-adapter.mjs")).href);
    const revision = "e".repeat(64);
    const { modelId, proof, admission } = discoverFixture(revision);
    const usageHome = path.join(root, "usage-home");
    const current = { mode: "readonly-contributor", model: modelId, effort: "max" };
    const selections = () => [
      { id: "mode", name: "Mode", type: "select", currentValue: current.mode,
        options: [{ value: "readonly-contributor", name: "Read-only" }] },
      { id: "model", name: "Model", type: "select", currentValue: current.model,
        options: [{ value: modelId, name: modelId }] },
      { id: "effort", name: "Effort", type: "select", currentValue: current.effort,
        options: [{ value: "max", name: "Max" }] },
    ];
    const adapter = await createOpenCodeReadOnlyAdapter({ featureDir,
      verifyRuntime: async () => proof,
      probeModelOptions: async () => ({
        modelOptions: [{ id: modelId, label: modelId, effortOptions: [{ id: "max", label: "Max" }] }],
        modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() },
        runtimeRevision: revision }),
      resolveReadOnlyTarget: async () => "/workspace",
      createConfinedInstance: async () => {
        const pair = createInMemoryTransportPair();
        const agent = new ScriptedAgent(pair.agent, { handlers: {
          "session/new"(frame, scripted) {
            scripted.sendResult(frame.id, { sessionId: "usage-home-session", configOptions: selections() });
          },
          "session/set_config_option"(frame, scripted) {
            current[frame.params.configId] = frame.params.value;
            scripted.sendResult(frame.id, { configOptions: selections() });
          },
          "session/close"(frame, scripted) { scripted.sendResult(frame.id, {}); },
        } });
        return { version: "2.2.5", transport: pair.client, usageHome,
          attestContainment: async () => ({ workspace: "synthetic-empty-repository-readonly",
            repositoryMounted: false, directNetwork: "unavailable", tools: "denied", permissions: "denied",
            providerEgress: { connectAuthority: "opencode.ai:443" } }),
          cleanup: async () => { agent.assertHealthy(); return { status: "CONFIRMED_EMPTY" }; } };
      },
      drainRetainedInstances: async () => ({}),
      modelId, connectAuthority: admission.connectAuthority, runtimeRevision: revision });
    await adapter.discoverModelOptions();
    const ready = await adapter.readinessCheck();
    const session = await adapter.createSession({ childId: "usage-home", targetMode: "read-only",
      target: "/workspace", selection: { modelId, effortId: "max",
        runtimeRevision: ready.runtimeRevision, catalogRevision: ready.catalogRevision } });
    // The host reads the child's own artifact while the turn is still running,
    // so the home is published with the session.
    assert.deepEqual(session.usageArtifact,
      { agentKind: "opencode", root: usageHome, sessionId: "usage-home-session" });
    await adapter.shutdown();
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("a trusted-host OpenCode session names the owner's own store as its usage artifact", async () => {
  const { opencodeUsageLocator } = await stageDiscoverHarness();
  // The CLI writes into the owner's own OpenCode store on this route, and
  // that store holds every session the owner has run.
  assert.deepEqual(opencodeUsageLocator({ hostMode: true, ownerHome: '/owner', sessionId: 'ses_child' }),
    { agentKind: 'opencode', root: path.join('/owner', '.local/share/opencode'), sessionId: 'ses_child', store: 'shared' });
  // A confined session keeps its own isolated home.
  assert.deepEqual(opencodeUsageLocator({ usageHome: '/child/home', sessionId: 'ses_child' }),
    { agentKind: 'opencode', root: '/child/home', sessionId: 'ses_child' });
  // A host session without the owner's home names no artifact at all.
  assert.equal(opencodeUsageLocator({ hostMode: true, sessionId: 'ses_child' }), null);
});

// The host repeats one agent, model and effort for each saved target. This
// checks the real host output survives the real renderer bridge validation.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import { createChildTaskStore } from "./child-task-store-v2.mjs";
import { createAcpChildTaskHost } from "./host-child-task-service.mjs";

const require = createRequire(import.meta.url);
const { rendererBridgeSource } = require("./host-renderer-bridge.js");
const { ROUTES } = require("./host-main-bridge.js");

const modelOptions = [
  { id: "test-model", label: "Test model", effortOptions: [{ id: "high", label: "High" }] },
  { id: "other-model", label: "Other model", effortOptions: [{ id: "high", label: "High" }] },
];
const catalogRevision = createHash("sha256").update(JSON.stringify(modelOptions)).digest("hex");
const runtimeRevision = "a".repeat(64);
const config = (modelId, targetMode) => ({ kind: "test-agent", modelId, effortId: "high",
  catalogRevision, runtimeRevision, targetMode });

async function fixture(t) {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-autopilot-variants-"));
  const projectRoot = path.join(rootDir, "project");
  await fs.mkdir(projectRoot);
  const host = createAcpChildTaskHost({ rootDir, storeFactory: createChildTaskStore,
    readAcpControlState: () => ({ enabled: true, generation: 1 }) });
  host.registerAgentAdapter({
    kind: "test-agent", label: "Test agent",
    readOnlyRole: { roleId: "readonly" }, worktreeRole: { roleId: "worktree" },
    readinessCheck: async () => ({ eligible: true, status: "ready",
      expectedVersion: "1", installedVersion: "1", expectedCliVersion: "1", installedCliVersion: "1",
      runtimeIdentityVerified: true, confinementVerified: true, runtimeRevision, modelOptions,
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async ({ targetMode }) => ({
      target: targetMode === "isolated-worktree" ? path.join(rootDir, "wt-1") : projectRoot }),
    createSession: async ({ childId }) => ({ sessionId: `session-${childId}`,
      connectionId: `conn-${childId}`, jobId: `job-${childId}`, provider: "test-agent", model: "test-model" }),
    sendMessage: async () => ({ turnComplete: true, sessionClosed: false, cleanupComplete: true,
      nextJobId: "job-next" }),
    cancel: async () => ({ cancelled: false }),
    shutdown: async () => ({ confirmedEmpty: true }),
  });
  t.after(async () => {
    await host.shutdown();
    await fs.rm(rootDir, { recursive: true, force: true });
  });
  const selection = { conversationId: "parent", agentKinds: ["test-agent"], agentConfigs: [
    config("test-model", "read-only"), config("test-model", "isolated-worktree"),
    config("other-model", "read-only") ] };
  const prepared = await host.prepareGrant(selection);
  assert.equal(prepared.ok, true, prepared.error);
  const committed = await host.grantCommit({ ...selection, threadId: "parent", turnId: "turn-1",
    intentId: prepared.json.intentId });
  assert.equal(committed.ok, true, committed.error);
  return host;
}

// The generated bridge, answering its Autopilot read with the live host's reply.
function bridgeFor(host) {
  const source = rendererBridgeSource({ requestAsset: "request-fixture.js",
    requestExportName: "createHostRequest", requestModuleId: "request-fixture-module",
    requestChunkId: 0, requireName: "__fixtureRequire", initialEnabledForTests: true });
  const sandbox = {
    console: { warn() {}, error() {}, log() {} },
    document: { addEventListener() {}, dispatchEvent() {} },
    setTimeout: () => 0, clearTimeout() {}, setInterval: () => ({ unref() {} }), clearInterval() {},
    Event: class { constructor(type) { this.type = type; } },
  };
  sandbox.__fixtureRequire = () => ({ createHostRequest: (route, { params }) => Promise.resolve(
    route === ROUTES.readAutopilotMode
      ? structuredClone(host.readAutopilotMode({ conversationId: params.conversationId ?? "parent" }))
      : { ok: false, error: "unexpected route" }) });
  sandbox.__fixtureRequire.e = () => Promise.resolve();
  vm.runInNewContext(source, sandbox);
  return sandbox.__codexLinuxAcpTaskUiBridge;
}

const variants = rows => JSON.parse(JSON.stringify(rows))
  .map(row => `${row.modelId}:${row.targetMode}:${row.liveSessionCount}`).sort();

function setMode(host, includeUnstarted) {
  const current = host.readAutopilotMode({ conversationId: "parent" }).json;
  const result = host.setAutopilotMode({ conversationId: "parent", enabled: true, allowAll: false,
    includeUnstarted, choices: [], expectedRevision: current.revision });
  assert.equal(result.ok, true, result.error);
}

async function startReadOnlyVariant(host) {
  const sent = await host.codexSend({ conversationId: "parent", sourceThreadId: "parent",
    sourceTurnId: "turn-1", sourceHostId: "local", sourceCallId: "call-1", agentKind: "test-agent",
    modelId: "test-model", effortId: "high", targetMode: "read-only", message: "start" });
  assert.equal(sent.ok, true, sent.error);
}

for (const includeUnstarted of [false, true]) {
  for (const live of [0, 1]) {
    test(`the bridge accepts repeated-target Autopilot rows with ${live} live, unstarted ${includeUnstarted ? "on" : "off"}`,
      async t => {
        const host = await fixture(t);
        if (live) await startReadOnlyVariant(host);
        setMode(host, includeUnstarted);
        const state = await bridgeFor(host).readAutopilotMode({ conversationId: "parent" });
        assert.equal(state.ok === false, false, state.error);
        const all = [`other-model:read-only:0`, `test-model:isolated-worktree:0`, `test-model:read-only:${live}`];
        assert.deepEqual(variants(state.availableChoices), all);
        assert.deepEqual(variants(state.choices),
          includeUnstarted ? all : live ? [`test-model:read-only:1`] : []);
      });
  }
}

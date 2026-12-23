import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createChildTaskStore } from "./child-task-store-v2.mjs";
import { createAcpChildTaskHost } from "./host-child-task-service.mjs";
import { dispatchNative } from "./host-native-dispatch.mjs";

const { coreIngress } = createRequire(import.meta.url)("./host-native-origin.js");

const modelOptions = [
  { id: "test-model", label: "Test model",
    effortOptions: [{ id: "high", label: "High" }, { id: "low", label: "Low" }] },
  { id: "other-model", label: "Other model",
    effortOptions: [{ id: "high", label: "High" }] },
];
const catalogRevision = createHash("sha256").update(JSON.stringify(modelOptions)).digest("hex");
const runtimeRevision = "a".repeat(64);
const baseConfig = {
  kind: "test-agent",
  modelId: "test-model",
  effortId: "high",
  catalogRevision,
  runtimeRevision,
  targetMode: "read-only",
};
const otherModelConfig = { ...baseConfig, modelId: "other-model" };
const lowEffortConfig = { ...baseConfig, effortId: "low" };
const worktreeConfig = { ...baseConfig, targetMode: "isolated-worktree" };

async function fixture(t) {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-mobile-council-"));
  const projectRoot = path.join(rootDir, "project");
  await fs.mkdir(projectRoot, { recursive: true });
  const control = { enabled: true, generation: 1 };
  const creates = [];
  const prompts = [];
  const adapter = {
    kind: "test-agent",
    label: "Test agent",
    readOnlyRole: { roleId: "readonly" },
    worktreeRole: { roleId: "worktree" },
    readinessCheck: async () => ({
      eligible: true,
      status: "ready",
      expectedVersion: "1",
      installedVersion: "1",
      expectedCliVersion: "1",
      installedCliVersion: "1",
      runtimeIdentityVerified: true,
      confinementVerified: true,
      runtimeRevision,
      modelOptions,
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() },
    }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async ({ targetMode }) => ({
      target: targetMode === "isolated-worktree" ? path.join(rootDir, "wt-1") : projectRoot,
    }),
    createSession: async ({ childId }) => {
      creates.push(childId);
      return {
        sessionId: `session-${childId}`,
        connectionId: `conn-${childId}`,
        jobId: `job-${childId}`,
        provider: "test-agent",
        model: "test-model",
      };
    },
    sendMessage: async ({ text }) => {
      prompts.push(text);
      return {
        turnComplete: true,
        sessionClosed: false,
        cleanupComplete: true,
        nextJobId: `job-${prompts.length + 1}`,
        messages: [{ messageId: `reply-${prompts.length}`, actor: "agent", text: "ok" }],
      };
    },
    cancel: async ({ jobId }) => ({ cancelled: true, reconciled: true, jobId, descendants: [] }),
    shutdown: async () => ({ confirmedEmpty: true }),
  };
  const makeHost = () => {
    const instance = createAcpChildTaskHost({
      rootDir,
      storeFactory: createChildTaskStore,
      readAcpControlState: () => ({ ...control }),
    });
    instance.registerAgentAdapter(adapter);
    return instance;
  };
  const host = makeHost();
  const extraHosts = [];
  t.after(async () => {
    for (const extra of extraHosts) await extra.shutdown();
    await host.shutdown();
    await fs.rm(rootDir, { recursive: true, force: true });
  });

  let seq = 0;
  const commitGrant = async (turnId, agentConfigs, { conversationId = "parent", root = null } = {}) => {
    const selection = {
      conversationId,
      agentKinds: ["test-agent"],
      agentConfigs,
      ...(root === null ? {} : { projectRoot: root }),
    };
    const prepared = await host.prepareGrant(selection);
    assert.equal(prepared.ok, true, prepared.error);
    const committed = await host.grantCommit({
      ...selection,
      threadId: conversationId,
      turnId,
      intentId: prepared.json.intentId,
    });
    assert.equal(committed.ok, true, committed.error);
    return committed;
  };

  const approveUnstarted = (choices, { conversationId = "parent", includeUnstarted = true, allowAll = false } = {}) => {
    const current = host.readAutopilotMode({ conversationId }).json;
    const result = host.setAutopilotMode({
      conversationId,
      enabled: true,
      allowAll,
      includeUnstarted,
      choices: choices.map(({ kind, modelId, effortId }) => ({ kind, modelId, effortId })),
      expectedRevision: current.revision,
    });
    assert.equal(result.ok, true, result.error);
    return host.readAutopilotMode({ conversationId }).json;
  };

  const mobileGrant = (turnId = "mobile-turn-2", {
    targetHost = host,
    conversationId = "parent",
    sourceHostId = "local",
  } = {}) => targetHost.codexGrant({
    conversationId,
    sourceThreadId: conversationId,
    sourceTurnId: turnId,
    sourceHostId,
    sourceCallId: `grant-${++seq}`,
  });

  const mobileSend = (overrides = {}, {
    targetHost = host,
    conversationId = "parent",
    turnId = "mobile-turn-2",
    sourceHostId = "local",
  } = {}) => targetHost.codexSend({
    conversationId,
    sourceThreadId: conversationId,
    sourceTurnId: turnId,
    sourceHostId,
    sourceCallId: `send-${++seq}`,
    agentKind: "test-agent",
    modelId: "test-model",
    effortId: "high",
    targetMode: "read-only",
    message: "mobile request",
    ...overrides,
  });

  const nativeCall = async (tool, args, {
    targetHost = host,
    threadId = "parent",
    turnId = "mobile-turn-2",
    hostId = "local",
    local = true,
  } = {}) => {
    const callId = `native-${++seq}`;
    const connection = {
      hostId,
      connection: {},
      disposed: false,
      isLocalAppServerConnection: () => local,
      captureRequestLifetime: () => () => {},
      registerInternalNotificationHandler: () => () => {},
      readThread: async () => null,
    };
    const frame = await coreIngress(connection, {
      id: callId,
      method: "item/tool/call",
      params: { namespace: "codex_app", tool, threadId, turnId, callId, arguments: args },
    }, (origin, value, witnesses) => dispatchNative(targetHost, origin, value, witnesses));
    if (frame === null) return { intercepted: false };
    const body = JSON.parse(frame.contentItems[0].text);
    return { intercepted: true, ok: frame.success === true, json: body, code: body.code, delivery: body.delivery };
  };

  const restartHost = () => {
    const restarted = makeHost();
    extraHosts.push(restarted);
    return restarted;
  };

  return {
    rootDir,
    projectRoot,
    host,
    control,
    creates,
    prompts,
    commitGrant,
    approveUnstarted,
    mobileGrant,
    mobileSend,
    nativeCall,
    restartHost,
  };
}

test("mobile turn never starts unapproved models or widened effort, target, access, or write scope", async t => {
  const f = await fixture(t);
  await f.commitGrant("desktop-turn-1", [baseConfig, otherModelConfig]);
  const mode = f.approveUnstarted([baseConfig]);
  assert.equal(mode.includeUnstarted, true);
  assert.equal(mode.choices.filter((row) => row.selected).length, 1);

  // If codexGrant exposes the approved mobile selection, it must not include unapproved models.
  const grant = await f.mobileGrant("mobile-turn-2");
  if (grant.ok) {
    assert.ok(Array.isArray(grant.json.agents));
    assert.equal(
      grant.json.agents.some((agent) => agent.modelId === "other-model"),
      false,
      "unapproved model must never appear in a mobile grant",
    );
  }

  const refusals = [
    ["unapproved model", { modelId: "other-model" }],
    ["widened effort", { effortId: "low" }],
    ["widened target", { targetMode: "isolated-worktree" }],
    ["widened access", { accessMode: "trusted-full-host" }],
    ["write scope on read-only", { writeScope: { kind: "files", paths: ["README.md"] } }],
    ["foreign project root", { projectRoot: path.join(f.rootDir, "other-project") }],
  ];
  for (const [label, overrides] of refusals) {
    const result = await f.mobileSend(overrides);
    assert.equal(result.ok, false, `${label} must be refused`);
  }

  // Live-only acp_autopilot must not start unstarted sessions even when includeUnstarted is on.
  const list = await f.nativeCall("acp_autopilot", { action: "list" });
  assert.equal(list.ok, true);
  assert.deepEqual(list.json.children, []);
  const apSend = await f.nativeCall("acp_autopilot", {
    action: "send",
    child_id: "unstarted-child",
    message: "should not launch",
  });
  assert.equal(apSend.ok, false);
  assert.equal(apSend.delivery, "not-dispatched");

  assert.equal(f.creates.length, 0);
  assert.equal(f.prompts.length, 0);
});

test("mobile turn refuses when includeUnstarted is off or approval list is empty", async t => {
  const f = await fixture(t);
  await f.commitGrant("desktop-turn-1", [baseConfig]);

  // Autopilot enabled with includeUnstarted off cannot authorize unstarted mobile launches.
  f.approveUnstarted([], { includeUnstarted: false, allowAll: false });
  assert.equal((await f.mobileGrant("mobile-turn-2")).ok, false);
  assert.equal((await f.mobileSend({}, { turnId: "mobile-turn-2" })).ok, false);

  // Even with includeUnstarted on, zero approved choices authorizes nothing.
  f.approveUnstarted([], { includeUnstarted: true, allowAll: false });
  assert.equal((await f.mobileGrant("mobile-turn-3")).ok, false);
  assert.equal((await f.mobileSend({}, { turnId: "mobile-turn-3" })).ok, false);

  assert.equal(f.creates.length, 0);
  assert.equal(f.prompts.length, 0);
});

test("mobile turn never crosses chats or accepts non-local remote origins", async t => {
  const f = await fixture(t);
  await f.commitGrant("desktop-turn-1", [baseConfig], { conversationId: "parent" });
  f.approveUnstarted([baseConfig], { conversationId: "parent", includeUnstarted: true });

  // Different chat has no grant or Autopilot approval.
  assert.equal((await f.mobileGrant("mobile-turn-2", { conversationId: "other-chat" })).ok, false);
  assert.equal((await f.mobileSend({}, { conversationId: "other-chat", turnId: "mobile-turn-2" })).ok, false);

  // Non-local app-server sources are refused at both service and native ingress layers.
  assert.equal((await f.mobileGrant("mobile-turn-3", { sourceHostId: "remote-1" })).ok, false);
  assert.equal((await f.mobileSend({}, { turnId: "mobile-turn-3", sourceHostId: "remote-1" })).ok, false);

  const remoteIngress = await f.nativeCall("acp_send_child_task", {
    agent_kind: "test-agent",
    model_id: "test-model",
    effort_id: "high",
    target_mode: "isolated-worktree",
    message: "remote launch",
  }, { hostId: "remote-1", local: true });
  assert.equal(remoteIngress.intercepted, true);
  assert.equal(remoteIngress.ok, false);
  assert.equal(remoteIngress.code, "core_origin_invalid");

  const nonLocalConn = await f.nativeCall("acp_send_child_task", {
    agent_kind: "test-agent",
    model_id: "test-model",
    effort_id: "high",
    target_mode: "isolated-worktree",
    message: "non-local launch",
  }, { hostId: "local", local: false });
  assert.equal(nonLocalConn.intercepted, true);
  assert.equal(nonLocalConn.ok, false);
  assert.equal(nonLocalConn.code, "core_origin_invalid");

  assert.equal(f.creates.length, 0);
  assert.equal(f.prompts.length, 0);
});

test("ACP off, re-enabling ACP without re-enabling Autopilot, and host restart revoke mobile starts", async t => {
  const f = await fixture(t);
  await f.commitGrant("desktop-turn-1", [baseConfig]);
  f.approveUnstarted([baseConfig], { includeUnstarted: true });

  // ACP off disables Autopilot and blocks mobile grant/send.
  f.control.enabled = false;
  f.control.generation += 1;
  f.host.disableAutopilotForAcpOff(f.control.generation);
  assert.equal((await f.mobileGrant("mobile-turn-2")).ok, false);
  assert.equal((await f.mobileSend({}, { turnId: "mobile-turn-2" })).ok, false);

  // Turning ACP back on does not restore Autopilot approval.
  f.control.enabled = true;
  assert.equal(f.host.readAutopilotMode({ conversationId: "parent" }).json.enabled, false);
  assert.equal((await f.mobileGrant("mobile-turn-3")).ok, false);
  assert.equal((await f.mobileSend({}, { turnId: "mobile-turn-3" })).ok, false);

  // Re-enabling works, then a simulated host restart clears in-memory authority.
  f.approveUnstarted([baseConfig], { includeUnstarted: true });
  const restarted = f.restartHost();
  assert.equal(restarted.readAutopilotMode({ conversationId: "parent" }).json.enabled, false);
  assert.equal((await f.mobileGrant("mobile-turn-4", { targetHost: restarted })).ok, false);
  assert.equal((await f.mobileSend({}, { targetHost: restarted, turnId: "mobile-turn-4" })).ok, false);

  assert.equal(f.creates.length, 0);
  assert.equal(f.prompts.length, 0);
});

test("superseded grants with changed effort or target invalidate prior unstarted mobile approvals", async t => {
  const f = await fixture(t);
  await f.commitGrant("desktop-turn-1", [baseConfig], { root: f.projectRoot });
  f.approveUnstarted([baseConfig], { includeUnstarted: true });

  // New Desktop grant replaces high effort with low effort; high is no longer approved.
  await f.commitGrant("desktop-turn-2", [lowEffortConfig], { root: f.projectRoot });
  assert.equal(f.host.readAutopilotMode({ conversationId: "parent" }).json.allowAll, false);
  assert.equal((await f.mobileSend({ effortId: "high", targetMode: "read-only" }, { turnId: "mobile-turn-3" })).ok, false);
  assert.equal((await f.mobileSend({ effortId: "low", targetMode: "read-only" }, { turnId: "mobile-turn-3" })).ok, false);

  // Approve low read-only, then supersede with isolated-worktree target; read-only is revoked.
  f.approveUnstarted([lowEffortConfig], { includeUnstarted: true });
  await f.commitGrant("desktop-turn-4", [{ ...worktreeConfig, effortId: "low" }], { root: f.projectRoot });
  assert.equal(f.host.readAutopilotMode({ conversationId: "parent" }).json.allowAll, false);
  assert.equal((await f.mobileSend({ effortId: "low", targetMode: "read-only" }, { turnId: "mobile-turn-5" })).ok, false);
  assert.equal((await f.mobileSend({ effortId: "low", targetMode: "isolated-worktree" }, { turnId: "mobile-turn-5" })).ok, false);

  assert.equal(f.creates.length, 0);
  assert.equal(f.prompts.length, 0);
});

const sourceOf = (f, turnId = "mobile-turn-2", conversationId = "parent") => ({
  conversationId, sourceThreadId: conversationId, sourceTurnId: turnId, sourceHostId: "local",
  sourceCallId: `inspect-${turnId}-${conversationId}`,
});

test("mobile turn can inspect failed turns and sessions after its grant and send", async t => {
  const f = await fixture(t);
  await f.commitGrant("desktop-turn-1", [baseConfig]);
  f.approveUnstarted([baseConfig]);
  assert.equal((await f.mobileGrant()).ok, true);
  const sent = await f.mobileSend();
  assert.equal(sent.ok, true, sent.error);
  for (const [name, call] of [
    ["failed turns", () => f.host.codexCheckFailedTurns(sourceOf(f))],
    ["failed-turns list", () => f.host.codexList({ ...sourceOf(f), statuses: ["failed-turns", "recovering"] })],
    ["list", () => f.host.codexList(sourceOf(f))],
  ]) {
    const result = await call();
    assert.equal(result.ok, true, `${name}: ${result.code} ${result.error}`);
  }
});

test("mobile inspection and grant projection stay inside the approved chat and selection", async t => {
  const f = await fixture(t);
  await f.commitGrant("desktop-turn-1", [baseConfig, otherModelConfig]);
  f.approveUnstarted([baseConfig]);
  const grant = await f.mobileGrant();
  assert.equal(grant.ok, true, grant.error);
  assert.deepEqual(grant.json.agents.map(agent => [agent.kind, agent.modelId, agent.effortId]),
    [["test-agent", "test-model", "high"]]);
  for (const [name, params] of [
    ["another chat", sourceOf(f, "mobile-turn-2", "other-chat")],
    ["remote host", { ...sourceOf(f), sourceHostId: "remote-1" }],
    ["stale turn", sourceOf(f, "desktop-turn-1")],
  ]) {
    assert.equal((await f.host.codexCheckFailedTurns(params)).ok, false, `${name}: failed turns`);
    assert.equal((await f.host.codexList(params)).ok, false, `${name}: list`);
  }
  assert.equal(f.creates.length, 0);
});

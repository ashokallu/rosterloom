import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createChildTaskStore } from "./child-task-store-v2.mjs";
import { createAcpChildTaskHost } from "./host-child-task-service.mjs";
import { createTrustedHostRoutes } from "./host-trusted-host-access.mjs";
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
const agentConfig = { kind: "test-agent", modelId: "test-model", effortId: "high",
  catalogRevision, runtimeRevision, targetMode: "read-only" };
const otherModelConfig = { ...agentConfig, modelId: "other-model" };
const lowEffortConfig = { ...agentConfig, effortId: "low" };

async function fixture(t, { trustedHostRoutes = null } = {}) {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-mobile-autopilot-"));
  const control = { enabled: true, generation: 1 };
  const creates = [];
  const trustedSessions = [];
  const prompts = [];
  const adapter = {
    kind: "test-agent",
    label: "Test agent",
    ...(trustedHostRoutes === null ? {} : { trustedHost: true }),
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
      target: targetMode === "isolated-worktree" ? "/worktrees/w1" : "/workspace",
    }),
    createSession: async ({ childId, trustedHost }) => {
      creates.push(childId);
      // The adapter receives a launch handle around the granted selection.
      if (trustedHost != null) trustedSessions.push(trustedHost.selection);
      return { sessionId: `session-${childId}`, connectionId: `conn-${childId}`,
        jobId: `job-${childId}`, provider: "test-agent", model: "test-model" };
    },
    sendMessage: async ({ text }) => {
      prompts.push(text);
      return { turnComplete: true, sessionClosed: false, cleanupComplete: true,
        nextJobId: `job-${prompts.length + 1}`,
        messages: [{ messageId: `reply-${prompts.length}`, actor: "agent", text: "ok" }] };
    },
    cancel: async ({ jobId }) => ({ cancelled: true, reconciled: true, jobId, descendants: [] }),
    shutdown: async () => ({ confirmedEmpty: true }),
  };
  const makeHost = () => {
    const instance = createAcpChildTaskHost({
      rootDir,
      storeFactory: createChildTaskStore,
      ...(trustedHostRoutes === null ? {} : { trustedHostRoutes }),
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

  let callSeq = 0;
  const commitGrant = async (turnId, agentConfigs, conversationId = "parent", extra = {}) => {
    const selection = { conversationId, agentKinds: ["test-agent"], agentConfigs, ...extra };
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
  const autopilotCall = async (args, {
    targetHost = host,
    threadId = "parent",
    turnId = "mobile-turn-2",
    hostId = "local",
    local = true,
  } = {}) => {
    const callId = `mobile-ap-${++callSeq}`;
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
      params: { namespace: "codex_app", tool: "acp_autopilot", threadId, turnId, callId, arguments: args },
    }, (origin, value, witnesses) => dispatchNative(targetHost, origin, value, witnesses));
    const body = JSON.parse(frame.contentItems[0].text);
    return frame.success ? { ok: true, json: body } : { ok: false, ...body };
  };
  const restartHost = () => {
    const restarted = makeHost();
    extraHosts.push(restarted);
    return restarted;
  };
  return { host, control, creates, trustedSessions, prompts, commitGrant, autopilotCall, restartHost };
}

test("Include-unstarted grants the next picker-less turn exactly the approved agents (0 live)", async t => {
  const f = await fixture(t);
  await f.commitGrant("desktop-turn-1", [agentConfig, otherModelConfig]);

  const initial = f.host.readAutopilotMode({ conversationId: "parent" }).json;
  assert.equal(initial.availableChoices.length, 2);
  assert.equal(initial.choices.length, 0);
  const exact = initial.availableChoices.map(({ kind, modelId, effortId }) => ({ kind, modelId, effortId }));
  const enabled = f.host.setAutopilotMode({
    conversationId: "parent",
    enabled: true,
    allowAll: false,
    includeUnstarted: true,
    choices: exact,
    expectedRevision: initial.revision,
  });
  assert.equal(enabled.ok, true, enabled.error);

  const mode = f.host.readAutopilotMode({ conversationId: "parent" }).json;
  assert.equal(mode.includeUnstarted, true);
  assert.equal(mode.allowAll, true);
  assert.equal(mode.choices.length, 2);
  assert.equal(mode.choices.every((row) => row.selected && row.liveSessionCount === 0), true);

  // Next turn without a local picker: the standard grant read and send work.
  const grantRead = await f.host.codexGrant(mobile("mobile-turn-2", "grant-call-1"));
  assert.equal(grantRead.ok, true, grantRead.error);
  assert.deepEqual(grantRead.json.agents.map(row => [row.modelId, row.effortId, row.targetMode, row.accessMode]).sort(), [
    ["other-model", "high", "read-only", "ordinary"], ["test-model", "high", "read-only", "ordinary"]]);

  // acp_autopilot stays live-only.
  const listed = await f.autopilotCall({ action: "list" }, { turnId: "mobile-turn-2" });
  assert.equal(listed.ok, true, listed.error);
  assert.deepEqual(listed.json.children, []);
  const refusedSend = await f.autopilotCall(
    { action: "send", child_id: "unstarted-child", message: "hello" },
    { turnId: "mobile-turn-2" },
  );
  assert.equal(refusedSend.ok, false);
  assert.equal(refusedSend.delivery, "not-dispatched");
  assert.equal(f.creates.length, 0);
  assert.equal(f.prompts.length, 0);

  const widened = await f.host.codexSend({ ...mobile("mobile-turn-2", "send-wide"), ...start("test-model"),
    effortId: "low" });
  assert.equal(widened.ok, false);
  assert.equal(f.creates.length, 0);
  const launch = await f.host.codexSend({ ...mobile("mobile-turn-2", "send-call-1"), ...start("test-model") });
  assert.equal(launch.ok, true, launch.error);
  assert.equal(f.creates.length, 1);
});

const mobile = (turnId, callId) => ({ conversationId: "parent", sourceThreadId: "parent",
  sourceTurnId: turnId, sourceHostId: "local", sourceCallId: callId });
const start = modelId => ({ agentKind: "test-agent", modelId, effortId: "high",
  targetMode: "read-only", message: "start without picker" });
const approve = (host, modelIds, includeUnstarted = true) => {
  const mode = host.readAutopilotMode({ conversationId: "parent" }).json;
  const result = host.setAutopilotMode({ conversationId: "parent", enabled: true, allowAll: false,
    includeUnstarted, expectedRevision: mode.revision,
    choices: modelIds.map(modelId => ({ kind: "test-agent", modelId, effortId: "high" })) });
  assert.equal(result.ok, true, result.error);
};

test("a picker-less turn continues an existing session and starts only approved agents", async t => {
  const f = await fixture(t);
  await f.commitGrant("desktop-turn-1", [agentConfig, otherModelConfig]);
  const first = await f.host.codexSend({ ...mobile("desktop-turn-1", "desk-start"), ...start("test-model") });
  assert.equal(first.ok, true, first.error);
  approve(f.host, ["test-model"]);

  const grant = await f.host.codexGrant(mobile("mobile-turn-2", "read-grant"));
  assert.equal(grant.ok, true, grant.error);
  assert.deepEqual(grant.json.agents.map(row => row.modelId), ["test-model"]);
  const followUp = await f.host.codexSend({ ...mobile("mobile-turn-2", "follow"),
    childId: first.json.childId, ...start("test-model") });
  assert.equal(followUp.ok, true, followUp.error);
  assert.equal(f.creates.length, 1);
  const unapproved = await f.host.codexSend({ ...mobile("mobile-turn-2", "other"), ...start("other-model") });
  assert.equal(unapproved.ok, false);
  assert.equal(f.creates.length, 1);
  // A later picker-less turn follows, and the superseded one cannot act again.
  assert.equal((await f.host.codexGrant(mobile("mobile-turn-3", "next"))).ok, true);
  assert.equal((await f.host.codexGrant(mobile("mobile-turn-2", "stale"))).code, "council_turn_changed");
  assert.equal((await f.host.codexGrant({ ...mobile("mobile-turn-4", "thread"), sourceThreadId: "other" })).ok, false);
});

test("the picker-less grant fails closed and never outranks a Desktop selection", async t => {
  const f = await fixture(t);
  const refused = async (turnId, code = "council_not_recorded", host = f.host) => {
    const result = await host.codexGrant(mobile(turnId, `call-${turnId}`));
    assert.equal(result.ok, false, turnId);
    assert.equal(result.code, code, turnId);
  };
  await f.commitGrant("desktop-turn-1", [agentConfig, otherModelConfig]);
  const first = await f.host.codexSend({ ...mobile("desktop-turn-1", "desk-start"), ...start("test-model") });
  assert.equal(first.ok, true, first.error);
  // A live approved session alone is not enough while the box is unchecked.
  approve(f.host, ["test-model"], false);
  await refused("unchecked-turn");
  approve(f.host, ["test-model"]);
  assert.equal((await f.host.codexGrant(mobile("mobile-turn-2", "on"))).ok, true);
  // Unchecking retires the mobile grant at once; checking again allows the next turn.
  approve(f.host, ["test-model"], false);
  await refused("mobile-turn-2", "council_revoked");
  approve(f.host, ["test-model"]);
  assert.equal((await f.host.codexGrant(mobile("mobile-turn-3", "again"))).ok, true);

  // Revoking the Desktop turn also revokes the grant made from it.
  const revoked = f.host.revokeGrant({ conversationId: "parent", threadId: "parent", turnId: "desktop-turn-1" });
  assert.equal(revoked.ok, true, revoked.error);
  await refused("mobile-turn-3", "council_revoked");
  await refused("mobile-turn-4");

  // A new Desktop selection wins and drops approvals it no longer contains.
  await f.commitGrant("desktop-turn-5", [otherModelConfig]);
  const local = await f.host.codexGrant(mobile("desktop-turn-5", "local"));
  assert.deepEqual(local.json.agents.map(row => row.modelId), ["other-model"]);
  await refused("mobile-turn-6");

  // An aborted Send created no turn, so it does not hold back the older grant.
  approve(f.host, ["other-model"]);
  const pending = await f.host.prepareGrant({ conversationId: "parent", agentKinds: ["test-agent"],
    agentConfigs: [agentConfig] });
  assert.equal(pending.ok, true, pending.error);
  assert.equal(f.host.abortGrant({ conversationId: "parent", intentId: pending.json.intentId }).ok, true);
  assert.equal((await f.host.codexGrant(mobile("mobile-turn-7", "aborted"))).ok, true);

  await refused("restarted-turn", "council_not_recorded", f.restartHost());
  f.control.enabled = false;
  f.control.generation += 1;
  f.host.disableAutopilotForAcpOff(f.control.generation);
  f.control.enabled = true;
  await refused("disabled-turn");
});

test("Autopilot controls only approved live sessions on the next turn while rejecting widening and remote origins", async t => {
  const f = await fixture(t);
  await f.commitGrant("desktop-turn-1", [agentConfig, otherModelConfig]);

  const first = await f.host.codexSend({
    conversationId: "parent", sourceThreadId: "parent", sourceTurnId: "desktop-turn-1",
    sourceHostId: "local", sourceCallId: "start-approved",
    agentKind: "test-agent", modelId: "test-model", effortId: "high",
    targetMode: "read-only", message: "initial task",
  });
  assert.equal(first.ok, true, first.error);
  const childId = first.json.childId;

  const before = f.host.readAutopilotMode({ conversationId: "parent" }).json;
  const approved = f.host.setAutopilotMode({
    conversationId: "parent",
    enabled: true,
    allowAll: false,
    includeUnstarted: false,
    choices: [{ kind: "test-agent", modelId: "test-model", effortId: "high" }],
    expectedRevision: before.revision,
  });
  assert.equal(approved.ok, true, approved.error);

  // Non-local app-server connections are rejected at native ingress.
  const remoteHost = await f.autopilotCall({ action: "list" }, { hostId: "remote-1", local: true });
  assert.equal(remoteHost.ok, false);
  assert.equal(remoteHost.code, "core_origin_invalid");
  const nonLocal = await f.autopilotCall({ action: "list" }, { hostId: "local", local: false });
  assert.equal(nonLocal.ok, false);
  assert.equal(nonLocal.code, "core_origin_invalid");

  // On the next turn without a local picker grant, acp_autopilot still controls the exact live session.
  const listed = await f.autopilotCall({ action: "list" }, { turnId: "mobile-turn-2" });
  assert.equal(listed.ok, true, listed.error);
  assert.equal(listed.json.children.length, 1);
  assert.equal(listed.json.children[0].childId, childId);
  assert.equal(listed.json.children[0].targetMode, "read-only");
  assert.equal(listed.json.children[0].effortId, "high");

  // Cannot widen a read-only session with write_scope.
  const widened = await f.autopilotCall({
    action: "send", child_id: childId, message: "attempt write",
    write_scope: { kind: "files", paths: ["README.md"] },
  }, { turnId: "mobile-turn-2" });
  assert.equal(widened.ok, false);
  assert.equal(widened.delivery, "not-dispatched");

  // Exact follow-up succeeds without starting any new session.
  const followUp = await f.autopilotCall({
    action: "send", child_id: childId, message: "follow up on live session",
  }, { turnId: "mobile-turn-2" });
  assert.equal(followUp.ok, true, followUp.error);
  assert.equal(f.creates.length, 1);
  assert.equal(f.prompts.length, 2);

  // Unstarted/new launches and turn-grant reads still require a grant for mobile-turn-2.
  const ungrantedLaunch = await f.host.codexSend({
    conversationId: "parent", sourceThreadId: "parent", sourceTurnId: "mobile-turn-2",
    sourceHostId: "local", sourceCallId: "unapproved-other",
    agentKind: "test-agent", modelId: "other-model", effortId: "high",
    targetMode: "read-only", message: "start unstarted",
  });
  assert.equal(ungrantedLaunch.ok, false);
  assert.equal(ungrantedLaunch.code, "council_not_recorded");
});

test("latest grant drift, ACP off, and host restart revoke Autopilot authority", async t => {
  const f = await fixture(t);
  await f.commitGrant("desktop-turn-1", [agentConfig]);

  const first = await f.host.codexSend({
    conversationId: "parent", sourceThreadId: "parent", sourceTurnId: "desktop-turn-1",
    sourceHostId: "local", sourceCallId: "start-revokable",
    agentKind: "test-agent", modelId: "test-model", effortId: "high",
    targetMode: "read-only", message: "initial task",
  });
  assert.equal(first.ok, true, first.error);
  const childId = first.json.childId;

  const initial = f.host.readAutopilotMode({ conversationId: "parent" }).json;
  assert.equal(f.host.setAutopilotMode({
    conversationId: "parent",
    enabled: true,
    allowAll: true,
    includeUnstarted: false,
    choices: [],
    expectedRevision: initial.revision,
  }).ok, true);
  assert.equal((await f.autopilotCall({ action: "list" }, { turnId: "mobile-turn-2" })).json.children.length, 1);

  // ACP off disables Autopilot; turning ACP back on does not re-enable it.
  f.control.enabled = false;
  f.control.generation += 1;
  f.host.disableAutopilotForAcpOff(f.control.generation);
  assert.equal((await f.autopilotCall({ action: "list" }, { turnId: "mobile-turn-3" })).ok, false);
  f.control.enabled = true;
  assert.equal(f.host.readAutopilotMode({ conversationId: "parent" }).json.enabled, false);
  assert.equal((await f.autopilotCall({ action: "list" }, { turnId: "mobile-turn-3" })).ok, false);

  // Re-enabling works, then a new grant with changed effort revokes the prior high-effort approval.
  const reEnabledBefore = f.host.readAutopilotMode({ conversationId: "parent" }).json;
  assert.equal(f.host.setAutopilotMode({
    conversationId: "parent",
    enabled: true,
    allowAll: true,
    includeUnstarted: false,
    choices: [],
    expectedRevision: reEnabledBefore.revision,
  }).ok, true);
  await f.commitGrant("desktop-turn-4", [lowEffortConfig]);
  const afterDrift = f.host.readAutopilotMode({ conversationId: "parent" }).json;
  assert.equal(afterDrift.allowAll, false);
  assert.deepEqual((await f.autopilotCall({ action: "list" }, { turnId: "mobile-turn-5" })).json.children, []);
  const refusedAfterDrift = await f.autopilotCall(
    { action: "send", child_id: childId, message: "stale effort" },
    { turnId: "mobile-turn-5" },
  );
  assert.equal(refusedAfterDrift.ok, false);
  assert.equal(refusedAfterDrift.delivery, "not-dispatched");

  // Host restart clears in-memory Autopilot state and latest grant selection.
  const restarted = f.restartHost();
  const afterRestart = restarted.readAutopilotMode({ conversationId: "parent" }).json;
  assert.equal(afterRestart.enabled, false);
  assert.deepEqual(afterRestart.availableChoices, []);
  assert.equal((await f.autopilotCall({ action: "list" }, { targetHost: restarted, turnId: "mobile-turn-6" })).ok, false);
});

test("a picker-less turn starts an approved Trusted full host agent, never wider, and loses it when revoked", async t => {
  const routes = createTrustedHostRoutes();
  routes.register("test-agent", { routeId: "test-agent-trusted-host", runtimeDigest: runtimeRevision,
    accessModes: ["trusted-full-host"], launchReady: true,
    runtimeDescriptor: { runtimeDigest: runtimeRevision } });
  const f = await fixture(t, { trustedHostRoutes: routes });
  await f.commitGrant("desktop-turn-1", [agentConfig, otherModelConfig], "parent", { trustedHosts: [{
    agentKind: "test-agent", modelId: "test-model", effortId: "high",
    accessMode: "trusted-full-host", routeId: "test-agent-trusted-host" }] });
  approve(f.host, ["test-model", "other-model"]);

  const grant = await f.host.codexGrant(mobile("mobile-turn-2", "trusted-read"));
  assert.equal(grant.ok, true, grant.error);
  assert.deepEqual(grant.json.agents.map(row => [row.modelId, row.targetMode, row.accessMode]).sort(), [
    ["other-model", "read-only", "ordinary"], ["test-model", "read-only", "trusted-full-host"]]);

  const refusals = [
    { ...start("other-model"), accessMode: "trusted-full-host" },
    { ...start("test-model"), effortId: "low" },
    { ...start("test-model"), targetMode: "isolated-worktree" },
  ];
  for (const [index, request] of refusals.entries()) {
    const result = await f.host.codexSend({ ...mobile("mobile-turn-2", `wide-${index}`), ...request });
    assert.equal(result.ok, false, `refusal ${index}`);
  }
  assert.equal(f.creates.length, 0);

  const launch = await f.host.codexSend({ ...mobile("mobile-turn-2", "trusted-start"), ...start("test-model"),
    accessMode: "trusted-full-host" });
  assert.equal(launch.ok, true, launch.error);
  assert.equal(f.creates.length, 1);
  assert.equal(f.trustedSessions.length, 1, "the derived trusted-host selection reached the session");
  const [launched] = f.trustedSessions;
  assert.equal(launched.snapshot().accessMode, "trusted-full-host");
  assert.equal(launched.snapshot().routeId, "test-agent-trusted-host");
  assert.doesNotThrow(() => launched.assertCurrent());

  // The next turn supersedes the earlier selection and continues the session on its own.
  const followUp = await f.host.codexSend({ ...mobile("mobile-turn-3", "trusted-follow"),
    childId: launch.json.childId, ...start("test-model") });
  assert.equal(followUp.ok, true, followUp.error);
  assert.throws(() => launched.assertCurrent());
  assert.equal(f.creates.length, 1);

  const revoked = f.host.revokeGrant({ conversationId: "parent", threadId: "parent", turnId: "desktop-turn-1" });
  assert.equal(revoked.ok, true, revoked.error);
  const prompts = f.prompts.length;
  for (const turnId of ["mobile-turn-3", "mobile-turn-4"]) {
    const result = await f.host.codexSend({ ...mobile(turnId, `after-${turnId}`), ...start("test-model") });
    assert.equal(result.ok, false, turnId);
  }
  assert.equal(f.creates.length, 1);
  assert.equal(f.prompts.length, prompts);
});

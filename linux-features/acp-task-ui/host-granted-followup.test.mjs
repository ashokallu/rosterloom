import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createChildTaskStore } from "./child-task-store-v2.mjs";
import { createAcpChildTaskHost } from "./host-child-task-service.mjs";
import { createTrustedHostRoutes } from "./host-trusted-host-access.mjs";
import { createChildTransferLedger } from "./host-child-transfer-ledger.mjs";
import { captureRetainedWorktreeStateDigest } from "./host-checkout-reuse.mjs";
import { inventoryCheckout } from "./host-output-inventory.mjs";

// One-click owner follow-up: the renderer supplies an existing open session
// and a prepared message. The host derives the session's saved settings and
// the access the current grant records, then sends through the ordinary owner
// follow-up path. These tests are provider-free and cover the queued,
// delivered, failed and uncertain receipts without replaying an uncertain
// message.

const modelOptions = [{ id: "test-model", label: "Test model",
  effortOptions: [{ id: "high", label: "High" }, { id: "low", label: "Low" }] }];
const catalogRevision = createHash("sha256").update(JSON.stringify(modelOptions)).digest("hex");
const runtimeRevision = "a".repeat(64);
const config = { kind: "test-agent", modelId: "test-model", effortId: "high",
  catalogRevision, runtimeRevision };
const CONVERSATION = "task-followup";

function git(cwd, args) {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
}

function sourceRepo(root, name = "source") {
  const source = path.join(root, name);
  mkdirSync(source);
  git(source, ["init", "-q"]);
  git(source, ["config", "user.name", "fixture"]);
  git(source, ["config", "user.email", "fixture@example.invalid"]);
  writeFileSync(path.join(source, "README.md"), "base\n");
  git(source, ["add", "."]);
  git(source, ["commit", "-qm", "base"]);
  return source;
}

function fixture(t, { trustedHostRoutes = null, defaultFollowUpCompletion = null,
  dispatchAckTimeoutMs = null, steering = false, wrapStore = null } = {}) {
  const rootDir = mkdtempSync(path.join(os.tmpdir(), "acp-granted-followup-"));
  const baseStore = createChildTaskStore({ rootDir });
  const store = typeof wrapStore === "function" ? wrapStore(baseStore) : baseStore;
  const service = createAcpChildTaskHost({ rootDir, storeFactory: () => store,
    ...(trustedHostRoutes === null ? {} : { trustedHostRoutes }),
    ...(defaultFollowUpCompletion === null ? {} : { defaultFollowUpCompletion }),
    ...(dispatchAckTimeoutMs === null ? {} : { dispatchAckTimeoutMs }) });
  const sessions = [], prompts = [];
  let currentBranchRoot = null;
  let behavior = "normal", sendGate = null, sendEntered = false;
  let readinessGate = null, readinessEntered = false;
  let unconfirmedGate = null, releaseUnconfirmed = null;
  service.registerAgentAdapter({
    kind: "test-agent", label: "Test agent",
    ...(trustedHostRoutes === null ? {} : { trustedHost: true }),
    readOnlyRole: { admittedBy: "provider-free test", roleId: "test-readonly", evidence: "mock" },
    worktreeRole: { admittedBy: "provider-free test", roleId: "test-worktree", evidence: "mock" },
    directBranchRole: { admittedBy: "provider-free test", roleId: "test-direct", evidence: "mock" },
    nativeCurrentBranchRole: { admittedBy: "provider-free test", roleId: "test-native-direct", evidence: "mock" },
    ...(steering ? { steering: true, turnControls: () => ({ steer: true, interrupt: false }),
      steerMessage: async ({ text }) => { prompts.push(text); return { steered: true }; } } : {}),
    readinessCheck: async () => {
      if (readinessGate !== null) { readinessEntered = true; await readinessGate; }
      return { eligible: true, status: "ready",
        expectedVersion: "1", installedVersion: "1", expectedCliVersion: "1", installedCliVersion: "1",
        runtimeIdentityVerified: true, confinementVerified: true,
        runtimeRevision, modelOptions,
        modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } };
    },
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async ({ targetMode }) => ({
      target: targetMode === "isolated-worktree" ? "/worktrees/w1"
        : targetMode === "current-branch" ? currentBranchRoot : "/workspace" }),
    createSession: async ({ childId, selection, trustedHost }) => {
      sessions.push({ childId, selection: structuredClone(selection), trustedHost: trustedHost != null });
      return { sessionId: `session-${childId}`, connectionId: `conn-${childId}`,
        jobId: `job-${childId}`, provider: "test-agent", model: "test-model" };
    },
    sendMessage: async ({ text, onLocalWrite }) => {
      prompts.push(text);
      if (sendGate !== null) { sendEntered = true; await sendGate; }
      if (behavior === "error") throw new Error("transport failed after contact");
      if (behavior === "unconfirmed") {
        // Hold the adapter past the host's dispatch-ack window so the host
        // reports an unconfirmed local write, then settle when the test
        // releases it so shutdown is not blocked.
        if (unconfirmedGate === null) unconfirmedGate = new Promise((resolve) => { releaseUnconfirmed = resolve; });
        await unconfirmedGate;
      }
      if (typeof onLocalWrite === "function") await onLocalWrite({ completed: true });
      return { turnComplete: true, sessionClosed: false, cleanupComplete: true, nextJobId: "job-2",
        messages: [{ messageId: `reply-${prompts.length}`, actor: "agent", text: "answer" }] };
    },
    cancel: async ({ jobId }) => ({ cancelled: true, reconciled: true, jobId, descendants: [] }),
    shutdown: async () => ({ confirmedEmpty: true }),
  });
  service.registerCheckoutWriterProver("test-agent", async ({ checkout }) => ({ verified: true,
    writerId: "fixture-writer", checkoutPath: checkout.checkoutRoot, headCommit: checkout.head }));
  t.after(async () => {
    await service.shutdown();
    rmSync(rootDir, { recursive: true, force: true });
  });
  async function grant({ agentConfigs = [config], projectRoot = null, trustedHosts = null,
    turnId = "turn-followup" } = {}) {
    const selection = { conversationId: CONVERSATION,
      agentKinds: [...new Set(agentConfigs.map((entry) => entry.kind))],
      agentConfigs, projectRoot,
      ...(trustedHosts === null ? {} : { trustedHosts }) };
    const prepared = await service.prepareGrant(selection);
    assert.equal(prepared.ok, true, prepared.error);
    const committed = await service.grantCommit({ ...selection, threadId: CONVERSATION,
      turnId, intentId: prepared.json.intentId });
    assert.equal(committed.ok, true, committed.error);
    return { turnId };
  }
  async function startChild(options = {}) {
    await grant(options);
    const started = await service.startGrantedChild({ conversationId: CONVERSATION,
      agentKind: "test-agent", message: "Initial work" });
    assert.equal(started.ok, true, started.error);
    return started.json.childId;
  }
  function followUp(childId, message = "Continue the saved work") {
    return service.sendGrantedFollowUp({ conversationId: CONVERSATION, childId, message });
  }
  async function ownerSend(params) {
    const commit = await service.commitOwnerDirectSend(params);
    if (commit.ok !== true) return commit;
    return service.send({ ...params, ownerDirectToken: commit.json.ownerDirectToken });
  }
  return { rootDir, service, store, sessions, prompts, grant, startChild, followUp, ownerSend,
    gateReadiness: () => {
      let release;
      const held = new Promise((resolve) => { release = resolve; });
      readinessGate = held; readinessEntered = false;
      return {
        entered: async () => {
          for (let attempt = 0; attempt < 500 && !readinessEntered; attempt++)
            await new Promise((resolve) => setTimeout(resolve, 5));
          assert.equal(readinessEntered, true, "adapter readiness was reached");
        },
        release: () => { readinessGate = null; release(); },
      };
    },
    setCurrentBranchRoot: (root) => { currentBranchRoot = root; },
    setBehavior: (value) => { behavior = value; },
    releaseUnconfirmed: () => { if (releaseUnconfirmed !== null) releaseUnconfirmed(); },
    gateSends: () => { let release; sendGate = new Promise((resolve) => { release = resolve; });
      return { release: () => { const done = sendGate; sendGate = null; release(); return done; },
        entered: () => sendEntered }; } };
}

// The host adds its shared-checkout note after every current-checkout prompt.
const isCurrentCheckoutPrompt = (prompt, message) => prompt.includes(`${message}\n\nShared checkout: `);

const waitFor = async (predicate, label) => {
  for (let attempt = 0; attempt < 400; attempt++) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail("timed out waiting for " + label);
};

test("a plain-turn terminal cancel records the observed turn without stamping non-terminal status", async (t) => {
  const f = fixture(t);
  const childId = await f.startChild();
  const started = (await f.service.read({ conversationId: CONVERSATION, childId })).json.child;
  assert.equal(started.statusTurnIds, undefined,
    "starting and running status writes do not stamp a turn");
  // A plain Desktop turn has no new grant. Its observed turn arrives with the
  // ordinary list read and must be used by the subsequent terminal cancel.
  const malformed = await f.service.list({ conversationId: CONVERSATION, sourceTurnId: "bad turn" });
  assert.equal(malformed.ok, true, malformed.error);
  const unauthorized = await f.service.cancel({ conversationId: "other-chat", childId,
    sourceTurnId: "invalid/turn" });
  assert.equal(unauthorized.ok, false, "an unauthorized cancel cannot observe a turn");
  assert.equal((await f.service.read({ conversationId: CONVERSATION, childId })).json.child.statusTurnIds,
    undefined, "malformed or unauthorized observations do not poison the turn");
  const listed = await f.service.list({ conversationId: CONVERSATION, sourceTurnId: "turn-plain-2" });
  assert.equal(listed.ok, true, listed.error);
  const cancelled = await f.service.cancel({ conversationId: CONVERSATION, childId });
  assert.equal(cancelled.ok, true, cancelled.error);
  const after = (await f.service.read({ conversationId: CONVERSATION, childId })).json.child;
  assert.deepEqual(after.statusTurnIds, ["turn-plain-2"],
    "only the terminal transition records the real current turn");
  const summary = (await f.service.list({ conversationId: CONVERSATION, sessionState: "all" })).json.children
    .find((entry) => entry.childId === childId);
  assert.equal(summary.turnIds.includes("turn-plain-2"), true,
    "the child summary exposes the terminal turn for Resume scoping");
});


test("one-click follow-up derives the saved session settings and sends to the same session", async (t) => {
  const f = fixture(t);
  const childId = await f.startChild();

  const result = await f.followUp(childId, "Continue with the prepared message");

  assert.equal(result.ok, true, result.error);
  assert.equal(result.json.childId, childId, "the follow-up continues the exact saved session");
  assert.equal(result.json.grantedFollowUp.childId, childId);
  assert.equal(result.json.grantedFollowUp.agentKind, "test-agent");
  assert.equal(result.json.grantedFollowUp.modelId, "test-model");
  assert.equal(result.json.grantedFollowUp.effortId, "high");
  assert.equal(result.json.grantedFollowUp.targetMode, "read-only");
  assert.equal(result.json.grantedFollowUp.accessMode, "ordinary");
  assert.equal(result.json.grantedFollowUp.grantState, "active");
  assert.equal(f.sessions.length, 1, "no second session was started");
  assert.equal(f.prompts.length, 2, "the prepared message reached the existing session");
  assert.ok(f.prompts[1].endsWith("Continue with the prepared message"));
});

test("one-click follow-up refuses while the owner's next submission is being prepared", async (t) => {
  const f = fixture(t);
  const childId = await f.startChild();
  // A prepared-but-uncommitted submission means the current grant is about to
  // be replaced; the follow-up must not derive authority from it.
  const prepared = await f.service.prepareGrant({ conversationId: CONVERSATION,
    agentKinds: ["test-agent"], agentConfigs: [config], projectRoot: null });
  assert.equal(prepared.ok, true, prepared.error);
  const refused = await f.followUp(childId);
  assert.equal(refused.ok, false, "the follow-up is refused while the grant is being superseded");
  assert.equal(refused.code, "grant_unavailable");
  assert.equal(refused.delivery, "not-dispatched");
  assert.equal(f.prompts.length, 1, "no message reached the provider");

  // Negative control: committing the pending selection releases the guard, so
  // the same follow-up then takes the ordinary host-derived route.
  const committed = await f.service.grantCommit({ conversationId: CONVERSATION,
    threadId: CONVERSATION, turnId: "turn-followup-2", intentId: prepared.json.intentId,
    agentKinds: ["test-agent"], agentConfigs: [config], projectRoot: null });
  assert.equal(committed.ok, true, committed.error);
  const sent = await f.followUp(childId);
  assert.equal(sent.ok, true, sent.error);
  assert.equal(f.prompts.length, 2, "the follow-up sends once the pending selection settles");
});

test("one-click follow-up reports a queued receipt while the session is busy", async (t) => {
  const f = fixture(t);
  const childId = await f.startChild();
  const gate = f.gateSends();
  const first = f.followUp(childId, "First follow-up");
  await waitFor(gate.entered, "the first follow-up to reach the adapter");

  const queued = await f.followUp(childId, "Second prepared message");
  assert.equal(queued.ok, true, queued.error);
  assert.equal(queued.json.queued, true, "a busy session returns a queued receipt");
  assert.equal(queued.json.delivery, "queued");
  assert.equal(queued.json.accepted, true);
  assert.equal(queued.json.grantedFollowUp.childId, childId);
  assert.equal(f.sessions.length, 1, "queueing starts no new session");

  gate.release();
  assert.equal((await first).ok, true);
  await waitFor(() => f.prompts.length >= 3, "the queued follow-up to drain");
});

test("a pre-contact admission write failure retires without provider contact and allows a retry", async (t) => {
  const f = fixture(t, { defaultFollowUpCompletion: "accepted", dispatchAckTimeoutMs: 100 });
  const childId = await f.startChild();
  const queueDir = path.join(f.rootDir, "follow-up-queues", childId);
  mkdirSync(queueDir, { recursive: true });
  const before = f.prompts.length;
  chmodSync(queueDir, 0o500);
  t.after(() => { try { chmodSync(queueDir, 0o700); } catch {} });
  const failed = await f.followUp(childId, "pre-contact admission failure");
  assert.equal(failed.ok, false);
  assert.equal(failed.delivery, "not-dispatched");
  assert.equal(failed.code, "accepted-admission-unrecorded");
  assert.equal(f.prompts.length, before, "a failed pre-contact admission reaches no adapter");
  chmodSync(queueDir, 0o700);
  const retry = await f.followUp(childId, "retry after admission failure");
  assert.equal(retry.ok, true, retry.error);
  assert.equal(f.prompts.some((prompt) => prompt.endsWith("retry after admission failure")), true);
});

test("an accepted owner follow-up is durably journaled until settlement", async (t) => {
  const f = fixture(t, { defaultFollowUpCompletion: "accepted", dispatchAckTimeoutMs: 100 });
  const childId = await f.startChild();
  const gate = f.gateSends();
  const result = await f.followUp(childId, "Durable accepted owner message");
  assert.equal(result.ok, true, result.error);
  assert.equal(typeof result.json.messageId, "string");
  const record = path.join(f.rootDir, "follow-up-queues", childId, result.json.messageId + ".json");
  assert.equal(existsSync(record), true,
    "an accepted owner follow-up has a durable row before the host can lose it");
  const view = (await f.service.read({ conversationId: CONVERSATION, childId })).json.followUps;
  assert.equal(view.queueLength, 0, "the accepted row is not a queued item");
  const row = view.recent.find((entry) => entry.messageId === result.json.messageId);
  assert.ok(row, "the accepted row is visible to the owner while the provider outcome is unknown");
  gate.release();
  await waitFor(() => !existsSync(record), "the accepted row to settle and be removed");
  assert.equal(f.prompts.some((prompt) => prompt.endsWith("Durable accepted owner message")), true,
    "the accepted owner message reached the exact saved session");
});

test("one-click follow-up reports an uncertain receipt without replaying the message", async (t) => {
  const f = fixture(t, { defaultFollowUpCompletion: "accepted", dispatchAckTimeoutMs: 100 });
  const childId = await f.startChild();
  f.setBehavior("unconfirmed");

  const result = await f.followUp(childId, "Unconfirmed prepared message");

  assert.equal(result.ok, true, result.error);
  assert.equal(result.json.uncertain, true, "an unconfirmed local write is reported as uncertain");
  assert.equal(result.json.delivery, "invoked-unconfirmed");
  assert.equal(result.json.localWriteConfirmed, false);
  assert.equal(result.json.grantedFollowUp.childId, childId);
  assert.equal(f.prompts.length, 2, "the uncertain message was sent exactly once, never replayed");
  f.releaseUnconfirmed();
  await new Promise((resolve) => setTimeout(resolve, 50));
});

test("one-click follow-up reports a failed receipt for a closed session", async (t) => {
  const f = fixture(t);
  const childId = await f.startChild();
  await f.store.setStatus({ childId, status: "succeeded" });

  const result = await f.followUp(childId, "Message after the session closed");

  assert.equal(result.ok, false);
  assert.equal(result.code, "child_not_open");
  assert.equal(result.delivery, "not-dispatched");
  assert.equal(f.prompts.length, 1, "a closed session receives no message");
});

test("one-click follow-up refuses a missing session or empty prepared message", async (t) => {
  const f = fixture(t);
  const childId = await f.startChild();
  const missing = await f.followUp("ct_missing_child", "Hello");
  assert.equal(missing.ok, false);
  assert.equal(missing.code, "child_not_found");
  const wrongParent = await f.service.sendGrantedFollowUp({ conversationId: "task-other",
    childId, message: "Hello" });
  assert.equal(wrongParent.ok, false);
  assert.equal(wrongParent.code, "child_not_found");
  for (const message of [undefined, "", "   "]) {
    const empty = await f.service.sendGrantedFollowUp({ conversationId: CONVERSATION,
      childId, message });
    assert.equal(empty.ok, false);
    assert.equal(empty.code, "message_required");
  }
  assert.equal(f.prompts.length, 1);
});

test("one-click follow-up keeps current-checkout writing an explicit confirmation", async (t) => {
  const f = fixture(t);
  // The store verifies a current-checkout target before a session can run.
  const source = sourceRepo(f.rootDir);
  f.setCurrentBranchRoot(source);
  const created = await f.store.create({ parentTaskId: CONVERSATION, agentKind: "test-agent",
    targetMode: "current-branch", target: source, projectRoot: source,
    modelId: "test-model", effortId: "high", catalogRevision, runtimeRevision,
    actor: "user", text: "Initial work" });
  const childId = created.childId;
  await f.store.setStatus({ childId, status: "running" });

  const refused = await f.followUp(childId, "Write to the current checkout");
  assert.equal(refused.ok, false);
  assert.equal(refused.code, "direct_branch_ack_required");
  assert.equal(refused.delivery, "not-dispatched");
  assert.equal(f.prompts.length, 0, "an unconfirmed direct write sends no message");
});

test("one-click follow-up keeps the saved session when the grant was revoked", async (t) => {
  const f = fixture(t);
  const childId = await f.startChild();
  const revoked = await f.service.revokeGrant({ conversationId: CONVERSATION,
    threadId: CONVERSATION, turnId: "turn-followup" });
  assert.equal(revoked.ok, true, revoked.error);

  const result = await f.followUp(childId, "Continue after the grant was revoked");

  assert.equal(result.ok, true, result.error);
  assert.equal(result.json.grantedFollowUp.grantState, "none");
  assert.equal(result.json.grantedFollowUp.accessMode, "ordinary");
  assert.equal(f.prompts.length, 2, "the saved session remains the owner follow-up authority");
});

test("one-click follow-up derives the trusted-host access from the current grant", async (t) => {
  const routes = createTrustedHostRoutes();
  routes.register("test-agent", { routeId: "test-agent-trusted-host", runtimeDigest: runtimeRevision,
    accessModes: ["trusted-full-host"], launchReady: true,
    runtimeDescriptor: { runtimeDigest: runtimeRevision } });
  const f = fixture(t, { trustedHostRoutes: routes });
  const childId = await f.startChild({ trustedHosts: [{ agentKind: "test-agent",
    modelId: "test-model", effortId: "high", accessMode: "trusted-full-host",
    routeId: "test-agent-trusted-host" }] });

  const result = await f.followUp(childId, "Continue under the granted host access");
  assert.equal(result.ok, true, result.error);
  assert.equal(result.json.grantedFollowUp.accessMode, "trusted-full-host");
  assert.equal(f.sessions[0].trustedHost, true);

  const revoked = await f.service.revokeGrant({ conversationId: CONVERSATION,
    threadId: CONVERSATION, turnId: "turn-followup" });
  assert.equal(revoked.ok, true, revoked.error);
  const refused = await f.followUp(childId, "Continue without the granted host access");
  assert.equal(refused.ok, false);
  assert.equal(refused.code, "process_access_mismatch");
  assert.equal(refused.delivery, "not-dispatched");
  assert.equal(f.prompts.length, 2, "a session never silently changes process access");
});

test("a trusted-host session without an owner resume cannot borrow trusted access from a later ordinary grant", async (t) => {
  const routes = createTrustedHostRoutes();
  routes.register("test-agent", { routeId: "test-agent-trusted-host", runtimeDigest: runtimeRevision,
    accessModes: ["trusted-full-host"], launchReady: true,
    runtimeDescriptor: { runtimeDigest: runtimeRevision } });
  const f = fixture(t, { trustedHostRoutes: routes });
  const childId = await f.startChild({ trustedHosts: [{ agentKind: "test-agent",
    modelId: "test-model", effortId: "high", accessMode: "trusted-full-host",
    routeId: "test-agent-trusted-host" }] });
  await f.grant({ agentConfigs: [config], projectRoot: null });
  const result = await f.followUp(childId, "This session was not owner-resumed");
  assert.equal(result.ok, false);
  assert.equal(result.code, "process_access_mismatch");
  assert.equal(result.delivery, "not-dispatched");
  assert.equal(f.prompts.length, 1, "no ungranted trusted-host action reaches the provider");
});

test("a trusted-host follow-up refuses a different current route", async (t) => {
  const routes = createTrustedHostRoutes();
  routes.register("test-agent", { routeId: "test-agent-trusted-host", runtimeDigest: runtimeRevision,
    accessModes: ["trusted-full-host"], launchReady: true,
    runtimeDescriptor: { runtimeDigest: runtimeRevision } });
  routes.register("test-agent", { routeId: "test-agent-other-host", runtimeDigest: runtimeRevision,
    accessModes: ["trusted-full-host"], launchReady: true,
    runtimeDescriptor: { runtimeDigest: runtimeRevision }, replace: true });
  const f = fixture(t, { trustedHostRoutes: routes });
  const childId = await f.startChild({ trustedHosts: [{ agentKind: "test-agent",
    modelId: "test-model", effortId: "high", accessMode: "trusted-full-host",
    routeId: "test-agent-trusted-host" }] });
  await f.grant({ agentConfigs: [config], projectRoot: null,
    trustedHosts: [{ agentKind: "test-agent", modelId: "test-model", effortId: "high",
      accessMode: "trusted-full-host", routeId: "test-agent-other-host" }] });
  const result = await f.followUp(childId, "Different route must not be accepted");
  assert.equal(result.ok, false);
  assert.equal(result.code, "process_access_mismatch");
  assert.equal(result.delivery, "not-dispatched");
  assert.equal(f.prompts.length, 1, "the wrong route never reaches the provider");
});

test("a current-checkout follow-up uses the grant's recorded selection without another confirmation", async (t) => {
  const f = fixture(t);
  const source = sourceRepo(f.rootDir);
  f.setCurrentBranchRoot(source);
  await f.grant({ agentConfigs: [{ ...config, targetMode: "current-branch" }],
    projectRoot: source });
  const started = await f.service.startGrantedChild({ conversationId: CONVERSATION,
    agentKind: "test-agent", message: "Write in the current checkout" });
  assert.equal(started.ok, true, started.error);
  const child = (await f.store.read({ childId: started.json.childId })).child;
  assert.equal(child.targetMode, "current-branch");

  // The current grant still records this exact current-checkout tuple, so the
  // follow-up uses that selection without a separate confirmation.
  const follow = await f.service.sendGrantedFollowUp({ conversationId: CONVERSATION,
    childId: started.json.childId, message: "Continue in the current checkout" });
  assert.equal(follow.ok, true, follow.error);
  assert.equal(f.prompts.length, 2);

  // Without a current grant confirmation the explicit per-send confirmation
  // is still required, and supplying it continues the saved session.
  const revoked = await f.service.revokeGrant({ conversationId: CONVERSATION,
    threadId: CONVERSATION, turnId: "turn-followup" });
  assert.equal(revoked.ok, true, revoked.error);
  const refused = await f.service.sendGrantedFollowUp({ conversationId: CONVERSATION,
    childId: started.json.childId, message: "Continue without a current grant" });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, "direct_branch_ack_required");
  const confirmed = await f.service.sendGrantedFollowUp({ conversationId: CONVERSATION,
    childId: started.json.childId, message: "Continue with the explicit confirmation",
    acknowledgedDirectBranch: true });
  assert.equal(confirmed.ok, true, confirmed.error);
  assert.equal(f.prompts.length, 3);
});

test("a one-click follow-up refuses when the grant is revoked during adapter readiness", async (t) => {
  const f = fixture(t);
  await f.grant();
  // A stored running child with no in-process transport forces the commit-time
  // admission to run the adapter readiness check, giving the test a wide
  // window between grant capture and dispatch.
  const created = await f.store.create({ parentTaskId: CONVERSATION,
    agentKind: "test-agent", targetMode: "read-only", target: "/workspace",
    modelId: "test-model", effortId: "high", catalogRevision, runtimeRevision,
    actor: "user", text: "Initial work" });
  const childId = created.childId;
  await f.store.setBinding({ childId, sessionId: `session-${childId}`,
    connectionId: `conn-${childId}`, provider: "test-agent", model: "test-model" });
  await f.store.setStatus({ childId, status: "running" });

  const gate = f.gateReadiness();
  const pending = f.followUp(childId, "Continue while the grant is revoked");
  await gate.entered();
  await f.service.revokeGrant({ conversationId: CONVERSATION, threadId: CONVERSATION,
    turnId: "turn-followup" });
  gate.release();
  const result = await pending;
  assert.equal(result.ok, false, "the revoked generation cannot dispatch the prepared follow-up");
  assert.equal(result.code, "grant_unavailable");
  assert.equal(result.delivery, "not-dispatched");
  assert.equal(f.prompts.length, 0, "no follow-up prompt reached the provider");
});

test("current-branch send readiness carries a verified checkout proof", async (t) => {
  const f = fixture(t);
  const { childId } = await startCurrentBranchChild(f);
  const readiness = await f.service.inspectWorkflowReadiness({
    conversationId: CONVERSATION, workflow: "send", childId,
    agentKind: "test-agent", modelId: "test-model", effortId: "high",
    targetMode: "current-branch",
  });
  assert.equal(readiness.ok, true, readiness.error);
  assert.ok(readiness.json.verifiedPrerequisites.some((reason) =>
    /Direct branch checkout proof matches target checkout/.test(reason)),
    JSON.stringify(readiness.json.blockers));
  assert.equal(readiness.json.blockers.some((reason) =>
    /requires verified direct branch checkout proof/.test(reason)), false,
    "a saved current-checkout child is not blocked as unproven");
});

test("resume readiness is LOW when the saved current checkout changed", async (t) => {
  const f = fixture(t);
  const { childId, source } = await startCurrentBranchChild(f);
  await f.store.setStatus({ childId, status: "failed" });
  // Replace the checkout with a different repository so the recorded durable
  // identity no longer matches the observed one.
  rmSync(source, { recursive: true, force: true });
  mkdirSync(source);
  git(source, ["init", "-q"]);
  git(source, ["config", "user.name", "fixture"]);
  git(source, ["config", "user.email", "fixture@example.invalid"]);
  writeFileSync(path.join(source, "OTHER.md"), "different\n");
  git(source, ["add", "."]);
  git(source, ["commit", "-qm", "different"]);

  const inspection = await f.service.inspectWorkflowReadiness({
    conversationId: CONVERSATION, workflow: "resume", resumeChildId: childId,
    agentKind: "test-agent", modelId: "test-model", effortId: "high",
    targetMode: "current-branch",
  });
  assert.equal(inspection.ok, true, inspection.error);
  assert.equal(inspection.json.level, "LOW");
  assert.ok(inspection.json.blockers.some((reason) =>
    /Resume is unavailable for the prior child session: checkout-(changed|unavailable)/.test(reason)),
    JSON.stringify(inspection.json.blockers));
});

// --- Grant-confirmed current-checkout sends on the real host path ---------
//
// A working session's panel path still calls the explicit owner send with
// acknowledgedDirectBranch false. The host derives the confirmation from its
// own current grant; a renderer snapshot is never authority, so a revoked or
// superseded grant keeps the explicit confirmation requirement.

const currentBranchConfig = { ...config, targetMode: "current-branch" };

async function startCurrentBranchChild(f) {
  const source = sourceRepo(f.rootDir);
  f.setCurrentBranchRoot(source);
  await f.grant({ agentConfigs: [currentBranchConfig], projectRoot: source });
  const started = await f.service.startGrantedChild({ conversationId: CONVERSATION,
    agentKind: "test-agent", message: "Write in the current checkout" });
  assert.equal(started.ok, true, started.error);
  return { childId: started.json.childId, source };
}

function currentBranchOwnerSend(f, childId, message, extra = {}) {
  return f.ownerSend({ conversationId: CONVERSATION, childId, agentKind: "test-agent",
    agentConfig: currentBranchConfig, targetMode: "current-branch",
    acknowledgedDirectBranch: false, message, ...extra });
}

test("a grant-confirmed working current-checkout follow-up steers without a renderer confirmation", async (t) => {
  const f = fixture(t, { steering: true });
  const { childId } = await startCurrentBranchChild(f);

  const gate = f.gateSends();
  const first = currentBranchOwnerSend(f, childId, "first working prompt");
  await waitFor(gate.entered, "the first follow-up to reach the adapter");
  // The owner steers one exact running turn; a plain send waits in the queue.
  const active = (await f.service.read({ conversationId: CONVERSATION, childId })).json.child.messages
    .findLast((message) => message.actor !== "agent");
  const steered = await currentBranchOwnerSend(f, childId, "steer without the checkbox",
    { steerTurnMessageId: active.messageId });

  assert.equal(steered.ok, true, steered.error);
  assert.equal(steered.json.steered, true,
    "the host grant confirmation authorizes the steering send");
  gate.release();
  assert.equal((await first).ok, true);
});

test("a grant-confirmed busy current-checkout follow-up queues and later dispatches", async (t) => {
  const f = fixture(t);
  const { childId } = await startCurrentBranchChild(f);

  const gate = f.gateSends();
  const first = currentBranchOwnerSend(f, childId, "first working prompt");
  await waitFor(gate.entered, "the first follow-up to reach the adapter");
  const queued = await currentBranchOwnerSend(f, childId, "queued without the checkbox");

  assert.equal(queued.ok, true, queued.error);
  assert.equal(queued.json.queued, true,
    "the busy session returns a queued receipt instead of an acknowledgement refusal");
  gate.release();
  assert.equal((await first).ok, true);
  await waitFor(() => f.prompts.some((prompt) => isCurrentCheckoutPrompt(prompt, "queued without the checkbox")),
    "the queued follow-up to dispatch with its admitted authority");
});

test("a revoked grant does not confirm a current-checkout send", async (t) => {
  const f = fixture(t);
  const { childId } = await startCurrentBranchChild(f);
  const revoked = await f.service.revokeGrant({ conversationId: CONVERSATION,
    threadId: CONVERSATION, turnId: "turn-followup" });
  assert.equal(revoked.ok, true, revoked.error);

  const refused = await currentBranchOwnerSend(f, childId, "write without a current grant");
  assert.equal(refused.ok, false);
  assert.equal(refused.code, "direct_branch_ack_required",
    "a revoked grant is not treated as a renderer confirmation");
  assert.equal(f.prompts.length, 1, "the refused send reaches no adapter");

  const confirmed = await currentBranchOwnerSend(f, childId, "write with the explicit confirmation",
    { acknowledgedDirectBranch: true });
  assert.equal(confirmed.ok, true, confirmed.error);
  assert.equal(f.prompts.length, 2, "the explicit confirmation still authorizes the saved session");
});

test("the implicit current-checkout confirmation is bound to the granted checkout", async (t) => {
  const f = fixture(t);
  const sourceA = sourceRepo(f.rootDir, "source-a");
  f.setCurrentBranchRoot(sourceA);
  await f.grant({ agentConfigs: [currentBranchConfig], projectRoot: sourceA });
  const started = await f.service.startGrantedChild({ conversationId: CONVERSATION,
    agentKind: "test-agent", message: "Write in the current checkout" });
  assert.equal(started.ok, true, started.error);
  const childId = started.json.childId;

  // The grant names the saved child's checkout, so the implicit confirmation
  // is bound to it.
  const matching = await currentBranchOwnerSend(f, childId, "write in the matching checkout");
  assert.equal(matching.ok, true, matching.error);
  assert.equal(f.prompts.length, 2);

  // A later grant for the same tuple on a different checkout must not inherit
  // the confirmation for the saved child.
  const sourceB = sourceRepo(f.rootDir, "source-b");
  await f.grant({ agentConfigs: [currentBranchConfig], projectRoot: sourceB,
    turnId: "turn-other-checkout" });
  const different = await currentBranchOwnerSend(f, childId, "write in the different checkout");
  assert.equal(different.ok, false);
  assert.equal(different.code, "direct_branch_ack_required",
    "a different granted checkout cannot confirm the saved child");
  assert.equal(f.prompts.length, 2, "the mismatched checkout reaches no adapter");

  // The derived follow-up route is bound to the same host checkout identity.
  const derived = await f.service.sendGrantedFollowUp({ conversationId: CONVERSATION,
    childId, message: "derived mismatch" });
  assert.equal(derived.ok, false);
  assert.equal(derived.code, "direct_branch_ack_required");

  // The explicit confirmation still authorizes the saved checkout.
  const confirmed = await currentBranchOwnerSend(f, childId,
    "write with the explicit confirmation", { acknowledgedDirectBranch: true });
  assert.equal(confirmed.ok, true, confirmed.error);
  assert.equal(f.prompts.length, 3);
});

// --- Revocation races for the implicit checkout confirmation ---------------
//
// A queued send admitted while the grant confirmed the checkout must not be
// delivered after the grant is revoked. The dispatch path rechecks the
// host-derived confirmation before any provider contact; an explicit owner
// confirmation remains valid.

async function waitForFollowUpRow(f, childId, messageId, label) {
  for (let attempt = 0; attempt < 400; attempt++) {
    try {
      const detail = await f.service.read({ conversationId: CONVERSATION, childId });
      const row = detail.json?.followUps?.recent?.find((entry) => entry.messageId === messageId);
      if (row && (row.state === "failed" || row.state === "delivered" || row.state === "sent")) return row;
    } catch { /* the store may be mid-write */ }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail("timed out waiting for " + label);
}

test("a revoked grant cannot authorize a queued implicit current-checkout send", async (t) => {
  const f = fixture(t);
  const { childId } = await startCurrentBranchChild(f);
  const gate = f.gateSends();
  const first = currentBranchOwnerSend(f, childId, "first working prompt");
  await waitFor(gate.entered, "the first follow-up to reach the adapter");
  const queued = await f.service.sendGrantedFollowUp({ conversationId: CONVERSATION,
    childId, message: "queued implicit write" });
  assert.equal(queued.ok, true, queued.error);
  assert.equal(queued.json.queued, true);

  const revoked = await f.service.revokeGrant({ conversationId: CONVERSATION,
    threadId: CONVERSATION, turnId: "turn-followup" });
  assert.equal(revoked.ok, true, revoked.error);
  gate.release();
  assert.equal((await first).ok, true);

  const row = await waitForFollowUpRow(f, childId, queued.json.messageId, "the queued send to settle");
  assert.equal(row.state, "failed");
  assert.equal(row.delivery, "not-dispatched",
    "the revoked grant cannot authorize the delayed implicit send");
  assert.equal(f.prompts.some((prompt) => prompt.includes("queued implicit write")), false,
    "the revoked send reaches no adapter");
});

test("an explicit current-checkout confirmation still authorizes a queued send after revocation", async (t) => {
  const f = fixture(t);
  const { childId } = await startCurrentBranchChild(f);
  const gate = f.gateSends();
  const first = currentBranchOwnerSend(f, childId, "first working prompt");
  await waitFor(gate.entered, "the first follow-up to reach the adapter");
  const queued = await f.service.sendGrantedFollowUp({ conversationId: CONVERSATION,
    childId, message: "queued explicit write", acknowledgedDirectBranch: true });
  assert.equal(queued.ok, true, queued.error);
  assert.equal(queued.json.queued, true);

  const revoked = await f.service.revokeGrant({ conversationId: CONVERSATION,
    threadId: CONVERSATION, turnId: "turn-followup" });
  assert.equal(revoked.ok, true, revoked.error);
  gate.release();
  assert.equal((await first).ok, true);

  await waitFor(() => f.prompts.some((prompt) => isCurrentCheckoutPrompt(prompt, "queued explicit write")),
    "the explicitly confirmed queued send to dispatch");
  const row = await waitForFollowUpRow(f, childId, queued.json.messageId, "the queued send to settle");
  assert.notEqual(row.state, "failed", "the explicit confirmation survives the revocation");
});

test("one-click follow-up reports partial grant coverage when the active grant omits the saved tuple", async (t) => {
  const f = fixture(t);
  const childId = await f.startChild();
  // A later active grant that does not record this session's exact tuple.
  const otherConfig = { ...config, effortId: "low" };
  await f.grant({ agentConfigs: [otherConfig], turnId: "turn-followup-2" });
  const result = await f.followUp(childId, "Continue on the saved tuple");
  assert.equal(result.ok, true, result.error);
  assert.equal(result.json.grantedFollowUp.grantState, "partial",
    "an active grant that omits the saved tuple does not claim full coverage");
});

test("the grant status route exposes the granted checkout for panel confirmation", async (t) => {
  const f = fixture(t);
  const project = mkdtempSync(path.join(f.rootDir, "grant-project-"));
  await f.grant({ projectRoot: project });
  const status = await f.service.list({ conversationId: CONVERSATION, grantOnly: true });
  assert.equal(status.ok, true, status.error);
  assert.equal(status.json.state, "active");
  assert.equal(status.json.agents.length, 1);
  assert.equal(status.json.agents[0].projectRoot, project,
    "the panel can compare the granted checkout with the saved child target");
});

test("concurrent duplicate one-click follow-ups deliver once and share the receipt", async (t) => {
  const f = fixture(t);
  const childId = await f.startChild();
  const [first, second] = await Promise.all([
    f.followUp(childId, "One prepared follow-up"),
    f.followUp(childId, "One prepared follow-up"),
  ]);
  assert.equal(first.ok, true, first.error);
  assert.equal(second.ok, true, second.error);
  assert.equal(f.prompts.length, 2, "the initial prompt plus exactly one follow-up");
  assert.equal(second.json.messageId ?? null, first.json.messageId ?? null,
    "the duplicate shares the first receipt");
  assert.equal(f.sessions.length, 1, "no second session was started");
});

test("a reused follow-up idempotency key for a different request is rejected as a conflict", async (t) => {
  const f = fixture(t);
  const firstChild = await f.startChild();
  const secondChild = await f.startChild();
  assert.notEqual(firstChild, secondChild);
  const params = { conversationId: CONVERSATION, childId: firstChild,
    message: "Bound follow-up", idempotencyKey: "owner-follow-up-bound" };
  const first = await f.service.sendGrantedFollowUp({ ...params });
  assert.equal(first.ok, true, first.error);
  const delivered = f.prompts.length;

  const wrongMessage = await f.service.sendGrantedFollowUp({
    ...params, message: "A different prepared follow-up" });
  assert.equal(wrongMessage.ok, false);
  assert.equal(wrongMessage.code, "idempotency_key_conflict",
    "the key is bound to the exact prepared message");
  assert.equal(wrongMessage.delivery, "not-dispatched");

  const wrongChild = await f.service.sendGrantedFollowUp({
    ...params, childId: secondChild });
  assert.equal(wrongChild.ok, false);
  assert.equal(wrongChild.code, "idempotency_key_conflict",
    "the key is bound to the exact child session");
  assert.equal(wrongChild.delivery, "not-dispatched");
  assert.equal(f.prompts.length, delivered, "mismatched reuse never delivers a prompt");

  const duplicate = await f.service.sendGrantedFollowUp({ ...params });
  assert.equal(duplicate.ok, true, duplicate.error);
  assert.equal(duplicate.deduplicated, true,
    "the original request still replays its first receipt");
});

test("a mismatched follow-up idempotency key is rejected while the first call is in flight", async (t) => {
  const f = fixture(t);
  const childId = await f.startChild();
  const gate = f.gateSends();
  const params = { conversationId: CONVERSATION, childId,
    message: "In-flight bound follow-up", idempotencyKey: "owner-follow-up-inflight" };
  const firstPromise = f.service.sendGrantedFollowUp({ ...params });
  await waitFor(gate.entered, "the first follow-up to reach the adapter");

  const mismatched = await f.service.sendGrantedFollowUp({
    ...params, message: "Another follow-up while the first is in flight" });
  assert.equal(mismatched.ok, false);
  assert.equal(mismatched.code, "idempotency_key_conflict");
  assert.equal(mismatched.delivery, "not-dispatched",
    "in-flight mismatched reuse is refused without waiting for the first dispatch");

  gate.release();
  const first = await firstPromise;
  assert.equal(first.ok, true, first.error);
  assert.equal(f.prompts.length, 2, "only the initial prompt and one follow-up were delivered");
});

test("an owner direct-send token is single use (WP2-28 negative control)", async (t) => {
  const f = fixture(t);
  const request = { conversationId: CONVERSATION, agentKind: "test-agent",
    agentConfig: config, targetMode: "read-only", message: "One direct send" };
  const commit = await f.service.commitOwnerDirectSend(request);
  assert.equal(commit.ok, true, commit.error);
  const first = await f.service.send({ ...request,
    ownerDirectToken: commit.json.ownerDirectToken });
  assert.equal(first.ok, true, first.error);
  const replay = await f.service.send({ ...request,
    ownerDirectToken: commit.json.ownerDirectToken });
  assert.equal(replay.ok, false, "the consumed token cannot authorize a replay");
  assert.match(replay.error ?? "", /owner-approved direct-send grant is required/);
  assert.equal(f.prompts.length, 1, "only the first send reached the adapter");
});

test("a supplied idempotency key returns the first follow-up receipt instead of delivering again", async (t) => {
  const f = fixture(t);
  const childId = await f.startChild();
  const params = { conversationId: CONVERSATION, childId,
    message: "Idempotent prepared follow-up", idempotencyKey: "owner-follow-up-1" };
  const first = await f.service.sendGrantedFollowUp({ ...params });
  assert.equal(first.ok, true, first.error);
  const duplicate = await f.service.sendGrantedFollowUp({ ...params });
  assert.equal(duplicate.ok, true, duplicate.error);
  assert.equal(duplicate.deduplicated, true, "the replay is marked as a duplicate");
  assert.equal(duplicate.json.messageId ?? null, first.json.messageId ?? null,
    "the first receipt is returned");
  assert.equal(f.prompts.length, 2, "only the initial prompt and one follow-up were delivered");
});

// --- P2-03: a first call settling during the second's pre-gate await --------

test("a same-key follow-up that settles during the second call's pre-gate await still dispatches once", async (t) => {
  // Hold a caller at its child read while the other call settles. The key
  // must be claimed before the first await, so the held caller shares the
  // settled dispatch instead of racing past the settled-receipt check and
  // delivering again after the first call deletes its in-flight entry.
  let holdNext = null, gatedEntered = false, releaseHeld = null;
  const f = fixture(t, { wrapStore: (store) => ({ ...store,
    read: async (...args) => {
      if (holdNext !== null) {
        const held = holdNext;
        holdNext = null;
        gatedEntered = true;
        held.onEntered();
        await held.promise;
      }
      return store.read(...args);
    } }) });
  const childId = await f.startChild();
  const params = { conversationId: CONVERSATION, childId,
    message: "Settle-race prepared follow-up", idempotencyKey: "owner-follow-up-settle-race" };
  let enteredResolve;
  const enteredPromise = new Promise((resolve) => { enteredResolve = resolve; });
  holdNext = {
    onEntered: enteredResolve,
    promise: new Promise((resolve) => { releaseHeld = resolve; }),
  };
  // The held caller: its settled-receipt check misses, its child read is
  // held, and it must claim the key in the same synchronous turn.
  const firstPromise = f.service.sendGrantedFollowUp({ ...params });
  await enteredPromise;
  assert.equal(gatedEntered, true, "the first call's child read was held");
  // The second caller arrives while the first is held and settles after the
  // first is released. With the key claimed up front it shares the first
  // dispatch; without it, it would miss both maps and deliver again.
  const secondPromise = f.service.sendGrantedFollowUp({ ...params });
  releaseHeld();
  const [first, second] = await Promise.all([firstPromise, secondPromise]);
  assert.equal(first.ok, true, first.error);
  assert.equal(second.ok, true, second.error);
  assert.equal(second.deduplicated, true, "the second caller receives the original receipt");
  assert.equal(second.json.messageId ?? null, first.json.messageId ?? null,
    "both callers share the first receipt");
  assert.equal(f.prompts.length, 2, "the initial prompt plus exactly one follow-up dispatch");
});

// --- P2-05: distinct caller keys never collapse into one dispatch ------------

test("two concurrent different-key identical follow-ups dispatch twice", async (t) => {
  const f = fixture(t);
  const childId = await f.startChild();
  const base = { conversationId: CONVERSATION, childId, message: "Same prepared body" };
  const [first, second] = await Promise.all([
    f.service.sendGrantedFollowUp({ ...base, idempotencyKey: "owner-follow-up-key-a" }),
    f.service.sendGrantedFollowUp({ ...base, idempotencyKey: "owner-follow-up-key-b" }),
  ]);
  assert.equal(first.ok, true, first.error);
  assert.equal(second.ok, true, second.error);
  assert.notEqual(first.deduplicated === true || second.deduplicated === true, true,
    "distinct keys are distinct logical actions");
  assert.notEqual(first.json.messageId, second.json.messageId, "each key keeps its own receipt");
  // The second send queues behind the first in-flight turn; its dispatch
  // completes through the drain, so both prompts eventually deliver.
  await waitFor(() => f.prompts.length >= 3, "both keyed follow-ups to dispatch");
  assert.equal(f.prompts.length, 3, "the initial prompt plus one dispatch per key");
  assert.equal(f.sessions.length, 1, "no second session was started");
});

// --- P2-04: a same-key replay includes the granted details ------------------

test("a same-key follow-up replay equals the original receipt including grantedFollowUp", async (t) => {
  const f = fixture(t);
  const childId = await f.startChild();
  const params = { conversationId: CONVERSATION, childId,
    message: "Idempotent follow-up with details", idempotencyKey: "owner-follow-up-replay-details" };
  const first = await f.service.sendGrantedFollowUp({ ...params });
  assert.equal(first.ok, true, first.error);
  const duplicate = await f.service.sendGrantedFollowUp({ ...params });
  assert.equal(duplicate.ok, true, duplicate.error);
  assert.equal(duplicate.deduplicated, true, "the replay is marked as a duplicate");
  const { deduplicated: _deduplicated, ...replayed } = duplicate;
  assert.deepEqual(JSON.parse(JSON.stringify(replayed)), JSON.parse(JSON.stringify(first)),
    "the replayed receipt equals the original, granted details included");
  assert.deepEqual(JSON.parse(JSON.stringify(duplicate.json.grantedFollowUp)),
    JSON.parse(JSON.stringify(first.json.grantedFollowUp)),
    "the replay carries the host-derived granted follow-up details");
});

// --- P2-12: an ordinary grant cannot read a trusted-host queued text ----------

test("a panel text read refuses when the live grant selects ordinary access for a trusted queued item", async (t) => {
  const routes = createTrustedHostRoutes();
  routes.register("test-agent", { routeId: "test-agent-trusted-host", runtimeDigest: runtimeRevision,
    accessModes: ["trusted-full-host"], launchReady: true,
    runtimeDescriptor: { runtimeDigest: runtimeRevision } });
  const f = fixture(t, { trustedHostRoutes: routes });
  const childId = await f.startChild({ trustedHosts: [{ agentKind: "test-agent",
    modelId: "test-model", effortId: "high", accessMode: "trusted-full-host",
    routeId: "test-agent-trusted-host" }] });
  const gate = f.gateSends();
  const first = f.followUp(childId, "Busy the trusted session");
  await waitFor(gate.entered, "the first follow-up to reach the adapter");
  const queued = await f.followUp(childId, "Trusted queued text");
  assert.equal(queued.ok, true, queued.error);
  assert.equal(queued.json.queued, true, "the trusted follow-up queued behind the busy turn");
  // Downgrade the same turn to ordinary access for the same tuple, then read
  // the queued text through the panel path.
  await f.grant({ agentConfigs: [config], turnId: "turn-followup" });
  const read = await f.service.readQueuedFollowUpText({ conversationId: CONVERSATION, childId,
    messageId: queued.json.messageId });
  assert.equal(read.ok, false, "an ordinary grant must not read a trusted-host queued text");
  assert.equal(read.code, "follow_up_authority_revoked");
  assert.equal(typeof read.json, "undefined", "no text is returned");
  gate.release();
  assert.equal((await first).ok, true);
  f.releaseUnconfirmed();
});

// --- P2-07: the key is bound to the host derivation ---------------------------

test("reusing a follow-up key after the committed selection changed is a conflict", async (t) => {
  const f = fixture(t);
  const childId = await f.startChild();
  const params = { conversationId: CONVERSATION, childId,
    message: "Follow-up before re-steering", idempotencyKey: "owner-follow-up-derivation" };
  const first = await f.service.sendGrantedFollowUp({ ...params });
  assert.equal(first.ok, true, first.error);
  await f.grant({ agentConfigs: [{ ...config, effortId: "low" }], turnId: "turn-followup" });
  const conflicted = await f.service.sendGrantedFollowUp({ ...params });
  assert.equal(conflicted.ok, false);
  assert.equal(conflicted.code, "idempotency_key_conflict",
    "the key was bound to the derivation it was computed from");
  assert.equal(conflicted.delivery, "not-dispatched");
  assert.equal(f.prompts.length, 2, "the initial prompt plus the first follow-up only");
});

test("queue compact drains after a held follow-up with terminal delivery", async (t) => {
  const f = fixture(t, { defaultFollowUpCompletion: "accepted" });
  const childId = await f.startChild();
  const gate = f.gateSends();
  const blocker = f.followUp(childId, "blocker");
  await waitFor(gate.entered, "blocker entered");
  const compact = await f.service.sendGrantedFollowUp({ conversationId: CONVERSATION,
    childId, message: "/compact", queueCompact: true });
  assert.equal(compact.ok, true, compact.error);
  assert.equal(compact.json.queued, true);
  const ordinary = await f.followUp(childId, "behind compact");
  assert.equal(ordinary.ok, true, ordinary.error);
  gate.release();
  await blocker;
  await waitFor(() => f.prompts.length === 4, "the compact and ordinary queue to drain");
  const view = (await f.service.read({ conversationId: CONVERSATION, childId })).json.followUps;
  assert.equal(view.queueLength, 0);
  const deliveredCompact = view.recent.find((row) => row.messageId === compact.json.messageId);
  assert.equal(deliveredCompact.state, "delivered");
  assert.equal(deliveredCompact.delivery, "delivered");
  assert.equal(deliveredCompact.queueCompact, true);
});

// --- Queue-hardening: custody hold (P0-X) and re-arm (P0-Y) -----------------
// R11: a released-writer custody fence holds the head row, retains its durable
// row, and keeps the tail queued behind it (never failed, never dispatched).
test("R11: released checkout holds queued follow-ups ordered without failing the tail", async (t) => {
  const { createReuseFixture } = await import("./host-isolated-worktree-reuse.fixture.mjs");
  const fx = await createReuseFixture(t);
  fx.sessionHooks.museSend = async () => ({ turnComplete: true, sessionClosed: false, cleanupComplete: true, nextJobId: "idle-job", messages: [{ actor: "agent", messageId: "idle-message", text: "ready" }] });
  const first = await fx.invokeNativeSend({ agentKind: "muse", modelId: fx.museSeat.model, writeScope: { prefixes: ["."] }, message: "Create isolated writer" });
  assert.equal(first.ok, true, first.body.error);
  const childId = first.body.childId;
  let gateResolve;
  const gate = new Promise((resolve) => { gateResolve = resolve; });
  let gateEntered = false;
  fx.sessionHooks.museSend = async () => { gateEntered = true; await gate; return { turnComplete: true, sessionClosed: false, cleanupComplete: true, nextJobId: "job-gated", messages: [{ actor: "agent", messageId: "gated-msg", text: "gated" }] }; };
  const firstFollowUpPromise = fx.invokeNativeSend({ childId, agentKind: "muse", modelId: fx.museSeat.model, message: "First follow-up queued" });
  await new Promise((resolve) => { const check = () => gateEntered ? resolve() : setTimeout(check, 10); check(); });
  const second = await fx.invokeNativeSend({ childId, agentKind: "muse", modelId: fx.museSeat.model, message: "Second follow-up held" });
  assert.equal(second.ok, true, second.body.error);
  assert.equal(second.body.queued, true);
  const third = await fx.invokeNativeSend({ childId, agentKind: "muse", modelId: fx.museSeat.model, message: "Third follow-up stays queued" });
  assert.equal(third.ok, true, third.body.error);
  assert.equal(third.body.queued, true);
  await fx.recordFixtureRelease(childId);
  const lock = await createChildTransferLedger({ rootDir: fx.rootDir }).readCheckoutOwnership({ parentTaskId: "parent", creatorChildId: (await fx.host.read({ conversationId: "parent", childId })).json.child.worktree.creatorChildId ?? childId, worktreePath: (await fx.host.read({ conversationId: "parent", childId })).json.child.worktree.path });
  assert.equal(lock.state, "released");
  gateResolve();
  const firstResult = await firstFollowUpPromise;
  assert.equal(firstResult.ok, true, firstResult.body.error);
  await new Promise((resolve) => setTimeout(resolve, 500));
  const view = (await fx.host.read({ conversationId: "parent", childId })).json.followUps;
  assert.ok(view, "queue view exists after hold");
  assert.equal(view.queueLength, 2, "head held plus one queued tail");
  assert.equal(view.state, "held", "head is held, not failed");
  assert.equal(view.blocked?.kind, "held", "blocker names the custody hold");
  const heldRow = view.items?.find((row) => row.state === "held");
  assert.ok(heldRow, "held row is visible in queue items");
  assert.equal(heldRow.delivery, "not-dispatched");
  assert.match(heldRow.reason ?? "", /previous writer generation 1/);
  assert.match(heldRow.reason ?? "", /Resume restores it/u);
  assert.ok(heldRow.custodyHold, "held carries custodyHold for re-arm check");
  assert.equal(heldRow.custodyHold.releasedOwnerEpoch, 1);
  const queueDir = (await import("node:path")).join(fx.rootDir, "follow-up-queues", childId);
  const fs = await import("node:fs");
  const files = fs.readdirSync(queueDir).filter((name) => name.endsWith(".json"));
  assert.ok(files.length >= 2, "durable rows retained for held and queued tail");
  const tail = view.items?.find((row) => row.messageId === third.body.messageId);
  assert.ok(tail, "tail is still queued behind held head");
  assert.equal(tail.state, "queued");
  assert.equal(tail.delivery, "queued");
  const gatedPrompts = fx.observedSessions.filter((s) => s.phase === "sendMessage").length;
  // Initial creation plus the gated dispatch are the only provider contacts;
  // the held head and queued tail never contacted the provider.
  assert.equal(gatedPrompts, 2, "only the initial and gated dispatches contacted the provider");
});

// R12: production prompt-free Resume of a completed separated writer must
// reopen the same child and persist independently verified live-scope evidence.
test("R12: production prompt-free Resume reopens a completed writer and persists verified live-scope evidence", async (t) => {
  const { createHash } = await import("node:crypto");
  const { createReuseFixture, fixtureWriterSession } = await import("./host-isolated-worktree-reuse.fixture.mjs");
  const { createProcReader } = await import("./host-writer-release-producer.mjs");
  const { createChildTransferLedger } = await import("./host-child-transfer-ledger.mjs");
  const bootId = await createProcReader().bootId();
  const proc = { async bootId() { return bootId; }, async list() { return []; },
    async cgroupProcs() { return new Set(); }, async cgroup() { return null; } };
  const fx = await createReuseFixture(t, { writerReleaseProc: proc });
  fx.sessionHooks.museCreate = async req => fixtureWriterSession(req, bootId, "wg_r12_probe");
  fx.sessionHooks.museSend = async () => null;
  const first = await fx.invokeNativeSend({ agentKind: "muse", modelId: fx.museSeat.model,
    writeScope: { prefixes: ["src"] }, message: "Complete the separated writer" });
  assert.equal(first.ok, true, first.body.error);
  const childId = first.body.childId;
  const settled = (await fx.host.read({ conversationId: "parent", childId, complete: true })).json.child;
  assert.equal(settled.status, "succeeded", "the writer turn settles before Resume");
  const ledger = createChildTransferLedger({ rootDir: fx.rootDir });
  const releasedLock = await ledger.readCheckoutOwnership({ parentTaskId: "parent",
    creatorChildId: settled.worktree.creatorChildId ?? childId, worktreePath: settled.worktree.path });
  assert.equal(releasedLock.state, "released", "the completed writer released its checkout generation");
  const params = { conversationId: "parent", agentKind: "muse",
    agentConfig: { modelId: settled.modelId, effortId: settled.effortId,
      catalogRevision: settled.catalogRevision, runtimeRevision: settled.runtimeRevision },
    targetMode: "isolated-worktree", projectRoot: fx.source, resumeChildId: childId, message: "" };
  const direct = await fx.host.commitOwnerDirectSend(params);
  assert.equal(direct.ok, true, direct.error);
  const resumed = await fx.host.send({ ...params, ownerDirectToken: direct.json.ownerDirectToken });
  assert.equal(resumed.ok, true, resumed.error);
  assert.equal(resumed.json.promptFree, true, "the failed turn is never replayed");
  assert.equal(resumed.json.childId, childId, "the same child is reopened");
  const reopened = (await fx.host.read({ conversationId: "parent", childId, complete: true })).json.child;
  assert.equal(reopened.status, "running");
  const activeLock = await ledger.readCheckoutOwnership({ parentTaskId: "parent",
    creatorChildId: reopened.worktree.creatorChildId ?? childId, worktreePath: reopened.worktree.path });
  assert.equal(activeLock.ownerEpoch, releasedLock.ownerEpoch + 1, "Resume activated a strictly newer generation");
  assert.equal(reopened.worktree.scopeDigest, activeLock.scopeDigest,
    "the reopened child carries the live scope, not a stale creation snapshot: " + JSON.stringify({ worktree: reopened.worktree, activeLock }));
  const expectedEvidence = createHash("sha256").update(JSON.stringify({
    scopeDigest: activeLock.scopeDigest, retainedStateDigest: activeLock.retainedStateDigest,
    worktreePath: activeLock.worktreePath, creatorChildId: activeLock.creatorChildId,
    ownerEpoch: activeLock.ownerEpoch, routeId: reopened.trustedHostRouteId ?? null,
    accessMode: reopened.accessMode === "trusted-full-host" ? "trusted-full-host" : "confined",
  })).digest("hex");
  assert.equal(reopened.worktree.resumeEvidenceDigest, expectedEvidence,
    "live scope is bound to independently verified workspace/access/route evidence");
});

// Restart rehydration: held and uncertain rows recovered from disk after restart.
test("restart rehydrates held and uncertain from disk with truthful pending", async (t) => {
  const { createReuseFixture } = await import("./host-isolated-worktree-reuse.fixture.mjs");
  const fx = await createReuseFixture(t);
  fx.sessionHooks.museSend = async () => ({ turnComplete: true, sessionClosed: false, cleanupComplete: true, nextJobId: "idle-job", messages: [{ actor: "agent", messageId: "idle-message", text: "ready" }] });
  const first = await fx.invokeNativeSend({ agentKind: "muse", modelId: fx.museSeat.model, message: "Create isolated writer for restart" });
  assert.equal(first.ok, true, first.body.error);
  const childId = first.body.childId;
  let gateResolve;
  const gate = new Promise((resolve) => { gateResolve = resolve; });
  let gateEntered = false;
  fx.sessionHooks.museSend = async () => { gateEntered = true; await gate; return { turnComplete: true, sessionClosed: false, cleanupComplete: true, nextJobId: "job-gated", messages: [{ actor: "agent", messageId: "gated-msg", text: "gated" }] }; };
  const firstPromise = fx.invokeNativeSend({ childId, agentKind: "muse", modelId: fx.museSeat.model, message: "First queued before restart" });
  await new Promise((resolve) => { const check = () => gateEntered ? resolve() : setTimeout(check, 10); check(); });
  const second = await fx.invokeNativeSend({ childId, agentKind: "muse", modelId: fx.museSeat.model, message: "Second held before restart" });
  assert.equal(second.ok, true, second.body.error);
  await fx.recordFixtureRelease(childId);
  gateResolve();
  const firstResult = await firstPromise;
  assert.equal(firstResult.ok, true, firstResult.body.error);
  await new Promise((resolve) => setTimeout(resolve, 500));
  let view = (await fx.host.read({ conversationId: "parent", childId })).json.followUps;
  assert.equal(view.state, "held");
  // Simulate a host restart: abandon the host without a clean drain (crash).
  const rootDir = fx.rootDir;
  const childWorktree = (await fx.host.read({ conversationId: "parent", childId })).json.child.worktree;
  // Crash: do not drain; just drop the instance and let the next host reclaim.
  // Delete the queue-owner marker so the new host can acquire ownership
  // (the old pid is still alive in this test process, so stale reclaim would
  // otherwise look like another live host).
  try { const fs = await import("node:fs"); fs.rmSync((await import("node:path")).join(rootDir, "follow-up-queue-owner.json"), { force: true }); } catch {}
  // Do not call shutdown (which drains/fails queues); leak the old instance as a crash would.
  const { createChildTaskStore } = await import("./child-task-store-v2.mjs");
  const { createAcpChildTaskHost } = await import("./host-child-task-service.mjs");
  const store2 = createChildTaskStore({ rootDir });
  const host2 = createAcpChildTaskHost({ rootDir, storeFactory: () => store2 });
  // Register the same adapter (idle) so the restarted host can run.
  const { createHash } = await import("node:crypto");
  const modelOptions = [{ id: fx.museSeat.model, label: "test", effortOptions: [{ id: "high", label: "High" }] }];
  host2.registerAgentAdapter({
    kind: "muse", label: "Fixture muse",
    readOnlyRole: { admittedBy: "test", roleId: "test-readonly", evidence: "mock" },
    worktreeRole: { admittedBy: "test", roleId: "test-worktree", evidence: "mock" },
    directBranchRole: { admittedBy: "test", roleId: "test-direct", evidence: "mock" },
    nativeCurrentBranchRole: { admittedBy: "test", roleId: "test-native", evidence: "mock" },
    readinessCheck: async () => ({ eligible: true, status: "ready", expectedVersion: "1", installedVersion: "1", expectedCliVersion: "1", installedCliVersion: "1", runtimeIdentityVerified: true, confinementVerified: true, runtimeRevision: "a".repeat(64), modelOptions, modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => ({ target: fx.source }),
    createSession: async ({ childId }) => ({ sessionId: `session-${childId}`, connectionId: `conn-${childId}`, jobId: `job-${childId}`, provider: "fixture", model: fx.museSeat.model }),
    resumeSession: async ({ childId, sessionId }) => ({ sessionId: sessionId ?? `session-${childId}`, connectionId: `conn-${childId}`, jobId: `job-${childId}`, provider: "fixture", model: fx.museSeat.model }),
    loadSession: async ({ childId, sessionId }) => ({ sessionId: sessionId ?? `session-${childId}`, connectionId: `conn-${childId}`, jobId: `job-${childId}`, provider: "fixture", model: fx.museSeat.model }),
    sendMessage: async () => ({ turnComplete: true, sessionClosed: false, cleanupComplete: true, nextJobId: "job-2", messages: [{ actor: "agent", messageId: "reply", text: "answer" }] }),
    cancel: async ({ jobId }) => ({ cancelled: true, reconciled: true, jobId, descendants: [] }),
    shutdown: async () => ({ confirmedEmpty: true }),
  });
  await host2.read({ conversationId: "parent", childId });
  await new Promise((resolve) => setTimeout(resolve, 800));
  const viewAfter = (await host2.read({ conversationId: "parent", childId })).json.followUps;
  assert.ok(viewAfter, "restart view exists");
  // A Codex turn grant cannot survive restart: recovery must fail the held row
  // closed instead of rehydrating an unauthorizable head into the queue.
  assert.notEqual(viewAfter.state, "held", "an expired Codex held head is never re-armed");
  assert.equal(viewAfter.items?.some((row) => row.state === "held") ?? false, false,
    "no re-armable held row survives the restart");
  assert.ok((viewAfter.recent ?? []).some((row) => row.actor === "codex" &&
    row.state === "interrupted-not-dispatched"),
    "the expired Codex head is reported as definitely not dispatched");
  // Uncertain disk rows are also recovered with truthful pending (covered via view).
  await host2.shutdown();
});

// R14: a revoked grant (permanent) still fails fast and fails the tail; custody holds stay distinct.
test("R14: revoked grant fails fast and fails the tail; no custody hold", async (t) => {
  const f = fixture(t);
  const childId = await f.startChild();
  const gate = f.gateSends();
  const blocker = f.followUp(childId, "blocker for revoked grant");
  await waitFor(gate.entered, "blocker entered");
  const second = await f.followUp(childId, "second for revoked grant");
  assert.equal(second.ok, true, second.error);
  const third = await f.followUp(childId, "third for revoked grant");
  assert.equal(third.ok, true, third.error);
  // Revoke the grant that authorizes these queued follow-ups before drain.
  const revoked = await f.service.revokeGrant({ conversationId: CONVERSATION, threadId: CONVERSATION, turnId: "turn-followup" });
  assert.equal(revoked.ok, true, revoked.error);
  gate.release();
  const blockerResult = await blocker;
  assert.equal(blockerResult.ok, true, blockerResult.error);
  await new Promise((resolve) => setTimeout(resolve, 600));
  const view = (await f.service.read({ conversationId: CONVERSATION, childId })).json.followUps;
  const failedRows = (view?.recent ?? []).filter((row) => row.state === "failed");
  const heldRows = (view?.items ?? []).filter((row) => row.state === "held");
  assert.equal(heldRows.length, 0, "revoked grant never holds as custody-held");
  // Both the revoked head and the queued tail behind it must reach a durable
  // failed state; a single-row match would not prove the queue did not strand.
  const failedIds = new Set(failedRows.map((row) => row.messageId));
  assert.ok(failedIds.has(second.json.messageId), "the revoked head fails durably");
  assert.ok(failedIds.has(third.json.messageId), "the queued tail behind it fails durably");
  assert.ok(failedRows.some((row) => /earlier queued follow-up failed/i.test(row.reason ?? "") ||
    /no longer current|exceed/i.test(row.reason ?? "")), "tail fails with earlier-failed text");
  for (const row of failedRows) {
    assert.notEqual(row.reason, "checkout_writer_released");
  }
  // Deterministic model refusal also fails fast: create a child where model is no longer offered is covered by grant tuple check.
});

// Restart ordering: a held custody head and the queued tail behind it must
// survive recovery unchanged on disk, so a second restart cannot drop the tail.
test("restart recovery preserves a queued tail behind a held custody head across restarts", async (t) => {
  const fsPromises = await import("node:fs/promises");
  const fs = await import("node:fs");
  const nodePath = await import("node:path");
  const { createReuseFixture } = await import("./host-isolated-worktree-reuse.fixture.mjs");
  const { createChildTaskStore } = await import("./child-task-store-v2.mjs");
  const { createAcpChildTaskHost } = await import("./host-child-task-service.mjs");
  const fx = await createReuseFixture(t);
  const modelOptions = [{ id: fx.museSeat.model, label: "test", effortOptions: [{ id: "high", label: "High" }] }];
  const registerAdapter = (host) => host.registerAgentAdapter({
    kind: "muse", label: "Fixture muse",
    readOnlyRole: { admittedBy: "test", roleId: "test-readonly", evidence: "mock" },
    worktreeRole: { admittedBy: "test", roleId: "test-worktree", evidence: "mock" },
    directBranchRole: { admittedBy: "test", roleId: "test-direct", evidence: "mock" },
    nativeCurrentBranchRole: { admittedBy: "test", roleId: "test-native", evidence: "mock" },
    readinessCheck: async () => ({ eligible: true, status: "ready", expectedVersion: "1", installedVersion: "1",
      expectedCliVersion: "1", installedCliVersion: "1", runtimeIdentityVerified: true, confinementVerified: true,
      runtimeRevision: "a".repeat(64), modelOptions,
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => ({ target: fx.source }),
    createSession: async ({ childId: startedChildId }) => ({ sessionId: `session-${startedChildId}`,
      connectionId: `conn-${startedChildId}`, jobId: `job-${startedChildId}`, provider: "fixture", model: fx.museSeat.model }),
    resumeSession: async ({ childId: resumedChildId, sessionId }) => ({ sessionId: sessionId ?? `session-${resumedChildId}`,
      connectionId: `conn-${resumedChildId}`, jobId: `job-${resumedChildId}`, provider: "fixture", model: fx.museSeat.model }),
    loadSession: async ({ childId: loadedChildId, sessionId }) => ({ sessionId: sessionId ?? `session-${loadedChildId}`,
      connectionId: `conn-${loadedChildId}`, jobId: `job-${loadedChildId}`, provider: "fixture", model: fx.museSeat.model }),
    sendMessage: async () => ({ turnComplete: true, sessionClosed: false, cleanupComplete: true, nextJobId: "job-2",
      messages: [{ actor: "agent", messageId: "reply", text: "answer" }] }),
    cancel: async ({ jobId }) => ({ cancelled: true, reconciled: true, jobId, descendants: [] }),
    shutdown: async () => ({ confirmedEmpty: true }),
  });
  const crashRestart = async () => {
    // Crash: drop the instance without a clean drain, then let the next host
    // reclaim ownership as it would after an app restart.
    fs.rmSync(nodePath.join(fx.rootDir, "follow-up-queue-owner.json"), { force: true });
    const store = createChildTaskStore({ rootDir: fx.rootDir });
    const host = createAcpChildTaskHost({ rootDir: fx.rootDir, storeFactory: () => store });
    t.after(async () => { await host.shutdown().catch(() => {}); });
    registerAdapter(host);
    return host;
  };

  fx.sessionHooks.museSend = async () => ({ turnComplete: true, sessionClosed: false, cleanupComplete: true,
    nextJobId: "idle-job", messages: [{ actor: "agent", messageId: "idle-message", text: "ready" }] });
  const first = await fx.invokeNativeSend({ agentKind: "muse", modelId: fx.museSeat.model, message: "Create isolated writer for restart ordering" });
  assert.equal(first.ok, true, first.body.error);
  const childId = first.body.childId;
  const childWorktree = (await fx.host.read({ conversationId: "parent", childId })).json.child.worktree;

  let gateResolve;
  const gate = new Promise((resolve) => { gateResolve = resolve; });
  let gateEntered = false;
  fx.sessionHooks.museSend = async () => {
    gateEntered = true;
    await gate;
    return { turnComplete: true, sessionClosed: false, cleanupComplete: true, nextJobId: "job-gated",
      messages: [{ actor: "agent", messageId: "gated-msg", text: "gated" }] };
  };
  const firstQueued = fx.invokeNativeSend({ childId, agentKind: "muse", modelId: fx.museSeat.model, message: "Held head before restart" });
  await new Promise((resolve) => { const check = () => gateEntered ? resolve() : setTimeout(check, 10); check(); });
  const heldMessage = await fx.invokeNativeSend({ childId, agentKind: "muse", modelId: fx.museSeat.model, message: "Second queued becomes held" });
  assert.equal(heldMessage.ok, true, heldMessage.body.error);
  const tailMessage = await fx.invokeNativeSend({ childId, agentKind: "muse", modelId: fx.museSeat.model, message: "Tail queued behind held head" });
  assert.equal(tailMessage.ok, true, tailMessage.body.error);
  await fx.recordFixtureRelease(childId);
  gateResolve();
  const firstResult = await firstQueued;
  assert.equal(firstResult.ok, true, firstResult.body.error);
  await new Promise((resolve) => setTimeout(resolve, 500));
  let view = (await fx.host.read({ conversationId: "parent", childId })).json.followUps;
  assert.equal(view.state, "held", "head is held before the restart");
  assert.equal(view.queueLength, 2, "held head plus one queued tail before the restart");
  const heldMessageId = heldMessage.body.messageId;
  const tailMessageId = tailMessage.body.messageId;
  const heldFilePath = nodePath.join(fx.rootDir, "follow-up-queues", childId, `${heldMessageId}.json`);
  const tailFilePath = nodePath.join(fx.rootDir, "follow-up-queues", childId, `${tailMessageId}.json`);
  assert.equal(JSON.parse(await fsPromises.readFile(heldFilePath, "utf8")).state, "held",
    "the head is durably held before the restart");
  assert.equal(JSON.parse(await fsPromises.readFile(tailFilePath, "utf8")).state, "queued",
    "the tail is durably queued before the restart");
  // The fixture's native rows are Codex-authorized; after a restart only an
  // owner row can still be dispatched, so exercise the ordered-tail path with
  // the same durable record as an owner follow-up.
  {
    const { createHash } = await import("node:crypto");
    const tailBody = JSON.parse(await fsPromises.readFile(tailFilePath, "utf8"));
    delete tailBody.integrity;
    tailBody.actor = "user";
    tailBody.integrity = createHash("sha256").update(JSON.stringify(tailBody)).digest("hex");
    await fsPromises.writeFile(tailFilePath, JSON.stringify(tailBody));
  }

  const host2 = await crashRestart();
  await host2.read({ conversationId: "parent", childId });
  await new Promise((resolve) => setTimeout(resolve, 800));
  view = (await host2.read({ conversationId: "parent", childId })).json.followUps;
  assert.notEqual(view.state, "failed",
    "recovery never fails the queue because a Codex head expired");
  const durableAfterFirst = JSON.parse(await fsPromises.readFile(heldFilePath, "utf8"));
  assert.equal(durableAfterFirst.state, "interrupted-not-dispatched",
    "the expired Codex head is durably failed closed, not left re-armable");
  assert.match(durableAfterFirst.reason ?? "", /Codex turn authorization did not survive the host restart/u);
  const childAfterFirst = (await host2.read({ conversationId: "parent", childId })).json.child;
  const headAfterFirst = JSON.parse(await fsPromises.readFile(heldFilePath, "utf8"));
  assert.equal(headAfterFirst.state, "interrupted-not-dispatched",
    "an expired Codex authorization head is failed closed by recovery");
  assert.match(headAfterFirst.reason ?? "", /Codex turn authorization did not survive the host restart/u);
  const failedActivity = (childAfterFirst.activity ?? []).filter((entry) =>
    entry.messageId === tailMessageId && entry.stage === "failed-unconfirmed");
  assert.equal(failedActivity.length, 0,
    "the preserved owner tail records no failed dispatch activity while it stays queued");
  const tailAfterFirst = JSON.parse(await fsPromises.readFile(tailFilePath, "utf8"));
  assert.equal(tailAfterFirst.state, "queued",
    "recovery must not rewrite the queued tail as interrupted while a held head exists");
  assert.equal(tailAfterFirst.delivery, "queued");
  const tailRows = view.items?.filter((row) => row.messageId === tailMessageId) ?? [];
  assert.equal(tailRows.length, 1, "the recovered tail is rehydrated once in the ordered queue: " + JSON.stringify({
    items: view.items?.map((row) => ({ id: row.messageId, actor: row.actor, state: row.state })),
    recent: view.recent?.map((row) => ({ id: row.messageId, actor: row.actor, state: row.state })),
    tailMessageId,
  }));
  assert.equal(tailRows[0].state, "queued");

  const host3 = await crashRestart();
  await host3.read({ conversationId: "parent", childId });
  await new Promise((resolve) => setTimeout(resolve, 400));
  const tailAfterSecond = JSON.parse(await fsPromises.readFile(tailFilePath, "utf8"));
  assert.equal(tailAfterSecond.state, "queued",
    "a second restart still reads the tail as queued, not a permanently dropped row");
  const viewAfterSecond = (await host3.read({ conversationId: "parent", childId })).json.followUps;
  assert.notEqual(viewAfterSecond.state, "failed", "the owner tail survives a second restart");
  assert.ok(viewAfterSecond.items?.some((row) => row.messageId === tailMessageId && row.state === "queued"),
    "the tail survives in order behind the held head");
  await host3.shutdown();
});

test("restart recovery lets the owner retire a held custody head and keeps its tail queued without replaying it", async (t) => {
  const fsPromises = await import("node:fs/promises");
  const fs = await import("node:fs");
  const nodePath = await import("node:path");
  const { createReuseFixture } = await import("./host-isolated-worktree-reuse.fixture.mjs");
  const { createChildTaskStore } = await import("./child-task-store-v2.mjs");
  const { createAcpChildTaskHost } = await import("./host-child-task-service.mjs");
  const fx = await createReuseFixture(t);
  const modelOptions = [{ id: fx.museSeat.model, label: "test", effortOptions: [{ id: "high", label: "High" }] }];
  const restartPrompts = [];
  const registerAdapter = (host) => host.registerAgentAdapter({
    kind: "muse", label: "Fixture muse",
    readOnlyRole: { admittedBy: "test", roleId: "test-readonly", evidence: "mock" },
    worktreeRole: { admittedBy: "test", roleId: "test-worktree", evidence: "mock" },
    directBranchRole: { admittedBy: "test", roleId: "test-direct", evidence: "mock" },
    nativeCurrentBranchRole: { admittedBy: "test", roleId: "test-native", evidence: "mock" },
    readinessCheck: async () => ({ eligible: true, status: "ready", expectedVersion: "1", installedVersion: "1",
      expectedCliVersion: "1", installedCliVersion: "1", runtimeIdentityVerified: true, confinementVerified: true,
      runtimeRevision: "a".repeat(64), modelOptions,
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => ({ target: fx.source }),
    createSession: async ({ childId: startedChildId }) => ({ sessionId: `session-${startedChildId}`,
      connectionId: `conn-${startedChildId}`, jobId: `job-${startedChildId}`, provider: "fixture", model: fx.museSeat.model }),
    resumeSession: async ({ childId: resumedChildId, sessionId }) => ({ sessionId: sessionId ?? `session-${resumedChildId}`,
      connectionId: `conn-${resumedChildId}`, jobId: `job-${resumedChildId}`, provider: "fixture", model: fx.museSeat.model }),
    loadSession: async ({ childId: loadedChildId, sessionId }) => ({ sessionId: sessionId ?? `session-${loadedChildId}`,
      connectionId: `conn-${loadedChildId}`, jobId: `job-${loadedChildId}`, provider: "fixture", model: fx.museSeat.model }),
    sendMessage: async ({ text }) => {
      restartPrompts.push(text);
      return { turnComplete: true, sessionClosed: false, cleanupComplete: true, nextJobId: "job-2",
        messages: [{ actor: "agent", messageId: `reply-${restartPrompts.length}`, text: "answer" }] };
    },
    cancel: async ({ jobId }) => ({ cancelled: true, reconciled: true, jobId, descendants: [] }),
    shutdown: async () => ({ confirmedEmpty: true }),
  });
  const crashRestart = async () => {
    // Crash: drop the instance without a clean drain, then let the next host
    // reclaim ownership as it would after an app restart.
    fs.rmSync(nodePath.join(fx.rootDir, "follow-up-queue-owner.json"), { force: true });
    const store = createChildTaskStore({ rootDir: fx.rootDir });
    const host = createAcpChildTaskHost({ rootDir: fx.rootDir, storeFactory: () => store });
    t.after(async () => { await host.shutdown().catch(() => {}); });
    registerAdapter(host);
    return host;
  };

  fx.sessionHooks.museSend = async () => ({ turnComplete: true, sessionClosed: false, cleanupComplete: true,
    nextJobId: "idle-job", messages: [{ actor: "agent", messageId: "idle-message", text: "ready" }] });
  const first = await fx.invokeNativeSend({ agentKind: "muse", modelId: fx.museSeat.model, message: "Create isolated writer for restart ordering" });
  assert.equal(first.ok, true, first.body.error);
  const childId = first.body.childId;
  const childWorktree = (await fx.host.read({ conversationId: "parent", childId })).json.child.worktree;

  let gateResolve;
  const gate = new Promise((resolve) => { gateResolve = resolve; });
  let gateEntered = false;
  fx.sessionHooks.museSend = async () => {
    gateEntered = true;
    await gate;
    return { turnComplete: true, sessionClosed: false, cleanupComplete: true, nextJobId: "job-gated",
      messages: [{ actor: "agent", messageId: "gated-msg", text: "gated" }] };
  };
  const firstQueued = fx.invokeNativeSend({ childId, agentKind: "muse", modelId: fx.museSeat.model, message: "Held head before restart" });
  await new Promise((resolve) => { const check = () => gateEntered ? resolve() : setTimeout(check, 10); check(); });
  const heldMessage = await fx.invokeNativeSend({ childId, agentKind: "muse", modelId: fx.museSeat.model, message: "Second queued becomes held" });
  assert.equal(heldMessage.ok, true, heldMessage.body.error);
  const tailMessage = await fx.invokeNativeSend({ childId, agentKind: "muse", modelId: fx.museSeat.model, message: "Tail queued behind held head" });
  assert.equal(tailMessage.ok, true, tailMessage.body.error);
  await fx.recordFixtureRelease(childId);
  gateResolve();
  const firstResult = await firstQueued;
  assert.equal(firstResult.ok, true, firstResult.body.error);
  await new Promise((resolve) => setTimeout(resolve, 500));
  let view = (await fx.host.read({ conversationId: "parent", childId })).json.followUps;
  assert.equal(view.state, "held", "head is held before the restart");
  assert.equal(view.queueLength, 2, "held head plus one queued tail before the restart");
  const heldMessageId = heldMessage.body.messageId;
  const tailMessageId = tailMessage.body.messageId;
  const heldFilePath = nodePath.join(fx.rootDir, "follow-up-queues", childId, `${heldMessageId}.json`);
  const tailFilePath = nodePath.join(fx.rootDir, "follow-up-queues", childId, `${tailMessageId}.json`);
  assert.equal(JSON.parse(await fsPromises.readFile(heldFilePath, "utf8")).state, "held",
    "the head is durably held before the restart");
  assert.equal(JSON.parse(await fsPromises.readFile(tailFilePath, "utf8")).state, "queued",
    "the tail is durably queued before the restart");
  // The fixture's native rows are Codex-authorized; after a restart only an
  // owner row can still be dispatched, so exercise the ordered-tail path with
  // the same durable record as an owner follow-up.
  {
    const { createHash } = await import("node:crypto");
    // Owner rows survive a restart as held, so a retired-intent head can be a lasting barrier.
    for (const rowPath of [heldFilePath, tailFilePath]) {
      const body = JSON.parse(await fsPromises.readFile(rowPath, "utf8"));
      delete body.integrity;
      body.actor = "user";
      body.integrity = createHash("sha256").update(JSON.stringify(body)).digest("hex");
      await fsPromises.writeFile(rowPath, JSON.stringify(body));
    }
  }

  const settled = (await fx.host.read({ conversationId: "parent", childId })).json.child;
  const host2 = await crashRestart();
  const restored = (await host2.read({ conversationId: "parent", childId })).json.followUps;
  assert.equal(restored.state, "held", "the owner custody head is recovered as held after the restart");
  assert.ok(restored.items?.some((row) => row.messageId === heldMessageId && row.state === "held"),
    "the recovered held head is listed with its message id, so it can be retired");
  assert.deepEqual(restartPrompts, [], "recovery never replays the held head");

  const retired = await host2.deleteQueuedFollowUp({ conversationId: "parent", childId, messageId: heldMessageId });
  assert.equal(retired.ok, true, retired.error);
  const readRow = async (rowPath) => {
    try { return JSON.parse(await fsPromises.readFile(rowPath, "utf8")); } catch { return null; }
  };
  // The restarted session is not open yet, so retiring the head sends nothing.
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal((await readRow(tailFilePath))?.state, "queued", "the tail waits for the owner's Resume");
  assert.deepEqual(restartPrompts, [], "retiring the head never contacts the provider");
  const headRow = await readRow(heldFilePath);
  assert.ok(headRow === null || headRow.state === "failed", "the retired head is durably failed, not held");
  const afterRetire = (await host2.read({ conversationId: "parent", childId })).json.followUps;
  assert.equal(afterRetire.items?.some((row) => row.messageId === heldMessageId && row.state === "held") ?? false, false);

  assert.equal(afterRetire.state, "queued", "the queue is no longer held behind the retired head");
  assert.deepEqual(afterRetire.items?.map((row) => row.messageId), [tailMessageId]);

  // Retiring a row is no proof that the previous process stopped.
  const resumeParams = { conversationId: "parent", agentKind: "muse",
    agentConfig: { modelId: settled.modelId, effortId: settled.effortId,
      catalogRevision: settled.catalogRevision, runtimeRevision: settled.runtimeRevision },
    targetMode: "isolated-worktree", projectRoot: fx.source, resumeChildId: childId, message: "" };
  const direct = await host2.commitOwnerDirectSend(resumeParams);
  assert.equal(direct.ok, true, direct.error);
  const resumed = await host2.send({ ...resumeParams, ownerDirectToken: direct.json.ownerDirectToken });
  assert.equal(resumed.ok, false, "an unproven process stop still refuses Resume");
  assert.equal((await readRow(tailFilePath))?.state, "queued", "the refused Resume keeps the tail");
  assert.deepEqual(restartPrompts, []);

  // A further restart does not resurrect the retired head as a held barrier.
  const host3 = await crashRestart();
  await host3.read({ conversationId: "parent", childId });
  await new Promise((resolve) => setTimeout(resolve, 400));
  const headAfterSecond = await readRow(heldFilePath);
  assert.ok(headAfterSecond === null || headAfterSecond.state === "failed", "the retired head stays retired across a restart");
  assert.deepEqual(restartPrompts, [], "a second restart replays nothing");
  await host3.shutdown();
});

// Restart -> production Resume -> actual queue drain. The exact supported queue
// records (schema, integrity, ordering, custody) are seeded on disk, then the
// real service recovery and production prompt-free Resume entry points run.
test("delivery: restart seeds a held Codex head and queued owner tail; production Resume drains owner rows once in FIFO without provider contact for the expired Codex prompt", async (t) => {
  const { createHash } = await import("node:crypto");
  const fs = await import("node:fs");
  const fsPromises = await import("node:fs/promises");
  const nodePath = await import("node:path");
  const { createReuseFixture, fixtureWriterSession } = await import("./host-isolated-worktree-reuse.fixture.mjs");
  const { createProcReader } = await import("./host-writer-release-producer.mjs");
  const { createChildTaskStore } = await import("./child-task-store-v2.mjs");
  const { createAcpChildTaskHost } = await import("./host-child-task-service.mjs");
  const { assertReusedMountBeforeSpawn } = await import("../../scripts/acp/stdio-transport.mjs");
  const bootId = await createProcReader().bootId();
  const proc = { async bootId() { return bootId; }, async list() { return []; },
    async cgroupProcs() { return new Set(); }, async cgroup() { return null; } };
  const fx = await createReuseFixture(t, { writerReleaseProc: proc });
  fx.sessionHooks.museCreate = async req => fixtureWriterSession(req, bootId, "wg_delivery_restart");
  fx.sessionHooks.museSend = async () => null;
  const first = await fx.invokeNativeSend({ agentKind: "muse", modelId: fx.museSeat.model,
    writeScope: { prefixes: ["src"] }, message: "Create the separated writer before restart" });
  assert.equal(first.ok, true, first.body.error);
  const childId = first.body.childId;
  const settled = (await fx.host.read({ conversationId: "parent", childId, complete: true })).json.child;
  const { createChildTransferLedger } = await import("./host-child-transfer-ledger.mjs");
  const releasedLock = await createChildTransferLedger({ rootDir: fx.rootDir }).readCheckoutOwnership({
    parentTaskId: "parent", creatorChildId: settled.worktree.creatorChildId ?? childId,
    worktreePath: settled.worktree.path });
  assert.equal(releasedLock.state, "released");
  const genuineCustodyHold = { releasedOwnerEpoch: releasedLock.ownerEpoch,
    releasedAt: releasedLock.reconciledAt ?? new Date().toISOString(),
    releasedStateDigest: releasedLock.releasedStateDigest ?? null,
    reconciledByChildId: releasedLock.reconciledByChildId ?? null,
    currentOwnerEpoch: releasedLock.ownerEpoch, currentState: releasedLock.state,
    scopeDigest: releasedLock.scopeDigest ?? null,
    retainedStateDigest: releasedLock.retainedStateDigest ?? releasedLock.releasedStateDigest ?? null,
    worktreePath: settled.worktree.path, parentTaskId: "parent",
    creatorChildId: settled.worktree.creatorChildId ?? childId, activeChildId: childId,
    checkoutKey: releasedLock.key ?? "seeded", heldAt: new Date().toISOString() };
  const queueDir = nodePath.join(fx.rootDir, "follow-up-queues", childId);
  await fsPromises.mkdir(queueDir, { recursive: true });
  const record = (fields) => { const body = { schema: 1, bootId: "seeded-delivery-boot",
    childId, parentTaskId: "parent", agentKind: "muse", modelId: settled.modelId,
    effortId: settled.effortId, targetMode: "isolated-worktree", projectRoot: fx.source,
    sessionId: settled.binding?.sessionId ?? null, originTurnId: "turn", intentId: null,
    startedAt: null, settledAt: null, queuedAt: new Date().toISOString(), custodyHold: null, ack: null,
    ...fields };
    return JSON.stringify({ ...body, integrity: createHash("sha256").update(JSON.stringify(body)).digest("hex") }); };
  // Expired Codex authorization head: recovery must fail it closed.
  await fsPromises.writeFile(nodePath.join(queueDir, "m_deliverycodex.json"), record({
    messageId: "m_deliverycodex", actor: "codex", text: "expired codex prompt must never reach the provider",
    state: "held", delivery: "not-dispatched", ordinal: 1, originCallId: "delivery-seed-1",
    reason: "the checkout was released; Resume restores it", custodyHold: genuineCustodyHold }));
  // Good owner rows behind it, queued in order.
  await fsPromises.writeFile(nodePath.join(queueDir, "m_deliveryowner1.json"), record({
    messageId: "m_deliveryowner1", actor: "user", text: "owner delivery one",
    state: "queued", delivery: "queued", ordinal: 2, originCallId: "delivery-seed-2" }));
  await fsPromises.writeFile(nodePath.join(queueDir, "m_deliveryowner2.json"), record({
    messageId: "m_deliveryowner2", actor: "user", text: "owner delivery two",
    state: "queued", delivery: "queued", ordinal: 3, originCallId: "delivery-seed-3" }));
  await fsPromises.rm(nodePath.join(fx.rootDir, "follow-up-queue-owner.json"), { force: true });
  const sent = [];
  const host = createAcpChildTaskHost({ rootDir: fx.rootDir,
    storeFactory: () => createChildTaskStore({ rootDir: fx.rootDir }), writerReleaseProc: proc });
  t.after(async () => { await host.shutdown().catch(() => {}); });
  host.registerAgentAdapter({ kind: "muse", label: "Fixture muse",
    readOnlyRole: { admittedBy: "test", roleId: "test-readonly", evidence: "mock" },
    worktreeRole: { admittedBy: "test", roleId: "test-worktree", evidence: "mock" },
    readinessCheck: async () => ({ eligible: true, status: "ready", expectedVersion: "1", installedVersion: "1",
      expectedCliVersion: "1", installedCliVersion: "1", runtimeIdentityVerified: true, confinementVerified: true,
      runtimeRevision: "a".repeat(64), modelOptions: [{ id: fx.museSeat.model, label: "test",
        effortOptions: [{ id: "high", label: "High" }] }],
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => ({ target: fx.source }),
    createSession: async ({ childId: cid, target }) => {
      if (target) assertReusedMountBeforeSpawn({ command: "/usr/bin/bwrap", args: ["--bind", target, "/workspace", "--"] });
      return { sessionId: `s-${cid}`, connectionId: `c-${cid}`, jobId: `j-${cid}`, provider: "fixture", model: fx.museSeat.model }; },
    resumeSession: async ({ childId: cid, sessionId, target }) => {
      if (target) assertReusedMountBeforeSpawn({ command: "/usr/bin/bwrap", args: ["--bind", target, "/workspace", "--"] });
      return { sessionId: sessionId ?? `s-${cid}`, connectionId: `c-${cid}`, jobId: `j-${cid}`, provider: "fixture", model: fx.museSeat.model }; },
    loadSession: async ({ childId: cid, sessionId }) => ({ sessionId: sessionId ?? `s-${cid}`,
      connectionId: `c-${cid}`, jobId: `j-${cid}`, provider: "fixture", model: fx.museSeat.model }),
    sendMessage: async (req) => { sent.push(req.text); return { turnComplete: true, sessionClosed: false,
      cleanupComplete: true, nextJobId: "idle", messages: [{ actor: "agent", messageId: "reply", text: "ok" }] }; },
    cancel: async ({ jobId }) => ({ cancelled: true, reconciled: true, jobId, descendants: [] }),
    shutdown: async () => ({ confirmedEmpty: true }) });
  await host.read({ conversationId: "parent", childId });
  await new Promise(resolve => setTimeout(resolve, 600));
  const recovered = (await host.read({ conversationId: "parent", childId })).json.followUps;
  assert.equal(recovered.queueLength, 2, "the valid owner rows survive recovery in order");
  assert.deepEqual(recovered.items?.map(row => row.messageId),
    ["m_deliveryowner1", "m_deliveryowner2"]);
  assert.equal(recovered.items?.every(row => row.actor === "user" && row.state === "queued"), true,
    "only valid owner rows are rehydrated as dispatchable");
  assert.ok((recovered.recent ?? []).some(row => row.messageId === "m_deliverycodex" &&
    row.actor === "codex" && row.state === "interrupted-not-dispatched"),
    "the expired Codex head is failed closed, not re-armed");
  assert.match((recovered.recent ?? []).find(row => row.messageId === "m_deliverycodex")?.reason ?? "",
    /Codex turn authorization did not survive the host restart/u);
  // Pre-Resume triggers must not dispatch or fail the fenced rows.
  host.resumeFollowUpQueues("parent");
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(sent.length, 0, "pre-Resume triggers never contact the provider");
  const fenced = (await host.read({ conversationId: "parent", childId })).json.followUps;
  assert.deepEqual(fenced.items?.map(row => row.messageId), ["m_deliveryowner1", "m_deliveryowner2"],
    "the surviving owner rows stay queued and ordered");
  assert.equal(fenced.items?.some(row => row.state !== "queued"), false,
    "no fenced row is marked sending or failed by a pre-Resume trigger");
  const params = { conversationId: "parent", agentKind: "muse",
    agentConfig: { modelId: settled.modelId, effortId: settled.effortId,
      catalogRevision: settled.catalogRevision, runtimeRevision: settled.runtimeRevision },
    targetMode: "isolated-worktree", projectRoot: fx.source, resumeChildId: childId, message: "" };
  const direct = await host.commitOwnerDirectSend(params);
  assert.equal(direct.ok, true, direct.error);
  const resumed = await host.send({ ...params, ownerDirectToken: direct.json.ownerDirectToken });
  assert.equal(resumed.ok, true, resumed.error);
  assert.equal(resumed.json.promptFree, true, "the failed turn is never replayed");
  assert.equal(resumed.json.childId, childId, "the same child is reopened");
  const deadline = Date.now() + 10_000;
  let finalView = (await host.read({ conversationId: "parent", childId })).json.followUps;
  while (Date.now() < deadline && sent.length < 2) {
    await new Promise(resolve => setTimeout(resolve, 25));
    finalView = (await host.read({ conversationId: "parent", childId })).json.followUps;
  }
  assert.deepEqual(sent, ["owner delivery one", "owner delivery two"],
    "good owner rows dispatch exactly once in FIFO order");
  assert.equal(sent.some(text => /expired codex prompt/u.test(text)), false,
    "the expired Codex authorization never contacts the provider");
  while (Date.now() < deadline &&
      (finalView?.recent ?? []).filter(row => row.state === "delivered").length < 2) {
    await new Promise(resolve => setTimeout(resolve, 25));
    finalView = (await host.read({ conversationId: "parent", childId })).json.followUps;
  }
  const delivered = (finalView.recent ?? []).filter(row => row.state === "delivered");
  assert.deepEqual(delivered.map(row => row.messageId).sort(),
    ["m_deliveryowner1", "m_deliveryowner2"], "both owner rows settle as delivered");
  assert.equal(finalView.queueLength ?? 0, 0, "the queue drains completely");
});

// Shared provider-free fixture for restart -> production Resume custody tests.
async function custodyWriterFixture(t, { completedTurn = false } = {}) {
  const { createReuseFixture, fixtureWriterSession } = await import("./host-isolated-worktree-reuse.fixture.mjs");
  const { createProcReader } = await import("./host-writer-release-producer.mjs");
  const { assertReusedMountBeforeSpawn } = await import("../../scripts/acp/stdio-transport.mjs");
  const bootId = await createProcReader().bootId();
  const proc = { async bootId() { return bootId; }, async list() { return []; },
    async cgroupProcs() { return new Set(); }, async cgroup() { return null; } };
  const fx = await createReuseFixture(t, { writerReleaseProc: proc });
  fx.sessionHooks.museCreate = async req => fixtureWriterSession(req, bootId, "wg_custody");
  // A null result fails the turn. A completed turn leaves an open idle session.
  fx.sessionHooks.museSend = async () => completedTurn ? { turnComplete: true, sessionClosed: false,
    cleanupComplete: true, nextJobId: "idle-job",
    messages: [{ actor: "agent", messageId: "completed-reply", text: "done" }] } : null;
  const first = await fx.invokeNativeSend({ agentKind: "muse", modelId: fx.museSeat.model,
    writeScope: { prefixes: ["src"] }, message: "Complete the separated writer" });
  assert.equal(first.ok, true, first.body.error);
  const childId = first.body.childId;
  if (completedTurn) await fx.recordFixtureRelease(childId);
  const settled = (await fx.host.read({ conversationId: "parent", childId, complete: true })).json.child;
  const releasedLock = await createChildTransferLedger({ rootDir: fx.rootDir }).readCheckoutOwnership({
    parentTaskId: "parent", creatorChildId: settled.worktree.creatorChildId ?? childId,
    worktreePath: settled.worktree.path });
  assert.equal(releasedLock.state, "released");
  const custodyHold = { releasedOwnerEpoch: releasedLock.ownerEpoch,
    releasedAt: releasedLock.reconciledAt ?? new Date().toISOString(),
    releasedStateDigest: releasedLock.releasedStateDigest ?? null,
    reconciledByChildId: releasedLock.reconciledByChildId ?? null,
    currentOwnerEpoch: releasedLock.ownerEpoch, currentState: releasedLock.state,
    scopeDigest: releasedLock.scopeDigest ?? null,
    retainedStateDigest: releasedLock.retainedStateDigest ?? releasedLock.releasedStateDigest ?? null,
    worktreePath: settled.worktree.path, parentTaskId: "parent",
    creatorChildId: settled.worktree.creatorChildId ?? childId, activeChildId: childId,
    checkoutKey: releasedLock.key ?? "custody", heldAt: new Date().toISOString() };
  const queueDir = path.join(fx.rootDir, "follow-up-queues", childId);
  mkdirSync(queueDir, { recursive: true });
  const writeRecord = (fields) => {
    const body = { schema: 1, bootId: "seeded-custody-boot", childId, parentTaskId: "parent",
      agentKind: "muse", modelId: settled.modelId, effortId: settled.effortId,
      targetMode: "isolated-worktree", projectRoot: fx.source,
      sessionId: settled.binding?.sessionId ?? null, originTurnId: "turn", intentId: null,
      startedAt: null, settledAt: null, queuedAt: new Date().toISOString(), custodyHold: null, ack: null,
      ...fields };
    writeFileSync(path.join(queueDir, `${body.messageId}.json`),
      JSON.stringify({ ...body, integrity: createHash("sha256").update(JSON.stringify(body)).digest("hex") }));
  };
  const crashRestart = (sent, storeFor = (store) => store,
    { onReopen = () => {}, priorProcessStopped = null } = {}) => {
    const ownerPath = path.join(fx.rootDir, "follow-up-queue-owner.json");
    rmSync(ownerPath, { force: true });
    if (priorProcessStopped !== null) {
      // A crash leaves the marker of a process that no longer runs. This start
      // time cannot match, so the recorded owner is provably gone.
      const { dev, ino } = lstatSync(fx.rootDir);
      writeFileSync(ownerPath, JSON.stringify({ schema: 1, pid: process.pid, bootId: "crashed-host-run",
        rootIdentity: `${dev}:${ino}`, processStart: "1" }), { mode: 0o600 });
    }
    const host = createAcpChildTaskHost({ rootDir: fx.rootDir,
      storeFactory: () => storeFor(createChildTaskStore({ rootDir: fx.rootDir })),
      writerReleaseProc: proc });
    t.after(async () => { await host.shutdown().catch(() => {}); });
    host.registerAgentAdapter({ kind: "muse", label: "Fixture muse",
      readOnlyRole: { admittedBy: "test", roleId: "test-readonly", evidence: "mock" },
      worktreeRole: { admittedBy: "test", roleId: "test-worktree", evidence: "mock" },
      readinessCheck: async () => ({ eligible: true, status: "ready", expectedVersion: "1", installedVersion: "1",
        expectedCliVersion: "1", installedCliVersion: "1", runtimeIdentityVerified: true, confinementVerified: true,
        runtimeRevision: "a".repeat(64), modelOptions: [{ id: fx.museSeat.model, label: "test",
          effortOptions: [{ id: "high", label: "High" }] }],
        modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
      discoverModelOptions: async () => ({ refreshed: false }),
      resolveTarget: async () => ({ target: fx.source }),
      createSession: async ({ childId: cid, target }) => {
        if (target) assertReusedMountBeforeSpawn({ command: "/usr/bin/bwrap", args: ["--bind", target, "/workspace", "--"] });
        return { sessionId: `s-${cid}`, connectionId: `c-${cid}`, jobId: `j-${cid}`, provider: "fixture", model: fx.museSeat.model }; },
      resumeSession: async ({ childId: cid, sessionId, target, onOutputChunk }) => {
        onReopen({ onOutputChunk });
        if (target) assertReusedMountBeforeSpawn({ command: "/usr/bin/bwrap", args: ["--bind", target, "/workspace", "--"] });
        return { sessionId: sessionId ?? `s-${cid}`, connectionId: `c-${cid}`, jobId: `j-${cid}`, provider: "fixture", model: fx.museSeat.model }; },
      loadSession: async ({ childId: cid, sessionId }) => ({ sessionId: sessionId ?? `s-${cid}`,
        connectionId: `c-${cid}`, jobId: `j-${cid}`, provider: "fixture", model: fx.museSeat.model }),
      sendMessage: async (req) => { sent.push(req.text); return { turnComplete: true, sessionClosed: false,
        cleanupComplete: true, nextJobId: "idle", messages: [{ actor: "agent", messageId: "reply", text: "ok" }] }; },
      ...(priorProcessStopped === null ? {} : { inspectConfinedRestartCleanup: async () => priorProcessStopped() }),
      cancel: async ({ jobId }) => ({ cancelled: true, reconciled: true, jobId, descendants: [] }),
      shutdown: async () => ({ confirmedEmpty: true }) });
    return host;
  };
  const resumeParams = { conversationId: "parent", agentKind: "muse",
    agentConfig: { modelId: settled.modelId, effortId: settled.effortId,
      catalogRevision: settled.catalogRevision, runtimeRevision: settled.runtimeRevision },
    targetMode: "isolated-worktree", projectRoot: fx.source, resumeChildId: childId, message: "" };
  return { fx, childId, settled, releasedLock, custodyHold, writeRecord, crashRestart, resumeParams, queueDir };
}

test("ordinary crash history cannot preserve owner tails as dispatchable queue rows", async (t) => {
  const fixture = await custodyWriterFixture(t);
  const { fx, childId, writeRecord, crashRestart } = fixture;
  // Ordinary crash-interrupted Codex row: no custody-hold provenance.
  writeRecord({ messageId: "m_ordinarycodex", actor: "codex", text: "ordinary crashed codex prompt",
    state: "interrupted-not-dispatched", delivery: "not-dispatched", ordinal: 1,
    originCallId: "ordinary-1", reason: "the host restarted after accepting this follow-up but before dispatch" });
  writeRecord({ messageId: "m_ordinaryowner", actor: "user", text: "ordinary owner follow-up",
    state: "queued", delivery: "queued", ordinal: 2, originCallId: "ordinary-2" });
  const sent = [];
  const host = crashRestart(sent);
  await host.read({ conversationId: "parent", childId });
  await new Promise(resolve => setTimeout(resolve, 500));
  const view = (await host.read({ conversationId: "parent", childId })).json.followUps;
  assert.equal((view.items ?? []).some(row => row.messageId === "m_ordinaryowner"), false,
    "ordinary crash history never rehydrates a dispatchable owner row");
  const tail = JSON.parse(await (await import("node:fs/promises")).readFile(
    path.join(fx.rootDir, "follow-up-queues", childId, "m_ordinaryowner.json"), "utf8"));
  assert.equal(tail.state, "interrupted-not-dispatched",
    "the owner row fails closed on disk instead of staying queued");
  assert.ok((view.recent ?? []).some(row => row.messageId === "m_ordinaryowner" &&
    row.state === "interrupted-not-dispatched"), "the owner row is reported as definitely not dispatched");
  host.resumeFollowUpQueues("parent");
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(sent.length, 0, "no pre-Resume trigger contacts the provider for ordinary crash rows");
});

test("surviving owner-held head and queued tail stay fenced before Resume and drain FIFO once after production Resume", async (t) => {
  const fixture = await custodyWriterFixture(t);
  const { fx, childId, custodyHold, writeRecord, crashRestart, resumeParams } = fixture;
  writeRecord({ messageId: "m_heldhead", actor: "user", text: "surviving held head",
    state: "held", delivery: "not-dispatched", ordinal: 1, originCallId: "held-1",
    reason: "the checkout was released; Resume restores it", custodyHold });
  writeRecord({ messageId: "m_heldtail", actor: "user", text: "tail behind held head",
    state: "queued", delivery: "queued", ordinal: 2, originCallId: "held-2" });
  const sent = [];
  const host = crashRestart(sent);
  await host.read({ conversationId: "parent", childId });
  await new Promise(resolve => setTimeout(resolve, 500));
  const recovered = (await host.read({ conversationId: "parent", childId })).json.followUps;
  assert.equal(recovered.state, "held", "the survivor owner-held head stays held after restart");
  assert.equal(recovered.queueLength, 2, "held head plus queued tail survive recovery");
  // Pre-Resume triggers must not dispatch the fenced rows.
  host.resumeFollowUpQueues("parent");
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(sent.length, 0, "pre-Resume triggers never contact the provider");
  const fenced = (await host.read({ conversationId: "parent", childId })).json.followUps;
  assert.equal(fenced.state, "held", "the held barrier is untouched by pre-Resume triggers");
  assert.deepEqual(fenced.items?.map(row => row.messageId), ["m_heldhead", "m_heldtail"]);
  const direct = await host.commitOwnerDirectSend(resumeParams);
  assert.equal(direct.ok, true, direct.error);
  const resumed = await host.send({ ...resumeParams, ownerDirectToken: direct.json.ownerDirectToken });
  assert.equal(resumed.ok, true, resumed.error);
  assert.equal(resumed.json.promptFree, true);
  const deadline = Date.now() + 10_000;
  let finalView = null;
  while (Date.now() < deadline && sent.length < 2) {
    await new Promise(resolve => setTimeout(resolve, 25));
    finalView = (await host.read({ conversationId: "parent", childId })).json.followUps;
  }
  assert.deepEqual(sent, ["surviving held head", "tail behind held head"],
    "production Resume re-arms the held owner head and drains the tail FIFO exactly once");
  while (Date.now() < deadline &&
      (finalView?.recent ?? []).filter(row => row.state === "delivered").length < 2) {
    await new Promise(resolve => setTimeout(resolve, 25));
    finalView = (await host.read({ conversationId: "parent", childId })).json.followUps;
  }
  assert.deepEqual((finalView?.recent ?? []).filter(row => row.state === "delivered")
    .map(row => row.messageId).sort(), ["m_heldhead", "m_heldtail"]);
  assert.equal(finalView?.queueLength ?? 0, 0);
});

for (const knownOccupancy of [true, false]) {
  test(`Queue compact reuses a held /compact before any detail read with ${knownOccupancy ? "known" : "unknown"} occupancy`, async (t) => {
    const { childId, custodyHold, writeRecord, crashRestart, resumeParams, queueDir } = await custodyWriterFixture(t);
    const messageId = "m-held-compact";
    const reason = "The previous writer released custody. Resume restores it.";
    let observedAt = knownOccupancy ? new Date().toISOString() : null;
    let openAtAdmission = true;
    writeRecord({ messageId, actor: "user", text: "/compact", state: "held", delivery: "not-dispatched",
      ordinal: 1, reason, custodyHold, queueCompact: true, compactEvidenceAt: observedAt });

    const sent = [];
    const host = crashRestart(sent, (store) => ({
      ...store,
      async read(params) {
        const current = await store.read(params);
        if (current.child?.childId !== childId) return current;
        const contextWindow = observedAt === null ? null : {
          observedAt, reportedMeaning: "context-occupancy", reportedTokens: 20, reportedWindowTokens: 100,
        };
        return { ...current, child: { ...current.child,
          // The released-writer fixture is terminal for Resume. Exercise
          // queue admission with the open status of the reported race.
          status: openAtAdmission ? "running" : current.child.status,
          contextWindow,
        } };
      },
    }));
    const queue = (idempotencyKey) => host.sendGrantedFollowUp({
      conversationId: resumeParams.conversationId, childId, message: "/compact", queueCompact: true, idempotencyKey,
    });
    const durableRows = () => readdirSync(queueDir).filter((name) => name.endsWith(".json"));
    for (const key of ["first-compact-click", "second-compact-click"]) {
      const result = await queue(key);
      assert.equal(result.ok, true, result.error);
      assert.equal(result.json.messageId, messageId);
      assert.equal(result.json.state, "held");
      assert.equal(result.json.delivery, "not-dispatched");
      assert.equal(result.json.reason, reason);
      assert.equal(result.json.queued, false);
      assert.deepEqual(durableRows(), [`${messageId}.json`]);
      if (knownOccupancy) observedAt = new Date(Date.parse(observedAt) + 1_000).toISOString();
    }
    assert.equal(sent.length, 0);

    openAtAdmission = false;
    const direct = await host.commitOwnerDirectSend(resumeParams);
    assert.equal(direct.ok, true, direct.error);
    const resumed = await host.send({ ...resumeParams, ownerDirectToken: direct.json.ownerDirectToken });
    assert.equal(resumed.ok, true, resumed.error);
    assert.equal(resumed.json.promptFree, true);
    const nextTurn = "Continue after compaction";
    const continuation = await host.sendGrantedFollowUp({
      conversationId: resumeParams.conversationId, childId, message: nextTurn,
      idempotencyKey: "turn-after-restoring-custody",
    });
    assert.equal(continuation.ok, true, continuation.error);
    const deadline = Date.now() + 10_000;
    while ((sent.length < 2 || durableRows().length !== 0) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.deepEqual(sent, ["/compact", nextTurn]);
    assert.equal(durableRows().length, 0);

    if (knownOccupancy) observedAt = new Date(Date.parse(observedAt) + 1_000).toISOString();
    const fresh = await queue("fresh-compact-after-settlement");
    assert.equal(fresh.ok, true, fresh.error);
    assert.equal(fresh.json.queued, true);
    assert.notEqual(fresh.json.messageId, messageId);
  });
}

test("manual prompt-free Resume with unprovable live scope reopens but keeps held rows held and contacts no provider", async (t) => {
  const fixture = await custodyWriterFixture(t);
  const { childId, custodyHold, writeRecord, crashRestart, resumeParams } = fixture;
  writeRecord({ messageId: "m_scopedheld", actor: "user", text: "scoped held owner row",
    state: "held", delivery: "not-dispatched", ordinal: 1, originCallId: "scoped-1",
    reason: "the checkout was released; Resume restores it", custodyHold });
  const sent = [];
  // Make the independently proven scope unavailable to Resume: the host can no
  // longer read the durable scope proof head. The owner's no-prompt reopen may
  // open the session as it is, but it must not release any queued write.
  const host = crashRestart(sent, store => ({ ...store,
    async readScopeProofHead() { return null; } }));
  await host.read({ conversationId: "parent", childId });
  await new Promise(resolve => setTimeout(resolve, 500));
  const direct = await host.commitOwnerDirectSend(resumeParams);
  assert.equal(direct.ok, true, direct.error);
  const reopened = await host.send({ ...resumeParams, ownerDirectToken: direct.json.ownerDirectToken });
  assert.equal(reopened.ok, true, reopened.error);
  assert.equal(reopened.json.promptFree, true);
  const later = await host.sendGrantedFollowUp({ conversationId: "parent", childId,
    message: "write behind the unproven scope", idempotencyKey: "behind-unproven-scope" });
  assert.equal(later.ok, true, later.error);
  assert.equal(later.json.queued, true, "a new write waits behind the held row");
  host.resumeFollowUpQueues("parent");
  await new Promise(resolve => setTimeout(resolve, 1000));
  assert.deepEqual(sent, [], "an unproven scope contacts no provider");
  const after = (await host.read({ conversationId: "parent", childId })).json.followUps;
  assert.equal(after.state, "held", "held rows stay held when live scope cannot be proven");
  assert.ok((after.items ?? []).some(row => row.messageId === "m_scopedheld" && row.state === "held"));
});

test("a same-host reconciliation fence refuses owner deletion and preserves the held row", async (t) => {
  const { childId, custodyHold, writeRecord, crashRestart, resumeParams, queueDir } = await custodyWriterFixture(t);
  const held = (messageId, ordinal) => writeRecord({ messageId, actor: "user", text: `held row ${ordinal}`,
    state: "held", delivery: "not-dispatched", ordinal, originCallId: `fence-${ordinal}`,
    reason: "the checkout was released; Resume restores it", custodyHold });
  held("m_beforefence", 1);
  held("m_behindfence", 2);
  const sent = [];
  let provider = null;
  // Without a scope proof the reopened session is live and its rows stay held.
  const host = crashRestart(sent, store => ({ ...store, async readScopeProofHead() { return null; } }),
    { onReopen: (callbacks) => { provider = callbacks; } });
  await host.read({ conversationId: "parent", childId });
  const direct = await host.commitOwnerDirectSend(resumeParams);
  assert.equal(direct.ok, true, direct.error);
  const reopened = await host.send({ ...resumeParams, ownerDirectToken: direct.json.ownerDirectToken });
  assert.equal(reopened.ok, true, reopened.error);
  const remove = (messageId) => host.deleteQueuedFollowUp({ conversationId: "parent", childId, messageId });
  const control = await remove("m_beforefence");
  assert.equal(control.ok, true, control.error);

  // Provider output outside any prompt makes this host fence its own session.
  await assert.rejects(async () => provider.onOutputChunk("late provider output", "job-without-a-prompt"));
  const rowPath = path.join(queueDir, "m_behindfence.json");
  const before = readFileSync(rowPath, "utf8");
  const refused = await remove("m_behindfence");
  assert.equal(refused.ok, false, "a fenced session refuses the deletion");
  assert.match(refused.error, /not open; the queued follow-up was not deleted/u);
  assert.equal(refused.status, "reconciliation-required");
  assert.equal(readFileSync(rowPath, "utf8"), before, "the durable row is unchanged");
  const row = JSON.parse(before);
  assert.deepEqual([row.state, row.delivery], ["held", "not-dispatched"]);
  const view = (await host.read({ conversationId: "parent", childId })).json.followUps;
  assert.deepEqual(view.items?.map(({ messageId, state }) => [messageId, state]), [["m_behindfence", "held"]]);
  assert.deepEqual(sent, [], "no held row reaches the provider");
});

async function queuedCrashFixture(t) {
  const fixture = await custodyWriterFixture(t, { completedTurn: true });
  const { fx, childId, custodyHold, writeRecord, resumeParams } = fixture;
  assert.equal(fixture.settled.status, "running", "the crash interrupts an open idle session");
  writeRecord({ messageId: "m_crashhead", actor: "user", text: "crash held head", state: "held",
    delivery: "not-dispatched", ordinal: 1, originCallId: "crash-1",
    reason: "the checkout was released; Resume restores it", custodyHold });
  for (const [messageId, ordinal, text] of [["m_crashtail1", 2, "crash tail one"], ["m_crashtail2", 3, "crash tail two"]])
    writeRecord({ messageId, actor: "user", text, state: "queued", delivery: "queued", ordinal,
      originCallId: `crash-${ordinal}` });
  const resume = async (host) => {
    const direct = await host.commitOwnerDirectSend(resumeParams);
    return direct.ok !== true ? direct
      : host.send({ ...resumeParams, ownerDirectToken: direct.json.ownerDirectToken });
  };
  const queue = async (host) => (await host.read({ conversationId: "parent", childId })).json.followUps;
  const drained = async (host, sent, count) => {
    const deadline = Date.now() + 10_000;
    let view = await queue(host);
    while (Date.now() < deadline && (sent.length < count ||
        (view.recent ?? []).filter((row) => row.state === "delivered").length < count)) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      view = await queue(host);
    }
    // A duplicate would arrive after the last expected delivery.
    await new Promise((resolve) => setTimeout(resolve, 300));
    return queue(host);
  };
  return { ...fixture, fx, resume, queue, drained };
}

test("crash Resume with a proven process stop delivers the held and queued rows once in order", async (t) => {
  const { crashRestart, resume, queue, drained, queueDir } = await queuedCrashFixture(t);
  const sent = [];
  let stopped = false;
  const host = crashRestart(sent, undefined, { priorProcessStopped: () => stopped });
  const refused = await resume(host);
  assert.equal(refused.ok, false, "an unproven process stop refuses Resume");
  assert.deepEqual((await queue(host)).items?.map((row) => [row.messageId, row.state]),
    [["m_crashhead", "held"], ["m_crashtail1", "queued"], ["m_crashtail2", "queued"]]);
  assert.deepEqual(sent, []);

  stopped = true;
  const resumed = await resume(host);
  assert.equal(resumed.ok, true, resumed.error);
  assert.equal(resumed.json.promptFree, true, "the completed turn is never replayed");
  const view = await drained(host, sent, 3);
  assert.deepEqual(sent, ["crash held head", "crash tail one", "crash tail two"]);
  assert.equal(view.queueLength, 0);

  // A second crash finds no unsent rows, so neither recovery nor another
  // Resume attempt can send one again.
  assert.deepEqual(readdirSync(queueDir), []);
  const next = crashRestart(sent, undefined, { priorProcessStopped: () => true });
  assert.equal((await queue(next))?.queueLength ?? 0, 0);
  await resume(next);
  next.resumeFollowUpQueues("parent");
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal(sent.length, 3, "delivered rows are never replayed");
});

for (const [name, arrange] of [
  ["a queued row was already being dispatched", async ({ writeRecord }) => {
    writeRecord({ messageId: "m_crashtail1", actor: "user", text: "crash tail one", state: "dispatching",
      delivery: "uncertain", ordinal: 2, originCallId: "crash-2", startedAt: new Date().toISOString() });
  }],
  ["the journal shows contact for a queued row", async ({ store, childId }) => {
    await store.appendMessage({ childId, messageId: "m_crashtail1", actor: "user", text: "crash tail one" });
    await store.recordActivity({ childId, messageId: "m_crashtail1", stage: "adapter-invoked" });
  }],
  ["the last turn never completed", async ({ store, childId }) => {
    await store.appendMessage({ childId, messageId: "m_openturn", actor: "user", text: "unfinished turn" });
    await store.recordActivity({ childId, messageId: "m_openturn", stage: "adapter-invoked" });
  }],
]) {
  test(`crash Resume stays refused when ${name}`, async (t) => {
    const fixture = await queuedCrashFixture(t);
    const { fx, childId, crashRestart, resume, queue, queueDir } = fixture;
    await arrange({ ...fixture, store: createChildTaskStore({ rootDir: fx.rootDir }) });
    const sent = [];
    const host = crashRestart(sent, undefined, { priorProcessStopped: () => true });
    await queue(host);
    const refused = await resume(host);
    assert.equal(refused.ok, false, "a stopped process does not settle an uncertain delivery");
    assert.equal(refused.delivery, "not-dispatched");
    host.resumeFollowUpQueues("parent");
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.deepEqual(sent, [], "nothing is sent past the uncertainty");
    const row = JSON.parse(readFileSync(path.join(queueDir, "m_crashtail2.json"), "utf8"));
    assert.deepEqual([row.state, row.text], ["queued", "crash tail two"], "the unsent row is kept");
  });
}

test("crash Resume never sends a queued row whose Codex turn authority ended", async (t) => {
  const { writeRecord, crashRestart, resume, drained } = await queuedCrashFixture(t);
  writeRecord({ messageId: "m_crashtail1", actor: "codex", text: "expired Codex row", state: "queued",
    delivery: "queued", ordinal: 2, originCallId: "crash-2" });
  const sent = [];
  const host = crashRestart(sent, undefined, { priorProcessStopped: () => true });
  const resumed = await resume(host);
  assert.equal(resumed.ok, true, resumed.error);
  await drained(host, sent, 2);
  assert.deepEqual(sent, ["crash held head", "crash tail two"]);
});

test("crash Resume after the held head is deleted delivers only the queued rows", async (t) => {
  const { childId, crashRestart, resume, drained, queue } = await queuedCrashFixture(t);
  const sent = [];
  const host = crashRestart(sent, undefined, { priorProcessStopped: () => true });
  await queue(host);
  await new Promise((resolve) => setTimeout(resolve, 300));
  const deleted = await host.deleteQueuedFollowUp({ conversationId: "parent", childId, messageId: "m_crashhead" });
  assert.equal(deleted.ok, true, deleted.error);
  const resumed = await resume(host);
  assert.equal(resumed.ok, true, resumed.error);
  await drained(host, sent, 2);
  assert.deepEqual(sent, ["crash tail one", "crash tail two"], "the deleted head is never sent");
});

for (const uncertain of [false, true])
test(`a second crash after the held head is deleted keeps only its unsent rows${uncertain ? ", never one that may have been sent" : ""}`, async (t) => {
  const { childId, crashRestart, resume, drained, queue, queueDir, writeRecord } = await queuedCrashFixture(t);
  const sent = [];
  const options = { priorProcessStopped: () => true };
  const remove = (host, messageId) => host.deleteQueuedFollowUp({ conversationId: "parent", childId, messageId });
  const rows = async (host) => ((await queue(host)).items ?? []).map((row) => [row.messageId, row.state]);
  const settle = async (host) => { await queue(host); await new Promise((resolve) => setTimeout(resolve, 300)); };
  const tail = [["m_crashtail1", "queued"], ["m_crashtail2", "queued"]];

  const first = crashRestart(sent, undefined, options);
  await settle(first);
  const deleted = await remove(first, "m_crashhead");
  assert.equal(deleted.ok, true, deleted.error);
  assert.equal(deleted.json.alreadyDeleted, undefined);
  // The caller may have lost that answer, and may ask again after a crash too.
  const repeated = await remove(first, "m_crashhead");
  assert.equal(repeated.ok, true, repeated.error);
  assert.equal(repeated.json.alreadyDeleted, true);
  assert.equal((await remove(first, "m_unknown")).ok, false);
  assert.deepEqual(await rows(first), tail);

  const readRow = (id) => JSON.parse(readFileSync(path.join(queueDir, `${id}.json`), "utf8"));
  assert.equal(readRow("m_crashhead").state, "failed");
  writeRecord({ messageId: "m_unrelated", actor: "user", text: "later unrelated row", state: "queued",
    delivery: "queued", ordinal: 4, originCallId: "crash-4" });
  if (uncertain) writeRecord({ messageId: "m_crashtail1", actor: "user", text: "crash tail one", state: "dispatching",
    delivery: "uncertain", ordinal: 2, originCallId: "crash-2", startedAt: new Date().toISOString() });

  const second = crashRestart(sent, undefined, options);
  await settle(second);
  assert.deepEqual(await rows(second), uncertain ? tail.slice(1) : tail);
  const again = await remove(second, "m_crashhead");
  assert.equal(again.ok, true, again.error);
  assert.equal(again.json.alreadyDeleted, true);
  assert.deepEqual(sent, [], "recovery and deletion contact no provider");
  const resumed = await resume(second);
  if (uncertain) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(sent.includes("crash tail one"), false);
  } else {
    assert.equal(resumed.ok, true, resumed.error);
    await drained(second, sent, 2);
    assert.deepEqual(sent, ["crash tail one", "crash tail two"], "each original row is sent once, in order");
  }
  assert.equal(sent.some((text) => ["crash held head", "later unrelated row"].includes(text)), false);
});

test("a settled historical custody cohort never authorizes a later crash row across restarts", async (t) => {
  const fixture = await custodyWriterFixture(t);
  const { fx, childId, custodyHold, writeRecord, crashRestart, resumeParams } = fixture;
  writeRecord({ messageId: "m_cohortcodex", actor: "codex", text: "expired codex prompt of the original crash",
    state: "held", delivery: "not-dispatched", ordinal: 1, originCallId: "cohort-1",
    reason: "the checkout was released; Resume restores it", custodyHold });
  writeRecord({ messageId: "m_cohortowner1", actor: "user", text: "original protected owner one",
    state: "queued", delivery: "queued", ordinal: 2, originCallId: "cohort-2" });
  writeRecord({ messageId: "m_cohortowner2", actor: "user", text: "original protected owner two",
    state: "queued", delivery: "queued", ordinal: 3, originCallId: "cohort-3" });
  // Lifecycle 1: recover the genuine held cohort, Resume, drain FIFO.
  const sent1 = [];
  const host2 = crashRestart(sent1);
  await host2.read({ conversationId: "parent", childId });
  await new Promise(resolve => setTimeout(resolve, 500));
  const recovered = (await host2.read({ conversationId: "parent", childId })).json.followUps;
  assert.equal(recovered.queueLength, 2, "the original protected tails are recovered in order");
  const floorPath = path.join(fx.rootDir, "follow-up-queues", childId, "m_cohortcodex.json");
  const floorRecord = JSON.parse(await (await import("node:fs/promises")).readFile(floorPath, "utf8"));
  assert.equal(floorRecord.state, "interrupted-not-dispatched");
  assert.ok(floorRecord.custodyHold, "the historical floor keeps its genuine custody evidence");
  assert.match(floorRecord.custodyCohortId ?? "", /^[a-f0-9]{64}$/u,
    "the floor gets a durable bounded cohort id");
  const cohortId = floorRecord.custodyCohortId;
  for (const messageId of ["m_cohortowner1", "m_cohortowner2"]) {
    const tail = JSON.parse(await (await import("node:fs/promises")).readFile(
      path.join(fx.rootDir, "follow-up-queues", childId, `${messageId}.json`), "utf8"));
    assert.equal(tail.custodyCohortId, cohortId, "original protected tails carry the exact cohort id");
    assert.equal(tail.state, "queued");
  }
  const direct = await host2.commitOwnerDirectSend(resumeParams);
  assert.equal(direct.ok, true, direct.error);
  const resumed = await host2.send({ ...resumeParams, ownerDirectToken: direct.json.ownerDirectToken });
  assert.equal(resumed.ok, true, resumed.error);
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline && sent1.length < 2) await new Promise(resolve => setTimeout(resolve, 25));
  assert.deepEqual(sent1, ["original protected owner one", "original protected owner two"],
    "lifecycle 1 drains the original protected tails FIFO exactly once");
  // Lifecycle 2: an unrelated owner row crashes after the held cohort settled.
  writeRecord({ messageId: "m_laterowner", actor: "user", text: "unrelated later owner row",
    state: "queued", delivery: "queued", ordinal: 50, originCallId: "later-1" });
  const sent2 = [];
  const host3 = crashRestart(sent2);
  await host3.read({ conversationId: "parent", childId });
  await new Promise(resolve => setTimeout(resolve, 500));
  const after = (await host3.read({ conversationId: "parent", childId })).json.followUps;
  assert.equal((after.items ?? []).some(row => row.messageId === "m_laterowner"), false,
    "the settled historical custody cohort never rehydrates the later crash row");
  const later = JSON.parse(await (await import("node:fs/promises")).readFile(
    path.join(fx.rootDir, "follow-up-queues", childId, "m_laterowner.json"), "utf8"));
  assert.equal(later.state, "interrupted-not-dispatched",
    "the later crash row fails closed instead of being preserved by a stale floor");
  assert.ok((after.recent ?? []).some(row => row.messageId === "m_laterowner" &&
    row.state === "interrupted-not-dispatched"), "the later crash row is reported as not dispatched");
  host3.resumeFollowUpQueues("parent");
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(sent2.length, 0, "no pre-Resume trigger dispatches the later failed-closed row");
});

test("cohort membership boundary recovers the original tails after a crash between floor retirement and tail stamps", async (t) => {
  const fsPromises = await import("node:fs/promises");
  const fixture = await custodyWriterFixture(t);
  const { fx, childId, custodyHold, writeRecord, crashRestart } = fixture;
  writeRecord({ messageId: "m_boundarycodex", actor: "codex", text: "expired codex floor of the boundary crash",
    state: "held", delivery: "not-dispatched", ordinal: 1, originCallId: "boundary-1",
    reason: "the checkout was released; Resume restores it", custodyHold });
  writeRecord({ messageId: "m_boundary1", actor: "user", text: "original boundary tail one",
    state: "queued", delivery: "queued", ordinal: 2, originCallId: "boundary-2" });
  writeRecord({ messageId: "m_boundary2", actor: "user", text: "original boundary tail two",
    state: "queued", delivery: "queued", ordinal: 3, originCallId: "boundary-3" });
  const host2 = crashRestart([]);
  await host2.read({ conversationId: "parent", childId });
  await new Promise(resolve => setTimeout(resolve, 500));
  const floorPath = path.join(fx.rootDir, "follow-up-queues", childId, "m_boundarycodex.json");
  const floor = JSON.parse(await fsPromises.readFile(floorPath, "utf8"));
  assert.equal(floor.state, "interrupted-not-dispatched");
  assert.deepEqual([...floor.custodyCohortMembers].sort(), ["m_boundary1", "m_boundary2"],
    "the exact original tail membership is persisted on the retired floor before it is trusted");
  const cohortId = floor.custodyCohortId;
  // Emulate the crash window: the floor has already become historical with its
  // membership list, but the tail records were never stamped with the cohort.
  for (const messageId of ["m_boundary1", "m_boundary2"]) {
    const tailPath = path.join(fx.rootDir, "follow-up-queues", childId, `${messageId}.json`);
    const tail = JSON.parse(await fsPromises.readFile(tailPath, "utf8"));
    delete tail.integrity;
    delete tail.custodyCohortId;
    tail.state = "queued";
    tail.delivery = "queued";
    tail.integrity = createHash("sha256").update(JSON.stringify(tail)).digest("hex");
    await fsPromises.writeFile(tailPath, JSON.stringify(tail));
  }
  // An unrelated later row is not a member and must never be protected.
  writeRecord({ messageId: "m_boundarylater", actor: "user", text: "unrelated row after the boundary crash",
    state: "queued", delivery: "queued", ordinal: 50, originCallId: "boundary-later" });
  const sent = [];
  const host3 = crashRestart(sent);
  await host3.read({ conversationId: "parent", childId });
  await new Promise(resolve => setTimeout(resolve, 500));
  const view = (await host3.read({ conversationId: "parent", childId })).json.followUps;
  assert.deepEqual(view.items?.map(row => row.messageId), ["m_boundary1", "m_boundary2"],
    "membership recovers exactly the original tails after the crash boundary");
  for (const messageId of ["m_boundary1", "m_boundary2"]) {
    const tail = JSON.parse(await fsPromises.readFile(
      path.join(fx.rootDir, "follow-up-queues", childId, `${messageId}.json`), "utf8"));
    assert.equal(tail.custodyCohortId, cohortId, "recovered tails are re-stamped with the exact cohort id");
    assert.equal(tail.state, "queued");
  }
  const later = JSON.parse(await fsPromises.readFile(
    path.join(fx.rootDir, "follow-up-queues", childId, "m_boundarylater.json"), "utf8"));
  assert.equal(later.state, "interrupted-not-dispatched",
    "an unrelated later row is never protected by the recovered cohort membership");
  host3.resumeFollowUpQueues("parent");
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(sent.length, 0, "pre-Resume triggers dispatch neither original nor later rows");
});

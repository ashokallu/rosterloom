import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { cp, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { createChildTaskStore } from "./child-task-store-v2.mjs";
import { createAcpChildTaskHost } from "./host-child-task-service.mjs";
import { dispatchNative } from "./host-native-dispatch.mjs";
import { currentCheckoutOriginProof } from "./host-runtime.mjs";

const execFileAsync = promisify(execFile);

const SYNTHETIC_THREAD_ID = "11111111-1111-4111-8111-111111111111";
const SYNTHETIC_THREAD_2_ID = "22222222-2222-4222-8222-222222222222";
const SYNTHETIC_AGENT_KIND = "claude-code";
const SYNTHETIC_MODEL_ID = "claude-synthetic-model";
const SYNTHETIC_EFFORT_ID = "medium";
const SYNTHETIC_RUNTIME_REV = "a".repeat(64);
const SYNTHETIC_CATALOG_REV = "b".repeat(64);

async function runGit(cwd, args) {
  const { stdout } = await execFileAsync("/usr/bin/git", ["-C", cwd, ...args], {
    env: {
      PATH: "/usr/bin:/bin",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_NAME: "Synthetic Test",
      GIT_AUTHOR_EMAIL: "synthetic@example.invalid",
      GIT_COMMITTER_NAME: "Synthetic Test",
      GIT_COMMITTER_EMAIL: "synthetic@example.invalid",
    },
  });
  return stdout.trim();
}

async function createSyntheticRepo(baseDir, name = "repo") {
  const repoDir = path.join(baseDir, name);
  await execFileAsync("/usr/bin/git", ["init", "-b", "main", repoDir], {
    env: { PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
  });
  await writeFile(path.join(repoDir, "README.md"), "initial\n", "utf8");
  await runGit(repoDir, ["add", "README.md"]);
  await runGit(repoDir, ["commit", "-m", "initial commit"]);
  return repoDir;
}

async function commitFile(repoDir, filename, content, message) {
  await writeFile(path.join(repoDir, filename), content, "utf8");
  await runGit(repoDir, ["add", filename]);
  await runGit(repoDir, ["commit", "-m", message]);
  return runGit(repoDir, ["rev-parse", "HEAD"]);
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function makeOrigin({ threadId = SYNTHETIC_THREAD_ID, turnId = "turn-1", callId = "call-1", cwd, activeRef }) {
  const readThread = async (id) => ({ thread: { id, cwd } });
  return {
    tool: "acp_send_child_task",
    threadId,
    turnId,
    hostId: "local",
    callId,
    assertCurrent() {
      if (!activeRef.active) throw new Error("turn inactive");
    },
    async assertSource() {
      if (!activeRef.active) throw new Error("source inactive");
    },
    readThread,
    acquireFollowUpTurnLease(getCommittedTurnId) {
      let released = false;
      const makeView = (expectedTurnId = null) => ({
        assertCurrent() {
          if (released || !activeRef.active) throw new Error("lease inactive");
          const currentTurn = typeof getCommittedTurnId === "function" ? getCommittedTurnId() : turnId;
          if (expectedTurnId !== null && currentTurn !== expectedTurnId) throw new Error("turn changed");
        },
        readThread,
      });
      return {
        ...makeView(null),
        release() { released = true; },
        forQueuedFollowUpTurn(nextTurnId) { return makeView(nextTurnId); },
      };
    },
  };
}

async function setupHarness(t, { onFirstTurn, onSecondTurn, adapterOptions = {} } = {}) {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "acp-queued-cc-"));

  const repoDir = await createSyntheticRepo(tmpDir, "checkout");
  const rootDir = path.join(tmpDir, "host-state");

  const promptsReceived = [];
  let sessionSeq = 0;

  const host = createAcpChildTaskHost({ rootDir, storeFactory: createChildTaskStore });
  t.after(async () => {
    try { await host.shutdown(); }
    finally { await rm(tmpDir, { recursive: true, force: true }); }
  });

  host.registerCheckoutWriterProver(SYNTHETIC_AGENT_KIND, currentCheckoutOriginProof);
  host.registerAgentAdapter({
    kind: SYNTHETIC_AGENT_KIND,
    label: "Synthetic Claude",
    role: { roleId: "synthetic-readonly" },
    directBranchRole: { roleId: "synthetic-direct" },
    nativeCurrentBranchRole: { roleId: "synthetic-native-direct" },
    async readinessCheck() {
      return {
        status: "ready",
        eligible: true,
        runtimeIdentityVerified: true,
        confinementVerified: true,
        runtimeRevision: SYNTHETIC_RUNTIME_REV,
        modelOptions: [{
          id: SYNTHETIC_MODEL_ID,
          label: "Synthetic Model",
          effortOptions: [{ id: SYNTHETIC_EFFORT_ID, label: "Medium" }],
        }],
        modelDiscovery: {
          source: "acp-session-config",
          observedAt: new Date().toISOString(),
        },
      };
    },
    async discoverModelOptions() {
      return {
        modelOptions: [{
          id: SYNTHETIC_MODEL_ID,
          label: "Synthetic Model",
          effortOptions: [{ id: SYNTHETIC_EFFORT_ID, label: "Medium" }],
        }],
        modelDiscovery: {
          source: "acp-session-config",
          observedAt: new Date().toISOString(),
        },
      };
    },
    async resolveTarget({ checkoutWriterProof, projectRoot, targetMode }) {
      return { target: checkoutWriterProof?.checkoutPath ?? projectRoot ?? repoDir, targetMode };
    },
    async createSession(params) {
      sessionSeq += 1;
      const verified = typeof params.verifyCurrentCheckout === "function"
        ? await params.verifyCurrentCheckout()
        : null;
      return {
        provider: "synthetic-provider",
        model: SYNTHETIC_MODEL_ID,
        effort: SYNTHETIC_EFFORT_ID,
        sessionId: `sess-${sessionSeq}`,
        connectionId: `conn-${sessionSeq}`,
        jobId: `job-${sessionSeq}`,
        verifiedProof: verified,
      };
    },
    async sendMessage(params) {
      const turnIndex = promptsReceived.length;
      const verified = typeof params.verifyCurrentCheckout === "function"
        ? await params.verifyCurrentCheckout()
        : null;
      promptsReceived.push({ text: params.text, sessionId: params.sessionId, verified });
      const nextJobId = `job-next-${turnIndex + 1}`;
      if (turnIndex === 0 && typeof onFirstTurn === "function") {
        const res = await onFirstTurn({ params, repoDir, verified });
        return { nextJobId, ...res };
      }
      if (turnIndex >= 1 && typeof onSecondTurn === "function") {
        const res = await onSecondTurn({ params, repoDir, verified, turnIndex });
        return { nextJobId, ...res };
      }
      return {
        nextJobId,
        messages: [{ actor: "agent", messageId: `reply-msg-${turnIndex + 1}`, text: `reply-${turnIndex + 1}` }],
        terminalSummary: { outcome: "COMPLETE", completeness: "COMPLETE", reason: "END_TURN" },
        turnComplete: true,
        cleanupComplete: true,
        sessionClosed: false,
      };
    },
    async cancel() { return { ok: true }; },
    async shutdown() {},
    ...adapterOptions,
  });

  // Discover exact host-computed catalogRevision and grant current-branch authority.
  const eligible = await host.eligibleAgents({ projectRoot: repoDir });
  assert.equal(eligible.ok, true, `eligibleAgents failed: ${eligible.error}`);
  const entry = eligible.json.agents.find((a) => a.kind === SYNTHETIC_AGENT_KIND);
  assert.ok(entry?.eligible, `synthetic agent not eligible: ${entry?.reason}`);

  const selection = {
    projectRoot: repoDir,
    agentKinds: [SYNTHETIC_AGENT_KIND],
    agentConfigs: [{
      kind: SYNTHETIC_AGENT_KIND,
      modelId: SYNTHETIC_MODEL_ID,
      effortId: SYNTHETIC_EFFORT_ID,
      targetMode: "current-branch",
      acknowledgedDirectBranch: true,
      runtimeRevision: entry.runtimeRevision,
      catalogRevision: entry.catalogRevision,
    }],
  };

  async function grantThread(threadId, turnId = "turn-1") {
    const prepared = await host.prepareGrant({
      conversationId: threadId,
      ...selection,
    });
    assert.equal(prepared.ok, true, `prepareGrant failed: ${prepared.error}`);

    const committed = await host.grantCommit({
      conversationId: threadId,
      threadId,
      turnId,
      intentId: prepared.json.intentId,
      ...selection,
    });
    assert.equal(committed.ok, true, `grantCommit failed: ${committed.error}`);
  }

  await grantThread(SYNTHETIC_THREAD_ID, "turn-1");

  const activeRef = { active: true };
  return { tmpDir, repoDir, rootDir, host, promptsReceived, activeRef, grantThread };
}

async function awaitTurnEntry(turnPromise, enteredPromise) {
  await Promise.race([
    enteredPromise,
    turnPromise.then((res) => {
      throw new Error(`turn settled before entering adapter: ok=${res?.ok} error=${res?.error ?? "none"} code=${res?.code ?? "none"}`);
    }),
  ]);
}

async function waitFor(predicate, { timeoutMs = 5000, intervalMs = 20 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return null;
}

test("queued current-checkout follow-up (accepted) succeeds after prior turn commits normally on same branch", async (t) => {
  const turn1Entered = deferred();
  const releaseTurn1 = deferred();
  let committedHead = null;

  const { repoDir, host, promptsReceived, activeRef } = await setupHarness(t, {
    async onFirstTurn() {
      turn1Entered.resolve();
      await releaseTurn1.promise;
      committedHead = await commitFile(repoDir, "work.txt", "turn 1 work\n", "normal prior turn commit");
      return {
        messages: [{ actor: "agent", messageId: "reply-t1-accepted", text: "Turn 1 committed cleanly." }],
        terminalSummary: { outcome: "COMPLETE", completeness: "COMPLETE", reason: "END_TURN" },
        turnComplete: true,
        cleanupComplete: true,
        sessionClosed: false,
      };
    },
  });

  // Start Turn 1 (runs asynchronously while Turn 1 holds at releaseTurn1).
  const turn1Promise = dispatchNative(
    host,
    makeOrigin({ callId: "call-turn1", cwd: repoDir, activeRef }),
    {
      agent_kind: SYNTHETIC_AGENT_KIND,
      model_id: SYNTHETIC_MODEL_ID,
      effort_id: SYNTHETIC_EFFORT_ID,
      target_mode: "current-branch",
      purpose_label: "Current checkout writer",
      message: "Do turn 1 and commit",
    },
  );
  await awaitTurnEntry(turn1Promise, turn1Entered.promise);

  const listed = await host.list({ conversationId: SYNTHETIC_THREAD_ID });
  const childId = listed.json.children[0].childId;

  // Queue Follow-up while Turn 1 is still active (before commit).
  const queued = await dispatchNative(
    host,
    makeOrigin({ callId: "call-followup1", cwd: repoDir, activeRef }),
    {
      child_id: childId,
      agent_kind: SYNTHETIC_AGENT_KIND,
      model_id: SYNTHETIC_MODEL_ID,
      effort_id: SYNTHETIC_EFFORT_ID,
      target_mode: "current-branch",
      completion: "accepted",
      message: "Follow-up after prior commit",
    },
  );
  assert.equal(queued.ok, true);
  assert.equal(queued.json.queued, true);

  // Release Turn 1 so it commits normally and finishes.
  releaseTurn1.resolve();
  const turn1Result = await turn1Promise;
  assert.equal(turn1Result.ok, true);
  assert.ok(committedHead);

  // Wait for queued Follow-up #1 to drain, complete, and settle its queue receipt.
  const settled = await waitFor(async () => {
    const read = await host.read({ conversationId: SYNTHETIC_THREAD_ID, childId });
    const msgs = read.json?.child?.messages ?? read.json?.messages ?? [];
    const hasReply = msgs.some((m) => m.actor === "agent" && m.text === "reply-2");
    const recentState = read.json?.followUps?.recent?.[0]?.state;
    return hasReply && recentState === "delivered" ? read.json : null;
  });
  assert.ok(settled, "queued follow-up should dispatch and receive reply after normal prior-turn commit");
  assert.equal(promptsReceived.length, 2);
  assert.match(promptsReceived[1].text, /^Follow-up after prior commit/);
  assert.equal(settled.followUps?.recent?.[0]?.state, "delivered");
});

test("queued current-checkout follow-up (settled) succeeds after prior turn commits normally", async (t) => {
  const turn1Entered = deferred();
  const releaseTurn1 = deferred();

  const { repoDir, host, promptsReceived, activeRef } = await setupHarness(t, {
    async onFirstTurn() {
      turn1Entered.resolve();
      await releaseTurn1.promise;
      await commitFile(repoDir, "work-settled.txt", "turn 1 work\n", "normal prior turn commit");
      return {
        messages: [{ actor: "agent", messageId: "reply-t1-accepted", text: "Turn 1 committed cleanly." }],
        terminalSummary: { outcome: "COMPLETE", completeness: "COMPLETE", reason: "END_TURN" },
        turnComplete: true,
        cleanupComplete: true,
        sessionClosed: false,
      };
    },
  });

  const turn1Promise = dispatchNative(
    host,
    makeOrigin({ callId: "call-s1", cwd: repoDir, activeRef }),
    {
      agent_kind: SYNTHETIC_AGENT_KIND,
      model_id: SYNTHETIC_MODEL_ID,
      effort_id: SYNTHETIC_EFFORT_ID,
      target_mode: "current-branch",
      purpose_label: "Current checkout writer settled",
      message: "Turn 1",
    },
  );
  await awaitTurnEntry(turn1Promise, turn1Entered.promise);

  const childId = (await host.list({ conversationId: SYNTHETIC_THREAD_ID })).json.children[0].childId;

  const followUpPromise = dispatchNative(
    host,
    makeOrigin({ callId: "call-s2", cwd: repoDir, activeRef }),
    {
      child_id: childId,
      agent_kind: SYNTHETIC_AGENT_KIND,
      model_id: SYNTHETIC_MODEL_ID,
      effort_id: SYNTHETIC_EFFORT_ID,
      target_mode: "current-branch",
      completion: "settled",
      message: "Settled follow-up after commit",
    },
  );

  // Give queue admission a moment to enqueue before releasing Turn 1.
  await waitFor(async () => {
    const read = await host.read({ conversationId: SYNTHETIC_THREAD_ID, childId });
    return (read.json?.followUps?.queueLength ?? 0) === 1;
  });

  releaseTurn1.resolve();
  const [turn1Result, followUpResult] = await Promise.all([turn1Promise, followUpPromise]);
  assert.equal(turn1Result.ok, true);
  assert.equal(followUpResult.ok, true);
  assert.equal(promptsReceived.length, 2);
});

test("queued current-checkout follow-up rejects branch switch even with descendant commit", async (t) => {
  const turn1Entered = deferred();
  const releaseTurn1 = deferred();

  const { repoDir, host, promptsReceived, activeRef } = await setupHarness(t, {
    async onFirstTurn() {
      turn1Entered.resolve();
      await releaseTurn1.promise;
      await runGit(repoDir, ["checkout", "-b", "switched-branch"]);
      await commitFile(repoDir, "branch.txt", "switched\n", "commit on switched branch");
      return {
        messages: [{ actor: "agent", messageId: "reply-t1-branch", text: "Switched branch." }],
        terminalSummary: { outcome: "COMPLETE", completeness: "COMPLETE", reason: "END_TURN" },
        turnComplete: true,
        cleanupComplete: true,
        sessionClosed: false,
      };
    },
  });

  const turn1Promise = dispatchNative(
    host,
    makeOrigin({ callId: "call-b1", cwd: repoDir, activeRef }),
    {
      agent_kind: SYNTHETIC_AGENT_KIND,
      model_id: SYNTHETIC_MODEL_ID,
      effort_id: SYNTHETIC_EFFORT_ID,
      target_mode: "current-branch",
      purpose_label: "Branch switch test",
      message: "Turn 1",
    },
  );
  await awaitTurnEntry(turn1Promise, turn1Entered.promise);
  const childId = (await host.list({ conversationId: SYNTHETIC_THREAD_ID })).json.children[0].childId;

  const queued = await dispatchNative(
    host,
    makeOrigin({ callId: "call-b2", cwd: repoDir, activeRef }),
    {
      child_id: childId,
      agent_kind: SYNTHETIC_AGENT_KIND,
      model_id: SYNTHETIC_MODEL_ID,
      effort_id: SYNTHETIC_EFFORT_ID,
      target_mode: "current-branch",
      completion: "accepted",
      message: "Should be rejected after branch switch",
    },
  );
  assert.equal(queued.ok, true);
  assert.equal(queued.json.queued, true);

  releaseTurn1.resolve();
  await turn1Promise;

  const failed = await waitFor(async () => {
    const read = await host.read({ conversationId: SYNTHETIC_THREAD_ID, childId });
    const row = read.json?.followUps?.recent?.[0];
    return row?.state === "failed" ? row : null;
  });
  assert.ok(failed, "queued follow-up must fail on branch switch");
  assert.equal(failed.delivery, "not-dispatched");
  assert.match(failed.reason, /authenticated current checkout changed during verification/);
  assert.equal(promptsReceived.length, 1);
});

test("queued current-checkout follow-up rejects history rewrite (amend) on same branch", async (t) => {
  const turn1Entered = deferred();
  const releaseTurn1 = deferred();

  const { repoDir, host, promptsReceived, activeRef } = await setupHarness(t, {
    async onFirstTurn() {
      turn1Entered.resolve();
      await releaseTurn1.promise;
      await writeFile(path.join(repoDir, "README.md"), "rewritten\n", "utf8");
      await runGit(repoDir, ["add", "README.md"]);
      await runGit(repoDir, ["commit", "--amend", "-m", "amended root commit"]);
      return {
        messages: [{ actor: "agent", messageId: "reply-t1-amend", text: "Amended commit." }],
        terminalSummary: { outcome: "COMPLETE", completeness: "COMPLETE", reason: "END_TURN" },
        turnComplete: true,
        cleanupComplete: true,
        sessionClosed: false,
      };
    },
  });

  const turn1Promise = dispatchNative(
    host,
    makeOrigin({ callId: "call-r1", cwd: repoDir, activeRef }),
    {
      agent_kind: SYNTHETIC_AGENT_KIND,
      model_id: SYNTHETIC_MODEL_ID,
      effort_id: SYNTHETIC_EFFORT_ID,
      target_mode: "current-branch",
      purpose_label: "Rewrite test",
      message: "Turn 1",
    },
  );
  await awaitTurnEntry(turn1Promise, turn1Entered.promise);
  const childId = (await host.list({ conversationId: SYNTHETIC_THREAD_ID })).json.children[0].childId;

  const queued = await dispatchNative(
    host,
    makeOrigin({ callId: "call-r2", cwd: repoDir, activeRef }),
    {
      child_id: childId,
      agent_kind: SYNTHETIC_AGENT_KIND,
      model_id: SYNTHETIC_MODEL_ID,
      effort_id: SYNTHETIC_EFFORT_ID,
      target_mode: "current-branch",
      completion: "accepted",
      message: "Should be rejected after amend",
    },
  );
  assert.equal(queued.ok, true);
  assert.equal(queued.json.queued, true);

  releaseTurn1.resolve();
  await turn1Promise;

  const failed = await waitFor(async () => {
    const read = await host.read({ conversationId: SYNTHETIC_THREAD_ID, childId });
    const row = read.json?.followUps?.recent?.[0];
    return row?.state === "failed" ? row : null;
  });
  assert.ok(failed, "queued follow-up must fail on history rewrite");
  assert.equal(failed.delivery, "not-dispatched");
  assert.match(failed.reason, /authenticated current checkout changed during verification/);
  assert.equal(promptsReceived.length, 1);
});

test("queued current-checkout follow-up rejects checkout directory replacement", async (t) => {
  const turn1Entered = deferred();
  const releaseTurn1 = deferred();

  const { tmpDir, repoDir, host, promptsReceived, activeRef } = await setupHarness(t, {
    async onFirstTurn() {
      turn1Entered.resolve();
      await releaseTurn1.promise;
      await commitFile(repoDir, "legit.txt", "ok\n", "commit before replacement");
      const movedAside = path.join(tmpDir, "checkout-old");
      const replacement = path.join(tmpDir, "checkout-copy");
      await cp(repoDir, replacement, { recursive: true });
      await rename(repoDir, movedAside);
      await rename(replacement, repoDir);
      return {
        messages: [{ actor: "agent", messageId: "reply-t1-replace", text: "Replaced directory." }],
        terminalSummary: { outcome: "COMPLETE", completeness: "COMPLETE", reason: "END_TURN" },
        turnComplete: true,
        cleanupComplete: true,
        sessionClosed: false,
      };
    },
  });

  const turn1Promise = dispatchNative(
    host,
    makeOrigin({ callId: "call-rep1", cwd: repoDir, activeRef }),
    {
      agent_kind: SYNTHETIC_AGENT_KIND,
      model_id: SYNTHETIC_MODEL_ID,
      effort_id: SYNTHETIC_EFFORT_ID,
      target_mode: "current-branch",
      purpose_label: "Replacement test",
      message: "Turn 1",
    },
  );
  await awaitTurnEntry(turn1Promise, turn1Entered.promise);
  const childId = (await host.list({ conversationId: SYNTHETIC_THREAD_ID })).json.children[0].childId;

  const queued = await dispatchNative(
    host,
    makeOrigin({ callId: "call-rep2", cwd: repoDir, activeRef }),
    {
      child_id: childId,
      agent_kind: SYNTHETIC_AGENT_KIND,
      model_id: SYNTHETIC_MODEL_ID,
      effort_id: SYNTHETIC_EFFORT_ID,
      target_mode: "current-branch",
      completion: "accepted",
      message: "Should be rejected after checkout replacement",
    },
  );
  assert.equal(queued.ok, true);
  assert.equal(queued.json.queued, true);

  releaseTurn1.resolve();
  await turn1Promise;

  const failed = await waitFor(async () => {
    const read = await host.read({ conversationId: SYNTHETIC_THREAD_ID, childId });
    const row = read.json?.followUps?.recent?.[0];
    return row?.state === "failed" ? row : null;
  });
  assert.ok(failed, "queued follow-up must fail on checkout directory replacement");
  assert.equal(failed.delivery, "not-dispatched");
  assert.match(failed.reason, /authenticated current checkout changed during verification/);
  assert.equal(promptsReceived.length, 1);
});

test("queued current-checkout follow-up rejects unresolved prior turn failure even after forward commit", async (t) => {
  const turn1Entered = deferred();
  const releaseTurn1 = deferred();

  const { repoDir, host, promptsReceived, activeRef } = await setupHarness(t, {
    async onFirstTurn() {
      turn1Entered.resolve();
      await releaseTurn1.promise;
      await commitFile(repoDir, "partial.txt", "partial\n", "commit before failure");
      return {
        messages: [],
        sessionRetained: true,
        cleanupComplete: true,
        terminalSummary: {
          outcome: "FAILED",
          completeness: "INCOMPLETE",
          reason: "TURN_FAILED",
          failure: { message: "synthetic turn failure" },
        },
      };
    },
  });

  const turn1Promise = dispatchNative(
    host,
    makeOrigin({ callId: "call-u1", cwd: repoDir, activeRef }),
    {
      agent_kind: SYNTHETIC_AGENT_KIND,
      model_id: SYNTHETIC_MODEL_ID,
      effort_id: SYNTHETIC_EFFORT_ID,
      target_mode: "current-branch",
      purpose_label: "Unresolved prior turn test",
      message: "Turn 1",
    },
  );
  await awaitTurnEntry(turn1Promise, turn1Entered.promise);
  const childId = (await host.list({ conversationId: SYNTHETIC_THREAD_ID })).json.children[0].childId;

  const queued = await dispatchNative(
    host,
    makeOrigin({ callId: "call-u2", cwd: repoDir, activeRef }),
    {
      child_id: childId,
      agent_kind: SYNTHETIC_AGENT_KIND,
      model_id: SYNTHETIC_MODEL_ID,
      effort_id: SYNTHETIC_EFFORT_ID,
      target_mode: "current-branch",
      completion: "accepted",
      message: "Should be rejected when prior turn failed",
    },
  );
  assert.equal(queued.ok, true);
  assert.equal(queued.json.queued, true);

  releaseTurn1.resolve();
  await turn1Promise;

  const failed = await waitFor(async () => {
    const read = await host.read({ conversationId: SYNTHETIC_THREAD_ID, childId });
    const row = read.json?.followUps?.recent?.[0];
    return row?.state === "failed" ? row : null;
  });
  assert.ok(failed, "queued follow-up must fail when prior turn did not settle cleanly");
  assert.equal(failed.delivery, "not-dispatched");
  assert.match(failed.reason, /authenticated current checkout changed during verification/);
  assert.equal(promptsReceived.length, 1);
});

test("queued current-checkout follow-up rejects in-progress git merge state", async (t) => {
  const turn1Entered = deferred();
  const releaseTurn1 = deferred();

  const { repoDir, host, promptsReceived, activeRef } = await setupHarness(t, {
    async onFirstTurn() {
      turn1Entered.resolve();
      await releaseTurn1.promise;
      const head = await commitFile(repoDir, "merge-wip.txt", "wip\n", "commit before unfinished merge");
      await writeFile(path.join(repoDir, ".git", "MERGE_HEAD"), `${head}\n`, "utf8");
      return {
        messages: [{ actor: "agent", messageId: "reply-t1-merge", text: "Left merge in progress." }],
        terminalSummary: { outcome: "COMPLETE", completeness: "COMPLETE", reason: "END_TURN" },
        turnComplete: true,
        cleanupComplete: true,
        sessionClosed: false,
      };
    },
  });

  const turn1Promise = dispatchNative(
    host,
    makeOrigin({ callId: "call-m1", cwd: repoDir, activeRef }),
    {
      agent_kind: SYNTHETIC_AGENT_KIND,
      model_id: SYNTHETIC_MODEL_ID,
      effort_id: SYNTHETIC_EFFORT_ID,
      target_mode: "current-branch",
      purpose_label: "Merge state test",
      message: "Turn 1",
    },
  );
  await awaitTurnEntry(turn1Promise, turn1Entered.promise);
  const childId = (await host.list({ conversationId: SYNTHETIC_THREAD_ID })).json.children[0].childId;

  const queued = await dispatchNative(
    host,
    makeOrigin({ callId: "call-m2", cwd: repoDir, activeRef }),
    {
      child_id: childId,
      agent_kind: SYNTHETIC_AGENT_KIND,
      model_id: SYNTHETIC_MODEL_ID,
      effort_id: SYNTHETIC_EFFORT_ID,
      target_mode: "current-branch",
      completion: "accepted",
      message: "Should be rejected when MERGE_HEAD exists",
    },
  );
  assert.equal(queued.ok, true);

  releaseTurn1.resolve();
  await turn1Promise;

  const failed = await waitFor(async () => {
    const read = await host.read({ conversationId: SYNTHETIC_THREAD_ID, childId });
    const row = read.json?.followUps?.recent?.[0];
    return row?.state === "failed" ? row : null;
  });
  assert.ok(failed, "queued follow-up must fail when git merge is in progress");
  assert.equal(failed.delivery, "not-dispatched");
  assert.match(failed.reason, /authenticated current checkout changed during verification/);
  assert.equal(promptsReceived.length, 1);
});

test("queued current-checkout follow-up rejects overlapping active writer on same checkout", async (t) => {
  const writer1Entered = deferred();
  const releaseWriter1 = deferred();
  const writer2Entered = deferred();
  const releaseWriter2 = deferred();

  let writerCount = 0;
  const { repoDir, host, promptsReceived, activeRef } = await setupHarness(t, {
    async onFirstTurn() {
      writer1Entered.resolve();
      await releaseWriter1.promise;
      await commitFile(repoDir, "overlap.txt", "writer 1\n", "writer 1 commit");
      return {
        messages: [{ actor: "agent", messageId: "reply-w1", text: "Writer 1 done." }],
        terminalSummary: { outcome: "COMPLETE", completeness: "COMPLETE", reason: "END_TURN" },
        turnComplete: true,
        cleanupComplete: true,
        sessionClosed: false,
      };
    },
    async onSecondTurn() {
      writerCount += 1;
      if (writerCount === 1) {
        writer2Entered.resolve();
        await releaseWriter2.promise;
      }
      return {
        messages: [{ actor: "agent", messageId: `reply-w2-${writerCount}`, text: "Writer 2 done." }],
        terminalSummary: { outcome: "COMPLETE", completeness: "COMPLETE", reason: "END_TURN" },
        turnComplete: true,
        cleanupComplete: true,
        sessionClosed: false,
      };
    },
  });

  // Start Writer 1 on the current checkout.
  const writer1Promise = dispatchNative(
    host,
    makeOrigin({ callId: "call-ov1", cwd: repoDir, activeRef }),
    {
      agent_kind: SYNTHETIC_AGENT_KIND,
      model_id: SYNTHETIC_MODEL_ID,
      effort_id: SYNTHETIC_EFFORT_ID,
      target_mode: "current-branch",
      purpose_label: "Writer 1",
      message: "Writer 1 turn",
    },
  );
  await awaitTurnEntry(writer1Promise, writer1Entered.promise);
  const child1Id = (await host.list({ conversationId: SYNTHETIC_THREAD_ID })).json.children[0].childId;

  // Start an overlapping Writer 2 on the same current checkout.
  const writer2Promise = dispatchNative(
    host,
    makeOrigin({ callId: "call-ov2", cwd: repoDir, activeRef }),
    {
      agent_kind: SYNTHETIC_AGENT_KIND,
      model_id: SYNTHETIC_MODEL_ID,
      effort_id: SYNTHETIC_EFFORT_ID,
      target_mode: "current-branch",
      purpose_label: "Writer 2",
      message: "Writer 2 overlapping turn",
    },
  );
  await awaitTurnEntry(writer2Promise, writer2Entered.promise);

  // Queue follow-up on Writer 1 while Writer 2 is active on the same checkout.
  const queued = await dispatchNative(
    host,
    makeOrigin({ callId: "call-ov3", cwd: repoDir, activeRef }),
    {
      child_id: child1Id,
      agent_kind: SYNTHETIC_AGENT_KIND,
      model_id: SYNTHETIC_MODEL_ID,
      effort_id: SYNTHETIC_EFFORT_ID,
      target_mode: "current-branch",
      completion: "accepted",
      message: "Should be rejected while Writer 2 overlaps",
    },
  );
  assert.equal(queued.ok, true);

  // Release Writer 1 (commits and finishes) while Writer 2 is STILL running.
  releaseWriter1.resolve();
  await writer1Promise;

  const failed = await waitFor(async () => {
    const read = await host.read({ conversationId: SYNTHETIC_THREAD_ID, childId: child1Id });
    const row = read.json?.followUps?.recent?.[0];
    return row?.state === "failed" ? row : null;
  });
  assert.ok(failed, "queued follow-up must fail when another writer overlaps the same current checkout");
  assert.equal(failed.delivery, "not-dispatched");
  assert.match(failed.reason, /authenticated current checkout changed during verification/);
  // Only Writer 1's turn 1 and Writer 2's turn 1 ran; Writer 1's follow-up was never sent.
  assert.equal(promptsReceived.length, 2);

  releaseWriter2.resolve();
  await writer2Promise;
});

test("fresh non-queued current-checkout send still fails closed if HEAD moves during verification", async (t) => {
  const { repoDir, host, promptsReceived, activeRef } = await setupHarness(t);

  // Use a custom origin whose resolve returns H0 initially, and immediately
  // advance HEAD before nativeSend verifies the checkout.
  let readCount = 0;
  const baseOrigin = makeOrigin({ callId: "call-fresh-race", cwd: repoDir, activeRef });
  const racingOrigin = {
    ...baseOrigin,
    async readThread(id) {
      readCount += 1;
      // On the third readThread call (inside authorizeDirectBranch's assertCheckout),
      // simulate an external overlapping commit advancing HEAD mid-verification.
      if (readCount === 3) {
        await commitFile(repoDir, "race.txt", "external race\n", "overlapping write during fresh send");
      }
      return baseOrigin.readThread(id);
    },
  };

  const result = await dispatchNative(host, racingOrigin, {
    agent_kind: SYNTHETIC_AGENT_KIND,
    model_id: SYNTHETIC_MODEL_ID,
    effort_id: SYNTHETIC_EFFORT_ID,
    target_mode: "current-branch",
    purpose_label: "Fresh send race test",
    message: "Fresh send must reject HEAD change during verification",
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /authenticated current checkout changed during verification/);
  assert.equal(promptsReceived.length, 0);
});

test("queued current-checkout follow-up rejects detached HEAD even on descendant commit", async (t) => {
  const turn1Entered = deferred();
  const releaseTurn1 = deferred();

  const { repoDir, host, promptsReceived, activeRef } = await setupHarness(t, {
    async onFirstTurn() {
      turn1Entered.resolve();
      await releaseTurn1.promise;
      const head = await commitFile(repoDir, "detach.txt", "before detach\n", "commit before detach");
      await runGit(repoDir, ["checkout", "--detach", head]);
      return {
        messages: [{ actor: "agent", messageId: "reply-t1-detach", text: "Detached HEAD." }],
        terminalSummary: { outcome: "COMPLETE", completeness: "COMPLETE", reason: "END_TURN" },
        turnComplete: true,
        cleanupComplete: true,
        sessionClosed: false,
      };
    },
  });

  const turn1Promise = dispatchNative(
    host,
    makeOrigin({ callId: "call-det1", cwd: repoDir, activeRef }),
    {
      agent_kind: SYNTHETIC_AGENT_KIND,
      model_id: SYNTHETIC_MODEL_ID,
      effort_id: SYNTHETIC_EFFORT_ID,
      target_mode: "current-branch",
      purpose_label: "Detached HEAD test",
      message: "Turn 1",
    },
  );
  await awaitTurnEntry(turn1Promise, turn1Entered.promise);
  const childId = (await host.list({ conversationId: SYNTHETIC_THREAD_ID })).json.children[0].childId;

  const queued = await dispatchNative(
    host,
    makeOrigin({ callId: "call-det2", cwd: repoDir, activeRef }),
    {
      child_id: childId,
      agent_kind: SYNTHETIC_AGENT_KIND,
      model_id: SYNTHETIC_MODEL_ID,
      effort_id: SYNTHETIC_EFFORT_ID,
      target_mode: "current-branch",
      completion: "accepted",
      message: "Should be rejected after HEAD detach",
    },
  );
  assert.equal(queued.ok, true);

  releaseTurn1.resolve();
  await turn1Promise;

  const failed = await waitFor(async () => {
    const read = await host.read({ conversationId: SYNTHETIC_THREAD_ID, childId });
    const row = read.json?.followUps?.recent?.[0];
    return row?.state === "failed" ? row : null;
  });
  assert.ok(failed, "queued follow-up must fail when HEAD becomes detached");
  assert.equal(failed.delivery, "not-dispatched");
  assert.match(failed.reason, /authenticated current checkout changed during verification/);
  assert.equal(promptsReceived.length, 1);
});

test("queued current-checkout follow-up rejects same-HEAD branch switch without commit (Finding 1)", async (t) => {
  const turn1Entered = deferred();
  const releaseTurn1 = deferred();

  const { repoDir, host, promptsReceived, activeRef } = await setupHarness(t, {
    async onFirstTurn() {
      turn1Entered.resolve();
      await releaseTurn1.promise;
      await runGit(repoDir, ["checkout", "-b", "same-head-branch"]);
      return {
        messages: [{ actor: "agent", messageId: "reply-same-branch", text: "Switched branch at same HEAD." }],
        terminalSummary: { outcome: "COMPLETE", completeness: "COMPLETE", reason: "END_TURN" },
        turnComplete: true,
        cleanupComplete: true,
        sessionClosed: false,
      };
    },
  });

  const turn1Promise = dispatchNative(
    host,
    makeOrigin({ callId: "call-shb1", cwd: repoDir, activeRef }),
    {
      agent_kind: SYNTHETIC_AGENT_KIND,
      model_id: SYNTHETIC_MODEL_ID,
      effort_id: SYNTHETIC_EFFORT_ID,
      target_mode: "current-branch",
      purpose_label: "Same-HEAD branch switch test",
      message: "Turn 1",
    },
  );
  await awaitTurnEntry(turn1Promise, turn1Entered.promise);
  const childId = (await host.list({ conversationId: SYNTHETIC_THREAD_ID })).json.children[0].childId;

  const queued = await dispatchNative(
    host,
    makeOrigin({ callId: "call-shb2", cwd: repoDir, activeRef }),
    {
      child_id: childId,
      agent_kind: SYNTHETIC_AGENT_KIND,
      model_id: SYNTHETIC_MODEL_ID,
      effort_id: SYNTHETIC_EFFORT_ID,
      target_mode: "current-branch",
      completion: "accepted",
      message: "Must fail after same-HEAD branch switch",
    },
  );
  assert.equal(queued.ok, true);

  releaseTurn1.resolve();
  await turn1Promise;

  const failed = await waitFor(async () => {
    const read = await host.read({ conversationId: SYNTHETIC_THREAD_ID, childId });
    const row = read.json?.followUps?.recent?.[0];
    return row?.state === "failed" ? row : null;
  });
  assert.ok(failed, "queued follow-up must fail on same-HEAD branch switch");
  assert.equal(failed.delivery, "not-dispatched");
  assert.match(failed.reason, /authenticated current checkout changed during verification/);
  assert.equal(promptsReceived.length, 1);
});

test("queued current-checkout follow-up rejects same-HEAD detached HEAD without commit (Finding 1)", async (t) => {
  const turn1Entered = deferred();
  const releaseTurn1 = deferred();

  const { repoDir, host, promptsReceived, activeRef } = await setupHarness(t, {
    async onFirstTurn() {
      turn1Entered.resolve();
      await releaseTurn1.promise;
      await runGit(repoDir, ["checkout", "--detach", "HEAD"]);
      return {
        messages: [{ actor: "agent", messageId: "reply-same-detach", text: "Detached at same HEAD." }],
        terminalSummary: { outcome: "COMPLETE", completeness: "COMPLETE", reason: "END_TURN" },
        turnComplete: true,
        cleanupComplete: true,
        sessionClosed: false,
      };
    },
  });

  const turn1Promise = dispatchNative(
    host,
    makeOrigin({ callId: "call-shd1", cwd: repoDir, activeRef }),
    {
      agent_kind: SYNTHETIC_AGENT_KIND,
      model_id: SYNTHETIC_MODEL_ID,
      effort_id: SYNTHETIC_EFFORT_ID,
      target_mode: "current-branch",
      purpose_label: "Same-HEAD detach test",
      message: "Turn 1",
    },
  );
  await awaitTurnEntry(turn1Promise, turn1Entered.promise);
  const childId = (await host.list({ conversationId: SYNTHETIC_THREAD_ID })).json.children[0].childId;

  const queued = await dispatchNative(
    host,
    makeOrigin({ callId: "call-shd2", cwd: repoDir, activeRef }),
    {
      child_id: childId,
      agent_kind: SYNTHETIC_AGENT_KIND,
      model_id: SYNTHETIC_MODEL_ID,
      effort_id: SYNTHETIC_EFFORT_ID,
      target_mode: "current-branch",
      completion: "accepted",
      message: "Must fail after same-HEAD detach",
    },
  );
  assert.equal(queued.ok, true);

  releaseTurn1.resolve();
  await turn1Promise;

  const failed = await waitFor(async () => {
    const read = await host.read({ conversationId: SYNTHETIC_THREAD_ID, childId });
    const row = read.json?.followUps?.recent?.[0];
    return row?.state === "failed" ? row : null;
  });
  assert.ok(failed, "queued follow-up must fail on same-HEAD detached HEAD");
  assert.equal(failed.delivery, "not-dispatched");
  assert.match(failed.reason, /authenticated current checkout changed during verification/);
  assert.equal(promptsReceived.length, 1);
});

test("queued current-checkout follow-up rejects same-HEAD conflicted MERGE_HEAD without commit (Finding 1)", async (t) => {
  const turn1Entered = deferred();
  const releaseTurn1 = deferred();

  const { repoDir, host, promptsReceived, activeRef } = await setupHarness(t, {
    async onFirstTurn() {
      turn1Entered.resolve();
      await releaseTurn1.promise;
      const head = await runGit(repoDir, ["rev-parse", "HEAD"]);
      await writeFile(path.join(repoDir, ".git", "MERGE_HEAD"), `${head}\n`, "utf8");
      return {
        messages: [{ actor: "agent", messageId: "reply-same-merge", text: "Conflicted merge at same HEAD." }],
        terminalSummary: { outcome: "COMPLETE", completeness: "COMPLETE", reason: "END_TURN" },
        turnComplete: true,
        cleanupComplete: true,
        sessionClosed: false,
      };
    },
  });

  const turn1Promise = dispatchNative(
    host,
    makeOrigin({ callId: "call-shm1", cwd: repoDir, activeRef }),
    {
      agent_kind: SYNTHETIC_AGENT_KIND,
      model_id: SYNTHETIC_MODEL_ID,
      effort_id: SYNTHETIC_EFFORT_ID,
      target_mode: "current-branch",
      purpose_label: "Same-HEAD merge conflict test",
      message: "Turn 1",
    },
  );
  await awaitTurnEntry(turn1Promise, turn1Entered.promise);
  const childId = (await host.list({ conversationId: SYNTHETIC_THREAD_ID })).json.children[0].childId;

  const queued = await dispatchNative(
    host,
    makeOrigin({ callId: "call-shm2", cwd: repoDir, activeRef }),
    {
      child_id: childId,
      agent_kind: SYNTHETIC_AGENT_KIND,
      model_id: SYNTHETIC_MODEL_ID,
      effort_id: SYNTHETIC_EFFORT_ID,
      target_mode: "current-branch",
      completion: "accepted",
      message: "Must fail with conflicted MERGE_HEAD at same HEAD",
    },
  );
  assert.equal(queued.ok, true);

  releaseTurn1.resolve();
  await turn1Promise;

  const failed = await waitFor(async () => {
    const read = await host.read({ conversationId: SYNTHETIC_THREAD_ID, childId });
    const row = read.json?.followUps?.recent?.[0];
    return row?.state === "failed" ? row : null;
  });
  assert.ok(failed, "queued follow-up must fail on same-HEAD MERGE_HEAD");
  assert.equal(failed.delivery, "not-dispatched");
  assert.match(failed.reason, /authenticated current checkout changed during verification/);
  assert.equal(promptsReceived.length, 1);
});

test("queued current-checkout follow-up rejects cross-task overlapping active writer (Finding 2)", async (t) => {
  const writer1Entered = deferred();
  const releaseWriter1 = deferred();
  const writer2Entered = deferred();
  const releaseWriter2 = deferred();

  let secondCall = 0;
  const { repoDir, host, promptsReceived, activeRef, grantThread } = await setupHarness(t, {
    async onFirstTurn() {
      writer1Entered.resolve();
      await releaseWriter1.promise;
      await commitFile(repoDir, "xtask-active.txt", "task 1\n", "task 1 commit");
      return {
        messages: [{ actor: "agent", messageId: "reply-xt-a1", text: "Task 1 writer done." }],
        terminalSummary: { outcome: "COMPLETE", completeness: "COMPLETE", reason: "END_TURN" },
        turnComplete: true,
        cleanupComplete: true,
        sessionClosed: false,
      };
    },
    async onSecondTurn() {
      secondCall += 1;
      if (secondCall === 1) {
        writer2Entered.resolve();
        await releaseWriter2.promise;
      }
      return {
        messages: [{ actor: "agent", messageId: `reply-xt-a2-${secondCall}`, text: "Task 2 writer done." }],
        terminalSummary: { outcome: "COMPLETE", completeness: "COMPLETE", reason: "END_TURN" },
        turnComplete: true,
        cleanupComplete: true,
        sessionClosed: false,
      };
    },
  });

  await grantThread(SYNTHETIC_THREAD_2_ID, "turn-2");

  const writer1Promise = dispatchNative(
    host,
    makeOrigin({ threadId: SYNTHETIC_THREAD_ID, turnId: "turn-1", callId: "call-xta1", cwd: repoDir, activeRef }),
    {
      agent_kind: SYNTHETIC_AGENT_KIND,
      model_id: SYNTHETIC_MODEL_ID,
      effort_id: SYNTHETIC_EFFORT_ID,
      target_mode: "current-branch",
      purpose_label: "Task 1 Writer",
      message: "Task 1 turn",
    },
  );
  await awaitTurnEntry(writer1Promise, writer1Entered.promise);
  const child1Id = (await host.list({ conversationId: SYNTHETIC_THREAD_ID })).json.children[0].childId;

  const writer2Promise = dispatchNative(
    host,
    makeOrigin({ threadId: SYNTHETIC_THREAD_2_ID, turnId: "turn-2", callId: "call-xta2", cwd: repoDir, activeRef }),
    {
      agent_kind: SYNTHETIC_AGENT_KIND,
      model_id: SYNTHETIC_MODEL_ID,
      effort_id: SYNTHETIC_EFFORT_ID,
      target_mode: "current-branch",
      purpose_label: "Task 2 Writer",
      message: "Task 2 overlapping turn",
    },
  );
  await awaitTurnEntry(writer2Promise, writer2Entered.promise);

  const queued = await dispatchNative(
    host,
    makeOrigin({ threadId: SYNTHETIC_THREAD_ID, turnId: "turn-1", callId: "call-xta3", cwd: repoDir, activeRef }),
    {
      child_id: child1Id,
      agent_kind: SYNTHETIC_AGENT_KIND,
      model_id: SYNTHETIC_MODEL_ID,
      effort_id: SYNTHETIC_EFFORT_ID,
      target_mode: "current-branch",
      completion: "accepted",
      message: "Must fail while Task 2 writer is active",
    },
  );
  assert.equal(queued.ok, true);

  releaseWriter1.resolve();
  await writer1Promise;

  const failed = await waitFor(async () => {
    const read = await host.read({ conversationId: SYNTHETIC_THREAD_ID, childId: child1Id });
    const row = read.json?.followUps?.recent?.[0];
    return row?.state === "failed" ? row : null;
  });
  assert.ok(failed, "queued follow-up must fail while a cross-task writer is active on the same checkout");
  assert.equal(failed.delivery, "not-dispatched");
  assert.match(failed.reason, /authenticated current checkout changed during verification/);
  assert.equal(promptsReceived.length, 2);

  releaseWriter2.resolve();
  await writer2Promise;
});

test("queued current-checkout follow-up rejects cross-task writer with unresolved retained failure (Finding 2)", async (t) => {
  const writer1Entered = deferred();
  const releaseWriter1 = deferred();

  let secondCall = 0;
  const { repoDir, host, promptsReceived, activeRef, grantThread } = await setupHarness(t, {
    async onFirstTurn() {
      writer1Entered.resolve();
      await releaseWriter1.promise;
      await commitFile(repoDir, "xtask-failed.txt", "task 1\n", "task 1 commit");
      return {
        messages: [{ actor: "agent", messageId: "reply-xt-f1", text: "Task 1 writer done." }],
        terminalSummary: { outcome: "COMPLETE", completeness: "COMPLETE", reason: "END_TURN" },
        turnComplete: true,
        cleanupComplete: true,
        sessionClosed: false,
      };
    },
    async onSecondTurn() {
      secondCall += 1;
      return {
        messages: [],
        sessionRetained: true,
        cleanupComplete: true,
        sessionClosed: false,
        terminalSummary: {
          outcome: "FAILED",
          completeness: "INCOMPLETE",
          reason: "TURN_FAILED",
          failure: { message: "cross-task writer failed" },
        },
      };
    },
  });

  await grantThread(SYNTHETIC_THREAD_2_ID, "turn-2");

  const writer1Promise = dispatchNative(
    host,
    makeOrigin({ threadId: SYNTHETIC_THREAD_ID, turnId: "turn-1", callId: "call-xtf1", cwd: repoDir, activeRef }),
    {
      agent_kind: SYNTHETIC_AGENT_KIND,
      model_id: SYNTHETIC_MODEL_ID,
      effort_id: SYNTHETIC_EFFORT_ID,
      target_mode: "current-branch",
      purpose_label: "Task 1 Writer",
      message: "Task 1 turn",
    },
  );
  await awaitTurnEntry(writer1Promise, writer1Entered.promise);
  const child1Id = (await host.list({ conversationId: SYNTHETIC_THREAD_ID })).json.children[0].childId;

  // Start and settle Task 2 writer with a retained failure on the same checkout.
  const writer2Result = await dispatchNative(
    host,
    makeOrigin({ threadId: SYNTHETIC_THREAD_2_ID, turnId: "turn-2", callId: "call-xtf2", cwd: repoDir, activeRef }),
    {
      agent_kind: SYNTHETIC_AGENT_KIND,
      model_id: SYNTHETIC_MODEL_ID,
      effort_id: SYNTHETIC_EFFORT_ID,
      target_mode: "current-branch",
      purpose_label: "Task 2 Failing Writer",
      message: "Task 2 failing turn",
    },
  );
  assert.equal(writer2Result.ok, false);

  const queued = await dispatchNative(
    host,
    makeOrigin({ threadId: SYNTHETIC_THREAD_ID, turnId: "turn-1", callId: "call-xtf3", cwd: repoDir, activeRef }),
    {
      child_id: child1Id,
      agent_kind: SYNTHETIC_AGENT_KIND,
      model_id: SYNTHETIC_MODEL_ID,
      effort_id: SYNTHETIC_EFFORT_ID,
      target_mode: "current-branch",
      completion: "accepted",
      message: "Must fail while cross-task writer has unresolved retained failure",
    },
  );
  assert.equal(queued.ok, true);

  releaseWriter1.resolve();
  await writer1Promise;

  const failed = await waitFor(async () => {
    const read = await host.read({ conversationId: SYNTHETIC_THREAD_ID, childId: child1Id });
    const row = read.json?.followUps?.recent?.[0];
    return row?.state === "failed" ? row : null;
  });
  assert.ok(failed, "queued follow-up must fail when a cross-task writer has unresolved retained failure");
  assert.equal(failed.delivery, "not-dispatched");
  assert.match(failed.reason, /authenticated current checkout changed during verification/);
  assert.equal(promptsReceived.length, 2);
});

test("queued current-checkout follow-up succeeds when another cross-task writer on the same checkout is cleanly idle (Finding 2)", async (t) => {
  const writer1Entered = deferred();
  const releaseWriter1 = deferred();

  let turnCounter = 0;
  const { repoDir, host, promptsReceived, activeRef, grantThread } = await setupHarness(t, {
    async onFirstTurn() {
      // Cross-task writer (Task 2) runs first and finishes cleanly idle.
      return {
        messages: [{ actor: "agent", messageId: "reply-xt-idle-other", text: "Idle cross-task writer done." }],
        terminalSummary: { outcome: "COMPLETE", completeness: "COMPLETE", reason: "END_TURN" },
        turnComplete: true,
        cleanupComplete: true,
        sessionClosed: false,
      };
    },
    async onSecondTurn() {
      turnCounter += 1;
      if (turnCounter === 1) {
        writer1Entered.resolve();
        await releaseWriter1.promise;
        await commitFile(repoDir, "xtask-idle.txt", "task 1 commit\n", "task 1 commit alongside idle peer");
        return {
          messages: [{ actor: "agent", messageId: "reply-xt-idle-t1", text: "Task 1 committed cleanly." }],
          terminalSummary: { outcome: "COMPLETE", completeness: "COMPLETE", reason: "END_TURN" },
          turnComplete: true,
          cleanupComplete: true,
          sessionClosed: false,
        };
      }
      return {
        messages: [{ actor: "agent", messageId: "reply-xt-idle-t2", text: "Task 1 follow-up succeeded." }],
        terminalSummary: { outcome: "COMPLETE", completeness: "COMPLETE", reason: "END_TURN" },
        turnComplete: true,
        cleanupComplete: true,
        sessionClosed: false,
      };
    },
  });

  await grantThread(SYNTHETIC_THREAD_2_ID, "turn-2");

  // Run Task 2 writer to a cleanly settled idle state on the same checkout.
  const idlePeer = await dispatchNative(
    host,
    makeOrigin({ threadId: SYNTHETIC_THREAD_2_ID, turnId: "turn-2", callId: "call-xti-peer", cwd: repoDir, activeRef }),
    {
      agent_kind: SYNTHETIC_AGENT_KIND,
      model_id: SYNTHETIC_MODEL_ID,
      effort_id: SYNTHETIC_EFFORT_ID,
      target_mode: "current-branch",
      purpose_label: "Clean Idle Cross-Task Writer",
      message: "Finish cleanly before Task 1 commits",
    },
  );
  assert.equal(idlePeer.ok, true);

  // Start Task 1 writer, queue follow-up, then commit and finish cleanly.
  const writer1Promise = dispatchNative(
    host,
    makeOrigin({ threadId: SYNTHETIC_THREAD_ID, turnId: "turn-1", callId: "call-xti-1", cwd: repoDir, activeRef }),
    {
      agent_kind: SYNTHETIC_AGENT_KIND,
      model_id: SYNTHETIC_MODEL_ID,
      effort_id: SYNTHETIC_EFFORT_ID,
      target_mode: "current-branch",
      purpose_label: "Task 1 Active Writer",
      message: "Task 1 turn",
    },
  );
  await awaitTurnEntry(writer1Promise, writer1Entered.promise);
  const child1Id = (await host.list({ conversationId: SYNTHETIC_THREAD_ID })).json.children[0].childId;

  const queued = await dispatchNative(
    host,
    makeOrigin({ threadId: SYNTHETIC_THREAD_ID, turnId: "turn-1", callId: "call-xti-2", cwd: repoDir, activeRef }),
    {
      child_id: child1Id,
      agent_kind: SYNTHETIC_AGENT_KIND,
      model_id: SYNTHETIC_MODEL_ID,
      effort_id: SYNTHETIC_EFFORT_ID,
      target_mode: "current-branch",
      completion: "accepted",
      message: "Follow-up must not be blocked by cleanly idle cross-task writer",
    },
  );
  assert.equal(queued.ok, true);

  releaseWriter1.resolve();
  const writer1Result = await writer1Promise;
  assert.equal(writer1Result.ok, true);

  const settled = await waitFor(async () => {
    const read = await host.read({ conversationId: SYNTHETIC_THREAD_ID, childId: child1Id });
    const msgs = read.json?.child?.messages ?? read.json?.messages ?? [];
    const hasReply = msgs.some((m) => m.actor === "agent" && m.text === "Task 1 follow-up succeeded.");
    const recentState = read.json?.followUps?.recent?.[0]?.state;
    return hasReply && recentState === "delivered" ? read.json : null;
  });
  assert.ok(settled, "cleanly idle cross-task writer must not block queued follow-up after normal commit");
  assert.equal(promptsReceived.length, 3);
});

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

async function setupHarness(t, { onFirstTurn, onSecondTurn, onPrompt, adapterOptions = {},
  storeFactory = createChildTaskStore, hostOptions = {} } = {}) {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "acp-queued-cc-"));

  const repoDir = await createSyntheticRepo(tmpDir, "checkout");
  const rootDir = path.join(tmpDir, "host-state");

  const promptsReceived = [];
  let sessionSeq = 0;

  const host = createAcpChildTaskHost({ rootDir, storeFactory, ...hostOptions });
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
      await onPrompt?.(params);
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

function writableStart(harness, index, { call = 0, ...overrides } = {}) {
  const { host, repoDir, activeRef } = harness;
  return dispatchNative(host, makeOrigin({ cwd: repoDir, activeRef, callId: `writer-${index}-${call}` }), {
    agent_kind: SYNTHETIC_AGENT_KIND,
    model_id: SYNTHETIC_MODEL_ID,
    effort_id: SYNTHETIC_EFFORT_ID,
    target_mode: "current-branch",
    purpose_label: "Write a disjoint report",
    message: `Write report ${index}`,
    completion: "accepted",
    intent_id: `writer-${index}`,
    write_scope: { prefixes: [`reports/${index}.md`] },
    ...overrides,
  });
}

async function confirmPromptWrite(params) {
  await params.assertPromptRouteNotPaused();
  await params.onLocalWrite({
    method: "session/prompt", requestId: 1, completed: true, observedAt: new Date().toISOString(),
  });
}

function readWritableIntent(host, index) {
  return host.codexRead({
    conversationId: SYNTHETIC_THREAD_ID, sourceThreadId: SYNTHETIC_THREAD_ID,
    sourceTurnId: "turn-1", sourceHostId: "local", intentId: `writer-${index}`,
  });
}

test("six disjoint writable starts return durable receipts while replies are held", async t => {
  const replies = deferred();
  const harness = await setupHarness(t, {
    async onPrompt(params) {
      await confirmPromptWrite(params);
      await replies.promise;
    },
  });
  const { host, promptsReceived } = harness;
  const starts = Array.from({ length: 6 }, (_, index) => writableStart(harness, index));
  let receipts;
  const readIntent = index => readWritableIntent(host, index);
  try {
    let returned = false;
    const all = Promise.all(starts);
    void all.then(() => { returned = true; }, () => { returned = true; });
    await waitFor(() => returned);
    receipts = await all;
    assert.equal(receipts.filter(result => result.ok && result.json?.completion === "accepted").length, 6);
    assert.equal(promptsReceived.length, 6);
    assert.equal(new Set(receipts.map(result => result.json.childId)).size, 6);
    for (const [index, { json }] of receipts.entries()) {
      assert.equal(json.delivery, "local-write-complete");
      assert.equal(json.providerAcceptance, false);
      const persisted = (await readIntent(index)).json?.intent;
      assert.equal(persisted?.state, "prompt-invoked");
      assert.ok(persisted.childId === json.childId);
      assert.ok(persisted.promptMessageId === json.promptMessageId);
      assert.equal(persisted.receipt.json.completion, "accepted");
    }
    const replay = await writableStart(harness, 0, { call: 1 });
    assert.ok(replay.ok && replay.json.childId === receipts[0].json.childId);
    const differentPrompt = await writableStart(harness, 0, { call: 2, message: "Changed report objective" });
    assert.equal(differentPrompt.code, "intent-conflict");
    for (const [index, completion] of ["accepted", "settled"].entries()) {
      const overlaps = await writableStart(harness, 6 + index, {
        completion, write_scope: { prefixes: ["reports/0.md"] },
      });
      assert.equal(overlaps.code, "checkout_writer_busy");
      assert.equal(overlaps.delivery, "not-dispatched");
    }
    assert.equal(promptsReceived.length, 6);
  } finally {
    replies.resolve();
    await Promise.allSettled(starts);
  }
  for (const [index, { json }] of receipts.entries()) {
    await waitFor(async () => (await readIntent(index)).json?.intent?.state === "settled");
    const settled = (await readIntent(index)).json.intent;
    assert.ok(settled.receipt.ok && settled.childId === json.childId);
    assert.equal(settled.delivery, "response-observed");
  }
});

test("writable acceptance preserves the pre-write boundary and settled behavior", async t => {
  const entered = deferred();
  const continuePrompt = deferred();
  const reply = deferred();
  const harness = await setupHarness(t, {
    async onPrompt(params) {
      entered.resolve();
      await continuePrompt.promise;
      await confirmPromptWrite(params);
      await reply.promise;
    },
  });
  const missingIntent = await writableStart(harness, 0, { intent_id: undefined });
  assert.equal(missingIntent.code, "write_intent_required");
  assert.equal(missingIntent.delivery, "not-dispatched");
  assert.equal(harness.promptsReceived.length, 0);
  const start = writableStart(harness, 1);
  let returned = false;
  void start.then(() => { returned = true; }, () => { returned = true; });
  try {
    await awaitTurnEntry(start, entered.promise);
    assert.equal(returned, false);
    // Revoke the exact call while its adapter is waiting at the prompt gate.
    harness.activeRef.active = false;
    continuePrompt.resolve();
    const refused = await start;
    assert.equal(refused.ok, false);
    assert.equal(refused.json?.completion, undefined);
  } finally {
    continuePrompt.resolve();
    reply.resolve();
    await Promise.allSettled([start]);
  }

  const settledEntered = deferred();
  const settledReply = deferred();
  const settledHarness = await setupHarness(t, {
    async onPrompt(params) {
      await confirmPromptWrite(params);
      settledEntered.resolve();
      await settledReply.promise;
    },
  });
  const settled = writableStart(settledHarness, 2, { completion: "settled" });
  let settledReturned = false;
  void settled.then(() => { settledReturned = true; }, () => { settledReturned = true; });
  try {
    await awaitTurnEntry(settled, settledEntered.promise);
    const overlap = await writableStart(settledHarness, 3, { write_scope: { prefixes: ["reports/2.md"] } });
    assert.equal(overlap.code, "checkout_writer_busy");
    assert.equal(overlap.delivery, "not-dispatched");
    assert.equal(settledReturned, false);
    assert.equal(settledHarness.promptsReceived.length, 1);
  } finally {
    settledReply.resolve();
    await Promise.allSettled([settled]);
  }
  assert.equal((await settled).ok, true);
});

test("a writable start stays cancellable after the native receipt returns", async t => {
  const reply = deferred();
  let promptJob;
  let cancelledJob;
  const harness = await setupHarness(t, {
    async onPrompt(params) {
      promptJob = params.jobId;
      await confirmPromptWrite(params);
      await reply.promise;
    },
    adapterOptions: {
      async cancel({ jobId }) {
        cancelledJob = jobId;
        reply.resolve();
        return { cancelled: true, reconciled: true, jobId, descendants: [] };
      },
    },
  });
  const start = writableStart(harness, 0);
  try {
    let returned = false;
    void start.then(() => { returned = true; }, () => { returned = true; });
    await waitFor(() => returned);
    const accepted = await start;
    assert.ok(accepted.ok && accepted.json.completion === "accepted");
    const origin = {
      ...makeOrigin({ cwd: harness.repoDir, activeRef: harness.activeRef, callId: "cancel-writer" }),
      tool: "acp_cancel_child_task",
    };
    const cancelled = await dispatchNative(harness.host, origin, { child_id: accepted.json.childId });
    assert.ok(cancelled.ok && cancelled.json.cancelled);
    assert.ok(typeof promptJob === "string" && promptJob === cancelledJob);
  } finally {
    reply.resolve();
    await Promise.allSettled([start]);
  }
});

test("a post-receipt writer failure replaces acceptance with a durable hold", async t => {
  const reply = deferred();
  const harness = await setupHarness(t, {
    async onPrompt(params) {
      await confirmPromptWrite(params);
      await reply.promise;
      throw new Error("synthetic adapter failure after prompt write");
    },
  });
  const start = writableStart(harness, 0);
  try {
    let returned = false;
    void start.then(() => { returned = true; }, () => { returned = true; });
    await waitFor(() => returned);
    const accepted = await start;
    assert.ok(accepted.ok && accepted.json.completion === "accepted");
    reply.resolve();
    await waitFor(async () => (await readWritableIntent(harness.host, 0)).json?.intent?.held === true);
    const held = (await readWritableIntent(harness.host, 0)).json.intent;
    assert.ok(held.childId === accepted.json.childId);
    assert.equal(held.receipt.ok, false);
    const replay = await writableStart(harness, 0, { call: 1 });
    assert.equal(replay.ok, false);
    assert.equal(harness.promptsReceived.length, 1);
  } finally {
    reply.resolve();
    await Promise.allSettled([start]);
  }
});

test("a writer whose invocation evidence fails to persist keeps its scope until the adapter settles", async t => {
  const reply = deferred();
  let failures = 0;
  const harness = await setupHarness(t, {
    storeFactory: options => {
      const store = createChildTaskStore(options);
      return { ...store, async recordActivity(entry) {
        if (entry.stage === "adapter-invoked" && failures === 0) {
          failures += 1;
          throw new Error("synthetic invocation evidence failure");
        }
        return store.recordActivity(entry);
      } };
    },
    async onPrompt() { if (harness.promptsReceived.length === 1) await reply.promise; },
  });
  const overlap = { write_scope: { prefixes: ["reports/0.md"] } };
  try {
    // The caller learns of the failure while the first adapter call is pending.
    const failed = await writableStart(harness, 0);
    assert.equal(failures, 1);
    assert.equal(failed.ok, false);
    assert.equal(failed.json?.delivery ?? failed.delivery, "invoked-unconfirmed");
    await waitFor(() => harness.promptsReceived.length === 1);
    assert.equal(harness.promptsReceived.length, 1);
    for (const [index, completion] of ["settled", "accepted"].entries()) {
      const refused = await writableStart(harness, 1 + index, { completion, ...overlap });
      assert.equal(refused.code, "checkout_writer_busy");
      assert.equal(refused.delivery, "not-dispatched");
    }
    assert.equal(harness.promptsReceived.length, 1);
    const disjoint = await writableStart(harness, 3, { completion: "settled" });
    assert.equal(disjoint.ok, true);
  } finally {
    reply.resolve();
  }
  // Settlement releases the claim, so the failure does not strand the scope.
  let released;
  await waitFor(async () => {
    released = await writableStart(harness, 4, { completion: "settled", ...overlap });
    return released.code !== "checkout_writer_busy";
  });
  assert.equal(released.ok, true);
});

test("an accepted writer can be steered and followed up without fencing itself", async t => {
  const reply = deferred();
  const steered = [];
  const overlap = { write_scope: { prefixes: ["reports/0.md"] } };
  const harness = await setupHarness(t, {
    async onPrompt(params) {
      await confirmPromptWrite(params);
      if (harness.promptsReceived.length === 1) await reply.promise;
    },
    adapterOptions: {
      turnControls: () => ({ steer: true }),
      async steerMessage(params) {
        await params.assertPromptRouteNotPaused();
        steered.push(params.childId);
        return { steered: true };
      },
    },
  });
  const start = writableStart(harness, 0);
  try {
    let returned = false;
    void start.then(() => { returned = true; }, () => { returned = true; });
    await waitFor(() => returned);
    const accepted = await start;
    assert.ok(accepted.ok && accepted.json.completion === "accepted");
    const { childId } = accepted.json;
    const read = await harness.host.read({ conversationId: SYNTHETIC_THREAD_ID, childId });
    const active = read.json.child.messages.findLast(message => message.actor !== "agent");
    const steer = await harness.host.sendGrantedFollowUp({ conversationId: SYNTHETIC_THREAD_ID, childId,
      steerTurnMessageId: active.messageId, idempotencyKey: "steer-accepted-writer", message: "Narrow the report" });
    assert.ok(steer.ok, steer.code);
    assert.ok(steered.length === 1 && steered[0] === childId);

    // The claim still fences every other child.
    for (const [index, completion] of ["settled", "accepted"].entries()) {
      const refused = await writableStart(harness, 1 + index, { completion, ...overlap });
      assert.equal(refused.code, "checkout_writer_busy");
      assert.equal(refused.delivery, "not-dispatched");
    }

    const queued = await dispatchNative(harness.host,
      makeOrigin({ cwd: harness.repoDir, activeRef: harness.activeRef, callId: "follow-accepted-writer" }), {
        child_id: childId, agent_kind: SYNTHETIC_AGENT_KIND, model_id: SYNTHETIC_MODEL_ID,
        effort_id: SYNTHETIC_EFFORT_ID, target_mode: "current-branch", completion: "accepted",
        message: "Continue the report",
      });
    assert.ok(queued.ok && queued.json.queued, queued.code);
    reply.resolve();
    assert.ok(await waitFor(async () => {
      if (harness.promptsReceived.length < 2) return false;
      const state = await harness.host.read({ conversationId: SYNTHETIC_THREAD_ID, childId });
      return state.json?.followUps?.queueLength === 0 &&
        state.json.child.messages.some(message => message.actor === "agent" && message.text === "reply-2");
    }), "the queued follow-up was not delivered");
    assert.equal(harness.promptsReceived.length, 2);
  } finally {
    reply.resolve();
    await Promise.allSettled([start]);
  }
});

test("an accepted writer keeps its turn lease for recovery after the receipt", async t => {
  const reply = deferred();
  let leases = 0;
  let releases = 0;
  let callReturned = false;
  const harness = await setupHarness(t, {
    // The retry normally waits thirty seconds. Keep enough delay for the first
    // turn to finish settling.
    hostOptions: { automaticResumeClock: { schedule: fn => setTimeout(fn, 500) } },
    async onPrompt(params) {
      await confirmPromptWrite(params);
      if (harness.promptsReceived.length === 1) await reply.promise;
    },
    async onFirstTurn() {
      return {
        messages: [],
        terminalSummary: { outcome: "FAILED", completeness: "COMPLETE", reason: "EMPTY_RESULT",
          stopReason: "NORMAL_COMPLETION" },
        turnComplete: false, sessionRetained: true, sessionClosed: false, cleanupComplete: true,
      };
    },
  });
  const origin = makeOrigin({ cwd: harness.repoDir, activeRef: harness.activeRef, callId: "leased-writer" });
  const acquire = origin.acquireFollowUpTurnLease;
  origin.acquireFollowUpTurnLease = getCommittedTurnId => {
    // The desktop retires the native call once its response is sent.
    if (callReturned) throw new Error("native call retired");
    leases += 1;
    const lease = acquire(getCommittedTurnId);
    return { ...lease, release() { releases += 1; lease.release(); } };
  };
  try {
    const accepted = await dispatchNative(harness.host, origin, {
      agent_kind: SYNTHETIC_AGENT_KIND, model_id: SYNTHETIC_MODEL_ID, effort_id: SYNTHETIC_EFFORT_ID,
      target_mode: "current-branch", purpose_label: "Write a report", message: "Write report 0",
      completion: "accepted", intent_id: "writer-0", write_scope: { prefixes: ["reports/0.md"] },
    });
    callReturned = true;
    assert.ok(accepted.ok && accepted.json.completion === "accepted");
    assert.deepEqual([leases, releases], [1, 0]);
    reply.resolve();
    assert.ok(await waitFor(() => harness.promptsReceived.length === 2),
      "the empty reply was not retried");
    assert.ok(await waitFor(() => releases === 1), "the lease was not released");
    assert.equal(leases, 1);
  } finally {
    reply.resolve();
  }
});

test("a writer held for late output keeps its scope from a new accepted start", async t => {
  let lateOutput;
  const overlap = { write_scope: { prefixes: ["reports/0.md"] } };
  const harness = await setupHarness(t, {
    onPrompt: confirmPromptWrite,
    adapterOptions: {
      async createSession(params) {
        lateOutput ??= params.onOutputChunk;
        await params.verifyCurrentCheckout?.();
        return { provider: "synthetic-provider", model: SYNTHETIC_MODEL_ID, effort: SYNTHETIC_EFFORT_ID,
          sessionId: "sess-late", connectionId: "conn-late", jobId: "job-late" };
      },
    },
  });
  const first = await writableStart(harness, 0, { completion: "settled" });
  assert.equal(first.ok, true);
  await assert.rejects(Promise.resolve(lateOutput("late", "job-unknown")));
  const refused = await writableStart(harness, 1, overlap);
  assert.equal(refused.code, "checkout_writer_busy");
  assert.equal(refused.delivery, "not-dispatched");
  assert.equal(harness.promptsReceived.length, 1);
});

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

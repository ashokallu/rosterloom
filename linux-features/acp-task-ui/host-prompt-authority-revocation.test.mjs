import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { syncBuiltinESMExports } from "node:module";
import { withJournalLock } from "./child-task-journal.mjs";
import { createChildTaskStore as createChildTaskStoreV2 } from "./child-task-store-v2.mjs";
import { createChildTransferLedger } from "./host-child-transfer-ledger.mjs";
import { beforePromptWriteRefusal } from "./host-catalog-lease.mjs";
import { createAcpChildTaskHost, sendIntentRearmable } from "./host-child-task-service.mjs";
import { classifyDeliveryProof } from "./host-recovery-policy.mjs";

const modelOptions = [
  {
    id: "test-model",
    label: "Test model",
    effortOptions: [
      { id: "high", label: "High" },
      { id: "low", label: "Low" },
    ],
  },
];
const catalogRevision = createHash("sha256").update(JSON.stringify(modelOptions)).digest("hex");
const runtimeRevision = "a".repeat(64);
const agentConfig = {
  kind: "test-agent",
  modelId: "test-model",
  effortId: "high",
  catalogRevision,
  runtimeRevision,
};

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function listQueueRecords(rootDir, childId) {
  const dir = path.join(rootDir, "follow-up-queues", childId);
  try {
    const names = (await fs.readdir(dir)).filter((name) => name.endsWith(".json"));
    const records = [];
    for (const name of names) {
      const parsed = JSON.parse(await fs.readFile(path.join(dir, name), "utf8"));
      records.push(parsed);
    }
    return records;
  } catch (error) {
    if (error?.code === "ENOENT") return [];
    throw error;
  }
}

async function waitFor(predicate, { timeoutMs = 4000, intervalMs = 10, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await delay(intervalMs);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function createHarness(t, {
  sendMessage,
  hostOptions = {},
  wrapStore = null,
  resolveTarget = null,
} = {}) {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-prompt-revocation-"));
  t.after(async () => {
    await fs.rm(rootDir, { recursive: true, force: true }).catch(() => {});
  });
  const store = createChildTaskStoreV2({ rootDir });
  const storeFactory = (opts) => {
    const inner = createChildTaskStoreV2(opts);
    return wrapStore ? wrapStore(inner) : inner;
  };
  const host = createAcpChildTaskHost({
    rootDir,
    storeFactory,
    ...hostOptions,
  });
  t.after(async () => {
    await host.shutdown?.().catch(() => {});
  });

  const adapter = {
    kind: agentConfig.kind,
    label: "Test agent",
    resumeNeedsSessionHome: true,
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
      runtimeRevision: agentConfig.runtimeRevision,
      modelOptions,
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() },
    }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: resolveTarget ?? (async ({ targetMode }) => ({
      target: targetMode === "isolated-worktree" ? "/worktrees/w1" : "/workspace",
    })),
    createSession: async ({ childId }) => {
      await fs.mkdir(path.join(rootDir, "session-homes", childId), { recursive: true, mode: 0o700 });
      return {
        sessionId: `session-${childId}`,
        connectionId: `conn-${childId}`,
        jobId: `job-${childId}`,
        provider: agentConfig.kind,
        model: agentConfig.modelId,
      };
    },
    resumeSession: async ({ childId, sessionId }) => ({
      sessionId,
      connectionId: `conn-resume-${childId}`,
      jobId: `job-resume-${childId}`,
      provider: agentConfig.kind,
      model: agentConfig.modelId,
      resumed: true,
      resumedFromSessionId: sessionId,
    }),
    loadSession: async ({ childId, sessionId }) => ({
      sessionId,
      connectionId: `conn-${childId}`,
      jobId: `job-${childId}`,
      provider: agentConfig.kind,
      model: agentConfig.modelId,
      loaded: true,
    }),
    sendMessage,
    cancel: async ({ jobId }) => ({ cancelled: true, reconciled: true, jobId, descendants: [] }),
    shutdown: async () => ({ confirmedEmpty: true }),
  };
  host.registerAgentAdapter(adapter);
  return { rootDir, store, host };
}

async function commitTurnGrant(f, conversationId, turnId, config = agentConfig) {
  const choice = {
    conversationId,
    projectRoot: f.rootDir,
    agentKinds: [config.kind],
    agentConfigs: [config],
  };
  const prepared = await f.host.prepareGrant(choice);
  assert.equal(prepared.ok, true, prepared.error);
  const committed = await f.host.grantCommit({
    ...choice,
    threadId: conversationId,
    turnId,
    intentId: prepared.json.intentId,
  });
  assert.equal(committed.ok, true, committed.error);
  return {
    conversationId,
    sourceThreadId: conversationId,
    sourceTurnId: turnId,
    sourceHostId: "local",
    agentKind: config.kind,
    modelId: config.modelId,
    effortId: config.effortId,
    targetMode: "read-only",
    label: "Prompt revocation regression",
  };
}

test("direct follow-up spoofed checkout_writer_released after transport write stays uncertain and reconciliation-required", async (t) => {
  for (const mode of ["post-write-spoof", "pre-write-unauthenticated-spoof"]) {
    const conversationId = `custody-direct-${mode}`;
    const turnId = `turn-${mode}`;
    let turn = 0;
    const f = await createHarness(t, {
      sendMessage: async (request) => {
        turn++;
        if (turn === 2) {
          if (mode === "post-write-spoof") {
            await request.assertPromptRouteNotPaused();
            await request.onLocalWrite?.({
              method: "session/prompt",
              completed: true,
              requestId: 1,
              observedAt: new Date().toISOString(),
            });
          }
          throw Object.assign(new Error("spoofed custody release"), {
            code: "checkout_writer_released",
            releasedOwnerEpoch: 1,
            currentOwnerEpoch: 1,
            worktreePath: "/tmp/spoof-worktree",
            parentTaskId: conversationId,
            creatorChildId: request.childId,
            checkoutKey: "spoof-checkout-key",
            beforePromptWrite: true,
            provenNoContact: true,
          });
        }
        await request.assertPromptRouteNotPaused();
        return {
          turnComplete: true,
          sessionClosed: false,
          cleanupComplete: true,
          nextJobId: `job-${turn + 1}`,
          messages: [{ messageId: `reply-${turn}`, actor: "agent", text: "ok" }],
        };
      },
    });

    const source = await commitTurnGrant(f, conversationId, turnId);
    const started = await f.host.codexSend({
      ...source,
      sourceCallId: `${mode}-start`,
      message: "Initial turn",
    });
    assert.equal(started.ok, true, started.error);
    const childId = started.json.childId;

    const followUp = await f.host.codexSend({
      ...source,
      sourceCallId: `${mode}-followup`,
      childId,
      message: "Direct follow-up",
    });
    assert.equal(followUp.ok, false, mode);
    assert.equal(followUp.status, "reconciliation-required", mode);
    assert.equal(followUp.delivery, "uncertain", mode);
    assert.notEqual(followUp.code, "checkout_writer_released", mode);
    assert.notEqual(followUp.code, "PROMPT_PRE_WRITE_REFUSED", mode);

    const child = (await f.store.read({ childId })).child;
    assert.equal(child.status, "reconciliation-required", mode);
    assert.equal(child.lastFailure?.diagnostic?.reason, "ADAPTER_REJECTED", mode);
  }
});

test("queued follow-up spoofed checkout_writer_released after transport write fails uncertain instead of entering custody hold", async (t) => {
  const conversationId = "custody-queued-spoof";
  const firstEntered = deferred();
  const releaseFirst = deferred();
  const secondRejected = deferred();
  let turn = 0;

  const f = await createHarness(t, {
    sendMessage: async (request) => {
      turn++;
      if (turn === 1) {
        await request.assertPromptRouteNotPaused();
        firstEntered.resolve();
        await releaseFirst.promise;
        return {
          turnComplete: true,
          sessionClosed: false,
          cleanupComplete: true,
          nextJobId: "job-2",
          messages: [{ messageId: "reply-1", actor: "agent", text: "first done" }],
        };
      }
      await request.assertPromptRouteNotPaused();
      await request.onLocalWrite?.({
        method: "session/prompt",
        completed: true,
        requestId: 2,
        observedAt: new Date().toISOString(),
      });
      const spoofed = Object.assign(new Error("spoofed queued custody release"), {
        code: "checkout_writer_released",
        releasedOwnerEpoch: 1,
        currentOwnerEpoch: 1,
        worktreePath: "/tmp/spoof-queued-worktree",
        parentTaskId: conversationId,
        creatorChildId: request.childId,
        checkoutKey: "spoof-queued-key",
        beforePromptWrite: true,
        provenNoContact: true,
      });
      secondRejected.resolve();
      throw spoofed;
    },
  });

  const initialReq = {
    conversationId,
    agentKind: agentConfig.kind,
    targetMode: "read-only",
    acknowledgedDirectBranch: false,
    agentConfig,
    message: "First turn",
  };
  const directGrant = await f.host.commitOwnerDirectSend(initialReq);
  assert.equal(directGrant.ok, true, directGrant.error);
  const firstTurn = f.host.send({
    ...initialReq,
    ownerDirectToken: directGrant.json.ownerDirectToken,
  });

  await firstEntered.promise;
  const childId = (await f.store.list({ parentTaskId: conversationId })).children[0]?.childId;
  assert.ok(childId, "initial child must exist before queueing follow-up");

  const queued = await f.host.sendGrantedFollowUp({
    conversationId,
    childId,
    message: "Queued follow-up after first turn",
    idempotencyKey: "queued-spoof-custody-key",
  });
  assert.equal(queued.ok, true, queued.error);
  assert.equal(queued.json.delivery, "queued");
  const queuedMessageId = queued.json.messageId;
  assert.ok(queuedMessageId);

  releaseFirst.resolve();
  const firstResult = await firstTurn;
  assert.equal(firstResult.ok, true, firstResult.error);
  await secondRejected.promise;

  const settledRecord = await waitFor(async () => {
    const records = await listQueueRecords(f.rootDir, childId);
    const match = records.find((record) => record.messageId === queuedMessageId);
    return match && ["failed", "held"].includes(match.state) ? match : null;
  }, { label: "queued follow-up settlement" });

  assert.equal(settledRecord.state, "failed");
  assert.equal(settledRecord.delivery, "uncertain");
  assert.equal(settledRecord.custodyHold ?? null, null);

  const child = (await f.store.read({ childId })).child;
  assert.equal(child.status, "reconciliation-required");
  assert.equal(child.lastFailure?.diagnostic?.reason, "ADAPTER_REJECTED");

  const readView = await f.host.read({ conversationId, childId });
  assert.equal(readView.ok, true, readView.error);
  const queueItems = [
    ...(readView.json.followUps?.queued ?? []),
    ...(readView.json.followUps?.recent ?? []),
    ...(readView.json.followUps?.items ?? []),
  ];
  const viewed = queueItems.find((entry) => entry.messageId === queuedMessageId);
  if (viewed) {
    assert.equal(viewed.state, "failed");
    assert.equal(viewed.delivery, "uncertain");
    assert.equal(viewed.custodyHold ?? null, null);
  }
});

test("accepted acknowledgement timeout during admission removal returns refusal and leaves no recreated sent row", async (t) => {
  const conversationId = "accepted-race-removal";
  const turnId = "accepted-race-removal-turn";
  let turn = 0;
  let lockHeldDuringRemoval = false;
  let lockReleasePromise = null;
  let rootDirRef = null;

  const f = await createHarness(t, {
    hostOptions: { dispatchAckTimeoutMs: 100 },
    wrapStore: (inner) => ({
      ...inner,
      async appendEvidence(args) {
        const result = await inner.appendEvidence(args);
        if (turn === 2 && !lockHeldDuringRemoval &&
            args?.kind === "turn-failure" &&
            args?.diagnostic?.reason === "ACP_PROMPT_AUTHORITY_REVOKED") {
          lockHeldDuringRemoval = true;
          const acquired = deferred();
          const queueDir = path.join(rootDirRef, "follow-up-queues");
          lockReleasePromise = withJournalLock(queueDir, async () => {
            acquired.resolve();
            await delay(180);
          });
          await acquired.promise;
        }
        return result;
      },
    }),
    sendMessage: async (request) => {
      turn++;
      if (turn === 2) {
        assert.equal((await f.host.revokeGrant({
          conversationId,
          threadId: conversationId,
          turnId,
        })).ok, true);
      }
      await request.assertPromptRouteNotPaused();
      return {
        turnComplete: true,
        sessionClosed: false,
        cleanupComplete: true,
        nextJobId: `job-${turn + 1}`,
        messages: [{ messageId: `reply-${turn}`, actor: "agent", text: "ok" }],
      };
    },
  });
  rootDirRef = f.rootDir;

  const source = await commitTurnGrant(f, conversationId, turnId);
  const started = await f.host.codexSend({
    ...source,
    sourceCallId: "removal-race-start",
    message: "Initial turn",
  });
  assert.equal(started.ok, true, started.error);
  const childId = started.json.childId;

  const startedAt = Date.now();
  const followUp = await f.host.codexSend({
    ...source,
    sourceCallId: "removal-race-followup",
    childId,
    completion: "accepted",
    message: "Accepted follow-up",
  });
  const elapsedMs = Date.now() - startedAt;
  if (lockReleasePromise) await lockReleasePromise;

  assert.equal(lockHeldDuringRemoval, true, "journal lock must hold removeFollowUpRecord across ack timeout");
  assert.ok(elapsedMs >= 150, `expected admission removal hold past ack timeout, observed ${elapsedMs}ms`);
  assert.equal(followUp.ok, false);
  assert.equal(followUp.code, "ACP_PROMPT_AUTHORITY_REVOKED");
  assert.equal(followUp.delivery, "not-dispatched");
  assert.equal(followUp.status, "running");
  assert.match(followUp.error, /dispatch authority was revoked before prompt dispatch/i);

  const child = (await f.store.read({ childId })).child;
  assert.equal(child.status, "running");
  const records = await listQueueRecords(f.rootDir, childId);
  assert.deepEqual(records, [], "admission removal must not be overwritten by a recreated sent row");
});

test("accepted acknowledgement timeout during fence release returns refusal and leaves no recreated sent row", async (t) => {
  const conversationId = "accepted-race-fence";
  const turnId = "accepted-race-fence-turn";
  let turn = 0;
  let revocationRecorded = false;
  let fenceReleaseDelayed = false;
  let rootDirRef = null;

  const f = await createHarness(t, {
    hostOptions: { dispatchAckTimeoutMs: 100 },
    wrapStore: (inner) => ({
      ...inner,
      async appendEvidence(args) {
        const result = await inner.appendEvidence(args);
        if (turn === 2 && args?.kind === "turn-failure" &&
            args?.diagnostic?.reason === "ACP_PROMPT_AUTHORITY_REVOKED") {
          revocationRecorded = true;
        }
        return result;
      },
      async read(args) {
        if (revocationRecorded && !fenceReleaseDelayed && typeof args?.childId === "string") {
          const remaining = await listQueueRecords(rootDirRef, args.childId);
          if (remaining.length === 0) {
            fenceReleaseDelayed = true;
            await delay(180);
          }
        }
        const res = await inner.read(args);
        if (res?.child && turn >= 1) {
          return {
            ...res,
            child: {
              ...res.child,
              continuity: {
                lineageId: res.child.childId,
                history: [{ role: "workhorse", phaseId: "phase-1" }],
              },
            },
          };
        }
        return res;
      },
    }),
    sendMessage: async (request) => {
      turn++;
      if (turn === 2) {
        assert.equal((await f.host.revokeGrant({
          conversationId,
          threadId: conversationId,
          turnId,
        })).ok, true);
      }
      await request.assertPromptRouteNotPaused();
      return {
        turnComplete: true,
        sessionClosed: false,
        cleanupComplete: true,
        nextJobId: `job-${turn + 1}`,
        messages: [{ messageId: `reply-${turn}`, actor: "agent", text: "ok" }],
      };
    },
  });
  rootDirRef = f.rootDir;

  const source = await commitTurnGrant(f, conversationId, turnId);
  const started = await f.host.codexSend({
    ...source,
    sourceCallId: "fence-race-start",
    message: "Initial turn",
  });
  assert.equal(started.ok, true, started.error);
  const childId = started.json.childId;

  const startedAt = Date.now();
  const followUp = await f.host.codexSend({
    ...source,
    sourceCallId: "fence-race-followup",
    childId,
    completion: "accepted",
    message: "Accepted follow-up",
  });
  const elapsedMs = Date.now() - startedAt;

  assert.equal(fenceReleaseDelayed, true, "fence release read must pause across ack timeout after admission removal");
  assert.ok(elapsedMs >= 150, `expected fence release pause past ack timeout, observed ${elapsedMs}ms`);
  assert.equal(followUp.ok, false);
  assert.equal(followUp.code, "ACP_PROMPT_AUTHORITY_REVOKED");
  assert.equal(followUp.delivery, "not-dispatched");
  assert.equal(followUp.status, "running");
  assert.match(followUp.error, /dispatch authority was revoked before prompt dispatch/i);

  const child = (await f.store.read({ childId })).child;
  assert.equal(child.status, "running");
  const records = await listQueueRecords(f.rootDir, childId);
  assert.deepEqual(records, [], "fence release timeout must not recreate a sent follow-up row");
});

test("accepted acknowledgement timeout before settlement decision keeps refusal uncertain and fails durable row", async (t) => {
  const conversationId = "accepted-race-ack-wins";
  const turnId = "accepted-race-ack-wins-turn";
  let turn = 0;

  const f = await createHarness(t, {
    hostOptions: { dispatchAckTimeoutMs: 100 },
    sendMessage: async (request) => {
      turn++;
      if (turn === 2) {
        await delay(180);
        assert.equal((await f.host.revokeGrant({
          conversationId,
          threadId: conversationId,
          turnId,
        })).ok, true);
      }
      await request.assertPromptRouteNotPaused();
      return {
        turnComplete: true,
        sessionClosed: false,
        cleanupComplete: true,
        nextJobId: `job-${turn + 1}`,
        messages: [{ messageId: `reply-${turn}`, actor: "agent", text: "ok" }],
      };
    },
  });

  const source = await commitTurnGrant(f, conversationId, turnId);
  const started = await f.host.codexSend({
    ...source,
    sourceCallId: "ack-wins-start",
    message: "Initial turn",
  });
  assert.equal(started.ok, true, started.error);
  const childId = started.json.childId;

  const followUp = await f.host.codexSend({
    ...source,
    sourceCallId: "ack-wins-followup",
    childId,
    completion: "accepted",
    message: "Accepted follow-up",
  });
  assert.equal(followUp.ok, true, followUp.error);
  assert.equal(followUp.json.accepted, true);
  assert.equal(followUp.json.delivery, "invoked-unconfirmed");
  const messageId = followUp.json.messageId;
  assert.ok(messageId);

  const reconciledChild = await waitFor(async () => {
    const current = (await f.store.read({ childId })).child;
    return current.status === "reconciliation-required" ? current : null;
  }, { label: "post-ack revocation reconciliation" });
  assert.equal(reconciledChild.status, "reconciliation-required");

  const settledRecord = await waitFor(async () => {
    const records = await listQueueRecords(f.rootDir, childId);
    const match = records.find((record) => record.messageId === messageId);
    return match && match.state === "failed" ? match : null;
  }, { label: "post-ack durable row failure update" });
  assert.equal(settledRecord.state, "failed");
  assert.equal(settledRecord.delivery, "uncertain");
});

// Variants: "gate" releases custody inside the prompt gate; "intent-gate" does the same for an
// intent-backed queued send, whose send intent must also carry the proven no-dispatch receipt; and
// "admission-race" releases custody right after the queue publishes its accepted-admission row, before
// the final freshness check, which must neither record failed activity nor delete that durable row.
for (const variant of ["gate", "intent-gate", "admission-race"]) test(`queued acceptedCompletion follow-up on pre-contact checkout_writer_released enters custody hold without failed activity (${variant})`, { timeout: 6_000 }, async (t) => {
  const withIntent = variant === "intent-gate";
  const raceAtAdmission = variant === "admission-race";
  const queuedIntentId = "queued_custody_intent";
  const conversationId = `custody-queued-accepted-hold-${variant}`;
  const turnId = `custody-queued-accepted-turn-${variant}`;
  const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-custody-hold-repo-"));
  t.after(async () => {
    await fs.rm(repoDir, { recursive: true, force: true }).catch(() => {});
  });
  execFileSync("git", ["init", "-q", repoDir]);
  execFileSync("git", ["-C", repoDir, "config", "user.email", "test@example.com"]);
  execFileSync("git", ["-C", repoDir, "config", "user.name", "Test"]);
  execFileSync("git", ["-C", repoDir, "commit", "-q", "--allow-empty", "-m", "init"]);

  const firstEntered = deferred();
  const releaseFirst = deferred();
  t.after(() => releaseFirst.resolve());
  let turn = 0;
  let childIdRef = null;
  let rootDirRef = null;

  const releaseCustody = async () => {
    const child = (await f.store.read({ childId: childIdRef })).child;
    const ledger = createChildTransferLedger({ rootDir: rootDirRef });
    await ledger.reconcileCheckoutLock({
      parentTaskId: conversationId,
      creatorChildId: child.worktree.creatorChildId ?? childIdRef,
      worktreePath: child.worktree.path,
      childId: childIdRef,
      reason: "released before prompt gate",
    });
  };
  const f = await createHarness(t, {
    resolveTarget: async () => ({ target: repoDir }),
    sendMessage: async (request) => {
      turn++;
      if (turn === 1) {
        await request.assertPromptRouteNotPaused();
        firstEntered.resolve();
        await releaseFirst.promise;
        return {
          turnComplete: true,
          sessionClosed: false,
          cleanupComplete: true,
          nextJobId: "job-2",
          messages: [{ messageId: "reply-1", actor: "agent", text: "first done" }],
        };
      }
      if (!raceAtAdmission && turn === 2) await releaseCustody();
      await request.assertPromptRouteNotPaused();
      return {
        turnComplete: true,
        sessionClosed: false,
        cleanupComplete: true,
        nextJobId: "job-3",
        messages: [{ messageId: "reply-2", actor: "agent", text: "unexpected" }],
      };
    },
  });
  rootDirRef = f.rootDir;

  const headSha = execFileSync("git", ["-C", repoDir, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const choice = {
    conversationId,
    projectRoot: repoDir,
    agentKinds: [agentConfig.kind],
    agentConfigs: [{ ...agentConfig, targetMode: "isolated-worktree" }],
  };
  const prepared = await f.host.prepareGrant(choice);
  assert.equal(prepared.ok, true, prepared.error);
  assert.equal((await f.host.grantCommit({
    ...choice,
    threadId: conversationId,
    turnId,
    intentId: prepared.json.intentId,
  })).ok, true);

  const makeOrigin = (callId) => {
    const checkout = { checkoutRoot: repoDir, head: headSha };
    return {
      threadId: conversationId,
      turnId,
      callId,
      hostId: "local",
      assertCurrent: () => {},
      assertCheckout: async () => {},
      retainFollowUpTurn: async () => ({
        threadId: conversationId,
        turnId,
        callId,
        hostId: "local",
        assertCurrent: () => {},
        assertCheckout: async () => {},
        release: () => {},
        checkout,
      }),
      checkout,
    };
  };
  const firstOrigin = makeOrigin("queued-accepted-custody-start");
  const firstTurn = f.host.nativeSend({
    conversationId,
    sourceThreadId: conversationId,
    sourceTurnId: turnId,
    sourceHostId: "local",
    sourceCallId: "queued-accepted-custody-start",
    agentKind: agentConfig.kind,
    modelId: agentConfig.modelId,
    effortId: agentConfig.effortId,
    targetMode: "isolated-worktree",
    message: "Initial worktree turn",
  }, firstOrigin);

  await Promise.race([
    firstEntered.promise,
    firstTurn.then((res) => {
      if (!res?.ok) throw new Error(`firstTurn failed before sendMessage: ${res?.error ?? res?.code ?? "unknown"}`);
    }),
    delay(4000).then(() => { throw new Error("timed out waiting for firstEntered"); }),
  ]);
  childIdRef = (await f.store.list({ parentTaskId: conversationId })).children[0]?.childId;
  assert.ok(childIdRef, "initial worktree child must exist");

  const nativeOrigin = makeOrigin("queued-accepted-custody-call");
  const sendParams = (callId, message, extra = {}) => ({
    conversationId,
    sourceThreadId: conversationId,
    sourceTurnId: turnId,
    sourceHostId: "local",
    sourceCallId: callId,
    childId: childIdRef,
    agentKind: agentConfig.kind,
    modelId: agentConfig.modelId,
    effortId: agentConfig.effortId,
    targetMode: "isolated-worktree",
    completion: "accepted",
    message,
    ...extra,
  });
  const queuedParams = sendParams("queued-accepted-custody-call", "Queued accepted follow-up",
    withIntent ? { intentId: queuedIntentId } : {});
  const queued = await Promise.race([
    f.host.nativeSend(queuedParams, nativeOrigin),
    delay(4000).then(() => { throw new Error("timed out waiting for queued nativeSend admission"); }),
  ]);
  assert.equal(queued.ok, true, queued.error);
  assert.equal(queued.json.delivery, "queued");
  const queuedMessageId = queued.json.messageId;
  // A second queued send waits behind the head that will become the custody hold.
  const tail = await f.host.nativeSend(sendParams("queued-tail-call", "Waiting tail follow-up"),
    makeOrigin("queued-tail-call"));
  assert.equal(tail.ok, true, tail.error);
  assert.equal(tail.json.delivery, "queued");
  const tailMessageId = tail.json.messageId;

  // The durable admission row is the queued assignment's only recovery evidence. It must never be
  // deleted on the way to the custody hold: the queue replaces it in place with the held record.
  const removedPaths = [];
  const realRm = fs.rm;
  fs.rm = async (target, ...rest) => { removedPaths.push(String(target)); return realRm.call(fs, target, ...rest); };
  syncBuiltinESMExports();
  t.after(() => { fs.rm = realRm; syncBuiltinESMExports(); });

  let racedAtAdmission = false;
  if (raceAtAdmission) {
    const realRename = fs.rename;
    fs.rename = async (from, to, ...rest) => {
      const result = await realRename.call(fs, from, to, ...rest);
      if (!racedAtAdmission && String(to).includes(queuedMessageId)) {
        const body = await fs.readFile(to, "utf8").catch(() => "");
        if (body.includes('"state":"dispatching"')) { racedAtAdmission = true; await releaseCustody(); }
      }
      return result;
    };
    syncBuiltinESMExports();
    t.after(() => { fs.rename = realRename; syncBuiltinESMExports(); });
  }

  releaseFirst.resolve();
  const firstRes = await Promise.race([
    firstTurn,
    delay(4000).then(() => { throw new Error("timed out waiting for firstTurn"); }),
  ]);
  assert.equal(firstRes.ok, true, firstRes.error);

  const heldRecord = await waitFor(async () => {
    const records = await listQueueRecords(f.rootDir, childIdRef);
    const match = records.find((record) => record.messageId === queuedMessageId);
    return match && match.state === "held" ? match : null;
  }, { label: "queued accepted follow-up custody hold", timeoutMs: 4000 });
  assert.equal(heldRecord.state, "held");
  assert.equal(heldRecord.delivery, "not-dispatched");
  assert.ok(heldRecord.custodyHold, "custodyHold metadata must be persisted");
  assert.deepEqual(removedPaths.filter((entry) => entry.includes(queuedMessageId)), [],
    "the queued row's durable record is never deleted before the custody hold replaces it");

  if (raceAtAdmission) assert.equal(racedAtAdmission, true, "custody was released after the admission row was published");
  if (withIntent) {
    // The intent already reached prompt-invoked, so it can never re-arm. It must carry the proven
    // no-dispatch receipt so a replay reports the pre-contact release, not contact uncertainty.
    const intent = await createChildTransferLedger({ rootDir: f.rootDir }).readSendIntent(conversationId, queuedIntentId);
    assert.equal(intent?.held, true, "the queued custody hold persists the held send intent");
    assert.equal(intent?.receipt?.code, "checkout_writer_released");
    assert.equal(sendIntentRearmable(intent), false);
  }

  const finalChild = (await f.store.read({ childId: childIdRef })).child;
  assert.notEqual(finalChild.status, "reconciliation-required");
  const failedActivities = (finalChild.activity ?? []).filter(
    (entry) => entry.messageId === queuedMessageId && entry.stage === "failed-unconfirmed",
  );
  assert.equal(failedActivities.length, 0, "custody hold must not record spurious failed-unconfirmed activity");
  const turnFailures = (finalChild.evidence ?? []).filter(
    (entry) => entry.kind === "turn-failure" && entry.promptMessageId === queuedMessageId,
  );
  assert.equal(turnFailures.length, 0, "custody hold must not record turn-failure evidence");

  // A held head whose send intent can no longer re-arm stays an ordered barrier, so the owner can
  // retire it explicitly. Retirement replaces the held record in place with a failed, never-dispatched
  // record (no durable evidence is dropped), releases the rows behind it, and repeating it is an
  // idempotent success rather than a refusal.
  const beforeRetire = await f.host.read({ conversationId, childId: childIdRef });
  assert.equal((beforeRetire.json.followUps?.items ?? []).some((item) => item.messageId === queuedMessageId), true,
    "the held head is listed with its message id, so it can be retired");
  const turnsBeforeRetire = turn;
  const intentApi = createChildTransferLedger({ rootDir: f.rootDir });
  const intentBefore = withIntent ? await intentApi.readSendIntent(conversationId, queuedIntentId) : null;
  const retired = await f.host.deleteQueuedFollowUp({ conversationId, childId: childIdRef, messageId: queuedMessageId });
  assert.equal(retired.ok, true, retired.error);
  const retiredRecord = await waitFor(async () => {
    const records = await listQueueRecords(f.rootDir, childIdRef);
    const match = records.find((record) => record.messageId === queuedMessageId);
    return match && match.state === "failed" ? match : null;
  }, { label: "custody-held head retired", timeoutMs: 4000 });
  assert.equal(retiredRecord.delivery, "not-dispatched");
  const afterRetire = await f.host.read({ conversationId, childId: childIdRef });
  assert.equal((afterRetire.json.followUps?.items ?? []).some((item) => item.messageId === queuedMessageId), false,
    "the retired head no longer blocks the queue");
  const repeated = await f.host.deleteQueuedFollowUp({ conversationId, childId: childIdRef, messageId: queuedMessageId });
  assert.equal(repeated.ok, true, repeated.error);

  // The waiting tail is no longer queued behind the retired head: the queue processes it, and with
  // custody still released it becomes its own custody hold instead of staying queued forever.
  const tailRecord = await waitFor(async () => {
    const records = await listQueueRecords(f.rootDir, childIdRef);
    const match = records.find((record) => record.messageId === tailMessageId);
    return match && match.state !== "queued" ? match : null;
  }, { label: "waiting tail released from behind the retired head", timeoutMs: 4000 });
  assert.equal(tailRecord.state, "held");

  // A fresh send queues behind the tail, never behind the retired head, and no retired message is
  // dispatched again: the adapter saw at most the tail's own attempt since the retirement.
  const fresh = await f.host.nativeSend(
    sendParams("queued-fresh-call", "Fresh follow-up after retirement", withIntent ? { intentId: "fresh_custody_intent" } : {}),
    makeOrigin("queued-fresh-call"));
  assert.equal(fresh.ok, true, fresh.error);
  assert.equal(fresh.json.delivery, "queued");
  const listed = (await f.host.read({ conversationId, childId: childIdRef })).json.followUps?.items ?? [];
  assert.equal(listed.some((item) => item.messageId === queuedMessageId), false, "the retired head is not revived");
  assert.equal(listed.some((item) => item.messageId === fresh.json.messageId), true);
  assert.ok(turn <= turnsBeforeRetire + 1, "retirement and a fresh send never replay the retired prompt");

  if (withIntent) {
    // The old intent keeps its proof: still held with the pre-contact receipt, never re-armable, and
    // an identical resend replays that proven receipt without contacting the adapter.
    const intentAfter = await intentApi.readSendIntent(conversationId, queuedIntentId);
    assert.equal(intentAfter?.held, true);
    assert.equal(intentAfter?.receipt?.code, "checkout_writer_released");
    assert.deepEqual(intentAfter?.receipt, intentBefore?.receipt, "retirement does not overwrite the proof");
    assert.equal(sendIntentRearmable(intentAfter), false);
    const turnsBeforeReplay = turn;
    const replay = await f.host.nativeSend(queuedParams, makeOrigin("queued-accepted-custody-call"));
    assert.equal(replay.ok, false);
    assert.notEqual(replay.code, "intent-contact-uncertain");
    assert.equal(replay.code, "checkout_writer_released");
    assert.equal(replay.delivery, "not-dispatched");
    assert.equal(replay.newIntentIdRequired, true);
    assert.doesNotMatch(JSON.stringify(replay), /intent-contact-uncertain/);
    assert.equal(turn, turnsBeforeReplay, "an identical resend never reaches the adapter");
  }
});

test("accepted acknowledgement settling failure during persistFollowUpRecord updates in-memory row to failed uncertain", async (t) => {
  const conversationId = "accepted-race-persist-fail";
  const turnId = "accepted-race-persist-fail-turn";
  let turn = 0;
  let rootDirRef = null;
  const lockAcquired = deferred();
  const releaseLock = deferred();
  let lockTask = null;
  let settlementRecorded = false;

  const f = await createHarness(t, {
    hostOptions: { dispatchAckTimeoutMs: 100 },
    wrapStore: (inner) => ({
      ...inner,
      async appendEvidence(args) {
        const result = await inner.appendEvidence(args);
        if (turn === 2 && !settlementRecorded && args?.kind === "turn-failure") {
          settlementRecorded = true;
          setTimeout(() => releaseLock.resolve(), 25);
        }
        return result;
      },
    }),
    sendMessage: async (request) => {
      turn++;
      if (turn === 2) {
        const queueDir = path.join(rootDirRef, "follow-up-queues");
        lockTask = withJournalLock(queueDir, async () => {
          lockAcquired.resolve();
          await releaseLock.promise;
        });
        await lockAcquired.promise;
        await delay(180);
        assert.equal((await f.host.revokeGrant({
          conversationId,
          threadId: conversationId,
          turnId,
        })).ok, true);
      }
      await request.assertPromptRouteNotPaused();
      return {
        turnComplete: true,
        sessionClosed: false,
        cleanupComplete: true,
        nextJobId: `job-${turn + 1}`,
        messages: [{ messageId: `reply-${turn}`, actor: "agent", text: "ok" }],
      };
    },
  });
  rootDirRef = f.rootDir;

  const source = await commitTurnGrant(f, conversationId, turnId);
  const started = await f.host.codexSend({
    ...source,
    sourceCallId: "persist-race-start",
    message: "Initial turn",
  });
  assert.equal(started.ok, true, started.error);
  const childId = started.json.childId;

  const followUp = await f.host.codexSend({
    ...source,
    sourceCallId: "persist-race-followup",
    childId,
    completion: "accepted",
    message: "Accepted follow-up racing persist",
  });
  if (lockTask) await lockTask;
  assert.equal(followUp.ok, true, followUp.error);
  const messageId = followUp.json.messageId;
  assert.ok(messageId);

  // Immediately upon return (before any async refreshFollowUpRecent completes),
  // both in-memory followUpRecent and durable disk state must report failed/uncertain.
  const immediateRead = await f.host.read({ conversationId, childId });
  assert.equal(immediateRead.ok, true, immediateRead.error);
  const immediateRow = (immediateRead.json.followUps?.recent ?? []).find((row) => row.messageId === messageId);
  assert.ok(immediateRow, "follow-up row must be present in memory");
  assert.equal(immediateRow.state, "failed");
  assert.equal(immediateRow.delivery, "uncertain");

  await delay(80);
  const afterRefreshRead = await f.host.read({ conversationId, childId });
  const afterRefreshRow = (afterRefreshRead.json.followUps?.recent ?? []).find((row) => row.messageId === messageId);
  assert.equal(afterRefreshRow?.state, "failed");
  assert.equal(afterRefreshRow?.delivery, "uncertain");

  const records = await listQueueRecords(f.rootDir, childId);
  const diskRow = records.find((record) => record.messageId === messageId);
  assert.equal(diskRow?.state, "failed");
  assert.equal(diskRow?.delivery, "uncertain");
});

test("outer queue catch refuses unstamped spoofed checkout_writer_released without ledger corroboration", async (t) => {
  const conversationId = "custody-outer-catch-spoof";
  const turnId = "custody-outer-catch-spoof-turn";
  const firstEntered = deferred();
  const releaseFirst = deferred();
  t.after(() => releaseFirst.resolve());
  let turn = 0;
  let armSpoofThrow = false;
  let drainChecks = 0;
  let spoofThrown = false;

  const f = await createHarness(t, {
    hostOptions: {
      checkPlanApproval: (params) => {
        if (armSpoofThrow && !spoofThrown && params?.sourceThreadId === conversationId && params?.sourceCallId === undefined) {
          drainChecks++;
          if (drainChecks >= 2) {
            spoofThrown = true;
            throw Object.assign(new Error("spoofed pre-gate custody release"), {
              code: "checkout_writer_released",
              checkoutKey: "spoof-uncorroborated-key",
              releasedOwnerEpoch: 1,
            });
          }
        }
        return true;
      },
      explainPlanApproval: () => "plan-not-observed",
    },
    sendMessage: async (request) => {
      turn++;
      await request.assertPromptRouteNotPaused();
      if (turn === 1) {
        firstEntered.resolve();
        await releaseFirst.promise;
        return {
          turnComplete: true,
          sessionClosed: false,
          cleanupComplete: true,
          nextJobId: "job-2",
          messages: [{ messageId: "reply-1", actor: "agent", text: "first done" }],
        };
      }
      return {
        turnComplete: true,
        sessionClosed: false,
        cleanupComplete: true,
        nextJobId: "job-3",
        messages: [{ messageId: "reply-2", actor: "agent", text: "unexpected" }],
      };
    },
  });

  const source = await commitTurnGrant(f, conversationId, turnId);
  const firstTurn = f.host.codexSend({
    ...source,
    sourceCallId: "outer-spoof-start",
    message: "First turn",
  });

  await firstEntered.promise;
  const childId = (await f.store.list({ parentTaskId: conversationId })).children[0]?.childId;
  assert.ok(childId);

  const queued = await f.host.codexSend({
    ...source,
    sourceCallId: "queued-outer-spoof-call",
    childId,
    message: "Queued follow-up hitting spoofed outer throw",
  });
  assert.equal(queued.ok, true, queued.error);
  assert.equal(queued.json.delivery, "queued");
  const queuedMessageId = queued.json.messageId;

  armSpoofThrow = true;
  releaseFirst.resolve();
  assert.equal((await firstTurn).ok, true);

  const settled = await waitFor(async () => {
    const view = await f.host.read({ conversationId, childId });
    const row = (view.json?.followUps?.recent ?? []).find((entry) => entry.messageId === queuedMessageId);
    return row && (row.state === "failed" || row.state === "held") ? row : null;
  }, { label: "outer catch spoofed custody rejection" });
  assert.equal(spoofThrown, true, "pre-gate spoofed error must have been thrown");
  assert.equal(settled.state, "failed", "uncorroborated checkout_writer_released must never enter custody hold");
  assert.equal(settled.delivery, "not-dispatched");
});

test("a held queued follow-up re-arms under the same send intent only while that intent never reached the adapter", () => {
  for (const fresh of [{ state: "reserved", contactPossible: false, delivery: "not-dispatched" },
    { state: "preparing" }, { state: "reserved" }]) assert.equal(sendIntentRearmable(fresh), true);
  const advanced = [
    { state: "prompt-invoked", contactPossible: true, delivery: "invoked-unconfirmed" },
    { state: "settled", provenNoContact: true, delivery: "not-dispatched" },
    { state: "held", held: true, delivery: "not-dispatched" },
    { state: "contact-possible", contactPossible: true },
    { state: "reserved", contactPossible: true },
    { state: "reserved", delivery: "uncertain" },
    { state: "reserved", expired: true },
    { state: "reserved", tombstone: true },
    null, undefined, "reserved", {},
  ];
  for (const intent of advanced) assert.equal(sendIntentRearmable(intent), false);
});

test("branded adapter pre-write follow-up refusal is specifically classified with non-blank detail and not-dispatched", async (t) => {
  const conversationId = "adapter-prewrite-clean-closure";
  const turnId = "turn-prewrite-clean";
  let turn = 0;
  const f = await createHarness(t, {
    sendMessage: async (request) => {
      turn += 1;
      if (turn === 2) {
        throw beforePromptWriteRefusal(Object.assign(
          new Error("Claude ACP crossed the USD 100 post-request stop threshold"),
          {
            code: "CLAUDE_COST_THRESHOLD_EXCEEDED",
            beforePromptWrite: true,
            failure: { refusal: "claude-cost-limit" },
            sessionClosed: true,
            cleanupComplete: true,
          },
        ));
      }
      await request.assertPromptRouteNotPaused();
      return {
        turnComplete: true,
        sessionClosed: false,
        cleanupComplete: true,
        nextJobId: `job-${turn + 1}`,
        messages: [{ messageId: `reply-${turn}`, actor: "agent", text: "ok" }],
      };
    },
  });

  const source = await commitTurnGrant(f, conversationId, turnId);
  const started = await f.host.codexSend({ ...source, sourceCallId: "prewrite-start", message: "Initial turn" });
  assert.equal(started.ok, true, started.error);
  const childId = started.json.childId;

  const followUp = await f.host.codexSend({
    ...source,
    sourceCallId: "prewrite-followup",
    childId,
    message: "Follow-up over threshold",
  });
  assert.equal(followUp.ok, false);
  assert.equal(followUp.code, "CLAUDE_COST_THRESHOLD_EXCEEDED");
  assert.equal(followUp.delivery, "not-dispatched");
  assert.equal(followUp.status, "failed");

  const child = (await f.store.read({ childId })).child;
  assert.equal(child.status, "failed");
  assert.equal(child.lastFailure?.diagnostic?.reason, "CLAUDE_COST_THRESHOLD_EXCEEDED");
  assert.equal(child.lastFailure?.diagnostic?.detail, "; refusal=claude-cost-limit; cause=before-prompt-write");
  assert.equal(classifyDeliveryProof(child, child.messages.at(-1)), "not-dispatched");
});

test("branded adapter pre-write refusal with unproven cleanup stays reconciliation-required while recording pre-write proof", async (t) => {
  const conversationId = "adapter-prewrite-unproven-cleanup";
  const turnId = "turn-prewrite-unproven";
  let turn = 0;
  const f = await createHarness(t, {
    sendMessage: async (request) => {
      turn += 1;
      if (turn === 2) {
        throw beforePromptWriteRefusal(Object.assign(
          new Error("CURRENT_CHECKOUT_PROMPT_AUTHORIZATION_CHANGED"),
          {
            code: "CURRENT_CHECKOUT_PROMPT_AUTHORIZATION_CHANGED",
            beforePromptWrite: true,
            failure: { refusal: "current-checkout-changed" },
            sessionClosed: false,
            cleanupComplete: false,
          },
        ));
      }
      await request.assertPromptRouteNotPaused();
      return {
        turnComplete: true,
        sessionClosed: false,
        cleanupComplete: true,
        nextJobId: `job-${turn + 1}`,
        messages: [{ messageId: `reply-${turn}`, actor: "agent", text: "ok" }],
      };
    },
  });

  const source = await commitTurnGrant(f, conversationId, turnId);
  const started = await f.host.codexSend({ ...source, sourceCallId: "unproven-start", message: "Initial turn" });
  assert.equal(started.ok, true, started.error);
  const childId = started.json.childId;

  const followUp = await f.host.codexSend({
    ...source,
    sourceCallId: "unproven-followup",
    childId,
    message: "Follow-up with changed checkout",
  });
  assert.equal(followUp.ok, false);
  assert.equal(followUp.code, "CURRENT_CHECKOUT_PROMPT_AUTHORIZATION_CHANGED");
  assert.equal(followUp.delivery, "not-dispatched");
  assert.equal(followUp.status, "reconciliation-required");

  const child = (await f.store.read({ childId })).child;
  assert.equal(child.status, "reconciliation-required");
  assert.equal(child.lastFailure?.diagnostic?.reason, "CURRENT_CHECKOUT_PROMPT_AUTHORIZATION_CHANGED");
  assert.equal(child.lastFailure?.diagnostic?.detail, "; refusal=current-checkout-changed; cause=before-prompt-write");
  assert.equal(classifyDeliveryProof(child, child.messages.at(-1)), "not-dispatched");
});

test("post-write or post-gate error carrying pre-write brand or transportCause stays uncertain and reconciliation-required", async (t) => {
  for (const mode of ["after-gate-no-local-write", "after-local-write"]) {
    const conversationId = `post-write-protection-${mode}`;
    const turnId = `turn-${mode}`;
    let turn = 0;
    const f = await createHarness(t, {
      sendMessage: async (request) => {
        turn += 1;
        if (turn === 2) {
          await request.assertPromptRouteNotPaused();
          if (mode === "after-local-write") {
            await request.onLocalWrite?.({
              method: "session/prompt",
              completed: true,
              requestId: 1,
              observedAt: new Date().toISOString(),
            });
          }
          throw beforePromptWriteRefusal(Object.assign(
            new Error("late failure pretending to be pre-write"),
            {
              code: "CLAUDE_COST_THRESHOLD_EXCEEDED",
              beforePromptWrite: true,
              provenNoContact: true,
              failure: { refusal: "claude-cost-limit", transportCause: "before-prompt-write" },
              sessionClosed: true,
              cleanupComplete: true,
            },
          ));
        }
        await request.assertPromptRouteNotPaused();
        return {
          turnComplete: true,
          sessionClosed: false,
          cleanupComplete: true,
          nextJobId: `job-${turn + 1}`,
          messages: [{ messageId: `reply-${turn}`, actor: "agent", text: "ok" }],
        };
      },
    });

    const source = await commitTurnGrant(f, conversationId, turnId);
    const started = await f.host.codexSend({ ...source, sourceCallId: `${mode}-start`, message: "Initial turn" });
    assert.equal(started.ok, true, started.error);
    const childId = started.json.childId;

    const followUp = await f.host.codexSend({
      ...source,
      sourceCallId: `${mode}-followup`,
      childId,
      message: "Follow-up after gate release",
    });
    assert.equal(followUp.ok, false, mode);
    assert.equal(followUp.status, "reconciliation-required", mode);
    assert.equal(followUp.delivery, "uncertain", mode);

    const child = (await f.store.read({ childId })).child;
    assert.equal(child.status, "reconciliation-required", mode);
    assert.equal(child.lastFailure?.diagnostic?.detail?.includes("before-prompt-write"), false, mode);
    assert.equal(classifyDeliveryProof(child, child.messages.at(-1)), "uncertain", mode);
  }
});

test("queued acceptedCompletion follow-up released right after invoked-unconfirmed admission row enters custody hold without deleting durable row", { timeout: 6_000 }, async (t) => {
  const conversationId = "custody-queued-accepted-invoked-unconfirmed-race";
  const turnId = "custody-queued-accepted-invoked-unconfirmed-turn";
  const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-custody-hold-invoked-repo-"));
  t.after(async () => {
    await fs.rm(repoDir, { recursive: true, force: true }).catch(() => {});
  });
  execFileSync("git", ["init", "-q", repoDir]);
  execFileSync("git", ["-C", repoDir, "config", "user.email", "test@example.com"]);
  execFileSync("git", ["-C", repoDir, "config", "user.name", "Test"]);
  execFileSync("git", ["-C", repoDir, "commit", "-q", "--allow-empty", "-m", "init"]);

  const firstEntered = deferred();
  const releaseFirst = deferred();
  t.after(() => releaseFirst.resolve());
  let turn = 0;
  let childIdRef = null;
  let rootDirRef = null;

  const releaseCustody = async () => {
    const child = (await f.store.read({ childId: childIdRef })).child;
    const ledger = createChildTransferLedger({ rootDir: rootDirRef });
    await ledger.reconcileCheckoutLock({
      parentTaskId: conversationId,
      creatorChildId: child.worktree.creatorChildId ?? childIdRef,
      worktreePath: child.worktree.path,
      childId: childIdRef,
      reason: "released after acceptedAdmission publish",
    });
  };
  const f = await createHarness(t, {
    resolveTarget: async () => ({ target: repoDir }),
    sendMessage: async (request) => {
      turn++;
      if (turn === 1) {
        await request.assertPromptRouteNotPaused();
        firstEntered.resolve();
        await releaseFirst.promise;
        return {
          turnComplete: true,
          sessionClosed: false,
          cleanupComplete: true,
          nextJobId: "job-2",
          messages: [{ messageId: "reply-1", actor: "agent", text: "first done" }],
        };
      }
      await request.assertPromptRouteNotPaused();
      return {
        turnComplete: true,
        sessionClosed: false,
        cleanupComplete: true,
        nextJobId: "job-3",
        messages: [{ messageId: "reply-2", actor: "agent", text: "unexpected" }],
      };
    },
  });
  rootDirRef = f.rootDir;

  const headSha = execFileSync("git", ["-C", repoDir, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const choice = {
    conversationId,
    projectRoot: repoDir,
    agentKinds: [agentConfig.kind],
    agentConfigs: [{ ...agentConfig, targetMode: "isolated-worktree" }],
  };
  const prepared = await f.host.prepareGrant(choice);
  assert.equal(prepared.ok, true, prepared.error);
  assert.equal((await f.host.grantCommit({
    ...choice,
    threadId: conversationId,
    turnId,
    intentId: prepared.json.intentId,
  })).ok, true);

  const makeOrigin = (callId) => {
    const checkout = { checkoutRoot: repoDir, head: headSha };
    return {
      threadId: conversationId,
      turnId,
      callId,
      hostId: "local",
      assertCurrent: () => {},
      assertCheckout: async () => {},
      retainFollowUpTurn: async () => ({
        threadId: conversationId,
        turnId,
        callId,
        hostId: "local",
        assertCurrent: () => {},
        assertCheckout: async () => {},
        release: () => {},
        checkout,
      }),
      checkout,
    };
  };
  const firstTurn = f.host.nativeSend({
    conversationId,
    sourceThreadId: conversationId,
    sourceTurnId: turnId,
    sourceHostId: "local",
    sourceCallId: "invoked-race-start",
    agentKind: agentConfig.kind,
    modelId: agentConfig.modelId,
    effortId: agentConfig.effortId,
    targetMode: "isolated-worktree",
    message: "Initial worktree turn",
  }, makeOrigin("invoked-race-start"));
  await firstEntered.promise;
  childIdRef = (await f.store.list({ parentTaskId: conversationId })).children[0]?.childId;
  assert.ok(childIdRef);

  const queued = await f.host.nativeSend({
    conversationId,
    sourceThreadId: conversationId,
    sourceTurnId: turnId,
    sourceHostId: "local",
    sourceCallId: "invoked-race-queued",
    childId: childIdRef,
    agentKind: agentConfig.kind,
    modelId: agentConfig.modelId,
    effortId: agentConfig.effortId,
    targetMode: "isolated-worktree",
    completion: "accepted",
    message: "Queued accepted follow-up",
  }, makeOrigin("invoked-race-queued"));
  assert.equal(queued.ok, true, queued.error);
  assert.equal(queued.json.delivery, "queued");
  const queuedMessageId = queued.json.messageId;

  const removedPaths = [];
  const realRm = fs.rm;
  fs.rm = async (target, ...rest) => { removedPaths.push(String(target)); return realRm.call(fs, target, ...rest); };
  let racedAtAcceptedAdmission = false;
  const realRename = fs.rename;
  fs.rename = async (from, to, ...rest) => {
    const result = await realRename.call(fs, from, to, ...rest);
    if (!racedAtAcceptedAdmission && String(to).includes(queuedMessageId)) {
      const body = await fs.readFile(to, "utf8").catch(() => "");
      if (body.includes('"state":"dispatching"') && body.includes('"delivery":"invoked-unconfirmed"')) {
        racedAtAcceptedAdmission = true;
        await releaseCustody();
      }
    }
    return result;
  };
  syncBuiltinESMExports();
  t.after(() => { fs.rm = realRm; fs.rename = realRename; syncBuiltinESMExports(); });

  releaseFirst.resolve();
  assert.equal((await firstTurn).ok, true);

  const heldRecord = await waitFor(async () => {
    const records = await listQueueRecords(f.rootDir, childIdRef);
    const match = records.find((record) => record.messageId === queuedMessageId);
    return match && match.state === "held" ? match : null;
  }, { label: "invoked-unconfirmed admission race custody hold", timeoutMs: 4000 });
  assert.equal(racedAtAcceptedAdmission, true);
  assert.equal(heldRecord.delivery, "not-dispatched");
  assert.ok(heldRecord.custodyHold);
  assert.deepEqual(removedPaths.filter((entry) => entry.includes(queuedMessageId)), []);
  assert.equal(turn, 1, "custody release before final freshness check never reaches the adapter");

  const child = (await f.store.read({ childId: childIdRef })).child;
  assert.notEqual(child.status, "reconciliation-required");
  assert.equal((child.activity ?? []).filter((e) => e.messageId === queuedMessageId && e.stage === "failed-unconfirmed").length, 0);
  assert.equal((child.evidence ?? []).filter((e) => e.kind === "turn-failure" && e.promptMessageId === queuedMessageId).length, 0);
});

test("bindCheckoutWriter reports checkout_writer_released only for the released owner child and preserves CONFLICT for other children", async (t) => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-bind-released-"));
  t.after(async () => {
    await fs.rm(rootDir, { recursive: true, force: true }).catch(() => {});
  });
  const ledger = createChildTransferLedger({ rootDir });
  const key = {
    parentTaskId: "bind-released-parent",
    creatorChildId: "ct_owner",
    worktreePath: "/tmp/bind-released-worktree",
  };
  await ledger.bindInitialCheckout({
    parentTaskId: key.parentTaskId,
    childId: "ct_owner",
    worktreePath: key.worktreePath,
    sourcePath: "/tmp/bind-released-source",
    sourceBranch: "main",
    baseHead: "a".repeat(40),
    branch: "acp/bind-released",
  });
  await ledger.reconcileCheckoutLock({ ...key, childId: "ct_owner", reason: "owner released" });

  await assert.rejects(
    ledger.bindCheckoutWriter({
      ...key,
      childId: "ct_owner",
      sessionId: "session-owner",
      jobId: "job-owner",
      connectionId: "conn-owner",
      controllerGeneration: "gen-1",
    }),
    (err) => err?.code === "checkout_writer_released" &&
      err.delivery === "not-dispatched" &&
      err.activeChildId === "ct_owner" &&
      err.releasedOwnerEpoch === 1,
  );

  await assert.rejects(
    ledger.bindCheckoutWriter({
      ...key,
      childId: "ct_other",
      sessionId: "session-other",
      jobId: "job-other",
      connectionId: "conn-other",
      controllerGeneration: "gen-1",
    }),
    (err) => err?.code === "CONFLICT",
  );
});

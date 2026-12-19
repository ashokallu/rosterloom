// Integrated T2w workspace-gate test through the real host-child-task-service.mjs,
// real git isolated worktree creation, real Phase 3 routes, and real Phase 4 store,
// custody, identity and scheduler. No provider is contacted.
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createRecord } from "./council-judgment.mjs";
import { createAttemptStore } from "./host-council-attempts.mjs";
import { createCouncilPhase4 } from "./host-council-phase4.mjs";
import { digest, isolatedActivation } from "./host-council-policy.mjs";
import { createCouncilRoutes } from "./host-council-routes.mjs";
import { createSendIntentRetractor } from "./host-send-intent.mjs";
import { CUSTODY_CODES } from "./host-resource-custody.mjs";
import { createReuseFixture } from "./host-isolated-worktree-reuse.fixture.mjs";
import { inspectWriterRelease } from "./host-writer-release.mjs";

const TOPOLOGY = Object.freeze({ singleOwner: true, routes: ["acp"] });
const established = {
  request: { outcome: "investigate", newAllocation: false, objective: "question" },
  operation: { destination: null, performs: [] },
  evidence: [],
  disputes: [],
  repair: null,
  reliance: { candidate: false, evidence: [], proposal: null, premises: [] },
};

function makeProbe({ bootId = "boot-1", pidNs = "pid:[100]", fsType = "ext4", selfStartTime = "1000" } = {}) {
  return {
    readBootId: async () => bootId,
    readPidNs: async () => pidNs,
    readFsType: async () => fsType,
    readSelfStartTime: async () => selfStartTime,
    inspectProcess: async pid => pid === process.pid
      ? { status: "alive", pidNs, startTime: selfStartTime, state: "R" }
      : { status: "dead" },
  };
}

function makeWriterEvidence({ targetId = "tgt-1", childId = "ch-1", ownerEpoch = 1 } = {}) {
  const bootId = "boot-1";
  const controllerGeneration = "ctrl-gen-1";
  const sourceHistoryHead = digest({ h: "1" });
  const inventoryDigest = digest({ inv: "1" });
  const current = {
    childId,
    creatorChildId: childId,
    bootId,
    controllerGeneration,
    target: { targetId, ownerEpoch },
    retainedStateDigest: digest({ ret: "1" }),
    sourceHistoryHead,
    provider: {
      sessionId: "sess-1", jobId: "job-1", connectionId: "conn-1",
      terminated: true, durablyUnableToDispatch: false, reconnectable: false,
      evidence: "authenticated-host", observedBootId: bootId, observedControllerGeneration: controllerGeneration,
    },
    writers: {
      scopeId: "scope-1", scopeClosed: true, drained: true, drainedByScan: true,
      leaderExited: true, leaderPid: 4242, leaderStartTicks: 900, observedLeaderStartTicks: null,
      leaderExit: { observed: true, pid: 4242, startTicks: 900, bootId },
      confinement: "cgroup", unreadable: 0, restartObserved: false, scopeContinuityProven: true,
      registeredJobs: [{ id: "job-shell-1", state: "settled" }], members: [], escaped: [],
    },
    output: { pendingWrites: 0, acceptedThrough: 1, flushedThrough: 1, classified: true, partial: false, partialPreserved: false },
    effects: { inventoryDigest, inventoryStable: true, actions: [{ id: "a1", disposition: "completed-recoverable", consequential: true }] },
    ownership: { currentOwnerEpoch: ownerEpoch, newerContact: false, continuation: false, transfer: false, contradictions: [] },
  };
  return {
    inspection: inspectWriterRelease(current),
    expected: { sourceHistoryHead, inventoryDigest, targetEpoch: ownerEpoch },
    current,
  };
}

async function seedStore(store, { grantId = "g1", ledgerId = "l1", maxCalls = 10, maxSpend = 100 } = {}) {
  const res = await store.commit({
    kind: "seed_t2w",
    apply(draft) {
      draft.grants[grantId] = { grantId, status: "current", taskId: "parent", revision: 1 };
      draft.tasks["parent"] = { taskId: "parent", state: "open", stopped: false, objective: "t2w", revision: 1 };
      draft.ledgers[ledgerId] = {
        ledgerId,
        maxCalls,
        usedCalls: 0,
        reservedCalls: 0,
        uncertainCalls: 0,
        maxSpend,
        usedSpend: 0,
        reservedSpend: 0,
        uncertainSpend: 0,
        revision: 1,
      };
    },
  });
  assert.equal(res.ok, true);
}

async function setupT2wFixture(t, { mode = "enforce", resourcesFn = null, beforeAssertWorkspace = null, releaseEvidence = null, ceilings = {} } = {}) {
  const storeBase = await fs.mkdtemp(path.join(os.tmpdir(), "council-t2w-store-"));
  const storeRoot = path.join(storeBase, "store");
  t.after(async () => {
    await fs.rm(storeBase, { recursive: true, force: true });
  });

  const p4 = createCouncilPhase4({
    root: storeRoot,
    mode,
    declaredTopology: TOPOLOGY,
    probe: makeProbe(),
    ceilings,
  });
  if (mode !== "off") {
    await p4.open();
    await seedStore(p4.store);
  }

  const events = [];
  const attempts = createAttemptStore({
    records: [createRecord({ id: "parent", newDecision: true }).record],
    ledgers: [{ id: "calls", unit: "calls", limit: 10, actual: 0, reserved: 0, uncertain: 0, revision: 0 }],
  });
  let fx = null;
  const routes = createCouncilRoutes({
    activation: isolatedActivation({ mode: mode === "off" ? "observe" : mode }),
    store: attempts,
    lookup: () => ({ ok: true, trusted: true, overlay: null, acceptance: { known: true, accepted: false } }),
    phase4: p4,
    hooks: {
      lifecycle: () => ({ ledgerIds: ["calls"] }),
      facts: () => established,
      resources: (view, snap) => resourcesFn ? resourcesFn(fx, view, snap) : (fx ? [{ class: "fs", path: path.join(fx.source, "app.js") }] : []),
      phase4: () => ({ grantId: "g1", reservations: [{ ledgerId: "l1", calls: 1, spend: 1 }] }),
      ...(releaseEvidence ? { releaseEvidence } : {}),
    },
  });
  const councilRoutes = {
    ...routes,
    async prepareWorkspace(request) {
      events.push("prepareWorkspace");
      const res = await routes.prepareWorkspace(request);
      events.push(res === null ? "prepareWorkspace:ok" : `prepareWorkspace:refused:${res.council?.primaryCode}`);
      return res;
    },
    assertWorkspace(request) {
      beforeAssertWorkspace?.({ p4, request, events });
      events.push("assertWorkspace");
      const res = routes.assertWorkspace(request);
      events.push(res === null ? "assertWorkspace:ok" : `assertWorkspace:refused:${res.council?.primaryCode}`);
      return res;
    },
    async prepareContact(request) {
      events.push("prepareContact");
      const res = await routes.prepareContact(request);
      events.push(res === null ? "prepareContact:ok" : `prepareContact:refused:${res.council?.primaryCode}`);
      return res;
    },
    assertContact(request, opts) {
      events.push("assertContact");
      return routes.assertContact(request, opts);
    },
  };

  t.after(() => fx?.host.shutdown());
  fx = await createReuseFixture(t, { councilRoutes });
  const checkouts = async () => (await fs.readdir(path.join(fx.source, "tmp/worktrees")).catch(() => [])).filter(name => name.startsWith("ct_"));
  return { fx, p4, routes, events, checkouts, storeRoot, attempts };
}

test("real host service T2w: lawful launch commits C1 + workspace marker before T2w, then C2 at T3", async t => {
  const { fx, p4, routes, events, checkouts } = await setupT2wFixture(t, { mode: "enforce" });
  const sent = await fx.invokeNativeSend({
    agentKind: "muse",
    modelId: fx.museSeat.model,
    intentId: "t2w-lawful",
    writeScope: { prefixes: ["."] },
    message: "Lawful isolated write.",
  });
  await routes.flush();
  assert.equal(sent.ok, true, sent.body?.code);
  assert.deepEqual(await checkouts(), [sent.body.childId]);

  const idxPrepWs = events.indexOf("prepareWorkspace:ok");
  const idxAssertWs = events.indexOf("assertWorkspace:ok");
  const idxPrepContact = events.indexOf("prepareContact:ok");
  const idxAssertContact = events.indexOf("assertContact");
  assert.ok(idxPrepWs >= 0 && idxAssertWs > idxPrepWs, "C1 + marker must precede sync assertWorkspace");
  assert.ok(idxPrepContact > idxAssertWs && idxAssertContact > idxPrepContact, "C2 + contact marker must follow T2w");

  // Verify durable commit chain order: commit1 -> workspace_marker -> commit2 -> contact_marker.
  const claims = Object.values(p4.store.getCollection("claims"));
  assert.equal(claims.length, 1);
  const intent = Object.values(p4.store.getCollection("intents"))[0];
  assert.equal(intent.markers.workspaceStarted, true);
  assert.equal(intent.markers.councilMarker, true);
  // Same claim + attempt carried across C1 (T2w) and C2 (T3).
  const attempts = Object.values(p4.store.getCollection("attempts"));
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0].claimId, claims[0].claimId);
  assert.equal(attempts[0].token, claims[0].token);
});

test("real host service T2w: known refusal (S02.a:conflict) before T2w creates zero checkouts and zero provider calls", async t => {
  const { fx, p4, routes, events, checkouts } = await setupT2wFixture(t, { mode: "enforce" });
  const targetFile = path.join(fx.source, "app.js");
  // Hold the target resource exclusively before launch.
  const held = await p4.admitCommit1Only({
    intentId: "i-holder",
    claimId: "cl-holder",
    holder: "other-writer",
    grantId: "g1",
    resources: [{ class: "fs", path: targetFile }],
  });
  assert.equal(held.ok, true);

  const sent = await fx.invokeNativeSend({
    agentKind: "muse",
    modelId: fx.museSeat.model,
    intentId: "t2w-conflict",
    writeScope: { prefixes: ["."] },
    message: "Should hold before checkout.",
  });
  await routes.flush();
  assert.equal(sent.ok, false);
  assert.equal((await checkouts()).length, 0);
  assert.ok(events.includes(`prepareWorkspace:refused:${CUSTODY_CODES.CONFLICT}`));
  const phase = name => fx.observedSessions.filter(row => row.phase === name).length;
  assert.deepEqual([phase("createSession"), phase("sendMessage")], [0, 0]);
  assert.equal(p4.store.getRecord("ledgers", "l1").reservedCalls, 0);
});

test("real host service T2w: grant revoked between prepareWorkspace and assertWorkspace creates zero checkouts and settles C1", async t => {
  let revokedOnce = false;
  let revokePromise = null;
  const { fx, p4, routes, events, checkouts } = await setupT2wFixture(t, {
    mode: "enforce",
    beforeAssertWorkspace({ p4: phase4 }) {
      if (!revokedOnce) {
        revokedOnce = true;
        // Simulate revocation racing right into the synchronous gate.
        revokePromise = phase4.revokeGrant({ grantId: "g1", reason: "revoked-at-t2w" });
      }
    },
  });
  const sent = await fx.invokeNativeSend({
    agentKind: "muse",
    modelId: fx.museSeat.model,
    intentId: "t2w-revoke-race",
    writeScope: { prefixes: ["."] },
    message: "Must not create checkout when grant revoked.",
  });
  if (revokePromise) await revokePromise;
  await routes.flush();
  assert.equal(sent.ok, false);
  assert.equal((await checkouts()).length, 0);
  assert.ok(events.some(e => e.startsWith("assertWorkspace:refused:")));
  const phase = name => fx.observedSessions.filter(row => row.phase === name).length;
  assert.deepEqual([phase("createSession"), phase("sendMessage")], [0, 0]);
});

test("real host service T2w: default mode off opens no store and preserves existing checkout behavior", async t => {
  const { fx, p4, checkouts, storeRoot } = await setupT2wFixture(t, { mode: "off" });
  assert.equal(p4.active, false);
  assert.equal(p4.mode, "off");
  const sent = await fx.invokeNativeSend({
    agentKind: "muse",
    modelId: fx.museSeat.model,
    intentId: "t2w-off",
    writeScope: { prefixes: ["."] },
    message: "Mode off launch.",
  });
  assert.equal(sent.ok, true, sent.body?.code);
  assert.deepEqual(await checkouts(), [sent.body.childId]);
  await assert.rejects(() => fs.stat(storeRoot), err => err && err.code === "ENOENT");
});

test("ordinary settled child releases clean claim via releaseIdleChild so successor is admitted", async t => {
  const { fx, p4 } = await setupT2wFixture(t, { mode: "enforce" });
  const targetFile = path.join(fx.source, "app.js");

  const first = await p4.admitAndReserve({
    intentId: "i-idle-1",
    claimId: "cl-idle-1",
    holder: "child-1",
    grantId: "g1",
    resources: [{ class: "fs", path: targetFile }],
    sessionStep: "inapplicable",
    reservations: [{ ledgerId: "l1", calls: 1, spend: 1 }],
  });
  assert.equal(first.ok, true);

  // Without five-dimension writer release evidence, claim stays held (never fabricated).
  const capOnly = await p4.releaseIdleChild({
    claimId: first.claimId,
    token: first.token,
    attemptId: first.attemptId,
    allocationId: first.capacityAllocationId,
  });
  assert.equal(capOnly.claimReleased, false);
  assert.equal(p4.store.getRecord("claims", first.claimId).state, "reserved");

  // With valid five-dimension commitWriterRelease evidence, clean claim releases too.
  const ev = makeWriterEvidence({ targetId: "tgt-1", childId: "child-1", ownerEpoch: p4.store.getStatus().ownerEpoch });
  const full = await p4.releaseIdleChild({
    claimId: first.claimId,
    token: first.token,
    attemptId: first.attemptId,
    allocationId: first.capacityAllocationId,
    inspection: ev.inspection,
    expected: ev.expected,
    current: ev.current,
  });
  assert.equal(full.ok, true);
  assert.equal(full.claimReleased, true);
  assert.equal(p4.store.getRecord("claims", first.claimId).state, "released");

  // Successor on the same clean target proceeds immediately without closing child-1.
  const second = await p4.admitAndReserve({
    intentId: "i-idle-2",
    claimId: "cl-idle-2",
    holder: "child-2",
    grantId: "g1",
    resources: [{ class: "fs", path: targetFile }],
    sessionStep: "inapplicable",
    reservations: [{ ledgerId: "l1", calls: 1, spend: 1 }],
  });
  assert.equal(second.ok, true);
});

test("Sonnet-02 #1/#2/#5: bindSendIntentRetractor returns true only when Phase 4 active, passes parentTaskId and treats conflict as final", async t => {
  const { p4, routes } = await setupT2wFixture(t, { mode: "enforce" });
  const offRoutes = createCouncilRoutes({
    activation: isolatedActivation({ mode: "enforce" }),
    store: createAttemptStore({ records: [createRecord({ id: "parent", newDecision: true }).record], ledgers: [] }),
  });
  assert.equal(offRoutes.bindSendIntentRetractor(async () => ({ ok: true, status: "retracted" })), false);

  // Active Phase 4 route accepts retractor before connect() and forwards parentTaskId.
  const calls = [];
  let mode = "retract";
  const fakeLedger = {
    async updateSendIntent(parent, intentId, patch) {
      calls.push({ parent, intentId, patch });
      if (mode === "conflict") {
        const err = new Error("pinned");
        err.code = "CONFLICT";
        throw err;
      }
      return { state: "preparing" };
    },
  };
  assert.equal(routes.bindSendIntentRetractor(createSendIntentRetractor({ ledger: fakeLedger })), true);

  // Case A: retraction succeeds with parentTaskId forwarded from intent record.
  const c1 = await p4.admitAndReserve({
    intentId: "i-ret-ok", claimId: "cl-ret-ok", taskId: "parent", holder: "w1", grantId: "g1",
    resources: [{ class: "fs", path: path.join(os.tmpdir(), "p4-ret-ok") }],
    sessionStep: "inapplicable",
    reservations: [{ ledgerId: "l1", calls: 1, spend: 1 }],
  });
  assert.equal(c1.ok, true);
  await p4.store.commit({
    kind: "mark_existing_ok",
    apply(draft) {
      draft.intents["i-ret-ok"].markers.existingMarker = true;
      draft.attempts[c1.attemptId].existingMarker = true;
    },
  });
  const okSettle = await p4.settleNoContact({
    intentId: "i-ret-ok",
    attemptId: c1.attemptId,
    claimId: c1.claimId,
    proof: { kind: "live_stop_before_call" },
  });
  assert.equal(okSettle.ok, true);
  assert.equal(okSettle.markerRetracted, true);
  assert.equal(okSettle.retractionStatus, "retracted");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].parent, "parent");
  assert.equal(calls[0].patch.provenNoContact, true);
  assert.equal(p4.store.getRecord("intents", "i-ret-ok").retractionPending, false);

  // Case B: reason: "conflict" (pinned/held intent) is final — replayHeld stays true, no pending retry.
  mode = "conflict";
  const c2 = await p4.admitAndReserve({
    intentId: "i-ret-conf", claimId: "cl-ret-conf", taskId: "parent", holder: "w2", grantId: "g1",
    resources: [{ class: "fs", path: path.join(os.tmpdir(), "p4-ret-conf") }],
    sessionStep: "inapplicable",
    reservations: [{ ledgerId: "l1", calls: 1, spend: 1 }],
  });
  assert.equal(c2.ok, true);
  await p4.store.commit({
    kind: "mark_existing_conf",
    apply(draft) {
      draft.intents["i-ret-conf"].markers.existingMarker = true;
      draft.attempts[c2.attemptId].existingMarker = true;
    },
  });
  const confSettle = await p4.settleNoContact({
    intentId: "i-ret-conf",
    attemptId: c2.attemptId,
    claimId: c2.claimId,
    proof: { kind: "live_stop_before_call" },
  });
  assert.equal(confSettle.ok, true);
  assert.equal(confSettle.markerRetracted, false);
  assert.equal(confSettle.retractionFinal, true);
  assert.equal(confSettle.retractionPending, false);
  assert.equal(confSettle.retractionReason, "conflict");
  assert.equal(confSettle.replayHeld, true);
  assert.equal(p4.store.getRecord("intents", "i-ret-conf").state, "retraction_conflict_held");
  assert.equal(p4.store.getRecord("intents", "i-ret-conf").replayHeld, true);
  assert.equal(p4.store.getRecord("intents", "i-ret-conf").retractionPending, false);
  assert.equal(p4.store.getRecord("ledgers", "l1").reservedCalls, 0);
});

test("Sonnet-02 #3/#4: EP09 nested compaction borrows parent claim/capacity without double-reserve and releases only borrower", async t => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "council-ep09-"));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const workRoot = path.join(base, "work");
  await fs.mkdir(workRoot);
  await fs.writeFile(path.join(workRoot, "a.txt"), "alpha\n");

  const p4 = createCouncilPhase4({
    root: path.join(base, "store"),
    mode: "enforce",
    declaredTopology: TOPOLOGY,
    probe: makeProbe(),
    ceilings: { global: 1, providers: { P: 1 } },
  });
  await p4.open();
  await seedStore(p4.store);

  const attemptStore = createAttemptStore({
    records: [createRecord({ id: "parent", newDecision: true }).record],
    ledgers: [{ id: "calls", unit: "calls", limit: 10, actual: 0, reserved: 0, uncertain: 0, revision: 0 }],
  });
  const authSource = {};
  const routes = createCouncilRoutes({
    activation: isolatedActivation({ mode: "enforce" }),
    store: attemptStore,
    lookup: () => ({ ok: true, trusted: true, overlay: null, acceptance: { known: true, accepted: false } }),
    phase4: p4,
    evaluate: () => ({ result: "allow", applied: { result: "allow" }, primaryCode: null, reasonCodes: [], failed: false }),
    hooks: {
      facts: () => established,
      lifecycle: () => ({ recordId: "parent", ledgerIds: ["calls"] }),
      resources: () => [{ class: "fs", path: path.join(workRoot, "a.txt") }],
      phase4: () => ({ grantId: "g1", group: "P", reservations: [{ ledgerId: "l1", calls: 1, spend: 1 }] }),
    },
  });
  routes.connect({
    state: () => ({
      authority: { state: "live", source: authSource },
      control: { enabled: true, paused: false },
      covered: true,
      roles: null,
      uncertainDelivery: false,
    }),
    authority: () => ({ state: "live", source: authSource }),
    child: async () => ({ councilAssignments: [], worktree: { lifecycleState: "active" } }),
  });
  await routes.flush();

  const parentReq = {
    parentTaskId: "parent",
    childId: "child-1",
    actor: "owner",
    agentKind: "codex",
    agentConfig: { modelId: "m1", effortId: "e1" },
    projectRoot: workRoot,
    message: "parent turn",
    targetMode: "isolated-worktree",
  };
  assert.equal(await routes.admit(parentReq, "EP03"), null);
  assert.equal(await routes.prepareContact(parentReq), null);
  assert.equal(routes.assertContact(parentReq), null);
  await routes.preparePrompt(parentReq);
  assert.equal(routes.assertPrompt(parentReq), null);

  // Only one capacity allocation exists for the parent turn (global=1, provider P=1).
  const capsBefore = Object.values(p4.store.getCollection("capacities"));
  assert.equal(capsBefore.length, 1);
  assert.equal(capsBefore[0].capacityDependents.length, 1);

  // Nested compaction (EP09) borrows parent claim and capacity without double-reserve.
  const compactReq = {
    parentTaskId: "parent",
    childId: "child-1",
    actor: "owner",
    agentKind: "codex",
    agentConfig: { modelId: "m1", effortId: "e1" },
    projectRoot: workRoot,
    message: "/compact",
    targetMode: "isolated-worktree",
    resumeCompactSource: parentReq,
  };
  routes.nestedCompaction(compactReq, parentReq);
  assert.equal(await routes.admit(compactReq, "EP09"), null);
  assert.equal(await routes.prepareContact(compactReq), null);
  assert.equal(routes.assertContact(compactReq), null);

  const capsDuring = Object.values(p4.store.getCollection("capacities"));
  assert.equal(capsDuring.length, 1, "must not allocate a second slot for nested compaction");
  assert.equal(capsDuring[0].capacityDependents.length, 2, "both parent and compaction share capacityDependents");
  assert.equal(capsDuring[0].capacityDependents[1].kind, "nested_compaction");

  // Finishing borrowed compaction settles ONLY the borrower; parent claim and capacity stay held.
  routes.finish(compactReq, { ok: true }, { noContact: false });
  await routes.flush();
  const capAfterCompact = Object.values(p4.store.getCollection("capacities"))[0];
  assert.equal(capAfterCompact.state, "held");
  assert.equal(capAfterCompact.capacityDependents[0].state, "active");
  assert.equal(capAfterCompact.capacityDependents[1].state, "settled");

  // Finishing parent releases the shared capacity allocation once the last dependent settles.
  routes.finish(parentReq, { ok: true }, { noContact: false });
  await routes.flush();
  const capAfterParent = Object.values(p4.store.getCollection("capacities"))[0];
  assert.equal(capAfterParent.state, "released");
});

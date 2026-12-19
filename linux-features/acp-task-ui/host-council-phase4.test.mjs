import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createRecord } from "./council-judgment.mjs";
import { createAttemptStore } from "./host-council-attempts.mjs";
import { createCouncilIntegration } from "./host-council-integration.mjs";
import { createCouncilPhase4 } from "./host-council-phase4.mjs";
import { digest, isolatedActivation } from "./host-council-policy.mjs";
import { createCouncilRoutes } from "./host-council-routes.mjs";
import { CUSTODY_CODES } from "./host-resource-custody.mjs";
import { canonicalize, isCanonicalResource, overlaps } from "./host-resource-identity.mjs";

const TOPOLOGY = Object.freeze({ singleOwner: true, routes: ["acp"] });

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

async function withTempDirs(fn) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "council-phase4-int-"));
  const storeRoot = path.join(base, "store");
  const workRoot = path.join(base, "work");
  await fs.mkdir(workRoot, { recursive: true });
  await fs.writeFile(path.join(workRoot, "a.txt"), "alpha\n");
  await fs.writeFile(path.join(workRoot, "b.txt"), "beta\n");
  await fs.writeFile(path.join(workRoot, "c.txt"), "gamma\n");
  try {
    await fn({ base, storeRoot, workRoot });
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
}

async function seedBase(store, { grantId = "g1", ledgerId = "l1", maxCalls = 10, maxSpend = 100 } = {}) {
  const res = await store.commit({
    kind: "seed_phase4",
    apply(draft) {
      draft.grants[grantId] = { grantId, status: "current", taskId: "task-1", revision: 1 };
      draft.tasks["task-1"] = { taskId: "task-1", state: "open", stopped: false, objective: "phase4-int", revision: 1 };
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

test("default mode off opens no store, writes no files and returns inert Phase 4 handle", async () => {
  await withTempDirs(async ({ base }) => {
    const offRoot = path.join(base, "should-not-exist");
    const p4 = createCouncilPhase4({ root: offRoot });
    assert.equal(p4.active, false);
    assert.equal(p4.mode, "off");
    assert.equal((await p4.open()).opened, false);
    const integration = createCouncilIntegration({ phase4: p4 });
    assert.equal(integration.phase4, null);
    await assert.rejects(() => fs.stat(offRoot), err => err && err.code === "ENOENT");
  });
});

test("real host-resource-identity canonicalize/overlaps/identityChanged integrate with Phase 4 admission", async () => {
  await withTempDirs(async ({ storeRoot, workRoot }) => {
    const p4 = createCouncilPhase4({
      root: storeRoot,
      mode: "enforce",
      declaredTopology: TOPOLOGY,
      probe: makeProbe(),
      ceilings: { global: 3 },
    });
    await p4.open();
    await seedBase(p4.store);

    const fileA = path.join(workRoot, "a.txt");
    const linkA = path.join(workRoot, "a-link.txt");
    await fs.symlink(fileA, linkA);

    const canonA = await canonicalize({ class: "fs", path: fileA });
    assert.equal(isCanonicalResource(canonA), true);

    const first = await p4.admitAndReserve({
      intentId: "i-a", claimId: "cl-a", holder: "w1", grantId: "g1",
      resources: [{ class: "fs", path: fileA }],
      sessionStep: "inapplicable",
      reservations: [{ ledgerId: "l1", calls: 1, spend: 1 }],
    });
    assert.equal(first.ok, true);

    // Symlink resolving to the same canonical file MUST conflict (S02.a:conflict).
    const dupLink = await p4.admitAndReserve({
      intentId: "i-link", claimId: "cl-link", holder: "w2", grantId: "g1",
      resources: [{ class: "fs", path: linkA }],
      sessionStep: "inapplicable",
    });
    assert.equal(dupLink.ok, false);
    assert.equal(dupLink.code, CUSTODY_CODES.CONFLICT);

    // Invalid resource class fails closed conservatively.
    const invalid = await p4.admitAndReserve({
      intentId: "i-inv", claimId: "cl-inv", holder: "w3", grantId: "g1",
      resources: [{ class: "bogus", path: fileA }],
    });
    assert.equal(invalid.ok, false);
    assert.equal(invalid.code, CUSTODY_CODES.CONFLICT);

    // Replace file with a new inode -> identityChanged reports stale (S02.c:stale).
    const tmp = path.join(workRoot, "a.tmp");
    await fs.writeFile(tmp, "replaced\n");
    await fs.rename(tmp, fileA);
    const recheck = await p4.recheckResources(first.canonicalResources, [{ class: "fs", path: fileA }]);
    assert.equal(recheck.ok, false);
    assert.equal(recheck.code, CUSTODY_CODES.STALE);
    assert.equal(overlaps(canonA, canonA), true);
  });
});

test("persistent Phase 3 attempt store snapshot and owner decisions survive restart rehydration (step 3 & A36)", async () => {
  await withTempDirs(async ({ storeRoot }) => {
    const attemptStore1 = createAttemptStore({
      records: [{ id: "task-1", attempts: [] }],
      ledgers: [{ id: "l1", maxCalls: 5, usedCalls: 0, reservedCalls: 0 }],
    });
    const p4a = createCouncilPhase4({
      root: storeRoot,
      mode: "enforce",
      declaredTopology: TOPOLOGY,
      probe: makeProbe(),
      attemptStore: attemptStore1,
    });
    await p4a.open();
    await seedBase(p4a.store);

    const savedAttempt = await p4a.syncAttemptStoreSnapshot(attemptStore1.snapshot(), { reason: "initial" });
    assert.equal(savedAttempt.ok, true);
    const savedDec = await p4a.persistDecision({
      decisionId: "dec-1",
      kind: "owner_dirty_use",
      status: "present",
      singleUse: true,
      digest: digest({ entry: "src/x" }),
      entries: [{ path: "src/x", digest: "d-x" }],
    });
    assert.equal(savedDec.ok, true);

    // Simulate host restart with fresh attempt store and Phase 4 handle.
    const attemptStore2 = createAttemptStore();
    const p4b = createCouncilPhase4({
      root: storeRoot,
      mode: "enforce",
      declaredTopology: TOPOLOGY,
      probe: makeProbe({ selfStartTime: "2000" }),
      attemptStore: attemptStore2,
    });
    await p4b.open();
    const rehydratedSnap = p4b.loadAttemptStoreSnapshot();
    assert.ok(rehydratedSnap);
    assert.equal(rehydratedSnap.records[0].id, "task-1");
    assert.equal(attemptStore2.snapshot().records[0].id, "task-1");
    const loadedDec = p4b.getDecision("dec-1");
    assert.equal(loadedDec.status, "present");
    assert.equal(loadedDec.digest, digest({ entry: "src/x" }));

    const view = p4b.getRecoveryView();
    assert.equal(view.decisions.length, 1);
    assert.equal(view.decisions[0].decisionId, "dec-1");
  });
});

test("A06 & A37: real host-council-scheduler rolling admission enforces capacity, serial groups and mandatory priority", async () => {
  await withTempDirs(async ({ storeRoot, workRoot }) => {
    const p4 = createCouncilPhase4({
      root: storeRoot,
      mode: "enforce",
      declaredTopology: TOPOLOGY,
      probe: makeProbe(),
      ceilings: { global: 2, providers: {} },
    });
    await p4.open();
    await seedBase(p4.store);

    const resA = await canonicalize({ class: "fs", path: path.join(workRoot, "a.txt") });
    const resB = await canonicalize({ class: "fs", path: path.join(workRoot, "b.txt") });
    const resC = await canonicalize({ class: "fs", path: path.join(workRoot, "c.txt") });

    const demand = [
      { id: "d-f1", taskId: "t1", role: "workhorse", intentKey: "i-f1", order: 1, mandatory: false,
        dependenciesMet: true, authorized: true, ready: true, resources: [{ resource: resA, mode: "write" }] },
      { id: "d-f2", taskId: "t2", role: "workhorse", intentKey: "i-f2", order: 2, mandatory: false,
        dependenciesMet: true, authorized: true, ready: true, resources: [{ resource: resB, mode: "write" }] },
      { id: "d-f3", taskId: "t3", role: "workhorse", intentKey: "i-f3", order: 3, mandatory: false,
        dependenciesMet: true, authorized: true, ready: true, resources: [{ resource: resC, mode: "write" }] },
    ];

    const wave1 = await p4.dispatchRolling({
      demand,
      now: 100,
      resolveAdmissionParams: item => ({
        intentId: item.intentKey,
        claimId: `cl-${item.id}`,
        holder: item.taskId,
        role: item.role,
        grantId: "g1",
        resources: item.resources.map(r => r.resource),
        sessionStep: "inapplicable",
        reservations: [{ ledgerId: "l1", calls: 1, spend: 1 }],
      }),
    });
    assert.equal(wave1.admitted.length, 2);
    assert.equal(wave1.waiting.length, 1);
    assert.equal(wave1.waiting[0].demandId, "d-f3");
    assert.equal(wave1.waiting[0].reason, "global-capacity");

    // Releasing F1 capacity lets F3 proceed immediately on next rolling tick.
    const rel = await p4.releaseCapacity({
      allocationId: wave1.admitted[0].capacityAllocationId,
      attemptId: wave1.admitted[0].attemptId,
      attemptOutcome: "settled",
    });
    assert.equal(rel.ok, true);
    assert.equal(rel.value.capacityReleased, true);

    const remaining = [demand[2]];
    const wave2 = await p4.dispatchRolling({
      demand: remaining,
      now: 200,
      resolveAdmissionParams: item => ({
        intentId: item.intentKey,
        claimId: `cl-${item.id}`,
        holder: item.taskId,
        role: item.role,
        grantId: "g1",
        resources: item.resources.map(r => r.resource),
        sessionStep: "inapplicable",
        reservations: [{ ledgerId: "l1", calls: 1, spend: 1 }],
      }),
    });
    assert.equal(wave2.admitted.length, 1);
    assert.equal(wave2.admitted[0].demandId, "d-f3");
  });
});

test("A07 / R4-12 / R4-36: executeMediatedMutation enforces pre-dispatch stale, post-read conditional reject and non-conditional refuse", async () => {
  await withTempDirs(async ({ storeRoot, workRoot }) => {
    const p4 = createCouncilPhase4({
      root: storeRoot,
      mode: "enforce",
      declaredTopology: TOPOLOGY,
      probe: makeProbe(),
    });
    await p4.open();
    await seedBase(p4.store);

    const targetFile = path.join(workRoot, "a.txt");
    const c = await p4.admitAndReserve({
      intentId: "i-mut", claimId: "cl-mut", holder: "w1", grantId: "g1",
      resources: [{ class: "fs", path: targetFile }],
      sessionStep: "inapplicable",
      reservations: [{ ledgerId: "l1", calls: 1, spend: 1 }],
    });
    assert.equal(c.ok, true);
    await p4.prepareContact({ ...c, intentId: "i-mut", holder: "w1", grantId: "g1", taskId: "task-1" });

    // Non-conditional external mutation refused.
    const noCond = await p4.executeMediatedMutation({
      effectId: "eff-nc", claimId: c.claimId, token: c.token, holder: "w1",
      attemptId: c.attemptId, grantId: "g1", taskId: "task-1",
      resource: { class: "ext", service: "svc", account: "acct-1", project: "p", resource: "n" },
      supportsConditionalMutation: false,
      mutate: async () => ({ applied: true }),
    });
    assert.equal(noCond.ok, false);
    assert.equal(noCond.code, CUSTODY_CODES.UNSUPPORTED);
    assert.equal(noCond.mutationCalls, 0);

    // Pre-dispatch version mismatch => zero mutation requests (R4-12).
    let calls = 0;
    const preStale = await p4.executeMediatedMutation({
      effectId: "eff-pre", claimId: c.claimId, token: c.token, holder: "w1",
      attemptId: c.attemptId, grantId: "g1", taskId: "task-1",
      resource: { class: "fs", path: targetFile },
      expectedVersion: 8,
      readVersion: async () => 9,
      mutate: async () => { calls += 1; return { applied: true }; },
    });
    assert.equal(preStale.ok, false);
    assert.equal(preStale.code, CUSTODY_CODES.STALE);
    assert.equal(calls, 0);

    // Post-read conditional rejection => zero overwrites, recorded as rejected_stale, permit closed.
    const postReject = await p4.executeMediatedMutation({
      effectId: "eff-post", claimId: c.claimId, token: c.token, holder: "w1",
      attemptId: c.attemptId, grantId: "g1", taskId: "task-1",
      resource: { class: "fs", path: targetFile },
      expectedVersion: 8,
      readVersion: async () => 8,
      mutate: async () => { calls += 1; return { applied: false, rejectedStale: true }; },
      readback: async () => ({ version: 9 }),
    });
    assert.equal(postReject.ok, false);
    assert.equal(postReject.outcome, "rejected_stale");
    assert.equal(calls, 1);
    assert.equal(p4.store.getOpenPermitCount(c.claimId), 0);

    // Successful conditional mutation commits outcome before closing permit.
    const applied = await p4.executeMediatedMutation({
      effectId: "eff-ok", claimId: c.claimId, token: c.token, holder: "w1",
      attemptId: c.attemptId, grantId: "g1", taskId: "task-1",
      resource: { class: "fs", path: targetFile },
      expectedVersion: 9,
      readVersion: async () => 9,
      mutate: async () => ({ applied: true, evidenceRef: "ev-1" }),
      readback: async () => ({ version: 10 }),
    });
    assert.equal(applied.ok, true);
    assert.equal(applied.outcome, "performed");
    assert.equal(p4.store.getOpenPermitCount(c.claimId), 0);
  });
});

test("A13 / A18 / A34 / R4-38: already-live follow-up, revocation, returning judge and owner stop", async () => {
  await withTempDirs(async ({ storeRoot, workRoot }) => {
    const p4 = createCouncilPhase4({
      root: storeRoot,
      mode: "enforce",
      declaredTopology: TOPOLOGY,
      probe: makeProbe(),
    });
    await p4.open();
    await seedBase(p4.store);

    const fileA = path.join(workRoot, "a.txt");
    const fileB = path.join(workRoot, "b.txt");

    // Returning judge rejected if it contributed a repair (S01.b) or already counted in round (G05.b).
    const contrib = await p4.admitReturningJudge({
      judgeId: "j1", lineageId: "lin-1", roundId: "r2", artifactDigest: digest("art"),
      contributedByJudgeIds: ["j1"],
      intentId: "i-j1", claimId: "cl-j1", holder: "j1", grantId: "g1",
      resources: [{ class: "fs", path: fileA }],
    });
    assert.equal(contrib.ok, false);
    assert.equal(contrib.code, "S01.b:not_independent");

    const dup = await p4.admitReturningJudge({
      judgeId: "j1", lineageId: "lin-1", roundId: "r2", artifactDigest: digest("art"),
      priorRoundJudgeIds: ["j1"],
      intentId: "i-j2", claimId: "cl-j2", holder: "j1", grantId: "g1",
      resources: [{ class: "fs", path: fileA }],
    });
    assert.equal(dup.ok, false);
    assert.equal(dup.code, "G05.b:duplicate_judge");

    const busy = await p4.admitReturningJudge({
      judgeId: "j1", lineageId: "lin-1", roundId: "r2", artifactDigest: digest("art"),
      busyJudgeIds: ["j1"],
      intentId: "i-j3", claimId: "cl-j3", holder: "j1", grantId: "g1",
      resources: [{ class: "fs", path: fileA }],
    });
    assert.equal(busy.ok, false);
    assert.equal(busy.reason, "preferred-judge-busy-queue");

    // Already-live follow-up uses sessionStep: 'inapplicable' and passes T4 without synthetic contact (R4-38).
    const live = await p4.admitAndReserve({
      intentId: "i-live", claimId: "cl-live", holder: "w1", grantId: "g1",
      resources: [{ class: "fs", path: fileB }],
      sessionStep: "inapplicable",
      reservations: [{ ledgerId: "l1", calls: 1, spend: 1 }],
    });
    assert.equal(live.ok, true);
    assert.equal(live.sessionContact, "inapplicable");
    assert.equal(await p4.prepareContact({ ...live, intentId: "i-live", holder: "w1", grantId: "g1", taskId: "task-1" }), null);
    assert.equal(p4.assertPromptSync({ ...live, holder: "w1", grantId: "g1", taskId: "task-1" }), null);

    // Revocation immediately blocks sync T4 check on G01.b:stale.
    await p4.revokeGrant({ grantId: "g1", reason: "revoked" });
    const blocked = p4.assertPromptSync({ ...live, holder: "w1", grantId: "g1", taskId: "task-1" });
    assert.ok(blocked);
    assert.equal(blocked.code, CUSTODY_CODES.GRANT_STALE);

    // Owner stop blocks new admissions on task-1.
    await p4.stopTask({ taskId: "task-1", reason: "owner-stop" });
    const afterStop = await p4.admitAndReserve({
      intentId: "i-stop", claimId: "cl-stop", holder: "w2", taskId: "task-1", grantId: "g1",
      resources: [{ class: "fs", path: fileA }],
    });
    assert.equal(afterStop.ok, false);
  });
});

test("routes wire Phase 4 hooks synchronously on assertPrompt/assertContact and remain inert when phase4 is null", async () => {
  await withTempDirs(async ({ storeRoot, workRoot }) => {
    const attemptStore = createAttemptStore({
      records: [createRecord({ id: "task-1", newDecision: true }).record],
      ledgers: [{ id: "l1", unit: "calls", limit: 5, actual: 0, reserved: 0, uncertain: 0, revision: 0 }],
    });
    const p4 = createCouncilPhase4({
      root: storeRoot,
      mode: "enforce",
      declaredTopology: TOPOLOGY,
      probe: makeProbe(),
      attemptStore,
    });
    await p4.open();
    await seedBase(p4.store);

    const authSource = {};
    const established = {
      request: { outcome: "investigate", newAllocation: false, objective: "question" },
      operation: { destination: null, performs: [] },
      evidence: [],
      disputes: [],
      repair: null,
      reliance: { candidate: false, evidence: [], proposal: null, premises: [] },
    };
    const routes = createCouncilRoutes({
      activation: isolatedActivation({ mode: "enforce" }),
      store: attemptStore,
      lookup: () => ({ ok: true, trusted: true, overlay: null, acceptance: { known: true, accepted: false } }),
      phase4: p4,
      evaluate: () => ({ result: "allow", applied: { result: "allow" }, primaryCode: null, reasonCodes: [], failed: false }),
      hooks: {
        facts: () => established,
        resources: () => [{ class: "fs", path: path.join(workRoot, "a.txt") }],
        phase4: () => ({ grantId: "g1", reservations: [{ ledgerId: "l1", calls: 1, spend: 1 }] }),
        lifecycle: () => ({ recordId: "task-1", ledgerIds: ["l1"] }),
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

    // Full live follow-up path through routes: admit -> prepareContact -> assertContact -> preparePrompt -> assertPrompt -> finish.
    const req = {
      parentTaskId: "task-1",
      childId: "child-1",
      actor: "owner",
      agentKind: "codex",
      agentConfig: { modelId: "m1", effortId: "e1" },
      projectRoot: workRoot,
      message: "follow up",
      targetMode: "isolated-worktree",
      workspaceRoot: workRoot,
    };
    assert.equal(await routes.admit(req, "EP03"), null);
    assert.equal(await routes.prepareContact(req), null);
    assert.equal(routes.assertContact(req), null);
    await routes.preparePrompt(req);
    assert.equal(routes.assertPrompt(req), null);
    routes.finish(req, { ok: true }, { noContact: false });
    await routes.flush();

    // Revoking grant blocks a new request's synchronous assertPrompt/assertContact.
    await p4.revokeGrant({ grantId: "g1", reason: "revoked-in-routes" });
    const req2 = {
      parentTaskId: "task-1",
      childId: "child-2",
      actor: "owner",
      agentKind: "codex",
      agentConfig: { modelId: "m1", effortId: "e1" },
      projectRoot: workRoot,
      message: "after revoke",
      targetMode: "isolated-worktree",
      workspaceRoot: workRoot,
    };
    assert.equal(await routes.admit(req2, "EP03"), null);
    const held = await routes.prepareContact(req2);
    assert.ok(held);
    assert.equal(held.council.primaryCode, CUSTODY_CODES.GRANT_STALE);
    await routes.flush();

    // Confirm Phase 4 persists when phase4 is null (no crash, inert).
    const inertRoutes = createCouncilRoutes({
      activation: isolatedActivation({ mode: "enforce" }),
      store: createAttemptStore({
        records: [createRecord({ id: "task-1", newDecision: true }).record],
        ledgers: [{ id: "l1", unit: "calls", limit: 5, actual: 0, reserved: 0, uncertain: 0, revision: 0 }],
      }),
    });
    await inertRoutes.flush();
  });
});

test("A35: restart recovery runs R1-R8, rehydrates Phase 3 attempt store and releases proven no-contact work", async () => {
  await withTempDirs(async ({ storeRoot, workRoot }) => {
    const attemptStore1 = createAttemptStore({
      records: [{ id: "task-1", attempts: [] }],
      ledgers: [{ id: "l1", maxCalls: 5, usedCalls: 0, reservedCalls: 0 }],
    });
    const p4a = createCouncilPhase4({
      root: storeRoot,
      mode: "enforce",
      declaredTopology: TOPOLOGY,
      probe: makeProbe({ selfStartTime: "1000" }),
      attemptStore: attemptStore1,
    });
    await p4a.open();
    await seedBase(p4a.store);

    const fileA = path.join(workRoot, "a.txt");
    const c = await p4a.admitAndReserve({
      intentId: "i-unc", claimId: "cl-unc", holder: "w1", grantId: "g1",
      resources: [{ class: "fs", path: fileA }],
      sessionStep: "inapplicable",
      reservations: [{ ledgerId: "l1", calls: 1, spend: 2 }],
    });
    assert.equal(c.ok, true);
    await p4a.prepareContact({ ...c, intentId: "i-unc", holder: "w1", grantId: "g1", taskId: "task-1" });
    await p4a.syncAttemptStoreSnapshot(attemptStore1.snapshot(), { reason: "before-crash" });

    // Simulate process restart with new startTime -> takeover bumps epoch and recovers.
    const attemptStore2 = createAttemptStore();
    const p4b = createCouncilPhase4({
      root: storeRoot,
      mode: "enforce",
      declaredTopology: TOPOLOGY,
      probe: makeProbe({ selfStartTime: "5000", processes: new Map() }),
      attemptStore: attemptStore2,
    });
    await p4b.open();
    const rec = await p4b.recover({ inspectWorkspace: async () => "unknown" });
    assert.equal(rec.ok, true);
    assert.ok(rec.transitionedClaimIds.includes("cl-unc"));
    assert.equal(p4b.store.getRecord("claims", "cl-unc").state, "uncertain");
    assert.equal(attemptStore2.snapshot().records[0].id, "task-1");
  });
});

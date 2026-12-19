// Focused integrated regressions for Custody regression findings #1–#4 (all subcases).
// Exercises real createCouncilIntegration, createCouncilRoutes, createCouncilPhase4,
// host-council-store, host-resource-custody, host-resource-identity, and
// host-council-scheduler with controlled local fixtures. No provider calls.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { createChildTaskStore } from "./child-task-store-v2.mjs";
import { createRecord } from "./council-judgment.mjs";
import { createAcpChildTaskHost } from "./host-child-task-service.mjs";
import { createAttemptStore } from "./host-council-attempts.mjs";
import { createCouncilIntegration } from "./host-council-integration.mjs";
import { createCouncilPhase4 } from "./host-council-phase4.mjs";
import { digest, isolatedActivation } from "./host-council-policy.mjs";
import { createCouncilRoutes } from "./host-council-routes.mjs";
import { CUSTODY_CODES } from "./host-resource-custody.mjs";
import { canonicalize, providerKey } from "./host-resource-identity.mjs";

const run = promisify(execFile);
const TOPOLOGY = Object.freeze({ singleOwner: true, routes: ["acp"] });
const quiet = ["P01", "P02", "P03", "P04"].map(rule => ({ id: `quiet-${rule}`, rule, detect: () => null }));
const modelOptions = [{ id: "test-model", label: "Test model", effortOptions: [{ id: "high", label: "High" }] }];
const agentConfig = {
  kind: "test-agent",
  modelId: "test-model",
  effortId: "high",
  runtimeRevision: "a".repeat(64),
  catalogRevision: createHash("sha256").update(JSON.stringify(modelOptions)).digest("hex"),
};
const disclosed = {
  reason: "needed",
  residualRisk: "low",
  alternatives: "wait",
  availableVerification: "a check",
  containmentAndRecovery: "revert",
  invalidationConditions: "any change",
};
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

function makeDeferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function seedStore(store, { grantId = "g1", ledgerId = "l1", maxCalls = 10, maxSpend = 100, maxRounds = null } = {}) {
  const res = await store.commit({
    kind: "seed_custody4",
    apply(draft) {
      draft.grants[grantId] = { grantId, status: "current", taskId: "parent", revision: 1 };
      draft.tasks["parent"] = { taskId: "parent", state: "open", stopped: false, objective: "custody4", revision: 1 };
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
        ...(typeof maxRounds === "number" ? { maxRounds, usedRounds: 0, reservedRounds: 0, uncertainRounds: 0 } : {}),
        revision: 1,
      };
    },
  });
  assert.equal(res.ok, true);
}

test("Custody regression #1: createCouncilIntegration hooks.expose fails closed without target, refuses malformed/stale custody, and executes with valid custody", async t => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "council-custody4-f1-"));
  const at = name => path.join(base, name);
  const rootDir = at("app"), codexHome = at("codex"), storeRoot = at("p4store");
  await fs.mkdir(rootDir);
  await fs.mkdir(codexHome);
  await fs.writeFile(path.join(rootDir, "file.txt"), "base\n");
  const git = (...args) => run("git", ["-C", rootDir, "-c", "user.name=T", "-c", "user.email=t@t", "-c", "core.hooksPath=/dev/null", ...args]);
  await git("init", "-q");
  await git("add", ".");
  await git("commit", "-q", "-m", "base");

  const attemptStore = createAttemptStore({
    records: [createRecord({ id: "parent", newDecision: true }).record],
    ledgers: [{ id: "calls", unit: "calls", limit: 20, actual: 0, reserved: 0, uncertain: 0, revision: 0 }],
  });
  const p4 = createCouncilPhase4({
    root: storeRoot,
    mode: "enforce",
    declaredTopology: TOPOLOGY,
    probe: makeProbe(),
    attemptStore,
  });
  await p4.open();
  await seedStore(p4.store);

  const readHost = ({ stage, operation, candidate }) => {
    const assess = (subObligation, parts, extra = {}) => ({ subObligation, candidate, adequate: true, parts, ...extra });
    return {
      ledgerIds: ["calls"],
      request: { outcome: "investigate", newAllocation: false, objective: "question" },
      evidence: [],
      disputes: [],
      repair: null,
      reliance: { candidate: false, evidence: [], proposal: null, premises: [] },
      operation: {
        destination: null,
        performs: [],
        ...(stage === "dispatch" ? {} : { consequence: { level: "low", id: "note" }, irreversible: false }),
      },
      ...(candidate && stage !== "dispatch" ? {
        assessments: [
          assess("V01.b", ["limitations"]),
          assess("V01.a", ["claim"]),
          ...(operation ? [assess("P03.b", ["verification", "observation_defined"], { operation: operation.id, destination: operation.destination })] : []),
        ],
      } : {}),
      ...(stage === "exposure" ? {
        destinations: [{ id: "site", currentRevision: "r1" }],
        custody: { claims: [{ resource: "site/page", holder: "main", state: "held", generation: 1, currentGeneration: 1 }], dirty: [] },
      } : {}),
    };
  };

  const captured = {}, journal = [];
  const council = createCouncilIntegration({
    activation: isolatedActivation({ mode: "enforce" }),
    store: attemptStore,
    readHost,
    detectors: quiet,
    lookup: () => ({ ok: true, trusted: true, overlay: null, acceptance: { known: true, accepted: false } }),
    stateRoot: at("state"),
    codexHome,
    capture: { posting: () => captured.posting, origin: () => captured.origin, costReport: () => captured.cost },
    phase4: p4,
  });
  const host = createAcpChildTaskHost({ rootDir, storeFactory: createChildTaskStore, councilRoutes: council.routes });
  host.registerAgentAdapter({
    kind: "test-agent",
    label: "Test Agent",
    resumeNeedsSessionHome: false,
    readOnlyRole: { roleId: "readonly" },
    worktreeRole: { roleId: "worktree" },
    readinessCheck: async () => ({
      eligible: true, status: "ready", expectedVersion: "1", installedVersion: "1",
      expectedCliVersion: "1", installedCliVersion: "1", runtimeIdentityVerified: true,
      confinementVerified: true, runtimeRevision: agentConfig.runtimeRevision, modelOptions,
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() },
    }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => ({ target: rootDir }),
    createSession: async ({ childId }) => ({ sessionId: `s-${childId}`, jobId: `j-${childId}`, connectionId: `c-${childId}` }),
    sendMessage: async () => ({ turnComplete: true, sessionClosed: false, cleanupComplete: true, nextJobId: "next-1", messages: [] }),
    cancel: async ({ jobId }) => ({ cancelled: true, reconciled: true, jobId, descendants: [] }),
    shutdown: async () => ({ confirmedEmpty: true }),
  });
  t.after(async () => {
    await host.shutdown();
    await fs.rm(base, { recursive: true, force: true });
  });

  // Open task + activate authority turn on parent task via real Phase 3/3B controls.
  const opened = await council.controls.openTask({
    taskId: "parent",
    subject: "Custody regression exposure test",
    checkout: { root: rootDir, resource: "copy", kind: "isolated", scope: ["."] },
  });
  assert.equal(opened.ok, true, opened.code);
  const selection = { conversationId: "parent", agentKinds: ["test-agent"], agentConfigs: [agentConfig] };
  const prepared = await host.prepareGrant(selection);
  assert.equal(prepared.ok, true);
  assert.equal((await host.grantCommit({ ...selection, threadId: "parent", turnId: "turn-1", intentId: prepared.json.intentId })).ok, true);

  const op = id => ({ id, destination: "site", name: "publish", target: "site/page", observedRevision: "r1" });
  const approveOp = async id => {
    const prep = await council.controls.prepareDecision({
      taskId: "parent",
      type: "operation_authority",
      operation: op(id),
      disclosed,
      fields: { missingCoverage: [], acceptedScope: "this operation" },
    });
    assert.equal(prep.ok, true, prep.code);
    const { decisionId, version, cardDigest } = prep.decision;
    const origin = {
      threadId: "parent", turnId: "decision-turn", callId: `decision-${journal.length}`,
      hostId: "local", authMode: "test", requestDigest: `sha256:${"b".repeat(64)}`,
      profileId: "c".repeat(64), authRevision: 1,
    };
    Object.assign(captured, { origin, posting: { threadId: origin.threadId, turnId: origin.turnId, itemId: "card", cardDigest } });
    assert.equal((await council.controls.recordPosting({ decisionId, version })).ok, true);
    const folder = path.join(codexHome, "structured-user-decisions", origin.profileId);
    await fs.mkdir(folder, { recursive: true, mode: 0o700 });
    journal.push({
      binding: {
        schema_version: 1, namespace: "codex_app", tool: "request_user_decision", mode: "approval",
        decision_id: decisionId, version: String(version), artifact_digest: cardDigest,
        request_digest: origin.requestDigest, thread_id: origin.threadId, turn_id: origin.turnId,
        call_id: origin.callId, profile_id: origin.profileId, host_id: origin.hostId,
        auth_mode: origin.authMode, auth_revision: origin.authRevision,
      },
      state: { status: "resolved", disposition: "approved", answers: ["Approve"] },
    });
    await fs.writeFile(path.join(folder, "journal.json"), JSON.stringify({ schema_version: 2, records: journal }), { mode: 0o600 });
    assert.equal((await council.controls.redeemDecision({ decisionId, version })).ok, true);
    return decisionId;
  };

  // Subcase 1a: Missing target fails closed (no ReferenceError, no commit(), decision settled not_applied).
  const commits = [];
  await approveOp("op-missing");
  const resMissing = await council.controls.expose({
    taskId: "parent",
    operation: op("op-missing"),
    commit: () => { commits.push("op-missing"); return { applied: true, evidenceRef: "ev-bad" }; },
  });
  assert.equal(resMissing.ok, false);
  assert.equal(resMissing.code, "council_custody_missing");
  assert.equal(resMissing.settled, true);
  assert.deepEqual(commits, []);

  // Subcase 1b: Malformed target (missing numeric token) fails closed without commit().
  await approveOp("op-malformed");
  const resMalformed = await council.controls.expose({
    taskId: "parent",
    operation: op("op-malformed"),
    target: { claimId: "cl-x", resource: { class: "fs", path: path.join(rootDir, "file.txt") } },
    commit: () => { commits.push("op-malformed"); return { applied: true, evidenceRef: "ev-bad" }; },
  });
  assert.equal(resMalformed.ok, false);
  assert.equal(resMalformed.code, "council_custody_missing");
  assert.equal(resMalformed.settled, true);
  assert.deepEqual(commits, []);

  // Admit a real active claim for stale & valid checks.
  const targetFile = path.join(rootDir, "file.txt");
  const c = await p4.admitAndReserve({
    intentId: "i-exp", claimId: "cl-exp", taskId: "parent", holder: "main", grantId: "g1",
    resources: [{ class: "fs", path: targetFile }],
    sessionStep: "inapplicable",
    reservations: [{ ledgerId: "l1", calls: 1, spend: 1 }],
  });
  assert.equal(c.ok, true);
  await p4.prepareContact({ ...c, intentId: "i-exp", holder: "main", grantId: "g1", taskId: "parent" });

  // Subcase 1b (stale token): refuses via executeMediatedMutation with zero commit() calls.
  await approveOp("op-stale");
  const resStale = await council.controls.expose({
    taskId: "parent",
    operation: op("op-stale"),
    target: {
      claimId: c.claimId,
      token: c.token + 999,
      holder: "main",
      attemptId: c.attemptId,
      grantId: "g1",
      resource: { class: "fs", path: targetFile },
    },
    commit: () => { commits.push("op-stale"); return { applied: true, evidenceRef: "ev-stale" }; },
  });
  assert.equal(resStale.ok, false);
  assert.equal(resStale.code, CUSTODY_CODES.STALE);
  assert.deepEqual(commits, []);
  assert.equal(p4.store.getOpenPermitCount(c.claimId), 0);

  // Subcase 1c: Valid custody executes commit() inside mutation permit, closes permit, settles applied.
  await approveOp("op-valid");
  const resValid = await council.controls.expose({
    taskId: "parent",
    operation: op("op-valid"),
    target: {
      claimId: c.claimId,
      token: c.token,
      holder: "main",
      attemptId: c.attemptId,
      grantId: "g1",
      resource: { class: "fs", path: targetFile },
    },
    commit: () => { commits.push("op-valid"); return { applied: true, evidenceRef: "ev-valid" }; },
  });
  assert.equal(resValid.ok, true);
  assert.equal(resValid.settled, true);
  assert.deepEqual(commits, ["op-valid"]);
  assert.equal(p4.store.getOpenPermitCount(c.claimId), 0);
});

test("Custody regression #2: early-acknowledged (turn.pending) turns keep Phase 4 claim/capacity held until operation settles", async t => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "council-custody4-f2-"));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const workRoot = path.join(base, "work");
  await fs.mkdir(workRoot);
  const fileA = path.join(workRoot, "a.txt");
  const fileB = path.join(workRoot, "b.txt");
  await fs.writeFile(fileA, "a\n");
  await fs.writeFile(fileB, "b\n");

  const p4 = createCouncilPhase4({
    root: path.join(base, "store"),
    mode: "enforce",
    declaredTopology: TOPOLOGY,
    probe: makeProbe(),
    ceilings: { global: 1 },
  });
  await p4.open();
  await seedStore(p4.store);

  const attemptStore = createAttemptStore({
    records: [createRecord({ id: "parent", newDecision: true }).record],
    ledgers: [{ id: "calls", unit: "calls", limit: 10, actual: 0, reserved: 0, uncertain: 0, revision: 0 }],
  });
  const authSource = {};
  let activeFile = fileA;
  const routes = createCouncilRoutes({
    activation: isolatedActivation({ mode: "enforce" }),
    store: attemptStore,
    lookup: () => ({ ok: true, trusted: true, overlay: null, acceptance: { known: true, accepted: false } }),
    phase4: p4,
    evaluate: () => ({ result: "allow", applied: { result: "allow" }, primaryCode: null, reasonCodes: [], failed: false }),
    hooks: {
      facts: () => established,
      lifecycle: () => ({ recordId: "parent", ledgerIds: ["calls"] }),
      resources: () => [{ class: "fs", path: activeFile }],
      phase4: () => ({ grantId: "g1", reservations: [{ ledgerId: "l1", calls: 1, spend: 1 }] }),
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

  const makeReq = id => ({
    parentTaskId: "parent",
    childId: id,
    actor: "owner",
    agentKind: "codex",
    agentConfig: { modelId: "m1", effortId: "e1" },
    projectRoot: workRoot,
    message: `msg-${id}`,
    targetMode: "isolated-worktree",
  });

  // Subcase 2a: Early ack + eventual success.
  const req1 = makeReq("c1");
  const op1 = makeDeferred();
  assert.equal(await routes.admit(req1, "EP03"), null);
  assert.equal(await routes.prepareContact(req1), null);
  assert.equal(routes.assertContact(req1), null);
  await routes.preparePrompt(req1);
  assert.equal(routes.assertPrompt(req1), null);
  routes.promptStarted(req1, op1.promise);
  // Early ack finishes send wrapper while operation is still pending!
  routes.finish(req1, { ok: true }, { noContact: false });
  await routes.flush();

  // While op1 is pending, capacity MUST remain held and conflicting/over-ceiling turn MUST be blocked!
  const capsPending = Object.values(p4.store.getCollection("capacities"));
  assert.equal(capsPending[0].state, "held");
  activeFile = fileB;
  const blocked = await p4.admitAndReserve({
    intentId: "i-over", claimId: "cl-over", taskId: "parent", holder: "w-over", grantId: "g1",
    resources: [{ class: "fs", path: fileB }],
    sessionStep: "inapplicable",
    reservations: [{ ledgerId: "l1", calls: 1, spend: 1 }],
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.reason, "global-capacity");

  // Once op1 resolves cleanly, capacity releases.
  op1.resolve({ turnComplete: true });
  await new Promise(r => setTimeout(r, 20));
  await routes.flush();
  assert.equal(Object.values(p4.store.getCollection("capacities"))[0].state, "released");

  // Subcase 2b: Early ack + rejection marks claim/attempt/intent uncertain and holds capacity.
  const req2 = makeReq("c2");
  const op2 = makeDeferred();
  assert.equal(await routes.admit(req2, "EP03"), null);
  assert.equal(await routes.prepareContact(req2), null);
  assert.equal(routes.assertContact(req2), null);
  await routes.preparePrompt(req2);
  assert.equal(routes.assertPrompt(req2), null);
  routes.promptStarted(req2, op2.promise);
  routes.finish(req2, { ok: true }, { noContact: false });
  await routes.flush();

  op2.reject(new Error("transport-lost"));
  await new Promise(r => setTimeout(r, 20));
  await routes.flush();

  const claims2 = Object.values(p4.store.getCollection("claims")).filter(c => c.holder === "c2");
  assert.equal(claims2[0].state, "uncertain");
  const cap2 = p4.store.getRecord("capacities", claims2[0].capacityAllocationId);
  assert.equal(cap2.state, "held");
  const att2 = p4.store.getRecord("attempts", claims2[0].attemptId);
  assert.equal(att2.state, "uncertain");
});

test("Custody regression #3: recoverStore persists R6 dirty drift, retries R5 retraction_pending intents, and marks held reserved claims/attempts uncertain", async t => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "council-custody4-f3-"));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const p4 = createCouncilPhase4({
    root: path.join(base, "store"),
    mode: "enforce",
    declaredTopology: TOPOLOGY,
    probe: makeProbe(),
  });
  await p4.open();
  await seedStore(p4.store);

  const fileWs = path.join(base, "ws");
  await fs.mkdir(fileWs);
  const wsSibling = path.join(fileWs, "sibling.txt");
  await fs.writeFile(wsSibling, "ok\n");
  const canonSibling = await canonicalize({ class: "fs", path: wsSibling });

  await p4.store.commit({
    kind: "seed_f3",
    apply(draft) {
      // 3a: Dirty custody that will drift during R6 inspection.
      draft.dirtyCustody["ws-drift"] = {
        workspaceId: "ws-drift",
        workspaceKey: canonSibling,
        changedEntries: [{ path: "other.txt", digest: "d1", attribution: "assignment", author: "a1" }],
        inventoryDigest: digest({ v: 1 }),
        custodian: "a1",
        state: "dirty",
        partial: false,
        revision: 1,
      };
      // 3b: Settled attempt with interrupted retractionPending intent (success + conflict cases).
      draft.attempts["att-ret-ok"] = { attemptId: "att-ret-ok", intentId: "i-ret-ok", purpose: "p", state: "failed_no_contact", existingMarker: true, revision: 1 };
      draft.intents["i-ret-ok"] = {
        intentId: "i-ret-ok", taskId: "parent", currentAttemptId: "att-ret-ok",
        state: "retraction_pending", retractionPending: true, retractionFinal: false,
        markers: { existingMarker: true, councilMarker: false },
        noContactProof: { kind: "live_stop_before_call" },
        revision: 1,
      };
      draft.attempts["att-ret-conf"] = { attemptId: "att-ret-conf", intentId: "i-ret-conf", purpose: "p", state: "failed_no_contact", existingMarker: true, revision: 1 };
      draft.intents["i-ret-conf"] = {
        intentId: "i-ret-conf", taskId: "parent", currentAttemptId: "att-ret-conf",
        state: "retraction_pending", retractionPending: true, retractionFinal: false,
        markers: { existingMarker: true, councilMarker: false },
        noContactProof: { kind: "live_stop_before_call" },
        revision: 1,
      };
      // 3c: Reserved (non-active!) claim with contact_possible marker.
      draft.claims["cl-res-unc"] = {
        claimId: "cl-res-unc", intentId: "i-res-unc", holder: "w1", token: 1, mode: "write",
        resources: [canonSibling], state: "reserved", revision: 1,
      };
      draft.intents["i-res-unc"] = {
        intentId: "i-res-unc", taskId: "parent", state: "contact_possible",
        markers: { councilMarker: true, existingMarker: false }, revision: 1,
      };
      draft.attempts["att-res-unc"] = {
        attemptId: "att-res-unc", intentId: "i-res-unc", claimId: "cl-res-unc",
        purpose: "p", state: "active", marker: true, revision: 1,
      };
    },
  });

  const retractedCalls = [];
  p4.bindSendIntentRetractor(async ({ intentId, parentTaskId }) => {
    retractedCalls.push({ intentId, parentTaskId });
    if (intentId === "i-ret-conf") return { ok: false, reason: "conflict" };
    return { ok: true, status: "retracted" };
  });

  const rec = await p4.recover({
    inspectInventory: async () => ({ inventoryDigest: digest({ v: 2 }) }),
  });
  assert.equal(rec.ok, true);

  // Verify 3a: dirty drift persisted as partial: true, state: "uncertain", and blocks sibling admissions.
  const drifted = p4.store.getRecord("dirtyCustody", "ws-drift");
  assert.equal(drifted.partial, true);
  assert.equal(drifted.state, "uncertain");
  assert.equal(drifted.driftDetected, true);
  const blockedSibling = await p4.admitAndReserve({
    intentId: "i-sib", claimId: "cl-sib", taskId: "parent", holder: "w2", grantId: "g1",
    resources: [{ class: "fs", path: wsSibling }],
    sessionStep: "inapplicable",
  });
  assert.equal(blockedSibling.ok, false);
  assert.equal(blockedSibling.code, CUSTODY_CODES.DIRTY_UNCERTAIN);

  // Verify 3b: interrupted retractions retried with parentTaskId; conflict is final.
  assert.equal(retractedCalls.length, 2);
  assert.ok(retractedCalls.every(c => c.parentTaskId === "parent"));
  assert.equal(p4.store.getRecord("intents", "i-ret-ok").state, "settled_no_contact");
  assert.equal(p4.store.getRecord("intents", "i-ret-ok").retractionPending, false);
  assert.equal(p4.store.getRecord("intents", "i-ret-conf").state, "retraction_conflict_held");
  assert.equal(p4.store.getRecord("intents", "i-ret-conf").retractionFinal, true);
  assert.equal(p4.store.getRecord("intents", "i-ret-conf").replayHeld, true);

  // Second recovery must NOT retry the final-conflict intent.
  await p4.recover();
  assert.equal(retractedCalls.length, 2);

  // Verify 3c: reserved claim, attempt and intent transitioned to "uncertain".
  assert.equal(p4.store.getRecord("claims", "cl-res-unc").state, "uncertain");
  assert.equal(p4.store.getRecord("attempts", "att-res-unc").state, "uncertain");
  assert.equal(p4.store.getRecord("intents", "i-res-unc").state, "uncertain");
});

test("Custody regression #4: scheduler projection emits providerKey, providerSlot, and ledger rounds accurately", async t => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "council-custody4-f4-"));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const workRoot = path.join(base, "work");
  await fs.mkdir(workRoot);
  const f1 = path.join(workRoot, "1.txt");
  const f2 = path.join(workRoot, "2.txt");
  await fs.writeFile(f1, "1\n");
  await fs.writeFile(f2, "2\n");

  const provRes = await canonicalize({ class: "provider", account: "acct-p", group: "G1" });
  const pKey = providerKey(provRes);
  const res1 = await canonicalize({ class: "fs", path: f1 });
  const res2 = await canonicalize({ class: "fs", path: f2 });

  const p4 = createCouncilPhase4({
    root: path.join(base, "store"),
    mode: "enforce",
    declaredTopology: TOPOLOGY,
    probe: makeProbe(),
    ceilings: { global: 4, providers: { [pKey]: 2 } },
  });
  await p4.open();
  await seedStore(p4.store, { maxCalls: 10, maxSpend: 100, maxRounds: 1 });

  // Admit first allocation on provider key pKey -> gets providerSlot: 0 persisted.
  const first = await p4.admitAndReserve({
    intentId: "i-p1", claimId: "cl-p1", taskId: "parent", role: "workhorse", holder: "w1", grantId: "g1",
    resources: [res1, provRes],
    providerKey: pKey,
    sessionStep: "inapplicable",
    reservations: [{ ledgerId: "l1", calls: 1, spend: 1 }],
  });
  assert.equal(first.ok, true);
  const cap1 = p4.store.getRecord("capacities", first.capacityAllocationId);
  assert.equal(cap1.providerKey, pKey);
  assert.equal(cap1.providerSlot, 0);

  // With provider ceiling 2, scheduler sees persisted slot 0 and assigns providerSlot: 1 (no duplicate slot 0).
  const plan2 = p4.planAdmissions({
    demand: [{
      id: "d-p2", taskId: "t2", role: "workhorse", intentKey: "i-p2", order: 1, mandatory: false,
      dependenciesMet: true, authorized: true, ready: true,
      provider: provRes,
      resources: [{ resource: res2, mode: "write" }],
      ledgerIds: ["l1"], calls: 1, spend: 1, rounds: 0,
    }],
    now: 100,
  });
  assert.equal(plan2.admissions.length, 1);
  assert.equal(plan2.admissions[0].providerKey, pKey);
  assert.equal(plan2.admissions[0].providerSlot, 1);

  // Round ceiling projection: mark usedRounds = 1 on maxRounds = 1 -> remaining rounds = 0 holds demand requiring rounds: 1.
  await p4.store.commit({
    kind: "consume_round",
    apply(draft) { draft.ledgers["l1"].usedRounds = 1; },
  });
  const planRounds = p4.planAdmissions({
    demand: [{
      id: "d-rnd", taskId: "t3", role: "critic", intentKey: "i-rnd", order: 2, mandatory: false,
      dependenciesMet: true, authorized: true, ready: true,
      provider: provRes,
      resources: [{ resource: res2, mode: "write" }],
      ledgerIds: ["l1"], calls: 1, spend: 1, rounds: 1,
    }],
    now: 200,
  });
  assert.equal(planRounds.admissions.length, 0);
  assert.equal(planRounds.waiting.length, 1);
  assert.equal(planRounds.waiting[0].reason, "rounds");
});

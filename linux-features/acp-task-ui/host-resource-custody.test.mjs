import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { digest } from "./host-council-policy.mjs";
import { openCouncilStore } from "./host-council-store.mjs";
import {
  CUSTODY_CODES,
  classifyDirtyEntries,
  createResourceCustody,
} from "./host-resource-custody.mjs";
import { inspectWriterRelease } from "./host-writer-release.mjs";

const STORE_MODULE_URL = new URL("./host-council-store.mjs", import.meta.url).href;
const CUSTODY_MODULE_URL = new URL("./host-resource-custody.mjs", import.meta.url).href;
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

function makeHash(seed) {
  return digest({ seed });
}

function makeWriterEvidence({ targetId = "tgt-1", childId = "ch-1", ownerEpoch = 2, history = "h1", inv = "inv1" } = {}) {
  const bootId = "boot-1";
  const controllerGeneration = "ctrl-gen-1";
  const sourceHistoryHead = makeHash(history);
  const inventoryDigest = makeHash(inv);
  const current = {
    childId,
    creatorChildId: childId,
    bootId,
    controllerGeneration,
    target: { targetId, ownerEpoch },
    retainedStateDigest: makeHash("ret"),
    sourceHistoryHead,
    provider: {
      sessionId: "sess-1",
      jobId: "job-1",
      connectionId: "conn-1",
      terminated: true,
      durablyUnableToDispatch: false,
      reconnectable: false,
      evidence: "authenticated-host",
      observedBootId: bootId,
      observedControllerGeneration: controllerGeneration,
    },
    writers: {
      scopeId: "scope-1",
      scopeClosed: true,
      drained: true,
      drainedByScan: true,
      leaderExited: true,
      leaderPid: 4242,
      leaderStartTicks: 900,
      observedLeaderStartTicks: null,
      leaderExit: { observed: true, pid: 4242, startTicks: 900, bootId },
      confinement: "cgroup",
      unreadable: 0,
      restartObserved: false,
      scopeContinuityProven: true,
      registeredJobs: [{ id: "job-shell-1", state: "settled" }],
      members: [],
      escaped: [],
    },
    output: {
      pendingWrites: 0,
      acceptedThrough: 12,
      flushedThrough: 12,
      classified: true,
      partial: false,
      partialPreserved: false,
    },
    effects: {
      inventoryDigest,
      inventoryStable: true,
      actions: [{ id: "action-1", disposition: "completed-recoverable", consequential: true }],
    },
    ownership: {
      currentOwnerEpoch: ownerEpoch,
      newerContact: false,
      continuation: false,
      transfer: false,
      contradictions: [],
    },
  };
  const inspection = inspectWriterRelease(current);
  const expected = { sourceHistoryHead, inventoryDigest, targetEpoch: ownerEpoch };
  return { inspection, expected, current };
}

async function withEnv(fn) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "council-custody-test-"));
  try {
    const store = await openCouncilStore({
      root,
      mode: "enforce",
      declaredTopology: TOPOLOGY,
      probe: makeProbe(),
    });
    const canonicalize = async res => {
      if (!res || res.invalid) throw new Error("invalid-resource");
      if (res.aliasOf) {
        return {
          class: res.class || "ext",
          canonicalKey: `ext:${res.aliasOf}`,
          accountDigest: res.account ? digest({ account: res.account }) : undefined,
        };
      }
      return {
        class: res.class || "fs",
        canonicalKey: res.canonicalKey || `${res.class || "fs"}:${res.path}`,
        path: res.path,
        workspaceId: res.workspaceId,
        unknown: Boolean(res.unknown),
        wholeWorkspace: Boolean(res.wholeWorkspace),
      };
    };
    const overlaps = (a, b) => {
      if (!a || !b || !a.canonicalKey || !b.canonicalKey) return true;
      if (a.unknown || b.unknown || a.wholeWorkspace || b.wholeWorkspace) return true;
      return a.canonicalKey === b.canonicalKey;
    };
    const custody = createResourceCustody({ store, canonicalize, overlaps });
    await fn({ root, store, custody, canonicalize, overlaps });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

async function seedGrantAndLedger(store, { grantId = "g1", ledgerId = "l1", maxCalls = 10, maxSpend = 100 } = {}) {
  const res = await store.commit({
    kind: "seed",
    apply(draft) {
      draft.grants[grantId] = { grantId, status: "current", taskId: "task-1", revision: 1 };
      draft.tasks["task-1"] = { taskId: "task-1", state: "open", stopped: false, objective: "obj", revision: 1 };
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

test("A06: rolling admission enforces global and provider serial group ceilings", async () => {
  await withEnv(async ({ store, custody }) => {
    await seedGrantAndLedger(store);
    const ceilings = { global: 2, provider: 1 };

    const f1 = await custody.admitCommit1({
      intentId: "i1", claimId: "cl-1", holder: "w1", role: "workhorse",
      grantId: "g1", group: "P", ceilings, resources: [{ class: "fs", path: "src/f1" }],
    });
    assert.equal(f1.ok, true);

    // Same serial group P holds on reason 'provider'.
    const fSameGroup = await custody.admitCommit1({
      intentId: "i-p2", claimId: "cl-p2", holder: "i1", role: "investigator",
      grantId: "g1", group: "P", ceilings, resources: [{ class: "fs", path: "src/p2" }],
    });
    assert.equal(fSameGroup.ok, false);
    assert.equal(fSameGroup.reason, "provider");

    // Different group Q runs beside P.
    const f2 = await custody.admitCommit1({
      intentId: "i2", claimId: "cl-2", holder: "w2", role: "workhorse",
      grantId: "g1", group: "Q", ceilings, resources: [{ class: "fs", path: "src/f2" }],
    });
    assert.equal(f2.ok, true);

    // Third fix waits with 'global-capacity'.
    const f3 = await custody.admitCommit1({
      intentId: "i3", claimId: "cl-3", holder: "w3", role: "workhorse",
      grantId: "g1", group: "R", ceilings, resources: [{ class: "fs", path: "src/f3" }],
    });
    assert.equal(f3.ok, false);
    assert.equal(f3.reason, "global-capacity");

    // Releasing F1 capacity allows F3 to start immediately.
    const rel = await custody.releaseCapacity({
      allocationId: f1.value.capacityAllocationId,
      attemptId: f1.value.attemptId,
      attemptOutcome: "settled",
    });
    assert.equal(rel.ok, true);
    assert.equal(rel.value.capacityReleased, true);

    const f3Retry = await custody.admitCommit1({
      intentId: "i3", claimId: "cl-3", holder: "w3", role: "workhorse",
      grantId: "g1", group: "R", ceilings, resources: [{ class: "fs", path: "src/f3" }],
    });
    assert.equal(f3Retry.ok, true);
  });
});

test("A07: aliased resources conflict, invalid canonicalization fails closed, external version races and non-conditional refused", async () => {
  await withEnv(async ({ store, custody }) => {
    await seedGrantAndLedger(store);

    // Invalid resource rejected conservatively on S02.a:conflict.
    const bad = await custody.admitCommit1({
      intentId: "i-bad", claimId: "cl-bad", holder: "w1", grantId: "g1",
      resources: [{ invalid: true }],
    });
    assert.equal(bad.ok, false);
    assert.equal(bad.code, CUSTODY_CODES.CONFLICT);

    // Two project aliases resolving to the same canonical external resource conflict.
    const a1 = await custody.admitCommit1({
      intentId: "i-ext1", claimId: "cl-ext1", holder: "w1", grantId: "g1",
      resources: [{ class: "ext", aliasOf: "slot-e", account: "secret-acct" }],
    });
    assert.equal(a1.ok, true);
    // Account identifier stored as digest, never raw string.
    const storedRes = store.getRecord("claims", "cl-ext1").resources[0];
    assert.equal(storedRes.account, undefined);
    assert.ok(storedRes.accountDigest);

    const a2 = await custody.admitCommit1({
      intentId: "i-ext2", claimId: "cl-ext2", holder: "w2", grantId: "g1",
      resources: [{ class: "ext", aliasOf: "slot-e", account: "secret-acct" }],
    });
    assert.equal(a2.ok, false);
    assert.equal(a2.code, CUSTODY_CODES.CONFLICT);

    await custody.reserveCommit2({
      intentId: "i-ext1", claimId: "cl-ext1", token: a1.value.token, attemptId: a1.value.attemptId,
      grantId: "g1", sessionStep: "inapplicable", reservations: [{ ledgerId: "l1", calls: 1, spend: 1 }],
    });
    await custody.commitContactMarker({
      intentId: "i-ext1", claimId: "cl-ext1", token: a1.value.token, attemptId: a1.value.attemptId,
    });

    // External service without conditional mutation is unsupported.
    const noCond = await custody.prepareEffect({
      effectId: "eff-nc", claimId: "cl-ext1", token: a1.value.token, attemptId: a1.value.attemptId,
      target: "slot-e", resourceKey: "ext:slot-e", supportsConditionalMutation: false,
    });
    assert.equal(noCond.ok, false);
    assert.equal(noCond.code, CUSTODY_CODES.UNSUPPORTED);

    // Version change discovered before dispatch => S02.c:stale, zero mutation requests (R4-12).
    const preStale = await custody.prepareEffect({
      effectId: "eff-pre", claimId: "cl-ext1", token: a1.value.token, attemptId: a1.value.attemptId,
      target: "slot-e", resourceKey: "ext:slot-e", expectedState: { version: 8 }, observedExternalVersion: 9,
    });
    assert.equal(preStale.ok, false);
    assert.equal(preStale.code, CUSTODY_CODES.STALE);

    // Post-read version change rejected conditionally and outcome commits idempotently across >2 conflicts (R4-36).
    const eff = await custody.prepareEffect({
      effectId: "eff-1", claimId: "cl-ext1", token: a1.value.token, attemptId: a1.value.attemptId,
      target: "slot-e", resourceKey: "ext:slot-e", expectedState: { version: 8 }, observedExternalVersion: 8,
    });
    assert.equal(eff.ok, true);

    const permitRes = await custody.openMutationPermit({
      effectId: "eff-1", claimId: "cl-ext1", token: a1.value.token, holder: "w1",
      grantId: "g1", expectedVersion: 8, currentVersion: 8,
    });
    assert.equal(permitRes.ok, true);
    assert.equal(store.getOpenPermitCount("cl-ext1"), 1);

    // Bump claim revision 3 times before outcome commit finishes.
    for (let i = 0; i < 3; i++) {
      await store.commit({
        kind: "noise",
        apply(draft) { draft.claims["cl-ext1"].noise = i; },
      });
    }
    const outcome = await custody.commitEffectOutcome({
      effectId: "eff-1", claimId: "cl-ext1", permit: permitRes.permit,
      outcome: "rejected_stale", observationDigest: digest({ eff: "eff-1", v: 9 }),
      readback: { version: 9 },
    });
    assert.equal(outcome.ok, true);
    assert.equal(store.getOpenPermitCount("cl-ext1"), 0);
    assert.equal(store.getRecord("effects", "eff-1").outcome, "rejected_stale");
  });
});

test("A08 & §7.3: owner baseline variants, dirty attribution, explicit transfer from released source, aligning barrier & recovery", async () => {
  await withEnv(async ({ store, custody }) => {
    await seedGrantAndLedger(store);
    const attr = classifyDirtyEntries({
      baselineEntries: [{ path: "docs/n", digest: "d-n" }, { path: "src/m", digest: "d-m" }],
      currentEntries: [
        { path: "docs/n", digest: "d-n" },
        { path: "src/m", digest: "d-m-changed" },
        { path: "src/new", digest: "d-new" },
        { path: "src/unk", digest: "d-unk" },
      ],
      recordedAuthors: {
        "src/new": { source: "assignment", assignmentId: "a1", singleMediatedWriter: true },
      },
      assignmentId: "a1",
      inventoryComplete: true,
    });
    assert.equal(attr.counts.owner_baseline, 1);
    assert.equal(attr.counts.mixed, 1);
    assert.equal(attr.counts.assignment, 1);
    assert.equal(attr.counts.unattributed, 1);

    // Seed workspace dirty custody with owner_baseline docs/n and src/m.
    const ownerEntries = [
      { path: "docs/n", digest: "d-n", attribution: "owner_baseline", author: "owner" },
      { path: "src/m", digest: "d-m", attribution: "owner_baseline", author: "owner" },
    ];
    const invDigest = digest(ownerEntries);
    await store.commit({
      kind: "seed_dirty",
      apply(draft) {
        draft.dirtyCustody["ws-1"] = {
          workspaceId: "ws-1",
          workspaceKey: { class: "fs", canonicalKey: "fs:ws-1", path: "src" },
          changedEntries: ownerEntries,
          inventoryDigest: invDigest,
          custodian: "owner",
          state: "dirty",
          partial: false,
          revision: 1,
        };
        draft.decisions["dec-m"] = {
          decisionId: "dec-m",
          kind: "owner_dirty_use",
          status: "present",
          singleUse: true,
          entries: [{ path: "src/m", digest: "d-m" }],
          revision: 1,
        };
      },
    });

    // Variant 1: non-overlapping claim src/other proceeds while preserving docs/n.
    const nonOverlap = await custody.admitCommit1({
      intentId: "i-no", claimId: "cl-no", holder: "w1", grantId: "g1",
      resources: [{ class: "fs", path: "src/other", workspaceId: "ws-1" }],
    });
    assert.equal(nonOverlap.ok, true);

    // Variant 2: interfering claim src/m holds on S02.b:uncertain without owner decision.
    const interfere = await custody.admitCommit1({
      intentId: "i-in", claimId: "cl-in", holder: "w2", grantId: "g1",
      resources: [{ class: "fs", path: "src/m", workspaceId: "ws-1" }],
    });
    assert.equal(interfere.ok, false);
    assert.equal(interfere.code, CUSTODY_CODES.DIRTY_UNCERTAIN);

    // Proceeding with exact owner decision covering src/m + digest succeeds.
    const withDecision = await custody.admitCommit1({
      intentId: "i-in", claimId: "cl-in", holder: "w2", grantId: "g1",
      resources: [{ class: "fs", path: "src/m", workspaceId: "ws-1" }], decisionId: "dec-m",
    });
    assert.equal(withDecision.ok, true);

    // Settle cl-in before transferring cl-src-rel to cl-dst on the same path.
    const settledIn = await custody.settleNoContact({
      intentId: "i-in", attemptId: withDecision.value.attemptId, claimId: "cl-in",
      proof: { kind: "live_stop_before_call" },
    });
    assert.equal(settledIn.ok, true);

    // Transfer from an already-released source claim works with exact owner decision covering all owner entries.
    await store.commit({
      kind: "seed_released_ws",
      apply(draft) {
        draft.claims["cl-src-rel"] = {
          claimId: "cl-src-rel",
          holder: "old-x",
          token: 2,
          mode: "exclusive_write",
          resources: [{ class: "fs", canonicalKey: "fs:src/m", path: "src/m" }],
          state: "released",
          revision: 1,
        };
        draft.decisions["dec-xfer"] = {
          decisionId: "dec-xfer",
          kind: "owner_transfer",
          status: "present",
          singleUse: true,
          entries: [
            { path: "docs/n", digest: "d-n" },
            { path: "src/m", digest: "d-m" },
          ],
          revision: 1,
        };
      },
    });
    const xfer = await custody.transferDirtyCustody({
      transferId: "tr-1",
      workspaceId: "ws-1",
      sourceClaimId: "cl-src-rel",
      destinationClaimId: "cl-dst",
      destinationHolder: "new-y",
      inventoryDigest: invDigest,
      decisionId: "dec-xfer",
    });
    assert.equal(xfer.ok, true);
    assert.equal(xfer.value.state, "aligning");
    assert.equal(store.getRecord("claims", "cl-src-rel").state, "released");
    assert.equal(store.getRecord("decisions", "dec-xfer").status, "consumed");

    // While aligning, verifyTransferDestination holds and permit fails closed.
    const vAlign = custody.verifyTransferDestination({ transferId: "tr-1", workspaceId: "ws-1", inventoryDigest: invDigest });
    assert.equal(vAlign.ok, false);
    assert.equal(vAlign.code, CUSTODY_CODES.OP_UNCERTAIN);

    const aligned = await custody.alignTransfer({
      transferId: "tr-1", workspaceId: "ws-1", destinationEpoch: 7, inventoryDigest: invDigest,
    });
    assert.equal(aligned.ok, true);

    const vBad = custody.verifyTransferDestination({ transferId: "tr-1", workspaceId: "ws-1", inventoryDigest: "wrong" });
    assert.equal(vBad.ok, false);
    assert.equal(vBad.code, CUSTODY_CODES.STALE);

    const vOk = custody.verifyTransferDestination({ transferId: "tr-1", workspaceId: "ws-1", inventoryDigest: invDigest });
    assert.equal(vOk.ok, true);

    // Recover transfer matrix checks.
    const recDisagree = await custody.recoverTransfer({ transferId: "tr-1", recordsAgree: false });
    assert.equal(recDisagree.ok, false);
    assert.equal(recDisagree.code, CUSTODY_CODES.OP_UNCERTAIN);

    const recStale = await custody.recoverTransfer({ transferId: "tr-1", currentInventoryDigest: "changed" });
    assert.equal(recStale.ok, false);
    assert.equal(recStale.code, CUSTODY_CODES.STALE);

    const recContact = await custody.recoverTransfer({ transferId: "tr-1", destinationContactPossible: true });
    assert.equal(recContact.ok, false);
    assert.equal(recContact.code, CUSTODY_CODES.OP_UNCERTAIN);
  });
});

test("A09: active vs uncertain writer holds report distinct reasons", async () => {
  await withEnv(async ({ store, custody }) => {
    await seedGrantAndLedger(store);
    await store.commit({
      kind: "seed_claims",
      apply(draft) {
        draft.claims["cl-act"] = {
          claimId: "cl-act", holder: "x", token: 1, mode: "exclusive_write",
          resources: [{ class: "fs", canonicalKey: "fs:t-act", path: "t-act" }], state: "active", revision: 1,
        };
        draft.claims["cl-unc"] = {
          claimId: "cl-unc", holder: "x2", token: 1, mode: "exclusive_write",
          resources: [{ class: "fs", canonicalKey: "fs:t-unc", path: "t-unc" }], state: "uncertain", revision: 1,
        };
      },
    });
    const hAct = await custody.admitCommit1({
      intentId: "i-act", claimId: "cl-y1", holder: "y", grantId: "g1", resources: [{ class: "fs", path: "t-act" }],
    });
    assert.equal(hAct.ok, false);
    assert.equal(hAct.code, CUSTODY_CODES.CONFLICT);
    assert.equal(hAct.detail, "active");

    const hUnc = await custody.admitCommit1({
      intentId: "i-unc", claimId: "cl-y2", holder: "y", grantId: "g1", resources: [{ class: "fs", path: "t-unc" }],
    });
    assert.equal(hUnc.ok, false);
    assert.equal(hUnc.code, CUSTODY_CODES.CONFLICT);
    assert.equal(hUnc.detail, "uncertain");
    assert.deepEqual(hUnc.conflictingCodes, [CUSTODY_CODES.OP_UNCERTAIN]);
  });
});

test("A13 & R4-38: already-live follow-up uses inapplicable session stage; revocation blocks pre-dispatch immediately", async () => {
  await withEnv(async ({ store, custody }) => {
    await seedGrantAndLedger(store);
    const c1 = await custody.admitCommit1({
      intentId: "i-fu", claimId: "cl-fu", holder: "w1", grantId: "g1",
      resources: [{ class: "fs", path: "src/fu" }],
    });
    assert.equal(c1.ok, true);
    const c2 = await custody.reserveCommit2({
      intentId: "i-fu", claimId: "cl-fu", token: c1.value.token, attemptId: c1.value.attemptId,
      grantId: "g1", sessionStep: "inapplicable", reservations: [{ ledgerId: "l1", calls: 1, spend: 5 }],
    });
    assert.equal(c2.ok, true);
    assert.equal(c2.value.sessionContact, "inapplicable");

    // Synthetic session-contact confirmation MUST be refused on inapplicable attempts.
    const synth = await custody.recordSessionContactConfirmed({
      attemptId: c1.value.attemptId, claimId: "cl-fu", token: c1.value.token,
    });
    assert.equal(synth.ok, false);
    assert.equal(synth.reason, "SYNTHETIC_SESSION_CONTACT_REFUSED");

    await custody.commitContactMarker({
      intentId: "i-fu", claimId: "cl-fu", token: c1.value.token, attemptId: c1.value.attemptId,
      kind: "prompt", existingMarkerRecorded: true,
    });
    // T4 passes without synthetic session contact.
    const t4Ok = await custody.checkBeforePrompt({
      claimId: "cl-fu", token: c1.value.token, attemptId: c1.value.attemptId, grantId: "g1",
    });
    assert.equal(t4Ok.ok, true);

    // Revocation enters control lane immediately and blocks prompt on G01.b:stale.
    const rev = await custody.revokeGrant({ grantId: "g1", reason: "owner-revoked" });
    assert.equal(rev.ok, true);
    const t4Revoked = await custody.checkBeforePrompt({
      claimId: "cl-fu", token: c1.value.token, attemptId: c1.value.attemptId, grantId: "g1",
    });
    assert.equal(t4Revoked.ok, false);
    assert.equal(t4Revoked.code, CUSTODY_CODES.GRANT_STALE);
  });
});

test("A14 & R4-21: existing-marker-only R5 settlement retracts via provenNoContact; failed retraction keeps replay hold", async () => {
  await withEnv(async ({ store, custody }) => {
    await seedGrantAndLedger(store);
    const c1 = await custody.admitCommit1({
      intentId: "i-r5", claimId: "cl-r5", holder: "w1", grantId: "g1",
      resources: [{ class: "fs", path: "src/r5" }],
    });
    await custody.reserveCommit2({
      intentId: "i-r5", claimId: "cl-r5", token: c1.value.token, attemptId: c1.value.attemptId,
      grantId: "g1", reservations: [{ ledgerId: "l1", calls: 2, spend: 10 }],
    });
    await store.commit({
      kind: "mark_existing",
      apply(draft) {
        draft.intents["i-r5"].markers.existingMarker = true;
        draft.attempts[c1.value.attemptId].existingMarker = true;
      },
    });

    // Contrary evidence keeps uncertain.
    const keepUnc = await custody.settleNoContact({
      intentId: "i-r5", attemptId: c1.value.attemptId, claimId: "cl-r5",
      proof: { kind: "recovery_existing_marker_only", intactLog: true, enforceRecord: true, contraryEvidence: true },
    });
    assert.equal(keepUnc.ok, true);
    assert.equal(keepUnc.value.code, CUSTODY_CODES.OP_UNCERTAIN);

    // Failed retraction returns usage AND leaves retractionPending = true.
    const failRetract = await custody.settleNoContact({
      intentId: "i-r5", attemptId: c1.value.attemptId, claimId: "cl-r5",
      proof: { kind: "recovery_existing_marker_only", intactLog: true, enforceRecord: true, contraryEvidence: false },
      retractExistingMarker: async () => ({ ok: false }),
      observationDigest: "obs-r5-retract-fail",
    });
    assert.equal(failRetract.ok, true);
    assert.equal(failRetract.retractionPending, true);
    assert.equal(store.getRecord("ledgers", "l1").reservedCalls, 0);
    assert.equal(store.getRecord("intents", "i-r5").retractionPending, true);
  });
});

test("A18: owner stop and round closing prevent new work; late reply attaches idempotently without restoring custody", async () => {
  await withEnv(async ({ store, custody }) => {
    await seedGrantAndLedger(store);
    await store.commit({
      kind: "seed_round",
      apply(draft) {
        draft.rounds["rnd-1"] = { roundId: "rnd-1", state: "open", revision: 1 };
      },
    });
    const c1 = await custody.admitCommit1({
      intentId: "i-a18", claimId: "cl-a18", holder: "w1", taskId: "task-1", grantId: "g1",
      resources: [{ class: "fs", path: "src/a18" }],
    });
    await custody.markRoundClosing({ roundId: "rnd-1" });
    const c2Blocked = await custody.reserveCommit2({
      intentId: "i-a18", claimId: "cl-a18", token: c1.value.token, attemptId: c1.value.attemptId,
      roundId: "rnd-1", grantId: "g1", reservations: [{ ledgerId: "l1", calls: 1, spend: 1 }],
    });
    assert.equal(c2Blocked.ok, false);
    assert.equal(c2Blocked.code, CUSTODY_CODES.GRANT_STALE);

    // Late reply attaches idempotently without restoring custody.
    await store.commit({
      kind: "seed_att",
      apply(draft) {
        draft.attempts["att-late"] = {
          attemptId: "att-late", intentId: "i-late", purpose: "p", state: "withdrawn", revision: 1, usage: null,
        };
      },
    });
    const late = await custody.recordLateReply({ attemptId: "att-late", usage: { calls: 1 }, receipt: "rc-1" });
    assert.equal(late.ok, true);
    assert.equal(late.value.integrated, false);
    assert.equal(late.value.custodyRestored, false);
    assert.equal(store.getRecord("attempts", "att-late").state, "withdrawn");

    const stop = await custody.stopTask({ taskId: "task-1", reason: "owner-stopped" });
    assert.equal(stop.ok, true);
    const blocked = await custody.admitCommit1({
      intentId: "i-after-stop", claimId: "cl-after-stop", holder: "w2", taskId: "task-1", grantId: "g1",
      resources: [{ class: "fs", path: "src/other" }],
    });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.code, CUSTODY_CODES.GRANT_STALE);
  });
});

test("A35 / R4-24 / R4-27 / R4-34: borrowed steer never releases parent slots; capacity releases independently of unresolved fs effect", async () => {
  await withEnv(async ({ store, custody }) => {
    await seedGrantAndLedger(store);
    const parent = await custody.admitCommit1({
      intentId: "i-turn", claimId: "cl-turn", holder: "w1", role: "workhorse",
      grantId: "g1", group: "P", ceilings: { global: 1, provider: 1 },
      resources: [{ class: "fs", path: "src/work" }],
    });
    assert.equal(parent.ok, true);
    await custody.reserveCommit2({
      intentId: "i-turn", claimId: "cl-turn", token: parent.value.token, attemptId: parent.value.attemptId,
      grantId: "g1", reservations: [{ ledgerId: "l1", calls: 1, spend: 1 }],
    });
    await custody.commitContactMarker({
      intentId: "i-turn", claimId: "cl-turn", token: parent.value.token, attemptId: parent.value.attemptId,
    });

    // Borrowed steer shares parent's capacity allocation.
    const steer = await custody.admitCommit1({
      intentId: "i-steer", claimId: "cl-steer", attemptId: "att-steer", holder: "w1",
      grantId: "g1", borrowFromClaimId: "cl-turn", borrowKind: "steer",
    });
    assert.equal(steer.ok, true);
    await custody.reserveCommit2({
      intentId: "i-steer", claimId: "cl-steer", token: steer.value.token, attemptId: "att-steer",
      parentAttemptId: parent.value.attemptId, sessionStep: "inapplicable", grantId: "g1",
      reservations: [{ ledgerId: "l1", calls: 1, spend: 1 }],
    });

    // Uncontacted steer settles ONLY itself; parent slots remain held!
    const steerSettle = await custody.settleNoContact({
      intentId: "i-steer", attemptId: "att-steer", claimId: "cl-steer",
      proof: { kind: "live_stop_before_call" },
    });
    assert.equal(steerSettle.ok, true);
    assert.equal(steerSettle.value.slotsReleased, false);
    assert.equal(store.getRecord("capacities", parent.value.capacityAllocationId).state, "held");

    // Prepare unresolved fs effect on parent claim.
    await custody.prepareEffect({
      effectId: "eff-open", claimId: "cl-turn", token: parent.value.token,
      attemptId: parent.value.attemptId, target: "src/work", resourceKey: "fs:src/work",
    });
    // Provider capacity releases immediately when last capacityDependent finishes,
    // even while the unresolved fs effect holds the file claim (R4-34)!
    const capRel = await custody.releaseCapacity({
      allocationId: parent.value.capacityAllocationId,
      attemptId: parent.value.attemptId,
      attemptOutcome: "settled",
    });
    assert.equal(capRel.ok, true);
    assert.equal(capRel.value.capacityReleased, true);
    assert.equal(store.getRecord("capacities", parent.value.capacityAllocationId).state, "released");
    assert.equal(store.getRecord("claims", "cl-turn").state, "active");

    // Cannot borrow once parent capacity is released.
    const lateBorrow = await custody.admitCommit1({
      intentId: "i-steer2", claimId: "cl-steer2", holder: "w1",
      grantId: "g1", borrowFromClaimId: "cl-turn", borrowKind: "steer",
    });
    assert.equal(lateBorrow.ok, false);
    assert.equal(lateBorrow.code, CUSTODY_CODES.STALE);
  });
});

test("R4-35: drain fence blocks new permits while release waits for open permit to commit step-5 outcome", async () => {
  await withEnv(async ({ store, custody }) => {
    await seedGrantAndLedger(store);
    const c1 = await custody.admitCommit1({
      intentId: "i-drain", claimId: "cl-drain", holder: "ch-1", grantId: "g1",
      resources: [{ class: "fs", path: "src/d" }],
    });
    await custody.reserveCommit2({
      intentId: "i-drain", claimId: "cl-drain", token: c1.value.token, attemptId: c1.value.attemptId,
      grantId: "g1", sessionStep: "inapplicable", reservations: [{ ledgerId: "l1", calls: 1, spend: 1 }],
    });
    await custody.commitContactMarker({
      intentId: "i-drain", claimId: "cl-drain", token: c1.value.token, attemptId: c1.value.attemptId,
    });
    await custody.prepareEffect({
      effectId: "eff-d", claimId: "cl-drain", token: c1.value.token,
      attemptId: c1.value.attemptId, target: "src/d", resourceKey: "fs:src/d",
    });
    const permitRes = await custody.openMutationPermit({
      effectId: "eff-d", claimId: "cl-drain", token: c1.value.token, holder: "ch-1", grantId: "g1",
    });
    assert.equal(permitRes.ok, true);

    const ev = makeWriterEvidence({ targetId: "tgt-1", childId: "ch-1", ownerEpoch: store.getStatus().ownerEpoch });
    const releasePromise = custody.releaseResourceClaim({
      claimId: "cl-drain", token: c1.value.token, attemptId: c1.value.attemptId,
      inspection: ev.inspection, expected: ev.expected, current: ev.current, drainTimeoutMs: 2000,
    });

    // Wait one tick so drain fence is set.
    await new Promise(r => setTimeout(r, 10));
    const blockedPermit = await custody.openMutationPermit({
      effectId: "eff-d2", claimId: "cl-drain", token: c1.value.token, holder: "ch-1", grantId: "g1",
    });
    assert.equal(blockedPermit.ok, false);
    assert.equal(blockedPermit.code, CUSTODY_CODES.DRAINING);

    // Commit step-5 outcome and close permit -> release finishes cleanly!
    const out = await custody.commitEffectOutcome({
      effectId: "eff-d", claimId: "cl-drain", permit: permitRes.permit, outcome: "performed",
    });
    assert.equal(out.ok, true);
    const released = await releasePromise;
    assert.equal(released.ok, true);
    assert.equal(released.value.released, true);
    assert.equal(store.getRecord("claims", "cl-drain").state, "released");
  });
});

test("A37 / R4-37: mandatory budget protection in commit 2 allows at most one optional reservation", async () => {
  await withEnv(async ({ store, custody }) => {
    await seedGrantAndLedger(store, { maxCalls: 2, maxSpend: 10 });
    await store.commit({
      kind: "seed_mandatory",
      apply(draft) {
        draft.demands["d-mand"] = {
          demandId: "d-mand", mandatory: true, ready: true, status: "waiting",
          waitingOn: "resource", ceilingId: "l1", minCalls: 1, boundedSpend: 1, order: 1, revision: 1,
        };
      },
    });
    const o1 = await custody.admitCommit1({
      intentId: "i-o1", claimId: "cl-o1", holder: "w1", grantId: "g1",
      resources: [{ class: "fs", path: "src/o1" }],
    });
    const o2 = await custody.admitCommit1({
      intentId: "i-o2", claimId: "cl-o2", holder: "w2", grantId: "g1",
      resources: [{ class: "fs", path: "src/o2" }],
    });
    const [r1, r2] = await Promise.all([
      custody.reserveCommit2({
        intentId: "i-o1", claimId: "cl-o1", token: o1.value.token, attemptId: o1.value.attemptId,
        isOptional: true, grantId: "g1", reservations: [{ ledgerId: "l1", calls: 1, spend: 1 }],
      }),
      custody.reserveCommit2({
        intentId: "i-o2", claimId: "cl-o2", token: o2.value.token, attemptId: o2.value.attemptId,
        isOptional: true, grantId: "g1", reservations: [{ ledgerId: "l1", calls: 1, spend: 1 }],
      }),
    ]);
    const okCount = [r1, r2].filter(r => r.ok === true).length;
    assert.equal(okCount, 1);
    const failed = [r1, r2].find(r => r.ok === false);
    assert.ok(failed.code === CUSTODY_CODES.MANDATORY_BUDGET || failed.code === CUSTODY_CODES.RETURN_TO_QUEUE);
  });
});

test("combined cost report charges shared ceiling once and holds partial ceiling as uncertain", async () => {
  await withEnv(async ({ store, custody }) => {
    await seedGrantAndLedger(store, { maxCalls: 10, maxSpend: 100 });
    await store.commit({
      kind: "seed_cost",
      apply(draft) {
        draft.ledgers["l1"].reservedCalls = 2;
        draft.ledgers["l1"].reservedSpend = 20;
        draft.attempts["a1"] = { attemptId: "a1", intentId: "i1", purpose: "p", state: "settled", reservations: [{ ledgerId: "l1", calls: 1, spend: 10 }], revision: 1 };
        draft.attempts["a2"] = { attemptId: "a2", intentId: "i2", purpose: "p", state: "settled", reservations: [{ ledgerId: "l1", calls: 1, spend: 10 }], revision: 1 };
      },
    });
    const shared = await custody.recordCombinedCostReport({
      reportId: "rep-1", coveredAttemptIds: ["a1", "a2"], ledgerId: "l1", totalCalls: 2, totalSpend: 14, ceilingCoversAllAttempts: true,
    });
    assert.equal(shared.ok, true);
    assert.equal(shared.value.chargedOnce, true);
    assert.equal(store.getRecord("ledgers", "l1").reservedCalls, 0);
    assert.equal(store.getRecord("ledgers", "l1").usedSpend, 14);

    // Partial ceiling moves reservations to uncertain.
    await store.commit({
      kind: "seed_partial",
      apply(draft) {
        draft.ledgers["l1"].reservedCalls = 1;
        draft.ledgers["l1"].reservedSpend = 8;
        draft.attempts["a3"] = { attemptId: "a3", intentId: "i3", purpose: "p", state: "settled", reservations: [{ ledgerId: "l1", calls: 1, spend: 8 }], revision: 1 };
      },
    });
    const partial = await custody.recordCombinedCostReport({
      reportId: "rep-2", coveredAttemptIds: ["a3"], ledgerId: "l1", totalCalls: 1, totalSpend: 5, ceilingCoversAllAttempts: false,
    });
    assert.equal(partial.ok, true);
    assert.equal(partial.value.uncertain, true);
    assert.equal(store.getRecord("ledgers", "l1").uncertainCalls, 1);
    assert.equal(store.getRecord("ledgers", "l1").uncertainSpend, 8);
  });
});

test("restart recovery R1-R8 transitions active claims to uncertain and releases proven no-contact work", async () => {
  await withEnv(async ({ root, store, custody }) => {
    await seedGrantAndLedger(store);
    await store.commit({
      kind: "seed_restart",
      apply(draft) {
        draft.claims["cl-act"] = {
          claimId: "cl-act", intentId: "i-act", holder: "w1", token: 1, mode: "exclusive_write",
          resources: [{ class: "fs", canonicalKey: "fs:act", path: "act" }], state: "active", revision: 1,
        };
        draft.intents["i-act"] = {
          intentId: "i-act", state: "contact_possible", markers: { councilMarker: true, existingMarker: false }, revision: 1,
        };
        draft.attempts["att-act"] = {
          attemptId: "att-act", intentId: "i-act", claimId: "cl-act", purpose: "p", state: "active", marker: true, revision: 1,
        };
        draft.claims["cl-none"] = {
          claimId: "cl-none", intentId: "i-none", holder: "w2", token: 2, mode: "exclusive_write",
          resources: [{ class: "fs", canonicalKey: "fs:none", path: "none" }], state: "reserved", revision: 1,
        };
        draft.intents["i-none"] = {
          intentId: "i-none", state: "reserved", markers: { councilMarker: false, existingMarker: false }, revision: 1,
        };
        draft.attempts["att-none"] = {
          attemptId: "att-none", intentId: "i-none", claimId: "cl-none", purpose: "p", state: "reserved", marker: false,
          reservations: [{ ledgerId: "l1", calls: 1, spend: 3 }], revision: 1,
        };
        draft.ledgers["l1"].reservedCalls = 1;
        draft.ledgers["l1"].reservedSpend = 3;
      },
    });

    const rec = await custody.recoverStore({
      reevaluateGrant: () => "missing",
      inspectWorkspace: async () => "none",
    });
    assert.equal(rec.ok, true);
    assert.ok(rec.transitionedClaimIds.includes("cl-act"));
    assert.equal(store.getRecord("claims", "cl-act").state, "uncertain");
    assert.equal(store.getRecord("claims", "cl-none").state, "released");
    assert.equal(store.getRecord("ledgers", "l1").reservedCalls, 0);
    assert.equal(store.getRecord("grants", "g1").status, "missing");
    assert.ok(root);
  });
});

test("competing OS processes cannot both acquire conflicting exclusive custody on same resource", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "council-custody-proc-"));
  try {
    const worker = path.join(root, "custody-worker.mjs");
    await fs.writeFile(worker, `
      import { openCouncilStore } from ${JSON.stringify(STORE_MODULE_URL)};
      import { createResourceCustody } from ${JSON.stringify(CUSTODY_MODULE_URL)};
      const [root, id] = process.argv.slice(2);
      try {
        const store = await openCouncilStore({
          root, mode: "enforce", declaredTopology: { singleOwner: true, routes: ["acp"] },
          probe: { readFsType: async () => "ext4" }, lockTimeoutMs: 300,
        });
        const custody = createResourceCustody({ store });
        const res = await custody.admitCommit1({
          intentId: "i-" + id, claimId: "cl-" + id, holder: id,
          resources: [{ class: "fs", canonicalKey: "fs:shared", path: "shared" }],
        });
        await new Promise(r => setTimeout(r, 200));
        console.log(JSON.stringify({ ok: res.ok, code: res.code || null }));
      } catch (err) {
        console.log(JSON.stringify({ ok: false, code: err?.code || "ERROR" }));
      }
    `);
    const run = id => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [worker, root, id], { stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      let errOut = "";
      child.stdout.on("data", c => { out += c; });
      child.stderr.on("data", c => { errOut += c; });
      child.on("error", reject);
      child.on("exit", () => {
        try { resolve(JSON.parse(out.trim().split("\n").pop())); }
        catch { reject(new Error(errOut || "worker-failed")); }
      });
    });
    const [a, b] = await Promise.all([run("p1"), run("p2")]);
    assert.equal([a, b].filter(r => r.ok === true).length, 1);
    assert.equal([a, b].filter(r => r.ok === false).length, 1);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

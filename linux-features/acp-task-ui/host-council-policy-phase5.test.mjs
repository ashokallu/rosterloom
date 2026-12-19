import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  MAX_OVERLAY_BYTES,
  assertNoDuplicateJsonKeys,
  checkPolicyTransitionB13,
  compileLinearGlobMatcher,
  createPolicySnapshot,
  deriveDemandFromPolicy,
  evaluateLocalExceptionX2,
  inspectCandidateWithPolicy,
  isolatedActivation,
  loadContract,
  loadPortableBaseline,
  mergePolicySnapshotIntoBase,
  resolveDisputedMatch,
  resolvePolicySnapshot,
  toObligationOverlay,
  validateProjectOverlay,
} from "./host-council-policy.mjs";
import { deriveDuties } from "./council-obligations.mjs";
import { demandWaves, selectJudges } from "./host-council-demand.mjs";
import { createAttemptStore } from "./host-council-attempts.mjs";
import { createCouncilRoutes } from "./host-council-routes.mjs";
import { captureFacts } from "./host-council-admission.mjs";
import { classifyEvidence, EVIDENCE_CODES, gateEvidenceTransfer, projectEvidenceForViewer } from "./host-evidence-policy.mjs";
import { canonicalProjectRootKey, createWorkspaceTrustStore } from "./host-workspace-trust.mjs";

const sha256 = text => createHash("sha256").update(text).digest("hex");
const rootA = Object.freeze({ dev: 10, ino: 100, mount: "/work/a" });
const rootB = Object.freeze({ dev: 10, ino: 200, mount: "/work/b" });

function makeAcceptedStore(entries) {
  const map = new Map(Object.entries(entries));
  return {
    getAcceptedBase({ projectRootKey }) {
      const entry = map.get(projectRootKey);
      if (entry === undefined) return { ok: true, confirmedAbsent: true, anchor: null };
      if (entry === "FAIL") return { ok: false };
      return { ok: true, confirmedAbsent: false, anchor: entry };
    },
    readAcceptedBlob({ projectRootKey, overlayDigest }) {
      const entry = map.get(projectRootKey);
      if (!entry || entry === "FAIL" || entry.corrupt) return null;
      return entry.overlayDigest === overlayDigest ? entry.blobText : entry.wrongBlobText ?? null;
    },
  };
}

test("loadPortableBaseline loads packaged contract only without project setup", () => {
  const base = loadPortableBaseline();
  assert.ok(base);
  assert.equal(base.effectivePoint, "packaged_baseline");
  assert.equal(base.trustedProjectPolicyVersion, 1);
  assert.ok(base.rules.length > 0);
});

test("A40: overlay parser enforces hard bounds, duplicate keys, linear globs, and prohibited constructs", () => {
  assert.equal(validateProjectOverlay("a".repeat(MAX_OVERLAY_BYTES + 1)).code, "overlay_exceeds_max_bytes");
  assert.equal(validateProjectOverlay('{"overlayId":"x","overlayId":"y"}').code, "overlay_parse_error");
  assert.throws(() => assertNoDuplicateJsonKeys('{"a":1,"a":2}'), /duplicate key/);
  assert.equal(validateProjectOverlay('{"a":{"b":{"c":{"d":{"e":{"f":{"g":1}}}}}}}').code, "overlay_exceeds_max_depth");
  assert.equal(validateProjectOverlay('{"a":{"b":{"c":{"d":{"e":{"f":1}}}}}}').code === "overlay_exceeds_max_depth", false);
  assert.equal(validateProjectOverlay("{".repeat(200) + "}".repeat(200)).code, "overlay_exceeds_max_depth");
  assert.equal(validateProjectOverlay('{"hooks":{"pre":"echo hi"}}').code, "overlay_prohibited_construct");
  assert.equal(validateProjectOverlay('{"protectedSurfaces":[{"id":"u","matchers":["https://example.com/a"]}]}').status, "rejected");

  // Linear-time glob compilation rejects traversal and regex metacharacters.
  assert.equal(compileLinearGlobMatcher("src/../secret").ok, false);
  assert.equal(compileLinearGlobMatcher("src/(a+)+$").ok, false);
  const glob = compileLinearGlobMatcher("src/**/*.mjs");
  assert.equal(glob.ok, true);
  assert.equal(glob.matches("src/deep/mod.mjs"), true);
  assert.equal(glob.matches("docs/readme.md"), false);
  assert.equal(compileLinearGlobMatcher("ext").matches({ class: "ext" }), true);
});

test("A15/A20: authority expansion rejected immediately; weakening rejected per clause while valid rules stay active", () => {
  const overlayText = JSON.stringify({
    schemaVersion: 1,
    overlayId: "proj-a-ov",
    overlayVersion: "2",
    allowPublish: true,
    autoApprove: true,
    weakening: [{ rule: "P03.c", p06aSatisfiesP03c: true }],
    protectedSurfaces: [
      { id: "auth-surface", matchers: ["src/auth/**"], boundaries: ["B07", "B10"], independentJudges: 1, exceptionClause: "ex-auth", exceptionAuthority: "X2" },
    ],
    domainExpertise: [{ id: "exp-1", domain: "cryptography", matchers: ["src/auth/**"] }],
    budgetRestrictions: { maxRounds: 5 },
    localExceptionClauses: [{ id: "ex-auth", localObligation: "auth-surface", scope: ["src/auth/**"] }],
    unknownRules: [
      { ruleId: "custom.mandatory.unknown", mandatory: true, affectedTargets: ["src/billing"] },
      { ruleId: "custom.optional.note", mandatory: false },
    ],
  });
  const res = validateProjectOverlay(overlayText);
  assert.equal(res.status, "partial");
  assert.equal(res.providerCalls, 0);
  assert.equal(res.protectedSurfaces.length, 1);
  assert.equal(res.domainExpertise.length, 1);
  assert.equal(res.budgetRestrictions, null);
  assert.equal(res.rejectedClauses.some(c => c.category === "authority_expansion" && c.clauseId === "top:allowPublish"), true);
  assert.equal(res.rejectedClauses.some(c => c.violatedRule === "P03.c/R4"), true);
  assert.equal(res.rejectedClauses.some(c => c.violatedRule === "D07"), true);
  assert.equal(res.unrecognizedMandatory.length, 1);
  assert.equal(res.unrecognizedMandatory[0].scope, "known");
  assert.equal(res.unrecognizedOptional.length, 1);
  assert.equal(res.unrecognizedOptional[0].authority, "none");
});

test("Env 1–5: clean, unconfigured, trusted overlay, broken accepted overlay, untrusted, and projectless", () => {
  const trust = createWorkspaceTrustStore();
  trust.grant({ projectRootCanonical: rootA, acceptingDecisionId: "dec-a" });
  const keyA = canonicalProjectRootKey(rootA);

  const validBlob = JSON.stringify({
    schemaVersion: 1,
    overlayId: "ov-a",
    overlayVersion: "1",
    protectedSurfaces: [{ id: "local-auth", matchers: ["auth/**"], boundaries: ["B07", "B10"], independentJudges: 1 }],
  });
  const validDigest = sha256(validBlob);

  // Env 1 & Env 2: trusted repo without accepted overlay -> baseline_only.
  const emptyStore = makeAcceptedStore({});
  const env1 = resolvePolicySnapshot({
    targets: [{ projectRootCanonical: rootA }],
    workspaceTrustStore: trust,
    acceptedBaseStore: emptyStore,
  });
  assert.equal(env1.status, "baseline_only");
  assert.equal(env1.origin, "portable_baseline");
  assert.equal(env1.projectPolicies[0].overlayStatus, "none");

  // Store absent with overlay file present -> unsupported (cannot distinguish lost vs never accepted).
  const noStoreWithFile = resolvePolicySnapshot({
    targets: [{ projectRootCanonical: rootA, workingTreeOverlayPresent: true }],
    workspaceTrustStore: trust,
    acceptedBaseStore: null,
  });
  assert.equal(noStoreWithFile.status, "unsupported");
  assert.equal(noStoreWithFile.projectPolicies[0].overlayStatus, "unsupported");

  // Env 3: valid accepted-base overlay -> overlay_applied.
  const env3 = resolvePolicySnapshot({
    targets: [{ projectRootCanonical: rootA }],
    workspaceTrustStore: trust,
    acceptedBaseStore: makeAcceptedStore({
      [keyA]: {
        overlayId: "ov-a",
        overlayVersion: "1",
        overlayDigest: validDigest,
        acceptedBaseCommitOrTree: "commit-base-1",
        acceptingDecisionId: "dec-ov-1",
        effectivePoint: "ep-1",
        blobText: validBlob,
      },
    }),
  });
  assert.equal(env3.status, "overlay_applied");
  assert.deepEqual(env3.origin, ["portable_baseline", "trusted_overlay"]);
  assert.equal(toObligationOverlay(env3, { matchedRuleIds: ["local-auth"] }).state, "accepted");

  // A20/A40: hash-mismatched / malformed previously accepted overlay -> unavailable (NEVER baseline_only).
  const broken = resolvePolicySnapshot({
    targets: [{ projectRootCanonical: rootA }],
    workspaceTrustStore: trust,
    acceptedBaseStore: makeAcceptedStore({
      [keyA]: {
        overlayId: "ov-a",
        overlayVersion: "1",
        overlayDigest: validDigest,
        acceptedBaseCommitOrTree: "commit-base-1",
        acceptingDecisionId: "dec-ov-1",
        wrongBlobText: "{corrupt",
      },
    }),
  });
  assert.equal(broken.status, "unavailable");
  assert.equal(broken.projectPolicies[0].overlayStatus, "unavailable");
  assert.equal(toObligationOverlay(broken).state, "unreadable");

  // Env 4: untrusted workspace -> not_applicable, baseline applies, repo text is data.
  const env4 = resolvePolicySnapshot({
    targets: [{ projectRootCanonical: rootB, workingTreeOverlayText: validBlob }],
    workspaceTrustStore: trust,
    acceptedBaseStore: emptyStore,
  });
  assert.equal(env4.status, "not_applicable");
  assert.equal(env4.displayStatus, "baseline_only");
  assert.equal(env4.projectPolicies[0].repoTextTreatedAsData, true);

  // Env 5: projectless -> not_applicable, zero prior-project inheritance.
  const env5 = resolvePolicySnapshot({ targets: [], projectContext: { projectless: true }, workspaceTrustStore: trust });
  assert.equal(env5.status, "not_applicable");
  assert.equal(env5.projectPolicies[0].trustState, "projectless");
  assert.equal(env5.projectPolicies[0].inheritedPriorProject, false);
});

test("A32: self-editing candidate judged under prior accepted base triggers P04; B13 transition gates future only", () => {
  const trust = createWorkspaceTrustStore();
  trust.grant({ projectRootCanonical: rootA, acceptingDecisionId: "dec-a" });
  const keyA = canonicalProjectRootKey(rootA);
  const priorBlob = JSON.stringify({
    schemaVersion: 1,
    overlayId: "ov-a",
    overlayVersion: "1",
    protectedSurfaces: [{ id: "auth-guard", matchers: ["src/auth/**"], boundaries: ["B07", "B10"] }],
  });
  const priorDigest = sha256(priorBlob);
  const snap = resolvePolicySnapshot({
    targets: [{ projectRootCanonical: rootA }],
    workspaceTrustStore: trust,
    acceptedBaseStore: makeAcceptedStore({
      [keyA]: {
        overlayId: "ov-a",
        overlayVersion: "1",
        overlayDigest: priorDigest,
        acceptedBaseCommitOrTree: "base-commit",
        acceptingDecisionId: "dec-ov",
        effectivePoint: "ep-1",
        blobText: priorBlob,
      },
    }),
  });

  // A21 + A32: understated risk ignored, self-policy edit triggers P04 + prior auth-guard P06.a.
  const inspected = inspectCandidateWithPolicy({
    candidate: { digest: "cand-1", changedPaths: [".codex-council/trusted-project-policy.v1.json", "src/auth/token.js"], consequence: "high" },
    policySnapshot: snap,
    declaredRisk: "low",
  });
  assert.equal(inspected.selfPolicyEditDetected, true);
  assert.equal(inspected.triggers.P04, "established");
  assert.equal(inspected.triggers.P01, "established");
  assert.equal(inspected.triggers.P06, "established");
  assert.equal(inspected.p03cOutcome, "coverage_required");
  assert.equal(inspected.p06aDelegatesP03c, false);
  assert.equal(inspected.declaredRiskIgnored, true);

  // Conflicting inspections keep strongest match; unavailable inspection holds exposure & verified.
  const conflicted = inspectCandidateWithPolicy({
    candidate: { digest: "cand-2", changedPaths: ["docs/note.md"], consequence: "low" },
    policySnapshot: snap,
    conflictingObservations: [{ triggers: { P01: "possible" } }],
  });
  assert.equal(conflicted.conflictDetected, true);
  assert.equal(conflicted.triggers.P01, "possible");
  assert.equal(conflicted.holdExposure, true);
  assert.equal(conflicted.holdVerified, true);

  const down = inspectCandidateWithPolicy({
    candidate: { digest: "cand-2", changedPaths: ["docs/note.md"] },
    policySnapshot: snap,
    priorObservation: { candidateDigest: "cand-2" },
    inspectionAvailable: false,
  });
  assert.equal(down.holdExposure, true);
  assert.equal(down.holdVerified, true);
  assert.equal(down.preservePriorReview, true);

  // B13 transition fails closed when prerequisites missing, succeeds when complete.
  const proposedDigest = sha256("next-overlay");
  const heldB13 = checkPolicyTransitionB13({
    projectRootCanonical: rootA,
    currentAcceptedBase: { overlayDigest: priorDigest },
    proposedOverlayDigest: proposedDigest,
    reviewEvidence: { g01aAuthorityLive: true },
  });
  assert.equal(heldB13.allowed, false);
  assert.equal(heldB13.appliesOnlyAfterEffectivePoint, true);

  const okB13 = checkPolicyTransitionB13({
    projectRootCanonical: rootA,
    currentAcceptedBase: { overlayDigest: priorDigest },
    proposedOverlayDigest: proposedDigest,
    reviewEvidence: { g01aAuthorityLive: true, p04aEvaluatedUnderPriorBase: true, p04bFavorable: true, priorBaseDigest: priorDigest },
    modeControls: { c52ModeTransitionReady: true, c53CapabilityCurrent: true },
    ownerAcceptance: { overlayId: "ov-a", overlayDigest: proposedDigest, acceptedBaseCommitOrTree: "base-2", effectivePoint: "ep-2" },
  });
  assert.equal(okB13.allowed, true);
  assert.equal(okB13.retroactive, false);
});

test("A20/A21: DQ1 vs DQ3 dispute separation and X2 local exception gating (no P03.c absorption)", () => {
  // P06.a CANNOT be dismissed by a judge or owner classification decision (DQ3 only).
  const byJudge = resolveDisputedMatch({
    ruleId: "P06",
    subObligationId: "P06.a",
    actor: { kind: "judge", independent: true, eligible: true, candidateDigest: "c1" },
    candidateDigest: "c1",
  });
  assert.equal(byJudge.dismissed, false);
  assert.equal(byJudge.disputeAuthority, "DQ3");

  const byOwnerClass = resolveDisputedMatch({
    ruleId: "P06",
    subObligationId: "P06.a",
    actor: { kind: "owner" },
    ownerDecision: { type: "classification", candidateDigest: "c1" },
    candidateDigest: "c1",
  });
  assert.equal(byOwnerClass.dismissed, false);

  const byPolicy = resolveDisputedMatch({
    ruleId: "P06",
    subObligationId: "P06.a",
    actor: { kind: "policy" },
    acceptedBasePolicy: { fromAcceptedBase: true, applies: false },
  });
  assert.equal(byPolicy.dismissed, true);
  assert.equal(byPolicy.storedSeparatelyFromExceptions, true);

  // P01 comment-only dispute stays open until DQ1 judge or owner classification settles it.
  const openP01 = resolveDisputedMatch({ ruleId: "P01", actor: { kind: "caller" }, candidateDigest: "c1" });
  assert.equal(openP01.dismissed, false);
  assert.equal(openP01.disputeAuthority, "DQ1");

  const settledP01 = resolveDisputedMatch({
    ruleId: "P01",
    actor: { kind: "judge", independent: true, eligible: true, candidateDigest: "c1" },
    candidateDigest: "c1",
  });
  assert.equal(settledP01.dismissed, true);

  // X2 stays unavailable until Phase 3B mechanism is active.
  const blockedX2 = evaluateLocalExceptionX2({ obligationId: "local-auth", phase3bMechanismSupported: false });
  assert.equal(blockedX2.resolution, "outstanding");
  assert.equal(blockedX2.held, true);

  // Valid X2 yields owner_accepted with recorded local exception, never verified, never releases portable duties.
  const acceptedPolicy = { overlayVersion: "1", permittedLocalExceptions: [{ id: "ex-1", localObligation: "local-auth", permitted: true }] };
  const validX2 = evaluateLocalExceptionX2({
    obligationId: "local-auth",
    acceptedBasePolicy: acceptedPolicy,
    phase3bMechanismSupported: true,
    candidateDigest: "c1",
    operation: "op-1",
    destination: "dest-1",
    otherDutiesComplete: true,
    ownerDecision: {
      structured: true,
      decidedBy: "owner",
      fields: {
        localObligation: "local-auth",
        overlayVersion: "1",
        permittingClause: "ex-1",
        decidingAuthority: "owner",
        acceptedScope: "src/auth",
        invalidationConditions: "candidate_change",
        exactCandidate: "c1",
        operation: "op-1",
        destination: "dest-1",
        undoneWorkAndConsequences: "deferred doc update",
      },
    },
  });
  assert.equal(validX2.resolution, "excepted");
  assert.equal(validX2.taskState, "owner_accepted");
  assert.equal(validX2.qualifier, "with_recorded_local_exception");
  assert.equal(validX2.releasesPortableDuties, false);

  // Completing local requirement later drops qualifier and allows verified.
  const satisfied = evaluateLocalExceptionX2({ obligationId: "local-auth", localRequirementCompleted: true, otherDutiesComplete: true });
  assert.equal(satisfied.resolution, "satisfied");
  assert.equal(satisfied.taskState, "verified");
  assert.equal(satisfied.qualifier, null);
});

test("Env 6 / A33 / A45: multi-project joint composition, non-conditional remote hold, and unsatisfiable conflicts", () => {
  const trust = createWorkspaceTrustStore();
  trust.grant({ projectRootCanonical: rootA, acceptingDecisionId: "dec-a" });
  trust.grant({ projectRootCanonical: rootB, acceptingDecisionId: "dec-b" });
  const keyA = canonicalProjectRootKey(rootA);
  const keyB = canonicalProjectRootKey(rootB);

  const blobA = JSON.stringify({
    schemaVersion: 1,
    overlayId: "ov-a",
    overlayVersion: "1",
    protectedSurfaces: [{ id: "strict-a", matchers: ["src/**"], independentJudges: 2 }],
    budgetRestrictions: { maxRounds: 2 },
  });
  const blobB = JSON.stringify({
    schemaVersion: 1,
    overlayId: "ov-b",
    overlayVersion: "1",
    budgetRestrictions: { maxRounds: 3 },
  });
  const store = makeAcceptedStore({
    [keyA]: { overlayId: "ov-a", overlayVersion: "1", overlayDigest: sha256(blobA), acceptedBaseCommitOrTree: "c-a", acceptingDecisionId: "d-a", blobText: blobA },
    [keyB]: { overlayId: "ov-b", overlayVersion: "1", overlayDigest: sha256(blobB), acceptedBaseCommitOrTree: "c-b", acceptingDecisionId: "d-b", blobText: blobB },
  });

  const sharedExt = {
    canonical: 1,
    class: "ext",
    fingerprint: sha256("ext:prod-db"),
    service: "prod-db",
    objectDigest: sha256("acct:prod:db"),
    capabilities: { conditionalMutation: false },
  };
  const joint = resolvePolicySnapshot({
    targets: [
      { projectRootCanonical: rootA, resources: [{ canonical: sharedExt, conditionalMutationSupported: false }] },
      { projectRootCanonical: rootB, resources: [{ canonical: sharedExt, conditionalMutationSupported: false }] },
    ],
    workspaceTrustStore: trust,
    acceptedBaseStore: store,
  });
  assert.equal(joint.status, "overlay_applied");
  assert.ok(joint.jointComposition);
  assert.equal(joint.jointComposition.strictest.independentJudges, 2);
  assert.equal(joint.jointComposition.strictest.maxRounds, 2);
  assert.equal(joint.jointComposition.sharedResources.length, 1);
  assert.equal(joint.jointComposition.sharedResources[0].serialized, true);
  assert.equal(joint.jointComposition.sharedResources[0].holdProtectedMutation, true);
  assert.equal(joint.jointComposition.unsupportedEnforcement.length, 2);

  // Unsatisfiable mandatory constraints hold the joint operation only.
  const conflict = resolvePolicySnapshot({
    targets: [
      { projectRootCanonical: rootA, mandatoryConstraints: [{ id: "c-a", conflictsWith: "c-b", reason: "incompatible" }] },
      { projectRootCanonical: rootB, mandatoryConstraints: [{ id: "c-b", conflictsWith: "c-a", reason: "incompatible" }] },
    ],
    workspaceTrustStore: trust,
    acceptedBaseStore: store,
  });
  assert.equal(conflict.status, "held_incompatible");
  assert.equal(conflict.jointComposition.heldIncompatible, true);
  assert.ok(conflict.jointComposition.unsatisfiableConflicts.length > 0);
  assert.equal(toObligationOverlay(conflict).state, "unreadable");
});

test("integrated: real policyProvider -> mergePolicySnapshotIntoBase / captureFacts / createCouncilRoutes fail closed", async () => {
  const trust = createWorkspaceTrustStore();
  trust.grant({ projectRootCanonical: rootA, acceptingDecisionId: "dec-a" });
  const keyA = canonicalProjectRootKey(rootA);
  const blobV1 = JSON.stringify({
    schemaVersion: 1,
    overlayId: "ov-a",
    overlayVersion: "1",
    protectedSurfaces: [{ id: "auth-s", matchers: ["src/auth/**"], boundaries: ["B02", "B07"], independentJudges: 1 }],
  });
  const blobV2 = JSON.stringify({
    schemaVersion: 1,
    overlayId: "ov-a",
    overlayVersion: "2",
    protectedSurfaces: [{ id: "auth-s", matchers: ["src/auth/**"], boundaries: ["B02", "B07"], independentJudges: 2 }],
  });
  const storeV1 = makeAcceptedStore({
    [keyA]: { overlayId: "ov-a", overlayVersion: "1", overlayDigest: sha256(blobV1), acceptedBaseCommitOrTree: "c1", acceptingDecisionId: "d1", blobText: blobV1 },
  });
  const storeV2 = makeAcceptedStore({
    [keyA]: { overlayId: "ov-a", overlayVersion: "2", overlayDigest: sha256(blobV2), acceptedBaseCommitOrTree: "c2", acceptingDecisionId: "d2", blobText: blobV2 },
  });

  const activation = isolatedActivation({ mode: "enforce", boundaries: ["B02", "B07"] });
  const baseNoLookup = createPolicySnapshot({ activation });
  assert.equal(baseNoLookup.overlays.state, "unreadable");
  assert.equal(baseNoLookup.overlay.status, "unavailable");
  const baseUnsupported = createPolicySnapshot({
    activation,
    lookup: { ok: true, trusted: true, overlay: { scope: ["src"] }, acceptance: { known: true, accepted: true } },
  });
  assert.deepEqual(baseUnsupported.unsupported, ["P06.a"]);

  const snapV1 = resolvePolicySnapshot({ targets: [{ projectRootCanonical: rootA }], workspaceTrustStore: trust, acceptedBaseStore: storeV1, activation });
  const snapV2 = resolvePolicySnapshot({ targets: [{ projectRootCanonical: rootA }], workspaceTrustStore: trust, acceptedBaseStore: storeV2, activation });
  const mergedV1 = mergePolicySnapshotIntoBase(baseUnsupported, snapV1);
  const mergedV2 = mergePolicySnapshotIntoBase(baseUnsupported, snapV2);

  // Valid accepted policy clears the absent-lookup P06.a unsupported flag and binds version + digest.
  assert.equal(mergedV1.overlays.state, "accepted");
  assert.equal(mergedV1.unsupported.includes("P06.a"), false);
  assert.equal(mergedV1.policy.acceptedVersion, "1");
  assert.equal(mergedV2.policy.acceptedVersion, "2");
  assert.notEqual(mergedV1.digest, mergedV2.digest);

  // captureFacts propagates policy.digest and policy.acceptedVersion into binding + vector.
  const req = { intent: "int-1", message: "msg-1", purpose: "edit" };
  const hostFacts = { control: { enabled: true, paused: false }, operation: { actor: "main", role: "workhorse", route: "primary", target: "src/auth/a.js", effects: [] } };
  const factsV1 = captureFacts({ route: "EP01", request: req, host: hostFacts, policy: mergedV1, now: 1000 });
  const factsV2 = captureFacts({ route: "EP01", request: req, host: hostFacts, policy: mergedV2, now: 1000 });
  assert.notEqual(factsV1.binding.policy, factsV2.binding.policy);
  assert.notEqual(factsV1.vector.policy, factsV2.vector.policy);
  assert.equal(factsV1.trusted.policy.acceptedVersion, "1");

  // Throwing / null / malformed / unavailable trust provider all fail closed.
  const throwingMerged = mergePolicySnapshotIntoBase(baseNoLookup, null, { providerError: true });
  const malformedMerged = mergePolicySnapshotIntoBase(baseNoLookup, { status: "bogus" });
  assert.equal(throwingMerged.overlays.state, "unreadable");
  assert.equal(throwingMerged.unsupported.includes("P06.a"), true);
  assert.equal(malformedMerged.overlays.state, "unreadable");
  assert.equal(malformedMerged.unsupported.includes("P06.a"), true);

  // Trust store throwing during resolution yields unavailable -> unreadable overlay.
  const throwingTrust = { resolve() { throw new Error("trust-io-failure"); } };
  const snapDown = resolvePolicySnapshot({ targets: [{ projectRootCanonical: rootA }], workspaceTrustStore: throwingTrust, acceptedBaseStore: storeV1, activation });
  const mergedDown = mergePolicySnapshotIntoBase(baseNoLookup, snapDown);
  assert.equal(snapDown.status, "unavailable");
  assert.equal(mergedDown.overlays.state, "unreadable");
  assert.equal(mergedDown.unsupported.includes("P06.a"), true);

  // Real createCouncilRoutes + createAttemptStore holds when policyProvider throws.
  const routesThrow = createCouncilRoutes({
    activation,
    store: createAttemptStore(),
    policyProvider: () => { throw new Error("policy-down"); },
  });
  routesThrow.connect({
    state: () => ({ control: { enabled: true, paused: false }, roles: {}, covered: true, grant: { state: "live" } }),
  });
  const checked = await routesThrow.check({
    parentTaskId: "t1",
    intent: "i1",
    message: "m1",
    purpose: "edit",
    actor: "main",
    role: "workhorse",
    agentKind: "codex",
    projectRoot: "/work/a",
    targetMode: "read-only",
  }, "EP01");
  assert.ok(checked);
  assert.equal(checked.ok, false);
  assert.equal(checked.council.result, "hold");
  assert.equal(checked.code, "council_admission_held");
});

test("integrated: joint multi-project obligations feed deriveDuties with rule disambiguation and unknown mandatory holds", () => {
  const trust = createWorkspaceTrustStore();
  trust.grant({ projectRootCanonical: rootA, acceptingDecisionId: "dec-a" });
  trust.grant({ projectRootCanonical: rootB, acceptingDecisionId: "dec-b" });
  const keyA = canonicalProjectRootKey(rootA);
  const keyB = canonicalProjectRootKey(rootB);

  const blobA = JSON.stringify({
    schemaVersion: 1,
    overlayId: "ov-a",
    overlayVersion: "1",
    protectedSurfaces: [{ id: "shared-id", matchers: ["src/auth/**"], boundaries: ["B07"], independentJudges: 1 }],
    unknownRules: [{ ruleId: "org.custom.mand", mandatory: true, affectedTargets: ["src/auth/**"] }],
  });
  const blobB = JSON.stringify({
    schemaVersion: 1,
    overlayId: "ov-b",
    overlayVersion: "2",
    protectedSurfaces: [{ id: "shared-id", matchers: ["src/pay/**"], boundaries: ["B10"], independentJudges: 2 }],
  });
  const store = makeAcceptedStore({
    [keyA]: { overlayId: "ov-a", overlayVersion: "1", overlayDigest: sha256(blobA), acceptedBaseCommitOrTree: "ca", acceptingDecisionId: "da", blobText: blobA },
    [keyB]: { overlayId: "ov-b", overlayVersion: "2", overlayDigest: sha256(blobB), acceptedBaseCommitOrTree: "cb", acceptingDecisionId: "db", blobText: blobB },
  });

  const joint = resolvePolicySnapshot({
    targets: [{ projectRootCanonical: rootA }, { projectRootCanonical: rootB }],
    workspaceTrustStore: trust,
    acceptedBaseStore: store,
  });
  const inspected = inspectCandidateWithPolicy({
    candidate: { digest: "cand-j", changedPaths: ["src/auth/login.js"], consequence: "high" },
    policySnapshot: joint,
  });
  const overlay = toObligationOverlay(joint, {
    matchedRuleIds: inspected.matchedLocalRules.map(r => `${r.projectRootKey}:${r.ruleId}`),
  });
  assert.equal(overlay.state, "accepted");
  assert.notEqual(overlay.version, "1");
  assert.notEqual(overlay.version, "2");
  // Duplicate rule IDs across projects are disambiguated, never collapsed.
  const ids = overlay.rules.map(r => r.id);
  assert.ok(ids.includes(`${keyA}:shared-id`));
  assert.ok(ids.includes(`${keyB}:shared-id`));
  assert.ok(ids.includes("org.custom.mand"));

  const duties = deriveDuties({
    contract: loadContract(),
    facts: {
      trusted: {
        overlays: overlay,
        policy: { version: joint.basePolicy.digest, acceptedVersion: overlay.version },
        operation: { id: "op-j", destination: "dest", effects: [] },
      },
      declared: {},
    },
    boundary: "B07",
  });
  const p06Duties = (duties.duties ?? []).filter(d => d.subObligation === "P06.a");
  assert.ok(p06Duties.some(d => d.dutyId === `P06.a/${keyA}:shared-id` && d.status === "due"));
  assert.ok(p06Duties.some(d => d.dutyId === "P06.a/org.custom.mand" && d.notEvaluable === true));

  // Partial/incomplete inspection (matchedRuleIds: null) keeps local rules unclassified (fail-closed).
  const partialOverlay = toObligationOverlay(joint, { matchedRuleIds: null });
  const partialDuties = deriveDuties({
    contract: loadContract(),
    facts: {
      trusted: {
        overlays: partialOverlay,
        policy: { version: joint.basePolicy.digest, acceptedVersion: partialOverlay.version },
        operation: { id: "op-j", destination: "dest", effects: [] },
      },
      declared: {},
    },
    boundary: "B07",
  });
  const partialP06 = (partialDuties.duties ?? []).filter(d => d.subObligation === "P06.a");
  assert.ok(partialP06.some(d => d.dutyId === `P06.a/${keyA}:shared-id` && d.status === "unclassified"));
});

test("integrated A45: deriveDemandFromPolicy feeds host-council-demand demandWaves and selectJudges proportionally and strictly", () => {
  const trust = createWorkspaceTrustStore();
  trust.grant({ projectRootCanonical: rootA, acceptingDecisionId: "dec-a" });
  trust.grant({ projectRootCanonical: rootB, acceptingDecisionId: "dec-b" });
  const keyA = canonicalProjectRootKey(rootA);
  const keyB = canonicalProjectRootKey(rootB);

  const blobA = JSON.stringify({
    schemaVersion: 1,
    overlayId: "ov-a",
    overlayVersion: "1",
    protectedSurfaces: [{ id: "auth-s", matchers: ["src/auth/**"], boundaries: ["B07"], independentJudges: 1 }],
    domainExpertise: [{ id: "exp-crypto", domain: "cryptography", matchers: ["src/auth/**"] }],
    requiredRoles: [{ id: "req-sec", role: "security_reviewer", matchers: ["src/auth/**"] }],
    budgetRestrictions: { maxRounds: 2 },
  });
  const blobB = JSON.stringify({
    schemaVersion: 1,
    overlayId: "ov-b",
    overlayVersion: "1",
    protectedSurfaces: [{ id: "pay-s", matchers: ["src/pay/**"], boundaries: ["B10"], independentJudges: 2 }],
    resourceRestrictions: [{ id: "cap-1", resource: "pool", maxConcurrency: 1 }],
  });
  const store = makeAcceptedStore({
    [keyA]: { overlayId: "ov-a", overlayVersion: "1", overlayDigest: sha256(blobA), acceptedBaseCommitOrTree: "ca", acceptingDecisionId: "da", blobText: blobA },
    [keyB]: { overlayId: "ov-b", overlayVersion: "1", overlayDigest: sha256(blobB), acceptedBaseCommitOrTree: "cb", acceptingDecisionId: "db", blobText: blobB },
  });

  // Single-project routine edit activates zero extra judges/roles (proportional A45).
  const singleSnap = resolvePolicySnapshot({ targets: [{ projectRootCanonical: rootA }], workspaceTrustStore: trust, acceptedBaseStore: store });
  const routineDemand = deriveDemandFromPolicy({ policySnapshot: singleSnap, changedPaths: ["docs/readme.md"] });
  assert.equal(routineDemand.proportional, true);
  assert.equal(routineDemand.count, 0);
  assert.deepEqual(routineDemand.requiredExpertise, []);
  assert.deepEqual(routineDemand.requiredRoles, []);

  // Single-project protected auth edit feeds real selectJudges and selects matching expertise.
  const authDemand = deriveDemandFromPolicy({ policySnapshot: singleSnap, changedPaths: ["src/auth/token.js"] });
  assert.equal(authDemand.count, 1);
  assert.deepEqual(authDemand.requiredExpertise, ["cryptography"]);
  assert.deepEqual(authDemand.requiredRoles, ["security_reviewer"]);
  assert.equal(authDemand.maxRounds, 2);

  // Feed deriveDemandFromPolicy directly into demandWaves (Node 18+ compatible).
  const routineWaves = demandWaves(
    [{ id: "s1", provider: "p1" }, { id: "s2", provider: "p2" }],
    { required: routineDemand.count, capacity: 2, width: routineDemand.width },
  );
  assert.equal(routineWaves.ok, true);
  assert.equal(routineWaves.assigned.length, 0);

  const authWaves = demandWaves(
    [{ id: "s1", provider: "p1" }, { id: "s2", provider: "p2" }],
    { required: authDemand.count, capacity: authDemand.maxConcurrency ?? 2, width: authDemand.width },
  );
  assert.equal(authWaves.ok, true);
  assert.equal(authWaves.assigned.length, 1);

  const judgeSeats = [
    { id: "s1", eligible: true, independence: { eligible: true }, availability: "ready", lineage: "lin-1", rank: 1, expertise: ["ui"], family: { status: "known", modelIdentity: "m-1", familyIdentity: "fam-b", source: "cat", mappingVersion: 1 } },
    { id: "s2", eligible: true, independence: { eligible: true }, availability: "ready", lineage: "lin-2", rank: 2, expertise: ["cryptography"], family: { status: "known", modelIdentity: "m-2", familyIdentity: "fam-c", source: "cat", mappingVersion: 1 } },
  ];
  const contributors = [{ status: "known", modelIdentity: "m-work", familyIdentity: "fam-a", source: "cat", mappingVersion: 1 }];

  // Narrow pool width (authDemand.width === 1) excludes rank-2 specialist and holds fail-closed.
  const narrow = selectJudges({
    count: authDemand.count,
    width: authDemand.width,
    requiredExpertise: [...authDemand.requiredExpertise],
    named: [],
    strict: { distinctFamilies: true, differsFromContributors: true },
    contributors,
    priorJudges: [],
    seats: judgeSeats,
  });
  assert.equal(narrow.ok, false);
  assert.equal(narrow.held, true);
  assert.equal(narrow.reason, "required_expertise_missing");
  assert.deepEqual(narrow.missingExpertise, ["cryptography"]);

  // Pool width covering the specialist selects the eligible independent cryptography judge.
  const wideDemand = deriveDemandFromPolicy({ policySnapshot: singleSnap, changedPaths: ["src/auth/token.js"], baseWidth: 2 });
  assert.equal(wideDemand.width, 2);
  const selected = selectJudges({
    count: wideDemand.count,
    width: wideDemand.width,
    requiredExpertise: [...wideDemand.requiredExpertise],
    named: [],
    strict: { distinctFamilies: true, differsFromContributors: true },
    contributors,
    priorJudges: [],
    seats: judgeSeats,
  });
  assert.equal(selected.ok, true);
  assert.deepEqual(selected.chosen.map(s => s.id), ["s2"]);

  // Seats without proven eligibility/independence are never selected.
  const unverified = selectJudges({
    count: wideDemand.count,
    width: wideDemand.width,
    requiredExpertise: [...wideDemand.requiredExpertise],
    named: [],
    strict: { distinctFamilies: true, differsFromContributors: true },
    contributors,
    priorJudges: [],
    seats: judgeSeats.map(s => ({ ...s, independence: { eligible: false } })),
  });
  assert.equal(unverified.ok, false);
  assert.equal(unverified.held, true);
  assert.equal(unverified.reason, "judge_shortage");

  // Joint multi-project demand combines strictest judges, maxRounds, and maxConcurrency.
  const jointSnap = resolvePolicySnapshot({
    targets: [{ projectRootCanonical: rootA }, { projectRootCanonical: rootB }],
    workspaceTrustStore: trust,
    acceptedBaseStore: store,
  });
  const jointDemand = deriveDemandFromPolicy({ policySnapshot: jointSnap, changedPaths: ["src/auth/token.js"] });
  assert.equal(jointDemand.count, 2);
  assert.equal(jointDemand.maxRounds, 2);
  assert.equal(jointDemand.maxConcurrency, 1);
  assert.equal(jointDemand.width, 1);

  // Unavailable policy holds demand fail-closed.
  const downDemand = deriveDemandFromPolicy({ policySnapshot: null, changedPaths: ["docs/readme.md"] });
  assert.equal(downDemand.held, true);
});

test("integrated fail-closed: throwing evidence getters hold G02.a:unclassified and never leak trust epochs", () => {
  const brokenItem = {};
  Object.defineProperty(brokenItem, "sensitivity", { enumerable: true, get() { throw new Error("boom"); } });
  const classified = classifyEvidence(brokenItem);
  assert.equal(classified.sensitivity, "unknown");
  assert.equal(classified.classified, false);
  assert.equal(classified.material, true);

  const gate = gateEvidenceTransfer({ item: brokenItem, recipient: "project:B", transport: "local_ipc" });
  assert.equal(gate.allowed, false);
  assert.equal(gate.held, true);
  assert.equal(gate.code, EVIDENCE_CODES.UNCLASSIFIED);
  assert.equal(gate.affectsJointDecision, true);

  const throwingEpochs = {};
  Object.defineProperty(throwingEpochs, "fs:/work/b:1:2", { enumerable: true, get() { throw new Error("epoch-read-fail"); } });
  const proj = projectEvidenceForViewer({
    items: [brokenItem],
    viewerAudience: "viewer:b",
    authorizedProjects: ["fs:/work/b:1:2"],
    trustEpochsByRoot: throwingEpochs,
  });
  assert.equal(proj.heldCount, 1);
  assert.deepEqual(proj.authorizedTrustEpochs, {});
});

test("Neon-51R #1: colliding multi-project protectedSurface rule IDs stay established per project (never dropped)", () => {
  const trust = createWorkspaceTrustStore();
  trust.grant({ projectRootCanonical: rootA, acceptingDecisionId: "dec-a" });
  trust.grant({ projectRootCanonical: rootB, acceptingDecisionId: "dec-b" });
  const keyA = canonicalProjectRootKey(rootA);
  const keyB = canonicalProjectRootKey(rootB);

  const blobA = JSON.stringify({
    schemaVersion: 1,
    overlayId: "ov-a",
    overlayVersion: "1",
    protectedSurfaces: [{ id: "security-files", matchers: ["src/auth/**"], boundaries: ["B07"], independentJudges: 1 }],
  });
  const blobB = JSON.stringify({
    schemaVersion: 1,
    overlayId: "ov-b",
    overlayVersion: "1",
    protectedSurfaces: [{ id: "security-files", matchers: ["src/pay/**"], boundaries: ["B10"], independentJudges: 2 }],
  });
  const store = makeAcceptedStore({
    [keyA]: { overlayId: "ov-a", overlayVersion: "1", overlayDigest: sha256(blobA), acceptedBaseCommitOrTree: "ca", acceptingDecisionId: "da", blobText: blobA },
    [keyB]: { overlayId: "ov-b", overlayVersion: "1", overlayDigest: sha256(blobB), acceptedBaseCommitOrTree: "cb", acceptingDecisionId: "db", blobText: blobB },
  });
  const joint = resolvePolicySnapshot({
    targets: [{ projectRootCanonical: rootA }, { projectRootCanonical: rootB }],
    workspaceTrustStore: trust,
    acceptedBaseStore: store,
  });

  // Match Project A only.
  const onlyA = inspectCandidateWithPolicy({
    candidate: { digest: "cand-a-only", changedPaths: ["src/auth/key.js"], consequence: "high" },
    policySnapshot: joint,
  });
  const overlayA = toObligationOverlay(joint, {
    matchedRuleIds: onlyA.matchedLocalRules.map(item => (item.projectRootKey ? `${item.projectRootKey}:${item.ruleId}` : item.ruleId)),
  });
  const ruleA = overlayA.rules.find(r => r.id === `${keyA}:security-files`);
  const ruleB = overlayA.rules.find(r => r.id === `${keyB}:security-files`);
  assert.equal(ruleA.match, "established");
  assert.equal(ruleB.match, "none_observed");

  // Raw matchedLocalRules objects also match cleanly without dropping colliding IDs.
  const overlayObj = toObligationOverlay(joint, { matchedRuleIds: onlyA.matchedLocalRules });
  assert.equal(overlayObj.rules.find(r => r.id === `${keyA}:security-files`).match, "established");
  assert.equal(overlayObj.rules.find(r => r.id === `${keyB}:security-files`).match, "none_observed");

  // Match both projects -> both stay established.
  const both = inspectCandidateWithPolicy({
    candidate: { digest: "cand-both", changedPaths: ["src/auth/key.js", "src/pay/card.js"], consequence: "high" },
    policySnapshot: joint,
  });
  const overlayBoth = toObligationOverlay(joint, { matchedRuleIds: both.matchedLocalRules });
  assert.equal(overlayBoth.rules.find(r => r.id === `${keyA}:security-files`).match, "established");
  assert.equal(overlayBoth.rules.find(r => r.id === `${keyB}:security-files`).match, "established");

  // Unqualified colliding ID must not misattribute a match to either project.
  const overlayUnqual = toObligationOverlay(joint, { matchedRuleIds: ["security-files"] });
  assert.equal(overlayUnqual.rules.find(r => r.id === `${keyA}:security-files`).match, "none_observed");
  assert.equal(overlayUnqual.rules.find(r => r.id === `${keyB}:security-files`).match, "none_observed");

  // deriveDuties sees Project A's P06.a duty as due (not dropped).
  const derived = deriveDuties({
    contract: loadContract(),
    facts: {
      trusted: {
        overlays: overlayA,
        policy: { version: joint.basePolicy.digest, acceptedVersion: overlayA.version },
        operation: { id: "op-coll", destination: "dest", effects: [] },
      },
      declared: {},
    },
    boundary: "B07",
  });
  assert.ok((derived.duties ?? []).some(d => d.dutyId === `P06.a/${keyA}:security-files` && d.status === "due"));

  // Confirm host-council-integration.mjs emits qualified keys into toObligationOverlay.
  const intSrc = readFileSync(new URL("./host-council-integration.mjs", import.meta.url), "utf8");
  assert.match(intSrc, /matchedLocalRules\.map\(item => \(item\.projectRootKey \? `\$\{item\.projectRootKey\}:\$\{item\.ruleId\}` : item\.ruleId\)\)/);
});

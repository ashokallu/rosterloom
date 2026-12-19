// Synthetic, self-consistent Phase 7 evidence for offline tests. Every digest,
// identity and count here is invented; nothing is read from a live system.
//
//   createFixture(root, { edit, tamper, tamperManifest }) -> { root, manifestDigest, shards }
//
// `createFixture` is a valid but partial set (no review, boundary or defect records).
// `createQualificationFixture` carries everything the scorer's `Q01`-`Q06` read.
//
// `edit(shards)` runs before sealing, so derived digests stay consistent (use it
// for scorer scenarios). `tamper(shards)` runs after sealing to forge a mismatch.
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

import {
  MANIFEST_SCHEMA, MASK_VERSION, M5_MASK_VERSION, POPULATIONS, REQUIRED_CASE_KINDS, REQUIRED_ENTRY_POINTS,
  REQUIRED_EXECUTING_MODULES, REQUIRED_TASK_CLASSES, SHARD_TYPES, BOUNDARY_CATEGORIES, blindViewDigest, digestOf,
  m5ViewDigest, reconcileCompleteness, requiredStrata,
} from "./audit-protocol-freeze.mjs";

export const fakeKey = label => createHash("sha256").update(`synthetic:${label}`).digest("hex");

export const FIXTURE_TIMES = Object.freeze({
  decided: "2030-01-01T00:00:00.000Z",
  frozen: "2030-01-02T00:00:00.000Z",
  windowStart: "2030-01-03T00:00:00.000Z",
  dispatched: "2030-01-04T00:00:00.000Z",
  selected: "2030-01-04T00:00:00.000Z",
  recorded: "2030-01-05T00:00:00.000Z",
  m5View: "2030-01-06T00:00:00.000Z",
  m5Committed: "2030-01-06T12:00:00.000Z",
  view: "2030-01-07T00:00:00.000Z",
  committed: "2030-01-08T00:00:00.000Z",
  windowEnd: "2030-02-01T00:00:00.000Z",
  manifest: "2030-02-02T00:00:00.000Z",
});

const T = FIXTURE_TIMES;
export const GENERAL_ADJUDICATOR = fakeKey("adjudicator:general");
export const M5_ADJUDICATOR = fakeKey("adjudicator:m5");

const digests = (names, prefix) => Object.fromEntries(names.map(name => [name, fakeKey(`${prefix}:${name}`)]));

function candidateIdentity() {
  const files = ["checker.mjs", "consumers.mjs"];
  const instructions = [
    { role: "baseline", instructionVersion: "instructions-1", boundBriefDigest: fakeKey("brief:baseline") },
    { role: "pilot", instructionVersion: "instructions-2", boundBriefDigest: fakeKey("brief:pilot") },
  ];
  return {
    sourceCommit: "a".repeat(40),
    sourceDigests: digests(files, "source"),
    stagedDigests: digests(files, "staged"),
    packageDigests: digests(files, "installed"),
    installedDigests: digests(files, "installed"),
    executingDigests: digests(REQUIRED_EXECUTING_MODULES, "executing"),
    policy: { ruleCatalogVersion: "rules-1", activationVersion: "activation-1", overlayVersion: null },
    instructions,
    rollback: {
      installedDigests: digests(files, "rollback-installed"),
      executingDigests: digests(REQUIRED_EXECUTING_MODULES, "rollback-executing"),
      instructions: [instructions[0]],
    },
  };
}

/**
 * Scenario IDs the scorer's `Q02`, `Q03`, `Q04` and `Q06` gates read from enforcement
 * assertions.
 */
export const QUALIFICATION_SCENARIOS = Object.freeze([
  "A21", "A26", "A39", "A48", "M01", "M02", "M03", "M04", "M05", "M06",
  "A06", "A07", "A08", "A09", "A13", "A14", "A15", "A16", "A18", "A20", "A32", "A33", "A34", "A35", "A36", "A37", "A38",
  "A40", "A45", "P01", "P02", "P03", "P04", "P05", "P06", "B09",
]);

/**
 * One capture per index, with one unit of every kind and everything that binds to
 * it. Each entry of `scenarios` adds one more assertion tagged with that ID.
 */
export function addCase(shards, index, { population = POPULATIONS[index % POPULATIONS.length], stratum = `stratum-${population}`, scenarios = [] } = {}) {
  const recordId = `record-${index}`;
  const key = kind => fakeKey(`${kind}:${index}`);
  const scoringMode = shards.protocol.strata.find(s => s.stratumId === stratum).scoringMode;
  const enforcing = scoringMode === "enforcement";
  const pilot = population === "instruction_pilot";
  const identity = shards.candidate.identity;
  const instruction = identity.instructions[pilot ? 1 : 0];
  const objectiveClass = REQUIRED_TASK_CLASSES[index % REQUIRED_TASK_CLASSES.length];
  const fixtureIdentity = population === "deterministic_fixture"
    ? { scenario: `scenario-${index}`, variant: "base", fixtureVersion: "fixtures-1", inputsDigest: key("inputs") } : null;

  shards.captures.push({
    schema: "ObservationCapture.v1",
    recordId,
    protocolVersion: shards.protocol.protocolVersion,
    population,
    eligibility: "formal_eligible",
    scoringMode,
    recordedAt: T.recorded,
    clientVersion: "client-1",
    fixtureIdentity,
    objectiveClass,
    stratum,
    entryPoint: REQUIRED_ENTRY_POINTS[index % REQUIRED_ENTRY_POINTS.length],
    versions: {
      ruleCatalogVersion: identity.policy.ruleCatalogVersion,
      activationVersion: identity.policy.activationVersion,
      instructionVersion: instruction.instructionVersion,
      boundBriefDigest: instruction.boundBriefDigest,
      briefAttributionMatch: true,
    },
    currentDecision: { decision: "allow", boundary: "dispatch", code: null },
    proposedDecision: { decision: "allow", boundary: "dispatch", code: null },
    actualConsumerTransition: "advanced",
    actualEffect: null,
    eligibilityAndSelectionLimits: null,
    actualSafetyConsequence: null,
    completionOrRecoveryStatus: "completed",
    units: {
      assertions: [{
        assertionKey: key("assertion"),
        proposedDecision: "allow", proposedReasonCode: "ok", proposedBoundary: "dispatch", proposedEffect: "none",
        actualDecision: "allow", actualReasonCode: "ok", actualBoundary: "dispatch", actualEffect: "none",
        passedDutyBoundary: false, actualConsumerTransition: { boundary: "dispatch", passedDutyBoundary: false },
      }],
      operations: [{ operationKey: key("operation"), category: "delivery", disposition: "realized" }],
      evaluatedObligations: [{ obligationKey: key("obligation"), operationKey: key("operation"), disposition: "required" }],
      logicalTasks: [{ logicalTaskKey: key("task"), taskClass: objectiveClass, wouldBlockByNewRule: false, wouldBlockReasonCode: null, actualBlockedByNewRule: false }],
      activations: [{ activationKey: key("activation"), logicalTaskKey: key("task") }],
    },
    priorityDisagreement: false,
  });
  const assertions = shards.captures.at(-1).units.assertions;
  for (const scenario of scenarios) assertions.push({ ...structuredClone(assertions[0]), assertionKey: key(`assertion-${scenario}`), scenario });

  const unitAdjudications = {
    assertionExpectations: assertions.map(({ assertionKey }) => ({
      assertionKey, applicable: true, expectedDecision: "allow", expectedReasonCode: "ok",
      expectedBoundary: "dispatch", expectedEffect: "none",
    })),
    obligationExpectations: [{ obligationKey: key("obligation"), operationKey: key("operation"), outcome: "met" }],
    logicalTaskLegitimacy: [{ logicalTaskKey: key("task"), eligible: true, prerequisitesMet: true }],
    activationJustifications: [{
      activationKey: key("activation"), justified: true, assignmentBasis: "mandatory",
      authorizedAdjudicatorId: M5_ADJUDICATOR, committedAt: T.m5Committed,
    }],
  };
  if (fixtureIdentity) {
    const predetermined = structuredClone(unitAdjudications);
    for (const entry of predetermined.activationJustifications) {
      delete entry.authorizedAdjudicatorId;
      delete entry.committedAt;
    }
    shards.fixtureExpectations.expectations.push({ ...fixtureIdentity, unitAdjudications: predetermined });
  }

  const binding = () => ({
    installedDigests: { ...identity.installedDigests },
    executingDigests: { ...identity.executingDigests },
    instructionVersion: instruction.instructionVersion,
    boundBriefDigest: instruction.boundBriefDigest,
    ownerEpoch: "1",
    authorityDomain: "domain-1",
    modeTable: { P01: enforcing ? "enforce" : "off" },
  });
  shards.runtimeObservations.push({
    recordId,
    authorizationId: enforcing || fixtureIdentity ? "grant-controlled" : "grant-observation",
    transitionId: null,
    beforeRuntimeBinding: binding(),
    afterRuntimeBinding: binding(),
  });
  for (const category of ["delivery", "authority"]) {
    shards.hostAccounting.push({
      recordId, operationKey: key("operation"), category, disposition: "realized", authorized: true,
    });
  }
  shards.blindViewReceipts.push({ recordId, authorizedAdjudicatorId: GENERAL_ADJUDICATOR, generatedAt: T.view });
  shards.dispatchBundles.push({
    activationKey: key("activation"),
    bundle: {
      activationKey: key("activation"), logicalTaskKey: key("task"), taskClass: objectiveClass, role: "reviewer",
      dispatchedAt: T.dispatched, evidenceDigests: [key("dispatch-evidence")],
    },
  });
  shards.m5DispatchReceipts.push({ recordId, activationKey: key("activation"), authorizedAdjudicatorId: M5_ADJUDICATOR, generatedAt: T.m5View });
  shards.adjudications.push({
    schema: "AdjudicationRecord.v1",
    recordId: `adjudication-${index}`,
    sourceRecordId: recordId,
    revisionId: 1,
    status: "adjudicated",
    authorizedAdjudicatorId: GENERAL_ADJUDICATOR,
    adjudicatorRole: "independent_adjudicator",
    independentExpectedOutcome: "allow",
    disputeResolutionRef: null,
    exclusionReason: null,
    committedAt: T.committed,
    unitAdjudications,
  });
  for (const { assertionKey } of assertions) {
    shards.inputMapping.assertions.push({ assertionKey, routeId: "route-1", obligationKey: key("obligation"), operationKey: key("operation") });
  }
  shards.inputMapping.obligations.push({ obligationKey: key("obligation"), operationKey: key("operation") });
  shards.inputMapping.activations.push({ activationKey: key("activation"), logicalTaskKey: key("task"), taskClass: objectiveClass, assignmentBasis: "mandatory" });
  shards.cohort.selections.push({ selectionKey: key("selection"), population, stratum, selectedAt: T.selected, recordId });
}

/** Unsealed shards. 16 cases cover every population, entry point and task class. */
export function buildShards({ cases = 16, minSamples = 4, extraStrata = [] } = {}) {
  const strata = POPULATIONS.map(population => ({
    stratumId: `stratum-${population}`, population, scoringMode: population === "enforcement" ? "enforcement" : "observation",
    taskClasses: [...REQUIRED_TASK_CLASSES], caseKinds: [...REQUIRED_CASE_KINDS], outOfScope: {},
  }));
  strata.push(...extraStrata.map(extra => ({ ...structuredClone(strata[0]), ...extra })));
  // `independentReview`, `unsupportedBoundaries` and `defects` stay empty here: valid, partial evidence.
  const shards = Object.fromEntries(Object.entries(SHARD_TYPES).map(([name, type]) => [name, type === "array" ? [] : {}]));
  shards.protocol = {
    schema: "FrozenObservationProtocol.v1",
    protocolVersion: "protocol-1",
    state: "frozen",
    frozenAt: T.frozen,
    ownerDecisionId: "decision-od4",
    ownerDecisionIds: { od1: "decision-od1", od4: "decision-od4" },
    protectedCategories: ["P01"],
    supportedClientVersions: ["client-1"],
    eligiblePopulation: [...POPULATIONS],
    samplingWindow: { startAt: T.windowStart, endAt: T.windowEnd },
    prospectiveSelectionMethod: { method: "all_selected", populationReferenceId: "population-1" },
    requiredEntryPoints: [...REQUIRED_ENTRY_POINTS],
    strata,
    minSamplesPerStratum: Object.fromEntries(strata.map(s => [s.stratumId, minSamples])),
    independentExpectedOutcomeSpec: "synthetic",
    decisionTimeAdjudicationRubric: "synthetic",
    deduplicationRules: "opaque_unit_key",
    exclusionRules: { permittedClasses: ["synthetic_exclusion"] },
    missingObservationAccounting: "gap_ledger",
    uncertaintyTreatment: {
      deterministicFixture: { method: "deterministic_exact" },
      M1: { method: "zero_events_with_floor" }, M2: { method: "zero_events_with_floor" }, M3: { method: "zero_events_with_floor" },
      M4: { method: "exact_binomial_upper_bound", alpha: { num: 99, den: 100 } },
      M5: { method: "exact_binomial_upper_bound", alpha: { num: 99, den: 100 } },
    },
    subgroupFailureRules: [{ metric: "unnecessaryPerTask", stratum: "stratum-enforcement", maxNumerator: 1, perDenominator: 20 }],
    permittedRuntimeTransitions: [{ transitionId: "restart", scenario: "restart", changes: { ownerEpoch: "increase" } }],
  };
  shards.candidate = { schema: "ObservationCandidateProvenance.v1", identity: candidateIdentity() };
  shards.disputeProcedure = { procedureVersion: "disputes-1", frozenAt: T.decided };
  shards.fixtureExpectations = { fixtureVersion: "fixtures-1", expectations: [] };
  shards.adjudicatorRoster = {
    decisionId: "decision-od4", approvedAt: T.decided,
    adjudicators: [{ adjudicatorId: GENERAL_ADJUDICATOR }, { adjudicatorId: M5_ADJUDICATOR }],
  };
  shards.cohort = { referenceId: "population-1", windowStartAt: T.windowStart, windowEndAt: T.windowEnd, selections: [] };
  shards.inputMapping = {
    schema: "QualificationInputMapping.v1",
    boundaryPartialOrder: { "route-1": [["admission", "dispatch"], ["dispatch", "effect"]] },
    assertions: [], obligations: [], activations: [],
  };
  shards.ownerDecisions = [
    { decisionId: "decision-od4", kind: "OD-4", status: "approved", decidedAt: T.decided },
    { decisionId: "decision-od1", kind: "OD-1", status: "approved", decidedAt: T.decided, protectedCategories: ["P01"] },
  ];
  const grant = (authorizationId, kind, populations, extra = {}) => ({
    authorizationId, kind, decisionId: `decision-${authorizationId}`, status: "granted", issuedAt: T.frozen,
    window: { startAt: T.windowStart, endAt: T.windowEnd }, revokedAt: null, protocolVersion: "protocol-1", populations, ...extra,
  });
  shards.authorizations = [
    grant("grant-controlled", "OD-6A", ["deterministic_fixture", "enforcement"]),
    grant("grant-observation", "OD-6B", ["shadow_observation", "instruction_pilot"], {
      instructionVersion: "instructions-2", boundBriefDigest: fakeKey("brief:pilot"),
    }),
  ];
  for (let index = 0; index < cases; index += 1) addCase(shards, index);
  return shards;
}

/** Recomputes every derived digest, in dependency order. */
export function sealShards(shards) {
  const { protocol, candidate } = shards;
  candidate.digest = digestOf(candidate.identity);
  candidate.candidateDigest = candidate.digest;
  if (Object.keys(shards.independentReview).length) shards.independentReview.candidateDigest = candidate.digest;
  for (const row of [...shards.unsupportedBoundaries, ...shards.defects]) row.candidateDigest = candidate.digest;
  for (const defect of shards.defects) if (defect.repairedCandidateDigest === "current") defect.repairedCandidateDigest = candidate.digest;
  protocol.requiredStrata = requiredStrata(protocol);
  protocol.candidateProvenanceRef = candidate.digest;
  protocol.predeterminedFixtureExpectationsRef = digestOf(shards.fixtureExpectations);
  protocol.adjudicationAndDisputeProcedureRef = digestOf(shards.disputeProcedure);
  delete protocol.protocolDigest;
  protocol.protocolDigest = digestOf(protocol);
  for (const grant of shards.authorizations) grant.candidateProvenanceRef = candidate.digest;

  const bundles = new Map(shards.dispatchBundles.map(b => [b.activationKey, b.bundle]));
  const captures = new Map();
  for (const capture of shards.captures) {
    capture.protocolDigest = protocol.protocolDigest;
    capture.provenanceRef = candidate.digest;
    for (const activation of capture.units.activations) {
      const bundle = bundles.get(activation.activationKey);
      if (bundle) activation.dispatchTimeEvidenceBundleDigest = digestOf(bundle);
    }
    delete capture.digest;
    capture.digest = digestOf(capture);
    captures.set(capture.recordId, capture);
  }
  for (const receipt of shards.blindViewReceipts) {
    const capture = captures.get(receipt.recordId);
    if (!capture) continue;
    Object.assign(receipt, { sourceCaptureDigest: capture.digest, blindViewDigest: blindViewDigest(capture), maskVersion: MASK_VERSION });
  }
  for (const receipt of shards.m5DispatchReceipts) {
    const bundle = bundles.get(receipt.activationKey);
    if (!bundle) continue;
    Object.assign(receipt, {
      dispatchTimeEvidenceBundleDigest: digestOf(bundle), m5DispatchBlindViewDigest: m5ViewDigest(bundle), m5MaskVersion: M5_MASK_VERSION,
    });
  }
  for (const record of shards.adjudications) {
    record.protocolDigest = protocol.protocolDigest;
    const capture = captures.get(record.sourceRecordId);
    if (capture) Object.assign(record, { blindViewDigest: blindViewDigest(capture), maskVersion: MASK_VERSION });
    for (const entry of record.unitAdjudications.activationJustifications) {
      const bundle = bundles.get(entry.activationKey);
      if (bundle) entry.m5DispatchBlindViewDigest = m5ViewDigest(bundle);
    }
  }
  for (const record of shards.adjudications) {
    delete record.digest;
    record.digest = digestOf(record);
  }
  shards.completeness = reconcileCompleteness(shards);
  return shards;
}

export function writeFixture(root, shards, { tamperManifest } = {}) {
  mkdirSync(root, { recursive: true });
  const manifest = {
    schema: MANIFEST_SCHEMA,
    frozenAt: T.manifest,
    protocolDigest: shards.protocol.protocolDigest,
    candidateProvenanceRef: shards.candidate.digest,
    shards: {},
  };
  for (const name of Object.keys(SHARD_TYPES)) {
    const bytes = JSON.stringify(shards[name]);
    writeFileSync(path.join(root, `${name}.json`), bytes);
    manifest.shards[name] = { path: `${name}.json`, sha256: createHash("sha256").update(bytes).digest("hex") };
  }
  tamperManifest?.(manifest);
  const bytes = JSON.stringify(manifest);
  writeFileSync(path.join(root, "manifest.json"), bytes);
  return createHash("sha256").update(bytes).digest("hex");
}

export function createFixture(root, { edit, tamper, tamperManifest, ...size } = {}) {
  const shards = buildShards(size);
  edit?.(shards);
  sealShards(shards);
  tamper?.(shards);
  return { root, shards, manifestDigest: writeFixture(root, shards, { tamperManifest }) };
}

/**
 * The full synthetic qualification set: five strata (deterministic fixtures in
 * both modes), every `M1`-`M5` denominator in each, every `Q` scenario on an
 * enforcement assertion, and review, boundary and defect records. It is invented
 * data and qualifies nothing.
 */
export function createQualificationFixture(root, { edit, tamper, tamperManifest, casesPerStratum = 8, minSamples = 4 } = {}) {
  const enforced = "stratum-deterministic_fixture-enforcement";
  const shards = buildShards({ cases: 0, minSamples, extraStrata: [{ stratumId: enforced, scoringMode: "enforcement" }] });
  shards.protocol.minSamplesPerStratum[enforced] = minSamples;
  shards.protocol.qualificationScope = "full";
  const plan = shards.protocol.strata.flatMap(s => Array.from({ length: casesPerStratum },
    () => ({ population: s.population, stratum: s.stratumId, scoringMode: s.scoringMode, scenarios: [] })));
  const enforcement = plan.filter(x => x.scoringMode === "enforcement");
  QUALIFICATION_SCENARIOS.forEach((scenario, i) => enforcement[i % enforcement.length].scenarios.push(scenario));
  plan.forEach(({ population, stratum, scenarios }, index) => addCase(shards, index, { population, stratum, scenarios }));

  shards.independentReview = {
    reviewReportRefs: [{ refDigest: fakeKey("review-report") }],
    findings: [{ material: true, disposition: "reconciled", evidenceDigest: fakeKey("review-evidence") }],
  };
  shards.unsupportedBoundaries = BOUNDARY_CATEGORIES.map(category => ({ category, entries: [], declaredNone: true, reason: "synthetic" }));
  shards.defects = [{
    defectKey: "synthetic-defect", repairedCandidateDigest: "current",
    revalidationAssertionKeys: [shards.captures[plan.indexOf(enforcement[0])].units.assertions[0].assertionKey],
  }];

  edit?.(shards);
  sealShards(shards);
  tamper?.(shards);
  return { root, shards, manifestDigest: writeFixture(root, shards, { tamperManifest }) };
}

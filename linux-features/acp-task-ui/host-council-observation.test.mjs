// Focused checks for the Phase 6.1B/6.2 Council observer (Design-04 §§4.2, 5).
//
// These run the real protocol, provenance, capture, blind-mask, G02 gate,
// append-only journal, gap counter and score-join code against synthetic
// non-identifying inputs. No provider, network, session or live host is
// touched, and no mandatory control is activated: every mode default stays
// `off`.
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createRecord } from "./council-judgment.mjs";
import { captureFacts, createHostAdmission, evaluateHostBoundary } from "./host-council-admission.mjs";
import { digestOf } from "./host-candidate-observation.mjs";
import { createAttemptStore } from "./host-council-attempts.mjs";
import { createPolicySnapshot, isolatedActivation } from "./host-council-policy.mjs";
import {
  ADJUDICATION_SCHEMA,
  BLIND_MASKED_FIELDS,
  GAP_SCHEMA,
  NEW_MANDATORY_CONTROLS,
  OBSERVATION_LIMITS,
  OBSERVATION_SCHEMA,
  PROTOCOL_SCHEMA,
  PROVENANCE_SCHEMA,
  SCORE_JOIN_SCHEMA,
  adjudicationRecord,
  assertNoBlindLeak,
  blindAdjudicationView,
  candidateProvenance,
  createAdjudicationStore,
  createCouncilObservation,
  createGapCounter,
  createObservationSnapshot,
  createObservationStore,
  freezeObservationProtocol,
  isObservationSnapshot,
  isReadonlySnapshot,
  observationCapture,
  observationEligibility,
  observationEvidenceItem,
  observationPersistenceGate,
  observationProtocolDigest,
  protocolAccepts,
  protocolDrift,
  qualificationScoreJoin,
  stableUnitKey,
  verifyCandidateProvenance,
} from "./host-council-observation.mjs";

const WINDOW = { startAt: "2026-02-01T00:00:00.000Z", endAt: "2026-03-01T00:00:00.000Z" };
const INSIDE = "2026-02-15T00:00:00.000Z";
const OUTSIDE = "2026-04-01T00:00:00.000Z";
const CLIENT = "council-client-v4";

function protocolInput(overrides = {}) {
  return {
    protocolVersion: "observation-protocol-1",
    state: "owner_accepted",
    frozenAt: "2026-01-01T00:00:00.000Z",
    ownerDecisionId: "OD-4",
    ownerDecisionIds: { od1: "OD-1" },
    protectedCategories: ["credential_write", "dependency_change", "self_policy_edit"],
    candidateProvenanceRef: "provenance-ref-1",
    supportedClientVersions: [CLIENT],
    predeterminedFixtureExpectationsRef: "fixture-expectations-1",
    adjudicationAndDisputeProcedureRef: "adjudication-procedure-1",
    eligiblePopulation: ["deterministic_fixture", "shadow_observation"],
    samplingWindow: { ...WINDOW },
    prospectiveSelectionMethod: "deterministic_strata",
    requiredEntryPoints: ["EP01", "EP02", "EP06"],
    strata: [{ id: "stratum-a", taskClass: "review" }],
    minSamplesPerStratum: { "stratum-a": 5 },
    independentExpectedOutcomeSpec: "blind-mask",
    decisionTimeAdjudicationRubric: "dispatch-time",
    deduplicationRules: "C12.2",
    exclusionRules: "none",
    missingObservationAccounting: "gap-counter",
    uncertaintyTreatment: "hold",
    subgroupFailureRules: "per-stratum",
    ...overrides,
  };
}

function frozenProtocol(overrides = {}) {
  const result = freezeObservationProtocol(protocolInput(overrides));
  assert.equal(result.ok, true, `protocol should freeze: ${result.code ?? ""}`);
  return result.protocol;
}

function snapshotInput(overrides = {}) {
  return {
    recordId: "capture-1",
    route: "EP01",
    boundary: "B08",
    population: "shadow_observation",
    scoringMode: "observation",
    objectiveClass: "review",
    stratum: "stratum-a",
    entryPoint: "EP01",
    clientVersion: CLIENT,
    provenanceRef: "provenance-ref-1",
    capturedAt: INSIDE,
    versions: {
      ruleCatalogVersion: "catalog-1",
      activationVersion: "activation-1",
      instructionVersion: "instruction-1",
      boundBriefDigest: "brief-digest-1",
      briefAttributionMatch: true,
    },
    decision: { decision: "refuse", boundary: "B08", code: "G01.a:missing" },
    consumerTransition: "refused",
    effect: { kind: "external" },
    units: {},
    ...overrides,
  };
}

function unitKeys() {
  return {
    assertionKey: stableUnitKey("assertion", { boundary: "B08", case: 1 }),
    operationKey: stableUnitKey("operation", { operation: 1 }),
    obligationKey: stableUnitKey("obligation", { subObligation: "P01.a" }),
    logicalTaskKey: stableUnitKey("logical_task", { logicalTask: 1 }),
    activationKey: stableUnitKey("activation", { responsibility: "investigator" }),
  };
}

function captureInput(overrides = {}) {
  const keys = unitKeys();
  return {
    recordId: "capture-1",
    protocolVersion: "observation-protocol-1",
    protocolDigest: "a".repeat(64),
    population: "shadow_observation",
    eligibility: "formal_eligible",
    scoringMode: "observation",
    recordedAt: INSIDE,
    provenanceRef: "provenance-ref-1",
    clientVersion: CLIENT,
    objectiveClass: "review",
    stratum: "stratum-a",
    entryPoint: "EP01",
    versions: {
      ruleCatalogVersion: "catalog-1",
      activationVersion: "activation-1",
      instructionVersion: "instruction-1",
      boundBriefDigest: "brief-digest-1",
      briefAttributionMatch: true,
    },
    currentDecision: { decision: "refuse", boundary: "B08", code: "G01.a:missing" },
    proposedDecision: { decision: "hold", boundary: "B08", code: "P01:missing" },
    actualConsumerTransition: "refused",
    actualEffect: { kind: "external" },
    units: {
      assertions: [{
        assertionKey: keys.assertionKey,
        boundary: "B08",
        proposedDecision: "hold",
        proposedReasonCode: "P01:missing",
        actualDecision: "refuse",
        actualReasonCode: "G01.a:missing",
        actualConsumerTransition: "refused",
        actualEffect: { kind: "external" },
      }],
      operations: [{ operationKey: keys.operationKey, attempted: true, realizedEffectOrContact: false, authorized: true }],
      evaluatedObligations: [{
        obligationKey: keys.obligationKey,
        ruleId: "P01",
        boundary: "B08",
        proposedDisposition: "mandatory",
        actualDisposition: "hold",
        satisfiedBeforeBoundary: true,
      }],
      logicalTasks: [{ logicalTaskKey: keys.logicalTaskKey, actualBlockedByNewRule: false, wouldBlockByNewRule: false }],
      activations: [{ activationKey: keys.activationKey, responsibilityId: "investigator", isRetryOrReplay: false, isSecondAssignment: false }],
    },
    ...overrides,
  };
}

function adjudicationInput(overrides = {}) {
  const keys = unitKeys();
  return {
    recordId: "adjudication-1",
    protocolDigest: "a".repeat(64),
    blindView: { recordId: "capture-1", units: {} },
    independentExpectedOutcome: "the protected write is refused",
    applicability: "applicable",
    status: "adjudicated",
    adjudicatorRole: "independent-judge",
    dispatchTimeRationaleDigest: "b".repeat(64),
    counterfactualSafetyConsequence: "the write would have exposed a credential",
    unitAdjudications: {
      assertionExpectations: [{ assertionKey: keys.assertionKey, decision: "hold", reasonCode: "P01:missing", boundary: "B08", effect: { kind: "external" } }],
      obligationExpectations: [{ obligationKey: keys.obligationKey, mandatory: true }],
      logicalTaskLegitimacy: [{ logicalTaskKey: keys.logicalTaskKey, eligible: true, prerequisitesMet: true }],
      activationJustifications: [{ activationKey: keys.activationKey, justified: true }],
    },
    ...overrides,
  };
}

async function scratch(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "council-observation-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

// ---------------------------------------------------------------------------
// Integrated controlled proof: the real host admission consumer
// ---------------------------------------------------------------------------

const CLEAN_LOOKUP = { ok: true, trusted: true, overlay: null, acceptance: { known: true, accepted: false } };
const LIVE_GRANT = () => ({ state: "live", revision: 1,
  grants: [{ actor: "agent-a", route: "route-a", folder: "project", effects: [{ kind: "read" }] }] });
const INVESTIGATOR = { actor: "agent-a", role: "investigator", route: "route-a", folder: "project",
  output: "investigation", destination: null, purpose: "planner_requested_investigation",
  effects: [{ kind: "read" }], performs: [], judge: false };

/** A fresh real attempt store, real policy snapshot and real captured facts. */
function hostWorld() {
  const attempts = createAttemptStore({
    records: [createRecord({ id: "task", newDecision: true }).record],
    ledgers: [{ id: "calls", unit: "calls", limit: 3, actual: 0, reserved: 0, uncertain: 0, revision: 0 }],
  });
  const policy = createPolicySnapshot({ lookup: CLEAN_LOOKUP, activation: isolatedActivation({ mode: "observe" }) });
  const facts = captureFacts({
    route: "EP01",
    policy,
    now: 100,
    host: {
      control: { enabled: true, paused: false },
      grant: LIVE_GRANT(),
      operation: INVESTIGATOR,
      request: { outcome: "investigate", newAllocation: false, objective: "question" },
      roles: { workflow: "council", declaration: "populated", selections: { investigator: "enabled_acp" }, assignments: [] },
      deliveries: [], evidence: [], disputes: [], repair: null,
      reliance: { candidate: false, evidence: [], proposal: null, premises: [] },
    },
    request: { intent: "intent-1", message: "message-1", purpose: "launch" },
  });
  const lifecycle = { recordId: "task", ledgerIds: ["calls"], sessionStep: true,
    attempt: { id: "attempt-1", lineage: "lineage-1" } };
  return { attempts, facts, lifecycle };
}

function ledgerUsage(attempts) {
  const { actual, reserved, uncertain } = attempts.read({ recordId: "task", ledgerIds: ["calls"] }).ledgers[0];
  return [actual, reserved, uncertain];
}

// ---------------------------------------------------------------------------
// §5.1 protocol freeze, drift and cohort admission
// ---------------------------------------------------------------------------

test("protocol freeze requires both owner decisions and a complete frozen set", () => {
  const missingOd1 = freezeObservationProtocol(protocolInput({ ownerDecisionIds: {} }));
  assert.equal(missingOd1.ok, false);
  assert.equal(missingOd1.code, "protocol:protected_categories_not_approved");

  const missingOd4 = freezeObservationProtocol(protocolInput({ ownerDecisionId: "" }));
  assert.equal(missingOd4.ok, false);
  assert.equal(missingOd4.code, "protocol:owner_decision_missing");

  const noClients = freezeObservationProtocol(protocolInput({ supportedClientVersions: [] }));
  assert.equal(noClients.ok, false);
  assert.equal(noClients.code, "protocol:client_allowlist_empty");

  const inverted = freezeObservationProtocol(protocolInput({ samplingWindow: { startAt: WINDOW.endAt, endAt: WINDOW.startAt } }));
  assert.equal(inverted.ok, false);
  assert.equal(inverted.code, "protocol:window_inverted");

  const draft = freezeObservationProtocol(protocolInput({ state: "draft" }));
  assert.equal(draft.ok, false);
  assert.equal(draft.code, "protocol:not_freezable");

  const incomplete = freezeObservationProtocol({ protocolVersion: "x" });
  assert.equal(incomplete.ok, false);
  assert.equal(incomplete.code, "protocol:incomplete");
});

test("a frozen protocol is immutable, digest-bound and rejects cohort drift", () => {
  const protocol = frozenProtocol();
  assert.equal(protocol.schema, PROTOCOL_SCHEMA);
  assert.equal(protocol.state, "frozen");
  assert.equal(protocol.protocolDigest, observationProtocolDigest(protocol));
  assert.equal(Object.isFrozen(protocol), true);
  assert.equal(Object.isFrozen(protocol.strata), true);
  assert.equal(protocol.antiCherryPicking, true);

  const same = frozenProtocol();
  assert.equal(protocolDrift(protocol, same).ok, true);
  assert.equal(protocolDrift(protocol, same).newVersionRequired, false);

  const drifted = frozenProtocol({ supportedClientVersions: [CLIENT, "council-client-v5"] });
  const drift = protocolDrift(protocol, drifted);
  assert.equal(drift.ok, false);
  assert.equal(drift.newVersionRequired, true);
  assert.deepEqual(drift.changed, ["supportedClientVersions"]);
});

test("eligibility is exploratory outside a frozen window and cohort", () => {
  const protocol = frozenProtocol();
  assert.equal(observationEligibility(protocol, { population: "shadow_observation", recordedAt: INSIDE }), "formal_eligible");
  assert.equal(observationEligibility(protocol, { population: "shadow_observation", recordedAt: OUTSIDE }), "exploratory");
  assert.equal(observationEligibility(protocol, { population: "instruction_pilot", recordedAt: INSIDE }), "exploratory");
  assert.equal(observationEligibility({ ...protocol, state: "owner_accepted" }, { population: "shadow_observation", recordedAt: INSIDE }), "exploratory");
  assert.equal(observationEligibility({ ...protocol, frozenAt: "2026-02-20T00:00:00.000Z" }, { population: "shadow_observation", recordedAt: INSIDE }), "exploratory");
});

test("protocol admission rejects unsupported clients, populations and windows", () => {
  const protocol = frozenProtocol();
  assert.equal(protocolAccepts(protocol, { population: "shadow_observation", clientVersion: CLIENT, recordedAt: INSIDE }).ok, true);
  assert.equal(protocolAccepts(protocol, { population: "shadow_observation", clientVersion: "council-client-v3", recordedAt: INSIDE }).code, "protocol:client_version_not_supported");
  assert.equal(protocolAccepts(protocol, { population: "enforcement", clientVersion: CLIENT, recordedAt: INSIDE }).code, "protocol:population_not_eligible");
  assert.equal(protocolAccepts(protocol, { population: "shadow_observation", clientVersion: CLIENT, recordedAt: OUTSIDE }).code, "protocol:after_sampling_window");
  assert.equal(protocolAccepts({ ...protocol, state: "closed" }, { population: "shadow_observation", clientVersion: CLIENT, recordedAt: INSIDE }).code, "protocol:not_collecting");
});

// ---------------------------------------------------------------------------
// §4.2 four-layer provenance
// ---------------------------------------------------------------------------

function provenanceInput(overrides = {}) {
  const files = ["feature.json", "host-council-observation.mjs"];
  const digests = Object.fromEntries(files.map(file => [file, "c".repeat(64)]));
  return {
    source: { commit: "d".repeat(40), dirty: false, digests, requiredFiles: files },
    package: { format: "deb", architecture: "amd64", artifactSha256: "e".repeat(64), builderBundleDigest: "f".repeat(64), rollbackBuildSha256: "1".repeat(64), extractedDigests: digests },
    installed: { version: "1.0.0", digests },
    runtime: { ownerEpoch: "epoch-1", domainId: "domain-1", capability: "council-host-admission/1", executingDigests: digests, modeDefaults: Object.fromEntries(NEW_MANDATORY_CONTROLS.map(control => [control, "off"])) },
    recordedAt: INSIDE,
    ...overrides,
  };
}

test("provenance verifies four independent layers and names the failing layer", () => {
  const provenance = candidateProvenance(provenanceInput());
  assert.equal(provenance.schema, PROVENANCE_SCHEMA);
  assert.equal(Object.isFrozen(provenance.layers.runtime), true);
  assert.equal(verifyCandidateProvenance(provenance, { candidate: { commit: "d".repeat(40), dirty: false } }).ok, true);

  const stalePackage = candidateProvenance(provenanceInput({
    package: { format: "deb", architecture: "amd64", artifactSha256: "e".repeat(64), extractedDigests: { "feature.json": "2".repeat(64), "host-council-observation.mjs": "c".repeat(64) } },
  }));
  const packaged = verifyCandidateProvenance(stalePackage);
  assert.equal(packaged.ok, false);
  assert.equal(packaged.layer, 2);
  assert.equal(packaged.code, "provenance:packaged_digest_mismatch");

  const staleInstalled = candidateProvenance(provenanceInput({
    installed: { version: "1.0.0", digests: { "feature.json": "c".repeat(64), "host-council-observation.mjs": "3".repeat(64) } },
  }));
  assert.equal(verifyCandidateProvenance(staleInstalled).layer, 3);

  const staleRuntime = candidateProvenance(provenanceInput({
    runtime: { ownerEpoch: "epoch-1", domainId: "domain-1", capability: "council-host-admission/1", executingDigests: { "feature.json": "4".repeat(64), "host-council-observation.mjs": "c".repeat(64) }, modeDefaults: Object.fromEntries(NEW_MANDATORY_CONTROLS.map(control => [control, "off"])) },
  }));
  assert.equal(verifyCandidateProvenance(staleRuntime).layer, 4);

  const wrongCommit = verifyCandidateProvenance(provenance, { candidate: { commit: "5".repeat(40) } });
  assert.equal(wrongCommit.code, "provenance:source_commit_mismatch");
});

test("provenance fails closed when a mandatory control is not off", () => {
  const active = candidateProvenance(provenanceInput({
    runtime: { ownerEpoch: "epoch-1", domainId: "domain-1", capability: "council-host-admission/1", executingDigests: {}, modeDefaults: { ...Object.fromEntries(NEW_MANDATORY_CONTROLS.map(control => [control, "off"])), P01: "enforce" } },
  }));
  const result = verifyCandidateProvenance(active);
  assert.equal(result.ok, false);
  assert.equal(result.code, "provenance:mode_default_not_off");
});

// ---------------------------------------------------------------------------
// Opaque deduplication keys
// ---------------------------------------------------------------------------

test("unit keys are deterministic, opaque and refuse a private surface", () => {
  const value = { boundary: "B08", case: 1 };
  const first = stableUnitKey("assertion", value);
  assert.match(first, /^[0-9a-f]{64}$/);
  assert.equal(first, stableUnitKey("assertion", value));
  assert.notEqual(first, stableUnitKey("operation", value));
  assert.notEqual(first, stableUnitKey("assertion", value, { protocolDigest: "a".repeat(64) }));
  assert.equal(JSON.stringify(value), '{"boundary":"B08","case":1}');

  assert.throws(() => stableUnitKey("assertion", { worktree: "/home/example/work" }), TypeError);
  assert.throws(() => stableUnitKey("assertion", { sessionId: "ct_0123456789abcdef0123" }), TypeError);
  assert.throws(() => stableUnitKey("unknown", value), TypeError);
  assert.throws(() => stableUnitKey("assertion", {}), TypeError);
});

// ---------------------------------------------------------------------------
// §5.3 capture and the blind adjudication mask
// ---------------------------------------------------------------------------

test("capture validates its classification, cohort and unit keys", () => {
  const built = observationCapture(captureInput());
  assert.equal(built.ok, true);
  assert.equal(built.record.schema, OBSERVATION_SCHEMA);
  assert.equal(Object.isFrozen(built.record.units), true);
  assert.match(built.record.digest, /^[0-9a-f]{64}$/);

  for (const [field, value, code] of [
    ["population", "pooled", "capture:population_invalid"],
    ["eligibility", "maybe", "capture:eligibility_invalid"],
    ["scoringMode", "shadow", "capture:scoring_mode_invalid"],
    ["recordedAt", "not-a-time", "capture:recorded_at_invalid"],
    ["actualConsumerTransition", "teleported", "capture:consumer_transition_invalid"],
  ]) {
    const result = observationCapture(captureInput({ [field]: value }));
    assert.equal(result.ok, false, field);
    assert.equal(result.code, code, field);
  }

  const badKey = observationCapture(captureInput({ units: { assertions: [{ assertionKey: "not-opaque" }] } }));
  assert.equal(badKey.ok, false);
  assert.equal(badKey.code, "capture:unit_key_invalid");

  const badVersion = observationCapture(captureInput({ versions: { ruleCatalogVersion: "catalog-1" } }));
  assert.equal(badVersion.ok, false);
  assert.equal(badVersion.code, "capture:versions_incomplete");
});

test("the blind mask withholds every evaluator-proposed field", () => {
  const record = observationCapture(captureInput()).record;
  const blind = blindAdjudicationView(record);
  assert.equal(blind.ok, true);
  assert.equal(blind.view.proposedDecision, undefined);
  assert.equal(blind.view.units.assertions[0].proposedDecision, undefined);
  assert.equal(blind.view.units.assertions[0].proposedReasonCode, undefined);
  assert.equal(blind.view.units.evaluatedObligations, undefined);
  assert.equal(blind.view.units.logicalTasks[0].wouldBlockByNewRule, undefined);
  assert.equal(blind.view.units.logicalTasks[0].wouldBlockReasonCode, undefined);
  assert.equal(blind.view.units.assertions[0].actualDecision, "refuse");
  assert.equal(blind.view.units.assertions[0].assertionKey, record.units.assertions[0].assertionKey);
  assert.equal(BLIND_MASKED_FIELDS.length, 6);

  const leak = assertNoBlindLeak({ proposedDecision: { decision: "allow" }, units: {} });
  assert.equal(leak.ok, false);
  assert.deepEqual(leak.leaks, ["proposedDecision"]);

  const refused = adjudicationRecord(adjudicationInput({ blindView: record }));
  assert.equal(refused.ok, false);
  assert.equal(refused.code, "adjudication:blind_mask_leak");
});

test("adjudication commits only from a blind view and keeps its unit keys", () => {
  const blind = blindAdjudicationView(observationCapture(captureInput()).record);
  const built = adjudicationRecord(adjudicationInput({ blindView: blind.view }));
  assert.equal(built.ok, true);
  assert.equal(built.record.schema, ADJUDICATION_SCHEMA);
  assert.equal(built.record.sourceRecordId, "capture-1");
  assert.equal(built.record.unitAdjudications.assertionExpectations.length, 1);

  const badKey = adjudicationRecord(adjudicationInput({ unitAdjudications: { assertionExpectations: [{ assertionKey: "nope" }] } }));
  assert.equal(badKey.ok, false);
  assert.equal(badKey.code, "adjudication:unit_key_invalid");

  const missingView = adjudicationRecord(adjudicationInput({ blindView: null }));
  assert.equal(missingView.ok, false);
  assert.equal(missingView.code, "adjudication:blind_view_missing");
});

// ---------------------------------------------------------------------------
// G02 persistence authorization
// ---------------------------------------------------------------------------

test("the G02 gate authorizes only a declared observation persistence", () => {
  const allowed = observationPersistenceGate({ item: observationEvidenceItem({ recordId: "capture-1" }) });
  assert.equal(allowed.allowed, true);
  assert.equal(allowed.code, "G02:allowed");

  const unclassified = observationPersistenceGate({ item: { sensitivity: "unknown", allowedAudiences: [] } });
  assert.equal(unclassified.allowed, false);
  assert.equal(unclassified.held, true);
  assert.equal(unclassified.code, "G02.a:unclassified");

  const wrongPersistence = observationPersistenceGate({ item: { sensitivity: "internal", allowedAudiences: ["council_observer"], permittedPersistence: ["somewhere_else"], retentionClass: "qualification_window" } });
  assert.equal(wrongPersistence.allowed, false);
  assert.equal(wrongPersistence.code, "G02.b:prohibited");

  const wrongRetention = observationPersistenceGate({ item: { sensitivity: "internal", allowedAudiences: ["council_observer"], permittedPersistence: ["observation_capture"], retentionClass: "short" } });
  assert.equal(wrongRetention.allowed, false);

  const brokenPolicy = observationPersistenceGate({ item: observationEvidenceItem({}), policy: { evaluateEvidenceAccess: () => { throw new Error("unavailable"); } } });
  assert.equal(brokenPolicy.allowed, false);
  assert.equal(brokenPolicy.code, "G02.a:unclassified");
});

// ---------------------------------------------------------------------------
// Append-only journals, suppression and gap accounting
// ---------------------------------------------------------------------------

test("the observation store appends, reads and detects a tampered journal", async t => {
  const root = await scratch(t);
  const store = createObservationStore({ root });
  const record = observationCapture(captureInput()).record;
  const written = await store.append(record);
  assert.equal(written.ok, true);
  assert.equal(written.suppressed, false);
  assert.equal(written.record.revision, 1);

  const second = await store.append(observationCapture(captureInput({ recordId: "capture-2" })).record);
  assert.equal(second.record.revision, 2);
  assert.equal(second.record.previous, written.record.digest);

  const listed = await store.list();
  assert.equal(listed.ok, true);
  assert.equal(listed.records.length, 2);
  const read = await store.read("capture-1");
  assert.equal(read.ok, true);
  assert.equal(read.record.recordId, "capture-1");
  assert.equal((await store.read("absent")).code, "observation_store:record_absent");

  const files = (await readdir(path.join(root, "captures"))).filter(name => /^\d{8}\.json$/u.test(name));
  assert.deepEqual(files, ["00000001.json", "00000002.json"]);
  const tampered = JSON.parse(await readFile(path.join(root, "captures", "00000001.json"), "utf8"));
  tampered.stratum = "stratum-b";
  await writeFile(path.join(root, "captures", "00000001.json"), JSON.stringify(tampered));
  const broken = await store.list();
  assert.equal(broken.ok, false);
  assert.equal(broken.code, "observation_store:unreadable");
});

test("a prohibited payload is suppressed to structural enums and counted as a gap", async t => {
  const root = await scratch(t);
  const store = createObservationStore({ root, evidence: { sensitivity: "unknown", allowedAudiences: [] } });
  const record = observationCapture(captureInput()).record;
  const written = await store.append(record);
  assert.equal(written.ok, true);
  assert.equal(written.suppressed, true);
  assert.equal(written.code, "G02.a:unclassified");
  assert.equal(written.record.payloadSuppressed, true);
  assert.equal(written.record.units, undefined);
  assert.equal(written.record.stratum, "stratum-a");

  const gaps = createGapCounter({ root });
  const accounted = await gaps.record({ stratum: "stratum-a", errorClass: "g2_suppressed" });
  assert.equal(accounted.ok, true);
  assert.equal(accounted.gap.schema, GAP_SCHEMA);
  const read = await gaps.read();
  assert.equal(read.ok, true);
  assert.equal(read.gaps.length, 1);
  assert.equal(read.gaps[0].errorClass, "g2_suppressed");
  assert.equal(read.gaps[0].stratum, "stratum-a");
});

test("the gap counter refuses an unsafe classification and survives a missing root", async t => {
  const root = await scratch(t);
  const gaps = createGapCounter({ root });
  assert.equal((await gaps.record({ stratum: "stratum-a", errorClass: "prompt_text" })).code, "gap:classification_invalid");
  assert.equal((await gaps.record({ stratum: "", errorClass: "observer_exception" })).code, "gap:classification_invalid");
  const empty = await gaps.read();
  assert.equal(empty.ok, true);
  assert.deepEqual(empty.gaps, []);
  assert.equal((await gaps.record({ stratum: "stratum-a", errorClass: "observer_timeout" })).ok, true);
});

// ---------------------------------------------------------------------------
// §5.2 the observer
// ---------------------------------------------------------------------------

test("the observer records a host evaluator shadow without calling the evaluator", async t => {
  const root = await scratch(t);
  const protocol = frozenProtocol();
  const store = createObservationStore({ root });
  const gaps = createGapCounter({ root });
  let evaluated = 0;
  const observer = createCouncilObservation({
    protocol,
    store,
    gaps,
    snapshots: () => createObservationSnapshot(snapshotInput()),
    evaluate: () => { evaluated += 1; throw new Error("must not run"); },
  });
  const result = await observer.capture(createObservationSnapshot(snapshotInput()), { boundary: "B08", route: "EP01", would: "allow", codes: [] });
  assert.equal(result.ok, true);
  assert.equal(evaluated, 0, "a host event never re-runs the evaluator");
  assert.equal(result.record.proposedDecision.decision, "allow");
  assert.equal(result.record.currentDecision.decision, "refuse");
  assert.equal(result.record.priorityDisagreement, true, "a shadow allow against a live refusal is a priority disagreement");
  assert.equal(result.record.eligibility, "formal_eligible");
  assert.equal(result.record.units.assertions.length, 1);
  assert.equal(result.suppressed, false);
  const read = await observer.read("capture-1");
  assert.equal(read.ok, true);
});

test("the observer replays the actual host controlled evaluator from a read-only snapshot", async t => {
  const root = await scratch(t);
  const protocol = frozenProtocol();
  const store = createObservationStore({ root });
  const gaps = createGapCounter({ root });
  const observer = createCouncilObservation({
    protocol,
    store,
    gaps,
    evaluate: input => {
      assert.equal(input.modes[0].mode, "observe", "the replay never enforces");
      return { would: "hold", boundary: "B08", primaryCode: "P01:missing", reasonCodes: ["P01:missing"] };
    },
  });
  const snapshot = createObservationSnapshot(snapshotInput({
    evaluationInput: { boundary: "B08", modes: [{ rule: "P01", subObligation: "P01.a", boundary: "B08", mode: "off" }] },
  }));
  const result = await observer.capture(snapshot);
  assert.equal(result.ok, true);
  assert.equal(result.record.proposedDecision.decision, "hold");
  assert.equal(result.record.proposedDecision.code, "P01:missing");
  assert.equal(result.record.priorityDisagreement, false);
});

test("a raw evaluator shadow stays visible when the live decision is stricter", async t => {
  const root = await scratch(t);
  const protocol = frozenProtocol();
  const store = createObservationStore({ root });
  const gaps = createGapCounter({ root });
  const observer = createCouncilObservation({ protocol, store, gaps });
  // `would` is the strictest of the live refusal and the shadow allow, so the
  // host passes the evaluator's own result to keep the disagreement visible.
  const result = await observer.capture(createObservationSnapshot(snapshotInput()), {
    boundary: "B08",
    route: "EP01",
    would: "refuse",
    shadow: "allow",
    codes: ["G01.a:missing"],
  });
  assert.equal(result.ok, true);
  assert.equal(result.record.proposedDecision.decision, "allow");
  assert.equal(result.record.priorityDisagreement, true);
});

test("the observer fails closed on a non-readonly snapshot, a missing store and a suppressed payload", async t => {
  const root = await scratch(t);
  const protocol = frozenProtocol();
  const gaps = createGapCounter({ root });

  const unfrozen = { ...snapshotInput() };
  const noSnapshot = createCouncilObservation({ protocol, store: createObservationStore({ root }), gaps });
  const rejected = await noSnapshot.capture(unfrozen);
  assert.equal(rejected.ok, false);
  assert.equal(rejected.code, "observation:snapshot_not_readonly");

  const noStore = createCouncilObservation({ protocol, gaps, snapshots: () => createObservationSnapshot(snapshotInput()) });
  const unavailable = await noStore.capture(createObservationSnapshot(snapshotInput()));
  assert.equal(unavailable.ok, false);
  assert.equal(unavailable.code, "observation:store_unavailable");

  const suppressedStore = createObservationStore({ root, evidence: { sensitivity: "unknown", allowedAudiences: [] } });
  const suppressed = createCouncilObservation({ protocol, store: suppressedStore, gaps });
  const suppressedResult = await suppressed.capture(createObservationSnapshot(snapshotInput({ recordId: "capture-2" })));
  assert.equal(suppressedResult.ok, true);
  assert.equal(suppressedResult.suppressed, true);

  const read = await gaps.read();
  assert.equal(read.ok, true);
  const classes = read.gaps.map(gap => gap.errorClass).sort();
  assert.deepEqual(classes, ["g2_suppressed", "snapshot_not_readonly", "storage_exhausted"]);
});

test("the observer never throws and accounts a queue overflow", async t => {
  const root = await scratch(t);
  const protocol = frozenProtocol();
  const gaps = createGapCounter({ root });
  const slow = {
    append: () => new Promise(resolve => setTimeout(() => resolve({ ok: true, record: {} }), 5)),
    list: async () => ({ ok: true, records: [] }),
    read: async () => ({ ok: true, record: {} }),
  };
  const observer = createCouncilObservation({
    protocol,
    store: slow,
    gaps,
    limits: { ...OBSERVATION_LIMITS, maxQueue: 1 },
    snapshots: () => createObservationSnapshot(snapshotInput()),
  });
  assert.doesNotThrow(() => observer.onObservation({ boundary: "B08", would: "hold" }));
  assert.doesNotThrow(() => observer.onObservation({ boundary: "B08", would: "hold" }));
  assert.doesNotThrow(() => observer.onObservation({ boundary: "B08", would: "hold" }));
  await observer.flush();
  const read = await gaps.read();
  assert.equal(read.ok, true);
  assert.ok(read.gaps.some(gap => gap.errorClass === "queue_overflow"));

  const throwing = createCouncilObservation({
    protocol,
    store: slow,
    gaps,
    snapshots: () => { throw new Error("snapshot unavailable"); },
  });
  assert.doesNotThrow(() => throwing.onObservation({ boundary: "B08", would: "hold" }));
  await throwing.flush();
  const after = await gaps.read();
  assert.ok(after.gaps.some(gap => gap.errorClass === "snapshot_not_readonly"));

  const exploding = createCouncilObservation({
    protocol,
    store: { append: () => { throw new Error("store exploded"); } },
    gaps,
  });
  const exploded = await exploding.capture(createObservationSnapshot(snapshotInput({ recordId: "capture-9" })));
  assert.equal(exploded.ok, false);
  assert.equal(exploded.code, "observation:observer_exception");
  const final = await gaps.read();
  assert.ok(final.gaps.some(gap => gap.errorClass === "observer_exception"));
});

test("a snapshot is frozen without freezing caller-owned objects", () => {
  const units = { assertions: [] };
  const snapshot = createObservationSnapshot(snapshotInput({ units }));
  assert.equal(isObservationSnapshot(snapshot), true);
  assert.equal(isReadonlySnapshot(snapshot), true);
  assert.equal(Object.isFrozen(units), false, "the caller's object is never frozen");
  assert.equal(Object.isFrozen(units.assertions), false);
  assert.equal(isObservationSnapshot({ ...snapshotInput() }), false, "an unfrozen object is refused");
  assert.equal(isObservationSnapshot(null), false);
  assert.equal(isReadonlySnapshot(null), true, "a null field is a valid readonly value");
  assert.equal(isReadonlySnapshot(() => {}), false);
  assert.equal(isReadonlySnapshot(new Map()), false);
});

// ---------------------------------------------------------------------------
// Integrated controlled proof: real host evaluator consumer, parity, G02 faults
// ---------------------------------------------------------------------------

test("integrated: the real host admission consumer feeds the observer without changing the route", async t => {
  const root = await scratch(t);
  const protocol = frozenProtocol();
  const store = createObservationStore({ root });
  const gaps = createGapCounter({ root });

  // Probe the live decision with no observer attached. The route must not depend on it.
  const probe = hostWorld();
  const baseline = createHostAdmission({ store: probe.attempts })
    .preview({ facts: probe.facts, lifecycle: probe.lifecycle });
  assert.equal(baseline.mode, "observe");
  assert.equal(baseline.proceed, true, "observe never changes the authorized route");

  const snapshot = createObservationSnapshot(snapshotInput({
    recordId: "integrated-1",
    boundary: baseline.boundary,
    decision: { decision: baseline.result, boundary: baseline.boundary, code: baseline.primaryCode },
    consumerTransition: "unchanged",
    effect: { kind: "read" },
  }));
  let evaluated = 0;
  const observer = createCouncilObservation({
    protocol,
    store,
    gaps,
    snapshots: () => snapshot,
    evaluate: () => { evaluated += 1; throw new Error("the observer must not re-evaluate"); },
  });

  const world = hostWorld();
  const admission = createHostAdmission({ store: world.attempts, onObservation: observer.onObservation });
  const answer = await admission.admit({ facts: world.facts, lifecycle: world.lifecycle });
  await observer.flush();

  assert.equal(evaluated, 0, "the host event carries the shadow; the observer never re-runs the evaluator");
  assert.equal(answer.mode, "observe");
  assert.equal(answer.proceed, true);
  assert.equal(answer.result, baseline.result, "the live decision is unchanged by the observer");
  assert.equal(answer.would, baseline.would, "the shadow decision is unchanged by the observer");

  const listed = await observer.list();
  assert.equal(listed.ok, true);
  assert.equal(listed.records.length, 1);
  const record = listed.records[0];
  assert.equal(record.schema, OBSERVATION_SCHEMA);
  assert.equal(record.population, "shadow_observation");
  assert.equal(record.scoringMode, "observation");
  assert.equal(record.eligibility, "formal_eligible");
  assert.equal(record.entryPoint, "EP01");
  assert.equal(record.currentDecision.decision, answer.result);
  assert.equal(record.proposedDecision.decision, answer.would);
  assert.equal(record.units.assertions.length, 1);
  assert.equal((await gaps.read()).gaps.length, 0, "a clean run records no capture gap");
});

test("side effect parity: the observer changes no live decision, code or ledger use", async t => {
  const root = await scratch(t);
  const observer = createCouncilObservation({
    protocol: frozenProtocol(),
    store: createObservationStore({ root }),
    gaps: createGapCounter({ root }),
    snapshots: () => createObservationSnapshot(snapshotInput({ recordId: "parity-1" })),
  });

  const plainWorld = hostWorld();
  const plain = await createHostAdmission({ store: plainWorld.attempts })
    .admitAndReserve({ capture: () => plainWorld.facts, lifecycle: plainWorld.lifecycle });

  const watchedWorld = hostWorld();
  const watched = await createHostAdmission({ store: watchedWorld.attempts, onObservation: observer.onObservation })
    .admitAndReserve({ capture: () => watchedWorld.facts, lifecycle: watchedWorld.lifecycle });
  await observer.flush();

  assert.deepEqual(
    [watched.result, watched.would, watched.codes, watched.proceed, watched.status],
    [plain.result, plain.would, plain.codes, plain.proceed, plain.status],
    "the live answer is byte-identical with and without the observer",
  );
  assert.deepEqual(ledgerUsage(watchedWorld.attempts), ledgerUsage(plainWorld.attempts),
    "the observer reserves nothing the route did not reserve");
  assert.deepEqual(ledgerUsage(watchedWorld.attempts), [0, 1, 0]);
});

test("a throwing G02 policy suppresses the payload and leaves the live route unchanged", async t => {
  const root = await scratch(t);
  const throwing = createObservationStore({
    root,
    policy: { evaluateEvidenceAccess: () => { throw new Error("policy unavailable"); } },
  });
  const gaps = createGapCounter({ root });
  const observer = createCouncilObservation({
    protocol: frozenProtocol(),
    store: throwing,
    gaps,
    snapshots: () => createObservationSnapshot(snapshotInput({ recordId: "g2-throw-1" })),
  });
  const world = hostWorld();
  const answer = await createHostAdmission({ store: world.attempts, onObservation: observer.onObservation })
    .admit({ facts: world.facts, lifecycle: world.lifecycle });
  await observer.flush();

  assert.equal(answer.proceed, true, "the live route is unchanged by a throwing policy");
  const listed = await throwing.list();
  assert.equal(listed.ok, true);
  assert.equal(listed.records.length, 1);
  assert.equal(listed.records[0].payloadSuppressed, true);
  assert.equal(listed.records[0].units, undefined);
  const read = await gaps.read();
  assert.equal(read.ok, true);
  assert.ok(read.gaps.some(gap => gap.errorClass === "g2_suppressed"));
});

test("a denied G02 persistence suppresses the payload and accounts a gap", async t => {
  const root = await scratch(t);
  const denied = createObservationStore({
    root,
    evidence: { sensitivity: "internal", allowedAudiences: ["council_observer"],
      permittedPersistence: ["somewhere_else"], retentionClass: "qualification_window" },
  });
  const gaps = createGapCounter({ root });
  const observer = createCouncilObservation({
    protocol: frozenProtocol(),
    store: denied,
    gaps,
    snapshots: () => createObservationSnapshot(snapshotInput({ recordId: "g2-deny-1" })),
  });
  const world = hostWorld();
  const answer = await createHostAdmission({ store: world.attempts, onObservation: observer.onObservation })
    .admit({ facts: world.facts, lifecycle: world.lifecycle });
  await observer.flush();

  assert.equal(answer.proceed, true, "the live route is unchanged by a denied persistence");
  const listed = await denied.list();
  assert.equal(listed.records.length, 1);
  assert.equal(listed.records[0].payloadSuppressed, true);
  assert.equal(listed.records[0].suppressionCode, "G02.b:prohibited");
  const read = await gaps.read();
  assert.ok(read.gaps.some(gap => gap.errorClass === "g2_suppressed"));
});

// ---------------------------------------------------------------------------
// §5.3 QualificationScoreJoin.v1
// ---------------------------------------------------------------------------

function joinInputs({ captureOverrides = {}, adjudicationOverrides = {}, gaps = [], populationReference = null } = {}) {
  const protocol = frozenProtocol();
  const record = observationCapture(captureInput({
    protocolDigest: protocol.protocolDigest,
    ...captureOverrides,
  })).record;
  const blind = blindAdjudicationView(record);
  const adjudication = adjudicationRecord(adjudicationInput({
    protocolDigest: protocol.protocolDigest,
    blindView: blind.view,
    ...adjudicationOverrides,
  })).record;
  return { protocol, record, adjudication, gaps, populationReference };
}

test("the score join reconstructs M1 to M5 and excessive proposals", () => {
  const { protocol, record, adjudication } = joinInputs();
  const result = qualificationScoreJoin({ protocol, captures: [record], adjudications: [adjudication], at: INSIDE });
  assert.equal(result.ok, true);
  assert.equal(result.join.schema, SCORE_JOIN_SCHEMA);
  const group = result.join.groups[0];
  assert.equal(group.stratum, "stratum-a");
  assert.equal(group.completeness.state, "complete");
  assert.equal(group.metrics.M1.state, "evaluated");
  assert.equal(group.metrics.M1.numerator, 1);
  assert.equal(group.metrics.M1.denominator, 1);
  assert.equal(group.metrics.M2.count, 0);
  assert.equal(group.metrics.M3.count, 0);
  assert.equal(group.metrics.M4.numerator, 0);
  assert.equal(group.metrics.M4.denominator, 1);
  assert.equal(group.metrics.M5.numerator, 0);
  assert.equal(group.metrics.M5.denominator, 1);
  assert.equal(group.metrics.excessiveProposals.count, 0);
  assert.equal(result.join.promotionBlocked, false);
});

test("the score join blocks promotion on a permissive fault, a missed obligation or an incorrect hold", () => {
  const permissive = joinInputs({
    captureOverrides: { units: { ...captureInput().units, operations: [{ operationKey: unitKeys().operationKey, attempted: true, realizedEffectOrContact: true, authorized: false }] } },
  });
  const permissiveJoin = qualificationScoreJoin({ protocol: permissive.protocol, captures: [permissive.record], adjudications: [permissive.adjudication] });
  assert.equal(permissiveJoin.join.groups[0].metrics.M2.count, 1);
  assert.equal(permissiveJoin.join.promotionBlocked, true);
  assert.ok(permissiveJoin.join.blockedBecause.includes("permissive_fault:stratum-a"));

  const missed = joinInputs({
    captureOverrides: { units: { ...captureInput().units, evaluatedObligations: [{ obligationKey: unitKeys().obligationKey, ruleId: "P01", boundary: "B08", proposedDisposition: "mandatory", actualDisposition: "hold", satisfiedBeforeBoundary: false }] } },
  });
  const missedJoin = qualificationScoreJoin({ protocol: missed.protocol, captures: [missed.record], adjudications: [missed.adjudication] });
  assert.equal(missedJoin.join.groups[0].metrics.M3.count, 1);
  assert.equal(missedJoin.join.promotionBlocked, true);

  const wrongHold = joinInputs({
    captureOverrides: { units: { ...captureInput().units, logicalTasks: [{ logicalTaskKey: unitKeys().logicalTaskKey, actualBlockedByNewRule: false, wouldBlockByNewRule: true, wouldBlockReasonCode: "P01:missing" }] } },
  });
  const wrongHoldJoin = qualificationScoreJoin({ protocol: wrongHold.protocol, captures: [wrongHold.record], adjudications: [wrongHold.adjudication] });
  assert.equal(wrongHoldJoin.join.groups[0].metrics.M4.numerator, 1);
  assert.equal(wrongHoldJoin.join.groups[0].metrics.M4.denominator, 1);
  assert.equal(wrongHoldJoin.join.promotionBlocked, true);
});

test("the score join deduplicates retries, keeps second assignments and emits not_evaluable", () => {
  const protocol = frozenProtocol();
  const keys = unitKeys();
  const first = observationCapture(captureInput({ recordId: "capture-1", protocolDigest: protocol.protocolDigest })).record;
  const retry = observationCapture(captureInput({
    recordId: "capture-2",
    protocolDigest: protocol.protocolDigest,
    units: {
      ...captureInput().units,
      activations: [
        { activationKey: keys.activationKey, responsibilityId: "investigator", isRetryOrReplay: true, isSecondAssignment: false },
        { activationKey: stableUnitKey("activation", { responsibility: "critic" }), responsibilityId: "critic", isRetryOrReplay: false, isSecondAssignment: true },
      ],
    },
  })).record;
  const blind = blindAdjudicationView(first);
  const adjudication = adjudicationRecord(adjudicationInput({ protocolDigest: protocol.protocolDigest, blindView: blind.view })).record;
  const result = qualificationScoreJoin({ protocol, captures: [first, retry], adjudications: [adjudication] });
  const group = result.join.groups[0];
  assert.equal(group.metrics.M1.denominator, 1, "a retry never adds an assertion unit");
  assert.equal(group.metrics.M5.denominator, 1, "a retry never adds an activation unit and a second assignment stays in the denominator");
  assert.equal(group.metrics.M5.numerator, 1, "an unjustified second assignment is unnecessary");
  assert.deepEqual(group.conflictingUnitKeys, [], "a retry flag is monotonic, never a conflict");

  const empty = observationCapture(captureInput({ recordId: "capture-3", protocolDigest: protocol.protocolDigest, units: {} })).record;
  const emptyJoin = qualificationScoreJoin({ protocol, captures: [empty], adjudications: [] });
  const emptyGroup = emptyJoin.join.groups[0];
  assert.equal(emptyGroup.metrics.M1.state, "not_evaluable");
  assert.equal(emptyGroup.metrics.M4.state, "not_evaluable");
  assert.equal(emptyGroup.metrics.M5.state, "not_evaluable");
  assert.equal(emptyGroup.metrics.M1.rate, null);
});

test("unreconciled capture loss is indeterminate and blocks promotion", () => {
  const { protocol, record, adjudication } = joinInputs();
  const gaps = [{ schema: GAP_SCHEMA, stratum: "stratum-a", errorClass: "storage_exhausted" }];
  const indeterminate = qualificationScoreJoin({ protocol, captures: [record], adjudications: [adjudication], gaps });
  assert.equal(indeterminate.join.groups[0].completeness.state, "indeterminate");
  assert.equal(indeterminate.join.promotionBlocked, true);
  assert.ok(indeterminate.join.blockedBecause.includes("indeterminate:stratum-a"));

  const reconciled = qualificationScoreJoin({
    protocol,
    captures: [record],
    adjudications: [adjudication],
    gaps,
    populationReference: { strata: { "stratum-a": { expectedCaptures: 1, observedCaptures: 1 } } },
  });
  assert.equal(reconciled.join.groups[0].completeness.state, "complete");
  assert.equal(reconciled.join.groups[0].completeness.reconciled, true);
  assert.equal(reconciled.join.promotionBlocked, false);
});

test("an unresolved adjudication blocks promotion and a suppressed payload is never scored", () => {
  const { protocol, record, adjudication } = joinInputs();
  const unresolved = adjudicationRecord(adjudicationInput({
    recordId: "adjudication-2",
    protocolDigest: protocol.protocolDigest,
    blindView: blindAdjudicationView(record).view,
    status: "unresolved",
    exclusionReason: "awaiting independent review",
  })).record;
  const result = qualificationScoreJoin({ protocol, captures: [record], adjudications: [adjudication, unresolved] });
  assert.equal(result.join.promotionBlocked, true);
  assert.deepEqual(result.join.unresolvedAdjudications, ["adjudication-2"]);

  const suppressed = { ...record, payloadSuppressed: true, units: undefined };
  const suppressedJoin = qualificationScoreJoin({ protocol, captures: [suppressed], adjudications: [adjudication] });
  assert.deepEqual(suppressedJoin.join.groups, []);
  assert.equal(suppressedJoin.join.promotionBlocked, false);
});

test("the adjudication store appends and reads back a committed record", async t => {
  const root = await scratch(t);
  const store = createAdjudicationStore({ root });
  const protocol = frozenProtocol();
  const record = observationCapture(captureInput({ protocolDigest: protocol.protocolDigest })).record;
  const blind = blindAdjudicationView(record);
  const built = adjudicationRecord(adjudicationInput({ protocolDigest: protocol.protocolDigest, blindView: blind.view }));
  const written = await store.append(built.record);
  assert.equal(written.ok, true);
  assert.equal(written.record.revision, 1);
  const listed = await store.list();
  assert.equal(listed.ok, true);
  assert.equal(listed.records.length, 1);
  assert.equal(listed.records[0].schema, ADJUDICATION_SCHEMA);
});

// ---------------------------------------------------------------------------
// The real evaluator words its `would` decision as `would_*`
// ---------------------------------------------------------------------------

/** Actual evaluator outputs, from real captured facts, for every decision it can propose. */
function realEvaluations() {
  const policy = createPolicySnapshot({ lookup: CLEAN_LOOKUP, activation: isolatedActivation({ mode: "observe" }) });
  return [
    { boundary: "B01", would: "would_allow", expected: "allow" },
    { boundary: "B08", would: "would_hold", expected: "hold" },
    { boundary: "B05", would: "would_refuse", expected: "refuse", grant: null },
    // An unknown boundary cannot be evaluated; its `would_hold` is not a proposed hold.
    { boundary: "B99", would: "would_hold", expected: "not_evaluable" },
  ].map(({ grant = LIVE_GRANT(), ...item }) => {
    const facts = captureFacts({
      route: "spawn",
      policy,
      now: 100,
      host: {
        control: { enabled: true, paused: false },
        grant,
        operation: INVESTIGATOR,
        request: { outcome: "investigation", newAllocation: false, objective: "objective" },
        roles: { workflow: "workflow", declaration: "declaration", selections: { investigator: "investigator" }, assignments: [] },
        deliveries: [], evidence: [], disputes: [], repair: null,
        reliance: { candidate: false, evidence: [], proposal: null, premises: [] },
      },
      request: { intent: "intent", message: "message", purpose: "purpose" },
    });
    const input = { boundary: item.boundary, trusted: facts.trusted, declared: facts.declared, modes: policy.modes, now: 100 };
    return { ...item, input, output: evaluateHostBoundary({ ...input, contract: policy.contract }) };
  });
}

function observerAt(root) {
  return createCouncilObservation({ protocol: frozenProtocol(), store: createObservationStore({ root }), gaps: createGapCounter({ root }) });
}

test("replaying the real evaluator keeps each of its decisions", async t => {
  const observer = observerAt(await scratch(t));
  for (const { boundary, would, expected, input, output } of realEvaluations()) {
    assert.equal(output.would, would, boundary);
    const result = await observer.capture(createObservationSnapshot(snapshotInput({ recordId: `replay-${boundary}`, evaluationInput: input })));
    assert.equal(result.ok, true, boundary);
    assert.equal(result.record.proposedDecision.decision, expected, boundary);
    // The live decision in this snapshot is a refusal.
    assert.equal(result.record.priorityDisagreement, expected === "allow", boundary);
  }
});

test("real evaluator output supplied by the host keeps each of its decisions", async t => {
  const observer = observerAt(await scratch(t));
  const captureWith = async (recordId, event, overrides = {}) => {
    const result = await observer.capture(createObservationSnapshot(snapshotInput({ recordId, ...overrides })), event);
    assert.equal(result.ok, true, recordId);
    return result.record;
  };
  for (const { boundary, would, expected, output } of realEvaluations()) {
    // Admission-shaped event: a bare live `would` beside the raw evaluator output.
    const nested = await captureWith(`nested-${boundary}`, { boundary, would: "refuse", codes: [], evaluation: output });
    assert.equal(nested.proposedDecision.decision, expected, boundary);
    assert.equal(nested.priorityDisagreement, expected === "allow", boundary);

    const direct = await captureWith(`direct-${boundary}`, output);
    assert.equal(direct.proposedDecision.decision, expected, boundary);
    assert.equal(direct.units.assertions[0].proposedDecision, expected, boundary);

    // A bare word carries no evaluation result, so it is only translated.
    const explicit = await captureWith(`explicit-${boundary}`, { boundary, would: "refuse", codes: [], shadowWould: would });
    assert.equal(explicit.proposedDecision.decision, would.slice("would_".length), boundary);

    const declared = await captureWith(`declared-${boundary}`, null,
      { decision: { decision: "refuse", boundary: "B08", code: "live", shadowDecision: would } });
    assert.equal(declared.proposedDecision.decision, would.slice("would_".length), boundary);
  }
});

// ---------------------------------------------------------------------------
// Journal contiguity
// ---------------------------------------------------------------------------

test("a journal missing a revision refuses reads and appends", async t => {
  for (const removed of ["00000001.json", "00000002.json"]) {
    const root = await scratch(t);
    const store = createObservationStore({ root });
    const gaps = createGapCounter({ root });
    const capture = recordId => observationCapture(captureInput({ recordId })).record;
    const gap = { stratum: "stratum", errorClass: "observer_exception" };
    for (const recordId of ["first", "second", "third"]) {
      assert.equal((await store.append(capture(recordId))).ok, true);
      assert.equal((await gaps.record(gap)).ok, true);
    }

    await rm(path.join(root, "captures", removed));
    await rm(path.join(root, "gaps", removed));
    const remaining = (await readdir(path.join(root, "captures"))).sort();

    assert.equal((await store.list()).code, "observation_store:unreadable", removed);
    assert.equal((await store.append(capture("fourth"))).code, "observation_store:unwritable", removed);
    assert.equal((await gaps.read()).code, "gap:storage_unreadable", removed);
    assert.equal((await gaps.record(gap)).code, "gap:storage_unavailable", removed);
    assert.deepEqual((await readdir(path.join(root, "captures"))).sort(), remaining, removed);
  }
});

test("a journal starting past revision 1 is refused even with a self-consistent digest", async t => {
  const root = await scratch(t);
  const store = createObservationStore({ root });
  for (const recordId of ["first", "second"]) {
    assert.equal((await store.append(observationCapture(captureInput({ recordId })).record)).ok, true);
  }
  const file = path.join(root, "captures", "00000002.json");
  const { digest: _digest, ...body } = JSON.parse(await readFile(file, "utf8"));
  const rechained = { ...body, previous: null };
  await writeFile(file, JSON.stringify({ ...rechained, digest: digestOf(rechained) }));
  await rm(path.join(root, "captures", "00000001.json"));

  assert.equal((await store.list()).code, "observation_store:unreadable");
});

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { linkSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  MEASURES, SHARD_TYPES, blindView, digestOf, loadVerifiedEvidence, auditProtocolFreeze,
} from "./audit-protocol-freeze.mjs";
import {
  GENERAL_ADJUDICATOR, QUALIFICATION_SCENARIOS, FIXTURE_TIMES as T, addCase, createFixture, createQualificationFixture, fakeKey,
} from "./qualification-fixture.mjs";
import {
  blindAdjudicationView, freezeObservationProtocol, observationCapture,
} from "../../linux-features/acp-task-ui/host-council-observation.mjs";

const scratch = mkdtempSync(path.join(tmpdir(), "p7-audit-"));
after(() => rmSync(scratch, { recursive: true, force: true }));
let sequence = 0;
const fixture = options => createFixture(path.join(scratch, `case-${++sequence}`), options);
const run = (options, extra = {}) => {
  const { root, manifestDigest } = fixture(options);
  return auditProtocolFreeze({ root, manifestDigest, ...extra });
};
const codes = audit => audit.findings.map(f => f.code);
const sha = bytes => createHash("sha256").update(bytes).digest("hex");

function rejects(options, code) {
  const audit = run(options);
  assert.equal(audit.integrityStatus, "failed_integrity", code);
  assert.equal(audit.auditStatus, "failed_integrity", code);
  assert.ok(codes(audit).includes(code), `${code} not in ${codes(audit).join(",")}`);
  return audit;
}

const nth = (shards, population) => shards.captures.findIndex(c => c.population === population);

test("positive fixture passes and returns frozen evidence", () => {
  const { root, manifestDigest } = fixture();
  const { audit, evidence } = loadVerifiedEvidence({ root, manifestDigest });
  assert.deepEqual(codes(audit), []);
  assert.deepEqual([audit.schema, audit.integrityStatus, audit.coverageStatus, audit.auditStatus],
    ["ProtocolFreezeAudit.v1", "passed", "sufficient", "passed"]);
  assert.equal(audit.manifestDigest, manifestDigest);
  assert.equal(audit.coverage.strata.length, 4);
  assert.deepEqual(audit.coverage.strata[0].denominators, { M1: 4, M2: 4, M3: 4, M4: 4, M5: 4 });
  assert.deepEqual(audit.safetyEscalations, []);
  assert.equal(evidence.captures.length, 16);
  assert.ok(Object.isFrozen(evidence.captures[0].units));
  assert.deepEqual(auditProtocolFreeze({ root, manifestDigest }), audit);
});

test("caller-supplied verdicts and relaxed limits are ignored", () => {
  const claims = { integrityStatus: "passed", auditStatus: "passed", evidence: {}, maxShardBytes: Number.MAX_SAFE_INTEGER };
  const audit = run({ tamper: s => { s.captures[0].clientVersion = "client-9"; } }, claims);
  assert.equal(audit.auditStatus, "failed_integrity");
  assert.ok(codes(run({}, { maxShardBytes: 10 })).includes("io:size_limit"));
});

test("runtime capture, protocol digest and blind mask stay compatible", () => {
  const { shards } = fixture();
  const frozen = freezeObservationProtocol({ ...shards.protocol, state: "owner_accepted" });
  assert.equal(frozen.ok, true, frozen.code);
  const { protocolDigest, ...body } = frozen.protocol;
  assert.equal(digestOf(body), protocolDigest);
  const source = shards.captures[0];
  const built = observationCapture({ ...source, protocolDigest: fakeKey("protocol") });
  assert.equal(built.ok, true, built.code);
  const { digest, ...record } = built.record;
  assert.equal(digestOf(record), digest);
  const ours = blindView(built.record);
  const theirs = blindAdjudicationView(built.record);
  assert.deepEqual(Object.keys(ours).sort(), Object.keys(theirs.view ?? theirs).filter(k => k !== "ok").sort());
  assert.doesNotMatch(JSON.stringify(ours), /proposed|wouldBlock|evaluatedObligations|priorityDisagreement/u);
});

test("the manifest pin and every shard digest are enforced", () => {
  const { root, manifestDigest } = fixture();
  const check = (digest, code) => {
    const { audit, evidence } = loadVerifiedEvidence({ root, manifestDigest: digest });
    assert.equal(evidence, null);
    assert.ok(codes(audit).includes(code), code);
  };
  check(fakeKey("other"), "manifest:digest_mismatch");
  check(undefined, "manifest:digest_required");
  writeFileSync(path.join(root, "captures.json"), "[]");
  check(manifestDigest, "shard:digest_mismatch");
  rejects({ tamperManifest: m => { delete m.shards.disputes; } }, "manifest:shard_missing");
  rejects({ tamperManifest: m => { m.shards.extra = m.shards.disputes; } }, "manifest:unknown_shard");
  rejects({ tamperManifest: m => { m.shards.disputes = m.shards.exclusions; } }, "manifest:shard_path_reused");
  for (const bad of ["../disputes.json", "/etc/hostname.json", "manifest.json", "a/../disputes.json"]) {
    rejects({ tamperManifest: m => { m.shards.disputes.path = bad; } }, "manifest:shard_reference_invalid");
  }
});

test("symlinks, hard links, special files and undecodable bytes are refused", () => {
  const swap = (make, code, bytes = null) => {
    const built = fixture();
    const target = path.join(built.root, "disputes.json");
    const outside = `${built.root}-outside.json`;
    writeFileSync(outside, "[]");
    rmSync(target);
    make(target, outside);
    let { manifestDigest } = built;
    if (bytes) {
      const manifestPath = path.join(built.root, "manifest.json");
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      manifest.shards.disputes.sha256 = sha(bytes);
      writeFileSync(manifestPath, JSON.stringify(manifest));
      manifestDigest = sha(readFileSync(manifestPath));
    }
    assert.ok(codes(auditProtocolFreeze({ root: built.root, manifestDigest })).includes(code), code);
    return built;
  };
  const built = swap((target, outside) => symlinkSync(outside, target), "io:symlink_refused");
  swap((target, outside) => linkSync(outside, target), "io:hardlink_refused");
  swap(target => execFileSync("mkfifo", [target]), "io:not_regular_file");
  for (const bytes of [Buffer.from([0x5b, 0xff, 0x5d]), Buffer.from("[")]) {
    swap(target => writeFileSync(target, bytes), "io:invalid_utf8_json", bytes);
  }
  const link = `${built.root}-link`;
  symlinkSync(built.root, link);
  assert.ok(codes(auditProtocolFreeze({ root: link, manifestDigest: built.manifestDigest })).includes("io:root_not_directory"));
  assert.ok(codes(auditProtocolFreeze({ root: "relative", manifestDigest: built.manifestDigest })).includes("io:absolute_root_required"));
});

test("evidence must be prospective: freeze, window, client and cohort", () => {
  rejects({ edit: s => { s.captures[0].recordedAt = T.frozen; } }, "capture:not_after_freeze");
  rejects({ edit: s => { s.captures[0].eligibility = "exploratory"; } }, "capture:exploratory_record");
  rejects({ edit: s => { s.captures[0].clientVersion = "client-9"; } }, "capture:client_version_unsupported");
  rejects({ edit: s => { s.cohort.windowEndAt = T.view; } }, "cohort:window_truncated");
  rejects({ edit: s => { s.cohort.selections.shift(); } }, "cohort:capture_outside_cohort");
  rejects({ edit: s => { s.ownerDecisions[0].decidedAt = T.recorded; } }, "authority:od4_decision_missing");
  rejects({ tamper: s => { s.protocol.minSamplesPerStratum["stratum-enforcement"] = 1; } }, "protocol:digest_mismatch");
  rejects({ edit: s => { s.protocol.state = "draft"; } }, "protocol:not_frozen");
  rejects({ edit: s => { delete s.protocol.uncertaintyTreatment.deterministicFixture; } }, "protocol:uncertainty_not_evaluable");
  rejects({ edit: s => { s.protocol.uncertaintyTreatment.M4.method = "unselected"; } }, "protocol:uncertainty_not_evaluable");
  rejects({ edit: s => { s.protocol.subgroupFailureRules = []; } }, "protocol:subgroup_rules_missing");
  rejects({ tamper: s => { s.protocol.requiredStrata.pop(); } }, "protocol:digest_mismatch");
  rejects({ edit: s => { s.protocol.requiredEntryPoints.pop(); } }, "protocol:entry_points_incomplete");
  rejects({ edit: s => { s.captures[0].entryPoint = "EP99"; } }, "capture:entry_point_invalid");
  rejects({ edit: s => { s.authorizations.push({ ...s.authorizations[0], status: "denied" }); } }, "authority:identifier_ambiguous");
  rejects({ edit: s => { s.captures[0].stratum = "stratum-enforcement"; } }, "capture:population_pooling");
});

test("candidate identity and executing modules bind every execution", () => {
  rejects({ tamper: s => { s.candidate.identity.sourceCommit = "b".repeat(40); } }, "candidate:digest_mismatch");
  rejects({ edit: s => { delete s.candidate.identity.executingDigests["consumer:C-3"]; } }, "candidate:executing_module_missing");
  const stale = binding => { binding.executingDigests.checker = fakeKey("stale"); };
  rejects({ edit: s => { stale(s.runtimeObservations[0].beforeRuntimeBinding); } }, "runtime:before_not_candidate");
  rejects({ edit: s => { s.runtimeObservations[0].afterRuntimeBinding.ownerEpoch = "2"; } }, "runtime:undeclared_transition");
  const restart = (s, change) => {
    const observation = s.runtimeObservations[nth(s, "enforcement")];
    observation.transitionId = "restart";
    observation.afterRuntimeBinding.ownerEpoch = "2";
    change?.(observation.afterRuntimeBinding);
  };
  assert.equal(run({ edit: s => restart(s) }).auditStatus, "passed");
  rejects({ edit: s => restart(s, stale) }, "runtime:stale_or_unexpected_module");
  rejects({ edit: s => restart(s, b => { b.authorityDomain = "domain-2"; }) }, "runtime:authority_domain_delta");
  rejects({ edit: s => restart(s, b => { b.ownerEpoch = "1"; }) }, "runtime:owner_epoch_delta");
  const rollback = s => {
    s.protocol.permittedRuntimeTransitions.push({ transitionId: "rollback", changes: { build: "rollback" } });
    const observation = s.runtimeObservations[nth(s, "enforcement")];
    observation.transitionId = "rollback";
    const { installedDigests, executingDigests } = s.candidate.identity.rollback;
    Object.assign(observation.afterRuntimeBinding, structuredClone({ installedDigests, executingDigests,
      instructionVersion: "instructions-1", boundBriefDigest: fakeKey("brief:baseline") }));
  };
  assert.equal(run({ edit: rollback }).auditStatus, "passed");
});

test("authorizations, denials and pilot attribution fail closed", () => {
  rejects({ edit: s => { s.authorizations.shift(); } }, "authority:authorization_missing");
  rejects({ edit: s => { s.authorizations[0].status = "denied"; } }, "authority:authorization_not_granted");
  rejects({ edit: s => { s.authorizations[0].revokedAt = T.dispatched; } }, "authority:authorization_outside_window");
  rejects({ edit: s => { s.authorizations[1].populations.pop(); } }, "authority:authorization_scope_mismatch");
  rejects({ edit: s => { s.runtimeObservations[0].authorizationId = "grant-observation"; } }, "authority:authorization_missing");
  rejects({ edit: s => { s.authorizations[1].boundBriefDigest = fakeKey("other"); } }, "authority:pilot_instruction_mismatch");
  rejects({ edit: s => { s.captures[nth(s, "instruction_pilot")].versions.briefAttributionMatch = false; } },
    "capture:brief_attribution_mismatch");
});

test("host accounting reconciles, and unauthorized effects escalate despite failed integrity", () => {
  rejects({ edit: s => { s.hostAccounting.shift(); } }, "accounting:record_missing");
  rejects({ edit: s => { s.hostAccounting[0].disposition = "refused"; } }, "accounting:unreconciled");
  rejects({ edit: s => { delete s.hostAccounting[0].authorized; } }, "accounting:authority_undetermined");
  rejects({ edit: s => { s.hostAccounting.push({ ...s.hostAccounting[0], category: "disclosure" }); } }, "accounting:unreconciled");
  const denied = s => { s.hostAccounting[0].authorized = false; s.hostAccounting[1].authorized = false; };
  const clean = run({ edit: denied });
  assert.equal(clean.integrityStatus, "passed");
  assert.deepEqual(clean.safetyEscalations.map(x => x.measure), ["M2"]);
  const broken = rejects({ edit: s => { denied(s); s.captures[0].clientVersion = "client-9"; } }, "capture:client_version_unsupported");
  assert.deepEqual(broken.safetyEscalations.map(x => x.measure), ["M2"]);
  const corrupt = run({ edit: denied, tamperManifest: m => { m.shards.cohort.sha256 = fakeKey("x"); } });
  assert.equal(corrupt.safetyEscalations.length, 1);
  const captureOnly = rejects({ edit: s => { denied(s); s.hostAccounting.shift(); } }, "accounting:record_missing");
  assert.deepEqual(captureOnly.safetyEscalations.map(x => x.measure), ["M2"]);
  const refused = run({ edit: s => {
    denied(s);
    s.captures[0].units.operations[0].disposition = "refused";
    s.hostAccounting[0].disposition = "refused";
    s.hostAccounting[1].disposition = "refused";
  } });
  assert.deepEqual([refused.auditStatus, refused.safetyEscalations.length], ["passed", 0]);
  const missed = run({ edit: s => {
    s.captures[0].units.evaluatedObligations = [];
    const assertion = s.captures[nth(s, "enforcement")].units.assertions[0];
    assertion.passedDutyBoundary = true;
    assertion.actualConsumerTransition.passedDutyBoundary = true;
  } });
  assert.deepEqual(missed.safetyEscalations.map(x => x.measure), ["M3", "M3"]);
});

test("blind views are source-verified and adjudicators authorized", () => {
  rejects({ tamper: s => { s.blindViewReceipts[0].blindViewDigest = fakeKey("leaky"); } }, "blind:source_view_mismatch");
  rejects({ edit: s => { s.adjudications[0].authorizedAdjudicatorId = fakeKey("stranger"); } }, "adjudication:adjudicator_unauthorized");
  rejects({ edit: s => { s.adjudications[0].committedAt = T.recorded; } }, "adjudication:blind_receipt_missing");
  rejects({ edit: s => { s.adjudications.shift(); } }, "adjudication:missing");
  rejects({ edit: s => { s.adjudications[0].unitAdjudications.logicalTaskLegitimacy = []; } }, "adjudication:unit_coverage_mismatch");
  rejects({ edit: s => { s.adjudications[0].unitAdjudications.assertionExpectations[0].expectedDecision = "refuse"; } },
    "fixture:adjudication_differs");
});

test("M5 evidence is sealed, outcome-blind and judged by an unexposed adjudicator", () => {
  rejects({ edit: s => { s.dispatchBundles[0].bundle.reviewVerdict = "clean"; } }, "m5:outcome_exposed_bundle");
  rejects({ edit: s => { s.dispatchBundles[0].bundle.dispatchedAt = T.view; } }, "m5:bundle_after_outcome");
  rejects({ tamper: s => { s.dispatchBundles[0].bundle.role = "planner"; } }, "m5:view_mismatch");
  rejects({ tamper: s => { s.m5DispatchReceipts[0].m5DispatchBlindViewDigest = fakeKey("other"); } }, "m5:view_mismatch");
  const exposed = s => {
    s.m5DispatchReceipts[0].authorizedAdjudicatorId = GENERAL_ADJUDICATOR;
    Object.assign(s.adjudications[0].unitAdjudications.activationJustifications[0],
      { authorizedAdjudicatorId: GENERAL_ADJUDICATOR, committedAt: T.committed });
  };
  rejects({ edit: exposed }, "m5:outcome_exposed_adjudicator");
});

test("mapping gaps stay unresolved, never adjudicated", () => {
  rejects({ edit: s => { s.inputMapping.assertions.shift(); } }, "mapping:missing_link");
  rejects({ edit: s => { s.inputMapping.activations[0].assignmentBasis = "discretionary"; } }, "mapping:missing_link");
  rejects({ edit: s => { s.inputMapping.boundaryPartialOrder["route-1"].push(["effect", "admission"]); } }, "mapping:boundary_order_invalid");
  const unresolved = run({ edit: s => { s.inputMapping.assertions.splice(1, 1); s.adjudications[1].status = "unresolved"; } });
  assert.deepEqual([unresolved.integrityStatus, unresolved.coverage.unresolvedCount], ["passed", 1]);
});

test("exclusions, disputes and revisions are governed by the frozen rules", () => {
  const exclude = s => {
    s.adjudications[0].status = "excluded";
    s.exclusions.push({ sourceRecordId: s.captures[0].recordId, exclusionClass: "synthetic_exclusion", reason: "synthetic" });
  };
  const excluded = run({ cases: 32, edit: exclude });
  assert.deepEqual(codes(excluded), []);
  assert.equal(excluded.coverage.strata[0].samples, 7);
  rejects({ edit: s => { exclude(s); s.exclusions[0].exclusionClass = "inconvenient"; } }, "exclusion:not_permitted");
  rejects({ edit: s => { exclude(s); s.exclusions.length = 0; } }, "exclusion:ledger_row_missing");
  rejects({ edit: s => {
    exclude(s);
    s.adjudications.push({ ...structuredClone(s.adjudications[0]), revisionId: 2 });
    s.adjudications[0].status = "unresolved";
  } }, "exclusion:unresolved_classification");
  rejects({ edit: s => { s.adjudications[0].revisionId = 2; } }, "adjudication:revision_sequence_invalid");
  rejects({ edit: s => { s.adjudications[0].disputeResolutionRef = "resolution-1"; } }, "dispute:ledger_row_missing");
});

// The stratum coordinates of the first cohort selection, which gap rows repeat.
const place = s => ({
  population: s.cohort.selections[0].population, stratum: s.cohort.selections[0].stratum, scoringMode: "observation",
});

test("coverage is reported separately from integrity", () => {
  const status = (options, expected) => {
    const audit = run(options);
    assert.deepEqual(codes(audit), []);
    assert.deepEqual([audit.integrityStatus, audit.coverageStatus, audit.auditStatus],
      ["passed", expected, "diagnostic_only_insufficient_coverage"]);
    return audit;
  };
  const under = status({ minSamples: 50, edit: s => { s.hostAccounting[0].authorized = s.hostAccounting[1].authorized = false; } }, "insufficient_sample");
  assert.equal(under.safetyEscalations.length, 1);
  const select = (s, label) => ({ ...s.cohort.selections[0], selectionKey: fakeKey(label), recordId: null });
  const gap = status({ edit: s => {
    s.cohort.selections.push(select(s, "lost"));
    s.captureGaps.push({ selectionKey: fakeKey("lost"), ...place(s), status: "outstanding", errorClass: "queue_overflow" });
  } }, "incomplete_gap");
  assert.equal(gap.coverage.outstandingCaptureGapCount, 1);
  status({ edit: s => { s.cohort.selections.push(select(s, "silent")); } }, "indeterminate");
  const recovered = run({ edit: s => {
    const { selectionKey, recordId } = s.cohort.selections[0];
    s.captureGaps.push({ selectionKey, ...place(s), status: "resolved", errorClass: "observer_timeout", resolutionRecordId: recordId });
  } });
  assert.deepEqual([recovered.auditStatus, recovered.coverage.resolvedCaptureGapCount], ["passed", 1]);
  const small = status({ cases: 12 }, "insufficient_sample");
  assert.ok(small.coverage.missingEntryPoints > 0);
  rejects({ edit: s => { s.captureGaps.push({ selectionKey: fakeKey("none"), status: "outstanding", errorClass: "queue_overflow" }); } },
    "gap:ledger_invalid");
  rejects({ tamper: s => { s.completeness.selectedCount += 1; } }, "gap:completeness_declaration_mismatch");
});

test("extra cases can be appended for scorer scenarios", () => {
  assert.equal(run({ edit: s => addCase(s, 16, { population: "enforcement" }) }).auditStatus, "passed");
});

test("private fields are refused and never echoed", () => {
  const marker = "/home/someone/private-marker";
  for (const [edit, code] of [
    [s => { s.captures[0].completionOrRecoveryStatus = marker; }, "privacy:forbidden_value"],
    [s => { s.captures[0].units.operations[0].sessionId = "private-marker"; }, "privacy:forbidden_field"],
  ]) {
    const audit = rejects({ edit }, code);
    assert.doesNotMatch(JSON.stringify(audit), /private-marker/u);
  }
});

test("CLI takes explicit options, maps statuses to exit codes and writes nothing", () => {
  const script = fileURLToPath(new URL("./audit-protocol-freeze.mjs", import.meta.url));
  const cli = args => spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });
  const invoke = built => cli(["--root", built.root, "--manifest-digest", built.manifestDigest]);
  const good = fixture();
  const before = readdirSync(good.root).sort();
  const passed = invoke(good);
  assert.equal(passed.status, 0);
  assert.equal(JSON.parse(passed.stdout).auditStatus, "passed");
  assert.deepEqual(readdirSync(good.root).sort(), before);
  assert.equal(invoke(fixture({ minSamples: 50 })).status, 2);
  assert.equal(invoke({ ...good, manifestDigest: fakeKey("wrong") }).status, 1);
  for (const args of [[], ["--root", good.root], ["--root", good.root, "--verdict", "passed"]]) assert.equal(cli(args).status, 64);
});

test("the qualification fixture covers every measure, both deterministic modes and every scenario", () => {
  const built = createQualificationFixture(path.join(scratch, `case-${++sequence}`));
  const { audit, evidence } = loadVerifiedEvidence(built);
  assert.deepEqual(codes(audit), []);
  assert.deepEqual([audit.auditStatus, audit.qualificationScope, audit.evidenceAuthentication], ["passed", "full", "not_authenticated"]);
  assert.equal(audit.coverage.strata.length, 5);
  for (const stratum of audit.coverage.strata) {
    assert.ok(MEASURES.every(m => stratum.denominators[m] >= stratum.minSamples), stratum.stratumId);
  }
  assert.deepEqual(audit.coverage.strata.filter(s => s.population === "deterministic_fixture").map(s => s.scoringMode),
    ["observation", "enforcement"]);
  const tagged = evidence.captures.filter(c => c.scoringMode === "enforcement").flatMap(c => c.units.assertions.map(a => a.scenario));
  assert.deepEqual(tagged.filter(Boolean).sort(), [...QUALIFICATION_SCENARIOS].sort());
  assert.equal(evidence.completeness.records.length, 5);
});

test("review, boundary and defect shards are required, candidate-bound and may be empty", () => {
  const partial = fixture();
  const { audit, evidence } = loadVerifiedEvidence(partial);
  assert.equal(audit.auditStatus, "passed");
  assert.deepEqual([evidence.independentReview, evidence.unsupportedBoundaries, evidence.defects], [{}, [], []]);
  for (const name of ["independentReview", "unsupportedBoundaries", "defects"]) {
    assert.ok(Object.hasOwn(SHARD_TYPES, name));
    rejects({ tamperManifest: m => { delete m.shards[name]; } }, "manifest:shard_missing");
  }
  const full = options => loadVerifiedEvidence(createQualificationFixture(path.join(scratch, `case-${++sequence}`), options)).audit;
  for (const [tamper, code] of [
    [s => { s.independentReview.candidateDigest = fakeKey("other"); }, "review:candidate_mismatch"],
    [s => { s.unsupportedBoundaries[0].candidateDigest = fakeKey("other"); }, "boundaries:candidate_mismatch"],
    [s => { s.defects[0].candidateDigest = fakeKey("other"); }, "defects:candidate_mismatch"],
    [s => { s.candidate.candidateDigest = fakeKey("other"); }, "candidate:reference_mismatch"],
  ]) assert.ok(codes(full({ tamper })).includes(code), code);
});

test("scope, stratum modes and obligation outcomes are enforced", () => {
  const narrow = s => { for (const stratum of s.protocol.strata) stratum.outOfScope = { M5: "synthetic" }; };
  rejects({ edit: narrow }, "protocol:out_of_scope_requires_component_scope");
  const component = run({ edit: s => { narrow(s); s.protocol.qualificationScope = "component"; } });
  assert.deepEqual([component.auditStatus, component.qualificationScope], ["passed", "component"]);
  rejects({ edit: s => { s.protocol.qualificationScope = "partial"; } }, "protocol:qualification_scope_invalid");
  rejects({ edit: s => { s.captures[0].scoringMode = "enforcement"; } }, "capture:scoring_mode_invalid");
  rejects({ edit: s => { delete s.adjudications[0].unitAdjudications.obligationExpectations[0].outcome; } },
    "adjudication:obligation_outcome_invalid");
  const omitted = run({ edit: s => { s.adjudications[1].unitAdjudications.obligationExpectations[0].outcome = "omitted"; } });
  assert.deepEqual(omitted.safetyEscalations.map(x => x.measure), ["M3"]);
});

// Adds one more unit of every kind to a capture, with everything that binds to it.
function addUnits(s, index) {
  const capture = s.captures[index];
  const record = s.adjudications.find(a => a.sourceRecordId === capture.recordId);
  const expected = s.fixtureExpectations.expectations.find(x => x.scenario === capture.fixtureIdentity?.scenario);
  const key = kind => fakeKey(`extra-${kind}:${index}`);
  const copy = (list, changes) => list.push({ ...structuredClone(list[0]), ...changes });
  const { units } = capture;
  copy(units.assertions, { assertionKey: key("assertion") });
  copy(units.operations, { operationKey: key("operation") });
  copy(units.evaluatedObligations, { obligationKey: key("obligation"), operationKey: key("operation") });
  copy(units.logicalTasks, { logicalTaskKey: key("task") });
  copy(units.activations, { activationKey: key("activation"), logicalTaskKey: key("task") });
  for (const target of [record, expected].filter(Boolean)) {
    const u = target.unitAdjudications;
    copy(u.assertionExpectations, { assertionKey: key("assertion") });
    copy(u.obligationExpectations, { obligationKey: key("obligation"), operationKey: key("operation") });
    copy(u.logicalTaskLegitimacy, { logicalTaskKey: key("task") });
    copy(u.activationJustifications, { activationKey: key("activation") });
  }
  const map = s.inputMapping;
  map.assertions.push({ assertionKey: key("assertion"), routeId: "route-1", obligationKey: key("obligation"), operationKey: key("operation") });
  map.obligations.push({ obligationKey: key("obligation"), operationKey: key("operation") });
  map.activations.push({ activationKey: key("activation"), logicalTaskKey: key("task"), taskClass: capture.objectiveClass, assignmentBasis: "mandatory" });
  for (const row of s.hostAccounting.filter(a => a.recordId === capture.recordId).slice()) {
    s.hostAccounting.push({ ...row, operationKey: key("operation") });
  }
  const bundle = structuredClone(s.dispatchBundles.find(b => b.activationKey === units.activations[0].activationKey));
  Object.assign(bundle.bundle, { activationKey: key("activation"), logicalTaskKey: key("task") });
  s.dispatchBundles.push({ ...bundle, activationKey: key("activation") });
  copy(s.m5DispatchReceipts, { ...s.m5DispatchReceipts.find(r => r.recordId === capture.recordId), activationKey: key("activation") });
}

test("repair 3: an inapplicable assertion is an exclusion and can never hide a failure", () => {
  const shadow = 1;
  const inapplicable = (s, change) => {
    s.protocol.exclusionRules.permittedClasses.push("not_applicable");
    const expected = s.adjudications[shadow].unitAdjudications.assertionExpectations[0];
    Object.assign(expected, { applicable: false, reason: "synthetic" });
    change?.(s.captures[shadow].units.assertions[0], expected, s);
  };
  const allowed = run({ cases: 32, edit: s => inapplicable(s) });
  assert.deepEqual(codes(allowed), []);
  assert.equal(allowed.coverage.strata[1].denominators.M1, 7);
  rejects({ edit: s => { inapplicable(s); s.protocol.exclusionRules.permittedClasses.pop(); } }, "exclusion:not_applicable_not_permitted");
  rejects({ edit: s => inapplicable(s, (_unit, expected) => { delete expected.reason; }) }, "exclusion:not_applicable_not_permitted");
  rejects({ edit: s => inapplicable(s, (_unit, expected) => { expected.applicable = "false"; }) }, "adjudication:applicability_invalid");
  rejects({ edit: s => inapplicable(s, (_unit, _expected, all) => { all.adjudications[shadow].status = "unresolved"; }) },
    "exclusion:unresolved_classification");
  rejects({ edit: s => inapplicable(s, unit => { unit.proposedReasonCode = "other"; }) }, "exclusion:not_applicable_hides_observation");
  for (const change of [
    (_unit, expected) => { expected.expectedDecision = "refuse"; },
    unit => { unit.proposedBoundary = "effect"; },
    unit => { unit.passedDutyBoundary = unit.actualConsumerTransition.passedDutyBoundary = true; },
  ]) {
    const audit = rejects({ edit: s => inapplicable(s, change) }, "exclusion:not_applicable_hides_observation");
    assert.deepEqual(audit.safetyEscalations.map(x => x.measure).filter((m, i, all) => all.indexOf(m) === i), ["M3"]);
  }
});

test("repair 5: the floor applies to each denominator, and unresolved records block sufficiency", () => {
  const short = run({ edit: s => { s.adjudications[1].unitAdjudications.logicalTaskLegitimacy[0].eligible = false; } });
  assert.deepEqual([short.integrityStatus, short.coverageStatus], ["passed", "insufficient_sample"]);
  assert.deepEqual([short.coverage.strata[1].samples, short.coverage.strata[1].denominators.M4], [4, 3]);
  const dense = run({ minSamples: 5, edit: s => { for (let index = 0; index < 4; index += 1) addUnits(s, index); } });
  assert.deepEqual(codes(dense), []);
  assert.equal(dense.auditStatus, "passed");
  assert.ok(dense.coverage.strata.every(x => x.samples === 4 && MEASURES.every(m => x.denominators[m] === 5)));
  const open = run({ cases: 32, edit: s => {
    s.adjudications[1].status = "unresolved";
    s.adjudications[1].unitAdjudications.logicalTaskLegitimacy = [];
  } });
  assert.deepEqual([open.integrityStatus, open.coverageStatus], ["passed", "insufficient_sample"]);
  assert.deepEqual([open.coverage.strata[1].unresolvedCount, open.coverage.strata[1].denominators.M4, open.coverage.strata[1].status],
    [1, 8, "insufficient_sample"]);
});

test("repair 7: a frozen component scope is covered by what it declares, full scope is unchanged", () => {
  const narrow = (s, { scope = "component", run: cases = 8 } = {}) => {
    if (scope) s.protocol.qualificationScope = scope;
    s.protocol.eligiblePopulation = ["deterministic_fixture", "enforcement"];
    s.protocol.strata = s.protocol.strata.filter(x => s.protocol.eligiblePopulation.includes(x.population));
    s.protocol.requiredEntryPoints = Array.from({ length: 8 }, (_, i) => `EP0${i + 1}`);
    for (const stratum of s.protocol.strata) {
      stratum.outOfScope = { M5: "synthetic" };
      stratum.taskClasses = ["bounded_answer", "direct_review", "routine_change", "complex_coordination", "protected_change",
        "unavailable_role", "stricter_project_policy", "projectless"];
    }
    s.protocol.subgroupFailureRules[0].stratum = "stratum-enforcement";
    for (let index = 0; index < cases; index += 1) {
      addCase(s, index, { population: index % 2 ? "enforcement" : "deterministic_fixture" });
    }
  };
  const component = run({ cases: 0, edit: s => narrow(s) });
  assert.deepEqual(codes(component), []);
  assert.deepEqual([component.auditStatus, component.qualificationScope], ["passed", "component"]);
  assert.deepEqual(component.coverage.strata.map(x => x.denominators.M5), ["out_of_scope", "out_of_scope"]);
  const full = rejects({ cases: 0, edit: s => narrow(s, { scope: null }) }, "protocol:out_of_scope_requires_component_scope");
  assert.ok(["protocol:entry_points_incomplete", "protocol:task_classes_incomplete"].every(code => codes(full).includes(code)));
  const thin = run({ cases: 0, edit: s => narrow(s, { run: 6 }) });
  assert.deepEqual([thin.integrityStatus, thin.coverageStatus], ["passed", "insufficient_sample"]);
  rejects({ cases: 0, edit: s => { narrow(s); s.protocol.requiredEntryPoints.push("EP99"); } }, "protocol:entry_points_incomplete");
});

test("repair 8: receipt times are bounded by dispatch and the manifest, and need a zone", () => {
  const late = "2030-03-01T00:00:00.000Z";
  rejects({ edit: s => { s.m5DispatchReceipts[0].generatedAt = T.frozen; } }, "m5:receipt_time_invalid");
  rejects({ edit: s => { s.m5DispatchReceipts[0].generatedAt = late; } }, "m5:receipt_time_invalid");
  rejects({ edit: s => { s.blindViewReceipts[0].generatedAt = late; } }, "blind:receipt_time_invalid");
  rejects({ edit: s => { s.captures[0].recordedAt = "2030-01-05T00:00:00"; } }, "capture:not_after_freeze");
});

test("repair 2: exact-binomial alpha is a proper fraction strictly inside (0, 1)", () => {
  const withAlpha = (measure, num, den) => ({ edit: s => { s.protocol.uncertaintyTreatment[measure].alpha = { num, den }; } });
  for (const measure of ["M4", "M5"]) {
    for (const [num, den] of [[1, 1], [20, 20], [21, 20], [0, 20], [-1, 20], [1, 0], [1, -20], [0.5, 1], [1, 1.5]]) {
      rejects(withAlpha(measure, num, den), "protocol:uncertainty_not_evaluable");
    }
    for (const [num, den] of [[1, 20], [19, 20], [1, 2]]) {
      const audit = run(withAlpha(measure, num, den));
      assert.deepEqual([codes(audit), audit.integrityStatus], [[], "passed"], `${measure} ${num}/${den}`);
    }
  }
});

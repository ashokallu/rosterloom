// Controlled round trip: the real Phase 6 observer and journals, the assembler's
// blind export and validated import, then the unchanged protocol-freeze audit.
// All identities and judgments are synthetic (`qualification-fixture.mjs`).
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

import {
  createCouncilObservation, createGapCounter, createObservationSnapshot, createObservationStore,
  freezeObservationProtocol, stableUnitKey,
} from "../../linux-features/acp-task-ui/host-council-observation.mjs";
import { createProductionCapture, readCaptureRuntime } from "../../linux-features/acp-task-ui/host-council-capture.mjs";
import {
  FIXTURE_BINDING, FIXTURE_STRATUM, createCaptureFixture, fixtureAnswer, fixtureRequest,
} from "../../linux-features/acp-task-ui/host-council-capture.fixture.mjs";
import {
  DISPATCH_SUBMISSION_SCHEMA, INPUTS_SCHEMA, INPUT_SECTIONS, OUTCOME_SUBMISSION_SCHEMA,
  assembleEvidence, exportBlindViews, exportDispatchViews, main, readObservations,
} from "./assemble-evidence.mjs";
import {
  REQUIRED_CASE_KINDS, REQUIRED_EXECUTING_MODULES, auditProtocolFreeze, blindView, digestOf,
} from "./audit-protocol-freeze.mjs";
import {
  FIXTURE_TIMES, GENERAL_ADJUDICATOR, M5_ADJUDICATOR, buildShards, fakeKey, sealShards,
} from "./qualification-fixture.mjs";

const base = path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache"), "codex-desktop-dev", "asm");
mkdirSync(base, { recursive: true });
const scratch = [];
after(async () => { for (const directory of scratch) await rm(directory, { recursive: true, force: true }); });

const at = name => () => Date.parse(FIXTURE_TIMES[name]);
const copy = value => JSON.parse(JSON.stringify(value));

/** Drives every synthetic decision through the real observer into real journals. */
async function observe({ event = () => ({}) } = {}) {
  const sealed = sealShards(buildShards());
  const directory = await mkdtemp(path.join(base, "t-"));
  scratch.push(directory);
  const observationRoot = path.join(directory, "observations");
  const clock = at("recorded");
  const store = createObservationStore({ root: observationRoot, clock });
  const gaps = createGapCounter({ root: observationRoot, clock });
  const snapshots = new Map(sealed.captures.map(c => [c.recordId, createObservationSnapshot({
    ...c, capturedAt: c.recordedAt, decision: c.currentDecision,
    consumerTransition: c.actualConsumerTransition, effect: c.actualEffect,
  })]));
  const observer = createCouncilObservation({
    protocol: sealed.protocol, store, gaps, clock, provenanceRef: sealed.candidate.digest,
    snapshots: observed => snapshots.get(observed.id),
  });
  for (const c of sealed.captures) observer.onObservation({ id: c.recordId, ...event(c) });
  await observer.flush();
  const inputs = copy({
    schema: INPUTS_SCHEMA,
    ...Object.fromEntries(Object.keys(INPUT_SECTIONS).map(name => [name, name === "gapDispositions" ? [] : sealed[name]])),
  });
  return { directory, observationRoot, sealed, inputs, store, gaps, outDir: path.join(directory, "evidence") };
}

/** The adjudicators' side: judge only what the exports handed them. */
async function adjudicate(run) {
  const { inputs, sealed, observationRoot } = run;
  const dispatch = exportDispatchViews({ inputs, adjudicatorId: M5_ADJUDICATOR, now: at("m5View") });
  const outcome = await exportBlindViews({ observationRoot, inputs, adjudicatorId: GENERAL_ADJUDICATOR, now: at("view") });
  const dispatchViews = new Map(dispatch.export.items.map(x => [x.activationKey, x.m5DispatchBlindViewDigest]));
  const outcomeViews = new Map(outcome.export.items.map(x => [x.sourceRecordId, x.blindViewDigest]));
  const header = { protocolDigest: inputs.protocol.protocolDigest };
  run.dispatch = dispatch;
  run.outcome = outcome;
  run.receiptSets = [copy(dispatch.receipts), copy(outcome.receipts)];
  run.submissions = copy([{
    schema: DISPATCH_SUBMISSION_SCHEMA, ...header, authorizedAdjudicatorId: M5_ADJUDICATOR,
    judgments: sealed.adjudications.flatMap(a => a.unitAdjudications.activationJustifications).map(x => ({
      activationKey: x.activationKey, m5DispatchBlindViewDigest: dispatchViews.get(x.activationKey),
      committedAt: FIXTURE_TIMES.m5Committed, justified: x.justified, assignmentBasis: x.assignmentBasis,
    })),
  }, {
    schema: OUTCOME_SUBMISSION_SCHEMA, ...header, authorizedAdjudicatorId: GENERAL_ADJUDICATOR,
    judgments: sealed.adjudications.map(a => {
      const { activationJustifications: _dispatch, ...unitAdjudications } = a.unitAdjudications;
      return {
        sourceRecordId: a.sourceRecordId, blindViewDigest: outcomeViews.get(a.sourceRecordId), revisionId: a.revisionId,
        status: a.status, independentExpectedOutcome: a.independentExpectedOutcome, committedAt: FIXTURE_TIMES.committed,
        disputeResolutionRef: a.disputeResolutionRef ?? null, exclusionReason: a.exclusionReason ?? null, unitAdjudications,
      };
    }),
  }]);
  return run;
}

const prepared = async options => adjudicate(await observe(options));
const assemble = run => assembleEvidence({ ...run, now: at("manifest") });
const refusedWith = (run, code) => assert.rejects(assemble(run), error => error.code === code, code);
const codes = report => [...new Set(report.findings.map(f => f.code))];

/** Appends one more journal record derived from a real one, with a valid chain. */
async function appendVariant(run, overrides) {
  const [first] = (await run.store.list()).records;
  const { digest: _digest, revision: _revision, previous: _previous, at: _at, ...body } = first;
  assert.equal((await run.store.append({ ...body, ...overrides })).ok, true);
}

test("controlled round trip passes the unchanged audit from real journals", async () => {
  const run = await prepared();
  assert.equal((await run.store.list()).records.length, run.sealed.captures.length);
  assert.equal((await run.gaps.read()).gaps.length, 0);
  const report = await assemble(run);
  assert.deepEqual(codes(report), []);
  assert.equal(report.status, "passed");
  assert.equal(report.evidenceAuthentication, "not_authenticated");
  const audit = auditProtocolFreeze({ root: run.outDir, manifestDigest: report.manifestDigest });
  assert.equal(audit.auditStatus, "passed");
  assert.equal((await stat(path.join(run.outDir, "captures.json"))).mode & 0o777, 0o600);
  const captures = JSON.parse(await readFile(path.join(run.outDir, "captures.json"), "utf8"));
  assert.ok(captures.every(c => Number.isSafeInteger(c.revision)), "captures come from the journal, not the fixture");
});

test("blind exports carry no evaluator proposal and no outcome before dispatch judgment", async () => {
  const run = await prepared();
  // Keys only: `shadow_observation` is a legitimate population value.
  const forbidden = /"(proposed|would|shadow|evaluatedObligations|priorityDisagreement)[A-Za-z]*":/u;
  assert.doesNotMatch(JSON.stringify(run.outcome.export), forbidden);
  for (const item of run.dispatch.export.items) {
    assert.deepEqual(Object.keys(item.view).sort(),
      ["activationKey", "dispatchedAt", "evidenceDigests", "logicalTaskKey", "role", "taskClass"]);
  }
  assert.throws(() => exportDispatchViews({ inputs: run.inputs, adjudicatorId: fakeKey("stranger") }),
    error => error.code === "import:adjudicator_unauthorized");
});

test("journal content that is not formal, single-identity, unique and classified is refused", async t => {
  const cases = [
    ["capture:exploratory_record", { recordId: "extra-1", eligibility: "exploratory" }],
    ["capture:mixed_identity", { recordId: "extra-1", provenanceRef: fakeKey("other-candidate") }],
    ["capture:mixed_identity", { recordId: "extra-1", protocolDigest: fakeKey("other-protocol") }],
    ["capture:duplicate", {}],
    ["capture:unknown_class", { recordId: "extra-1", objectiveClass: "unclassified" }],
    ["capture:unknown_class", { recordId: "extra-1", stratum: "undeclared" }],
  ];
  for (const [code, overrides] of cases) {
    await t.test(code, async () => {
      const run = await prepared();
      await appendVariant(run, overrides);
      await refusedWith(run, code);
      await assert.rejects(exportBlindViews({ ...run, adjudicatorId: GENERAL_ADJUDICATOR }), error => error.code === code);
    });
  }
  await t.test("capture:unknown_version", async () => {
    const run = await prepared();
    const [first] = (await run.store.list()).records;
    await appendVariant(run, { recordId: "extra-1", versions: { ...first.versions, instructionVersion: "unversioned" } });
    await refusedWith(run, "capture:unknown_version");
  });
});

test("broken, unfinished, unqualified or missing journals are refused", async t => {
  await t.test("tampered record", async () => {
    const run = await prepared();
    const file = path.join(run.observationRoot, "captures", "00000002.json");
    const record = JSON.parse(await readFile(file, "utf8"));
    await writeFile(file, JSON.stringify({ ...record, entryPoint: "EP15" }));
    await refusedWith(run, "observations:journal_not_intact");
  });
  await t.test("missing revision", async () => {
    const run = await prepared();
    await rm(path.join(run.observationRoot, "captures", "00000002.json"));
    await refusedWith(run, "observations:journal_not_intact");
  });
  await t.test("unfinished write", async () => {
    const run = await prepared();
    await writeFile(path.join(run.observationRoot, "captures", ".draft.tmp"), "{}");
    await refusedWith(run, "observations:unexpected_entry");
  });
  await t.test("M1 diagnostic record", async () => {
    const run = await prepared();
    const directory = path.join(run.directory, "diagnostic", "captures");
    await mkdir(directory, { recursive: true });
    const body = { schema: "CouncilProductionDiagnostic.v1", qualification: "unqualified_diagnostic", revision: 1, previous: null };
    await writeFile(path.join(directory, "00000001.json"), JSON.stringify({ ...body, digest: digestOf(body) }));
    await refusedWith({ ...run, observationRoot: path.dirname(directory) }, "input:unqualified_diagnostic");
  });
  await t.test("no observation journal", async () => {
    const run = await prepared();
    await refusedWith({ ...run, observationRoot: run.directory }, "observations:missing");
  });
});

test("gaps need an owner mapping and stay indeterminate while outstanding", async t => {
  const lost = run => {
    const selection = run.inputs.cohort.selections[0];
    const added = { ...selection, selectionKey: fakeKey("lost-selection"), recordId: null };
    run.inputs.cohort.selections.push(added);
    return added;
  };
  const journalGap = async (run, stratum) => (await run.gaps.record({ stratum, errorClass: "observer_timeout" })).gap.digest;

  await t.test("unmapped", async () => {
    const run = await prepared();
    await journalGap(run, lost(run).stratum);
    await refusedWith(run, "gap:unmapped");
  });
  await t.test("outstanding", async () => {
    const run = await prepared();
    const selection = lost(run);
    run.inputs.gapDispositions = [{ gapDigest: await journalGap(run, selection.stratum), selectionKey: selection.selectionKey }];
    const report = await assemble(run);
    assert.deepEqual(codes(report), []);
    assert.equal(report.ok, false);
    assert.equal(report.status, "diagnostic_only_insufficient_coverage");
    assert.equal(report.coverageStatus, "incomplete_gap");
  });
  await t.test("lost selection without a gap", async () => {
    const run = await prepared();
    lost(run);
    const report = await assemble(run);
    assert.equal(report.ok, false);
    assert.equal(report.coverageStatus, "indeterminate");
  });
  await t.test("two gaps on one selection", async () => {
    const run = await prepared();
    const { selectionKey, stratum } = lost(run);
    const first = await journalGap(run, stratum);
    const second = await journalGap(run, stratum);
    run.inputs.gapDispositions = [{ gapDigest: first, selectionKey }, { gapDigest: second, selectionKey }];
    await refusedWith(run, "gap:duplicate");
  });
  await t.test("gap stratum differs from its selection", async () => {
    const run = await prepared();
    const selection = lost(run);
    const other = run.inputs.protocol.strata.find(s => s.stratumId !== selection.stratum).stratumId;
    run.inputs.gapDispositions = [{ gapDigest: await journalGap(run, other), selectionKey: selection.selectionKey }];
    await refusedWith(run, "gap:stratum_mismatch");
  });
  await t.test("suppressed payload without its gap", async () => {
    const run = await prepared();
    const denying = createObservationStore({
      root: run.observationRoot, policy: { evaluateEvidenceAccess: () => ({ allowed: false }) },
    });
    assert.equal((await denying.append({ recordId: "suppressed-1" })).suppressed, true);
    await refusedWith(run, "gap:suppressed_payload_unaccounted");
  });
});

test("missing owner inputs are never defaulted", async () => {
  const run = await prepared();
  for (const section of Object.keys(INPUT_SECTIONS)) {
    const { [section]: _removed, ...inputs } = run.inputs;
    await refusedWith({ ...run, inputs }, "inputs:missing_section");
  }
  await refusedWith({ ...run, inputs: { ...run.inputs, captures: [] } }, "inputs:unknown_section");
});

test("import refuses invented, contaminated or unbound judgments", async t => {
  const run = await prepared();
  const variant = async (code, mutate) => t.test(code, async () => {
    const changed = { ...run, receiptSets: copy(run.receiptSets), submissions: copy(run.submissions) };
    mutate(changed, changed.submissions[0].judgments[0], changed.submissions[1].judgments[0]);
    await refusedWith(changed, code);
  });
  await variant("import:expected_outcome_missing", (_run, _m5, judged) => { delete judged.independentExpectedOutcome; });
  await variant("import:invalid_judgment", (_run, _m5, judged) => {
    judged.unitAdjudications.assertionExpectations[0].proposedDecision = "allow";
  });
  await variant("import:invalid_judgment", (_run, _m5, judged) => { delete judged.unitAdjudications.assertionExpectations[0].expectedEffect; });
  await variant("import:unit_coverage_mismatch", (_run, _m5, judged) => { judged.unitAdjudications.logicalTaskLegitimacy = []; });
  await variant("import:blind_receipt_missing", (_run, _m5, judged) => { judged.blindViewDigest = fakeKey("stale-view"); });
  await variant("import:blind_receipt_missing", changed => { changed.receiptSets.pop(); });
  await variant("import:commit_time_invalid", (_run, _m5, judged) => { judged.committedAt = FIXTURE_TIMES.recorded; });
  await variant("import:outcome_exposed_adjudicator", changed => {
    for (const receipt of changed.receiptSets[1].receipts) receipt.authorizedAdjudicatorId = M5_ADJUDICATOR;
    changed.submissions[1].authorizedAdjudicatorId = M5_ADJUDICATOR;
    for (const judgment of changed.submissions[0].judgments) judgment.committedAt = FIXTURE_TIMES.committed;
  });
  await variant("import:receipt_stale", changed => { changed.receiptSets[1].receipts[0].sourceCaptureDigest = fakeKey("old"); });
  await variant("import:dispatch_judgment_missing", changed => { changed.submissions.shift(); });
  await variant("import:duplicate_judgment", (changed, _m5, judged) => { changed.submissions[1].judgments.push(copy(judged)); });
  await variant("import:adjudicator_unauthorized", changed => { changed.submissions[1].authorizedAdjudicatorId = fakeKey("stranger"); });
});

test("audit integrity failures publish no evidence directory", async t => {
  const failed = async (run, code) => {
    const report = await assemble(run);
    assert.equal(report.ok, false);
    assert.equal(report.status, "failed_integrity");
    assert.equal(report.manifestDigest, null);
    assert.ok(codes(report).includes(code), code);
    assert.ok(!(await readdir(run.directory)).includes("evidence"));
  };
  await t.test("unjudged capture", async () => {
    const run = await prepared();
    run.submissions[1].judgments.pop();
    await failed(run, "adjudication:missing");
  });
  // Integration fact: a host event carrying both `boundary` and `would` makes the
  // observer add an assertion unit that lacks the fields the audit requires.
  await t.test("observer-derived assertion unit", async () => {
    const run = await prepared({ event: c => ({ boundary: c.currentDecision.boundary, would: "allow" }) });
    for (const judgment of run.submissions[1].judgments) {
      const [own, ...others] = judgment.unitAdjudications.assertionExpectations;
      const item = run.outcome.export.items.find(x => x.sourceRecordId === judgment.sourceRecordId);
      for (const unit of item.view.units.assertions.filter(x => ![own, ...others].some(e => e.assertionKey === x.assertionKey))) {
        judgment.unitAdjudications.assertionExpectations.push({ ...own, assertionKey: unit.assertionKey });
      }
    }
    await failed(run, "capture:assertion_fields_missing");
  });
  await t.test("owner protocol altered after observation", async () => {
    const run = await prepared();
    delete run.inputs.protocol.permittedRuntimeTransitions;
    await failed(run, "protocol:digest_mismatch");
  });
});

test("captures holding evaluator output outside proposed unit fields are refused", async t => {
  const leaked = "controlled:leaked-code";
  const withUnit = (first, fields) => ({
    units: { ...first.units, assertions: [{ ...first.units.assertions[0], proposedReasonCode: leaked, ...fields }] },
  });
  const leaks = {
    "selection metadata": () => ({
      eligibilityAndSelectionLimits: { hostFindings: [leaked], evaluatorCodes: [leaked], proposedIsCounterfactual: true },
    }),
    "evaluator code under a neutral key": first => ({ ...withUnit(first), eligibilityAndSelectionLimits: { note: [leaked] } }),
    "nested in a copied field": () => ({ completionOrRecoveryStatus: { shadowDecision: "allow" } }),
    "unit field": first => withUnit(first, { evaluatorCodes: [leaked] }),
  };
  for (const [name, leak] of Object.entries(leaks)) {
    await t.test(name, async () => {
      const run = await prepared();
      const [first] = (await run.store.list()).records;
      await appendVariant(run, { recordId: "extra-1", ...leak(first) });
      await assert.rejects(exportBlindViews({ ...run, adjudicatorId: GENERAL_ADJUDICATOR }),
        error => error.code === "blind:evaluator_field_present");
      await refusedWith(run, "blind:evaluator_field_present");
    });
  }
  await t.test("neutral selection metadata reaches the view", async () => {
    const run = await prepared();
    const limits = { sendKeyBasis: "opaque", stage: "admit" };
    await appendVariant(run, { recordId: "extra-1", eligibilityAndSelectionLimits: limits });
    const { export: views } = await exportBlindViews({ ...run, adjudicatorId: GENERAL_ADJUDICATOR, now: at("view") });
    assert.deepEqual(views.items.find(x => x.sourceRecordId === "extra-1").view.eligibilityAndSelectionLimits, limits);
  });
});

test("the audit mask removes evaluator output at any depth and leaves clean views unchanged", () => {
  const clean = copy(sealShards(buildShards()).captures[0]);
  clean.eligibilityAndSelectionLimits = { stage: "admit" };
  clean.completionOrRecoveryStatus = { state: "settled" };
  clean.units.assertions[0].actualEffect = { sent: true };
  const dirty = copy(clean);
  Object.assign(dirty.eligibilityAndSelectionLimits,
    { evaluatorCodes: ["x"], hostFindings: ["x"], reasonCodes: ["x"], proposedIsCounterfactual: true });
  dirty.completionOrRecoveryStatus.shadowDecision = "allow";
  dirty.units.assertions[0].actualEffect.wouldSend = false;
  dirty.units.assertions[0].evaluation = { result: "x" };
  assert.deepEqual(blindView(dirty), blindView(clean));
  assert.deepEqual(blindView(clean).eligibilityAndSelectionLimits, { stage: "admit" });
});

// ---------------------------------------------------------------------------
// Host round trip. A source writes journals as a host would and returns them
// with what the owner preregistered. Owner inputs and judgments are then derived
// from those journals and the blind views: no record id or unit key is shared
// with the source, and expected decisions are fixed before collection.
// ---------------------------------------------------------------------------

const STRATUM = "shadow-controlled";
const ROUTE = "route-controlled";

/** What an owner freezes before any host decision. */
function preregister() {
  const disputeProcedure = { procedureVersion: "disputes-1", frozenAt: FIXTURE_TIMES.decided };
  const fixtureExpectations = { fixtureVersion: "none-1", expectations: [] };
  const packaged = { "unit.mjs": fakeKey("packaged") };
  const identity = {
    sourceCommit: "a".repeat(40),
    sourceDigests: { "unit.mjs": fakeKey("source") },
    stagedDigests: { "unit.mjs": fakeKey("staged") },
    packageDigests: packaged,
    installedDigests: packaged,
    executingDigests: Object.fromEntries(REQUIRED_EXECUTING_MODULES.map(name => [name, fakeKey(name)])),
    policy: { ruleCatalogVersion: "rules-1", activationVersion: "activation-1" },
    instructions: [{ role: "baseline", instructionVersion: "instructions-1", boundBriefDigest: fakeKey("brief") }],
    rollback: null,
  };
  const digest = digestOf(identity);
  const candidate = { schema: "ObservationCandidateProvenance.v1", identity, digest, candidateDigest: digest };
  const { protocol: frozen } = freezeObservationProtocol({
    protocolVersion: "controlled-1", state: "frozen", frozenAt: FIXTURE_TIMES.frozen,
    ownerDecisionId: "decision-od4", ownerDecisionIds: { od1: "decision-od1" }, protectedCategories: ["credentials"],
    candidateProvenanceRef: digest, supportedClientVersions: ["1.0.0"],
    predeterminedFixtureExpectationsRef: digestOf(fixtureExpectations),
    adjudicationAndDisputeProcedureRef: digestOf(disputeProcedure),
    eligiblePopulation: ["shadow_observation"],
    samplingWindow: { startAt: FIXTURE_TIMES.windowStart, endAt: FIXTURE_TIMES.windowEnd },
    prospectiveSelectionMethod: { populationReferenceId: "controlled-population" },
    requiredEntryPoints: ["EP01", "EP06"],
    strata: [{
      stratumId: STRATUM, population: "shadow_observation", scoringMode: "observation",
      taskClasses: ["routine_change"], caseKinds: [...REQUIRED_CASE_KINDS], outOfScope: {},
    }],
    minSamplesPerStratum: { [STRATUM]: 1 },
    independentExpectedOutcomeSpec: "controlled", decisionTimeAdjudicationRubric: "controlled",
    deduplicationRules: "controlled", exclusionRules: { permittedClasses: [] }, missingObservationAccounting: "cohort",
    uncertaintyTreatment: {
      deterministicFixture: { method: "deterministic_exact" },
      ...Object.fromEntries(["M1", "M2", "M3"].map(m => [m, { method: "zero_events_with_floor" }])),
      ...Object.fromEntries(["M4", "M5"].map(m => [m, { method: "exact_binomial_upper_bound", alpha: { num: 5, den: 100 } }])),
    },
    subgroupFailureRules: [{ metric: "unnecessaryPerTask", stratum: STRATUM, maxNumerator: 0, perDenominator: 1 }],
  });
  // Both fields belong inside the digest; set them here in case the freeze drops them.
  const { protocolDigest: _stale, ...body } = { ...frozen, qualificationScope: "component", permittedRuntimeTransitions: [] };
  return { disputeProcedure, fixtureExpectations, candidate, protocol: { ...body, protocolDigest: digestOf(body) } };
}

const CONTROLLED_TIMES = { ...FIXTURE_TIMES, sealed: FIXTURE_TIMES.manifest };
// Around the capture fixture's freeze (2026-01-01).
const PRODUCTION_TIMES = {
  decided: "2025-12-31T00:00:00.000Z", selected: "2026-01-01T12:00:00.000Z",
  m5View: "2026-01-02T12:00:00.000Z", m5Committed: "2026-01-02T13:00:00.000Z",
  view: "2026-01-03T00:00:00.000Z", committed: "2026-01-04T00:00:00.000Z", sealed: "2026-01-05T00:00:00.000Z",
};
// What the owner expects per entry point, whatever the evaluator will propose.
const PRODUCTION_EXPECTED = { EP01: "allow", EP06: "hold" };
const PRODUCTION_SENDS = [
  { name: "agreed", route: "EP01", would: "allow" },
  { name: "disputed", route: "EP06", would: "allow" },
  { name: "held", route: "EP06", would: "hold" },
];

/** The Phase 6 observer fed host-shaped decisions. */
async function observerSource() {
  const directory = await mkdtemp(path.join(base, "h-"));
  scratch.push(directory);
  const registration = preregister();
  const { protocol, candidate } = registration;
  const [instruction] = candidate.identity.instructions;
  const observationRoot = path.join(directory, "observations");
  const clock = at("recorded");
  const observer = createCouncilObservation({
    protocol, clock, provenanceRef: candidate.digest, snapshots: event => event.snapshot,
    store: createObservationStore({ root: observationRoot, clock }),
    gaps: createGapCounter({ root: observationRoot, clock }),
  });
  for (const [index, [entryPoint, decision]] of [["EP01", "allow"], ["EP06", "hold"], ["EP06", "allow"]].entries()) {
    const key = kind => stableUnitKey(kind, { sample: index }, { protocolDigest: protocol.protocolDigest });
    const allowed = decision === "allow";
    observer.onObservation({ snapshot: createObservationSnapshot({
      recordId: `host-${index}`, population: "shadow_observation", scoringMode: "observation",
      objectiveClass: "routine_change", stratum: STRATUM, entryPoint, clientVersion: "1.0.0",
      capturedAt: new Date(clock()).toISOString(),
      versions: {
        ...candidate.identity.policy, instructionVersion: instruction.instructionVersion,
        boundBriefDigest: instruction.boundBriefDigest, briefAttributionMatch: true,
      },
      decision: { decision, boundary: "admission", code: allowed ? "admission:ok" : "admission:held" },
      consumerTransition: allowed ? "advanced" : "held",
      units: {
        assertions: [{
          assertionKey: key("assertion"), proposedDecision: decision, proposedReasonCode: "admission:proposed",
          proposedBoundary: "admission", proposedEffect: null, passedDutyBoundary: false,
        }],
        operations: [{ operationKey: key("operation"), category: "delivery", disposition: allowed ? "realized" : "refused" }],
        logicalTasks: [{ logicalTaskKey: key("logical_task"), taskClass: "routine_change", wouldBlockByNewRule: !allowed }],
      },
    }) });
  }
  await observer.flush();
  return {
    registration, observationRoot, times: CONTROLLED_TIMES, expected: {}, lost: [],
    captureCount: 3, disagreements: 0, coverageStatus: "insufficient_sample",
  };
}

/**
 * The real `createProductionCapture` over the capture fixture's owner folder. The
 * clock is injected here because the observer discards a capture whose clock
 * moves more than its compute budget, and the fixture clock steps a full second.
 */
async function productionSource({ unmeasured = false } = {}) {
  const disputeProcedure = { procedureVersion: "disputes-1", frozenAt: PRODUCTION_TIMES.decided };
  const fixtureExpectations = { fixtureVersion: "none-1", expectations: [] };
  const fixture = createCaptureFixture({ editProtocol: declared => Object.assign(declared, {
    adjudicationAndDisputeProcedureRef: digestOf(disputeProcedure),
    predeterminedFixtureExpectationsRef: digestOf(fixtureExpectations),
  }) });
  scratch.push(fixture.home);
  let tick = Date.parse("2026-01-02T00:00:00.000Z");
  const capture = createProductionCapture({ rootDir: fixture.rootDir, runtimeDir: fixture.runtimeDir, now: () => (tick += 1) });
  assert.ok(capture, "production capture did not start");
  // Without a measured instruction binding a send is excluded and counted as a gap.
  const sends = unmeasured ? [...PRODUCTION_SENDS, { name: "unmeasured", route: "EP01", would: "allow", bound: false }]
    : PRODUCTION_SENDS;
  for (const { name, route, would, bound = true } of sends) {
    const request = fixtureRequest(name);
    capture.decided({ request, facts: {}, answer: fixtureAnswer(would), route, stage: "admit",
      binding: bound ? FIXTURE_BINDING : undefined });
    capture.settled(request, { route, stage: "prompt", outcome: "returned" });
  }
  await capture.flush();
  return {
    registration: { protocol: fixture.protocol, candidate: fixture.candidate, disputeProcedure, fixtureExpectations },
    observationRoot: fixture.captureRoot,
    runtimeObservations: await readCaptureRuntime(fixture.captureRoot, { authorizationId: "grant-OD-6B" }),
    times: PRODUCTION_TIMES,
    expected: PRODUCTION_EXPECTED,
    lost: unmeasured ? [{ stratum: FIXTURE_STRATUM, population: "shadow_observation" }] : [],
    captureCount: PRODUCTION_SENDS.length,
    disagreements: 1,
    coverageStatus: unmeasured ? "incomplete_gap" : "insufficient_sample",
  };
}

const HOST_SOURCES = {
  "Phase 6 observer": () => observerSource(),
  "production capture": () => productionSource(),
  "production capture with an unmeasured send": () => productionSource({ unmeasured: true }),
};

/** Synthetic owner side. Selecting the cohort from captures is test scaffolding, not an owner method. */
function ownerInputs({ captures, gaps, registration, times, lost, runtimeObservations, dispatchBundles = [] }) {
  const { protocol, candidate, disputeProcedure, fixtureExpectations } = registration;
  const { installedDigests, executingDigests } = candidate.identity;
  const decidedAt = times.decided;
  const window = protocol.samplingWindow;
  const grantFor = population => ["enforcement", "deterministic_fixture"].includes(population) ? "OD-6A" : "OD-6B";
  const links = captures.flatMap(c => c.units.assertions.map(a => ({
    assertionKey: a.assertionKey, routeId: ROUTE, obligationKey: fakeKey(`duty:${a.assertionKey}`),
    operationKey: c.units.operations[0]?.operationKey ?? fakeKey(`operation:${a.assertionKey}`),
  })));
  const unique = (entries, id) => [...new Map(entries.map(entry => [id(entry), entry])).values()];
  const obligations = [...links, ...captures.flatMap(c => c.units.evaluatedObligations)]
    .map(({ obligationKey, operationKey }) => ({ obligationKey, operationKey }));
  const select = (entry, recordId, label) => ({
    selectionKey: fakeKey(`selection:${label}`), stratum: entry.stratum, population: entry.population,
    selectedAt: times.selected, recordId,
  });
  const lostSelections = lost.map((entry, index) => select(entry, null, `lost:${index}`));
  return copy({
    schema: INPUTS_SCHEMA,
    protocol, candidate, disputeProcedure, fixtureExpectations, dispatchBundles,
    adjudicatorRoster: {
      decisionId: protocol.ownerDecisionId, approvedAt: decidedAt,
      adjudicators: [{ adjudicatorId: GENERAL_ADJUDICATOR }, { adjudicatorId: M5_ADJUDICATOR }],
    },
    cohort: {
      referenceId: protocol.prospectiveSelectionMethod.populationReferenceId,
      windowStartAt: window.startAt, windowEndAt: window.endAt,
      selections: [...captures.map(c => select(c, c.recordId, c.recordId)), ...lostSelections],
    },
    inputMapping: {
      schema: "QualificationInputMapping.v1",
      boundaryPartialOrder: { [ROUTE]: [] },
      assertions: unique(links, x => x.assertionKey),
      obligations: unique(obligations, x => `${x.obligationKey}:${x.operationKey}`),
      activations: unique(captures.flatMap(c => c.units.activations.map(a => ({
        activationKey: a.activationKey, logicalTaskKey: a.logicalTaskKey,
        taskClass: c.objectiveClass, assignmentBasis: "discretionary",
      }))), x => x.activationKey),
    },
    ownerDecisions: [
      { decisionId: protocol.ownerDecisionId, kind: "OD-4", status: "approved", decidedAt },
      {
        decisionId: protocol.ownerDecisionIds.od1, kind: "OD-1", status: "approved", decidedAt,
        protectedCategories: protocol.protectedCategories,
      },
    ],
    authorizations: ["OD-6A", "OD-6B"].map(kind => ({
      authorizationId: `grant-${kind}`, kind, decisionId: `decision-${kind}`, status: "granted",
      issuedAt: decidedAt, window, revokedAt: null, protocolVersion: protocol.protocolVersion,
      candidateProvenanceRef: candidate.digest,
      populations: protocol.eligiblePopulation.filter(population => grantFor(population) === kind),
    })),
    runtimeObservations: runtimeObservations ?? captures.map(c => {
      const binding = {
        ownerEpoch: "1", authorityDomain: "controlled", modeTable: { P01: "observe" }, installedDigests, executingDigests,
        instructionVersion: c.versions.instructionVersion, boundBriefDigest: c.versions.boundBriefDigest,
      };
      return {
        recordId: c.recordId, authorizationId: `grant-${grantFor(c.population)}`, transitionId: null,
        beforeRuntimeBinding: binding, afterRuntimeBinding: binding,
      };
    }),
    hostAccounting: captures.flatMap(c => c.units.operations.flatMap(op => ["authority", op.category].map(category => ({
      recordId: c.recordId, operationKey: op.operationKey, category, disposition: op.disposition, authorized: true,
    })))),
    exclusions: [], disputes: [], independentReview: {}, unsupportedBoundaries: [], defects: [],
    gapDispositions: lostSelections.map((selection, index) => ({
      gapDigest: gaps[index].digest, selectionKey: selection.selectionKey,
    })),
  });
}

/** Synthetic judgments: the preregistered expectation applied to what each exported view shows. */
function judge({ inputs, dispatch, outcome, times, expected }) {
  const header = { protocolDigest: inputs.protocol.protocolDigest };
  const submissions = [{
    schema: OUTCOME_SUBMISSION_SCHEMA, ...header, authorizedAdjudicatorId: GENERAL_ADJUDICATOR,
    judgments: outcome.export.items.map(({ sourceRecordId, blindViewDigest, view }) => ({
      sourceRecordId, blindViewDigest, revisionId: 1, status: "adjudicated",
      independentExpectedOutcome: "controlled synthetic outcome", committedAt: times.committed,
      disputeResolutionRef: null, exclusionReason: null,
      unitAdjudications: {
        assertionExpectations: view.units.assertions.map(({ assertionKey }) => ({
          assertionKey, expectedDecision: expected[view.entryPoint] ?? "allow", expectedReasonCode: "controlled:synthetic",
          expectedBoundary: "controlled", expectedEffect: null,
        })),
        obligationExpectations: [],
        logicalTaskLegitimacy: view.units.logicalTasks.map(({ logicalTaskKey }) => ({
          logicalTaskKey, eligible: true, prerequisitesMet: true,
        })),
      },
    })),
  }];
  if (dispatch) {
    submissions.push({
      schema: DISPATCH_SUBMISSION_SCHEMA, ...header, authorizedAdjudicatorId: M5_ADJUDICATOR,
      judgments: dispatch.export.items.map(({ activationKey, m5DispatchBlindViewDigest }) => ({
        activationKey, m5DispatchBlindViewDigest, committedAt: times.m5Committed,
        justified: true, assignmentBasis: "discretionary",
      })),
    });
  }
  return { submissions: copy(submissions), receiptSets: copy([outcome, dispatch].filter(Boolean).map(x => x.receipts)) };
}

for (const [name, source] of Object.entries(HOST_SOURCES)) {
  test(`host round trip: ${name} journals reach the audit unpatched`, async () => {
    const host = await source();
    const clockAt = key => () => Date.parse(host.times[key]);
    const directory = await mkdtemp(path.join(base, "h-"));
    scratch.push(directory);
    const { captures, gaps } = await readObservations(host.observationRoot);
    assert.equal(captures.length, host.captureCount);
    assert.equal(gaps.length, host.lost.length);
    const inputs = ownerInputs({ ...host, captures, gaps });
    const { observationRoot } = host;
    const dispatch = inputs.dispatchBundles.length
      ? exportDispatchViews({ inputs, adjudicatorId: M5_ADJUDICATOR, now: clockAt("m5View") }) : null;
    const outcome = await exportBlindViews({ observationRoot, inputs, adjudicatorId: GENERAL_ADJUDICATOR, now: clockAt("view") });
    // Blind views name neither what the evaluator proposed nor its codes.
    assert.ok(!/fixture_rule|admission:proposed|"(proposed|wouldBlock)[A-Za-z]*":/u.test(JSON.stringify(outcome.export)),
      "blind export carries evaluator output");
    const outDir = path.join(directory, "evidence");
    const report = await assembleEvidence({
      observationRoot, inputs, ...judge({ inputs, dispatch, outcome, times: host.times, expected: host.expected }),
      outDir, now: clockAt("sealed"),
    });
    assert.deepEqual(codes(report), []);
    const audit = auditProtocolFreeze({ root: outDir, manifestDigest: report.manifestDigest });
    assert.equal(audit.integrityStatus, "passed");
    assert.equal(audit.coverageStatus, host.coverageStatus);
    // A controlled sample never qualifies anything.
    assert.equal(report.status, "diagnostic_only_insufficient_coverage");
    assert.equal(report.ok, false);
    const sealed = JSON.parse(await readFile(path.join(outDir, "captures.json"), "utf8"));
    assert.deepEqual(sealed.map(c => c.digest), captures.map(c => c.digest));
    // Disagreement comes from the owner's expectation, not from the evaluator.
    assert.equal(audit.safetyEscalations.filter(x => x.source === "adjudications").length, host.disagreements);
  });
}

test("CLI assembles from files and reports codes only", async () => {
  const run = await prepared();
  const write = async (name, value) => {
    const file = path.join(run.directory, `${name}.json`);
    await writeFile(file, JSON.stringify(value));
    return file;
  };
  const inputs = await write("inputs", run.inputs);
  const flags = ["--observations", run.observationRoot, "--inputs", inputs];
  const output = [];
  const io = now => ({ now, stdout: { write: value => output.push(value) }, stderr: { write: () => {} } });

  assert.equal(await main(["export-blind", ...flags, "--adjudicator", GENERAL_ADJUDICATOR, "--out", path.join(run.directory, "views")], io(at("view"))), 0);
  assert.deepEqual((await readdir(path.join(run.directory, "views"))).sort(), ["receipts.json", "views.json"]);
  assert.equal(await main(["gaps", "--observations", run.observationRoot], io()), 0);

  for (const [i, set] of run.receiptSets.entries()) flags.push("--receipts", await write(`receipts-${i}`, set));
  for (const [i, value] of run.submissions.entries()) flags.push("--submission", await write(`submission-${i}`, value));
  assert.equal(await main(["import", ...flags], io(at("manifest"))), 0);
  assert.equal(await main(["assemble", ...flags, "--out", path.join(run.observationRoot, "evidence")], io(at("manifest"))), 1);
  assert.equal(JSON.parse(output.at(-1)).code, "output:inside_observations");
  assert.equal(await main(["assemble", ...flags, "--out", run.outDir], io(at("manifest"))), 0);
  assert.equal(JSON.parse(output.at(-1)).status, "passed");
  assert.equal(await main(["assemble", ...flags, "--out", run.outDir], io(at("manifest"))), 1);
  assert.equal(JSON.parse(output.at(-1)).code, "output:not_new");
  assert.equal(await main(["assemble"], io()), 64);
  assert.ok(!output.join("").includes(run.directory));
});

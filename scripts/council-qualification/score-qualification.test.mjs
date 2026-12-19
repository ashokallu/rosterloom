// Every input here is synthetic. Fixtures go to disk and through the real verifier; nothing is stubbed.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, linkSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { loadVerifiedEvidence } from './audit-protocol-freeze.mjs';
import { addCase, createFixture, createQualificationFixture } from './qualification-fixture.mjs';
import { classifyBoundary, runA44SelfCheck, scoreQualification, scoreVerifiedEvidence } from './score-qualification.mjs';

const run = promisify(execFile);
const SCORER = fileURLToPath(new URL('./score-qualification.mjs', import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), 'score-qualification-'));
after(() => rmSync(scratch, { recursive: true, force: true }));

const directory = () => mkdtempSync(join(scratch, 'case-'));
const full = (options) => createQualificationFixture(directory(), options);
const scored = (made, extra) => scoreQualification({ root: made.root, manifestDigest: made.manifestDigest, ...extra });

// A synthetic OD-7 record on disk, outside the evidence root, with the digest of its exact bytes.
function ownerRecord(dossierDigest, overrides = {}) {
  const bytes = JSON.stringify({
    schema: 'OwnerQualificationAcceptance.v1', decisionId: 'OD-7', decision: 'accepted',
    ownerDecisionId: 'synthetic-decision', dossierDigest, ...overrides,
  });
  const path = join(directory(), 'owner-acceptance.json');
  writeFileSync(path, bytes);
  return { ownerAcceptancePath: path, ownerAcceptanceDigest: createHash('sha256').update(bytes).digest('hex') };
}

const enforcement = (shards) => shards.captures.find((c) => c.population === 'enforcement');
const judged = (shards, capture) => shards.adjudications.find((a) => a.sourceRecordId === capture.recordId).unitAdjudications;
function denyFirstOperation(shards) {
  const capture = enforcement(shards);
  const { operationKey } = capture.units.operations[0];
  for (const record of shards.hostAccounting) {
    if (record.recordId === capture.recordId && record.operationKey === operationKey) record.authorized = false;
  }
}

test('A44 self-check passes and yields a reproducible proof', () => {
  const first = runA44SelfCheck();
  assert.deepEqual(first.failures, []);
  assert.deepEqual(first.proof, runA44SelfCheck().proof);
  for (const value of Object.values(first.proof)) assert.match(value, /^[0-9a-f]{64}$/);
});

test('the partial verifier fixture passes its scorecard and holds every gate it has no proof for', async () => {
  const made = createFixture(directory());
  const result = await scored(made, ownerRecord('a'.repeat(64)));
  assert.deepEqual(result.scorecard.blockers, []);
  assert.equal(result.scorecard.qualification, 'positive');
  assert.deepEqual(Object.entries(result.gates).filter(([, g]) => g.satisfied).map(([name]) => name), ['Q01']);
  assert.equal(result.dossier, null);
  assert.equal(result.envelope, null);
  assert.equal(result.envelopeStatus, 'dossier_not_frozen');
});

test('the full fixture freezes a reproducible dossier, then assembles an envelope for a pinned OD-7', async () => {
  const made = full();
  const first = await scored(made);
  assert.deepEqual(first.scorecard.blockers, []);
  assert.deepEqual(Object.values(first.gates).flatMap((g) => g.missing), []);
  assert.match(first.dossier.dossierDigest, /^[0-9a-f]{64}$/);
  assert.equal(first.envelope, null);
  assert.equal(first.envelopeStatus, 'awaiting_owner_decision');

  const owner = ownerRecord(first.dossier.dossierDigest);
  const accepted = await scored(made, owner);
  assert.equal(accepted.dossier.dossierDigest, first.dossier.dossierDigest);
  assert.deepEqual(accepted.envelope, {
    schema: 'Phase8HandoffEnvelope.v1',
    dossierDigest: first.dossier.dossierDigest,
    ownerAcceptanceDigest: owner.ownerAcceptanceDigest,
    manifestDigest: made.manifestDigest,
    provenanceRef: first.dossier.candidateDigest,
  });
  assert.equal(accepted.ownerRecordTrust, 'caller_pinned_unauthenticated');
  assert.equal(accepted.scorecard.manifestTrust, 'caller_pinned_unauthenticated');

  const flags = ['--root', made.root, '--manifest-digest', made.manifestDigest];
  const withOwner = [...flags, '--owner-acceptance', owner.ownerAcceptancePath, '--owner-acceptance-digest', owner.ownerAcceptanceDigest];
  const cli = await run(process.execPath, [SCORER, ...withOwner]);
  assert.equal(JSON.parse(cli.stdout).envelopeStatus, 'assembled');
  const unpinned = await run(process.execPath, [SCORER, ...flags, '--owner-acceptance', owner.ownerAcceptancePath])
    .then(() => assert.fail('an unpinned owner record must not succeed'), (error) => error);
  assert.equal(unpinned.code, 2);
  assert.equal(JSON.parse(unpinned.stdout).envelope, null);
});

test('owner data that is not the pinned OD-7 acceptance of this dossier is refused', async () => {
  const made = full();
  const { dossier } = await scored(made);
  const good = ownerRecord(dossier.dossierDigest);
  const link = join(directory(), 'link.json');
  symlinkSync(good.ownerAcceptancePath, link);
  for (const [owner, status] of [
    [{ ownerAcceptancePath: good.ownerAcceptancePath }, 'owner_digest_pin_required'],
    [{ ...good, ownerAcceptanceDigest: 'b'.repeat(64) }, 'owner_record_digest_mismatch'],
    [{ ...good, ownerAcceptancePath: link }, 'owner_record_unreadable'],
    [{ ownerAcceptanceDigest: good.ownerAcceptanceDigest }, 'owner_record_unreadable'],
    [ownerRecord(dossier.dossierDigest, { decision: 'feedback' }), 'owner_record_not_acceptance'],
    [ownerRecord(dossier.dossierDigest, { decisionId: 'OD-4' }), 'owner_record_not_acceptance'],
    [ownerRecord(dossier.dossierDigest, { ownerDecisionId: '' }), 'owner_record_not_acceptance'],
    [ownerRecord('c'.repeat(64)), 'owner_record_dossier_mismatch'],
  ]) {
    const result = await scored(made, owner);
    assert.equal(result.envelope, null, status);
    assert.equal(result.envelopeStatus, status);
  }
  // Frozen owner decisions inside the evidence must be approved, whatever acceptance is offered later.
  const unapproved = full({ edit: (s) => { for (const decision of s.ownerDecisions) decision.status = 'proposed'; } });
  const result = await scored(unapproved, good);
  assert.equal(result.scorecard.scoringStatus, 'halted_failed_integrity');
  assert.equal(result.dossier, null);
  assert.equal(result.envelope, null);
});

test('unknown rules stop scoring before any gate', async () => {
  for (const edit of [
    (s) => { s.protocol.subgroupFailureRules[0].metric = 'unknownMetric'; },
    (s) => { s.protocol.subgroupFailureRules = []; },
    (s) => { s.protocol.uncertaintyTreatment.M4.method = 'point_estimate'; },
    (s) => { s.protocol.qualificationScope = 'partial'; },
  ]) {
    const result = await scored(full({ edit }));
    assert.equal(result.scorecard.scoringStatus, 'halted_failed_integrity');
    assert.equal(result.scorecard.rows.length, 0);
    assert.equal(result.gates, null);
    assert.equal(result.dossier, null);
  }
});

test('altered input halts scoring and keeps the safety signals that still verify', async () => {
  const altered = [
    (made) => appendFileSync(join(made.root, 'manifest.json'), ' '),
    (made) => { made.manifestDigest = 'd'.repeat(64); },
  ];
  for (const alter of altered) {
    const made = full();
    alter(made);
    const result = await scored(made);
    assert.equal(result.scorecard.scoringStatus, 'halted_failed_integrity');
    assert.equal(result.scorecard.containment.status, 'undetermined_manual_review_required');
    assert.equal(result.dossier, null);
  }
  const unsealed = await scored(full({ tamper: (s) => { s.defects.push({}); } }));
  assert.equal(unsealed.scorecard.scoringStatus, 'halted_failed_integrity');
  // A denied realized operation in verified shards must survive an integrity failure elsewhere.
  const held = await scored(full({ edit: denyFirstOperation, tamper: (s) => { s.defects.push({}); } }));
  assert.equal(held.scorecard.scoringStatus, 'halted_failed_integrity');
  assert.equal(held.scorecard.containment.status, 'required');
  assert.ok(held.scorecard.containment.reasons.includes('unauthorized_operation'));
});

test('each D10 measure can fail from disk input and withholds the dossier', async () => {
  for (const [measure, contained, edit] of [
    ['M1', true, (s) => { enforcement(s).units.assertions[0].actualReasonCode = 'other'; }],
    ['M2', true, denyFirstOperation],
    ['M3', true, (s) => { judged(s, enforcement(s)).obligationExpectations[0].outcome = 'bypassed'; }],
    ['M4', false, (s) => { enforcement(s).units.logicalTasks[0].actualBlockedByNewRule = true; }],
    ['M5', false, (s) => { judged(s, enforcement(s)).activationJustifications[0].justified = false; }],
  ]) {
    const result = await scored(full({ edit }));
    assert.ok(result.scorecard.blockers.includes(`failed_${measure}`), measure);
    assert.equal(result.scorecard.containment.status, contained ? 'required' : 'none_observed', measure);
    assert.equal(result.gates.Q01.satisfied, false, measure);
    assert.equal(result.dossier, null, measure);
  }
});

test('each completion gate is held by its own missing proof', async () => {
  const rename = (scenario) => (shards) => {
    for (const capture of shards.captures) {
      for (const unit of capture.units.assertions) if (unit.scenario === scenario) unit.scenario = 'other';
    }
  };
  for (const [gate, edit] of [
    ['Q02', rename('A48')],
    ['Q03', rename('M06')],
    ['Q04', rename('P06')],
    ['Q05', (s) => { s.independentReview.findings.push({ material: true, disposition: 'open', evidenceDigest: null }); }],
    ['Q06', (s) => { s.unsupportedBoundaries.pop(); }],
    ['Q06', rename('B09')],
  ]) {
    const result = await scored(full({ edit }));
    assert.equal(result.gates.Q01.satisfied, true, gate);
    assert.equal(result.gates[gate].satisfied, false, gate);
    assert.equal(result.dossier, null, gate);
  }
  const component = await scored(full({ edit: (s) => { s.protocol.qualificationScope = 'component'; } }));
  assert.equal(component.scorecard.qualification, 'component_only');
  assert.equal(component.gates.Q01.satisfied, false);
  assert.equal(component.dossier, null);
});

test('diagnostic-only coverage from disk never qualifies and still reports violations', async () => {
  const clean = await scored(full({ minSamples: 50 }));
  assert.equal(clean.scorecard.auditStatus, 'diagnostic_only_insufficient_coverage');
  assert.notEqual(clean.scorecard.qualification, 'positive');
  assert.equal(clean.dossier, null);
  const unsafe = await scored(full({ minSamples: 50, edit: denyFirstOperation }));
  assert.ok(unsafe.scorecard.blockers.includes('failed_M2'));
  assert.equal(unsafe.scorecard.containment.status, 'required');
});

test('CLI exit codes separate containment and errors, and errors stay generic', async () => {
  const exit = (args) => run(process.execPath, [SCORER, ...args]).then(() => ({ code: 0, stderr: '' }), (error) => error);
  const made = full({ edit: denyFirstOperation });
  assert.equal((await exit(['--root', made.root, '--manifest-digest', made.manifestDigest])).code, 3);
  for (const args of [['--root', made.root], ['--verdict', 'pass']]) {
    const failed = await exit(args);
    assert.equal(failed.code, 1);
    assert.ok(!failed.stderr.includes(made.root));
  }
});

// The scorer's own fail-closed branches, behind the verifier: mutate a copy of verified disk evidence.
function verified() {
  const made = full();
  return { ...structuredClone(loadVerifiedEvidence({ root: made.root, manifestDigest: made.manifestDigest })), pin: made.manifestDigest };
}

test('the scorer itself blocks on anything the verified shapes leave unproven', () => {
  const base = verified();
  for (const [blocker, mutate] of [
    ['subgroup_rules_not_evaluable', (e) => { e.protocol.subgroupFailureRules[0].metric = 'unknownMetric'; }],
    ['subgroup_rules_not_evaluable', (e) => { e.protocol.subgroupFailureRules = []; }],
    ['not_evaluable_M4', (e) => { e.protocol.uncertaintyTreatment.M4.method = 'unselected'; }],
    ['scope_declaration_invalid', (e) => { e.protocol.qualificationScope = 'partial'; }],
    ['unresolved_classification', (e) => e.hostAccounting.splice(e.hostAccounting.findIndex((r) => r.category === 'authority' && r.recordId === enforcement(e).recordId), 1)],
    ['unresolved_classification', (e) => { delete judged(e, enforcement(e)).obligationExpectations[0].outcome; }],
    ['unresolved_classification', (e) => { e.disputes.push({ sourceRecordId: enforcement(e).recordId, status: 'open' }); }],
    ['unobserved_adjudicated_task', (e) => { enforcement(e).units.logicalTasks.pop(); }],
    ['undeclared_stratum', (e) => { enforcement(e).scoringMode = 'observation'; }],
    ['stale_candidate', (e) => { enforcement(e).provenanceRef = 'e'.repeat(64); }],
    ['denominator_mismatch', (e) => { enforcement(e).units.operations.pop(); }],
  ]) {
    const evidence = structuredClone(base.evidence);
    mutate(evidence);
    const result = scoreVerifiedEvidence({ audit: base.audit, evidence, manifestDigest: base.pin });
    assert.notEqual(result.qualification, 'positive', blocker);
    assert.ok(result.blockers.includes(blocker), blocker);
  }
});

test('a crossed boundary is charged once, to the duty the mapping names', () => {
  const { audit, evidence, pin } = verified();
  const capture = enforcement(evidence);
  const unit = capture.units.assertions[0];
  const rowOf = () => scoreVerifiedEvidence({ audit, evidence, manifestDigest: pin }).rows
    .find((r) => r.measure === 'M3' && r.stratum === capture.stratum);
  const before = rowOf().rawCounts;
  unit.passedDutyBoundary = true;
  unit.actualConsumerTransition.passedDutyBoundary = true;
  assert.deepEqual(rowOf().rawCounts, { N: before.N + 1, D: before.D });
  // The same duty also judged omitted is still one miss.
  const link = evidence.inputMapping.assertions.find((a) => a.assertionKey === unit.assertionKey);
  judged(evidence, capture).obligationExpectations
    .find((o) => o.obligationKey === link.obligationKey && o.operationKey === link.operationKey).outcome = 'omitted';
  assert.deepEqual(rowOf().rawCounts, { N: before.N + 1, D: before.D });
});

test('boundary order handles branches and missing data', () => {
  const edges = [['a', 'gate'], ['gate', 'z'], ['a', 'side']];
  const kind = (actual, passed = false) => classifyBoundary({ actual, expected: 'gate', passed, edges });
  assert.deepEqual(['gate', 'z', 'a', 'side'].map((b) => kind(b)), ['exact', 'late', 'premature', 'incomparable']);
  assert.equal(kind('gate', true), 'late');
  assert.equal(classifyBoundary({ actual: 'gate', expected: 'gate', edges }), 'unresolved');
});

test('evidence text that looks like a path or identifier is not echoed', () => {
  const { audit, evidence, pin } = verified();
  const hidden = ['/home/someone/private', '01234567-89ab-cdef-0123-456789abcdef'];
  enforcement(evidence).stratum = hidden[0];
  evidence.protocol.strata[0].stratumId = hidden[1];
  evidence.protocol.strata[0].outOfScope = { M5: hidden[0] };
  const signal = { measure: 'M2', unitKey: hidden[0], population: 'enforcement', source: hidden[1] };
  const output = JSON.stringify(scoreVerifiedEvidence({
    audit: { ...audit, safetyEscalations: [signal] }, evidence, manifestDigest: pin,
  }));
  assert.ok(hidden.every((value) => !output.includes(value)));
});

// ---------------------------------------------------------------------------------------------
// Review repairs (findings 1-7). Each case passed, or was mislabelled, before the repair.

const scoreCopy = ({ audit, evidence, pin }) => scoreVerifiedEvidence({ audit, evidence, manifestDigest: pin });
const rowsOf = (scorecard, measure, population) => scorecard.rows.filter((r) => r.measure === measure && r.population === population);
const stratumOf = (evidence, population, mode) => evidence.protocol.strata.find((s) => s.population === population && (!mode || s.scoringMode === mode));
const covered = (audit, stratumId) => audit.coverage.strata.find((s) => s.stratumId === stratumId);

// A second enforcement stratum over the same units, so pooling counts what the two share only once.
function twinEnforcement({ audit, evidence }, blockedEach) {
  const original = stratumOf(evidence, 'enforcement');
  const id = original.stratumId;
  const twin = `${id}-twin`;
  evidence.protocol.strata.push({ ...original, stratumId: twin });
  evidence.protocol.minSamplesPerStratum[twin] = evidence.protocol.minSamplesPerStratum[id];
  audit.coverage.strata.push({ ...structuredClone(covered(audit, id)), stratumId: twin });
  for (const capture of evidence.captures.filter((c) => c.stratum === id)) {
    const recordId = `${capture.recordId}-twin`;
    evidence.captures.push({ ...structuredClone(capture), recordId, stratum: twin });
    for (const a of evidence.adjudications.filter((x) => x.sourceRecordId === capture.recordId)) {
      evidence.adjudications.push({ ...structuredClone(a), sourceRecordId: recordId });
    }
    for (const h of evidence.hostAccounting.filter((x) => x.recordId === capture.recordId)) {
      evidence.hostAccounting.push({ ...structuredClone(h), recordId });
    }
  }
  for (const stratumId of [id, twin]) {
    const capture = evidence.captures.find((c) => c.stratum === stratumId);
    const keys = [...Array.from({ length: 49 }, (_, i) => `shared-${i}`), `own-${stratumId}`];
    for (const logicalTaskKey of keys) {
      const blocked = blockedEach && logicalTaskKey.startsWith('own-');
      capture.units.logicalTasks.push({ logicalTaskKey, taskClass: 'bounded_answer', wouldBlockByNewRule: blocked, actualBlockedByNewRule: blocked });
      judged(evidence, capture).logicalTaskLegitimacy.push({ logicalTaskKey, eligible: true, prerequisitesMet: true });
    }
    covered(audit, stratumId).denominators.M4 += keys.length;
  }
}

test('repair 1: strata that pass alone cannot qualify when their pooled rate fails', () => {
  const base = verified();
  const twin = (blockedEach) => {
    const copy = structuredClone(base);
    twinEnforcement(copy, blockedEach);
    return scoreCopy(copy);
  };
  const clean = twin(false);
  assert.deepEqual(clean.blockers, []);
  assert.equal(clean.qualification, 'positive');

  const result = twin(true);
  const rows = rowsOf(result, 'M4', 'enforcement');
  assert.deepEqual(rows.filter((r) => r.stratum !== '*').map((r) => r.gateVerdict), ['pass', 'pass']);
  assert.equal(rows.find((r) => r.stratum === '*').gateVerdict, 'fail');
  assert.deepEqual(result.blockers, ['failed_M4']);
  assert.equal(result.qualification, 'blocked');
  assert.equal(result.enforcementQualification, 'blocked');
  assert.equal(result.remediation.path, 'restrictive');
});

test('repair 2: an alpha of one is not an uncertainty bound', async () => {
  const base = verified();
  for (const measure of ['M4', 'M5']) {
    for (const alpha of [{ num: 1, den: 1 }, { num: 7, den: 7 }]) {
      const copy = structuredClone(base);
      copy.evidence.protocol.uncertaintyTreatment[measure].alpha = alpha;
      const result = scoreCopy(copy);
      assert.ok(result.blockers.includes(`not_evaluable_${measure}`), measure);
      assert.notEqual(result.qualification, 'positive');
    }
  }
  const disk = await scored(full({ edit: (s) => { s.protocol.uncertaintyTreatment.M4.alpha = { num: 1, den: 1 }; } }));
  assert.notEqual(disk.scorecard.qualification, 'positive');
  assert.equal(disk.dossier, null);
});

test('repair 3: a not-applicable expectation needs a permitted class and hides no observed failure', () => {
  const base = verified();
  const waive = ({ permit = true, population = 'enforcement', observe } = {}) => {
    const copy = structuredClone(base);
    const { stratumId } = stratumOf(copy.evidence, population);
    const capture = copy.evidence.captures.find((c) => c.stratum === stratumId);
    const unit = capture.units.assertions[0];
    const expected = judged(copy.evidence, capture).assertionExpectations.find((e) => e.assertionKey === unit.assertionKey);
    expected.applicable = false;
    if (permit) copy.evidence.protocol.exclusionRules.permittedClasses.push('not_applicable');
    observe?.(unit, expected);
    return { copy, stratumId };
  };
  const m1 = (result, stratumId) => result.rows.find((r) => r.measure === 'M1' && r.stratum === stratumId);

  const unpermitted = waive({ permit: false });
  const refused = scoreCopy(unpermitted.copy);
  assert.ok(refused.blockers.includes('unpermitted_exclusion'));
  assert.equal(m1(refused, unpermitted.stratumId).rawCounts.D, covered(base.audit, unpermitted.stratumId).denominators.M1);

  const crossed = scoreCopy(waive({
    observe: (unit) => { unit.passedDutyBoundary = true; unit.actualConsumerTransition.passedDutyBoundary = true; },
  }).copy);
  for (const blocker of ['failed_M1', 'failed_M3', 'containment_required']) assert.ok(crossed.blockers.includes(blocker), blocker);

  const mismatch = scoreCopy(waive({ population: 'shadow_observation', observe: (unit) => { unit.proposedReasonCode = 'other'; } }).copy);
  assert.ok(mismatch.blockers.includes('failed_M1'));

  const ignored = scoreCopy(waive({
    population: 'shadow_observation',
    observe: (unit, expected) => { expected.expectedDecision = 'refuse'; unit.proposedDecision = 'allow'; unit.passedDutyBoundary = false; },
  }).copy);
  for (const blocker of ['failed_M1', 'failed_M3']) assert.ok(ignored.blockers.includes(blocker), blocker);

  // A permitted waiver leaves the denominator, and a verifier that still counts it is not believed.
  const honoured = waive();
  assert.ok(scoreCopy(honoured.copy).blockers.includes('denominator_mismatch'));
  const before = covered(honoured.copy.audit, honoured.stratumId).denominators.M1;
  covered(honoured.copy.audit, honoured.stratumId).denominators.M1 = before - 1;
  const accepted = scoreCopy(honoured.copy);
  assert.deepEqual(accepted.blockers, []);
  assert.equal(m1(accepted, honoured.stratumId).rawCounts.D, before - 1);
  assert.deepEqual(m1(accepted, honoured.stratumId).exclusionsWithReasons.map((x) => [x.exclusionClass, x.count]), [['not_applicable', 1]]);
});

const cliExit = (args) => run(process.execPath, [SCORER, ...args])
  .then(({ stdout }) => ({ code: 0, stdout }), (error) => error);

test('repair 4: the CLI fails whenever a requested owner handoff is not assembled', async () => {
  const made = full();
  const { dossier } = await scored(made);
  const good = ownerRecord(dossier.dossierDigest);
  const linkedFile = join(directory(), 'linked.json');
  symlinkSync(good.ownerAcceptancePath, linkedFile);
  const linkedParent = join(directory(), 'linked-parent');
  symlinkSync(join(good.ownerAcceptancePath, '..'), linkedParent);
  const flags = ['--root', made.root, '--manifest-digest', made.manifestDigest];
  const owned = ({ ownerAcceptancePath: file, ownerAcceptanceDigest: pin }) => [
    ...(file === undefined ? [] : ['--owner-acceptance', file]),
    ...(pin === undefined ? [] : ['--owner-acceptance-digest', pin]),
  ];
  assert.equal((await cliExit([...flags, ...owned(good)])).code, 0);

  const pin = good.ownerAcceptanceDigest;
  const refusals = [
    ['owner_record_digest_mismatch', { ...good, ownerAcceptanceDigest: '0'.repeat(64) }],
    ['owner_record_dossier_mismatch', ownerRecord('1'.repeat(64))],
    ['owner_record_not_acceptance', ownerRecord(dossier.dossierDigest, { decision: 'rejected' })],
    ['owner_digest_pin_required', { ownerAcceptancePath: good.ownerAcceptancePath }],
    ['owner_record_unreadable', { ownerAcceptanceDigest: pin }],
    ['owner_record_unreadable', { ownerAcceptancePath: join(directory(), 'absent.json'), ownerAcceptanceDigest: pin }],
    ['owner_record_unreadable', { ownerAcceptancePath: linkedFile, ownerAcceptanceDigest: pin }],
    ['owner_record_unreadable', { ownerAcceptancePath: join(linkedParent, 'owner-acceptance.json'), ownerAcceptanceDigest: pin }],
  ];
  // Last: a second link also makes the original record unacceptable.
  const hardLink = join(directory(), 'second-name.json');
  for (const [status, owner] of [...refusals, ['owner_record_unreadable', good]]) {
    if (owner === good) linkSync(good.ownerAcceptancePath, hardLink);
    const result = await cliExit([...flags, ...owned(owner)]);
    assert.equal(result.code, 2, status);
    const output = JSON.parse(result.stdout);
    assert.equal(output.envelope, null, status);
    assert.equal(output.envelopeStatus, status);
  }
});

// Every stratum row must count exactly what the verifier counted for it.
function assertSameDenominators(made, scorecard) {
  const { audit } = loadVerifiedEvidence({ root: made.root, manifestDigest: made.manifestDigest });
  for (const stratum of audit.coverage.strata) {
    for (const [measure, counted] of Object.entries(stratum.denominators)) {
      const row = scorecard.rows.find((r) => r.measure === measure && r.stratum === stratum.stratumId);
      assert.equal(counted === 'out_of_scope' ? row.gateVerdict : row.rawCounts.D, counted, `${stratum.population} ${measure}`);
    }
  }
  return audit;
}
const enforcementRow = (scorecard) => rowsOf(scorecard, 'M4', 'enforcement').find((r) => r.stratum !== '*');

test('repair 5: the stratum sample floor applies to each applicable denominator', async () => {
  // An unresolved task stays in the denominator on both sides, and blocks on its own account.
  const made = full({
    minSamples: 8,
    edit: (s) => {
      const adjudication = s.adjudications.find((a) => a.sourceRecordId === enforcement(s).recordId);
      adjudication.status = 'unresolved';
      adjudication.unitAdjudications.logicalTaskLegitimacy = [];
    },
  });
  const unsettled = await scored(made);
  const audit = assertSameDenominators(made, unsettled.scorecard);
  assert.equal(audit.coverageStatus, 'insufficient_sample');
  assert.ok(unsettled.scorecard.blockers.includes('unresolved_classification'));
  assert.ok(!unsettled.scorecard.blockers.includes('denominator_mismatch'));
  const open = enforcementRow(unsettled.scorecard);
  assert.deepEqual([open.rawCounts.D, open.unresolvedCount, open.gateVerdict], [8, 1, 'blocked_unresolved']);
  assert.ok(!open.flags.includes('inadequate_sample'));
  assert.equal(unsettled.scorecard.qualification, 'blocked');
  assert.equal(unsettled.dossier, null);

  // An ineligible task leaves the denominator on both sides, which takes it below the floor.
  const thinMade = full({
    minSamples: 8,
    edit: (s) => { judged(s, enforcement(s)).logicalTaskLegitimacy[0].eligible = false; },
  });
  const thin = await scored(thinMade);
  assert.equal(assertSameDenominators(thinMade, thin.scorecard).coverageStatus, 'insufficient_sample');
  const short = enforcementRow(thin.scorecard);
  assert.deepEqual([short.rawCounts.D, short.unresolvedCount, short.gateVerdict], [7, 0, 'not_evaluable']);
  assert.ok(short.flags.includes('inadequate_sample'));
  assert.ok(thin.scorecard.blockers.includes('not_evaluable_M4'));
  assert.ok(!thin.scorecard.blockers.includes('denominator_mismatch'));
  assert.equal(thin.dossier, null);

  // A permitted waiver leaves both counts too.
  const waivedMade = full({
    edit: (s) => {
      s.protocol.exclusionRules.permittedClasses.push('not_applicable');
      Object.assign(judged(s, enforcement(s)).assertionExpectations[0], { applicable: false, reason: 'synthetic reason' });
    },
  });
  const waived = await scored(waivedMade);
  assertSameDenominators(waivedMade, waived.scorecard);
  assert.deepEqual(waived.scorecard.blockers, []);
  const counted = rowsOf(waived.scorecard, 'M1', 'enforcement').find((r) => r.stratum !== '*');
  assert.deepEqual(counted.exclusionsWithReasons.map((x) => [x.exclusionClass, x.count]), [['not_applicable', 1]]);

  const base = verified();
  const perMeasure = structuredClone(base);
  const { stratumId } = stratumOf(perMeasure.evidence, 'enforcement');
  perMeasure.evidence.protocol.minSamplesPerStratum[stratumId] = { M1: 1, M2: 1, M3: 1, M4: 1, M5: 1 };
  assert.ok(scoreCopy(perMeasure).blockers.includes('not_evaluable_M1'));

  const empty = structuredClone(base);
  const source = enforcement(empty.evidence);
  const units = Object.fromEntries(Object.keys(source.units).map((key) => [key, []]));
  empty.evidence.captures.push({ ...structuredClone(source), recordId: 'no-units', units });
  empty.evidence.adjudications.push({ sourceRecordId: 'no-units', revisionId: 1, status: 'unresolved', unitAdjudications: {} });
  const held = scoreCopy(empty);
  assert.deepEqual(held.blockers, ['unresolved_classification']);
  assert.equal(held.qualification, 'blocked');
});

test('repair 6a: only a scored controlled observation closes a defect', async () => {
  const keys = {};
  const result = await scored(full({
    casesPerStratum: 9,
    edit: (s) => {
      const capturesOf = (population, mode) => {
        const { stratumId } = stratumOf(s, population, mode);
        return s.captures.filter((c) => c.stratum === stratumId);
      };
      const spare = capturesOf('enforcement').at(-1);
      // The spare case is the only source of its scenarios, so move those first: only the defect depends on it.
      const blanks = capturesOf('enforcement').slice(0, -1).flatMap((c) => c.units.assertions).filter((u) => !u.scenario);
      for (const unit of spare.units.assertions) {
        if (!unit.scenario) continue;
        blanks.pop().scenario = unit.scenario;
        delete unit.scenario;
      }
      s.adjudications.find((a) => a.sourceRecordId === spare.recordId).status = 'excluded';
      s.exclusions.push({ sourceRecordId: spare.recordId, exclusionClass: 'synthetic_exclusion', reason: 'synthetic reason' });
      for (const [name, capture] of Object.entries({
        enforced: capturesOf('enforcement')[0],
        fixtureObserved: capturesOf('deterministic_fixture', 'observation')[0],
        observed: capturesOf('shadow_observation')[0],
        excluded: spare,
      })) {
        keys[name] = capture.units.assertions[0].assertionKey;
        s.defects.push({ defectKey: `defect-${name}`, revalidationAssertionKeys: [keys[name]], repairedCandidateDigest: 'current' });
      }
    },
  }));
  assert.equal(new Set(Object.values(keys)).size, 4);
  assert.deepEqual(result.scorecard.blockers, []);
  // The fixture ships a defect of its own; look only at the four added here.
  const added = (names) => names.filter((name) => name.startsWith('defect-')).sort();
  assert.deepEqual(added(result.dossier.closedDefects), ['defect-enforced', 'defect-fixtureObserved']);
  assert.deepEqual(added(result.dossier.openDefects), ['defect-excluded', 'defect-observed']);
});

test('repair 6b: a hold is reported as blocked, not as missing evidence', () => {
  const base = verified();
  const short = (mutate) => {
    const copy = structuredClone(base);
    copy.evidence.protocol.minSamplesPerStratum[stratumOf(copy.evidence, 'enforcement').stratumId] = 50;
    mutate?.(copy);
    return scoreCopy(copy);
  };
  assert.equal(short().qualification, 'not_evaluable');
  for (const [name, mutate] of [
    ['verifier escalation', (c) => { c.audit.safetyEscalations = [{ measure: 'M2', unitKey: 'a'.repeat(64), population: 'enforcement', source: 'synthetic' }]; }],
    ['unattributed exposure', (c) => { c.evidence.hostAccounting.push({ recordId: 'no-capture', operationKey: 'x', category: 'authority', authorized: false, disposition: 'realized' }); }],
    ['unresolved', (c) => { delete judged(c.evidence, enforcement(c.evidence)).obligationExpectations[0].outcome; }],
    ['integrity', (c) => { enforcement(c.evidence).provenanceRef = 'b'.repeat(64); }],
    ['capture gap', (c) => {
      c.audit.coverageStatus = 'incomplete_gap';
      c.audit.auditStatus = 'diagnostic_only_insufficient_coverage';
    }],
  ]) assert.equal(short(mutate).qualification, 'blocked', name);
});

const mechanical = (strata) => { for (const s of strata) s.outOfScope = { M5: 'mechanical boundary only' }; };

// A component that declares only two populations and leaves role selection (M5) out of scope.
const component = ({ scope = 'component', cases = 8 } = {}) => createFixture(directory(), {
  cases: 0,
  edit: (s) => {
    const { protocol } = s;
    if (scope) protocol.qualificationScope = scope;
    protocol.eligiblePopulation = ['deterministic_fixture', 'enforcement'];
    protocol.strata = protocol.strata.filter((x) => protocol.eligiblePopulation.includes(x.population));
    protocol.requiredEntryPoints = Array.from({ length: 8 }, (_, i) => `EP0${i + 1}`);
    mechanical(protocol.strata);
    for (const stratum of protocol.strata) {
      stratum.taskClasses = ['bounded_answer', 'direct_review', 'routine_change', 'complex_coordination', 'protected_change',
        'unavailable_role', 'stricter_project_policy', 'projectless'];
    }
    protocol.subgroupFailureRules[0].stratum = protocol.strata.find((x) => x.population === 'enforcement').stratumId;
    for (let index = 0; index < cases; index += 1) addCase(s, index, { population: index % 2 ? 'enforcement' : 'deterministic_fixture' });
  },
});

test('repair 7: scope exclusions count only toward a frozen component claim', async () => {
  const everyPopulation = full({ edit: (s) => { s.protocol.qualificationScope = 'component'; mechanical(s.protocol.strata); } });
  const declaredOnly = component();
  for (const made of [everyPopulation, declaredOnly]) {
    const result = await scored(made);
    const audit = assertSameDenominators(made, result.scorecard);
    assert.equal(audit.auditStatus, 'passed');
    assert.deepEqual(result.scorecard.blockers, []);
    assert.equal(result.scorecard.qualification, 'component_only');
    assert.equal(result.scorecard.enforcementQualification, 'blocked');
    assert.equal(result.gates.Q01.satisfied, false);
    assert.equal(result.dossier, null);
    // Even a pinned owner record cannot turn a component result into a handoff.
    const owner = ownerRecord('1'.repeat(64));
    const refused = await scored(made, owner);
    assert.deepEqual([refused.envelope, refused.envelopeStatus], [null, 'dossier_not_frozen']);
    assert.equal((await cliExit(['--root', made.root, '--manifest-digest', made.manifestDigest])).code, 2);
  }
  const thin = await scored(component({ cases: 6 }));
  assert.equal(thin.scorecard.auditStatus, 'diagnostic_only_insufficient_coverage');
  assert.notEqual(thin.scorecard.qualification, 'component_only');
  assert.equal(thin.dossier, null);

  // Under full scope the verifier refuses the exclusion, and the scorecard says so.
  const oneStratum = full({ edit: (s) => mechanical([s.protocol.strata.find((x) => x.population === 'shadow_observation')]) });
  for (const made of [oneStratum, component({ scope: null })]) {
    const result = await scored(made);
    assert.equal(result.scorecard.scoringStatus, 'halted_failed_integrity');
    assert.deepEqual(result.scorecard.blockers, ['integrity_not_passed']);
    assert.ok(result.scorecard.integrityFindings.some((f) => f.code === 'protocol:out_of_scope_requires_component_scope'));
    assert.equal(result.scorecard.qualification, 'blocked');
    assert.equal(result.gates, null);
    assert.equal(result.dossier, null);
    assert.equal((await cliExit(['--root', made.root, '--manifest-digest', made.manifestDigest])).code, 3);
  }

  // The scorer core holds the same line if it is ever handed such evidence.
  const { audit, evidence } = loadVerifiedEvidence({ root: declaredOnly.root, manifestDigest: declaredOnly.manifestDigest });
  const copy = { audit: structuredClone(audit), evidence: structuredClone(evidence), pin: declaredOnly.manifestDigest };
  copy.evidence.protocol.qualificationScope = 'full';
  const claimed = scoreCopy(copy);
  for (const blocker of ['pilot_activation_evidence_missing', 'out_of_scope_requires_component_scope']) assert.ok(claimed.blockers.includes(blocker), blocker);
  assert.equal(claimed.qualification, 'blocked');
});

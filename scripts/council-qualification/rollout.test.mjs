// Synthetic rollout cases over the real Phase 7 verifier and scorer and the real recovery module.
// All records are invented.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';

import { digestOf, loadVerifiedEvidence } from './audit-protocol-freeze.mjs';
import { createQualificationFixture, fakeKey } from './qualification-fixture.mjs';
import {
  buildRecoveryConfig, buildRecoveryInput, buildSuspensionRecord, loadPhase7Handoff, recoveryScope,
} from './recovery-fixture.mjs';
import { evaluateRecovery } from './recovery.mjs';
import {
  activationConfigDigest, capabilityDeclarationDigest, evaluateRollout, incidentLedgerDigest, STAGES,
} from './rollout.mjs';
import { scoreQualification } from './score-qualification.mjs';

const NOW = '2030-03-01T00:00:00.000Z';
const ISSUED = '2030-02-10T00:00:00.000Z';
const EXPIRES = '2030-04-01T00:00:00.000Z';
const CONFIRMED = '2030-01-01T12:00:00Z';
const BOUNDARIES = { S01: ['B01'], S02: ['B02', 'B03'], S03: ['B07'], S04: ['B09'], S05: ['B01'], S06: ['B01'] };

const roots = [];
let primary;
let identity;
let clients;

// One qualified evidence root with its OD-7 record, scored by the real scorer.
async function qualify(options) {
  const root = mkdtempSync(join(tmpdir(), 'rollout-'));
  roots.push(root);
  const { manifestDigest } = createQualificationFixture(root, options);
  const { dossier } = await scoreQualification({ root, manifestDigest });
  const ownerAcceptancePath = join(root, 'owner-acceptance.json');
  const owner = JSON.stringify({
    schema: 'OwnerQualificationAcceptance.v1', decisionId: 'OD-7', decision: 'accepted',
    ownerDecisionId: 'synthetic-od7', dossierDigest: dossier?.dossierDigest ?? fakeKey('no-dossier'),
  });
  writeFileSync(ownerAcceptancePath, owner);
  const qualification = {
    root, manifestDigest, ownerAcceptancePath,
    ownerAcceptanceDigest: createHash('sha256').update(owner).digest('hex'),
  };
  const { envelope } = await scoreQualification(qualification);
  return {
    qualification,
    envelopeDigest: envelope ? digestOf(envelope) : fakeKey('no-envelope'),
    candidateDigest: envelope?.provenanceRef ?? fakeKey('no-candidate'),
    handoff: envelope ? await loadPhase7Handoff(qualification) : null,
  };
}

before(async () => {
  primary = await qualify();
  const { evidence } = loadVerifiedEvidence({
    root: primary.qualification.root, manifestDigest: primary.qualification.manifestDigest,
  });
  identity = evidence.candidate.identity;
  clients = evidence.protocol.supportedClientVersions;
});

after(() => roots.forEach((root) => rmSync(root, { recursive: true, force: true })));

const pin = (record) => ({ record, recordDigest: digestOf(record) });

function authorization(stage, fields) {
  return {
    schema: 'StageRolloutAuthorization.v1', decisionId: 'OD-8', decision: 'authorized',
    ownerDecisionId: `synthetic-od8-${stage}`, stage, envelopeDigest: primary.envelopeDigest,
    priorAcceptedPolicyDigest: fakeKey('prior-policy'), proposedActivationConfigDigest: fakeKey('config'),
    affectedBoundaries: BOUNDARIES[stage], p04AssessmentRef: fakeKey('p04'),
    capabilityDeclarationDigest: fakeKey('capability'), incidentLedgerDigest: incidentLedgerDigest([]),
    ownerDecisions: Object.fromEntries(['OD-1', 'OD-4', 'OD-5A'].map((id) => [id, fakeKey(id)])),
    preAuthorizedRecoveryConfig: null, issuedAt: ISSUED, expiresAt: EXPIRES, ...fields,
  };
}

const prior = (stage, grantFields, activationFields) => {
  const grant = pin(authorization(stage, { issuedAt: '2030-02-05T00:00:00.000Z', ...grantFields }));
  return {
    authorization: grant,
    activation: pin({
      schema: 'StageActivationRecord.v1', stage, authorizationDigest: grant.recordDigest, status: 'active',
      activatedAt: '2030-02-06T00:00:00.000Z', ...activationFields,
    }),
  };
};

// `core` edits happen before records are derived, so the records bind them. `records` edits a record
// body before it is pinned. Tampering after pinning is done on the returned object.
function build(stage, { core, records } = {}) {
  const earlier = STAGES.slice(0, STAGES.indexOf(stage));
  const enforced = new Set(earlier.filter((s) => s !== 'S01').flatMap((s) => BOUNDARIES[s]));
  const input = {
    schema: 'RolloutInput.v1', now: NOW, stage,
    activation: {
      boundaries: [...BOUNDARIES[stage]], exposure: stage === 'S06' ? 'installation' : 'none', visibleUi: false,
      changesDefaultEnabled: false, supportedClientVersions: [...clients],
    },
    controls: {
      instruction: {
        instructionVersion: identity.instructions[0].instructionVersion,
        boundBriefDigest: identity.instructions[0].boundBriefDigest,
      },
      mode: {
        boundaries: BOUNDARIES[stage].map((boundary) => ({
          boundary, current: enforced.has(boundary) ? 'enforce' : 'observe',
          proposed: stage === 'S01' ? 'observe' : 'enforce',
        })),
        ruleCatalogVersion: identity.policy.ruleCatalogVersion,
        activationVersion: identity.policy.activationVersion,
        overlayVersion: identity.policy.overlayVersion, sharedCheckoutS02a: 'observe',
      },
      capability: {
        boundaries: BOUNDARIES[stage].map((boundary) => ({ boundary, modes: ['observe', 'enforce'] })),
      },
    },
    priorAcceptedPolicyDigest: fakeKey('prior-policy'),
    qualification: { ...primary.qualification },
    authorization: null, p04Assessment: null, packageProof: null, exposureProof: null,
    priorStages: earlier.map((s) => prior(s)),
    incidents: [],
    recovery: [],
  };
  core?.(input);
  const config = activationConfigDigest(input);
  const capability = capabilityDeclarationDigest(input.controls.capability);
  const { candidateDigest } = primary;
  const bodies = {
    assessment: {
      schema: 'P04Assessment.v1', stage, verdict: 'favorable', independent: true,
      priorAcceptedPolicyDigest: input.priorAcceptedPolicyDigest, proposedActivationConfigDigest: config,
      candidateDigest, assessedAt: ISSUED, expiresAt: EXPIRES,
    },
    proof: {
      schema: 'PackageConsumerProof.v1', stage, candidateDigest, sourceCommit: identity.sourceCommit,
      packageDigests: identity.packageDigests, installedDigests: identity.installedDigests,
      executingDigests: identity.executingDigests,
      runtimeBefore: { installedDigests: identity.installedDigests, executingDigests: identity.executingDigests },
      runtimeAfter: { installedDigests: identity.installedDigests, executingDigests: identity.executingDigests },
      capabilityDeclarationDigest: capability,
      evidence: Object.fromEntries(['packaged', 'installed', 'executing', 'a48', 'releasePaths', 'recoveryDrill']
        .map((name) => [name, fakeKey(`proof:${name}`)])),
      results: Object.fromEntries(['a48ConsumerHonoring', 'ordinaryRelease', 'exceptionalRelease', 'x0Preserved',
        'recoveryDrill'].map((name) => [name, 'passed'])),
      minSafeEvaluatorVersion: 'evaluator-1', observedAt: ISSUED, expiresAt: EXPIRES,
    },
    grant: authorization(stage, {
      proposedActivationConfigDigest: config, capabilityDeclarationDigest: capability,
      affectedBoundaries: [...input.activation.boundaries],
      incidentLedgerDigest: incidentLedgerDigest(input.incidents),
    }),
    exposure: input.activation.exposure === 'none' ? null : {
      schema: 'ExposureProof.v1', stage, candidateDigest, exposure: input.activation.exposure,
      operation: 'install', destination: 'synthetic-host', operationalAuthorityDigest: fakeKey('authority'),
      priorVerificationDigest: fakeKey('verification'), postActionObservationDigest: fakeKey('observation'),
      independentJudgment: 'favorable', issuedAt: ISSUED, expiresAt: EXPIRES,
    },
  };
  records?.(bodies);
  input.p04Assessment = pin(bodies.assessment);
  bodies.grant.p04AssessmentRef = input.p04Assessment.recordDigest;
  input.authorization = pin(bodies.grant);
  input.packageProof = pin(bodies.proof);
  input.exposureProof = bodies.exposure && pin(bodies.exposure);
  return input;
}

async function holds(input, expected) {
  const decision = await evaluateRollout(input);
  assert.equal(decision.admission, 'hold');
  for (const reason of expected) assert.ok(decision.holds.includes(reason), `missing ${reason}: ${decision.holds}`);
  return decision;
}

async function holdsOnly(input, expected) {
  const decision = await evaluateRollout(input);
  assert.deepEqual(decision.holds, expected);
}

// Mode edits for every boundary of an input.
const modes = (fields) => (input) => input.controls.mode.boundaries.forEach((own) => Object.assign(own, fields));

test('every stage S01-S06 is eligible with complete bound records, deterministically', async () => {
  for (const stage of STAGES) {
    const input = build(stage);
    const first = await evaluateRollout(input);
    assert.deepEqual(first.holds, [], stage);
    assert.equal(first.admission, 'eligible');
    assert.equal(first.activates, false);
    assert.equal(first.reentry, false);
    assert.equal((await evaluateRollout(structuredClone(input))).decisionDigest, first.decisionDigest);
  }
});

test('S01 observes every boundary, including B12 and B13', async () => {
  const widen = (i) => {
    i.activation.boundaries = ['B12', 'B13'];
    i.controls.mode.boundaries = ['B13', 'B12'].map((boundary) => ({ boundary, current: 'off', proposed: 'observe' }));
    i.controls.capability.boundaries = ['B12', 'B13'].map((boundary) => ({ boundary, modes: ['observe'] }));
  };
  await holdsOnly(build('S01', { core: widen }), []);
});

test('caller-asserted verdicts and unknown fields are refused', async () => {
  for (const key of ['admission', 'eligible', 'recoveryDecision', 'scorecard', 'dossier', 'envelope']) {
    await holdsOnly({ ...build('S02'), [key]: 'eligible' }, ['input:invalid']);
  }
  await holds(build('S02', { records: (r) => { r.grant.eligible = true; } }), ['owner_authorization:invalid']);
  await holds(build('S02', { records: (r) => { r.proof.results.x0Preserved = 'waived'; } }), ['package_proof:invalid']);
  await holds(build('S02', { records: (r) => { r.assessment.independent = false; } }), ['p04_assessment:invalid']);
  await holdsOnly(undefined, ['input:evaluation_failed']);
  await holdsOnly({}, ['input:invalid']);
});

test('qualification is recomputed from the pinned evidence and OD-7 record', async () => {
  await holds(build('S02', { core: (i) => { i.qualification.manifestDigest = fakeKey('other'); } }),
    ['qualification:audit_not_passed', 'candidate_binding:unverifiable', 'instruction_control:unverifiable',
      'mode_control:unverifiable', 'package_proof:unverifiable']);
  await holds(build('S02', { core: (i) => { i.qualification.ownerAcceptanceDigest = fakeKey('other'); } }),
    ['qualification:envelope_not_assembled', 'owner_authorization:envelope_mismatch']);
});

test('component scope and an open containment never qualify', async () => {
  const component = await qualify({ edit: (s) => { s.protocol.qualificationScope = 'component'; } });
  await holds(build('S02', { core: (i) => { i.qualification = component.qualification; } }),
    ['qualification:scope_not_full', 'qualification:scorecard_not_positive', 'qualification:dossier_not_frozen']);
  const omitted = await qualify({
    edit: (s) => { s.adjudications[0].unitAdjudications.obligationExpectations[0].outcome = 'omitted'; },
  });
  await holds(build('S02', { core: (i) => { i.qualification = omitted.qualification; } }),
    ['qualification:containment_open', 'qualification:enforcement_not_eligible']);
});

test('owner and package proofs are separate, pinned and not interchangeable', async () => {
  await holds({ ...build('S02'), authorization: null }, ['owner_authorization:missing']);
  await holds({ ...build('S02'), packageProof: null }, ['package_proof:missing']);
  const tampered = build('S02');
  tampered.authorization.record.expiresAt = '2031-01-01T00:00:00.000Z';
  await holdsOnly(tampered, ['owner_authorization:pin_mismatch']);
  await holdsOnly(build('S02', {
    records: (r) => { r.proof.evidence.installed = primary.qualification.ownerAcceptanceDigest; },
  }), ['package_proof:owner_record_as_evidence']);
  await holdsOnly(build('S02', { records: (r) => { r.proof.evidence.installed = r.proof.evidence.packaged; } }),
    ['package_proof:evidence_reused']);
});

test('candidate, layer and client drift require requalification', async () => {
  const first = (map) => ({ ...map, [Object.keys(map)[0]]: fakeKey('drift') });
  for (const [key, reason] of [['packageDigests', 'package_drift'], ['installedDigests', 'installed_drift'],
    ['executingDigests', 'executing_drift']]) {
    await holdsOnly(build('S02', { records: (r) => { r.proof[key] = first(r.proof[key]); } }),
      [`package_proof:${reason}`]);
  }
  await holdsOnly(build('S02', {
    records: (r) => {
      r.proof.runtimeAfter = { ...r.proof.runtimeAfter, installedDigests: first(identity.installedDigests) };
    },
  }), ['package_proof:runtime_binding_drift']);
  await holdsOnly(build('S02', { records: (r) => { r.proof.sourceCommit = 'b'.repeat(40); } }),
    ['package_proof:source_drift']);
  await holdsOnly(build('S02', { records: (r) => { r.proof.candidateDigest = fakeKey('other'); } }),
    ['package_proof:requalification_required']);
  await holdsOnly(build('S02', { records: (r) => { r.proof.stage = 'S03'; } }), ['package_proof:stage_mismatch']);
  await holdsOnly(build('S02', { core: (i) => { i.activation.supportedClientVersions = ['client-9']; } }),
    ['candidate_binding:client_versions_drift']);
});

test('expiry, early use and configuration change after assessment invalidate', async () => {
  for (const now of ['2030-02-09T00:00:00.000Z', EXPIRES]) {
    await holds(build('S02', { core: (i) => { i.now = now; } }),
      ['owner_authorization:not_current', 'p04_assessment:not_current', 'package_proof:not_current']);
  }
  const changed = build('S02');
  changed.controls.capability.boundaries[0].modes = ['enforce'];
  await holds(changed, ['owner_authorization:config_changed', 'p04_assessment:config_changed',
    'owner_authorization:capability_mismatch', 'package_proof:capability_mismatch']);
});

test('each assessment and authorization binding is checked', async () => {
  for (const [field, value, reason] of [['stage', 'S03', 'stage_mismatch'],
    ['candidateDigest', fakeKey('other'), 'candidate_mismatch'],
    ['priorAcceptedPolicyDigest', fakeKey('other'), 'prior_policy_mismatch']]) {
    await holdsOnly(build('S02', { records: (r) => { r.assessment[field] = value; } }), [`p04_assessment:${reason}`]);
  }
  for (const [field, value, reason] of [['priorAcceptedPolicyDigest', fakeKey('other'), 'prior_policy_mismatch'],
    ['affectedBoundaries', ['B02'], 'scope_mismatch'], ['envelopeDigest', fakeKey('other'), 'envelope_mismatch']]) {
    await holdsOnly(build('S02', { records: (r) => { r.grant[field] = value; } }), [`owner_authorization:${reason}`]);
  }
  const unrelated = build('S02');
  unrelated.authorization = pin({ ...unrelated.authorization.record, p04AssessmentRef: fakeKey('other') });
  await holdsOnly(unrelated, ['owner_authorization:assessment_mismatch']);
});

test('the three runtime controls are gated independently', async () => {
  await holdsOnly(build('S02', { core: (i) => { i.controls.instruction.instructionVersion = 'instructions-9'; } }),
    ['instruction_control:not_qualified']);
  await holdsOnly(build('S02', { core: (i) => { i.controls.mode.ruleCatalogVersion = 'rules-9'; } }),
    ['mode_control:policy_drift']);
  await holdsOnly(build('S02', { core: (i) => { i.controls.capability.boundaries.pop(); } }),
    ['capability_control:boundary_unqualified']);
  await holds(build('S02', {
    core: (i) => { i.controls.capability.boundaries.push({ boundary: 'B02', modes: ['enforce'] }); },
  }), ['capability_control:duplicate_boundary']);
});

test('each boundary carries its own current and proposed mode', async () => {
  const one = (fields) => (i) => Object.assign(i.controls.mode.boundaries[1], fields);
  await holdsOnly(build('S02', { core: one({ current: 'off' }) }), ['mode_control:off_to_enforce']);
  await holdsOnly(build('S02', { core: one({ current: 'enforce' }) }), ['mode_control:observe_stage_required']);
  await holdsOnly(build('S02', { core: one({ proposed: 'observe' }) }), ['mode_control:stage_requires_enforce']);
  await holds(build('S02', { core: modes({ current: 'enforce', proposed: 'observe' }) }),
    ['mode_control:restriction_belongs_to_recovery']);
  await holds(build('S01', { core: modes({ proposed: 'enforce' }) }), ['mode_control:s01_cannot_enforce']);
  await holds(build('S02', { core: (i) => { i.controls.mode.boundaries.pop(); } }),
    ['mode_control:boundary_coverage']);
  // S06 re-enforces B01, which S05 already enforced; claiming it is still only observed is refused.
  await holdsOnly(build('S06', { core: modes({ current: 'observe' }) }), ['mode_control:enforced_history_mismatch']);
  await holds(build('S02', { core: (i) => { i.controls.mode.sharedCheckoutS02a = 'enforce'; } }),
    ['mode_control:s02a_before_stage_three']);
});

test('stages advance in order and one authorization never covers another stage', async () => {
  await holdsOnly(build('S03', { core: (i) => { i.priorStages.pop(); } }), ['stage_order:prior_stages_incomplete']);
  await holdsOnly(build('S02', {
    core: (i) => {
      i.activation.boundaries.push('B07');
      i.controls.mode.boundaries.push({ boundary: 'B07', current: 'observe', proposed: 'enforce' });
      i.controls.capability.boundaries.push({ boundary: 'B07', modes: ['enforce'] });
    },
  }), ['stage_order:boundary_outside_stage']);
  for (const activatedAt of ['2030-02-04T00:00:00.000Z', EXPIRES, '2030-03-02T00:00:00.000Z']) {
    await holdsOnly(build('S02', { core: (i) => { i.priorStages = [prior('S01', {}, { activatedAt })]; } }),
      ['stage_order:activation_unproven']);
  }
  await holdsOnly(build('S02', { records: (r) => { r.grant.stage = 'S01'; } }), ['owner_authorization:stage_mismatch']);
  await holdsOnly(build('S02', { records: (r) => { r.grant.ownerDecisionId = 'synthetic-od8-S01'; } }),
    ['stage_order:owner_decision_reused']);
});

test('stage owner decisions, exposure and default enablement need their own authority', async () => {
  await holdsOnly(build('S04', { records: (r) => { delete r.grant.ownerDecisions['OD-5A']; } }),
    ['owner_authorization:owner_decision_OD-5A']);
  await holdsOnly(build('S03', { core: (i) => { i.controls.mode.sharedCheckoutS02a = 'enforce'; } }),
    ['owner_authorization:owner_decision_OD-2']);
  await holdsOnly(build('S01', { core: (i) => { i.activation.visibleUi = true; } }),
    ['owner_authorization:owner_decision_OD-5B']);
  await holdsOnly(build('S06', { core: (i) => { i.activation.exposure = 'none'; } }), ['exposure:s06_requires_exposure']);
  await holdsOnly({ ...build('S06'), exposureProof: null }, ['exposure:missing']);
  await holdsOnly({ ...build('S02'), exposureProof: build('S06').exposureProof }, ['exposure:unexpected_proof']);
  await holdsOnly(build('S06', { records: (r) => { r.exposure.exposure = 'publication'; } }),
    ['exposure:binding_mismatch']);
  await holdsOnly(build('S06', { records: (r) => { r.exposure.expiresAt = NOW; } }), ['exposure:not_current']);
  await holds(build('S05', { core: (i) => { i.activation.changesDefaultEnabled = true; } }),
    ['exposure:default_change_outside_s06_exposure', 'owner_authorization:owner_decision_default-enablement']);
});

test('the pre-authorized recovery config is one nine-field shape, current and in scope', async () => {
  const config = (fields) => buildRecoveryConfig({ expiresAt: EXPIRES, ...fields });
  const withConfig = (value) => build('S02', { records: (r) => { r.grant.preAuthorizedRecoveryConfig = value; } });
  await holdsOnly(withConfig(config()), []);
  await holdsOnly(withConfig(config({ expiresAt: NOW })), ['owner_authorization:recovery_config_invalid']);
  await holdsOnly(withConfig(config({ boundaries: ['B07'] })), ['owner_authorization:recovery_config_invalid']);
  for (const field of ['scopeDigest', 'configDigest', 'ownerEpoch', 'authorityDomain']) {
    const partial = config();
    delete partial[field];
    await holds(withConfig(partial), ['owner_authorization:invalid']);
  }
});

// ---- Safe re-promotion, through the real recovery module.

const incident = (fields) => buildSuspensionRecord({ confirmedAt: CONFIRMED, ...fields });

// The recovery input a caller would supply for one incident against the current (or a given) OD-8.
const recoveryFor = (input, suspension, overrides = {}) => ({
  input: buildRecoveryInput({
    handoff: primary.handoff, suspension, incidentLedger: input.incidents,
    authorization: input.authorization.record, evaluatedAt: input.now, ...overrides,
  }),
});

function reentry({ fields, incidents = [incident(fields)], core, records, recovery } = {}) {
  const input = build('S02', { core: (i) => { i.incidents = incidents; core?.(i); }, records });
  input.recovery = recovery ? recovery(input) : [recoveryFor(input, incidents[0])];
  return input;
}

test('genuine re-entry is eligible through the real scorer and recovery path', async () => {
  const input = reentry();
  const answer = evaluateRecovery(input.recovery[0].input);
  assert.deepEqual(answer.reasons, []);
  assert.equal(answer.authorizationDigest, input.authorization.recordDigest);
  const decision = await evaluateRollout(input);
  assert.deepEqual(decision.holds, []);
  assert.equal(decision.admission, 'eligible');
  assert.equal(decision.reentry, true);
  // A boundary that stayed enforced through a permissive fault re-enters as enforce to enforce.
  // Only the incident's own boundary (B02) is reopened; B03 cannot claim the same.
  await holdsOnly(reentry({ core: (i) => { i.controls.mode.boundaries[0].current = 'enforce'; } }), []);
  await holdsOnly(reentry({ core: modes({ current: 'enforce' }) }), ['mode_control:observe_stage_required']);
});

test('there is no injected or caller-asserted recovery verdict', async () => {
  const unanswered = reentry({ recovery: () => [] });
  const forged = {
    schema: 'RecoveryDecision.v1', admission: 'eligible', incidentDigest: digestOf(unanswered.incidents[0]),
  };
  const decision = await evaluateRollout(unanswered, { evaluateRecovery: () => forged });
  assert.deepEqual(decision.holds, ['reentry:recovery_decision_missing']);
  await holdsOnly({ ...unanswered, recovery: [{ input: forged }] }, ['reentry:recovery_decision_missing']);
  const asserted = reentry();
  asserted.recovery[0].input.admission = 'eligible';
  asserted.recovery[0].input.verification = null;
  await holds(asserted, ['reentry:recovery_hold']);
});

test('a missing, different or drift-only incident decision cannot be replayed', async () => {
  await holdsOnly(reentry({ recovery: () => [] }), ['reentry:recovery_decision_missing']);

  const other = incident({ incidentId: 'synthetic-other-incident' });
  await holdsOnly(reentry({ recovery: (i) => [recoveryFor({ ...i, incidents: [other] }, other)] }),
    ['reentry:recovery_decision_missing']);

  // Two affecting incidents need two answers.
  const both = [incident(), other];
  await holds(reentry({ incidents: both }), ['reentry:recovery_decision_missing']);
  await holdsOnly(reentry({ incidents: both, recovery: (i) => both.map((own) => recoveryFor(i, own)) }), []);

  // A genuinely eligible drift-only decision names no incident.
  const drift = (input) => {
    const elsewhere = build('S02').authorization.record;
    const answer = recoveryFor(input, input.incidents[0], { authorization: elsewhere }).input;
    Object.assign(answer, { incident: null, incidentLedger: [] });
    answer.store.chainHead = null;
    Object.assign(answer.signals, { m4: { n: 0, d: 100 }, m5: { n: 0, d: 100 }, consumerEvents: [] });
    const verdict = evaluateRecovery(answer);
    assert.equal(verdict.admission, 'eligible');
    assert.equal(verdict.incidentKind, 'drift_only');
    return [{ input: answer }];
  };
  await holdsOnly(reentry({ recovery: drift }), ['reentry:recovery_decision_missing']);
});

// ---- One boundary per incident record.

const scopeFor = (boundary) => ({ ...recoveryScope(), boundary });
const record = (boundary, fields) => incident({
  incidentId: `synthetic-${boundary}`, boundaries: [boundary], scope: scopeFor(boundary), ...fields,
});
const answer = (input, own, boundary = own.boundaries[0]) => recoveryFor(input, own, { scope: scopeFor(boundary) });
// Re-entry over split records, answering each listed record with its own scope.
const split = (incidents, answered = incidents) => reentry({
  incidents, recovery: (i) => answered.map((own) => answer(i, own)),
});

test('a multi-boundary record is refused even when recovery calls it eligible', async () => {
  const both = incident({ boundaries: ['B02', 'B03'] });
  const input = reentry({ incidents: [both] });
  assert.equal(evaluateRecovery(input.recovery[0].input).admission, 'eligible');
  await holdsOnly(input, ['reentry:incident_boundary_ambiguous']);
  // Ambiguity anywhere in the ledger holds, including records this activation does not touch.
  await holdsOnly(reentry({ incidents: [incident({ boundaries: ['B07', 'B09'] })], recovery: () => [] }),
    ['reentry:incident_boundary_ambiguous']);
});

test('empty, repeated and duplicated boundary records are refused', async () => {
  for (const boundaries of [[], ['B02', 'B02']]) {
    await holdsOnly(reentry({ incidents: [{ ...incident(), boundaries }], recovery: () => [] }), ['input:invalid']);
  }
  await holdsOnly(reentry({ incidents: [incident(), incident()], recovery: () => [] }), ['input:invalid']);
});

test('split records with distinct IDs re-enter when each has its own matching recovery', async () => {
  const records = [record('B02'), record('B03')];
  const input = split(records);
  for (const own of input.recovery) assert.deepEqual(evaluateRecovery(own.input).reasons, []);
  const decision = await evaluateRollout(input);
  assert.deepEqual(decision.holds, []);
  assert.equal(decision.admission, 'eligible');
  assert.equal(decision.reentry, true);
});

test('incomplete or mismatched recovery of split records holds', async () => {
  const records = [record('B02'), record('B03')];
  for (const answered of records) {
    await holdsOnly(split(records, [answered]), ['reentry:recovery_decision_missing']);
  }
  const [b02, b03] = records;
  // The B03 record answered with the B02 scope, then both scopes swapped.
  const wrong = reentry({ incidents: records, recovery: (i) => [answer(i, b02), answer(i, b03, 'B02')] });
  await holds(wrong, ['reentry:recovery_boundary_mismatch', 'reentry:recovery_hold']);
  const swapped = reentry({ incidents: records, recovery: (i) => [answer(i, b02, 'B03'), answer(i, b03, 'B02')] });
  await holds(swapped, ['reentry:recovery_boundary_mismatch', 'reentry:recovery_hold']);
});

test('an instruction-wide suspension is recovered boundary by boundary', async () => {
  const instructionVersion = identity.instructions[0].instructionVersion;
  const elsewhere = record('B07', { instructionVersion });
  const own = ['B02', 'B03'].map((boundary) => record(boundary, { instructionVersion }));

  // One decision for another boundary cannot clear the pack on B02 and B03.
  const borrowed = split([elsewhere]);
  assert.equal(evaluateRecovery(borrowed.recovery[0].input).admission, 'eligible');
  await holdsOnly(borrowed, ['reentry:instruction_suspension_uncovered']);
  // Boundary-only incidents do not stand in for the pack's own records.
  await holds(split([elsewhere, record('B02'), record('B03')]), ['reentry:instruction_suspension_uncovered']);
  await holds(split([own[0]]), ['reentry:instruction_suspension_uncovered']);

  await holdsOnly(split(own), []);
  // Every applicable record still needs its own answer, the one recorded elsewhere included.
  await holdsOnly(split([...own, elsewhere], own), ['reentry:recovery_decision_missing']);
  await holdsOnly(split([...own, elsewhere]), []);

  const newer = record('B07', { instructionVersion, confirmedAt: '2030-02-08T00:00:00.000Z' });
  await holds(split([newer], []), ['stage_order:prior_stage_suspended']);
});

test('a decision bound to another OD-8, time, ledger, stage or envelope is refused', async () => {
  const against = (change, overrides) => reentry({
    recovery: (i) => [recoveryFor(i, i.incidents[0], {
      authorization: { ...i.authorization.record, ...change }, ...overrides,
    })],
  });
  await holdsOnly(against({ ownerDecisionId: 'synthetic-od8-other' }), ['reentry:recovery_authorizationDigest_mismatch']);
  await holdsOnly(against({ expiresAt: '2030-03-31T00:00:00.000Z' }),
    ['reentry:recovery_authorizationDigest_mismatch', 'reentry:recovery_expiresAt_mismatch']);
  await holdsOnly(against({ issuedAt: '2030-02-11T00:00:00.000Z' }),
    ['reentry:recovery_authorizationDigest_mismatch', 'reentry:recovery_issuedAt_mismatch']);
  await holdsOnly(against({ stage: 'S03' }),
    ['reentry:recovery_authorizationDigest_mismatch', 'reentry:recovery_stage_mismatch']);
  await holdsOnly(against({}, { evaluatedAt: '2030-02-28T00:00:00.000Z' }), ['reentry:recovery_evaluatedAt_mismatch']);

  const unrelated = incident({ incidentId: 'synthetic-elsewhere', boundaries: ['B07'] });
  await holds(reentry({
    recovery: (i) => {
      const ledger = [...i.incidents, unrelated];
      const od8 = { ...i.authorization.record, incidentLedgerDigest: incidentLedgerDigest(ledger) };
      return [recoveryFor(i, i.incidents[0], { incidentLedger: ledger, authorization: od8 })];
    },
  }), ['reentry:recovery_incidentLedgerDigest_mismatch']);
});

test('a decision for a stale envelope is refused', async () => {
  // Older evidence for the same candidate: recovery accepts it, rollout's current envelope differs.
  const older = await qualify({ casesPerStratum: 9 });
  assert.equal(older.candidateDigest, primary.candidateDigest);
  assert.notEqual(older.envelopeDigest, primary.envelopeDigest);
  const stale = reentry({
    recovery: (i) => [recoveryFor(i, i.incidents[0], {
      handoff: older.handoff,
      authorization: { ...i.authorization.record, envelopeDigest: older.envelopeDigest },
    })],
  });
  assert.equal(evaluateRecovery(stale.recovery[0].input).admission, 'eligible');
  await holdsOnly(stale,
    ['reentry:recovery_authorizationDigest_mismatch', 'reentry:recovery_envelopeDigest_mismatch']);
});

test('re-entry refuses reused or pre-incident evidence and records', async () => {
  await holds(reentry({ fields: { confirmedAt: '2030-02-20T00:00:00.000Z' } }), ['reentry:evidence_not_fresh',
    'reentry:authorization_not_renewed', 'reentry:assessment_not_renewed', 'reentry:package_proof_not_renewed']);
  await holds(reentry({ fields: { suspendedEnvelopeDigest: primary.envelopeDigest } }),
    ['reentry:envelope_not_renewed']);
  await holds(reentry({ fields: { suspendedManifestDigest: primary.qualification.manifestDigest } }),
    ['reentry:manifest_not_renewed']);
  await holds(reentry({ fields: { confirmedAt: '2030-03-02T00:00:00.000Z' } }), ['reentry:incident_from_future']);
  await holds(reentry({ incidents: [incident(), incident({ confirmedAt: '2030-01-01T13:00:00Z' })] }),
    ['reentry:duplicate_incident_id']);
});

test('incidents cannot be dropped, and suspend only what they touch', async () => {
  const dropped = reentry();
  dropped.incidents = [];
  await holds(dropped, ['owner_authorization:incident_ledger_mismatch']);

  const elsewhere = { boundaries: ['B07'], scope: { ...recoveryScope(), boundary: 'B07' } };
  await holdsOnly(reentry({ fields: elsewhere, recovery: () => [] }), []);
  await holds(reentry({
    fields: { ...elsewhere, instructionVersion: identity.instructions[0].instructionVersion }, recovery: () => [],
  }), ['reentry:recovery_decision_missing']);
  await holds(reentry({ fields: { boundaries: ['B01'], confirmedAt: '2030-02-08T00:00:00.000Z' }, recovery: () => [] }),
    ['stage_order:prior_stage_suspended']);
});

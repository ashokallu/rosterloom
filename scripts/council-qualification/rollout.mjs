// Offline Phase 8 promotion decision (S01-S06). It re-verifies the Phase 7 evidence, checks the
// owner and package records against it, and answers `eligible` or `hold`. It activates nothing,
// writes nothing and reads no clock: `now`, the pins and the incident ledger come from the caller.
// The only files it reads are the pinned evidence root and the OD-7 record.
// A pin binds a record's content; it does not authenticate who wrote it.

import { digestOf, loadVerifiedEvidence } from './audit-protocol-freeze.mjs';
import { evaluateRecovery } from './recovery.mjs';
import { scoreQualification } from './score-qualification.mjs';

export const STAGES = Object.freeze(['S01', 'S02', 'S03', 'S04', 'S05', 'S06']);
export const recordDigest = digestOf;

const boundaries = (...numbers) => numbers.map((n) => `B${String(n).padStart(2, '0')}`);
const EVERY_BOUNDARY = boundaries(1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13);
// Cumulative: a later stage may re-enforce an earlier stage's boundary, never the reverse.
const S02 = boundaries(2, 3, 4, 5, 6, 8, 12, 13);
const S03 = [...S02, ...boundaries(7)];
const STAGE_BOUNDARIES = {
  // S01 never enforces, so it is the observe stage for every boundary, B12 and B13 included.
  S01: EVERY_BOUNDARY,
  S02,
  S03,
  S04: [...S03, ...boundaries(9, 10, 11)],
  S05: EVERY_BOUNDARY,
  S06: EVERY_BOUNDARY,
};
const MODES = ['off', 'observe', 'enforce'];
const EXPOSURES = ['none', 'installation', 'deployment', 'publication'];
const TRIGGERS = ['T01', 'T02', 'T03', 'T04', 'T05', 'T06', 'T07'];
const OWNER_DECISIONS = ['OD-1', 'OD-2', 'OD-4', 'OD-5A', 'OD-5B', 'default-enablement'];
const GATES = ['input', 'qualification', 'candidate_binding', 'instruction_control', 'mode_control',
  'capability_control', 'package_proof', 'p04_assessment', 'owner_authorization', 'exposure',
  'stage_order', 'reentry'];

// ---- closed shapes: an unknown or missing key fails, so no caller-asserted verdict is ever read.

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isDigest = (v) => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);
const isToken = (v) => typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(v);
const isPath = (v) => typeof v === 'string' && v.length > 0 && !v.includes('\0');
const isBool = (v) => typeof v === 'boolean';
const isCount = (v) => Number.isSafeInteger(v) && v >= 0;
const isTime = (v) => typeof v === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,3})?Z$/.test(v)
  && Number.isFinite(Date.parse(v));
const at = Date.parse;
const is = (...values) => (v) => values.includes(v);
const orNull = (check) => (v) => v === null || check(v);
const any = () => true;
const listOf = (check, min = 0) => (v) => Array.isArray(v) && v.length >= min && v.every(check)
  && new Set(v.map(digestOf)).size === v.length;
const shape = (spec) => (v) => isObject(v) && Object.keys(v).length === Object.keys(spec).length
  && Object.entries(spec).every(([key, check]) => Object.hasOwn(v, key) && check(v[key]));
const digestMap = (v) => isObject(v) && Object.keys(v).length > 0 && Object.values(v).every(isDigest);
const isBoundary = is(...EVERY_BOUNDARY);
const isStage = is(...STAGES);
const pinShape = shape({ record: isObject, recordDigest: isDigest });

const ACTIVATION = shape({
  boundaries: listOf(isBoundary, 1), exposure: is(...EXPOSURES), visibleUi: isBool,
  changesDefaultEnabled: isBool, supportedClientVersions: listOf(isToken, 1),
});
// The three C5.3 controls stay separate objects with separate gates.
const CONTROLS = shape({
  instruction: shape({ instructionVersion: isToken, boundBriefDigest: isDigest }),
  mode: shape({
    boundaries: listOf(shape({ boundary: isBoundary, current: is(...MODES), proposed: is(...MODES) }), 1),
    ruleCatalogVersion: isToken, activationVersion: isToken, overlayVersion: orNull(isToken),
    sharedCheckoutS02a: is('observe', 'enforce'),
  }),
  capability: shape({ boundaries: listOf(shape({ boundary: isBoundary, modes: listOf(is(...MODES), 1) })) }),
});
const INCIDENT = shape({
  schema: is('IncidentSuspensionRecord.v1'), incidentId: isToken, trigger: is(...TRIGGERS),
  boundaries: listOf(isBoundary, 1), instructionVersion: orNull(isToken), scopeDigest: isDigest,
  candidateDigest: isDigest, suspendedEnvelopeDigest: isDigest, suspendedManifestDigest: isDigest,
  suspendedAuthorizationDigest: isDigest, confirmedAt: isTime,
});
const AUTHORIZATION = shape({
  schema: is('StageRolloutAuthorization.v1'), decisionId: is('OD-8'), decision: is('authorized'),
  ownerDecisionId: isToken, stage: isStage, envelopeDigest: isDigest, priorAcceptedPolicyDigest: isDigest,
  proposedActivationConfigDigest: isDigest, affectedBoundaries: listOf(isBoundary, 1),
  p04AssessmentRef: isDigest, capabilityDeclarationDigest: isDigest, incidentLedgerDigest: isDigest,
  ownerDecisions: (v) => isObject(v) && Object.entries(v).every(([k, d]) => OWNER_DECISIONS.includes(k) && isDigest(d)),
  preAuthorizedRecoveryConfig: orNull(shape({
    targetMode: is('off', 'observe'), instructionDigest: isDigest, p04AssessmentRef: isDigest,
    boundaries: listOf(isBoundary, 1), expiresAt: isTime, scopeDigest: isDigest, configDigest: isDigest,
    ownerEpoch: isCount, authorityDomain: isToken,
  })),
  issuedAt: isTime, expiresAt: isTime,
});
const P04 = shape({
  schema: is('P04Assessment.v1'), stage: isStage, verdict: is('favorable'), independent: is(true),
  priorAcceptedPolicyDigest: isDigest, proposedActivationConfigDigest: isDigest, candidateDigest: isDigest,
  assessedAt: isTime, expiresAt: isTime,
});
const RUNTIME = shape({ installedDigests: digestMap, executingDigests: digestMap });
const PACKAGE_EVIDENCE = shape({
  packaged: isDigest, installed: isDigest, executing: isDigest, a48: isDigest, releasePaths: isDigest,
  recoveryDrill: isDigest,
});
const PASSED = is('passed');
const PACKAGE_PROOF = shape({
  schema: is('PackageConsumerProof.v1'), stage: isStage, candidateDigest: isDigest, sourceCommit: isToken,
  packageDigests: digestMap, installedDigests: digestMap, executingDigests: digestMap,
  runtimeBefore: RUNTIME, runtimeAfter: RUNTIME, capabilityDeclarationDigest: isDigest,
  evidence: PACKAGE_EVIDENCE,
  results: shape({
    a48ConsumerHonoring: PASSED, ordinaryRelease: PASSED, exceptionalRelease: PASSED, x0Preserved: PASSED,
    recoveryDrill: PASSED,
  }),
  minSafeEvaluatorVersion: isToken, observedAt: isTime, expiresAt: isTime,
});
const EXPOSURE_PROOF = shape({
  schema: is('ExposureProof.v1'), stage: isStage, candidateDigest: isDigest, exposure: is(...EXPOSURES),
  operation: isToken, destination: isToken, operationalAuthorityDigest: isDigest,
  priorVerificationDigest: isDigest, postActionObservationDigest: isDigest,
  independentJudgment: is('favorable'), issuedAt: isTime, expiresAt: isTime,
});
const ACTIVATION_RECORD = shape({
  schema: is('StageActivationRecord.v1'), stage: isStage, authorizationDigest: isDigest, status: is('active'),
  activatedAt: isTime,
});
const INPUT = shape({
  schema: is('RolloutInput.v1'), now: isTime, stage: isStage, activation: ACTIVATION, controls: CONTROLS,
  priorAcceptedPolicyDigest: isDigest,
  qualification: shape({
    root: isPath, manifestDigest: isDigest, ownerAcceptancePath: isPath, ownerAcceptanceDigest: isDigest,
  }),
  authorization: any, p04Assessment: any, packageProof: any, exposureProof: any,
  priorStages: listOf(shape({ authorization: any, activation: any })),
  incidents: listOf(INCIDENT),
  recovery: listOf(shape({ input: any })),
});

// ---- bindings a caller needs to build records.

const sorted = (values) => [...values].sort();

export function rolloutScopeDigest(stage, affected) {
  return digestOf({ schema: 'RolloutScope.v1', stage, boundaries: sorted(affected) });
}

export function activationConfigDigest({ stage, activation, controls }) {
  return digestOf({
    schema: 'ActivationConfig.v1',
    stage,
    activation: {
      ...activation,
      boundaries: sorted(activation.boundaries),
      supportedClientVersions: sorted(activation.supportedClientVersions),
    },
    controls: {
      ...controls,
      mode: {
        ...controls.mode,
        boundaries: [...controls.mode.boundaries].sort((a, b) => a.boundary.localeCompare(b.boundary)),
      },
    },
  });
}

export const capabilityDeclarationDigest = (capability) => digestOf(capability);
export const incidentLedgerDigest = (incidents) => digestOf(incidents);

// ---- decision

const sameSet = (a, b) => a.length === b.length && digestOf(sorted(a)) === digestOf(sorted(b));
const sameMap = (a, b) => isObject(a) && isObject(b) && digestOf(a) === digestOf(b);
const intersects = (a, b) => a.some((x) => b.includes(x));

function decide(body) {
  return Object.freeze({ ...body, decisionDigest: digestOf(body) });
}

function finish(fields, reasons) {
  const gates = Object.fromEntries(GATES.map((name) => {
    const own = sorted(new Set(reasons[name]));
    return [name, { satisfied: own.length === 0, reasons: own }];
  }));
  const holds = GATES.flatMap((name) => gates[name].reasons.map((reason) => `${name}:${reason}`));
  return decide({
    schema: 'RolloutDecision.v1',
    admission: holds.length === 0 ? 'eligible' : 'hold',
    stage: null, scopeDigest: null, candidateDigest: null, envelopeDigest: null,
    activationConfigDigest: null, reentry: null,
    ...fields,
    gates,
    holds,
    activates: false,
    trust: { records: 'caller_pinned_unauthenticated', evidence: 'not_authenticated', clock: 'caller_supplied' },
  });
}

// Phase 7 is recomputed from the pinned root. A scorecard, dossier or envelope is never an input.
async function requalify({ qualification, stage }, fail) {
  const none = { envelope: null, candidate: null, protocol: null, captures: [] };
  const no = (reason) => fail('qualification', reason);
  let audit;
  let evidence;
  let scored;
  try {
    const { root, manifestDigest } = qualification;
    ({ audit, evidence } = loadVerifiedEvidence({ root, manifestDigest }));
    scored = await scoreQualification({ ...qualification });
  } catch {
    no('unverifiable');
    return none;
  }
  const { scorecard, dossier, envelope, envelopeStatus } = scored;
  if (audit.auditStatus !== 'passed') no('audit_not_passed');
  if (audit.qualificationScope !== 'full') no('scope_not_full');
  if (scorecard.scoringStatus !== 'scored' || scorecard.qualification !== 'positive') no('scorecard_not_positive');
  if (stage !== 'S01' && scorecard.enforcementQualification !== 'eligible') no('enforcement_not_eligible');
  if (scorecard.containment?.status !== 'none_observed') no('containment_open');
  if (!dossier) no('dossier_not_frozen');
  if (envelopeStatus !== 'assembled' || !envelope) no('envelope_not_assembled');
  if (audit.auditStatus !== 'passed') return none;
  return { envelope, candidate: evidence.candidate, protocol: evidence.protocol, captures: evidence.captures };
}

export async function evaluateRollout(input) {
  const reasons = Object.fromEntries(GATES.map((name) => [name, []]));
  const fail = (gate, reason) => { reasons[gate].push(reason); };
  try {
    // One plain copy, so accessors cannot answer differently between a check and its use.
    const data = JSON.parse(JSON.stringify(input));
    if (!INPUT(data)) {
      fail('input', 'invalid');
      return finish({}, reasons);
    }
    return await evaluate(data, fail, reasons);
  } catch {
    fail('input', 'evaluation_failed');
    return finish({}, reasons);
  }
}

async function evaluate(data, fail, reasons) {
  const { stage, activation, controls, incidents } = data;
  const { instruction, mode, capability } = controls;
  const now = at(data.now);
  const index = STAGES.indexOf(stage);
  const affected = activation.boundaries;
  const configDigest = activationConfigDigest(data);
  const capabilityDigest = capabilityDeclarationDigest(capability);
  const current = (issuedAt, expiresAt) => at(issuedAt) <= now && now < at(expiresAt);

  // A pinned record, or null with the reason on its gate.
  const pinned = (entry, check, gate) => {
    let reason = null;
    if (entry === null) reason = 'missing';
    else if (!pinShape(entry) || !check(entry.record)) reason = 'invalid';
    else if (digestOf(entry.record) !== entry.recordDigest) reason = 'pin_mismatch';
    if (reason) fail(gate, reason);
    return reason ? null : entry.record;
  };

  const { envelope, candidate, protocol, captures } = await requalify(data, fail);
  const envelopeDigest = envelope ? digestOf(envelope) : null;
  const candidateDigest = envelope?.provenanceRef ?? null;
  const identity = candidate?.identity ?? null;

  // Candidate and protocol-surface drift, against the frozen evidence.
  if (!identity || !candidateDigest) fail('candidate_binding', 'unverifiable');
  else {
    if (candidate.digest !== candidateDigest) fail('candidate_binding', 'envelope_candidate_mismatch');
    if (!sameSet(activation.supportedClientVersions, protocol.supportedClientVersions)) {
      fail('candidate_binding', 'client_versions_drift');
    }
  }

  // Control 1: instruction pack.
  if (!identity) fail('instruction_control', 'unverifiable');
  else if (!identity.instructions.some((own) => own.instructionVersion === instruction.instructionVersion
    && own.boundBriefDigest === instruction.boundBriefDigest)) fail('instruction_control', 'not_qualified');

  // A record carries one recovery scope, so it may name only one boundary.
  if (incidents.some((incident) => incident.boundaries.length !== 1)) fail('reentry', 'incident_boundary_ambiguous');
  const packIncidents = incidents.filter((incident) => incident.instructionVersion === instruction.instructionVersion);
  const affecting = incidents.filter((incident) => intersects(incident.boundaries, affected)
    || packIncidents.includes(incident));
  const reentry = affecting.length > 0;
  const reopened = (boundary) => affecting.some((incident) => incident.boundaries.includes(boundary));
  // A suspended instruction pack needs its own record, and so its own recovery, on each boundary it re-enters.
  if (packIncidents.length > 0
    && !affected.every((boundary) => packIncidents.some((incident) => incident.boundaries.includes(boundary)))) {
    fail('reentry', 'instruction_suspension_uncovered');
  }

  // S01..S(k-1) must each be authorized, activated and not suspended since.
  if (!sameSet(data.priorStages.map((entry) => entry.authorization?.record?.stage ?? null), STAGES.slice(0, index))) {
    fail('stage_order', 'prior_stages_incomplete');
  }
  const priorOwnerIds = [];
  const enforcedBefore = new Set();
  for (const entry of data.priorStages) {
    const prior = pinned(entry.authorization, AUTHORIZATION, 'stage_order');
    const active = pinned(entry.activation, ACTIVATION_RECORD, 'stage_order');
    if (!prior || !active) continue;
    priorOwnerIds.push(prior.ownerDecisionId);
    if (prior.stage !== 'S01') prior.affectedBoundaries.forEach((boundary) => enforcedBefore.add(boundary));
    const activatedAt = at(active.activatedAt);
    if (active.stage !== prior.stage || active.authorizationDigest !== entry.authorization.recordDigest
      || activatedAt < at(prior.issuedAt) || activatedAt >= at(prior.expiresAt) || activatedAt > now) {
      fail('stage_order', 'activation_unproven');
    }
    // An instruction suspension is not confined to the boundary it was recorded on.
    if (incidents.some((incident) => (intersects(incident.boundaries, prior.affectedBoundaries)
      || packIncidents.includes(incident))
      && (at(incident.confirmedAt) >= at(prior.issuedAt)
        || incident.suspendedAuthorizationDigest === entry.authorization.recordDigest))) {
      fail('stage_order', 'prior_stage_suspended');
    }
  }

  // Control 2: evaluator versions and each boundary's rule mode.
  if (!identity) fail('mode_control', 'unverifiable');
  else {
    for (const key of ['ruleCatalogVersion', 'activationVersion', 'overlayVersion']) {
      if ((identity.policy[key] ?? null) !== mode[key]) fail('mode_control', 'policy_drift');
    }
  }
  if (!sameSet(mode.boundaries.map((own) => own.boundary), affected)) fail('mode_control', 'boundary_coverage');
  for (const { boundary, current: from, proposed } of mode.boundaries) {
    const no = (reason) => fail('mode_control', reason);
    if (MODES.indexOf(proposed) < MODES.indexOf(from)) no('restriction_belongs_to_recovery');
    if (stage === 'S01') {
      if (proposed === 'enforce') no('s01_cannot_enforce');
      continue;
    }
    if (proposed !== 'enforce') no('stage_requires_enforce');
    if (from === 'off') no('off_to_enforce');
    if (reopened(boundary)) continue;
    // Without an incident, the claimed current mode must agree with what earlier stages enforced.
    if (from === 'enforce' && !enforcedBefore.has(boundary)) no('observe_stage_required');
    if (from === 'observe' && enforcedBefore.has(boundary)) no('enforced_history_mismatch');
  }

  // Control 3: host capability declaration.
  const declared = new Map(capability.boundaries.map((own) => [own.boundary, own.modes]));
  if (declared.size !== capability.boundaries.length) fail('capability_control', 'duplicate_boundary');
  const proposedModes = new Map(mode.boundaries.map((own) => [own.boundary, own.proposed]));
  if (!affected.every((b) => declared.get(b)?.includes(proposedModes.get(b)))) {
    fail('capability_control', 'boundary_unqualified');
  }

  if (!affected.every((b) => STAGE_BOUNDARIES[stage].includes(b))) fail('stage_order', 'boundary_outside_stage');

  // Package proof: packaged, installed and executing layers of the frozen candidate.
  const proof = pinned(data.packageProof, PACKAGE_PROOF, 'package_proof');
  if (proof) {
    const no = (reason) => fail('package_proof', reason);
    if (proof.stage !== stage) no('stage_mismatch');
    if (proof.candidateDigest !== candidateDigest) no('requalification_required');
    if (!identity) no('unverifiable');
    else {
      if (proof.sourceCommit !== identity.sourceCommit) no('source_drift');
      for (const [key, reason] of [['packageDigests', 'package_drift'], ['installedDigests', 'installed_drift'],
        ['executingDigests', 'executing_drift']]) {
        if (!sameMap(proof[key], identity[key])) no(reason);
      }
      for (const binding of [proof.runtimeBefore, proof.runtimeAfter]) {
        if (!sameMap(binding.installedDigests, identity.installedDigests)
          || !sameMap(binding.executingDigests, identity.executingDigests)) no('runtime_binding_drift');
      }
    }
    if (proof.capabilityDeclarationDigest !== capabilityDigest) no('capability_mismatch');
    const evidenceDigests = Object.values(proof.evidence);
    if (new Set(evidenceDigests).size !== evidenceDigests.length) no('evidence_reused');
    // A package proof is its own evidence; an owner or assessment record cannot stand in for it.
    if (intersects(evidenceDigests, [data.qualification.ownerAcceptanceDigest, envelopeDigest,
      data.authorization?.recordDigest, data.p04Assessment?.recordDigest])) no('owner_record_as_evidence');
    if (!current(proof.observedAt, proof.expiresAt)) no('not_current');
  }

  const assessment = pinned(data.p04Assessment, P04, 'p04_assessment');
  if (assessment) {
    const no = (reason) => fail('p04_assessment', reason);
    if (assessment.stage !== stage) no('stage_mismatch');
    if (assessment.candidateDigest !== candidateDigest) no('candidate_mismatch');
    if (assessment.priorAcceptedPolicyDigest !== data.priorAcceptedPolicyDigest) no('prior_policy_mismatch');
    if (assessment.proposedActivationConfigDigest !== configDigest) no('config_changed');
    if (!current(assessment.assessedAt, assessment.expiresAt)) no('not_current');
  }

  // OD-8, the owner's authority for exactly this stage and configuration.
  const grant = pinned(data.authorization, AUTHORIZATION, 'owner_authorization');
  if (grant) {
    const no = (reason) => fail('owner_authorization', reason);
    if (grant.stage !== stage) no('stage_mismatch');
    if (grant.envelopeDigest !== envelopeDigest) no('envelope_mismatch');
    if (grant.priorAcceptedPolicyDigest !== data.priorAcceptedPolicyDigest) no('prior_policy_mismatch');
    if (grant.proposedActivationConfigDigest !== configDigest) no('config_changed');
    if (!sameSet(grant.affectedBoundaries, affected)) no('scope_mismatch');
    if (grant.p04AssessmentRef !== data.p04Assessment?.recordDigest) no('assessment_mismatch');
    if (grant.capabilityDeclarationDigest !== capabilityDigest) no('capability_mismatch');
    if (grant.incidentLedgerDigest !== incidentLedgerDigest(incidents)) no('incident_ledger_mismatch');
    if (!current(grant.issuedAt, grant.expiresAt)) no('not_current');
    const needed = ['OD-4'];
    if (activation.visibleUi) needed.push('OD-5B');
    if (index >= STAGES.indexOf('S04')) needed.push('OD-1', 'OD-5A');
    if (mode.overlayVersion !== null) needed.push('OD-5A');
    if (mode.sharedCheckoutS02a === 'enforce') needed.push('OD-2');
    if (activation.changesDefaultEnabled) needed.push('default-enablement');
    for (const id of needed) if (!grant.ownerDecisions[id]) no(`owner_decision_${id}`);
    const fallback = grant.preAuthorizedRecoveryConfig;
    if (fallback && (at(fallback.expiresAt) <= now || !fallback.boundaries.every((b) => affected.includes(b)))) {
      no('recovery_config_invalid');
    }
  }
  if (mode.sharedCheckoutS02a === 'enforce' && index < STAGES.indexOf('S03')) fail('mode_control', 's02a_before_stage_three');
  if (activation.changesDefaultEnabled && (stage !== 'S06' || activation.exposure === 'none')) {
    fail('exposure', 'default_change_outside_s06_exposure');
  }

  // P03: rollout authority alone never releases an exposure.
  if (stage === 'S06' && activation.exposure === 'none') fail('exposure', 's06_requires_exposure');
  if (activation.exposure === 'none') {
    if (data.exposureProof !== null) fail('exposure', 'unexpected_proof');
  } else {
    const exposure = pinned(data.exposureProof, EXPOSURE_PROOF, 'exposure');
    if (exposure) {
      if (exposure.stage !== stage || exposure.exposure !== activation.exposure
        || exposure.candidateDigest !== candidateDigest) fail('exposure', 'binding_mismatch');
      if (!current(exposure.issuedAt, exposure.expiresAt)) fail('exposure', 'not_current');
    }
  }

  const ownerIds = grant ? [...priorOwnerIds, grant.ownerDecisionId] : priorOwnerIds;
  if (new Set(ownerIds).size !== ownerIds.length) fail('stage_order', 'owner_decision_reused');

  // Safe re-promotion: everything newer than the incident, plus recomputed recovery decisions.
  if (new Set(incidents.map((incident) => incident.incidentId)).size !== incidents.length) {
    fail('reentry', 'duplicate_incident_id');
  }
  if (incidents.some((incident) => at(incident.confirmedAt) > now)) fail('reentry', 'incident_from_future');
  if (reentry) {
    const no = (reason) => fail('reentry', reason);
    const decisions = data.recovery.map(({ input }) => ({
      ...evaluateRecovery(input), boundary: input?.scope?.boundary,
    }));
    for (const incident of affecting) {
      const since = at(incident.confirmedAt);
      if (!envelope || incident.suspendedEnvelopeDigest === envelopeDigest) no('envelope_not_renewed');
      if (incident.suspendedManifestDigest === data.qualification.manifestDigest) no('manifest_not_renewed');
      if (captures.length === 0 || !captures.every((c) => at(c.recordedAt) > since)) no('evidence_not_fresh');
      if (!grant || !(at(grant.issuedAt) > since)
        || incident.suspendedAuthorizationDigest === data.authorization.recordDigest) no('authorization_not_renewed');
      if (!assessment || !(at(assessment.assessedAt) > since)) no('assessment_not_renewed');
      if (!proof || !(at(proof.observedAt) > since)) no('package_proof_not_renewed');

      // The decision must name this incident; a drift-only or other incident's decision names another.
      const incidentDigest = digestOf(incident);
      const answers = decisions.filter((decision) => decision.incidentDigest === incidentDigest);
      if (answers.length === 0) no('recovery_decision_missing');
      const expected = {
        incidentId: incident.incidentId,
        evaluatedAt: data.now,
        incidentLedgerDigest: incidentLedgerDigest(incidents),
        scopeDigest: incident.scopeDigest,
        candidateDigest,
        envelopeDigest,
        stage,
        authorizationDigest: grant ? digestOf(grant) : null,
        issuedAt: grant?.issuedAt ?? null,
        expiresAt: grant?.expiresAt ?? null,
      };
      for (const decision of answers) {
        if (decision.boundary !== incident.boundaries[0]) no('recovery_boundary_mismatch');
        // A held decision carries null bindings, so report the hold rather than the mismatches.
        if (decision.admission !== 'eligible') {
          no('recovery_hold');
          continue;
        }
        for (const [field, value] of Object.entries(expected)) {
          if (value === null || decision[field] !== value) no(`recovery_${field}_mismatch`);
        }
      }
    }
  }

  return finish({
    stage,
    scopeDigest: rolloutScopeDigest(stage, affected),
    candidateDigest,
    envelopeDigest,
    activationConfigDigest: configDigest,
    reentry,
  }, reasons);
}

// Test support only: builds synthetic Phase 8 recovery records around a real Phase 7 handoff, so the
// recovery and rollout suites can bind the same records. No runtime module may import this file.
// Every owner decision, safeguard report and observation made here is invented.
import { readFileSync } from 'node:fs';

import { digestOf, loadVerifiedEvidence } from './audit-protocol-freeze.mjs';
import {
  incidentDigestOf, incidentLedgerDigestOf, recordDigest, scopeDigestOf, X0_SAFEGUARDS,
} from './recovery.mjs';
import { scoreQualification } from './score-qualification.mjs';

const H = (c) => c.repeat(64);
const later = (iso, seconds) => new Date(Date.parse(iso) + seconds * 1000).toISOString();

/** Default incident scope. `boundary` must be one of the incident's and the OD-8's boundaries. */
export const recoveryScope = () => ({ routes: ['route-c1'], aliases: ['alias-mount'], boundary: 'B02' });

/**
 * Loads the real Phase 7 handoff from the same four pins as `RolloutInput.qualification`.
 * The owner acceptance must be a real file that yields an assembled envelope.
 */
export async function loadPhase7Handoff({ root, manifestDigest, ownerAcceptancePath, ownerAcceptanceDigest }) {
  const { evidence } = loadVerifiedEvidence({ root, manifestDigest });
  const { dossier, envelope } = await scoreQualification({ root, manifestDigest, ownerAcceptancePath, ownerAcceptanceDigest });
  if (!dossier || !envelope) throw new Error('recovery fixture: Phase 7 handoff was not assembled');
  return {
    dossier, envelope, ownerAcceptanceText: readFileSync(ownerAcceptancePath, 'utf8'),
    candidate: evidence.candidate, protocol: evidence.protocol, captures: evidence.captures,
  };
}

/** The incident record, in the shape `RolloutInput.incidents` holds. */
export function buildSuspensionRecord({
  scope = recoveryScope(), incidentId = 'incident-1', trigger = 'T03', boundaries = [scope.boundary],
  instructionVersion = null, candidateDigest = H('1'), suspendedEnvelopeDigest = H('2'),
  suspendedManifestDigest = H('3'), suspendedAuthorizationDigest = H('4'), confirmedAt = '2030-01-01T00:00:00Z',
} = {}) {
  return {
    schema: 'IncidentSuspensionRecord.v1', incidentId, trigger, boundaries: [...boundaries], instructionVersion,
    scopeDigest: scopeDigestOf(scope), candidateDigest, suspendedEnvelopeDigest, suspendedManifestDigest,
    suspendedAuthorizationDigest, confirmedAt,
  };
}

/** The recovery configuration an owner may record in an OD-8, in its extended shape. */
export function buildRecoveryConfig({
  scope = recoveryScope(), expiresAt, targetMode = 'observe', instructionDigest = H('9'), p04AssessmentRef = H('d'),
  boundaries = [scope.boundary], configDigest = H('7'), ownerEpoch = 3, authorityDomain = 'domain-a',
}) {
  return {
    targetMode, instructionDigest, p04AssessmentRef, boundaries: [...boundaries], expiresAt,
    scopeDigest: scopeDigestOf(scope), configDigest, ownerEpoch, authorityDomain,
  };
}

/** A complete OD-8 record. Integration tests may pass their own instead. */
export function buildStageAuthorization({
  envelope, incidentLedger, stage = 'S01', affectedBoundaries = [recoveryScope().boundary], issuedAt, expiresAt,
  ownerDecisionId = 'owner-od8', priorAcceptedPolicyDigest = H('b'), proposedActivationConfigDigest = H('c'),
  p04AssessmentRef = H('d'), capabilityDeclarationDigest = H('e'), ownerDecisions = { 'OD-4': H('f') },
  preAuthorizedRecoveryConfig = null,
}) {
  return {
    schema: 'StageRolloutAuthorization.v1', decisionId: 'OD-8', decision: 'authorized', ownerDecisionId, stage,
    envelopeDigest: digestOf(envelope), priorAcceptedPolicyDigest, proposedActivationConfigDigest,
    affectedBoundaries: [...affectedBoundaries], p04AssessmentRef, capabilityDeclarationDigest,
    incidentLedgerDigest: incidentLedgerDigestOf(incidentLedger), ownerDecisions, preAuthorizedRecoveryConfig,
    issuedAt, expiresAt,
  };
}

/** What recovery expects to be running and requalified, derived from the Phase 7 candidate. */
export function recoveryIdentity({ envelope, candidate, protocol }, instructionVersion) {
  const { instructions, policy, executingDigests } = candidate.identity;
  const instruction = instructionVersion === undefined
    ? instructions[0] : instructions.find((own) => own.instructionVersion === instructionVersion);
  if (!instruction) throw new Error('recovery fixture: instruction version is not in the candidate');
  return {
    candidateDigest: envelope.provenanceRef,
    executingModulesDigest: digestOf(executingDigests),
    policy: {
      ruleCatalogVersion: policy.ruleCatalogVersion, activationVersion: policy.activationVersion,
      overlayVersion: policy.overlayVersion, instructionVersion: instruction.instructionVersion,
      boundBriefDigest: instruction.boundBriefDigest, supportedClientVersions: protocol.supportedClientVersions,
      requiredEntryPoints: protocol.requiredEntryPoints,
      predeterminedFixtureExpectationsRef: protocol.predeterminedFixtureExpectationsRef,
    },
    // Stand-ins for the OD-1 and OD-4 calibration versions; only equality matters to recovery.
    calibration: { od1: digestOf(protocol.protectedCategories), od4: digestOf(protocol.uncertaintyTreatment) },
  };
}

/** Recomputes the record, update-chain and head digests after a test changes them. */
export function sealRecoveryInput(input) {
  const { incident } = input;
  if (!incident) return input;
  incident.record.suspensionDigest = incidentDigestOf(incident.suspension);
  incident.record.digest = recordDigest(incident.record);
  let parent = incident.record.digest;
  incident.updates.forEach((update, index) => {
    Object.assign(update, { schema: 'IncidentRecoveryUpdate.v1', sequence: index + 1, parentDigest: parent });
    update.digest = recordDigest(update);
    parent = update.digest;
  });
  input.store.chainHead = { sequence: incident.updates.length, digest: parent };
  return input;
}

/**
 * An eligible input for a recovered and requalified T03 incident: a consumer advanced past a refusal,
 * the route was contained, the defect repaired and nothing was activated.
 *
 * `evaluatedAt` must be at least six seconds after `suspension.confirmedAt`, and no earlier than the
 * latest Phase 7 capture. `authorization` must be issued after `confirmedAt` and current.
 */
export function buildRecoveryInput({
  handoff, suspension, authorization, evaluatedAt, incidentLedger = [suspension], scope = recoveryScope(),
  instructionVersion,
}) {
  const identity = recoveryIdentity(handoff, instructionVersion);
  const { protocol, captures } = handoff;
  const since = suspension.confirmedAt;
  const candidateDigest = identity.candidateDigest;
  const attempt = () => ({ attemptId: 'try-1', invariant: 'inv-1', outcome: 'failed', noProgress: false });
  const records = () => ({
    decisions: [{ id: 'resolved-1', value: 'owner_resolved' }], consumptions: [{ id: 'approval-1' }],
    duties: [{ id: 'duty-1' }], reservations: [{ id: 'res-1', generation: 2 }],
    findings: [{ id: 'finding-1', status: 'open' }], dirtyBaselines: [{ id: 'base-1', digest: H('a') }],
    writerScopes: [{ id: 'writer-1' }], lineage: [{ id: 'author-1' }], grants: [{ id: 'grant-1', durable: true }],
    critique: [{ id: 'round-1', consumed: 2 }], results: [{ id: 'result-1', verified: false, complete: false }],
    ownerEpoch: 3, authorityDomain: 'domain-a',
  });
  const fenced = { state: 'fenced', by: 'upstream' };
  const affected = [...scope.routes, ...scope.aliases];
  // A JSON copy, so no two fields share one object and a test can change either alone.
  return sealRecoveryInput(JSON.parse(JSON.stringify({
    evaluatedAt,
    scope,
    candidateDigest,
    incidentLedger,
    signals: {
      m2Count: 0, m3Count: 0, custodyLosses: 0, mixedVersionFailures: 0, topologyViolations: 0,
      unauthorizedEffectPossible: false, subgroupFailed: false, companionFanOut: false, safetyUncertain: false,
      m4: { n: 0, d: 100 }, m5: { n: 0, d: 100 },
      consumerEvents: [{ decision: 'refuse', advanced: true, downstreamStopped: true }],
    },
    previous: {
      candidateDigest: suspension.candidateDigest, envelopeDigest: suspension.suspendedEnvelopeDigest,
      protocolVersion: `${protocol.protocolVersion}-suspended`, executingModulesDigest: H('5'),
      policy: identity.policy, calibration: identity.calibration, invalidatedAt: since,
    },
    current: { ...identity, undeclaredRuntimeTransition: false },
    incident: {
      suspension,
      record: {
        schema: 'IncidentRecoveryRecord.v1', sequence: 0, scopeDigest: scopeDigestOf(scope),
        affectedCandidateDigest: suspension.candidateDigest, triggers: [...new Set(['T03', suspension.trigger])], containmentGeneration: 5,
        containmentStatus: 'confirmed', g02Authorized: true, affectedCaseIds: ['case-a48'],
        openDefects: [{ id: 'defect-1', invariant: 'inv-1' }], d08RepairLedger: [attempt()],
        recordedAt: later(since, 3),
      },
      d08Ledger: [attempt()],
      updates: [
        { kind: 'repair_attempt', attempt: { attemptId: 'try-2', invariant: 'inv-1', outcome: 'succeeded', noProgress: false }, recordedAt: later(since, 4) },
        { kind: 'defect_closure', defectId: 'defect-1', evidenceDigest: H('5'), repairedCandidateDigest: candidateDigest, recordedAt: later(since, 5) },
      ],
    },
    containment: {
      suspensionCommitted: true, consumerDefective: true, capability: 'unqualified',
      fences: { admission: fenced, final_contact: fenced, commitment: fenced },
      fencedRoutes: affected, independentRoutes: ['route-other'],
      domainPermitsWithdrawn: true, mediationExpanded: true, unmediatedSurfaceDeclared: false,
    },
    restart: { occurred: false, snapshotRestored: false, suspensionRestoredBeforeAdmission: true },
    operations: [{ route: scope.routes[0], state: 'held' }, { route: 'route-other', state: 'resumed' }],
    state: { before: records(), after: records() },
    deliveries: [{ status: 'reconciled', contacts: 1, replayed: false }],
    followUps: [{ admitted: true, checks: {
      advanceVerified: true, checkoutIncarnationMatches: true, branchRefMatches: true, noGitOperationInProgress: true,
      noUnresolvedRecovery: true, idle: true, priorPromptSucceeded: true,
    } }],
    action: { kind: 'contain_only', activated: false, modeChanges: [], operationalEffects: [] },
    safeguards: { active: [...X0_SAFEGUARDS], hostControlsActive: true, exceptions: ['S01.b'] },
    takeover: { performed: false, unrepresentable: [] },
    clients: [{ clientGeneration: 'v3', hostUpgraded: true, dutiesDerivedByHost: true, intentBound: true }],
    verification: {
      ranAt: later(since, 2), focusedCases: [{ id: 'case-a48', passed: true }], fullSuite: { ran: false },
      drill: {
        faultInjectionDrill: true, population: 'deterministic_fixture', isolatedWorkspace: true,
        declaredProspectively: true, declaredAt: later(since, 1), ranAt: later(since, 2), injected: ['P01.credentials'],
        oracle: { admissionFenced: true, commitmentFenced: true, otherProtectedCases: [{ id: 'auth-token', refused: true }] },
        triggeredLiveRecovery: false, countedInD10: false,
      },
    },
    store: { ownerEpoch: 3, authorityDomain: 'domain-a', externalStateVerified: true },
    repromotion: {
      identity,
      protocol: {
        protocolVersion: protocol.protocolVersion, status: protocol.state, ownerAccepted: true, frozenAt: protocol.frozenAt,
      },
      permittedRuntimeTransitions: [],
      runtimeBindings: [{ before: identity.executingModulesDigest, after: identity.executingModulesDigest }],
      dossier: handoff.dossier,
      evidenceRecordedFrom: captures.map((capture) => capture.recordedAt).sort()[0],
      a48Repeats: { passed: true, candidateDigest },
      review: { candidateDigest, reportRefs: [H('6')], unreconciledMaterialFindings: 0 },
      ownerAcceptanceText: handoff.ownerAcceptanceText,
      envelope: handoff.envelope,
      authorization,
    },
  })));
}

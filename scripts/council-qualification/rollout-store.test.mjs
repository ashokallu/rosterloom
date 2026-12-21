// Controlled offline tests for M3 rollout-store.mjs.
// Uses synthetic Phase 7/8 fixtures only; qualifies nothing and activates nothing.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createQualificationFixture } from './qualification-fixture.mjs';
import {
  buildRecoveryInput,
  buildStageAuthorization,
  buildSuspensionRecord,
  loadPhase7Handoff,
  recoveryScope,
  sealRecoveryInput,
} from './recovery-fixture.mjs';
import { scopeDigestOf } from './recovery.mjs';
import {
  STAGES,
  activationConfigDigest,
  capabilityDeclarationDigest,
  incidentLedgerDigest,
  recordDigest,
} from './rollout.mjs';
import {
  MAX_STATE_BYTES,
  inspectRolloutStore,
  loadRolloutRecord,
  prepareRolloutStage,
  recordIncident,
  recordRollback,
  recoverRolloutStore,
} from './rollout-store.mjs';
import { scoreQualification } from './score-qualification.mjs';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const STORE_SCRIPT = path.join(THIS_DIR, 'rollout-store.mjs');
const B_MODULE_PATH = path.resolve(THIS_DIR, '../../linux-features/acp-task-ui/host-council-rollout.mjs');

const sha = (label) => createHash('sha256').update(`rollout-store-test:${label}`).digest('hex');
const pin = (record) => ({ record, recordDigest: recordDigest(record) });

const ALL_BOUNDARIES = Array.from({ length: 13 }, (_, i) => `B${String(i + 1).padStart(2, '0')}`);
const S02_BOUNDARIES = ['B02', 'B03', 'B04', 'B05', 'B06', 'B08', 'B12', 'B13'];
const S03_BOUNDARIES = [...S02_BOUNDARIES, 'B07'];
const S04_BOUNDARIES = [...S03_BOUNDARIES, 'B09', 'B10', 'B11'];
const STAGE_BOUNDARIES = {
  S01: ALL_BOUNDARIES,
  S02: S02_BOUNDARIES,
  S03: S03_BOUNDARIES,
  S04: S04_BOUNDARIES,
  S05: ALL_BOUNDARIES,
  S06: ALL_BOUNDARIES,
};

const EXPECTED_SUMMARY_KEYS = [
  'schema',
  'generation',
  'stage',
  'status',
  'candidateDigest',
  'minimumEvaluatorVersion',
  'enforcementEnabled',
].sort();

function assertContractSummary(summary) {
  assert.ok(summary && typeof summary === 'object');
  assert.deepEqual(Object.keys(summary).sort(), EXPECTED_SUMMARY_KEYS);
  assert.equal(summary.schema, 'CouncilRollout.v1');
  assert.ok(Number.isSafeInteger(summary.generation) && summary.generation >= 1);
  assert.ok(STAGES.includes(summary.stage));
  assert.ok(['held', 'prepared', 'contained', 'rolled_back'].includes(summary.status));
  assert.match(summary.candidateDigest, /^[0-9a-f]{64}$/);
  assert.ok(Number.isSafeInteger(summary.minimumEvaluatorVersion) && summary.minimumEvaluatorVersion >= 0);
  assert.equal(summary.enforcementEnabled, false);
}

async function buildSyntheticPhase7(baseDir, label, { casesPerStratum = 8 } = {}) {
  const root = path.join(baseDir, label);
  const { manifestDigest } = createQualificationFixture(root, {
    casesPerStratum,
    minSamples: 4,
  });
  const initialScore = await scoreQualification({ root, manifestDigest });
  assert.ok(initialScore.dossier, `buildSyntheticPhase7(${label}) failed to produce dossier`);
  const ownerAcceptancePath = path.join(baseDir, `${label}-od7.json`);
  const acceptance = {
    schema: 'OwnerQualificationAcceptance.v1',
    decisionId: 'OD-7',
    decision: 'accepted',
    ownerDecisionId: `od7-${label}`,
    dossierDigest: initialScore.dossier.dossierDigest,
  };
  const acceptanceBytes = `${JSON.stringify(acceptance, null, 2)}\n`;
  writeFileSync(ownerAcceptancePath, acceptanceBytes, { mode: 0o600 });
  const ownerAcceptanceDigest = createHash('sha256').update(acceptanceBytes).digest('hex');
  const qualification = { root, manifestDigest, ownerAcceptancePath, ownerAcceptanceDigest };
  const handoff = await loadPhase7Handoff(qualification);
  return { qualification, handoff };
}

function buildRolloutInputForStage({
  phase7,
  stage,
  now,
  ownerDecisionId,
  priorStages = [],
  incidents = [],
  recovery = [],
  priorAcceptedPolicyDigest = sha('prior-policy-v1'),
  minSafeEvaluatorVersion = '1',
  issuedAt = '2030-01-10T12:00:00Z',
  expiresAt = '2030-01-28T12:00:00Z',
  observedAt = '2030-01-10T12:00:00Z',
  assessedAt = '2030-01-10T12:00:00Z',
  exposure = 'none',
  changesDefaultEnabled = false,
  visibleUi = false,
  sharedCheckoutS02a = 'observe',
  reopenedBoundaries = [],
}) {
  const { qualification, handoff } = phase7;
  const { envelope, candidate, protocol } = handoff;
  const identity = candidate.identity;
  const stageIdx = STAGES.indexOf(stage);
  const boundaries = STAGE_BOUNDARIES[stage];
  const priorEnforced = new Set();
  for (const entry of priorStages) {
    if (entry.authorization.record.stage !== 'S01') {
      for (const b of entry.authorization.record.affectedBoundaries) priorEnforced.add(b);
    }
  }

  const modeBoundaries = boundaries.map((boundary) => {
    if (stage === 'S01') return { boundary, current: 'off', proposed: 'observe' };
    const wasEnforced = priorEnforced.has(boundary) && !reopenedBoundaries.includes(boundary);
    return { boundary, current: wasEnforced ? 'enforce' : 'observe', proposed: 'enforce' };
  });

  const activation = {
    boundaries,
    exposure,
    visibleUi,
    changesDefaultEnabled,
    supportedClientVersions: [...protocol.supportedClientVersions],
  };
  const instruction = identity.instructions[0];
  const controls = {
    instruction: {
      instructionVersion: instruction.instructionVersion,
      boundBriefDigest: instruction.boundBriefDigest,
    },
    mode: {
      boundaries: modeBoundaries,
      ruleCatalogVersion: identity.policy.ruleCatalogVersion,
      activationVersion: identity.policy.activationVersion,
      overlayVersion: identity.policy.overlayVersion ?? null,
      sharedCheckoutS02a,
    },
    capability: {
      boundaries: ALL_BOUNDARIES.map((boundary) => ({ boundary, modes: ['off', 'observe', 'enforce'] })),
    },
  };

  const configDigest = activationConfigDigest({ stage, activation, controls });
  const capabilityDigest = capabilityDeclarationDigest(controls.capability);
  const ledgerDigest = incidentLedgerDigest(incidents);

  const p04Record = {
    schema: 'P04Assessment.v1',
    stage,
    verdict: 'favorable',
    independent: true,
    priorAcceptedPolicyDigest,
    proposedActivationConfigDigest: configDigest,
    candidateDigest: envelope.provenanceRef,
    assessedAt,
    expiresAt,
  };
  const p04Assessment = pin(p04Record);

  const ownerDecisions = { 'OD-4': sha(`od4-${ownerDecisionId}`) };
  if (visibleUi) ownerDecisions['OD-5B'] = sha(`od5b-${ownerDecisionId}`);
  if (stageIdx >= STAGES.indexOf('S04') || controls.mode.overlayVersion !== null) {
    ownerDecisions['OD-1'] = sha(`od1-${ownerDecisionId}`);
    ownerDecisions['OD-5A'] = sha(`od5a-${ownerDecisionId}`);
  }
  if (sharedCheckoutS02a === 'enforce') ownerDecisions['OD-2'] = sha(`od2-${ownerDecisionId}`);
  if (changesDefaultEnabled) ownerDecisions['default-enablement'] = sha(`def-${ownerDecisionId}`);

  const authRecord = buildStageAuthorization({
    envelope,
    incidentLedger: incidents,
    stage,
    ownerDecisionId,
    priorAcceptedPolicyDigest,
    proposedActivationConfigDigest: configDigest,
    affectedBoundaries: boundaries,
    p04AssessmentRef: p04Assessment.recordDigest,
    capabilityDeclarationDigest: capabilityDigest,
    ownerDecisions,
    issuedAt,
    expiresAt,
  });
  // Ensure exact fields expected by rollout.mjs (and match ledgerDigest explicitly).
  authRecord.incidentLedgerDigest = ledgerDigest;
  const authorization = pin(authRecord);

  const packageProof = pin({
    schema: 'PackageConsumerProof.v1',
    stage,
    candidateDigest: envelope.provenanceRef,
    sourceCommit: identity.sourceCommit,
    packageDigests: identity.packageDigests,
    installedDigests: identity.installedDigests,
    executingDigests: identity.executingDigests,
    runtimeBefore: {
      installedDigests: identity.installedDigests,
      executingDigests: identity.executingDigests,
    },
    runtimeAfter: {
      installedDigests: identity.installedDigests,
      executingDigests: identity.executingDigests,
    },
    capabilityDeclarationDigest: capabilityDigest,
    evidence: {
      packaged: sha(`ev-packaged-${ownerDecisionId}`),
      installed: sha(`ev-installed-${ownerDecisionId}`),
      executing: sha(`ev-executing-${ownerDecisionId}`),
      a48: sha(`ev-a48-${ownerDecisionId}`),
      releasePaths: sha(`ev-release-${ownerDecisionId}`),
      recoveryDrill: sha(`ev-drill-${ownerDecisionId}`),
    },
    results: {
      a48ConsumerHonoring: 'passed',
      ordinaryRelease: 'passed',
      exceptionalRelease: 'passed',
      x0Preserved: 'passed',
      recoveryDrill: 'passed',
    },
    minSafeEvaluatorVersion,
    observedAt,
    expiresAt,
  });

  const exposureProof = exposure === 'none'
    ? null
    : pin({
      schema: 'ExposureProof.v1',
      stage,
      candidateDigest: envelope.provenanceRef,
      exposure,
      operation: `op-${stage}`,
      destination: 'offline-test-destination',
      operationalAuthorityDigest: sha(`op-auth-${ownerDecisionId}`),
      priorVerificationDigest: sha(`prior-ver-${ownerDecisionId}`),
      postActionObservationDigest: sha(`post-obs-${ownerDecisionId}`),
      independentJudgment: 'favorable',
      issuedAt,
      expiresAt,
    });

  return {
    schema: 'RolloutInput.v1',
    now,
    stage,
    activation,
    controls,
    priorAcceptedPolicyDigest,
    qualification,
    authorization,
    p04Assessment,
    packageProof,
    exposureProof,
    priorStages,
    incidents,
    recovery,
  };
}

function makeActivationPair(rolloutInput, activatedAt) {
  return {
    authorization: rolloutInput.authorization,
    activation: pin({
      schema: 'StageActivationRecord.v1',
      stage: rolloutInput.stage,
      authorizationDigest: rolloutInput.authorization.recordDigest,
      status: 'active',
      activatedAt,
    }),
  };
}

function makePrivateRoot(parent, name) {
  const dir = path.join(parent, name);
  const created = mkdtempSync(`${dir}-`);
  chmodSync(created, 0o700);
  return created;
}

function runCli(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [STORE_SCRIPT, ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

describe('M3 offline rollout-store', () => {
  let workDir;
  let phase7Base;
  let phase7Fresh;

  before(async () => {
    workDir = mkdtempSync(path.join(tmpdir(), 'rollout-store-test-'));
    chmodSync(workDir, 0o700);
    phase7Base = await buildSyntheticPhase7(workDir, 'p7-base', { casesPerStratum: 8 });
    phase7Fresh = await buildSyntheticPhase7(workDir, 'p7-fresh', { casesPerStratum: 9 });
  });

  after(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  it('returns null for missing store and rejects enforcement activation attempts', async () => {
    const rootDir = makePrivateRoot(workDir, 'empty');
    assert.equal(loadRolloutRecord({ rootDir }), null);

    await assert.rejects(
      () => prepareRolloutStage({ rootDir, enforcementEnabled: true, rolloutInput: {} }),
      (err) => err.code === 'ENFORCEMENT_LOCKED_OFF',
    );
    await assert.rejects(
      () => prepareRolloutStage({ rootDir, activate: true, rolloutInput: {} }),
      (err) => err.code === 'ENFORCEMENT_LOCKED_OFF',
    );
    assert.throws(
      () => loadRolloutRecord({ rootDir: 'relative/path' }),
      (err) => err.code === 'INVALID_ROOT',
    );
  });

  it('prepares S01 through S06 sequentially and enforces exact summary shape on disk', async () => {
    const rootDir = makePrivateRoot(workDir, 's01-s06');
    const priorStages = [];
    const now = '2030-01-19T12:00:00Z';

    for (let i = 0; i < STAGES.length; i += 1) {
      const stage = STAGES[i];
      const isS06 = stage === 'S06';
      const input = buildRolloutInputForStage({
        phase7: phase7Base,
        stage,
        now,
        ownerDecisionId: `seq-${stage}`,
        priorStages: [...priorStages],
        exposure: isS06 ? 'installation' : 'none',
        changesDefaultEnabled: isS06,
        minSafeEvaluatorVersion: '1',
      });
      const result = await prepareRolloutStage({
        rootDir,
        expectedGeneration: i,
        evaluatorVersion: 1,
        rolloutInput: input,
        now,
      });
      assert.equal(result.admission, 'eligible', `${stage} holds: ${JSON.stringify([...result.decision.holds, ...result.storeHolds])}`);
      assert.equal(result.enforcementEnabled, false);
      assertContractSummary(result.summary);
      assert.equal(result.summary.generation, i + 1);
      assert.equal(result.summary.stage, stage);
      assert.equal(result.summary.status, 'prepared');
      assert.equal(result.summary.minimumEvaluatorVersion, 1);

      const loaded = loadRolloutRecord({ rootDir });
      assertContractSummary(loaded);
      assert.deepEqual(loaded, result.summary);

      const statePath = path.join(rootDir, 'council-production', 'rollout', 'state.json');
      const rawDisk = JSON.parse(readFileSync(statePath, 'utf8'));
      assert.deepEqual(
        Object.keys(rawDisk).sort(),
        [...EXPECTED_SUMMARY_KEYS, 'details'].sort(),
      );
      assert.equal(rawDisk.enforcementEnabled, false);
      assert.equal(rawDisk.details.requiresFutureReleaseDecision, true);

      priorStages.push(makeActivationPair(input, '2030-01-12T12:00:00Z'));
    }

    const inspected = inspectRolloutStore({ rootDir });
    assert.equal(inspected.journalCount, 6);
    assert.equal(inspected.journalValid, true);
    assert.equal(inspected.pendingIntent, null);
    assert.equal(inspected.lockPresent, false);
    assert.equal(inspected.enforcementEnabled, false);
  });

  it('rejects stage skipping, stale generation, missing predecessors, and mixed-version downgrade', async () => {
    const rootDir = makePrivateRoot(workDir, 'guards');
    const now = '2030-01-19T12:00:00Z';

    // Skipping straight to S02 on empty store holds.
    const skipInput = buildRolloutInputForStage({
      phase7: phase7Base,
      stage: 'S02',
      now,
      ownerDecisionId: 'skip-s02',
    });
    const skipped = await prepareRolloutStage({ rootDir, expectedGeneration: 0, evaluatorVersion: 1, rolloutInput: skipInput });
    assert.equal(skipped.admission, 'hold');
    assert.equal(skipped.summary.status, 'held');
    assert.ok(skipped.storeHolds.includes('store:stage_skipped'));

    // Prepare S01 validly with minSafeEvaluatorVersion '3'.
    const s01Input = buildRolloutInputForStage({
      phase7: phase7Base,
      stage: 'S01',
      now,
      ownerDecisionId: 'ver-s01',
      minSafeEvaluatorVersion: '3',
    });

    // Incompatible older evaluator version holds and records floor 3.
    const oldEval = await prepareRolloutStage({ rootDir, expectedGeneration: 1, evaluatorVersion: 2, rolloutInput: s01Input });
    assert.equal(oldEval.admission, 'hold');
    assert.ok(oldEval.storeHolds.includes('store:evaluator_version_incompatible'));
    assert.equal(oldEval.summary.minimumEvaluatorVersion, 3);

    // Compatible evaluator version prepares S01.
    const okEval = await prepareRolloutStage({ rootDir, expectedGeneration: 2, evaluatorVersion: 3, rolloutInput: s01Input });
    assert.equal(okEval.admission, 'eligible');
    assert.equal(okEval.summary.status, 'prepared');
    assert.equal(okEval.summary.minimumEvaluatorVersion, 3);

    // Stale expectedGeneration fails without mutating state.
    await assert.rejects(
      () => prepareRolloutStage({ rootDir, expectedGeneration: 2, evaluatorVersion: 3, rolloutInput: s01Input }),
      (err) => err.code === 'STALE_GENERATION',
    );
    assert.equal(loadRolloutRecord({ rootDir }).generation, 3);

    // Skipping S01 -> S03 holds.
    const s03Skip = buildRolloutInputForStage({
      phase7: phase7Base,
      stage: 'S03',
      now,
      ownerDecisionId: 'skip-s03',
      priorStages: [makeActivationPair(s01Input, '2030-01-12T12:00:00Z')],
    });
    const s03Held = await prepareRolloutStage({ rootDir, expectedGeneration: 3, evaluatorVersion: 3, rolloutInput: s03Skip });
    assert.equal(s03Held.admission, 'hold');
    assert.ok(s03Held.storeHolds.includes('store:stage_skipped'));

    // Non-numeric minSafeEvaluatorVersion holds cleanly.
    const badTokenInput = buildRolloutInputForStage({
      phase7: phase7Base,
      stage: 'S01',
      now,
      ownerDecisionId: 'bad-ver-s01',
      minSafeEvaluatorVersion: 'v3-beta',
    });
    const badTokenRes = await prepareRolloutStage({ rootDir, expectedGeneration: 4, evaluatorVersion: 3, rolloutInput: badTokenInput });
    assert.equal(badTokenRes.admission, 'hold');
    assert.ok(badTokenRes.storeHolds.includes('store:invalid_min_safe_evaluator_version'));
  });

  it('handles incident containment, rollback drill, ledger preservation, and re-promotion with real evaluateRecovery', async () => {
    const rootDir = makePrivateRoot(workDir, 'recovery-flow');
    const initialNow = '2030-01-01T10:00:00Z';

    // Prepare S01 on phase7Base prior to the incident.
    const s01Input = buildRolloutInputForStage({
      phase7: phase7Base,
      stage: 'S01',
      now: initialNow,
      ownerDecisionId: 'rec-s01',
      issuedAt: '2029-12-28T00:00:00Z',
      expiresAt: '2030-01-28T12:00:00Z',
      observedAt: '2029-12-28T00:00:00Z',
      assessedAt: '2029-12-28T00:00:00Z',
    });
    const prep1 = await prepareRolloutStage({ rootDir, expectedGeneration: 0, evaluatorVersion: 1, rolloutInput: s01Input });
    assert.equal(prep1.admission, 'eligible', `initial S01 holds: ${JSON.stringify([...prep1.decision.holds, ...prep1.storeHolds])}`);

    // Incident is after s01.issuedAt (2029-12-28) and before phase7Fresh protocol freeze (2030-01-02)
    // and captures (2030-01-05), matching recovery.md's Phase 7 fixture timeline.
    const scope = recoveryScope();
    const suspension = buildSuspensionRecord({
      incidentId: 'inc-b02-001',
      confirmedAt: '2030-01-01T12:00:00Z',
      boundaries: [scope.boundary],
      instructionVersion: null,
      scopeDigest: scopeDigestOf(scope),
      candidateDigest: phase7Base.handoff.envelope.provenanceRef,
      suspendedEnvelopeDigest: recordDigest(phase7Base.handoff.envelope),
      suspendedManifestDigest: phase7Base.qualification.manifestDigest,
      suspendedAuthorizationDigest: s01Input.authorization.recordDigest,
    });

    const incRes = await recordIncident({
      rootDir,
      expectedGeneration: 1,
      incident: suspension,
      containment: { routeStopped: true },
      preservedCustody: { activeGrantCount: 2, critiqueBudgetPreserved: true },
    });
    assert.equal(incRes.summary.status, 'contained');
    assert.equal(incRes.enforcementEnabled, false);

    // Duplicate incident rejected.
    await assert.rejects(
      () => recordIncident({ rootDir, expectedGeneration: 2, incident: suspension }),
      (err) => err.code === 'DUPLICATE_INCIDENT',
    );

    // Multi-boundary incident rejected.
    await assert.rejects(
      () => recordIncident({
        rootDir,
        expectedGeneration: 2,
        incident: { ...suspension, incidentId: 'inc-multi', boundaries: ['B02', 'B03'] },
      }),
      (err) => err.code === 'INVALID_INCIDENT',
    );

    // Dropping the incident ledger in prepareRolloutStage is refused.
    await assert.rejects(
      () => prepareRolloutStage({ rootDir, expectedGeneration: 2, evaluatorVersion: 1, rolloutInput: { ...s01Input, incidents: [] } }),
      (err) => err.code === 'INCIDENT_LEDGER_MUTATION',
    );

    // Build re-promotion S01 input with phase7Fresh (protocol 2030-01-02 + captures 2030-01-05 > confirmedAt).
    const incidents = [suspension];
    const reentryNow = '2030-01-19T12:00:00Z';
    const freshIssuedAt = '2030-01-10T12:00:00Z';
    const freshExpiresAt = '2030-01-28T12:00:00Z';

    const reentryBase = buildRolloutInputForStage({
      phase7: phase7Fresh,
      stage: 'S01',
      now: reentryNow,
      ownerDecisionId: 'rec-s01-repromote',
      incidents,
      issuedAt: freshIssuedAt,
      expiresAt: freshExpiresAt,
      observedAt: freshIssuedAt,
      assessedAt: freshIssuedAt,
    });

    // Failed re-promotion (missing recovery decision) MUST keep status 'contained'.
    const failedRepromote = await prepareRolloutStage({
      rootDir,
      expectedGeneration: 2,
      evaluatorVersion: 1,
      rolloutInput: reentryBase,
    });
    assert.equal(failedRepromote.admission, 'hold');
    assert.equal(failedRepromote.summary.status, 'contained');
    assert.ok(failedRepromote.decision.holds.includes('reentry:recovery_decision_missing'));

    // Build real evaluateRecovery input for the suspension and fresh re-promotion OD-8.
    const recInput = buildRecoveryInput({
      handoff: phase7Fresh.handoff,
      suspension,
      incidentLedger: incidents,
      authorization: reentryBase.authorization.record,
      evaluatedAt: reentryNow,
    });
    sealRecoveryInput(recInput);

    // Incomplete rollback (unconfirmed containment) keeps status 'contained'.
    const badRecInput = JSON.parse(JSON.stringify(recInput));
    badRecInput.containment.suspensionCommitted = false;
    sealRecoveryInput(badRecInput);
    const incompleteRollback = await recordRollback({
      rootDir,
      expectedGeneration: 3,
      incidentId: suspension.incidentId,
      reason: 'incomplete containment drill check',
      recoveryInput: badRecInput,
      now: reentryNow,
    });
    assert.equal(incompleteRollback.rolledBack, false);
    assert.equal(incompleteRollback.summary.status, 'contained');

    // Completed rollback with confirmed containment and A48 drill transitions to 'rolled_back'.
    const rollbackRes = await recordRollback({
      rootDir,
      expectedGeneration: 4,
      incidentId: suspension.incidentId,
      reason: 'verified safe rollback with A48 drill',
      recoveryInput: recInput,
      now: reentryNow,
    });
    assert.equal(rollbackRes.rolledBack, true);
    assert.equal(rollbackRes.summary.status, 'rolled_back');
    assert.equal(rollbackRes.enforcementEnabled, false);

    // Re-promotion with full ledger + fresh Phase 7 + real evaluateRecovery succeeds!
    const reentryInput = {
      ...reentryBase,
      recovery: [{ input: recInput }],
    };
    const repromoted = await prepareRolloutStage({
      rootDir,
      expectedGeneration: 5,
      evaluatorVersion: 1,
      rolloutInput: reentryInput,
      now: reentryNow,
    });
    assert.equal(repromoted.admission, 'eligible', `reentry holds: ${JSON.stringify([...repromoted.decision.holds, ...repromoted.storeHolds])}`);
    assert.equal(repromoted.summary.status, 'prepared');
    assert.equal(repromoted.decision.reentry, true);
    assert.equal(repromoted.enforcementEnabled, false);

    // Verify incident ledger and preserved custody survived rollback and re-promotion.
    const inspected = inspectRolloutStore({ rootDir });
    assert.equal(inspected.details.incidents.length, 1);
    assert.equal(inspected.details.incidents[0].incidentId, suspension.incidentId);
    assert.deepEqual(inspected.details.preservedCustody, { activeGrantCount: 2, critiqueBudgetPreserved: true });
    assert.equal(inspected.journalValid, true);
  });

  it('rejects symlinks, unsafe permissions, tampered top-level fields, and tampered details', async () => {
    const rootDir = makePrivateRoot(workDir, 'security');
    const now = '2030-01-19T12:00:00Z';
    const input = buildRolloutInputForStage({
      phase7: phase7Base,
      stage: 'S01',
      now,
      ownerDecisionId: 'sec-s01',
    });
    await prepareRolloutStage({ rootDir, expectedGeneration: 0, evaluatorVersion: 1, rolloutInput: input });

    const rolloutDir = path.join(rootDir, 'council-production', 'rollout');
    const statePath = path.join(rolloutDir, 'state.json');
    const original = readFileSync(statePath, 'utf8');

    // Extra top-level key rejected.
    const extraTop = JSON.parse(original);
    extraTop.active = true;
    writeFileSync(statePath, JSON.stringify(extraTop), { mode: 0o600 });
    assert.throws(() => loadRolloutRecord({ rootDir }), (err) => err.code === 'CORRUPT_STATE');

    // enforcementEnabled: true rejected.
    const enabledTop = JSON.parse(original);
    enabledTop.enforcementEnabled = true;
    writeFileSync(statePath, JSON.stringify(enabledTop), { mode: 0o600 });
    assert.throws(() => loadRolloutRecord({ rootDir }), (err) => err.code === 'ENFORCEMENT_LOCKED_OFF');

    // Tampered details caught by stateIntegrityDigest.
    const tamperedDetails = JSON.parse(original);
    tamperedDetails.details.evaluatorVersion = 999;
    writeFileSync(statePath, JSON.stringify(tamperedDetails), { mode: 0o600 });
    assert.throws(() => loadRolloutRecord({ rootDir }), (err) => err.code === 'CORRUPT_STATE');

    // Group-writable state.json rejected.
    writeFileSync(statePath, original, { mode: 0o600 });
    chmodSync(statePath, 0o660);
    assert.throws(() => loadRolloutRecord({ rootDir }), (err) => err.code === 'UNSAFE_PERMISSIONS');
    chmodSync(statePath, 0o600);

    // Symlink state.json rejected.
    const target = path.join(workDir, 'decoy.json');
    writeFileSync(target, original, { mode: 0o600 });
    unlinkSync(statePath);
    symlinkSync(target, statePath);
    assert.throws(() => loadRolloutRecord({ rootDir }), (err) => err.code === 'SYMLINK_REJECTED');
  });

  it('recovers torn WAL intents, orphan temp files, external corruption, and dead-PID stale locks', async () => {
    const rootDir = makePrivateRoot(workDir, 'wal-recovery');
    const now = '2030-01-19T12:00:00Z';
    const input = buildRolloutInputForStage({
      phase7: phase7Base,
      stage: 'S01',
      now,
      ownerDecisionId: 'wal-s01',
    });
    const prep = await prepareRolloutStage({ rootDir, expectedGeneration: 0, evaluatorVersion: 1, rolloutInput: input });
    assert.equal(prep.admission, 'eligible');

    const rolloutDir = path.join(rootDir, 'council-production', 'rollout');
    const statePath = path.join(rolloutDir, 'state.json');
    const journalDir = path.join(rolloutDir, 'journal');
    const pendingDir = path.join(rolloutDir, 'pending');
    const journalEntry = JSON.parse(readFileSync(path.join(journalDir, readdirSync(journalDir)[0]), 'utf8'));

    // Simulate torn commit: orphan tmp + truncated state.json + matching pending/intent.json.
    writeFileSync(path.join(rolloutDir, 'state.json.tmp.9999.deadbeef'), '{partial', { mode: 0o600 });
    writeFileSync(statePath, '{"truncated":', { mode: 0o600 });
    writeFileSync(
      path.join(pendingDir, 'intent.json'),
      JSON.stringify({
        schema: 'CouncilRolloutIntent.v1',
        sequence: journalEntry.sequence,
        generation: journalEntry.generation,
        journalFile: '000000000001.json',
        journalDigest: journalEntry.entryDigest,
        targetStateDigest: journalEntry.postStateDigest,
        startedAt: now,
      }),
      { mode: 0o600 },
    );

    assert.throws(() => loadRolloutRecord({ rootDir }), (err) => err.code === 'CORRUPT_STATE');
    const replayed = await recoverRolloutStore({ rootDir });
    assert.equal(replayed.outcome, 'replayed_pending_intent');
    assert.equal(replayed.cleanedTemps.length, 1);
    assert.ok(replayed.quarantinedState);
    assert.deepEqual(loadRolloutRecord({ rootDir }), prep.summary);

    // Simulate external corruption with NO pending intent.
    writeFileSync(statePath, 'corrupt-bytes', { mode: 0o600 });
    await assert.rejects(
      () => recoverRolloutStore({ rootDir, restoreFromJournal: false }),
      (err) => err.code === 'CORRUPT_STATE',
    );
    const restored = await recoverRolloutStore({ rootDir, restoreFromJournal: true });
    assert.equal(restored.outcome, 'restored_from_journal');
    assert.deepEqual(loadRolloutRecord({ rootDir }), prep.summary);

    // Simulate stale lock from a guaranteed non-existent PID (use high dead pid check).
    const lockPath = path.join(rolloutDir, 'store.lock');
    writeFileSync(
      lockPath,
      JSON.stringify({ pid: 99999999, host: (await import('node:os')).hostname(), token: 'stale-tok', acquiredAt: now }),
      { mode: 0o600 },
    );
    await assert.rejects(
      () => prepareRolloutStage({ rootDir, expectedGeneration: 1, evaluatorVersion: 1, rolloutInput: input, lockTimeoutMs: 50 }),
      (err) => err.code === 'LOCK_BUSY',
    );
    const reclaimed = await recoverRolloutStore({ rootDir, reclaimStaleLock: true, lockTimeoutMs: 200 });
    assert.equal(reclaimed.outcome, 'clean');
    assert.equal(existsSync(lockPath), false);
  });

  it('serializes in-process and cross-process concurrent transactions safely', async () => {
    const rootDir = makePrivateRoot(workDir, 'concurrency');
    const now = '2030-01-19T12:00:00Z';
    const inputA = buildRolloutInputForStage({
      phase7: phase7Base,
      stage: 'S01',
      now,
      ownerDecisionId: 'conc-a',
    });
    const inputB = buildRolloutInputForStage({
      phase7: phase7Base,
      stage: 'S01',
      now,
      ownerDecisionId: 'conc-b',
    });

    // In-process race on expectedGeneration: 0.
    const results = await Promise.allSettled([
      prepareRolloutStage({ rootDir, expectedGeneration: 0, evaluatorVersion: 1, rolloutInput: inputA }),
      prepareRolloutStage({ rootDir, expectedGeneration: 0, evaluatorVersion: 1, rolloutInput: inputB }),
    ]);
    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
    assert.equal(rejected[0].reason.code, 'STALE_GENERATION');

    // Cross-process race on expectedGeneration: 1 via CLI subprocesses.
    const inFile1 = path.join(workDir, 'cli-race-1.json');
    const inFile2 = path.join(workDir, 'cli-race-2.json');
    writeFileSync(inFile1, JSON.stringify(buildRolloutInputForStage({
      phase7: phase7Base,
      stage: 'S01',
      now,
      ownerDecisionId: 'proc-race-1',
    })), { mode: 0o600 });
    writeFileSync(inFile2, JSON.stringify(buildRolloutInputForStage({
      phase7: phase7Base,
      stage: 'S01',
      now,
      ownerDecisionId: 'proc-race-2',
    })), { mode: 0o600 });

    const [p1, p2] = await Promise.all([
      runCli(['prepare', '--root', rootDir, '--input', inFile1, '--expected-generation', '1', '--evaluator-version', '1']),
      runCli(['prepare', '--root', rootDir, '--input', inFile2, '--expected-generation', '1', '--evaluator-version', '1']),
    ]);
    const codes = [p1.code, p2.code].sort();
    assert.deepEqual(codes, [0, 1]);

    // CLI rejects disallowed enforcement flag.
    const denied = await runCli(['status', '--root', rootDir, '--enforce']);
    assert.equal(denied.code, 1);

    const status = await runCli(['status', '--root', rootDir]);
    assert.equal(status.code, 0);
    const parsedStatus = JSON.parse(status.stdout);
    assert.equal(parsedStatus.enforcementEnabled, false);
    assert.equal(parsedStatus.journalValid, true);
    assert.equal(parsedStatus.record.generation, 2);
  });

  it('cross-module compatibility with B evaluateRolloutReadiness when present', async (t) => {
    if (!existsSync(B_MODULE_PATH)) {
      t.skip('Sibling module linux-features/acp-task-ui/host-council-rollout.mjs is not present in this checkout');
      return;
    }
    const { evaluateRolloutReadiness } = await import(pathToFileURL(B_MODULE_PATH).href);
    assert.equal(typeof evaluateRolloutReadiness, 'function');

    const rootDir = makePrivateRoot(workDir, 'cross-mod');
    assert.deepEqual(evaluateRolloutReadiness({ record: loadRolloutRecord({ rootDir }), evaluatorVersion: 1 }).ready, false);
    assert.equal(evaluateRolloutReadiness({ record: null, evaluatorVersion: 1 }).enforcementEnabled, false);

    const now = '2030-01-19T12:00:00Z';
    const s01 = buildRolloutInputForStage({
      phase7: phase7Base,
      stage: 'S01',
      now,
      ownerDecisionId: 'xmod-s01',
      minSafeEvaluatorVersion: '2',
    });
    const prep = await prepareRolloutStage({ rootDir, expectedGeneration: 0, evaluatorVersion: 2, rolloutInput: s01 });
    assert.equal(prep.admission, 'eligible');
    const record = loadRolloutRecord({ rootDir });

    const readyOk = evaluateRolloutReadiness({ record, evaluatorVersion: 2 });
    assert.equal(readyOk.ready, true);
    assert.equal(readyOk.enforcementEnabled, false);

    const readyOld = evaluateRolloutReadiness({ record, evaluatorVersion: 1 });
    assert.equal(readyOld.ready, false);
    assert.equal(readyOld.enforcementEnabled, false);

    const heldRes = await prepareRolloutStage({
      rootDir,
      expectedGeneration: 1,
      evaluatorVersion: 1,
      rolloutInput: buildRolloutInputForStage({ phase7: phase7Base, stage: 'S03', now, ownerDecisionId: 'xmod-hold' }),
    });
    assert.equal(heldRes.summary.status, 'held');
    const readyHeld = evaluateRolloutReadiness({ record: loadRolloutRecord({ rootDir }), evaluatorVersion: 9 });
    assert.equal(readyHeld.ready, false);
    assert.equal(readyHeld.enforcementEnabled, false);

    // If B exports readRolloutSummary / checkPreTakeoverCompatibility, verify roundtrip on S01-S06 + parent privacy.
    const hostMod = await import(pathToFileURL(B_MODULE_PATH).href);
    if (typeof hostMod.readRolloutSummary === 'function') {
      const sDir = makePrivateRoot(workDir, 'xmod-roundtrip');
      const priors = [];
      for (let i = 0; i < STAGES.length; i += 1) {
        const stg = STAGES[i];
        const isS06 = stg === 'S06';
        const inp = buildRolloutInputForStage({
          phase7: phase7Base,
          stage: stg,
          now,
          ownerDecisionId: `xmod-seq-${stg}`,
          priorStages: [...priors],
          exposure: isS06 ? 'installation' : 'none',
          changesDefaultEnabled: isS06,
        });
        const res = await prepareRolloutStage({ rootDir: sDir, expectedGeneration: i, evaluatorVersion: 1, rolloutInput: inp, now });
        assert.equal(res.admission, 'eligible');
        priors.push(makeActivationPair(inp, '2030-01-12T12:00:00Z'));
      }
      const summaryRes = hostMod.readRolloutSummary({ rootDir: sDir });
      assert.equal(summaryRes.status, 'ok');
      assert.equal(summaryRes.reason, 'rollout_state_loaded');
      assert.equal(summaryRes.advisory, true);
      assert.equal(summaryRes.enforcementEnabled, false);
      assert.deepEqual(summaryRes.summary, loadRolloutRecord({ rootDir: sDir }));
      if (typeof hostMod.checkPreTakeoverCompatibility === 'function') {
        const compat = hostMod.checkPreTakeoverCompatibility({ rootDir: sDir, evaluatorVersion: 1 });
        assert.equal(compat.status, 'compatible');
        assert.equal(compat.safeToMutate, true);
        assert.equal(compat.enforcementEnabled, false);
      }
      const prodDir = path.join(sDir, 'council-production');
      chmodSync(prodDir, 0o755);
      const unsafeRes = hostMod.readRolloutSummary({ rootDir: sDir });
      assert.equal(unsafeRes.status, 'unsafe');
      assert.equal(unsafeRes.summary, null);
      assert.equal(unsafeRes.reason, 'rollout_state_untrusted');
      assert.equal(unsafeRes.enforcementEnabled, false);
      chmodSync(prodDir, 0o700);
      const symParentRoot = makePrivateRoot(workDir, 'xmod-sym-prod');
      symlinkSync(prodDir, path.join(symParentRoot, 'council-production'));
      const symUnsafeRes = hostMod.readRolloutSummary({ rootDir: symParentRoot });
      assert.equal(symUnsafeRes.status, 'unsafe');
      assert.equal(symUnsafeRes.summary, null);
      assert.equal(symUnsafeRes.enforcementEnabled, false);
    }
  });

  it('enforces shared 1 MiB state.json cap before writes, strict 0700/0600 modes, hardlink, and duplicate-key rejection', async () => {
    assert.equal(MAX_STATE_BYTES, 1048576);
    const rootDir = makePrivateRoot(workDir, 'cap-and-modes');
    const now = '2030-01-19T12:00:00Z';
    const input = buildRolloutInputForStage({
      phase7: phase7Base,
      stage: 'S01',
      now,
      ownerDecisionId: 'cap-s01',
    });
    const prep = await prepareRolloutStage({ rootDir, expectedGeneration: 0, evaluatorVersion: 1, rolloutInput: input });
    assert.equal(prep.admission, 'eligible');

    const prodDir = path.join(rootDir, 'council-production');
    const rolloutDir = path.join(prodDir, 'rollout');
    const statePath = path.join(rolloutDir, 'state.json');
    const original = readFileSync(statePath, 'utf8');
    assert.ok(Buffer.byteLength(original, 'utf8') <= MAX_STATE_BYTES);
    // Compact single-line JSON format (plus trailing newline).
    assert.equal(original.trimEnd().includes('\n'), false);

    // Reject group-readable 0755/0750 directories and 0644/0640 files.
    chmodSync(prodDir, 0o755);
    assert.throws(() => loadRolloutRecord({ rootDir }), (err) => err.code === 'UNSAFE_PERMISSIONS');
    chmodSync(prodDir, 0o700);

    chmodSync(rolloutDir, 0o750);
    assert.throws(() => loadRolloutRecord({ rootDir }), (err) => err.code === 'UNSAFE_PERMISSIONS');
    chmodSync(rolloutDir, 0o700);

    chmodSync(statePath, 0o644);
    assert.throws(() => loadRolloutRecord({ rootDir }), (err) => err.code === 'UNSAFE_PERMISSIONS');
    chmodSync(statePath, 0o600);

    // Reject symlinked council-production directory.
    const symlinkRoot = makePrivateRoot(workDir, 'symlink-prod-root');
    symlinkSync(prodDir, path.join(symlinkRoot, 'council-production'));
    assert.throws(() => loadRolloutRecord({ rootDir: symlinkRoot }), (err) => err.code === 'SYMLINK_REJECTED');

    // Reject hard-linked state.json.
    const hardlinkPath = path.join(workDir, 'state-hardlink.json');
    linkSync(statePath, hardlinkPath);
    try {
      assert.throws(() => loadRolloutRecord({ rootDir }), (err) => err.code === 'UNSAFE_HARDLINK');
    } finally {
      unlinkSync(hardlinkPath);
    }

    // Reject duplicate and prototype-polluting JSON keys in state.json.
    const dupText = original.replace('"schema":"CouncilRollout.v1"', '"schema":"CouncilRollout.v1","schema":"CouncilRollout.v1"');
    writeFileSync(statePath, dupText, { mode: 0o600 });
    assert.throws(() => loadRolloutRecord({ rootDir }), (err) => err.code === 'CORRUPT_STATE');

    const protoText = original.replace('"details":{', '"details":{"__proto__":{},');
    writeFileSync(statePath, protoText, { mode: 0o600 });
    assert.throws(() => loadRolloutRecord({ rootDir }), (err) => err.code === 'CORRUPT_STATE');

    // Reject oversized state.json (> 1 MiB) via safe bounded read.
    const hugeState = `${JSON.stringify({ ...JSON.parse(original), details: { pad: 'x'.repeat(MAX_STATE_BYTES + 64) } })}\n`;
    writeFileSync(statePath, hugeState, { mode: 0o600 });
    assert.throws(() => loadRolloutRecord({ rootDir }), (err) => err.code === 'STATE_TOO_LARGE');

    // Restore valid state.json and verify oversized write is refused BEFORE journal/intent/temp creation.
    writeFileSync(statePath, original, { mode: 0o600 });
    const journalDir = path.join(rolloutDir, 'journal');
    const pendingDir = path.join(rolloutDir, 'pending');
    const beforeJournal = readdirSync(journalDir).sort();
    const scope = recoveryScope();
    const bigIncident = buildSuspensionRecord({
      incidentId: 'inc-oversize-001',
      confirmedAt: '2030-01-19T13:00:00Z',
      boundaries: [scope.boundary],
      instructionVersion: null,
      scopeDigest: scopeDigestOf(scope),
      candidateDigest: phase7Base.handoff.envelope.provenanceRef,
      suspendedEnvelopeDigest: recordDigest(phase7Base.handoff.envelope),
      suspendedManifestDigest: phase7Base.qualification.manifestDigest,
      suspendedAuthorizationDigest: input.authorization.recordDigest,
    });
    await assert.rejects(
      () => recordIncident({
        rootDir,
        expectedGeneration: 1,
        incident: bigIncident,
        containment: { pad: 'y'.repeat(MAX_STATE_BYTES + 128) },
      }),
      (err) => err.code === 'STATE_TOO_LARGE',
    );
    assert.deepEqual(readdirSync(journalDir).sort(), beforeJournal);
    assert.deepEqual(readdirSync(pendingDir), []);
    assert.equal(readFileSync(statePath, 'utf8'), original);
    assert.equal(loadRolloutRecord({ rootDir }).generation, 1);
  });

  it('recovers Step-1-to-Step-2 WAL crash where journal is ahead of state.json with no intent', async () => {
    const rootDir = makePrivateRoot(workDir, 'wal-step1-crash');
    const now = '2030-01-19T12:00:00Z';
    const s01 = buildRolloutInputForStage({
      phase7: phase7Base,
      stage: 'S01',
      now,
      ownerDecisionId: 'step1-s01',
    });
    const prep1 = await prepareRolloutStage({ rootDir, expectedGeneration: 0, evaluatorVersion: 1, rolloutInput: s01 });
    assert.equal(prep1.admission, 'eligible');

    const rolloutDir = path.join(rootDir, 'council-production', 'rollout');
    const statePath = path.join(rolloutDir, 'state.json');
    const stateAtGen1 = readFileSync(statePath);

    // Advance cleanly to gen 2, then rewind ONLY state.json to gen 1 (no pending/intent.json)
    // to simulate crashing after writing journal/000000000002.json and before writing intent.json.
    const s01b = buildRolloutInputForStage({
      phase7: phase7Base,
      stage: 'S01',
      now: '2030-01-19T12:05:00Z',
      ownerDecisionId: 'step1-s01b',
    });
    const prep2 = await prepareRolloutStage({ rootDir, expectedGeneration: 1, evaluatorVersion: 1, rolloutInput: s01b });
    assert.equal(prep2.summary.generation, 2);
    writeFileSync(statePath, stateAtGen1, { mode: 0o600 });
    assert.equal(loadRolloutRecord({ rootDir }).generation, 1);

    // Subsequent mutations fail with JOURNAL_STATE_MISMATCH until recovered.
    await assert.rejects(
      () => prepareRolloutStage({ rootDir, expectedGeneration: 1, evaluatorVersion: 1, rolloutInput: s01b }),
      (err) => err.code === 'JOURNAL_STATE_MISMATCH',
    );

    // recoverRolloutStore without restoreFromJournal refuses to pretend store is clean.
    await assert.rejects(
      () => recoverRolloutStore({ rootDir, restoreFromJournal: false }),
      (err) => err.code === 'CORRUPT_STATE',
    );

    // recoverRolloutStore with restoreFromJournal quarantines lagging state.json and restores gen 2.
    const recovered = await recoverRolloutStore({ rootDir, restoreFromJournal: true });
    assert.equal(recovered.outcome, 'restored_from_journal');
    assert.ok(recovered.quarantinedState && recovered.quarantinedState.includes('lagging'));
    assert.equal(loadRolloutRecord({ rootDir }).generation, 2);

    // Store is unblocked for subsequent gen 3 transaction.
    const s01c = buildRolloutInputForStage({
      phase7: phase7Base,
      stage: 'S01',
      now: '2030-01-19T12:10:00Z',
      ownerDecisionId: 'step1-s01c',
    });
    const prep3 = await prepareRolloutStage({ rootDir, expectedGeneration: 2, evaluatorVersion: 1, rolloutInput: s01c });
    assert.equal(prep3.admission, 'eligible');
    assert.equal(prep3.summary.generation, 3);
  });

  it('blocks recordRollback drill bypass, rejects non-numeric takeover version, and preserves recoveryDecisions', async () => {
    const rootDir = makePrivateRoot(workDir, 'rollback-hardening');
    const s01Input = buildRolloutInputForStage({
      phase7: phase7Base,
      stage: 'S01',
      now: '2030-01-01T10:00:00Z',
      ownerDecisionId: 'rbh-s01',
      issuedAt: '2029-12-28T00:00:00Z',
      expiresAt: '2030-01-28T12:00:00Z',
      observedAt: '2029-12-28T00:00:00Z',
      assessedAt: '2029-12-28T00:00:00Z',
    });
    const prep1 = await prepareRolloutStage({ rootDir, expectedGeneration: 0, evaluatorVersion: 1, rolloutInput: s01Input });
    assert.equal(prep1.admission, 'eligible');

    const scope = recoveryScope();
    const suspension = buildSuspensionRecord({
      incidentId: 'inc-rbh-001',
      confirmedAt: '2030-01-01T12:00:00Z',
      boundaries: [scope.boundary],
      instructionVersion: null,
      scopeDigest: scopeDigestOf(scope),
      candidateDigest: phase7Base.handoff.envelope.provenanceRef,
      suspendedEnvelopeDigest: recordDigest(phase7Base.handoff.envelope),
      suspendedManifestDigest: phase7Base.qualification.manifestDigest,
      suspendedAuthorizationDigest: s01Input.authorization.recordDigest,
    });
    const incidents = [suspension];
    const reentryNow = '2030-01-19T12:00:00Z';
    const reentryBase = buildRolloutInputForStage({
      phase7: phase7Fresh,
      stage: 'S01',
      now: reentryNow,
      ownerDecisionId: 'rbh-repromote',
      incidents,
      issuedAt: '2030-01-10T12:00:00Z',
      expiresAt: '2030-01-28T12:00:00Z',
      observedAt: '2030-01-10T12:00:00Z',
      assessedAt: '2030-01-10T12:00:00Z',
    });
    const recInput = buildRecoveryInput({
      handoff: phase7Fresh.handoff,
      suspension,
      incidentLedger: incidents,
      authorization: reentryBase.authorization.record,
      evaluatedAt: reentryNow,
    });
    sealRecoveryInput(recInput);

    // Record incident WITH recoveryInput so first recovery decision summary is captured.
    const incRes = await recordIncident({
      rootDir,
      expectedGeneration: 1,
      incident: suspension,
      recoveryInput: recInput,
    });
    assert.equal(incRes.summary.status, 'contained');
    assert.equal(inspectRolloutStore({ rootDir }).details.recoveryDecisions.length, 1);

    // Attempt rollback with missing recoveryInput.verification.drill and outer caller-supplied drillDigest.
    const noDrillInput = JSON.parse(JSON.stringify(recInput));
    noDrillInput.verification.drill = null;
    sealRecoveryInput(noDrillInput);
    const bypassAttempt = await recordRollback({
      rootDir,
      expectedGeneration: 2,
      incidentId: suspension.incidentId,
      reason: 'attempt outer drill bypass',
      recoveryInput: noDrillInput,
      drill: { drillDigest: sha('unverified-outer-drill') },
      now: reentryNow,
    });
    assert.equal(bypassAttempt.rolledBack, false);
    assert.equal(bypassAttempt.summary.status, 'contained');

    // Attempt rollback with non-numeric takeover.minSafeEvaluatorVersion.
    const badTakeoverInput = JSON.parse(JSON.stringify(recInput));
    badTakeoverInput.takeover = { ...badTakeoverInput.takeover, minSafeEvaluatorVersion: 'not-a-number' };
    sealRecoveryInput(badTakeoverInput);
    const badVerAttempt = await recordRollback({
      rootDir,
      expectedGeneration: 3,
      incidentId: suspension.incidentId,
      reason: 'non-numeric takeover version check',
      recoveryInput: badTakeoverInput,
      now: reentryNow,
    });
    assert.equal(badVerAttempt.rolledBack, false);
    assert.equal(badVerAttempt.summary.status, 'contained');
    assert.ok(inspectRolloutStore({ rootDir }).details.lastRollback.recoveryReasons.includes('store:invalid_recovery_min_safe_evaluator_version'));

    // Prior recovery decisions are appended and preserved (not overwritten).
    const decisions = inspectRolloutStore({ rootDir }).details.recoveryDecisions;
    assert.ok(decisions.length >= 2);
  });

  it('reclaims live PID lock only when procStartTime proves PID reuse', async () => {
    const rootDir = makePrivateRoot(workDir, 'pid-reuse');
    const now = '2030-01-19T12:00:00Z';
    const input = buildRolloutInputForStage({
      phase7: phase7Base,
      stage: 'S01',
      now,
      ownerDecisionId: 'pid-s01',
    });
    await prepareRolloutStage({ rootDir, expectedGeneration: 0, evaluatorVersion: 1, rolloutInput: input });

    const rolloutDir = path.join(rootDir, 'council-production', 'rollout');
    const lockPath = path.join(rolloutDir, 'store.lock');
    const { hostname } = await import('node:os');

    // Live PID (current process) with mismatched procStartTime simulates PID reuse -> reclaimable.
    writeFileSync(
      lockPath,
      JSON.stringify({ pid: process.pid, procStartTime: '1', host: hostname(), token: 'reused-tok', acquiredAt: now }),
      { mode: 0o600 },
    );
    const reclaimed = await recoverRolloutStore({ rootDir, reclaimStaleLock: true, lockTimeoutMs: 200 });
    assert.equal(reclaimed.outcome, 'clean');
    assert.equal(existsSync(lockPath), false);

    // Live PID without procStartTime (cannot prove reuse) must NOT be reclaimed.
    writeFileSync(
      lockPath,
      JSON.stringify({ pid: process.pid, host: hostname(), token: 'live-tok', acquiredAt: now }),
      { mode: 0o600 },
    );
    await assert.rejects(
      () => recoverRolloutStore({ rootDir, reclaimStaleLock: true, lockTimeoutMs: 50 }),
      (err) => err.code === 'LOCK_BUSY',
    );
    assert.equal(existsSync(lockPath), true);
    unlinkSync(lockPath);
  });
});

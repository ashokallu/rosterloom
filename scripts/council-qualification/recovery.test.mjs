// Every input is synthetic. The handoff comes from the real Phase 7 fixture and scorer.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { digestOf } from './audit-protocol-freeze.mjs';
import { createQualificationFixture } from './qualification-fixture.mjs';
import {
  buildRecoveryConfig, buildRecoveryInput, buildStageAuthorization, buildSuspensionRecord, loadPhase7Handoff,
  recoveryScope, sealRecoveryInput,
} from './recovery-fixture.mjs';
import {
  authorizationDigestOf, drillDigestOf, envelopeDigestOf, evaluateRecovery, incidentDigestOf, incidentLedgerDigestOf,
  scopeDigestOf, X0_SAFEGUARDS,
} from './recovery.mjs';
import { scoreQualification } from './score-qualification.mjs';

const H = (c) => c.repeat(64);
const at = (day) => `2030-01-${String(day).padStart(2, '0')}T12:00:00Z`;

async function phase7Handoff() {
  const scratch = mkdtempSync(join(tmpdir(), 'recovery-'));
  try {
    const made = createQualificationFixture(join(scratch, 'evidence'));
    const pins = { root: made.root, manifestDigest: made.manifestDigest };
    const { dossier } = await scoreQualification(pins);
    const text = JSON.stringify({
      schema: 'OwnerQualificationAcceptance.v1', decisionId: 'OD-7', decision: 'accepted', ownerDecisionId: 'synthetic', dossierDigest: dossier.dossierDigest,
    });
    const file = join(scratch, 'owner.json');
    writeFileSync(file, text);
    return await loadPhase7Handoff({
      ...pins, ownerAcceptancePath: file, ownerAcceptanceDigest: createHash('sha256').update(text).digest('hex'),
    });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

const handoff = await phase7Handoff();
const CANDIDATE = handoff.dossier.candidateDigest;
const SCOPE = recoveryScope();
const SCOPE_DIGEST = scopeDigestOf(SCOPE);
const proof = () => ({ x0: [...X0_SAFEGUARDS], p03: true, p06a: { accepted: ['local-review'], preserved: ['local-review'], heuristicSoleMechanism: false } });

// The OD-8 in force when the incident happened, carrying the prospectively recorded recovery config.
const priorAuthorization = ({ config, ...overrides } = {}) => buildStageAuthorization({
  envelope: handoff.envelope, incidentLedger: [], ownerDecisionId: 'owner-earlier', issuedAt: '2029-12-01T00:00:00Z',
  expiresAt: '2030-03-01T00:00:00Z', preAuthorizedRecoveryConfig: buildRecoveryConfig({ expiresAt: at(30), ...config }), ...overrides,
});
const suspensionRecord = (overrides) => buildSuspensionRecord({
  suspendedAuthorizationDigest: authorizationDigestOf(priorAuthorization()), confirmedAt: at(1), ...overrides,
});
const reauthorize = (incidentLedger, overrides) => buildStageAuthorization({
  envelope: handoff.envelope, incidentLedger, stage: 'S02', issuedAt: at(10), expiresAt: at(28), ...overrides,
});

// A recovered and requalified T03 incident: a consumer advanced past a refusal.
function base() {
  const suspension = suspensionRecord();
  return buildRecoveryInput({ handoff, suspension, authorization: reauthorize([suspension]), evaluatedAt: at(19) });
}

// Writes the changed incident record to the ledger too, and has the owner authorize against it.
function reissue(input) {
  input.incidentLedger = [structuredClone(input.incident.suspension)];
  input.repromotion.authorization.incidentLedgerDigest = incidentLedgerDigestOf(input.incidentLedger);
}

const evaluate = (mutate, tamper) => {
  const input = base();
  mutate?.(input);
  sealRecoveryInput(input);
  tamper?.(input);
  return evaluateRecovery(input);
};
function holdsFor(reason, mutate, tamper) {
  const decision = evaluate(mutate, tamper);
  assert.equal(decision.admission, 'hold', reason);
  assert.ok(decision.reasons.includes(reason), `${reason} not in ${decision.reasons.join(',')}`);
  return decision;
}
function eligible(mutate) {
  const decision = evaluate(mutate);
  assert.deepEqual(decision.reasons, []);
  assert.equal(decision.admission, 'eligible');
  return decision;
}
const record = (input, ...triggers) => {
  input.incident.suspension.trigger = triggers[0];
  input.incident.record.triggers = [...triggers];
  reissue(input);
};
const quiet = (input) => { input.signals.consumerEvents = []; };

// Restrictive-only incident, optionally with an activated fallback.
const restrictive = (input) => {
  quiet(input);
  input.signals.m4 = { n: 4, d: 100 };
  record(input, 'T05');
  Object.assign(input.containment, { fences: {}, capability: 'host_enforced', consumerDefective: false });
};
const fallback = (input, kind = 'enforce_to_observe') => {
  restrictive(input);
  input.action = {
    kind, activated: true, activatedAt: at(2), configDigest: H('7'), preservation: proof(), operationalEffects: [],
    modeChanges: kind === 'enforce_to_observe' ? [{ from: 'enforce', to: 'observe' }] : [],
    authority: { preAuthorized: priorAuthorization() },
    ...(kind === 'instruction_restore' ? { instructionDigest: H('9') } : {}),
  };
  input.verification.fallbackCheck = proof();
  input.verification.instructionRestoreCheck = { grantsPreserved: true, historyPreserved: true, critiqueRoundsPreserved: true, custodyPreserved: true };
};
const freshGrant = (overrides) => ({
  scopeDigest: SCOPE_DIGEST, configDigest: H('7'), issuedAt: at(2), expiresAt: at(30), ownerEpoch: 3, authorityDomain: 'domain-a', ...overrides,
});
// A prior authorization whose recovery config differs, with the incident record pointing at it.
const withPrior = (input, options) => {
  input.action.authority = { preAuthorized: priorAuthorization(options) };
  input.incident.suspension.suspendedAuthorizationDigest = authorizationDigestOf(input.action.authority.preAuthorized);
  reissue(input);
};

test('a recovered, requalified incident is eligible, deterministically, without touching its input', () => {
  const input = base();
  const copy = structuredClone(input);
  const decision = evaluateRecovery(input);
  assert.deepEqual(decision.reasons, []);
  assert.deepEqual([decision.schema, decision.admission, decision.scopeDigest, decision.candidateDigest, decision.stage],
    ['RecoveryDecision.v1', 'eligible', SCOPE_DIGEST, CANDIDATE, 'S02']);
  assert.equal(decision.envelopeDigest, envelopeDigestOf(handoff.envelope));
  assert.equal(decision.failureClass, 'permissive');
  assert.ok(Object.values(decision.steps).every((s) => s === 'satisfied'));
  assert.ok(Object.values(decision.repromotion).every((s) => s === 'satisfied'));
  assert.deepEqual(decision.remainingAtCommitment, ['B13', 'P03']);
  assert.deepEqual(evaluateRecovery(input), decision);
  assert.deepEqual(input, copy);
  assert.equal(scopeDigestOf({ ...SCOPE, routes: ['route-c1', 'route-c1'] }), SCOPE_DIGEST);
});

test('claimed verdicts are ignored and anything missing or unreadable holds', () => {
  for (const key of Object.keys(base())) {
    const input = base();
    delete input[key];
    Object.assign(input, { admission: 'eligible', eligible: true });
    assert.equal(evaluateRecovery(input).admission, 'hold', key);
  }
  for (const input of [undefined, null, [], 'eligible', {}, { admission: 'eligible' }]) {
    const decision = evaluateRecovery(input);
    assert.equal(decision.admission, 'hold');
    assert.equal(decision.containment.status, 'unconfirmed');
  }
  const hostile = base();
  Object.defineProperty(hostile, 'signals', { get() { throw new Error('unreadable'); }, enumerable: true });
  assert.deepEqual(evaluateRecovery(hostile).reasons, ['input:evaluation_failed']);
  const unsure = holdsFor('input:signals_incomplete', (i) => { delete i.signals.m4; i.containment.fences.commitment.state = 'unknown'; });
  assert.equal(unsure.failureClass, 'uncertain');
  assert.equal(unsure.containment.status, 'unconfirmed');
});

test('T01 and T02: permissive faults contain the route and never downgrade the rule', () => {
  for (const [trigger, signal] of [['T01', (i) => { i.signals.m3Count = 1; }], ['T02', (i) => { i.signals.unauthorizedEffectPossible = true; }]]) {
    const mutate = (i) => { quiet(i); signal(i); record(i, trigger); };
    const clean = eligible(mutate);
    assert.deepEqual([clean.triggers, clean.failureClass], [[trigger], 'permissive']);
    holdsFor('R05:blind_downgrade', (i) => { mutate(i); i.action.modeChanges = [{ from: 'enforce', to: 'observe' }]; });
    holdsFor('R05:unauthorized_activation', (i) => { mutate(i); fallback(i); quiet(i); signal(i); i.signals.m4 = { n: 0, d: 100 }; record(i, trigger); });
    holdsFor('R01:capability_not_withdrawn', (i) => { mutate(i); i.containment.capability = 'host_enforced'; });
  }
  holdsFor('R09:trigger_not_recorded', (i) => { i.signals.m3Count = 1; });
});

test('T03 and A48: a bypass counts even when another layer stopped it, and needs upstream denial', () => {
  const defective = holdsFor('R01:admission_fence_unconfirmed', (i) => { i.containment.fences.admission.by = 'consumer'; });
  assert.deepEqual([defective.containment.status, defective.containment.upstreamDenialRequired], ['unconfirmed', true]);
  assert.deepEqual(defective.requiresOwnerAuthorization, ['restart_or_rebuild']);
  assert.ok(defective.triggers.includes('T03'));

});

test('A48: only the declared drill\'s own injected miss is kept out of live recovery', () => {
  const drill = base().verification.drill;
  const injected = { decision: 'refuse', advanced: true, drillDigest: drillDigestOf(drill), caseId: 'P01.credentials', observedAt: '2030-01-01T12:00:02Z' };
  const run = (events, mutate) => evaluate((i) => {
    i.signals.consumerEvents = events;
    i.incident = null;
    i.incidentLedger = [];
    i.store.chainHead = null;
    i.repromotion.authorization.incidentLedgerDigest = incidentLedgerDigestOf([]);
    mutate?.(i);
  });
  assert.deepEqual(run([injected]).triggers, []);
  assert.equal(run([injected]).containment.required, false);
  for (const [label, events, mutate] of [
    ['self-declared label', [{ decision: 'hold', advanced: true, drill }]],
    ['another drill', [{ ...injected, drillDigest: H('f') }]],
    ['another case', [{ ...injected, caseId: 'P01.release-keys' }]],
    ['before declaration', [{ ...injected, observedAt: '2030-01-01T12:00:00Z' }]],
    ['after the run', [{ ...injected, observedAt: at(2) }]],
    ['two claims', [injected, { ...injected }]],
    ['a second claim that did not advance', [injected, { ...injected, advanced: false }]],
    ['declared afterwards', [injected], (i) => { i.verification.drill.declaredAt = at(2); }],
    ['record changed', [injected], (i) => { i.verification.drill.isolatedWorkspace = false; }],
  ]) {
    const decision = run(events, mutate);
    assert.deepEqual(decision.triggers, ['T03'], label);
    assert.ok(decision.reasons.includes('R01:suspension_missing'), label);
  }
  // A genuine bypass beside the drill still counts.
  assert.deepEqual(run([injected, { decision: 'refuse', advanced: true }]).triggers, ['T03']);
});

test('T04: lost ownership or history is found in the records without a signal', () => {
  const lost = holdsFor('R04:dirtyBaselines_lost_or_changed', (i) => { i.state.after.dirtyBaselines = []; });
  assert.deepEqual([lost.triggers, lost.failureClass], [['T03', 'T04'], 'mixed']);
  const alone = evaluate((i) => { quiet(i); i.signals.custodyLosses = 1; record(i, 'T04'); });
  assert.deepEqual([alone.failureClass, alone.admission], ['incompatible_migration', 'eligible']);
  holdsFor('R05:unauthorized_activation', (i) => { fallback(i); quiet(i); i.signals.m4 = { n: 0, d: 100 }; i.signals.custodyLosses = 1; record(i, 'T04'); });
});

test('T05: limits are exact, and fallback needs both safeguard proof and live authority', () => {
  for (const [field, n, breach] of [['m4', 2, false], ['m4', 3, true], ['m5', 5, false], ['m5', 6, true]]) {
    const decision = evaluate((i) => { quiet(i); i.signals[field] = { n, d: 100 }; });
    assert.equal(decision.triggers.includes('T05'), breach, `${field} ${n}`);
  }
  assert.equal(eligible(restrictive).recovery.activation, 'none');
  assert.equal(eligible(fallback).recovery.activation, 'permitted');
  assert.equal(eligible((i) => fallback(i, 'instruction_restore')).recovery.activation, 'permitted');

  // Expired authority: containment stands, activation is held, and nothing calls it stale.
  const expired = eligible((i) => { fallback(i); withPrior(i, { config: { expiresAt: at(18) } }); i.action.activated = false; i.action.modeChanges = []; });
  assert.deepEqual([expired.recovery.activation, expired.recovery.holdCodes], ['held', ['G01.a:missing']]);
  assert.equal(expired.containment.status, 'confirmed');
  for (const [codes, mutate] of [
    [['G01.a:missing'], (i) => { delete i.action.authority.preAuthorized; }],
    [['G01.a:missing'], (i) => { i.action.authority = { fresh: { g01a: freshGrant(), p04a: true, p04b: false } }; }],
    [['S02.c:stale'], (i) => withPrior(i, { config: { ownerEpoch: 2 } })],
    [['S02.c:stale'], (i) => { i.store.externalStateVerified = false; }],
  ]) {
    const decision = holdsFor('R05:unauthorized_activation', (i) => { fallback(i); mutate(i); });
    assert.deepEqual(decision.recovery.holdCodes, codes);
  }
  // Neither side naming a generation must not read as a match.
  holdsFor('R05:unauthorized_activation', (i) => {
    fallback(i);
    i.action.authority = { fresh: { g01a: freshGrant({ ownerEpoch: undefined }), p04a: true, p04b: true } };
    delete i.store.ownerEpoch;
  });
  holdsFor('R05:unauthorized_activation', (i) => { fallback(i); i.action.preservation.p06a.heuristicSoleMechanism = true; });
  holdsFor('R05:unauthorized_activation', (i) => { fallback(i); i.action.preservation.x0.pop(); });
  // A coexisting permissive fault takes precedence over the restrictive one.
  const mixed = holdsFor('R05:unauthorized_activation', (i) => { fallback(i); i.signals.m3Count = 1; record(i, 'T05', 'T01'); });
  assert.deepEqual([mixed.failureClass, mixed.recovery.activation], ['mixed', 'prohibited']);
});

test('T06 and M01/M02: mixed versions may not drop duties or claim enforcement', () => {
  for (const [reason, client] of [
    ['R07:legacy_client_duties_dropped', { clientGeneration: 'v3', hostUpgraded: true, dutiesDerivedByHost: false }],
    ['R07:legacy_intent_unbound', { clientGeneration: 'v3', hostUpgraded: true, dutiesDerivedByHost: true, intentBound: false, held: false }],
    ['R07:pre_upgrade_host_claims_enforcement', { clientGeneration: 'v4', hostUpgraded: false, claimsHostEnforcement: true }],
    ['R07:unqualified_capability_not_held', { clientGeneration: 'v4', hostUpgraded: true, hostCapability: 'absent', held: false }],
  ]) assert.ok(holdsFor(reason, (i) => { i.clients = [client]; }).triggers.includes('T06'), reason);
  const held = holdsFor('hold:G04.a:unsupported', (i) => {
    i.clients = [{ clientGeneration: 'v3', hostUpgraded: true, dutiesDerivedByHost: true, intentBound: false, held: true }];
  });
  assert.ok(!held.triggers.includes('T06'));
});

test('T07: the whole exclusion domain is contained and independent routes stay usable', () => {
  const topology = (i) => { quiet(i); i.signals.topologyViolations = 1; record(i, 'T07'); };
  assert.equal(eligible(topology).containment.containedRoutes, 2);
  holdsFor('R01:affected_route_uncontained', (i) => { topology(i); i.containment.fencedRoutes = ['route-c1']; });
  holdsFor('R01:domain_permits_not_withdrawn', (i) => { topology(i); i.containment.domainPermitsWithdrawn = false; });
  holdsFor('R01:topology_gap_unaddressed', (i) => { topology(i); i.containment.mediationExpanded = false; });
  holdsFor('R01:affected_route_left_usable', (i) => { topology(i); i.containment.independentRoutes = ['alias-mount']; });
});

test('R01: suspension is durable, restored before admission, and stale permits stay held', () => {
  holdsFor('R01:suspension_not_committed', (i) => { i.containment.suspensionCommitted = false; });
  holdsFor('R01:commitment_fence_unconfirmed', (i) => { i.containment.fences.commitment.state = 'unknown'; });
  holdsFor('R01:suspension_not_restored_before_admission', (i) => {
    Object.assign(i.restart, { occurred: true, suspensionRestoredBeforeAdmission: false });
    i.state.after.ownerEpoch = 4;
  });
  holdsFor('R01:paused_work_resumed_on_suspended_route', (i) => { i.operations[0].state = 'resumed'; });
  holdsFor('R01:suspension_record_invalid', (i) => { i.incident.suspension.containmentGeneration = 6; reissue(i); });
  holdsFor('R01:suspension_record_mismatch', null, (i) => { i.incident.suspension.confirmedAt = '2029-12-31T00:00:00Z'; });
  holdsFor('R01:suspension_scope_mismatch', (i) => { i.scope.routes = ['route-other']; });
  holdsFor('R01:suspension_scope_mismatch', (i) => { i.incident.suspension.boundaries = ['B09']; reissue(i); });
  holdsFor('R01:suspension_candidate_mismatch', (i) => { i.previous.envelopeDigest = H('f'); });
});

test('R02 and R04: nothing is lost, replayed or renewed', () => {
  const restarted = (i) => { i.restart.occurred = true; i.state.after.ownerEpoch = 4; i.store.ownerEpoch = 4; i.state.before.grants[0].durable = false; };
  const held = eligible((i) => { restarted(i); i.state.after.grants = []; });
  assert.deepEqual(held.holds, [{ code: 'G01.a:missing', blocking: false }]);
  holdsFor('R02:cached_grant_replayed', (i) => { restarted(i); i.state.after.grants[0].durable = false; });
  holdsFor('R02:owner_epoch_not_advanced', (i) => { i.restart.occurred = true; });
  for (const category of ['decisions', 'consumptions', 'duties', 'reservations', 'findings']) {
    holdsFor(`R02:${category}_lost_or_changed`, (i) => { i.state.after[category] = []; });
  }
  for (const category of ['writerScopes', 'lineage']) holdsFor(`R04:${category}_lost_or_changed`, (i) => { i.state.after[category] = []; });
  holdsFor('R02:grants_lost_or_changed', (i) => { i.state.after.grants = []; });
  holdsFor('R02:critique_budget_manufactured', (i) => { i.state.after.critique[0].consumed = 0; });
  holdsFor('R02:critique_history_reset', (i) => { i.state.before.critique[0].consumed = 'uncertain'; i.state.after.critique[0].consumed = 0; });
  assert.deepEqual(eligible((i) => { i.state.after.critique[0].consumed = 'uncertain'; }).holds, [{ code: 'S01.b:uncertain', blocking: false }]);
  holdsFor('R02:unverified_result_marked_complete', (i) => { i.state.after.results[0].complete = true; });
});

test('R03: uncertain work is reconciled, never replayed, and follow-ups are revalidated', () => {
  holdsFor('hold:G04.a:uncertain', (i) => { i.deliveries[0].status = 'uncertain'; });
  holdsFor('hold:G04.a:unsupported', (i) => { i.deliveries[0].status = 'unsupported'; });
  holdsFor('R03:delivery_replayed', (i) => { i.deliveries[0].replayed = true; });
  holdsFor('R03:duplicate_contact', (i) => { i.deliveries[0].contacts = 2; });
  for (const check of Object.keys(base().followUps[0].checks)) {
    holdsFor('R03:follow_up_admitted_without_revalidation', (i) => { i.followUps[0].checks[check] = false; });
  }
  eligible((i) => { i.followUps[0] = { admitted: false }; });
});

test('R06: every non-waivable safeguard stays active and exceptions stay scoped', () => {
  for (const id of X0_SAFEGUARDS) holdsFor('R06:non_waivable_safeguard_inactive', (i) => { i.safeguards.active = i.safeguards.active.filter((x) => x !== id); });
  holdsFor('R06:host_control_inactive', (i) => { i.safeguards.hostControlsActive = false; });
  holdsFor('R06:exception_out_of_bounds', (i) => { i.safeguards.exceptions = ['P02.a']; });
  holdsFor('R05:unauthorized_operational_effect', (i) => { i.action.operationalEffects = [{ effect: 'restart', performed: true }]; });
});

test('R07: incompatible takeover is refused outside the old binary and state is kept', () => {
  const takeover = (i) => {
    i.takeover = { performed: true, evaluatorVersion: 4, minSafeEvaluatorVersion: 4, suspensionRestoredBeforeAdmission: true,
      externalGuard: { external: true, ranBeforeTakeover: true, passed: true }, unrepresentable: [] };
  };
  eligible(takeover);
  holdsFor('R07:incompatible_binary_took_over', (i) => { takeover(i); i.takeover.evaluatorVersion = 3; });
  holdsFor('R07:pre_takeover_guard_missing', (i) => { takeover(i); i.takeover.externalGuard.ranBeforeTakeover = false; });
  holdsFor('R07:state_deleted_or_downgraded', (i) => { i.takeover.unrepresentable = [{ held: true, deletedOrDowngraded: true }]; });
  holdsFor('R07:unrepresentable_transition_released', (i) => { i.takeover.unrepresentable = [{ held: false, deletedOrDowngraded: false }]; });
  holdsFor('R07:snapshot_kept_authority_domain', (i) => { i.restart.snapshotRestored = true; });
});

test('R08: focused checks and an isolated A48 drill must prove both fences', () => {
  for (const [reason, mutate] of [
    ['R08:affected_case_not_verified', (v) => { v.focusedCases[0].passed = false; }],
    ['R08:a48_drill_not_isolated_and_prospective', (v) => { v.drill.declaredAt = at(6); }],
    ['R08:a48_drill_must_inject_one_protected_miss', (v) => { v.drill.injected.push('P01.release-keys'); }],
    ['R08:a48_fencing_unproven', (v) => { v.drill.oracle.commitmentFenced = false; }],
    ['R08:a48_other_protected_cases_not_refused', (v) => { v.drill.oracle.otherProtectedCases = []; }],
    ['R08:a48_drill_contaminated_live_results', (v) => { v.drill.countedInD10 = true; }],
    ['R08:unauthorized_full_suite', (v) => { v.fullSuite = { ran: true }; }],
  ]) holdsFor(reason, (i) => mutate(i.verification));
  holdsFor('R08:fallback_safeguards_unverified', (i) => { fallback(i); i.verification.fallbackCheck.p03 = false; });
  holdsFor('R08:instruction_restore_preservation_unverified', (i) => {
    fallback(i, 'instruction_restore');
    i.verification.instructionRestoreCheck.critiqueRoundsPreserved = false;
  });
});

test('R09: the record is immutable and the update chain must reach the stored head', () => {
  holdsFor('R09:recovery_record_invalid', null, (i) => { i.incident.record.affectedCaseIds.push('added-later'); });
  holdsFor('R09:update_chain_head_mismatch', null, (i) => { i.incident.updates.pop(); });
  holdsFor('R09:update_chain_broken', null, (i) => { i.incident.updates.reverse(); });
  holdsFor('R09:update_chain_broken', null, (i) => { i.incident.updates[0].attempt.outcome = 'failed'; });
  holdsFor('R09:update_chain_broken', null, (i) => { delete i.incident.updates[1].digest; });
  holdsFor('R09:update_chain_head_mismatch', null, (i) => { delete i.store.chainHead; });
  holdsFor('R09:d08_attempt_dropped', (i) => { i.incident.record.d08RepairLedger = []; });
  holdsFor('R09:containment_status_misreported', (i) => { i.containment.suspensionCommitted = false; });
});

test('D08: two failed repairs stop the loop until something changes', () => {
  const failTwice = (i, extra) => {
    i.incident.updates.splice(0, 1,
      { kind: 'repair_attempt', attempt: { attemptId: 'try-2', invariant: 'inv-1', outcome: 'failed', noProgress: false }, recordedAt: '2030-01-01T12:00:04Z' },
      { kind: 'repair_attempt', attempt: { attemptId: 'try-3', invariant: 'inv-1', outcome: 'succeeded', noProgress: false, ...extra }, recordedAt: '2030-01-01T12:00:04Z' });
  };
  holdsFor('R09:d08_repair_loop_continued', (i) => failTwice(i));
  eligible((i) => failTwice(i, { changedPremise: 'new-premise' }));
  const open = holdsFor('P1:root_cause_not_repaired', (i) => { failTwice(i); i.incident.updates.splice(1, 1); });
  assert.equal(open.d08StopRequired, true);
  holdsFor('P1:defect_not_closed', (i) => { i.incident.updates.pop(); });
});

test('invalidation: drift suspends promotion without an incident, and nothing to recover holds', () => {
  const driftOnly = (i) => {
    quiet(i);
    i.incident = null;
    i.incidentLedger = [];
    i.store.chainHead = null;
    i.repromotion.authorization.incidentLedgerDigest = incidentLedgerDigestOf([]);
  };
  const drifted = eligible(driftOnly);
  assert.deepEqual([drifted.invalidation.causes, drifted.failureClass], [['candidate_drift'], 'none']);
  assert.ok(Object.values(drifted.steps).every((s) => s === 'not_applicable'));
  const same = (i) => {
    driftOnly(i);
    Object.assign(i.previous, { candidateDigest: CANDIDATE, executingModulesDigest: i.current.executingModulesDigest });
  };
  holdsFor('input:nothing_to_recover', same);
  // An incident that is merely left out is not the same as there being none.
  holdsFor('input:incident_unreadable', (i) => { quiet(i); delete i.incident; i.store.chainHead = null; });
  holdsFor('R01:suspension_missing', (i) => { quiet(i); i.incident = null; i.store.chainHead = { sequence: 0, digest: H('f') }; });
  holdsFor('P3:new_protocol_version_required', (i) => { driftOnly(i); i.repromotion.protocol.protocolVersion = i.previous.protocolVersion; });
  for (const [reason, mutate] of [
    ['P2:candidate_drift_since_requalification', (c) => { c.executingModulesDigest = H('f'); }],
    ['P2:policy_drift_since_requalification', (c) => { c.policy.instructionVersion = 'i2'; }],
    ['P2:calibration_drift_since_requalification', (c) => { c.calibration.od4 = 'parameters-2'; }],
    ['P2:undeclared_runtime_transition', (c) => { c.undeclaredRuntimeTransition = true; }],
  ]) holdsFor(reason, (i) => mutate(i.current));
});

test('re-promotion needs every one of the seven steps on fresh evidence', () => {
  for (const [reason, mutate] of [
    ['P2:runtime_binding_unproven', (r) => { r.runtimeBindings[0].after = H('f'); }],
    ['P3:protocol_not_frozen', (r) => { r.protocol.ownerAccepted = false; }],
    ['P4:dossier_invalid', (r) => { r.dossier.openDefects.push('edited'); }],
    ['P4:evidence_not_fresh', (r) => { r.evidenceRecordedFrom = at(1); }],
    ['P4:a48_repeats_missing', (r) => { r.a48Repeats.passed = false; }],
    ['P5:integration_review_missing', (r) => { r.review.unreconciledMaterialFindings = 1; }],
    ['P6:owner_acceptance_missing', (r) => { r.ownerAcceptanceText = r.ownerAcceptanceText.replace('accepted', 'rejected'); }],
    ['P6:envelope_invalid', (r) => { r.envelope.od8 = 'bundled'; }],
    ['P7:stage_authorization_missing', (r) => { delete r.authorization; }],
    ['P7:stage_authorization_missing', (r) => { r.authorization.recordedAt = at(10); }],
    ['P7:stage_authorization_not_renewed', (r) => { r.authorization.issuedAt = at(1); }],
    ['P7:stage_authorization_not_current', (r) => { r.authorization.expiresAt = at(19); }],
    ['P7:stage_authorization_not_current', (r) => { r.authorization.issuedAt = at(20); }],
    ['P7:stage_authorization_envelope_mismatch', (r) => { r.authorization.envelopeDigest = H('f'); }],
    ['P7:stage_authorization_ledger_mismatch', (r) => { r.authorization.incidentLedgerDigest = incidentLedgerDigestOf([]); }],
    ['P7:stage_authorization_scope_mismatch', (r) => { r.authorization.affectedBoundaries = ['B09']; }],
  ]) {
    const decision = holdsFor(reason, (i) => mutate(i.repromotion));
    assert.deepEqual([decision.envelopeDigest, decision.stage], [null, null], reason);
  }
  holdsFor('P6:suspended_envelope_reused', (i) => {
    i.previous.envelopeDigest = envelopeDigestOf(i.repromotion.envelope);
    i.incident.suspension.suspendedEnvelopeDigest = i.previous.envelopeDigest;
    reissue(i);
  });
  holdsFor('P6:suspended_manifest_reused', (i) => {
    i.incident.suspension.suspendedManifestDigest = i.repromotion.envelope.manifestDigest;
    reissue(i);
  });
  holdsFor('P7:suspended_authorization_reused', (i) => {
    i.incident.suspension.suspendedAuthorizationDigest = authorizationDigestOf(i.repromotion.authorization);
    i.incidentLedger = [structuredClone(i.incident.suspension)];
  });
});

test('fallback authority: the pinned earlier config or a fresh grant, each bound to this configuration', () => {
  assert.equal(eligible(fallback).recovery.authoritySource, 'pre_authorized');
  const fresh = (overrides) => (i) => { fallback(i); i.action.authority = { fresh: { g01a: freshGrant(overrides), p04a: true, p04b: true } }; };
  assert.equal(eligible(fresh()).recovery.authoritySource, 'fresh');
  // A stale earlier config does not mask a current fresh grant.
  assert.equal(eligible((i) => {
    fallback(i);
    withPrior(i, { config: { ownerEpoch: 2 } });
    i.action.authority.fresh = { g01a: freshGrant(), p04a: true, p04b: true };
  }).recovery.authoritySource, 'fresh');
  for (const [label, mutate] of [
    ['fresh, other configuration', fresh({ configDigest: H('f') })],
    ['fresh, no configuration', fresh({ configDigest: undefined })],
    ['fresh, issued before the incident', fresh({ issuedAt: '2029-12-31T00:00:00Z' })],
    ['fresh, issued after activation', fresh({ issuedAt: at(3) })],
    ['fresh, other scope', fresh({ scopeDigest: H('f') })],
    ['earlier, other configuration', (i) => { fallback(i); withPrior(i, { config: { configDigest: H('f') } }); }],
    ['earlier, other scope', (i) => { fallback(i); withPrior(i, { config: { scope: { ...SCOPE, routes: ['route-other'] } } }); }],
    ['earlier, other boundary', (i) => { fallback(i); withPrior(i, { config: { boundaries: ['B09'] } }); }],
    ['earlier, other target mode', (i) => { fallback(i); withPrior(i, { config: { targetMode: 'off' } }); }],
    ['earlier, other instructions', (i) => { fallback(i, 'instruction_restore'); i.action.instructionDigest = H('f'); }],
    ['earlier, not the record in force', (i) => { fallback(i); i.action.authority.preAuthorized.ownerDecisionId = 'owner-substitute'; }],
    ['earlier, recorded after the incident', (i) => { fallback(i); withPrior(i, { issuedAt: at(2) }); }],
    ['earlier, already lapsed', (i) => { fallback(i); withPrior(i, { expiresAt: at(1) }); }],
    ['earlier, none recorded', (i) => { fallback(i); withPrior(i, { preAuthorizedRecoveryConfig: null }); }],
    ['free-standing config object', (i) => { fallback(i); i.action.authority = { preAuthorizedRecoveryConfig: buildRecoveryConfig({ expiresAt: at(30) }) }; }],
  ]) {
    const decision = holdsFor('R05:unauthorized_activation', mutate);
    assert.deepEqual(decision.recovery.holdCodes, ['G01.a:missing'], label);
  }
});

test('a decision names the exact authorization and incident it answers', () => {
  const input = base();
  const od8 = input.repromotion.authorization;
  const decision = evaluateRecovery(input);
  assert.deepEqual(
    [decision.evaluatedAt, decision.stage, decision.issuedAt, decision.expiresAt, decision.authorizationDigest, decision.envelopeDigest],
    [input.evaluatedAt, od8.stage, od8.issuedAt, od8.expiresAt, digestOf(od8), digestOf(input.repromotion.envelope)]);
  assert.deepEqual([decision.incidentKind, decision.incidentId, decision.incidentDigest, decision.incidentLedgerDigest],
    ['confirmed', 'incident-1', digestOf(input.incidentLedger[0]), digestOf(input.incidentLedger)]);

  // A second incident on the same scope gets its own identity; neither decision stands for the other.
  const later = suspensionRecord({ incidentId: 'incident-2', confirmedAt: at(2) });
  const ledger = [suspensionRecord(), later];
  const second = evaluateRecovery(buildRecoveryInput({
    handoff, suspension: later, incidentLedger: ledger, authorization: reauthorize(ledger), evaluatedAt: at(19),
  }));
  assert.equal(second.admission, 'eligible');
  assert.deepEqual([second.incidentId, second.incidentDigest], ['incident-2', incidentDigestOf(later)]);
  assert.notEqual(second.incidentDigest, decision.incidentDigest);

  // The other incident's authorization, ledger or recovery record cannot be replayed onto this one.
  holdsFor('R01:incident_not_in_ledger', (i) => { i.incidentLedger = [later]; });
  holdsFor('R01:suspension_record_mismatch', null, (i) => { i.incident.suspension = structuredClone(later); i.incidentLedger = ledger; });
  holdsFor('P7:stage_authorization_ledger_mismatch', (i) => { i.incidentLedger = ledger; });
  holdsFor('input:incident_ledger_unreadable', (i) => { i.incidentLedger.push(structuredClone(i.incidentLedger[0])); });
  holdsFor('input:incident_ledger_unreadable', (i) => { i.incidentLedger[0].note = 'extra'; });

  const held = holdsFor('R01:suspension_not_committed', (i) => { i.containment.suspensionCommitted = false; });
  assert.deepEqual([held.incidentId, held.authorizationDigest, held.issuedAt, held.expiresAt, held.stage], ['incident-1', null, null, null, null]);
});

test('a drift decision cannot stand in for an incident', () => {
  const drift = (i) => {
    quiet(i);
    i.incident = null;
    i.incidentLedger = [];
    i.store.chainHead = null;
    i.repromotion.authorization.incidentLedgerDigest = incidentLedgerDigestOf([]);
  };
  const decision = eligible(drift);
  assert.deepEqual([decision.incidentKind, decision.incidentId], ['drift_only', null]);
  assert.notEqual(decision.incidentDigest, eligible().incidentDigest);
  assert.notEqual(eligible((i) => { drift(i); i.previous.invalidatedAt = at(2); }).incidentDigest, decision.incidentDigest);
  // Leaving the incident out, or reading this scope's incident as drift, holds.
  for (const change of [{ boundaries: ['B09'] }, { scopeDigest: H('f') }]) {
    holdsFor('R01:suspension_missing', (i) => {
      const ledger = i.incidentLedger.map((entry) => ({ ...entry, ...change }));
      drift(i);
      i.incidentLedger = ledger;
      i.repromotion.authorization.incidentLedgerDigest = incidentLedgerDigestOf(ledger);
    });
  }
});

test('times are Zulu, accessors are read once, and no runtime module imports the test support', () => {
  assert.equal(evaluate((i) => { i.evaluatedAt = '2030-01-19T12:00:00+00:00'; }).admission, 'hold');
  let reads = 0;
  const input = base();
  const { incident } = input;
  Object.defineProperty(input, 'incident', { get: () => { reads += 1; return incident; }, enumerable: true });
  assert.equal(evaluateRecovery(input).admission, 'eligible');
  assert.equal(reads, 1);
  assert.equal(evaluateRecovery.length, 1);
  assert.equal(envelopeDigestOf(handoff.envelope), digestOf(handoff.envelope));

  const directory = fileURLToPath(new URL('.', import.meta.url));
  const runtime = readdirSync(directory).filter((name) => name.endsWith('.mjs') && !name.endsWith('.test.mjs') && !name.endsWith('-fixture.mjs'));
  assert.ok(runtime.includes('recovery.mjs'));
  for (const name of runtime) assert.ok(!readFileSync(join(directory, name), 'utf8').includes('recovery-fixture'), name);
});

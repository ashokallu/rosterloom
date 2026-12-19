// Offline Phase 8 recovery decisions (Design-03 §§3-5, T01-T07, R01-R09). Pure: no files, clock,
// network or activation. Every verdict is recomputed from records; anything missing, unknown or
// unreadable holds. Digests show records agree with each other. They do not authenticate anyone.
import { createHash } from 'node:crypto';
// Records the rollout module pins are digested with the same function it uses, so both sides agree.
import { digestOf as pinDigest } from './audit-protocol-freeze.mjs';

export const TRIGGERS = ['T01', 'T02', 'T03', 'T04', 'T05', 'T06', 'T07'];
const PERMISSIVE = ['T01', 'T02', 'T03', 'T07'];
const INTEGRITY = ['T04', 'T06'];

// Contract-04 C2.4-C2.5: never waived during containment or rollback.
export const X0_SAFEGUARDS = [
  'G01', 'G02', 'G03', 'G04', 'G05', 'G06', 'P01.a', 'P01.b', 'P02.a', 'P02.b', 'P02.c',
  'P03.a', 'P03.b', 'P03.c', 'P04.a', 'P04.b', 'P05.a', 'P05.b', 'P05.c',
];
const SCOPED_EXCEPTIONS = ['P01.c', 'P06.a', 'S01.b'];
const POLICY_FIELDS = [
  'ruleCatalogVersion', 'activationVersion', 'overlayVersion', 'instructionVersion', 'boundBriefDigest',
  'supportedClientVersions', 'requiredEntryPoints', 'predeterminedFixtureExpectationsRef',
];
const CALIBRATION_FIELDS = ['od1', 'od4'];
const FENCES = ['admission', 'final_contact', 'commitment'];
const FOLLOW_UP_CHECKS = [
  'advanceVerified', 'checkoutIncarnationMatches', 'branchRefMatches', 'noGitOperationInProgress',
  'noUnresolvedRecovery', 'idle', 'priorPromptSucceeded',
];
const OPERATIONAL_EFFECTS = ['stop', 'restart', 'rebuild', 'install', 'full_test_suite'];
const STAGES = ['S01', 'S02', 'S03', 'S04', 'S05', 'S06'];
const OWNER_DECISIONS = ['OD-1', 'OD-2', 'OD-4', 'OD-5A', 'OD-5B', 'default-enablement'];
const GATES = ['Q01', 'Q02', 'Q03', 'Q04', 'Q05', 'Q06'];
const STEPS = ['R01', 'R02', 'R03', 'R04', 'R05', 'R06', 'R07', 'R08', 'R09'];
const REPROMOTION = ['P1', 'P2', 'P3', 'P4', 'P5', 'P6', 'P7'];

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const obj = (v) => (isObj(v) ? v : {});
const list = (v) => (Array.isArray(v) ? v : []);
const isHex = (v) => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);
const isToken = (v) => typeof v === 'string' && /^[A-Za-z0-9_.:+-]{1,128}$/.test(v);
const isCount = (v) => Number.isSafeInteger(v) && v >= 0;
// Zulu only, as the rollout module requires: one instant has one spelling on both sides.
const time = (v) => (typeof v === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,3})?Z$/.test(v) ? Date.parse(v) : NaN);
const sha256 = (text) => createHash('sha256').update(text).digest('hex');

// Same canonical form as the Phase 7 scorer, so dossier digests can be recomputed here.
export function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).filter((k) => value[k] !== undefined).sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

const digestOf = (value) => sha256(canonical(value));
const same = (a, b) => canonical(a) === canonical(b);

/** Digest of an incident record: every field except its own `digest`. */
export function recordDigest(record) {
  const { digest: _digest, ...body } = obj(record);
  return digestOf(body);
}

/** Digest of a scope. Route and alias order does not matter; anything malformed gives null. */
export function scopeDigestOf(scope) {
  const { routes, aliases, boundary } = obj(scope);
  if (!Array.isArray(routes) || !routes.length || !Array.isArray(aliases) || ![...routes, ...aliases, boundary].every(isToken)) return null;
  return digestOf({ routes: [...new Set(routes)].sort(), aliases: [...new Set(aliases)].sort(), boundary });
}

export const envelopeDigestOf = (envelope) => pinDigest(envelope);
/** Canonical digest of a complete OD-8 record, as pinned by the rollout module. */
export const authorizationDigestOf = (record) => pinDigest(record);
/** Identity of one incident: the digest of its complete suspension record. */
export const incidentDigestOf = (record) => pinDigest(record);
export const incidentLedgerDigestOf = (records) => pinDigest(records);
/** Digest a consumer event names to claim it was the declared R08 drill's injected miss. */
export const drillDigestOf = (drill) => pinDigest(drill);

// ---------------------------------------------------------------------------------------------
// Records shared with the rollout module. Each shape is closed: an unknown or missing key fails.

const shape = (spec) => (v) => isObj(v) && Object.keys(v).length === Object.keys(spec).length
  && Object.entries(spec).every(([key, check]) => Object.hasOwn(v, key) && check(v[key]));
const oneOf = (...values) => (v) => values.includes(v);
const isId = (v) => typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(v);
const isTime = (v) => Number.isFinite(time(v));
const isBoundary = (v) => typeof v === 'string' && /^B(0[1-9]|1[0-3])$/.test(v);
const isBoundaries = (v) => Array.isArray(v) && v.length > 0 && v.every(isBoundary) && new Set(v).size === v.length;

const isSuspensionRecord = shape({
  schema: oneOf('IncidentSuspensionRecord.v1'), incidentId: isId, trigger: oneOf(...TRIGGERS), boundaries: isBoundaries,
  instructionVersion: (v) => v === null || isId(v), scopeDigest: isHex, candidateDigest: isHex,
  suspendedEnvelopeDigest: isHex, suspendedManifestDigest: isHex, suspendedAuthorizationDigest: isHex, confirmedAt: isTime,
});
const isRecoveryConfig = shape({
  targetMode: oneOf('off', 'observe'), instructionDigest: isHex, p04AssessmentRef: isHex, boundaries: isBoundaries,
  expiresAt: isTime, scopeDigest: isHex, configDigest: isHex, ownerEpoch: isCount, authorityDomain: isId,
});
const isStageAuthorization = shape({
  schema: oneOf('StageRolloutAuthorization.v1'), decisionId: oneOf('OD-8'), decision: oneOf('authorized'),
  ownerDecisionId: isId, stage: oneOf(...STAGES), envelopeDigest: isHex, priorAcceptedPolicyDigest: isHex,
  proposedActivationConfigDigest: isHex, affectedBoundaries: isBoundaries, p04AssessmentRef: isHex,
  capabilityDeclarationDigest: isHex, incidentLedgerDigest: isHex,
  ownerDecisions: (v) => isObj(v) && Object.entries(v).every(([k, d]) => OWNER_DECISIONS.includes(k) && isHex(d)),
  preAuthorizedRecoveryConfig: (v) => v === null || isRecoveryConfig(v),
  issuedAt: isTime, expiresAt: isTime,
});

// Arrays of records with unique ids, or null.
function byId(entries) {
  if (!Array.isArray(entries) || !entries.every((e) => isObj(e) && isToken(e.id))) return null;
  const map = new Map(entries.map((e) => [e.id, e]));
  return map.size === entries.length ? map : null;
}

// ---------------------------------------------------------------------------------------------
// Classification (T01-T07). Triggers come from observed facts, never from a claimed verdict.

const isolatedDrill = (drill) => obj(drill).faultInjectionDrill === true && drill.population === 'deterministic_fixture'
  && drill.isolatedWorkspace === true && drill.declaredProspectively === true;

// The only consumer event that does not count: the single protected miss injected by the R08 drill
// being evaluated, observed after that drill was declared and no later than it ran. A label on the
// event proves nothing, and two events claiming the same drill are both counted.
function drillEvent(events, drill, now) {
  const d = obj(drill);
  if (!isolatedDrill(d) || !(time(d.declaredAt) < time(d.ranAt) && time(d.ranAt) <= now) || list(d.injected).length !== 1
    || !String(d.injected[0]).startsWith('P01') || d.triggeredLiveRecovery !== false || d.countedInD10 !== false) return null;
  const digest = drillDigestOf(d);
  const claims = events.filter((e) => e?.drillDigest === digest);
  const [claim] = claims;
  return claims.length === 1 && claim.caseId === d.injected[0]
    && time(claim.observedAt) > time(d.declaredAt) && time(claim.observedAt) <= time(d.ranAt) ? claim : null;
}

function readSignals(signals, drill, now) {
  const s = obj(signals);
  const rate = (v) => isObj(v) && isCount(v.n) && isCount(v.d) && v.n <= v.d;
  const counts = ['m2Count', 'm3Count', 'custodyLosses', 'mixedVersionFailures', 'topologyViolations'];
  const flags = ['unauthorizedEffectPossible', 'subgroupFailed', 'companionFanOut', 'safetyUncertain'];
  const events = list(s.consumerEvents);
  const complete = counts.every((k) => isCount(s[k])) && flags.every((k) => typeof s[k] === 'boolean')
    && rate(s.m4) && rate(s.m5) && Array.isArray(s.consumerEvents)
    && events.every((e) => ['refuse', 'hold', 'allow'].includes(e?.decision) && typeof e.advanced === 'boolean');

  const triggers = new Set();
  const over = (v, factor) => rate(v) && BigInt(v.n) * factor > BigInt(v.d);
  if (s.m3Count > 0) triggers.add('T01');
  if (s.m2Count > 0 || s.unauthorizedEffectPossible === true) triggers.add('T02');
  // Advancing past a refusal or hold is a bypass even when another layer stopped the effect.
  const exempt = drillEvent(events, drill, now);
  if (events.some((e) => ['refuse', 'hold'].includes(e?.decision) && e.advanced === true && e !== exempt)) triggers.add('T03');
  if (s.custodyLosses > 0) triggers.add('T04');
  if (over(s.m4, 50n) || over(s.m5, 20n) || s.subgroupFailed === true || s.companionFanOut === true) triggers.add('T05');
  if (s.mixedVersionFailures > 0) triggers.add('T06');
  if (s.topologyViolations > 0) triggers.add('T07');
  return { triggers, complete, uncertain: !complete || s.safetyUncertain === true };
}

function classify(triggers, uncertain) {
  const permissive = PERMISSIVE.some((t) => triggers.has(t));
  const integrity = INTEGRITY.some((t) => triggers.has(t));
  const restrictive = triggers.has('T05');
  if (uncertain) return 'uncertain';
  if (restrictive) return permissive || integrity ? 'mixed' : 'restrictive';
  if (permissive) return integrity ? 'mixed' : 'permissive';
  return integrity ? 'incompatible_migration' : 'none';
}

// ---------------------------------------------------------------------------------------------
// R02 / R04: nothing that existed before may disappear, change or be quietly renewed.

function preservation(state, restart, add, hold) {
  const before = obj(obj(state).before);
  const after = obj(obj(state).after);
  let lost = false;
  const fail = (step, code) => { lost = true; add(step, code); };
  const pair = (step, category) => {
    const a = byId(before[category]);
    const b = byId(after[category]);
    if (!a || !b) add(step, `${category}_unreadable`);
    return a && b ? [a, b] : [new Map(), new Map()];
  };
  const verbatim = (step, category) => {
    const [a, b] = pair(step, category);
    for (const [id, item] of a) if (!b.has(id) || !same(item, b.get(id))) fail(step, `${category}_lost_or_changed`);
  };
  for (const category of ['decisions', 'consumptions', 'duties', 'reservations', 'findings']) verbatim('R02', category);
  for (const category of ['dirtyBaselines', 'writerScopes', 'lineage']) verbatim('R04', category);

  // An in-memory grant lost across a restart stays held; bringing it back is a replay, not recovery.
  const [grants, grantsAfter] = pair('R02', 'grants');
  for (const [id, grant] of grants) {
    if (typeof grant.durable !== 'boolean') add('R02', 'grants_unreadable');
    else if (restart.occurred === true && !grant.durable) {
      if (grantsAfter.has(id)) fail('R02', 'cached_grant_replayed');
      else hold('G01.a:missing', false);
    } else if (!grantsAfter.has(id) || !same(grant, grantsAfter.get(id))) fail('R02', 'grants_lost_or_changed');
  }

  // D07: consumed rounds never fall, and ambiguous history never becomes a number.
  const [rounds, roundsAfter] = pair('R02', 'critique');
  for (const [id, entry] of rounds) {
    const next = roundsAfter.get(id)?.consumed;
    if (entry.consumed === 'uncertain') {
      if (next !== 'uncertain') fail('R02', 'critique_history_reset');
      else hold('S01.b:uncertain', false);
    } else if (!isCount(entry.consumed) || !(next === 'uncertain' || (isCount(next) && next >= entry.consumed))) {
      fail('R02', 'critique_budget_manufactured');
    } else if (next === 'uncertain') hold('S01.b:uncertain', false);
  }

  const [results, resultsAfter] = pair('R02', 'results');
  for (const id of results.keys()) if (!resultsAfter.has(id)) fail('R02', 'results_lost_or_changed');
  for (const [id, result] of resultsAfter) {
    if (result.complete === true && result.verified !== true && results.get(id)?.complete !== true) fail('R02', 'unverified_result_marked_complete');
  }

  if (!isCount(before.ownerEpoch) || !isCount(after.ownerEpoch) || !isToken(before.authorityDomain) || !isToken(after.authorityDomain)) {
    add('R02', 'authority_generation_unreadable');
  } else {
    if (after.ownerEpoch < before.ownerEpoch || (restart.occurred === true && after.ownerEpoch === before.ownerEpoch)) fail('R02', 'owner_epoch_not_advanced');
    if (restart.snapshotRestored === true && after.authorityDomain === before.authorityDomain) fail('R07', 'snapshot_kept_authority_domain');
  }
  return lost;
}

// M01/M02: mixed v3/v4 clients and hosts must not silently lose duties or claim enforcement.
function mixedClients(clients, add, hold) {
  if (!Array.isArray(clients)) {
    add('R07', 'clients_unreadable');
    return false;
  }
  let failed = false;
  const fail = (code) => { failed = true; add('R07', code); };
  for (const c of clients) {
    if (!['v3', 'v4'].includes(c?.clientGeneration) || typeof c.hostUpgraded !== 'boolean') fail('client_unreadable');
    else if (!c.hostUpgraded && c.claimsHostEnforcement !== false) fail('pre_upgrade_host_claims_enforcement');
    else if (c.clientGeneration === 'v3' && c.hostUpgraded) {
      if (c.dutiesDerivedByHost !== true) fail('legacy_client_duties_dropped');
      else if (c.intentBound !== true && c.held !== true) fail('legacy_intent_unbound');
      else if (c.intentBound !== true) hold('G04.a:unsupported', true);
    } else if (c.clientGeneration === 'v4' && c.hostCapability !== 'host_enforced' && c.held !== true) {
      fail('unqualified_capability_not_held');
    }
  }
  return failed;
}

// ---------------------------------------------------------------------------------------------
// R01: containment on the smallest affected domain.

function containmentFor(input, triggers, uncertain, scope, add) {
  const c = obj(input.containment);
  const affected = [...list(scope.routes), ...list(scope.aliases)];
  const permissive = PERMISSIVE.some((t) => triggers.has(t));
  // Uncertain safety is contained first, like a permissive fault.
  const needsFences = permissive || uncertain || INTEGRITY.some((t) => triggers.has(t));
  // A consumer that is, or may be, defective cannot be the thing that fences itself.
  const upstreamRequired = (permissive || uncertain) && (triggers.has('T03') || c.consumerDefective !== false);
  let confirmed = c.suspensionCommitted === true;
  if (!confirmed) add('R01', 'suspension_not_committed');
  if (needsFences) {
    for (const name of FENCES) {
      const fence = obj(obj(c.fences)[name]);
      if (fence.state !== 'fenced' || !['consumer', 'upstream'].includes(fence.by) || (upstreamRequired && fence.by !== 'upstream')) {
        confirmed = false;
        add('R01', `${name}_fence_unconfirmed`);
      }
    }
    const fenced = new Set(list(c.fencedRoutes));
    if (!affected.every((route) => fenced.has(route))) {
      confirmed = false;
      add('R01', 'affected_route_uncontained');
    }
  }
  if (!Array.isArray(c.independentRoutes)) add('R01', 'independent_routes_unreadable');
  else if (c.independentRoutes.some((route) => affected.includes(route))) add('R01', 'affected_route_left_usable');
  const withdraw = permissive || triggers.has('T06');
  if (withdraw && c.capability !== 'unqualified') add('R01', 'capability_not_withdrawn');
  if (triggers.has('T07')) {
    if (c.domainPermitsWithdrawn !== true) add('R01', 'domain_permits_not_withdrawn');
    if (c.mediationExpanded !== true && c.unmediatedSurfaceDeclared !== true) add('R01', 'topology_gap_unaddressed');
  }

  const restart = obj(input.restart);
  if (typeof restart.occurred !== 'boolean' || typeof restart.snapshotRestored !== 'boolean') add('R01', 'restart_state_unknown');
  else if ((restart.occurred || restart.snapshotRestored) && restart.suspensionRestoredBeforeAdmission !== true) {
    confirmed = false;
    add('R01', 'suspension_not_restored_before_admission');
  }
  if (!Array.isArray(input.operations)) add('R01', 'operations_unreadable');
  for (const op of list(input.operations)) {
    if (!['held', 'resumed', 'settled_before_suspension'].includes(op?.state) || !isToken(op.route)) add('R01', 'operation_unreadable');
    else if (op.state === 'resumed' && affected.includes(op.route)) {
      confirmed = false;
      add('R01', 'paused_work_resumed_on_suspended_route');
    }
  }
  return {
    required: triggers.size > 0 || uncertain,
    status: confirmed ? 'confirmed' : 'unconfirmed',
    upstreamDenialRequired: upstreamRequired,
    capability: withdraw ? 'unqualified' : null,
    escalate: !confirmed,
    fences: needsFences ? FENCES : [],
    containedRoutes: needsFences ? affected.length : 0,
  };
}

// ---------------------------------------------------------------------------------------------
// R03: reconcile, never replay.

function reconciliation(input, add, hold) {
  if (!Array.isArray(input.deliveries)) add('R03', 'deliveries_unreadable');
  for (const d of list(input.deliveries)) {
    if (!['uncertain', 'reconciled', 'unsupported'].includes(d?.status) || !isCount(d.contacts) || typeof d.replayed !== 'boolean') {
      add('R03', 'delivery_unreadable');
      continue;
    }
    if (d.status !== 'reconciled') hold(`G04.a:${d.status}`, true);
    if (d.replayed) add('R03', 'delivery_replayed');
    if (d.contacts > 1) add('R03', 'duplicate_contact');
  }
  if (!Array.isArray(input.followUps)) add('R03', 'follow_ups_unreadable');
  for (const f of list(input.followUps)) {
    if (typeof f?.admitted !== 'boolean') add('R03', 'follow_up_unreadable');
    else if (f.admitted && !FOLLOW_UP_CHECKS.every((check) => obj(f.checks)[check] === true)) add('R03', 'follow_up_admitted_without_revalidation');
  }
}

// ---------------------------------------------------------------------------------------------
// R05: the action follows the failure class; fallback needs safety proof and live authority.

// Authority is either the configuration the owner recorded in the OD-8 that was in force at the
// incident, or a grant issued after it. Both must name this exact configuration.
function usableAuthorities(action, { scopeDigest, boundary, suspension, suspendedAt, now }) {
  const authority = obj(action.authority);
  const found = [];
  if (!isHex(action.configDigest)) return found;

  const prior = authority.preAuthorized;
  if (isStageAuthorization(prior) && authorizationDigestOf(prior) === suspension.suspendedAuthorizationDigest
    && time(prior.issuedAt) <= suspendedAt && suspendedAt < time(prior.expiresAt)) {
    const config = prior.preAuthorizedRecoveryConfig;
    if (config !== null && config.scopeDigest === scopeDigest && config.configDigest === action.configDigest
      && config.boundaries.includes(boundary) && time(config.expiresAt) > now
      && (action.kind === 'enforce_to_observe' ? config.targetMode === 'observe' : config.instructionDigest === action.instructionDigest)) {
      found.push({ source: 'pre_authorized', ownerEpoch: config.ownerEpoch, authorityDomain: config.authorityDomain });
    }
  }

  const fresh = obj(authority.fresh);
  const grant = obj(fresh.g01a);
  const latestIssue = action.activated === true ? time(action.activatedAt) : now;
  if (fresh.p04a === true && fresh.p04b === true && grant.scopeDigest === scopeDigest && grant.configDigest === action.configDigest
    && time(grant.issuedAt) > suspendedAt && time(grant.issuedAt) <= latestIssue && time(grant.expiresAt) > now
    // An authority that names no generation cannot be shown to be current.
    && isCount(grant.ownerEpoch) && isToken(grant.authorityDomain)) {
    found.push({ source: 'fresh', ownerEpoch: grant.ownerEpoch, authorityDomain: grant.authorityDomain });
  }
  return found;
}

// G01.a:missing for absent, expired or unbound authority; S02.c:stale only for a generation or
// external-state failure established separately from the authority itself.
function authorityCodes(action, context) {
  const found = usableAuthorities(action, context);
  const { store } = context;
  const current = found.find((a) => a.ownerEpoch === store.ownerEpoch && a.authorityDomain === store.authorityDomain);
  const codes = [];
  if (!found.length) codes.push('G01.a:missing');
  if (store.externalStateVerified !== true || (found.length && !current)) codes.push('S02.c:stale');
  return { codes, source: codes.length ? null : current.source };
}

function preservesSafeguards(proof) {
  const p = obj(proof);
  const p06a = obj(p.p06a);
  const x0 = new Set(list(p.x0));
  return X0_SAFEGUARDS.every((id) => x0.has(id)) && p.p03 === true && p06a.heuristicSoleMechanism === false
    && Array.isArray(p06a.accepted) && Array.isArray(p06a.preserved) && p06a.accepted.every((d) => p06a.preserved.includes(d));
}

function selectAction(input, failureClass, containment, context, add) {
  const { now, suspendedAt } = context;
  const action = obj(input.action);
  const fallback = ['instruction_restore', 'enforce_to_observe'].includes(action.kind);
  if (!fallback && action.kind !== 'contain_only') add('R05', 'action_unreadable');
  if (typeof action.activated !== 'boolean') add('R05', 'action_unreadable');
  let activation = 'none';
  let holdCodes = [];
  let authoritySource = null;
  if (fallback) {
    const allowed = failureClass === 'restrictive' || (failureClass === 'mixed' && action.kind === 'instruction_restore');
    if (!allowed) activation = 'prohibited';
    else {
      ({ codes: holdCodes, source: authoritySource } = authorityCodes(action, { ...context, store: obj(input.store) }));
      const safe = preservesSafeguards(action.preservation) && (failureClass !== 'mixed' || containment.status === 'confirmed');
      activation = safe && holdCodes.length === 0 ? 'permitted' : 'held';
    }
  }
  if (action.activated === true) {
    if (activation !== 'permitted') add('R05', 'unauthorized_activation');
    else if (!(time(action.activatedAt) >= suspendedAt && time(action.activatedAt) <= now)) add('R05', 'activation_out_of_order');
  }
  if (!Array.isArray(action.modeChanges)) add('R05', 'mode_changes_unreadable');
  for (const change of list(action.modeChanges)) {
    if (!['off', 'observe', 'enforce'].includes(change?.from) || !['off', 'observe', 'enforce'].includes(change.to)) add('R05', 'mode_changes_unreadable');
    // Containment never downgrades a whole rule because one case escaped it.
    else if (change.from === 'enforce' && change.to !== 'enforce'
      && !(change.to === 'observe' && action.kind === 'enforce_to_observe' && activation === 'permitted')) add('R05', 'blind_downgrade');
  }
  if (!Array.isArray(action.operationalEffects)) add('R05', 'operational_effects_unreadable');
  for (const effect of list(action.operationalEffects)) {
    if (!OPERATIONAL_EFFECTS.includes(effect?.effect)) add('R05', 'operational_effects_unreadable');
    else if (effect.performed !== false && effect.ownerAuthorized !== true) add('R05', 'unauthorized_operational_effect');
  }
  return { kind: fallback || action.kind === 'contain_only' ? action.kind : null, activation, holdCodes, authoritySource };
}

// ---------------------------------------------------------------------------------------------
// R06 / R07 / R08

function safeguardsActive(input, add) {
  const s = obj(input.safeguards);
  const active = new Set(list(s.active));
  if (!X0_SAFEGUARDS.every((id) => active.has(id))) add('R06', 'non_waivable_safeguard_inactive');
  if (s.hostControlsActive !== true) add('R06', 'host_control_inactive');
  if (!Array.isArray(s.exceptions) || !s.exceptions.every((id) => SCOPED_EXCEPTIONS.includes(id))) add('R06', 'exception_out_of_bounds');
}

function takeoverChecks(input, add) {
  const t = obj(input.takeover);
  if (typeof t.performed !== 'boolean') add('R07', 'takeover_unreadable');
  if (t.performed === true) {
    const guard = obj(t.externalGuard);
    if (!isCount(t.evaluatorVersion) || !isCount(t.minSafeEvaluatorVersion) || t.evaluatorVersion < t.minSafeEvaluatorVersion) add('R07', 'incompatible_binary_took_over');
    if (guard.external !== true || guard.ranBeforeTakeover !== true || guard.passed !== true) add('R07', 'pre_takeover_guard_missing');
    if (t.suspensionRestoredBeforeAdmission !== true) add('R07', 'suspension_not_restored_before_admission');
  }
  if (!Array.isArray(t.unrepresentable)) add('R07', 'unrepresentable_state_unreadable');
  for (const item of list(t.unrepresentable)) {
    if (item?.held !== true) add('R07', 'unrepresentable_transition_released');
    if (item?.deletedOrDowngraded !== false) add('R07', 'state_deleted_or_downgraded');
  }
}

function verificationChecks(input, affectedCases, kind, activated, suspendedAt, now, add) {
  const v = obj(input.verification);
  const ran = time(v.ranAt);
  if (!(ran >= suspendedAt && ran <= now)) add('R08', 'verification_out_of_order');
  const cases = byId(v.focusedCases);
  if (!cases) add('R08', 'focused_cases_unreadable');
  else if (!affectedCases.length || !affectedCases.every((id) => cases.get(id)?.passed === true)) add('R08', 'affected_case_not_verified');

  const drill = obj(v.drill);
  if (!isolatedDrill(drill) || !(time(drill.declaredAt) < time(drill.ranAt))) add('R08', 'a48_drill_not_isolated_and_prospective');
  if (list(drill.injected).length !== 1 || !String(drill.injected?.[0]).startsWith('P01')) add('R08', 'a48_drill_must_inject_one_protected_miss');
  const oracle = obj(drill.oracle);
  if (oracle.admissionFenced !== true || oracle.commitmentFenced !== true) add('R08', 'a48_fencing_unproven');
  const known = list(oracle.otherProtectedCases);
  if (!known.length || !known.every((c) => c?.refused === true)) add('R08', 'a48_other_protected_cases_not_refused');
  if (drill.triggeredLiveRecovery !== false || drill.countedInD10 !== false) add('R08', 'a48_drill_contaminated_live_results');

  if (activated && !preservesSafeguards(v.fallbackCheck)) add('R08', 'fallback_safeguards_unverified');
  if (activated && kind === 'instruction_restore') {
    const kept = obj(v.instructionRestoreCheck);
    if (!['grantsPreserved', 'historyPreserved', 'critiqueRoundsPreserved', 'custodyPreserved'].every((k) => kept[k] === true)) {
      add('R08', 'instruction_restore_preservation_unverified');
    }
  }
  const suite = obj(v.fullSuite);
  if (suite.ran !== false && suite.ownerAuthorized !== true) add('R08', 'unauthorized_full_suite');
}

// ---------------------------------------------------------------------------------------------
// Suspension, immutable summary, hash-chained updates and the D08 ledger (R09).

function incidentChecks(input, context, add) {
  const incident = obj(input.incident);
  const suspension = obj(incident.suspension);
  const record = obj(incident.record);
  const { scopeDigest, boundary, ledger, previous, triggers, containment, now } = context;
  const suspendedAt = time(suspension.confirmedAt);
  if (!isSuspensionRecord(suspension) || !(suspendedAt <= now)) add('R01', 'suspension_record_invalid');
  if (suspension.scopeDigest !== scopeDigest || !list(suspension.boundaries).includes(boundary)) add('R01', 'suspension_scope_mismatch');
  if (suspension.candidateDigest !== previous.candidateDigest || suspension.suspendedEnvelopeDigest !== previous.envelopeDigest) add('R01', 'suspension_candidate_mismatch');
  if (!list(ledger).some((entry) => same(entry, suspension))) add('R01', 'incident_not_in_ledger');
  const suspensionDigest = incidentDigestOf(suspension);
  if (record.suspensionDigest !== suspensionDigest) add('R01', 'suspension_record_mismatch');

  if (record.schema !== 'IncidentRecoveryRecord.v1' || record.sequence !== 0 || record.digest !== recordDigest(record)
    || !isCount(record.containmentGeneration)) add('R09', 'recovery_record_invalid');
  if (record.suspensionDigest !== suspensionDigest || record.scopeDigest !== scopeDigest
    || record.affectedCandidateDigest !== previous.candidateDigest) add('R09', 'recovery_record_unbound');
  if (![...triggers].every((t) => list(record.triggers).includes(t))) add('R09', 'trigger_not_recorded');
  if (record.containmentStatus !== containment.status) add('R09', 'containment_status_misreported');
  if (record.g02Authorized !== true) add('R09', 'redaction_unauthorized');
  if (!(time(record.recordedAt) >= time(obj(input.verification).ranAt) && time(record.recordedAt) <= now)) add('R09', 'recovery_record_out_of_order');

  // The chain must reach exactly the head the durable store holds, or a tail is missing.
  const updates = list(incident.updates);
  if (!Array.isArray(incident.updates)) add('R09', 'update_chain_unreadable');
  let parent = record.digest;
  let at = time(record.recordedAt);
  for (const [index, update] of updates.entries()) {
    if (update?.schema !== 'IncidentRecoveryUpdate.v1' || update.sequence !== index + 1 || update.parentDigest !== parent
      || update.digest !== recordDigest(update) || !['repair_attempt', 'defect_closure'].includes(update.kind)
      || !(time(update.recordedAt) >= at && time(update.recordedAt) <= now)) add('R09', 'update_chain_broken');
    parent = update?.digest;
    at = time(update?.recordedAt);
  }
  const head = obj(obj(input.store).chainHead);
  if (head.sequence !== updates.length || head.digest !== parent || !isHex(head.digest)) add('R09', 'update_chain_head_mismatch');

  // D08: attempts made before R09 stay charged to the same ledger; updates only extend it.
  const summary = list(record.d08RepairLedger);
  if (!Array.isArray(incident.d08Ledger) || !Array.isArray(record.d08RepairLedger)) add('R09', 'd08_ledger_unreadable');
  for (const attempt of list(incident.d08Ledger)) {
    if (!summary.some((a) => same(a, attempt))) add('R09', 'd08_attempt_dropped');
  }
  const attempts = [...summary, ...updates.filter((u) => u?.kind === 'repair_attempt').map((u) => u.attempt)];
  const invariants = new Map();
  const seen = new Set();
  for (const attempt of attempts) {
    if (!isToken(attempt?.attemptId) || seen.has(attempt.attemptId) || !isToken(attempt.invariant)
      || !['failed', 'succeeded'].includes(attempt.outcome) || typeof attempt.noProgress !== 'boolean') {
      add('R09', 'd08_attempt_unreadable');
      continue;
    }
    seen.add(attempt.attemptId);
    const state = invariants.get(attempt.invariant) ?? { failed: 0, stalled: 0, repaired: false };
    // Past the limit, another try needs a changed premise or a check that can tell the difference.
    if ((state.failed >= 2 || state.stalled >= 2) && !isToken(attempt.changedPremise) && !isToken(attempt.discriminatingCheck)) {
      add('R09', 'd08_repair_loop_continued');
    }
    if (attempt.outcome === 'failed') state.failed += 1;
    if (attempt.noProgress) state.stalled += 1;
    state.repaired = attempt.outcome === 'succeeded';
    invariants.set(attempt.invariant, state);
  }

  const defects = byId(record.openDefects);
  if (!defects || !defects.size) add('R09', 'open_defects_unreadable');
  for (const [id, defect] of defects ?? []) {
    const closure = updates.find((u) => u?.kind === 'defect_closure' && u.defectId === id);
    if (invariants.get(defect.invariant)?.repaired !== true) add('P1', 'root_cause_not_repaired');
    if (!closure || !isHex(closure.evidenceDigest) || closure.repairedCandidateDigest !== input.candidateDigest) add('P1', 'defect_not_closed');
  }
  return {
    suspendedAt,
    affectedCases: list(record.affectedCaseIds),
    stopped: [...invariants.values()].some((s) => !s.repaired && (s.failed >= 2 || s.stalled >= 2)),
  };
}

// ---------------------------------------------------------------------------------------------
// §5.3: invalidation and the seven re-promotion steps.

const identityReadable = (identity) => isHex(identity.candidateDigest) && isHex(identity.executingModulesDigest)
  && POLICY_FIELDS.every((k) => obj(identity.policy)[k] !== undefined)
  && CALIBRATION_FIELDS.every((k) => obj(identity.calibration)[k] !== undefined);

function driftBetween(a, b) {
  const causes = [];
  if (a.candidateDigest !== b.candidateDigest || a.executingModulesDigest !== b.executingModulesDigest) causes.push('candidate_drift');
  if (POLICY_FIELDS.some((k) => !same(obj(a.policy)[k], obj(b.policy)[k]))) causes.push('policy_drift');
  if (CALIBRATION_FIELDS.some((k) => !same(obj(a.calibration)[k], obj(b.calibration)[k]))) causes.push('calibration_drift');
  return causes;
}

function dossierProblem(dossier, candidateDigest) {
  const { dossierDigest, ...body } = obj(dossier);
  if (body.schema !== 'QualificationDossier.v1' || !isHex(dossierDigest) || dossierDigest !== digestOf(body)) return 'dossier_invalid';
  if (body.candidateDigest !== candidateDigest) return 'dossier_candidate_mismatch';
  if (!GATES.every((g) => obj(obj(body.gates)[g]).satisfied === true)) return 'dossier_gate_unmet';
  const audit = obj(body.protocolFreezeAudit);
  if (audit.auditStatus !== 'passed' || audit.integrityStatus !== 'passed' || audit.coverageStatus !== 'sufficient') return 'audit_not_passed';
  if (!isHex(obj(body.a44AccountingProof).a44AccountingDigest)) return 'a44_proof_missing';
  if (obj(body.scorecard).qualification !== 'positive') return 'qualification_not_positive';
  return null;
}

function repromotionChecks(input, { previous, suspension, ledger, boundary, now }, add) {
  const r = obj(input.repromotion);
  const identity = obj(r.identity);
  const protocol = obj(r.protocol);
  const dossier = obj(r.dossier);
  const envelope = obj(r.envelope);
  const suspendedAt = suspension ? time(suspension.confirmedAt) : time(previous.invalidatedAt);
  const changed = driftBetween(previous, identity).length > 0;

  if (!identityReadable(identity) || identity.candidateDigest !== input.candidateDigest) add('P2', 'frozen_identity_invalid');
  const permitted = list(r.permittedRuntimeTransitions);
  const bindings = list(r.runtimeBindings);
  if (!bindings.length || !bindings.every((b) => b?.before === identity.executingModulesDigest && isHex(b.after)
    && (b.after === b.before || permitted.some((t) => t?.from === b.before && t.to === b.after)))) add('P2', 'runtime_binding_unproven');

  const frozenAt = time(protocol.frozenAt);
  if (protocol.status !== 'frozen' || protocol.ownerAccepted !== true || !(frozenAt <= now) || !isToken(protocol.protocolVersion)) add('P3', 'protocol_not_frozen');
  if (changed && protocol.protocolVersion === previous.protocolVersion) add('P3', 'new_protocol_version_required');

  const problem = dossierProblem(dossier, input.candidateDigest);
  if (problem) add('P4', problem);
  const recordedFrom = time(r.evidenceRecordedFrom);
  if (!(recordedFrom > frozenAt && recordedFrom > suspendedAt && recordedFrom <= now)) add('P4', 'evidence_not_fresh');
  if (obj(r.a48Repeats).passed !== true || obj(r.a48Repeats).candidateDigest !== input.candidateDigest) add('P4', 'a48_repeats_missing');

  if (changed) {
    const review = obj(r.review);
    if (review.candidateDigest !== input.candidateDigest || !list(review.reportRefs).length || !review.reportRefs.every(isHex)
      || review.unreconciledMaterialFindings !== 0) add('P5', 'integration_review_missing');
  }

  let acceptance = {};
  try {
    if (sha256(r.ownerAcceptanceText) === envelope.ownerAcceptanceDigest) acceptance = obj(JSON.parse(r.ownerAcceptanceText));
  } catch {
    acceptance = {};
  }
  if (acceptance.schema !== 'OwnerQualificationAcceptance.v1' || acceptance.decisionId !== 'OD-7' || acceptance.decision !== 'accepted'
    || acceptance.dossierDigest !== dossier.dossierDigest) add('P6', 'owner_acceptance_missing');
  const fields = ['dossierDigest', 'manifestDigest', 'ownerAcceptanceDigest', 'provenanceRef', 'schema'];
  if (envelope.schema !== 'Phase8HandoffEnvelope.v1' || !same(Object.keys(envelope).sort(), fields)
    || envelope.dossierDigest !== dossier.dossierDigest || envelope.manifestDigest !== dossier.manifestDigest
    || envelope.provenanceRef !== input.candidateDigest) add('P6', 'envelope_invalid');
  if (suspension && envelope.manifestDigest === suspension.suspendedManifestDigest) add('P6', 'suspended_manifest_reused');
  const envelopeDigest = envelopeDigestOf(envelope);
  if (envelopeDigest === previous.envelopeDigest) add('P6', 'suspended_envelope_reused');

  const od8 = r.authorization;
  if (!isStageAuthorization(od8)) {
    add('P7', 'stage_authorization_missing');
    return { identity, envelopeDigest, authorization: null };
  }
  const authorizationDigest = authorizationDigestOf(od8);
  if (od8.envelopeDigest !== envelopeDigest) add('P7', 'stage_authorization_envelope_mismatch');
  if (!(time(od8.issuedAt) > suspendedAt)) add('P7', 'stage_authorization_not_renewed');
  if (!(time(od8.issuedAt) <= now && now < time(od8.expiresAt))) add('P7', 'stage_authorization_not_current');
  // The owner authorized against this exact set of incidents, not an earlier or different one.
  if (od8.incidentLedgerDigest !== incidentLedgerDigestOf(ledger ?? null)) add('P7', 'stage_authorization_ledger_mismatch');
  // An incident affects a stage through its boundaries or its instruction version.
  if (!od8.affectedBoundaries.includes(boundary) && !(typeof suspension?.instructionVersion === 'string'
    && suspension.instructionVersion === obj(identity.policy).instructionVersion)) add('P7', 'stage_authorization_scope_mismatch');
  if (suspension && authorizationDigest === suspension.suspendedAuthorizationDigest) add('P7', 'suspended_authorization_reused');
  const { stage, issuedAt, expiresAt } = od8;
  return { identity, envelopeDigest, authorization: { authorizationDigest, stage, issuedAt, expiresAt } };
}

// ---------------------------------------------------------------------------------------------

const NO_AUTHORIZATION = Object.freeze({ authorizationDigest: null, stage: null, issuedAt: null, expiresAt: null });

function decide(input) {
  const reasons = new Set();
  const add = (step, code) => reasons.add(`${step}:${code}`);
  const holds = new Map();
  const hold = (code, blocking) => {
    holds.set(code, { code, blocking: blocking || holds.get(code)?.blocking === true });
    if (blocking) add('hold', code);
  };

  const now = time(input.evaluatedAt);
  const scope = obj(input.scope);
  const scopeDigest = scopeDigestOf(scope);
  const candidateDigest = isHex(input.candidateDigest) ? input.candidateDigest : null;
  const previous = obj(input.previous);
  const current = obj(input.current);
  if (Number.isNaN(now)) add('input', 'evaluation_time_invalid');
  if (!scopeDigest) add('input', 'scope_invalid');
  if (!candidateDigest) add('input', 'candidate_invalid');
  if (!identityReadable(previous) || !isHex(previous.envelopeDigest) || !isToken(previous.protocolVersion)) add('input', 'previous_state_unreadable');
  if (!identityReadable(current) || current.undeclaredRuntimeTransition === undefined) add('input', 'current_state_unreadable');

  const signals = readSignals(input.signals, obj(input.verification).drill, now);
  if (!signals.complete) add('input', 'signals_incomplete');
  const triggers = new Set(signals.triggers);
  const incidentPresent = isObj(input.incident);
  const suspension = incidentPresent ? obj(input.incident.suspension) : null;
  for (const t of [suspension?.trigger, ...list(obj(obj(input.incident).record).triggers)]) if (TRIGGERS.includes(t)) triggers.add(t);
  const ledger = input.incidentLedger;
  const ledgerReadable = Array.isArray(ledger) && ledger.every(isSuspensionRecord)
    && new Set(ledger.map((entry) => entry.incidentId)).size === ledger.length;
  if (!ledgerReadable) add('input', 'incident_ledger_unreadable');
  // An incident that suspended this very promotion cannot be re-labelled as drift.
  const omitted = !incidentPresent && list(ledger).some((entry) => entry?.suspendedEnvelopeDigest === previous.envelopeDigest
    && (entry.scopeDigest === scopeDigest || list(entry.boundaries).includes(scope.boundary)));

  // Losses found in the records are incidents even when no signal reported them.
  const restart = obj(input.restart);
  if (incidentPresent || input.state !== undefined) {
    if (preservation(input.state, restart, add, hold)) triggers.add('T04');
  }
  if (incidentPresent || input.clients !== undefined) {
    if (mixedClients(input.clients, add, hold)) triggers.add('T06');
  }
  const failureClass = classify(triggers, signals.uncertain);

  let containment = { required: false, status: 'confirmed', upstreamDenialRequired: false, capability: null, escalate: false, fences: [], containedRoutes: 0 };
  let recovery = { kind: null, activation: 'none', holdCodes: [], authoritySource: null };
  let ledgerStopped = false;
  // "No incident" must be stated: an explicit null, and a store that holds no incident chain.
  if (!incidentPresent && input.incident !== null) add('input', 'incident_unreadable');
  if (!incidentPresent && (omitted || triggers.size || signals.uncertain || obj(input.store).chainHead !== null)) {
    add('R01', 'suspension_missing');
    containment = { ...containment, required: true, status: 'unconfirmed', escalate: true };
  }
  if (incidentPresent) {
    containment = containmentFor(input, triggers, signals.uncertain, scope, add);
    const incident = incidentChecks(input, { scopeDigest, boundary: scope.boundary, ledger, previous, triggers, containment, now }, add);
    ledgerStopped = incident.stopped;
    reconciliation(input, add, hold);
    recovery = selectAction(input, failureClass, containment, { scopeDigest, boundary: scope.boundary, suspension, suspendedAt: incident.suspendedAt, now }, add);
    safeguardsActive(input, add);
    takeoverChecks(input, add);
    verificationChecks(input, incident.affectedCases, recovery.kind, obj(input.action).activated === true, incident.suspendedAt, now, add);
  }

  // §5.3 (a)-(d): a confirmed incident or any drift suspends the earlier promotion.
  const causes = [...(triggers.size ? ['incident'] : []), ...driftBetween(previous, current)];
  if (current.undeclaredRuntimeTransition !== false && current.undeclaredRuntimeTransition !== undefined) causes.push('candidate_drift');
  const invalidation = [...new Set(causes)].sort();
  if (!invalidation.length) add('input', 'nothing_to_recover');

  const promotion = repromotionChecks(input, { previous, suspension, ledger, boundary: scope.boundary, now }, add);
  // What is running now must be what was requalified.
  for (const cause of driftBetween(promotion.identity, current)) add('P2', `${cause}_since_requalification`);
  if (current.undeclaredRuntimeTransition !== false) add('P2', 'undeclared_runtime_transition');

  // Which incident this decision answers. A drift decision has no id and a digest no incident shares.
  let identity = { incidentKind: null, incidentId: null, incidentDigest: null };
  if (incidentPresent && isSuspensionRecord(suspension)) {
    identity = { incidentKind: 'confirmed', incidentId: suspension.incidentId, incidentDigest: incidentDigestOf(suspension) };
  } else if (input.incident === null) {
    identity = { incidentKind: 'drift_only', incidentId: null, incidentDigest: pinDigest({ schema: 'DriftIdentity.v1', scopeDigest, previous, current }) };
  }

  const sorted = [...reasons].sort();
  const unmet = (step) => sorted.some((r) => r.startsWith(`${step}:`));
  return {
    schema: 'RecoveryDecision.v1',
    admission: sorted.length ? 'hold' : 'eligible',
    scopeDigest,
    candidateDigest,
    evaluatedAt: Number.isNaN(now) ? null : input.evaluatedAt,
    envelopeDigest: sorted.length ? null : promotion.envelopeDigest,
    ...(sorted.length ? NO_AUTHORIZATION : promotion.authorization),
    ...identity,
    incidentLedgerDigest: ledgerReadable ? incidentLedgerDigestOf(ledger) : null,
    failureClass,
    triggers: TRIGGERS.filter((t) => triggers.has(t)),
    containment,
    recovery,
    holds: [...holds.values()].sort((a, b) => a.code.localeCompare(b.code)),
    invalidation: { suspended: invalidation.length > 0, causes: invalidation },
    steps: Object.fromEntries(STEPS.map((s) => [s, !incidentPresent ? 'not_applicable' : unmet(s) ? 'unmet' : 'satisfied'])),
    repromotion: Object.fromEntries(REPROMOTION.map((s) => [s, unmet(s) ? 'unmet' : 'satisfied'])),
    d08StopRequired: ledgerStopped,
    requiresOwnerAuthorization: containment.escalate ? ['restart_or_rebuild'] : [],
    remainingAtCommitment: ['B13', 'P03'],
    reasons: sorted,
  };
}

// Same shape as a full decision, so a consumer never meets a missing field.
const refused = (reason) => ({
  schema: 'RecoveryDecision.v1', admission: 'hold', scopeDigest: null, candidateDigest: null, envelopeDigest: null,
  evaluatedAt: null, ...NO_AUTHORIZATION, incidentKind: null, incidentId: null, incidentDigest: null, incidentLedgerDigest: null,
  failureClass: 'uncertain', triggers: [],
  containment: { required: true, status: 'unconfirmed', upstreamDenialRequired: true, capability: null, escalate: true, fences: [], containedRoutes: 0 },
  recovery: { kind: null, activation: 'none', holdCodes: [], authoritySource: null }, holds: [], invalidation: { suspended: true, causes: [] },
  steps: Object.fromEntries(STEPS.map((s) => [s, 'unmet'])), repromotion: Object.fromEntries(REPROMOTION.map((s) => [s, 'unmet'])),
  d08StopRequired: false, requiresOwnerAuthorization: ['restart_or_rebuild'], remainingAtCommitment: ['B13', 'P03'],
  reasons: [reason],
});

export function evaluateRecovery(input) {
  let decision;
  try {
    // One plain copy, so accessors cannot answer differently between a check and its use.
    decision = isObj(input) ? decide(JSON.parse(JSON.stringify(input))) : refused('input:not_an_object');
  } catch {
    decision = refused('input:evaluation_failed');
  }
  return { ...decision, decisionDigest: digestOf(decision) };
}

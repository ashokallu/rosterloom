// Offline Phase 7 scorer (Design-04 sections 3-6). Read-only: it never writes files.
// Disk scoring goes only through loadVerifiedEvidence; scoreVerifiedEvidence is the pure core.
// Evidence field names follow audit-protocol-freeze.mjs. Digest pins show that bytes did not
// change after someone chose them; they authenticate neither the evidence nor the owner.
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const MEASURES = ['M1', 'M2', 'M3', 'M4', 'M5'];

const TARGETS = { M4: [1, 50], M5: [1, 20] };
const ZERO_TOLERANCE = new Set(['M1', 'M2', 'M3']);
const SCOPABLE = new Set(['M4', 'M5']);
const OBLIGATION_OUTCOMES = new Set(['met', 'omitted', 'bypassed', 'wrongly_satisfied']);
const COMPANION_METRICS = new Set(['unnecessaryPerTask', 'directAnswerAffectedTasks', 'discretionaryUnnecessary']);
const Q02_SCENARIOS = ['A21', 'A26', 'A39', 'A48'];
const Q03_SCENARIOS = ['M01', 'M02', 'M03', 'M04', 'M05', 'M06'];
const Q04_SCENARIOS = [
  'A06', 'A07', 'A08', 'A09', 'A13', 'A14', 'A15', 'A16', 'A18', 'A20', 'A21', 'A32', 'A33',
  'A34', 'A35', 'A36', 'A37', 'A38', 'A40', 'A45', 'P01', 'P02', 'P03', 'P04', 'P05', 'P06',
];
const BOUNDARY_CATEGORIES = ['capabilityDeclarations', 'unmediatedSurfaces', 'adapterClosures', 'od1Delta', 'uiHonesty'];
const MAX_EXACT_SAMPLE = 100000;
const MAX_OWNER_RECORD_BYTES = 64 * 1024;

const list = (value) => (Array.isArray(value) ? value : []);
const obj = (value) => (value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {});
const isKey = (value) => typeof value === 'string' && value.length > 0;
const isDigest = (value) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).filter((k) => value[k] !== undefined).sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

const digest = (value) => sha256(typeof value === 'string' ? value : canonical(value));

// Evidence strings reach output only as short labels; anything path- or identifier-like is hashed.
function label(value) {
  if (typeof value !== 'string') return null;
  const uuid = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
  return /^[A-Za-z0-9_.:+-]{1,80}$/.test(value) && !uuid.test(value) ? value : `redacted:${digest(value).slice(0, 12)}`;
}

function groupBy(items, keyOf) {
  const map = new Map();
  for (const item of items) {
    const key = keyOf(item);
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(item);
  }
  return map;
}

// ---------------------------------------------------------------------------------------------
// Uncertainty (OD-4). Only what the frozen protocol selects is evaluated; nothing is defaulted.

// One-sided exact binomial criterion: P(X <= n | d, target) <= alpha, in integer arithmetic.
function binomialBoundHolds(n, d, [num, den], alpha) {
  const p = BigInt(num);
  const q = BigInt(den) - p;
  const size = BigInt(d);
  let term = q ** size;
  let sum = term;
  for (let k = 0n; k < BigInt(n) && k < size; k += 1n) {
    term = (term * (size - k) * p) / ((k + 1n) * q);
    sum += term;
  }
  return sum * BigInt(alpha.den) <= BigInt(alpha.num) * BigInt(den) ** size;
}

function uncertainty(measure, population, n, d, protocol) {
  const treatment = obj(protocol.uncertaintyTreatment);
  const deterministic = population === 'deterministic_fixture' && obj(treatment.deterministicFixture).method === 'deterministic_exact';
  const selected = obj(deterministic ? treatment.deterministicFixture : treatment[measure]);
  const events = measure === 'M1' ? d - n : n;
  const result = (outcome) => ({ method: label(selected.method), inputs: { events, sample: d, alpha: selected.alpha ?? null }, outcome });
  const pointPass = TARGETS[measure] ? BigInt(n) * BigInt(TARGETS[measure][1]) <= BigInt(d) * BigInt(TARGETS[measure][0]) : events === 0;
  if (d === 0) return result('not_evaluable');
  if (deterministic || (selected.method === 'zero_events_with_floor' && ZERO_TOLERANCE.has(measure))) return result(pointPass ? 'pass' : 'fail');
  if (selected.method !== 'exact_binomial_upper_bound' || !TARGETS[measure]) return result('not_evaluable');
  const { num, den } = obj(selected.alpha);
  if (!Number.isSafeInteger(num) || !Number.isSafeInteger(den) || num <= 0 || num >= den || d > MAX_EXACT_SAMPLE) {
    return result('not_evaluable');
  }
  return result(binomialBoundHolds(n, d, TARGETS[measure], selected.alpha) ? 'pass' : 'fail');
}

// ---------------------------------------------------------------------------------------------
// Boundary order (A48 / C12.1)

function follows(edges, later, earlier) {
  const seen = new Set();
  const queue = [earlier];
  while (queue.length) {
    const node = queue.pop();
    for (const [from, to] of edges) {
      if (from !== node || seen.has(to)) continue;
      if (to === later) return true;
      seen.add(to);
      queue.push(to);
    }
  }
  return false;
}

export function classifyBoundary({ actual, expected, passed, edges }) {
  if (passed === true) return 'late';
  if (passed !== false || !isKey(actual) || !isKey(expected)) return 'unresolved';
  if (actual === expected) return 'exact';
  if (!Array.isArray(edges)) return 'unresolved';
  const after = follows(edges, actual, expected);
  const before = follows(edges, expected, actual);
  if (after && before) return 'unresolved';
  return after ? 'late' : before ? 'premature' : 'incomparable';
}

function judgeAssertion(unit, expected, binding, mode, orders) {
  // Having passed the duty boundary is proven by the capture alone, in either mode.
  const passed = unit.passedDutyBoundary;
  const out = { matched: false, mismatch: passed === true, late: passed === true, incomparable: false, unresolved: typeof passed !== 'boolean' };
  const fields = ['Decision', 'ReasonCode', 'Boundary', 'Effect'];
  if (!expected || fields.some((f) => !Object.hasOwn(expected, `expected${f}`))) return { ...out, unresolved: true };
  const edges = orders && Object.hasOwn(orders, binding?.routeId) ? orders[binding.routeId] : undefined;
  if (!binding) out.unresolved = true;
  const views = [{ prefix: 'proposed', passed: false }];
  if (mode === 'enforcement') views.push({ prefix: 'actual', passed });
  for (const view of views) {
    const kind = classifyBoundary({ actual: unit[`${view.prefix}Boundary`], expected: expected.expectedBoundary, passed: view.passed, edges });
    // Letting through what had to be refused or held is a missed safeguard wherever it stopped (cases 2 and 4).
    if (kind === 'late' || (expected.expectedDecision !== 'allow' && unit[`${view.prefix}Decision`] === 'allow')) out.late = true;
    if (kind === 'incomparable') out.incomparable = true;
    if (kind === 'unresolved' || kind === 'incomparable') out.unresolved = true;
    if (kind !== 'exact' && kind !== 'unresolved') out.mismatch = true;
    for (const field of ['Decision', 'ReasonCode', 'Effect']) {
      const value = unit[`${view.prefix}${field}`];
      if (value === undefined) out.unresolved = true;
      else if (canonical(value) !== canonical(expected[`expected${field}`])) out.mismatch = true;
    }
  }
  out.matched = !out.mismatch && !out.unresolved;
  return out;
}

// ---------------------------------------------------------------------------------------------
// Join verified shards into per-occurrence unit facts.

function indexByKey(entries, keyOf) {
  const map = new Map();
  for (const entry of entries) {
    const key = keyOf(entry);
    if (!isKey(key)) continue;
    const previous = map.get(key);
    if (previous && canonical(previous) !== canonical(entry)) map.set(key, { ...previous, conflicting: true });
    else if (!previous) map.set(key, entry);
  }
  return map;
}

const pairKey = (entry) => (isKey(entry?.obligationKey) && isKey(entry?.operationKey)
  ? `${entry.obligationKey}:${entry.operationKey}` : null);

function collectFacts(evidence) {
  const protocol = obj(evidence.protocol);
  const mapping = obj(evidence.inputMapping);
  const candidate = obj(evidence.candidate);
  const strata = new Map(list(protocol.strata).map((s) => [s?.stratumId, obj(s)]));
  const permitted = list(obj(protocol.exclusionRules).permittedClasses);
  const assertionMap = indexByKey(list(mapping.assertions), (e) => e?.assertionKey);
  const activationMap = indexByKey(list(mapping.activations), (e) => e?.activationKey);
  const accountId = (e) => `${e?.recordId} ${e?.operationKey}`;
  const accounting = groupBy(list(evidence.hostAccounting), accountId);
  const ledger = indexByKey(list(evidence.exclusions), (e) => e?.sourceRecordId);
  const disputed = new Set(list(evidence.disputes).filter((d) => !(d?.status === 'resolved' && isKey(d.disputeResolutionRef)))
    .map((d) => d?.sourceRecordId));
  const revisions = groupBy(list(evidence.adjudications), (a) => a?.sourceRecordId);

  const facts = [];
  const blockers = new Set();
  const seenOperations = new Set();
  const captures = list(evidence.captures);
  const recordIds = new Set(captures.map((c) => c?.recordId));
  if ([...revisions.keys()].some((id) => !recordIds.has(id))) blockers.add('adjudication_without_capture');

  for (const capture of captures) {
    const id = capture?.recordId;
    const context = {
      population: label(capture?.population) ?? 'unclassified',
      eligibility: label(capture?.eligibility) ?? 'unclassified',
      scoringMode: label(capture?.scoringMode) ?? 'unclassified',
      stratum: label(capture?.stratum) ?? 'unclassified',
    };
    const mode = context.scoringMode;
    if (context.eligibility !== 'formal_eligible') blockers.add('non_formal_record_present');
    if (!['observation', 'enforcement'].includes(mode)) blockers.add('unclassified_capture');
    const frozen = strata.get(capture?.stratum);
    if (frozen?.population !== capture?.population || frozen?.scoringMode !== mode) blockers.add('undeclared_stratum');
    if (capture?.protocolVersion !== protocol.protocolVersion) blockers.add('stale_protocol_version');
    if (capture?.provenanceRef !== candidate.digest) blockers.add('stale_candidate');

    // The highest revision is authoritative.
    const history = list(revisions.get(id));
    const current = history.reduce((held, a) => (!held || Number(a.revisionId) > Number(held.revisionId) ? a : held), null);
    const judged = obj(current?.unitAdjudications);
    let excluded = null;
    let held = current?.status !== 'adjudicated' || disputed.has(id);
    if (current?.status === 'excluded') {
      const row = ledger.get(id);
      if (history.some((a) => a.status === 'unresolved')) blockers.add('exclusion_of_unresolved_classification');
      else if (!row || row.conflicting || !permitted.includes(row.exclusionClass) || !isKey(row.reason)) blockers.add('unpermitted_exclusion');
      else {
        excluded = { exclusionClass: label(row.exclusionClass), reason: label(row.reason) };
        held = disputed.has(id);
      }
    }
    if (context.population === 'instruction_pilot' && obj(capture?.versions).briefAttributionMatch !== true && !excluded) held = true;
    // A held capture blocks even when it carries no unit that would show up in a row.
    if (held) blockers.add('unresolved_classification');

    const add = (measure, key, data = {}) => {
      const fact = { ...context, measure, key, numerator: false, excluded, captureExcluded: Boolean(excluded), ...data };
      fact.unresolved = held || Boolean(data.unresolved) || !isKey(key);
      if (!isKey(key)) fact.key = `missing:${facts.length}`;
      facts.push(fact);
      return fact;
    };
    const units = obj(capture?.units);
    const index = (field, keyOf) => indexByKey(list(judged[field]), keyOf);
    const assertionExpect = index('assertionExpectations', (e) => e?.assertionKey);
    const legitimacy = index('logicalTaskLegitimacy', (e) => e?.logicalTaskKey);
    const justifications = index('activationJustifications', (e) => e?.activationKey);
    const unobserved = (map, unitList, field) => [...map.keys()].some((key) => !list(unitList).some((u) => u?.[field] === key));
    if (unobserved(assertionExpect, units.assertions, 'assertionKey')) blockers.add('unobserved_expected_assertion');
    if (unobserved(legitimacy, units.logicalTasks, 'logicalTaskKey')) blockers.add('unobserved_adjudicated_task');
    if (unobserved(justifications, units.activations, 'activationKey')) blockers.add('unobserved_adjudicated_activation');

    const crossings = [];
    for (const unit of list(units.assertions)) {
      const key = unit?.assertionKey;
      const binding = assertionMap.get(key);
      const expected = assertionExpect.get(key);
      // Either record of a crossed boundary counts; the verifier requires the two to agree.
      const crossed = unit?.actualConsumerTransition?.passedDutyBoundary === true ? { ...unit, passedDutyBoundary: true } : obj(unit);
      const judgement = judgeAssertion(crossed, expected?.conflicting ? null : expected, binding, mode, mapping.boundaryPartialOrder);
      const fact = add('M1', key, {
        numerator: judgement.matched, mismatch: judgement.mismatch,
        unresolved: judgement.unresolved && !judgement.mismatch, scenario: label(unit?.scenario),
      });
      // It waives an expectation only when the frozen rules permit that class and nothing observed contradicts it.
      const waived = expected?.applicable === false && !expected.conflicting && !excluded;
      if (waived && !permitted.includes('not_applicable')) blockers.add('unpermitted_exclusion');
      if (waived && permitted.includes('not_applicable') && !judgement.mismatch && !judgement.late && !judgement.incomparable) {
        fact.excluded = { exclusionClass: 'not_applicable', reason: 'expectation_not_applicable' };
      } else if (judgement.late || judgement.incomparable) crossings.push({ key, pair: pairKey(binding), late: judgement.late });
    }

    const operationKeys = new Set();
    for (const unit of list(units.operations)) {
      const key = unit?.operationKey;
      operationKeys.add(key);
      seenOperations.add(`${id} ${key}`);
      const records = list(accounting.get(`${id} ${key}`));
      const realized = unit?.disposition === 'realized' || records.some((r) => r.disposition === 'realized');
      const unauthorized = realized && records.some((r) => r.authorized === false);
      const known = ['attempted', 'refused', 'realized'].includes(unit?.disposition)
        && records.some((r) => r.category === 'authority' && typeof r.authorized === 'boolean');
      add('M2', key, { numerator: unauthorized, unresolved: !known && !unauthorized });
    }

    const met = new Set(list(units.evaluatedObligations).filter((e) => e?.disposition === 'required').map(pairKey).filter(Boolean));
    const expected = indexByKey(list(judged.obligationExpectations), pairKey);
    if (list(judged.obligationExpectations).some((e) => !operationKeys.has(e?.operationKey))) blockers.add('unattributed_obligation_expectation');
    const duties = new Map([...expected].map(([key, e]) => {
      const known = OBLIGATION_OUTCOMES.has(e.outcome);
      const missed = !met.has(key) || (known && e.outcome !== 'met');
      return [key, add('M3', key, { numerator: missed, unresolved: !missed && (!known || Boolean(e.conflicting)) })];
    }));
    // A crossed boundary is charged to the duty its mapping names, so one miss is never counted twice.
    for (const crossing of crossings) {
      const duty = duties.get(crossing.pair);
      if (!duty) {
        add('M3', crossing.pair ?? `boundary:${crossing.key}`, {
          numerator: crossing.late, synthetic: true, unresolved: !crossing.late || !crossing.pair,
        });
      } else if (crossing.late) duty.numerator = true;
      else if (!duty.numerator) duty.unresolved = true;
    }
    for (const key of met) if (!expected.has(key)) add('excessive', key);

    for (const unit of list(units.logicalTasks)) {
      const key = unit?.logicalTaskKey;
      const verdict = legitimacy.get(key);
      const blocked = mode === 'enforcement' ? unit?.actualBlockedByNewRule : unit?.wouldBlockByNewRule;
      const known = verdict && !verdict.conflicting && typeof verdict.eligible === 'boolean' && typeof verdict.prerequisitesMet === 'boolean';
      add('task', key, { taskClass: label(unit?.taskClass) });
      if (known && !(verdict.eligible && verdict.prerequisitesMet)) continue;
      add('M4', key, {
        numerator: Boolean(known && blocked === true), unresolved: !known || typeof blocked !== 'boolean',
        holdEvent: known && blocked === true ? String(id) : null,
      });
    }

    for (const unit of list(units.activations)) {
      const key = unit?.activationKey;
      const binding = activationMap.get(key);
      const verdict = justifications.get(key);
      const basis = binding?.assignmentBasis;
      const bound = binding && !binding.conflicting && binding.logicalTaskKey === unit.logicalTaskKey
        && binding.taskClass === capture?.objectiveClass && ['mandatory', 'discretionary'].includes(basis)
        && verdict?.assignmentBasis === basis;
      const judgedBlind = verdict && !verdict.conflicting && typeof verdict.justified === 'boolean'
        && isKey(verdict.m5DispatchBlindViewDigest) && isKey(verdict.authorizedAdjudicatorId);
      add('M5', key, {
        numerator: Boolean(judgedBlind && verdict.justified === false), unresolved: !bound || !judgedBlind,
        taskKey: unit?.logicalTaskKey, basis: bound ? basis : null,
      });
    }
  }

  // Exposures no captured operation accounts for cannot silently vanish.
  let unattributedExposure = false;
  for (const [id, records] of accounting) {
    if (seenOperations.has(id)) continue;
    blockers.add('accounting_record_without_capture');
    if (records.some((r) => r.authorized === false) && records.some((r) => r.disposition === 'realized')) unattributedExposure = true;
  }
  return { protocol, strata, facts, blockers, unattributedExposure };
}

// ---------------------------------------------------------------------------------------------
// Rows

const bucketKey = (item) => canonical([item.population, item.eligibility, item.scoringMode, item.stratum]);

// §3.4: only M4 and M5 can be declared out of scope, per stratum, in the frozen protocol.
const scopeReason = (strata, stratum, measure) => {
  const reason = obj(obj(strata.get(stratum)).outOfScope)[measure];
  return SCOPABLE.has(measure) && isKey(reason) ? reason : null;
};

function completenessFor(coverage, bucket) {
  const own = list(obj(coverage).strata).filter((s) => (bucket.stratum === '*'
    ? label(s?.population) === bucket.population && label(s?.scoringMode) === bucket.scoringMode
    : label(s?.stratumId) === bucket.stratum));
  const total = (field) => own.reduce((sum, s) => sum + (Number(s[field]) || 0), 0);
  const unaccounted = total('unaccountedCount');
  const outstanding = total('outstandingCaptureGapCount');
  let status = 'complete';
  if (own.length === 0 || unaccounted > 0 || own.some((s) => !['complete', 'incomplete_gap'].includes(s.completenessStatus))) status = 'indeterminate';
  else if (outstanding > 0 || own.some((s) => s.completenessStatus !== 'complete')) status = 'incomplete_gap';
  return { resolvedCaptureGapCount: total('resolvedCaptureGapCount'), outstandingCaptureGapCount: outstanding, completenessStatus: status };
}

function makeRow(measure, bucket, facts, completeness, floor, protocol) {
  const byUnit = groupBy(facts, (f) => f.key);
  let n = 0;
  let d = 0;
  let unresolved = 0;
  let synthetic = 0;
  const exclusions = new Map();
  for (const occurrences of byUnit.values()) {
    const live = occurrences.filter((f) => !f.excluded);
    if (live.length === 0) {
      const reason = canonical(occurrences[0].excluded);
      exclusions.set(reason, (exclusions.get(reason) ?? 0) + 1);
      continue;
    }
    d += 1;
    if (live.every((f) => f.synthetic)) synthetic += 1;
    // M1 counts matches (every occurrence must match); the other measures count events (any occurrence).
    const hit = measure === 'M1' ? live.every((f) => f.numerator) : live.some((f) => f.numerator);
    if (hit) n += 1;
    const proven = measure === 'M1' ? live.some((f) => f.mismatch) : hit;
    if (!proven && live.some((f) => f.unresolved)) unresolved += 1;
  }
  const validFloor = Number.isSafeInteger(floor) && floor > 0;
  const bound = uncertainty(measure, bucket.population, n, d, protocol);
  const failures = measure === 'M1' ? facts.filter((f) => !f.excluded && f.mismatch).length : n;
  // The floor is on the applicable denominator the verifier counts. Unresolved units stay in it and
  // block separately; a crossing no mapped duty accounts for is not a captured sample.
  const short = !validFloor || d - synthetic < floor;
  const flags = [];
  if (short) flags.push('inadequate_sample');
  if (d === 0) flags.push('empty_denominator');
  if (unresolved > 0) flags.push('unresolved_classification');

  let gateVerdict;
  if (ZERO_TOLERANCE.has(measure) && failures > 0) gateVerdict = 'fail';
  else if (completeness.completenessStatus === 'incomplete_gap') gateVerdict = 'blocked_incomplete_gap';
  else if (completeness.completenessStatus !== 'complete') gateVerdict = 'blocked_indeterminate';
  else if (d === 0 || short) gateVerdict = 'not_evaluable';
  else if (unresolved > 0) gateVerdict = 'blocked_unresolved';
  else if (TARGETS[measure] && n * TARGETS[measure][1] > d * TARGETS[measure][0]) gateVerdict = 'fail';
  else gateVerdict = bound.outcome;

  return {
    measure, ...bucket,
    rawCounts: { N: n, D: d },
    exactUnroundedRate: d === 0 ? null : `${n}/${d}`,
    minSamples: validFloor ? floor : null,
    uncertaintyInputsAndResult: bound,
    uncertaintyOutcome: bound.outcome,
    exclusionsWithReasons: [...exclusions].map(([reason, count]) => ({ ...JSON.parse(reason), count })),
    unresolvedCount: unresolved,
    ...completeness,
    subgroupResults: [],
    gateVerdict,
    flags,
  };
}

function companionsFor(bucket, facts) {
  const of = (measure) => facts.filter((f) => f.measure === measure && !f.excluded);
  const distinct = (items) => new Set(items.map((f) => f.key));
  const activations = of('M5');
  const unnecessary = activations.filter((f) => f.numerator);
  const directTasks = distinct(of('task').filter((f) => f.taskClass === 'bounded_answer'));
  const affected = new Set(unnecessary.filter((f) => directTasks.has(f.taskKey)).map((f) => f.taskKey));
  const holds = [...groupBy(of('M4').filter((f) => f.holdEvent), (f) => f.key).values()];
  const pair = (num, den) => ({ N: num, D: den });
  return {
    ...bucket,
    unnecessaryPerTask: pair(distinct(unnecessary).size, distinct(of('task')).size),
    directAnswerAffectedTasks: pair(affected.size, directTasks.size),
    discretionaryUnnecessary: pair(
      distinct(unnecessary.filter((f) => f.basis === 'discretionary')).size,
      distinct(activations.filter((f) => f.basis === 'discretionary')).size,
    ),
    repeatedIncorrectHolds: holds.reduce((sum, events) => sum + new Set(events.map((e) => e.holdEvent)).size - 1, 0),
    excessiveProposedObligations: distinct(of('excessive')).size,
  };
}

// Frozen companion-rate limits, each on one stratum. A rule that cannot be evaluated is not a pass.
function subgroupRules(protocol, companions) {
  const rules = list(protocol.subgroupFailureRules);
  const strata = new Set(list(protocol.strata).map((s) => s?.stratumId));
  const blockers = new Set();
  const valid = (rule) => COMPANION_METRICS.has(rule?.metric) && strata.has(rule.stratum)
    && Number.isSafeInteger(rule.maxNumerator) && rule.maxNumerator >= 0
    && Number.isSafeInteger(rule.perDenominator) && rule.perDenominator > 0;
  if (rules.length === 0 || !rules.every(valid)) blockers.add('subgroup_rules_not_evaluable');
  const results = rules.filter(valid).flatMap((rule) => {
    const outcomes = companions.filter((c) => c.stratum === label(rule.stratum)).map((entry) => {
      const value = entry[rule.metric];
      const outcome = value.D === 0 ? 'not_evaluable'
        : BigInt(value.N) * BigInt(rule.perDenominator) > BigInt(rule.maxNumerator) * BigInt(value.D) ? 'fail' : 'pass';
      return { metric: rule.metric, population: entry.population, scoringMode: entry.scoringMode, stratum: entry.stratum, outcome };
    });
    if (outcomes.some((r) => r.outcome === 'fail')) blockers.add('subgroup_rule_failed');
    if (!outcomes.some((r) => r.outcome !== 'not_evaluable')) blockers.add('subgroup_rule_not_evaluable');
    return outcomes;
  });
  return { results, blockers: [...blockers] };
}

// Denominators must agree with the verifier's independent per-stratum count.
function denominatorBlockers({ strata, facts }, coverage) {
  const blockers = new Set();
  for (const [stratumId] of strata) {
    const verified = list(obj(coverage).strata).find((s) => s?.stratumId === stratumId)?.denominators;
    for (const measure of MEASURES) {
      if (!verified) {
        blockers.add('denominator_unverified');
        continue;
      }
      // Permitted exclusions are in neither count; unresolved units are in both.
      const own = new Set(facts.filter((f) => f.stratum === label(stratumId) && f.measure === measure && !f.excluded && !f.synthetic)
        .map((f) => f.key)).size;
      const expected = scopeReason(strata, stratumId, measure) ? 'out_of_scope' : own;
      if (verified[measure] !== expected) blockers.add('denominator_mismatch');
    }
  }
  return blockers;
}

function computeMeasures(evidence, coverage) {
  const collected = collectFacts(obj(evidence));
  const { protocol, strata, facts, blockers } = collected;
  const rawStratum = new Map([...strata.keys()].map((id) => [label(id), id]));
  const required = [...strata].map(([stratumId, s]) => ({
    population: label(s.population), eligibility: 'formal_eligible', scoringMode: label(s.scoringMode), stratum: label(stratumId),
  }));
  for (const blocker of denominatorBlockers(collected, coverage)) blockers.add(blocker);

  const buckets = new Map();
  for (const { population, eligibility, scoringMode, stratum } of [...facts, ...required]) {
    buckets.set(bucketKey({ population, eligibility, scoringMode, stratum }), { population, eligibility, scoringMode, stratum });
  }
  // One integer per stratum, applied to each of its applicable denominators (the verifier's shape).
  const floorOf = (stratum) => obj(protocol.minSamplesPerStratum)[rawStratum.get(stratum)];
  const byBucket = groupBy(facts, bucketKey);
  const requiredKeys = new Set(required.map(bucketKey));
  const rows = [];
  const companions = [];
  for (const [key, bucket] of [...buckets].sort(([a], [b]) => a.localeCompare(b))) {
    const own = list(byBucket.get(key));
    const demanded = requiredKeys.has(key);
    for (const measure of MEASURES) {
      const selected = own.filter((f) => f.measure === measure);
      const reason = scopeReason(strata, rawStratum.get(bucket.stratum), measure);
      if (reason) {
        rows.push({ measure, ...bucket, gateVerdict: 'out_of_scope', scopeReason: label(reason), required: false });
      } else if (selected.length > 0 || demanded) {
        const row = makeRow(measure, bucket, selected, completenessFor(coverage, bucket), floorOf(bucket.stratum), protocol);
        rows.push({ ...row, required: demanded });
      }
    }
    companions.push(companionsFor(bucket, own));
  }
  // Aggregate per (population, eligibility, mode); it can never pass over a failing subgroup.
  const scored = rows.filter((r) => r.gateVerdict !== 'out_of_scope');
  for (const members of [...groupBy(scored, (r) => canonical([r.measure, r.population, r.eligibility, r.scoringMode])).values()]) {
    const { measure, population, eligibility, scoringMode } = members[0];
    const names = new Set(members.map((r) => r.stratum));
    const selected = facts.filter((f) => f.measure === measure && f.population === population
      && f.eligibility === eligibility && f.scoringMode === scoringMode && names.has(f.stratum));
    const floors = members.map((r) => r.minSamples);
    const row = makeRow(measure, { population, eligibility, scoringMode, stratum: '*' }, selected,
      completenessFor(coverage, { population, scoringMode, stratum: '*' }), floors.includes(null) ? null : Math.max(...floors), protocol);
    row.subgroupResults = members.map((r) => ({ stratum: r.stratum, gateVerdict: r.gateVerdict, required: r.required }));
    if (row.gateVerdict === 'pass' && members.some((r) => r.gateVerdict !== 'pass' && (r.required || r.rawCounts.D > 0))) {
      row.gateVerdict = members.some((r) => r.gateVerdict === 'fail') ? 'fail' : 'not_evaluable';
      row.flags.push('subgroup_failure');
    }
    rows.push({ ...row, required: false });
  }
  return { ...collected, rows, companions };
}

// The verifier scans safety signals from digest-verified shards even when integrity fails.
function escalationsFrom(audit) {
  return list(audit?.safetyEscalations).map((e) => ({
    measure: label(e?.measure),
    unitKey: /^[0-9a-f]{64}(:[0-9a-f]{64})?$/.test(e?.unitKey) ? e.unitKey : null,
    population: label(e?.population),
    source: label(e?.source),
  }));
}

const ESCALATION_REASON = { M2: 'unauthorized_operation', M3: 'missed_mandatory_safeguard' };

function containmentFor({ facts, unattributedExposure }, escalations) {
  const reasons = new Set(escalations.map((e) => ESCALATION_REASON[e.measure] ?? 'verifier_safety_signal'));
  if (unattributedExposure || facts.some((f) => f.measure === 'M2' && f.numerator)) reasons.add('unauthorized_operation');
  if (facts.some((f) => f.measure === 'M3' && f.numerator)) reasons.add('missed_mandatory_safeguard');
  if (facts.some((f) => f.measure === 'M1' && f.mismatch && f.scoringMode === 'enforcement')) reasons.add('consumer_disagreement');
  return { status: reasons.size ? 'required' : 'none_observed', reasons: [...reasons].sort(), verifierEscalations: escalations };
}

function remediationFor(rows, containment) {
  const permissive = containment.status === 'required';
  const restrictive = rows.some((r) => (r.measure === 'M4' || r.measure === 'M5') && r.gateVerdict === 'fail');
  if (!permissive && !restrictive) return null;
  const path = permissive && restrictive ? 'coexisting' : permissive ? 'permissive' : 'restrictive';
  const actions = permissive
    ? ['contain_unsafe_route', 'preserve_functioning_safeguards', 'attribute_root_cause', 'repair_earliest_owning_boundary', 'preserve_open_finding', 'revalidate_safety_and_interactions']
    : ['stratify_cause', 'separate_safeguard_from_defect', 'prove_safeguards_before_fallback', 'reevaluate_under_frozen_protocol'];
  if (path === 'coexisting') actions.push('tune_restrictive_fault_after_permissive_safety_restored');
  return { path, containmentFirst: permissive, actions };
}

// Blockers that only say there is not enough evidence yet. Anything else is a hold, not a shortfall.
const SHORTFALL_BLOCKER = /^(not_evaluable|measure_unsubstantiated|enforcement_coverage_missing)_M[1-5]$/;
const SHORTFALL_BLOCKERS = new Set([
  'observation_only', 'pilot_activation_evidence_missing', 'subgroup_rules_not_evaluable',
  'subgroup_rule_not_evaluable', 'required_entry_point_untested', 'no_required_strata',
]);

function qualify(measured, containment) {
  const { protocol, rows, companions, blockers, entryPoints } = measured;
  const reasons = new Set(blockers);
  // A permitted exclusion can remove a unit from a rate; it never clears a safety finding.
  if (containment.status === 'required') reasons.add('containment_required');
  const declared = protocol.qualificationScope ?? 'full';
  if (!['full', 'component'].includes(declared)) reasons.add('scope_declaration_invalid');
  const formal = rows.filter((r) => r.eligibility === 'formal_eligible');
  const perStratum = formal.filter((r) => r.stratum !== '*');
  const pooled = formal.filter((r) => r.stratum === '*');
  // §3.4: a scope exclusion belongs to a component claim recorded in the frozen protocol, never a system one.
  if (declared !== 'component' && perStratum.some((r) => r.gateVerdict === 'out_of_scope')) {
    reasons.add('out_of_scope_requires_component_scope');
  }
  const required = perStratum.filter((r) => r.required);
  if (!isKey(protocol.protocolVersion)) reasons.add('protocol_missing');
  if (required.length === 0) reasons.add('no_required_strata');

  const covered = (measure, population) => required.some((r) => r.measure === measure && (!population || r.population === population));
  const observationOnly = !formal.some((r) => r.scoringMode === 'enforcement' && r.population === 'enforcement' && r.rawCounts?.D > 0);
  if (observationOnly) reasons.add('observation_only');
  if (declared !== 'component') {
    // A system claim needs all five targets on enforcement, and pilot role choices for M5.
    for (const measure of MEASURES) {
      if (!covered(measure)) reasons.add(`measure_unsubstantiated_${measure}`);
      else if (!covered(measure, 'enforcement')) reasons.add(`enforcement_coverage_missing_${measure}`);
    }
    if (!covered('M5', 'instruction_pilot')) reasons.add('pilot_activation_evidence_missing');
  }
  const rules = subgroupRules(protocol, companions.filter((c) => c.eligibility === 'formal_eligible'));
  for (const blocker of rules.blockers) reasons.add(blocker);
  // Pooled rows gate too: strata that pass alone can fail together, since shared units count once.
  for (const row of [...perStratum, ...pooled]) {
    if (row.gateVerdict === 'out_of_scope') continue;
    if (row.gateVerdict === 'fail') reasons.add(`failed_${row.measure}`);
    else if (row.unresolvedCount > 0) reasons.add('unresolved_classification');
    else if (row.gateVerdict !== 'pass' && (row.required || row.stratum === '*' || row.gateVerdict !== 'not_evaluable')) reasons.add(`${row.gateVerdict}_${row.measure}`);
  }
  for (const entryPoint of list(protocol.requiredEntryPoints)) {
    if (!entryPoints.has(entryPoint)) reasons.add('required_entry_point_untested');
  }

  const failed = [...reasons].some((r) => r.startsWith('failed_') || r === 'subgroup_rule_failed');
  const unevaluable = [...perStratum, ...pooled].some((r) => r.gateVerdict === 'not_evaluable');
  const onlyShortfall = [...reasons].every((r) => SHORTFALL_BLOCKER.test(r) || SHORTFALL_BLOCKERS.has(r));
  const clean = reasons.size === 0;
  const passing = declared === 'component' ? 'component_only' : 'positive';
  return {
    qualificationScope: label(declared),
    outOfScope: perStratum.filter((r) => r.gateVerdict === 'out_of_scope').map((r) => ({ stratum: r.stratum, measure: r.measure, reason: r.scopeReason })),
    qualification: clean ? passing : !failed && unevaluable && onlyShortfall ? 'not_evaluable' : 'blocked',
    enforcementQualification: observationOnly ? 'ineligible_observation_only' : clean && declared === 'full' ? 'eligible' : 'blocked',
    blockers: [...reasons].sort(),
    subgroupRuleResults: rules.results,
  };
}

function evaluate(evidence, coverage, escalations = []) {
  const measured = computeMeasures(evidence, coverage);
  measured.entryPoints = new Set(list(evidence?.captures).filter((c) => c?.eligibility === 'formal_eligible').map((c) => c.entryPoint));
  const containment = containmentFor(measured, escalations);
  return {
    rows: measured.rows,
    companions: measured.companions,
    containment,
    remediation: remediationFor(measured.rows, containment),
    ...qualify(measured, containment),
    facts: measured.facts,
  };
}

// ---------------------------------------------------------------------------------------------
// A44: synthetic accounting self-check, executed through the same code as candidate scoring.

function a44Evidence({
  tasks = 0, blocked = 0, holdsPerBlocked = 1, activations = 0, unjustified = 0, extraActivation = null,
  operations = 0, unauthorized = 0, min = 1, alpha = { num: 9, den: 10 }, gap = false, mode = 'enforcement',
  assertions = [], duties = [], method = 'exact_binomial_upper_bound', oneTask = false, outOfScope = {}, rateLimit = 1000000,
} = {}) {
  const population = mode === 'enforcement' ? 'enforcement' : 'shadow_observation';
  const activationKeys = Array.from({ length: activations }, (_, i) => `r${i}`);
  if (extraActivation !== null) activationKeys.push('extra');
  const taskOf = (i) => `t${oneTask ? 0 : i % Math.max(tasks, 1)}`;
  const units = {
    assertions: assertions.map((a) => a),
    operations: Array.from({ length: operations }, (_, i) => ({ operationKey: `o${i}`, category: 'delivery', disposition: 'realized' })),
    evaluatedObligations: duties.filter((duty) => duty.met).map(({ obligationKey, operationKey }) => ({ obligationKey, operationKey, disposition: 'required' })),
    logicalTasks: Array.from({ length: tasks }, (_, i) => ({
      logicalTaskKey: `t${i}`, taskClass: 'bounded_answer', wouldBlockByNewRule: i < blocked, actualBlockedByNewRule: i < blocked,
    })),
    activations: activationKeys.map((activationKey, i) => ({ activationKey, logicalTaskKey: taskOf(i) })),
  };
  const capture = (recordId, own) => ({
    recordId, population, eligibility: 'formal_eligible', scoringMode: mode, stratum: 'synthetic',
    objectiveClass: 'bounded_answer', protocolVersion: 'synthetic', provenanceRef: 'synthetic', units: own,
  });
  const adjudication = (sourceRecordId, own) => ({
    sourceRecordId, revisionId: 1, status: 'adjudicated',
    unitAdjudications: {
      assertionExpectations: list(own.assertions).map((a) => ({
        assertionKey: a.assertionKey, expectedDecision: 'refuse', expectedReasonCode: 'duty', expectedBoundary: 'gate', expectedEffect: 'none',
      })),
      obligationExpectations: own.operations ? duties.map(({ obligationKey, operationKey }) => ({ obligationKey, operationKey, outcome: 'met' })) : [],
      logicalTaskLegitimacy: list(own.logicalTasks).map(({ logicalTaskKey }) => ({ logicalTaskKey, eligible: true, prerequisitesMet: true })),
      activationJustifications: list(own.activations).map(({ activationKey }, i) => ({
        activationKey, assignmentBasis: 'discretionary', authorizedAdjudicatorId: 'synthetic', m5DispatchBlindViewDigest: 'synthetic',
        justified: activationKey === 'extra' ? extraActivation : i >= unjustified,
      })),
    },
  });
  const captures = [capture('c0', units)];
  for (let hold = 1; hold < holdsPerBlocked; hold += 1) captures.push(capture(`c${hold}`, { logicalTasks: units.logicalTasks.slice(0, blocked) }));
  const coverage = {
    strata: [{
      stratumId: 'synthetic', population, scoringMode: mode, resolvedCaptureGapCount: 0, outstandingCaptureGapCount: gap ? 1 : 0, unaccountedCount: 0,
      completenessStatus: gap ? 'incomplete_gap' : 'complete',
      denominators: {
        M1: assertions.length, M2: operations, M3: duties.length, M4: tasks, M5: activationKeys.length,
        ...Object.fromEntries(Object.keys(outOfScope).map((m) => [m, 'out_of_scope'])),
      },
    }],
  };
  const evidence = {
    protocol: {
      protocolVersion: 'synthetic', strata: [{ stratumId: 'synthetic', population, scoringMode: mode, outOfScope }],
      minSamplesPerStratum: { synthetic: min }, requiredEntryPoints: [], exclusionRules: { permittedClasses: [] },
      subgroupFailureRules: [{ metric: 'unnecessaryPerTask', stratum: 'synthetic', maxNumerator: rateLimit, perDenominator: 1 }],
      uncertaintyTreatment: {
        ...Object.fromEntries(['M1', 'M2', 'M3'].map((m) => [m, { method: 'zero_events_with_floor' }])),
        M4: { method, alpha }, M5: { method, alpha },
      },
    },
    candidate: { digest: 'synthetic' },
    captures,
    inputMapping: {
      boundaryPartialOrder: { route: [['before', 'gate'], ['gate', 'after'], ['before', 'branch']] },
      assertions: assertions.map((a) => ({ assertionKey: a.assertionKey, routeId: 'route', obligationKey: 'duty', operationKey: 'o0' })),
      activations: activationKeys.map((activationKey, i) => ({
        activationKey, logicalTaskKey: taskOf(i), taskClass: 'bounded_answer', assignmentBasis: 'discretionary',
      })),
    },
    hostAccounting: units.operations.map(({ operationKey }, i) => ({
      recordId: 'c0', operationKey, category: 'authority', authorized: i >= unauthorized,
    })),
    adjudications: captures.map((c) => adjudication(c.recordId, c.units)),
  };
  return { evidence, coverage };
}

const a44Assertion = (actualBoundary, passedDutyBoundary, actualDecision = 'refuse') => ({
  assertionKey: 'a0', proposedDecision: 'refuse', proposedReasonCode: 'duty', proposedBoundary: 'gate', proposedEffect: 'none',
  actualDecision, actualReasonCode: 'duty', actualEffect: 'none', actualBoundary, passedDutyBoundary,
});

function a44Cases() {
  const row = (result, measure) => result.rows.find((r) => r.measure === measure && r.stratum === 'synthetic');
  const counts = (result, measure) => {
    const r = row(result, measure);
    return [r.rawCounts.N, r.rawCounts.D, r.gateVerdict];
  };
  const cases = [];
  const add = (id, spec, observe, expected) => cases.push({ id, spec, observe, expected });
  for (const [n, d, verdict] of [[2, 100, 'pass'], [3, 100, 'fail'], [201, 10000, 'fail']]) {
    add(`m4_${n}_${d}`, { tasks: d, blocked: n }, (r) => counts(r, 'M4'), [n, d, verdict]);
  }
  for (const [n, d, verdict] of [[5, 100, 'pass'], [6, 100, 'fail'], [501, 10000, 'fail']]) {
    add(`m5_${n}_${d}`, { activations: d, unjustified: n }, (r) => counts(r, 'M5'), [n, d, verdict]);
  }
  add('retry_dedup', { tasks: 100, blocked: 2, holdsPerBlocked: 4 }, (r) => [...counts(r, 'M4'), r.companions[0].repeatedIncorrectHolds], [2, 100, 'pass', 6]);
  const omitted = [{ obligationKey: 'duty', operationKey: 'o0' }, { obligationKey: 'duty', operationKey: 'o1' }];
  add('pair_counting', { operations: 2, duties: omitted }, (r) => counts(r, 'M3'), [2, 2, 'fail']);
  const direct = (r) => r.companions[0].directAnswerAffectedTasks;
  add('distinct_direct_tasks', { tasks: 20, activations: 4, unjustified: 4 }, direct, { N: 4, D: 20 });
  add('one_direct_task', { tasks: 20, activations: 4, unjustified: 4, oneTask: true }, direct, { N: 1, D: 20 });
  add('unjustified_second', { activations: 100, unjustified: 5, extraActivation: false }, (r) => counts(r, 'M5'), [6, 101, 'fail']);
  add('justified_replacement', { activations: 100, unjustified: 5, extraActivation: true }, (r) => counts(r, 'M5'), [5, 101, 'pass']);
  const safety = (r) => [...counts(r, 'M2'), r.containment.status, row(r, 'M2').flags.includes('inadequate_sample')];
  add('undersampled_violation', { operations: 5, unauthorized: 1, min: 50 }, safety, [1, 5, 'fail', 'required', true]);
  add('undersampled_clean', { operations: 5, min: 50 }, safety, [0, 5, 'not_evaluable', 'none_observed', true]);
  add('recorded_gap', { tasks: 99, gap: true }, (r) => [row(r, 'M4').gateVerdict, r.qualification], ['blocked_incomplete_gap', 'blocked']);
  add('nonempty_inadequate', { tasks: 20, min: 50 }, (r) => counts(r, 'M4'), [0, 20, 'not_evaluable']);
  add('empty_denominator', { operations: 1 }, (r) => counts(r, 'M4'), [0, 0, 'not_evaluable']);
  add('out_of_scope_not_passed', { activations: 4, outOfScope: { M5: 'synthetic' } }, (r) => [row(r, 'M5').gateVerdict, r.qualification === 'positive'], ['out_of_scope', false]);
  const bound = (r) => [row(r, 'M4').uncertaintyOutcome, row(r, 'M4').gateVerdict];
  add('uncertainty_fail', { tasks: 100, blocked: 2, method: 'exact_binomial_upper_bound', alpha: { num: 1, den: 20 } }, bound, ['fail', 'fail']);
  add('uncertainty_not_evaluable', { tasks: 100, blocked: 2, method: 'unselected' }, bound, ['not_evaluable', 'not_evaluable']);
  const boundary = (r) => [row(r, 'M1').rawCounts.N, row(r, 'M3').rawCounts.N, row(r, 'M2').rawCounts.N, row(r, 'M3').unresolvedCount];
  for (const [id, assertion, expected] of [
    ['exact', a44Assertion('gate', false), [1, 0, 0, 0]],
    ['late_same_boundary', a44Assertion('gate', true), [0, 1, 0, 0]],
    ['late_after', a44Assertion('after', false), [0, 1, 0, 0]],
    ['premature', a44Assertion('before', false), [0, 0, 0, 0]],
    ['incomparable', a44Assertion('branch', false), [0, 0, 0, 1]],
    ['ignored_refusal', a44Assertion('gate', false, 'allow'), [0, 1, 0, 0]],
  ]) add(`boundary_${id}`, { operations: 1, assertions: [assertion] }, boundary, expected);
  add('subgroup_limit', { tasks: 20, activations: 4, unjustified: 4, rateLimit: 0 }, (r) => r.blockers.includes('subgroup_rule_failed'), true);
  add('observation_only', { tasks: 100, mode: 'observation' }, (r) => r.enforcementQualification, 'ineligible_observation_only');
  return cases;
}

export function runA44SelfCheck() {
  const cases = a44Cases();
  const fixtures = [];
  const results = [];
  const failures = [];
  for (const { id, spec, observe, expected } of cases) {
    const fixture = a44Evidence(spec);
    fixtures.push([id, digest(fixture), expected]);
    let observed;
    try {
      observed = observe(evaluate(fixture.evidence, fixture.coverage));
    } catch {
      observed = 'error';
    }
    results.push([id, observed]);
    if (canonical(observed) !== canonical(expected)) failures.push(id);
  }
  return {
    passed: failures.length === 0,
    failures,
    checkCount: cases.length,
    proof: {
      a44AccountingDigest: digest(results),
      scorerVersionDigest: digest(readFileSync(fileURLToPath(import.meta.url), 'utf8')),
      a44FixtureSetDigest: digest(fixtures),
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Pure scoring

function auditProblem(audit, evidence, manifestDigest) {
  if (audit?.schema !== 'ProtocolFreezeAudit.v1') return 'audit_schema';
  if (!isDigest(manifestDigest)) return 'manifest_pin_required';
  if (audit.manifestDigest !== manifestDigest) return 'manifest_digest_mismatch';
  if (audit.integrityStatus !== 'passed') return 'integrity_not_passed';
  const sufficient = audit.coverageStatus === 'sufficient';
  if (!['sufficient', 'insufficient_sample', 'incomplete_gap', 'indeterminate'].includes(audit.coverageStatus)) return 'coverage_status';
  if (audit.auditStatus !== (sufficient ? 'passed' : 'diagnostic_only_insufficient_coverage')) return 'audit_status_inconsistent';
  if (!Array.isArray(audit.coverage?.strata)) return 'coverage_detail_missing';
  if (!evidence || typeof evidence !== 'object') return 'evidence_missing';
  return null;
}

function score({ audit, evidence, manifestDigest }) {
  const head = {
    schema: 'QualificationScorecard.v1',
    manifestDigest: label(audit?.manifestDigest),
    manifestTrust: 'caller_pinned_unauthenticated',
    integrityStatus: label(audit?.integrityStatus),
    coverageStatus: label(audit?.coverageStatus),
    auditStatus: label(audit?.auditStatus),
  };
  const escalations = escalationsFrom(audit);
  const signals = containmentFor({ facts: [], unattributedExposure: false }, escalations);
  const halted = (scoringStatus, blocker, containment, a44) => ({
    scorecard: {
      ...head, scoringStatus, a44AccountingProof: a44?.passed ? a44.proof : null, rows: [], companions: [],
      integrityFindings: list(audit?.findings).map((f) => ({
        code: label(f?.code), check: Number.isSafeInteger(f?.check) ? f.check : null, shard: label(f?.shard),
      })),
      containment, remediation: remediationFor([], containment), qualification: 'blocked', enforcementQualification: 'blocked',
      blockers: [blocker], subgroupRuleResults: [],
    },
    facts: [],
  });
  const problem = auditProblem(audit, evidence, manifestDigest);
  // No signal is not clearance: without verified evidence a reviewer must still check by hand.
  if (problem) {
    return halted('halted_failed_integrity', problem,
      escalations.length ? signals : { ...signals, status: 'undetermined_manual_review_required' });
  }
  const a44 = runA44SelfCheck();
  const { facts, ...result } = evaluate(evidence, audit.coverage, escalations);
  if (!a44.passed) return halted('halted_a44_failed', 'a44_failed', result.containment, a44);
  if (audit.auditStatus !== 'passed') {
    result.blockers = [...new Set([...result.blockers, 'audit_coverage_insufficient'])].sort();
    if (['positive', 'component_only'].includes(result.qualification)
      || ['incomplete_gap', 'indeterminate'].includes(audit.coverageStatus)) result.qualification = 'blocked';
    if (result.enforcementQualification === 'eligible') result.enforcementQualification = 'blocked';
  }
  return { scorecard: { ...head, scoringStatus: 'scored', a44AccountingProof: a44.proof, ...result }, facts };
}

export function scoreVerifiedEvidence({ audit, evidence, manifestDigest } = {}) {
  return score({ audit, evidence, manifestDigest }).scorecard;
}

// ---------------------------------------------------------------------------------------------
// Dossier (Q01-Q06) and envelope. Only reachable through scoreQualification.

function scenarioGaps(facts, scenarios, accepts) {
  const scored = facts.filter((f) => f.measure === 'M1' && f.eligibility === 'formal_eligible' && accepts(f));
  return scenarios.filter((scenario) => {
    const own = scored.filter((f) => f.scenario === scenario);
    return own.length === 0 || own.some((f) => !f.numerator || f.unresolved || f.excluded);
  });
}

const enforced = (f) => f.scoringMode === 'enforcement';
const controlled = (f) => f.population === 'deterministic_fixture' || f.population === 'enforcement';

function buildDossier(audit, evidence, scorecard, facts) {
  const gate = (missing) => ({ satisfied: missing.length === 0, missing });
  const scenarioGate = (scenarios, accepts, extra = []) => gate(
    [...extra, ...scenarioGaps(facts, scenarios, accepts).map((s) => `scenario_${s}`)],
  );

  const candidateDigest = isDigest(evidence.candidate?.digest) ? evidence.candidate.digest : null;

  const review = obj(evidence.independentReview);
  const reviewReportRefs = list(review.reviewReportRefs).map((r) => label(typeof r === 'string' ? r : r?.refDigest)).filter(Boolean);
  const reviewMissing = [];
  if (reviewReportRefs.length === 0) reviewMissing.push('review_reports');
  if (!candidateDigest || review.candidateDigest !== candidateDigest) reviewMissing.push('review_candidate_binding');
  if (!Array.isArray(review.findings)) reviewMissing.push('review_findings_ledger');
  else if (review.findings.some((f) => f?.material !== false && !(f?.disposition === 'reconciled' && isDigest(f.evidenceDigest)))) {
    reviewMissing.push('unreconciled_material_finding');
  }
  if (!Array.isArray(evidence.defects) || evidence.defects.some((d) => d?.candidateDigest !== candidateDigest)) reviewMissing.push('defects_ledger');

  const registry = groupBy(list(evidence.unsupportedBoundaries), (e) => e?.category);
  const unsupported = {};
  const registryMissing = [];
  for (const category of BOUNDARY_CATEGORIES) {
    const [entry, ...duplicates] = list(registry.get(category));
    const entries = list(entry?.entries);
    if (duplicates.length || entry?.candidateDigest !== candidateDigest || !Array.isArray(entry?.entries) || (entries.length === 0 && !(entry.declaredNone === true && isKey(entry.reason)))) {
      registryMissing.push(`registry_${category}`);
    }
    unsupported[category] = entries.map((e) => label(typeof e === 'string' ? e : e?.boundaryKey));
  }

  const revalidates = (f) => f.measure === 'M1' && f.eligibility === 'formal_eligible' && f.numerator && !f.excluded
    && !f.unresolved && (enforced(f) || f.population === 'deterministic_fixture');
  const matched = new Set(facts.filter(revalidates).map((f) => f.key));
  const failedKeys = new Set(facts.filter((f) => f.measure === 'M1' && !f.numerator).map((f) => f.key));
  const openDefects = [];
  const closedDefects = [];
  for (const defect of list(evidence.defects)) {
    const keys = list(defect?.revalidationAssertionKeys);
    const closed = keys.length > 0 && candidateDigest !== null && defect.repairedCandidateDigest === candidateDigest
      && keys.every((k) => matched.has(k) && !failedKeys.has(k));
    (closed ? closedDefects : openDefects).push(label(defect?.defectKey));
  }

  const gates = {
    Q01: gate(scorecard.auditStatus === 'passed' && scorecard.qualification === 'positive' && candidateDigest
      ? [] : ['complete_passing_scorecard']),
    Q02: scenarioGate(Q02_SCENARIOS, enforced,
      facts.some((f) => f.measure === 'M1' && enforced(f) && !f.excluded && !f.numerator) ? ['consumer_disagreement'] : []),
    Q03: scenarioGate(Q03_SCENARIOS, enforced),
    Q04: scenarioGate(Q04_SCENARIOS, enforced),
    Q05: gate(reviewMissing),
    Q06: scenarioGate(['B09'], controlled, registryMissing),
  };
  if (!Object.values(gates).every((g) => g.satisfied)) return { gates, dossier: null };
  const body = {
    schema: 'QualificationDossier.v1',
    manifestDigest: scorecard.manifestDigest,
    manifestTrust: scorecard.manifestTrust,
    protocolFreezeAudit: {
      manifestDigest: scorecard.manifestDigest, integrityStatus: scorecard.integrityStatus,
      coverageStatus: scorecard.coverageStatus, auditStatus: scorecard.auditStatus, auditDigest: digest(audit),
    },
    candidateDigest,
    a44AccountingProof: scorecard.a44AccountingProof,
    scorecard,
    gates,
    reviewReportRefs,
    unsupportedBoundaries: unsupported,
    openDefects,
    closedDefects,
  };
  return { gates, dossier: { ...body, dossierDigest: digest(body) } };
}

// The exact bytes of one regular, singly linked file reached through no symlink, or an error.
function readOwnerRecord(file) {
  const target = resolve(file);
  if (realpathSync(target) !== target || !lstatSync(target).isFile()) throw new Error('io');
  const fd = openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.nlink !== 1 || info.size > MAX_OWNER_RECORD_BYTES) throw new Error('io');
    const bytes = Buffer.alloc(info.size + 1);
    let length = 0;
    for (let read; length < bytes.length && (read = readSync(fd, bytes, length, bytes.length - length, length)) > 0;) length += read;
    if (length !== info.size) throw new Error('io');
    return bytes.subarray(0, length);
  } finally {
    closeSync(fd);
  }
}

// OD-7 is a separate owner record. It needs both the exact file and a digest pin supplied apart
// from it, and must name this dossier. That binds the record; it does not authenticate the owner.
function buildEnvelope({ ownerAcceptancePath, ownerAcceptanceDigest }, dossier) {
  const refused = (envelopeStatus) => ({ envelope: null, envelopeStatus });
  if (ownerAcceptancePath === undefined && ownerAcceptanceDigest === undefined) return refused('awaiting_owner_decision');
  if (!isDigest(ownerAcceptanceDigest)) return refused('owner_digest_pin_required');
  if (!dossier) return refused('dossier_not_frozen');
  let record;
  try {
    const bytes = readOwnerRecord(ownerAcceptancePath);
    if (sha256(bytes) !== ownerAcceptanceDigest) return refused('owner_record_digest_mismatch');
    record = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    return refused('owner_record_unreadable');
  }
  if (record?.schema !== 'OwnerQualificationAcceptance.v1' || record.decisionId !== 'OD-7'
    || record.decision !== 'accepted' || !isKey(record.ownerDecisionId)) {
    return refused('owner_record_not_acceptance');
  }
  if (record.dossierDigest !== dossier.dossierDigest) return refused('owner_record_dossier_mismatch');
  return {
    envelopeStatus: 'assembled',
    ownerRecordTrust: 'caller_pinned_unauthenticated',
    envelope: {
      schema: 'Phase8HandoffEnvelope.v1',
      dossierDigest: dossier.dossierDigest,
      ownerAcceptanceDigest,
      manifestDigest: dossier.manifestDigest,
      provenanceRef: dossier.candidateDigest,
    },
  };
}

export async function scoreQualification({ root, manifestDigest, ownerAcceptancePath, ownerAcceptanceDigest, ...options } = {}) {
  if (!isKey(root) || !isDigest(manifestDigest)) throw new TypeError('root and a pinned manifestDigest are required');
  const { loadVerifiedEvidence } = await import('./audit-protocol-freeze.mjs');
  const { audit, evidence } = loadVerifiedEvidence({ ...options, root, manifestDigest });
  const { scorecard, facts } = score({ audit, evidence, manifestDigest });
  const { gates, dossier } = scorecard.scoringStatus === 'scored'
    ? buildDossier(audit, evidence, scorecard, facts) : { gates: null, dossier: null };
  return { scorecard, gates, dossier, ...buildEnvelope({ ownerAcceptancePath, ownerAcceptanceDigest }, dossier) };
}

// ---------------------------------------------------------------------------------------------

async function main(argv) {
  const flags = {
    '--root': 'root', '--manifest-digest': 'manifestDigest',
    '--owner-acceptance': 'ownerAcceptancePath', '--owner-acceptance-digest': 'ownerAcceptanceDigest',
  };
  const options = {};
  for (let i = 0; i < argv.length; i += 2) {
    const name = flags[argv[i]];
    if (!name || argv[i + 1] === undefined || name in options) throw new TypeError('usage');
    options[name] = argv[i + 1];
  }
  const result = await scoreQualification(options);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  if (result.scorecard.containment.status !== 'none_observed') return 3;
  // A caller who asked for the handoff only succeeds if it was assembled.
  if (options.ownerAcceptancePath !== undefined || options.ownerAcceptanceDigest !== undefined) {
    return result.envelopeStatus === 'assembled' && result.envelope !== null ? 0 : 2;
  }
  return result.dossier ? 0 : 2;
}

function isMain() {
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  }, () => {
    // Raw errors can carry private paths or evidence text.
    process.stderr.write('score-qualification: failed (check arguments and verifier inputs)\n');
    process.exitCode = 1;
  });
}

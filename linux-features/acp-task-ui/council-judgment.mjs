/**
 * Judgment lifecycle: critique rounds, seats, provider attempts, findings,
 * judge continuity and repair progress (contract D06, D07, D08 and C3.7).
 *
 * Everything here is pure. Inputs are never changed, nothing is stored and no
 * provider is contacted. `advance` proposes the next state; the store must
 * commit the record and every ledger together, and only if every stored
 * revision still matches. Missing facts hold; they never release.
 *
 * Record: { id, revision, ancestors, consumedOrdinals, unresolvedUse, rounds,
 *   attempts, judgments, findings, directions, contributions, repairs, stopped,
 *   resumed, resolution, mergedInto? }
 * - unresolvedUse: rounds that may also have been used; null means unknown.
 * - contributions / repairs: complete lists, or null when history is unknown.
 * - directions: one { id: <reject judgment>, decisionRef } per rejection.
 *
 * Ceiling ledger: { id, unit: "calls"|"spend", limit, actual, reserved,
 *   uncertain, revision, scope? }. Amounts are whole units (use the smallest
 *   currency unit for spend). A null limit or usage is unknown, never zero.
 *   Pass every ledger that applies to an attempt when reserving it.
 *
 * expectedRevision: { record: n, ledgers: { <id>: n } }.
 *
 * advance() returns { ok, reason, changed, record, ledgers, effects,
 *   nextRevision }. A refusal returns the original record and ledgers with a
 *   named reason; a reservation refusal also lists every `reasons` entry.
 *   Repeating an applied event returns changed: false and no effects.
 *
 * Events:
 *   reserve_round     { round: { subject, base, dependencies, scope, completion,
 *                       ceilings: [ledgerId], seats: [{ question, coverage, scope? }] },
 *                       attempt, decisionRef? }
 *   reserve_attempt   { roundId?, attempt: { id, intent, lineage, seat?, role?,
 *                       assignment?, maxSpend?, ceilings?, subject?,
 *                       responsibility?, coverage?, required? } }
 *   contact           { attemptId }
 *   uncertain         { attemptId }
 *   settle            { attemptId, contacted, spend?, evidenceRef? }
 *   result            { attemptId, spend?, judgment: { id, lineage, verdict, complete,
 *                       coverage?, findings?, conditions?, continuationRef?, subject? } }
 *   cost              { attemptId, spend }
 *   release_round     { roundId? }
 *   subject_changed   { subject }
 *   owner_stop | owner_resume { decisionRef }
 *   owner_resolve     { decisionRef, subject? }
 *   owner_direction   { rejection, decisionRef, authorizesNextRound: true }
 *   raise_ceiling     { ledger, limit, decisionRef }
 *   finding           { findingId, disposition, evidence?: { ref, candidate, shown },
 *                       concurrence?: { lineage, ref, ownerDirectionRef? } }
 *   contribution      { contribution: { lineage, subject, kind, material?, inheritedContext? } }
 *   repair            { invariant, sameInvariantAs?, attemptId, outcome, claim?,
 *                       premise?, check?, budget? }
 *   handoff           { id, invariant, question, evidence, from, to }
 *   merge             { id, sources: [{ record, expectedRevision }] }
 *
 * A merge also returns `sources`: the retired records to commit with it.
 */

const MAX_ROUNDS = 3;
const MAX_FAILED_REPAIRS = 2;
const TERMINAL_ROUNDS = new Set(["complete", "closed_incomplete", "released"]);
const OPEN_ATTEMPTS = new Set(["reserved", "contacted", "uncertain"]);
const CHARGED = new Set(["actual", "reserved", "uncertain"]);
const FAVORABLE = new Set(["accept", "approve"]);
const VERDICTS = {
  critic: ["accept", "revise", "reject"],
  "code-reviewer": ["approve", "changes-requested", "blocking"],
};
const ALL_VERDICTS = new Set(Object.values(VERDICTS).flat());
const DISQUALIFYING = new Set(["authored", "coauthored", "adopted_repair"]);
const DISPOSITIONS = new Set(["accept", "modify", "defer", "reject"]);
const REPAIR_OUTCOMES = new Set(["failed", "no_progress", "interrupted", "reassigned", "succeeded"]);
const UNKNOWN_SPEND = { status: "unknown", amount: null };

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const isText = (value) => typeof value === "string" && value.trim() !== "";
const isCount = (value) => Number.isSafeInteger(value) && value >= 0;
const isKnown = (value) => isText(value) || (isObject(value) && Object.keys(value).length > 0);
const listOf = (value) => (Array.isArray(value) ? value : []);
const hold = (reason, extra = {}) => ({ reason, ...extra });

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (!isObject(value)) return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
}

function sameJson(a, b) {
  return a !== undefined && b !== undefined &&
    JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
}

/** Versions of one named subject count as the same subject for contributions. */
function sameSubject(a, b) {
  return sameJson(a, b) || (isObject(a) && isObject(b) && isText(a.subject) && a.subject === b.subject);
}

// ---------------------------------------------------------------------------
// Records, inheritance and migration
// ---------------------------------------------------------------------------

function emptyRecord(id, unresolvedUse) {
  const isNew = unresolvedUse === 0;
  return {
    schemaVersion: 1,
    id,
    revision: 0,
    ancestors: [],
    consumedOrdinals: [],
    unresolvedUse,
    rounds: [],
    attempts: [],
    judgments: [],
    findings: [],
    directions: [],
    contributions: isNew ? [] : null,
    repairs: isNew ? [] : null,
    stopped: null,
    resumed: [],
    resolution: null,
  };
}

function roundsUsed(record) {
  const possible = isCount(record.unresolvedUse) ? record.unresolvedUse : 0;
  return Math.min(MAX_ROUNDS, listOf(record.consumedOrdinals).length + possible);
}

function hasUnfinishedWork(record) {
  return listOf(record.rounds).some((round) => !TERMINAL_ROUNDS.has(round.state)) ||
    listOf(record.attempts).some((attempt) => OPEN_ATTEMPTS.has(attempt.state));
}

/**
 * Starts a responsibility. Only a host-created decision with no ancestor starts
 * at zero; a renamed, split or transferred one passes its ancestors instead.
 */
export function createRecord({ id, newDecision = false, ancestors = [] } = {}) {
  if (!isText(id)) return { ok: false, reason: "record_id_required", record: null };
  if (!Array.isArray(ancestors)) return { ok: false, reason: "source_record_invalid", record: null };
  if (ancestors.length > 0) return inherit(id, ancestors);
  return newDecision === true
    ? { ok: true, reason: "new_decision", record: emptyRecord(id, 0) }
    : { ok: true, reason: "history_unknown", record: emptyRecord(id, null) };
}

/** Combines finished histories and keeps the lowest remaining allowance. */
function inherit(id, sources) {
  const refuse = (reason) => ({ ok: false, reason, record: null });
  if (!isText(id)) return refuse("record_id_required");
  if (!sources.every((source) => isObject(source) && isText(source.id) && isCount(source.revision))) {
    return refuse("source_record_invalid");
  }
  if (new Set(sources.map((source) => source.id)).size !== sources.length) return refuse("source_record_duplicated");
  if (sources.some((source) => source.mergedInto)) return refuse("record_merged");
  if (sources.some(hasUnfinishedWork)) return refuse("merge_waits_for_round");

  const merged = emptyRecord(id, 0);
  for (const field of ["rounds", "attempts", "judgments", "findings", "directions"]) {
    for (const entry of sources.flatMap((source) => listOf(source[field]))) {
      const known = merged[field].find((other) => other.id === entry.id);
      if (!known) merged[field].push(structuredClone(entry));
      else if (!sameJson(known, entry)) {
        if (field !== "directions") return refuse("source_identity_conflict");
        known.decisionRef = null;
      }
    }
  }
  const certain = Math.max(...sources.map((source) => listOf(source.consumedOrdinals).length));
  const used = Math.max(...sources.map(roundsUsed));
  merged.consumedOrdinals = Array.from({ length: certain }, (_, index) => index + 1);
  merged.unresolvedUse = sources.every((source) => isCount(source.unresolvedUse)) ? used - certain : null;
  merged.contributions = sources.every((source) => Array.isArray(source.contributions))
    ? structuredClone(sources.flatMap((source) => source.contributions)) : null;
  merged.repairs = sources.every((source) => Array.isArray(source.repairs)) ? [] : null;
  for (const entry of merged.repairs ? sources.flatMap((source) => source.repairs) : []) {
    const names = [entry.invariant, ...listOf(entry.aliases)];
    const known = merged.repairs.find((other) => names.some((name) => findRepair([other], name)));
    if (known) combineRepairs(known, structuredClone(entry));
    else merged.repairs.push(structuredClone(entry));
  }
  merged.stopped = structuredClone(sources.find((source) => source.stopped)?.stopped ?? null);
  merged.resumed = [...new Set(sources.flatMap((source) => listOf(source.resumed)))];
  merged.ancestors = [...new Set(sources.flatMap((source) => [source.id, ...listOf(source.ancestors)]))]
    .filter((ancestor) => ancestor !== id);
  return { ok: true, reason: "history_inherited", record: merged };
}

/**
 * Imports pre-round history. evidence: { rounds: [{ grouping: "authoritative"|
 * "one_cohort", evidenceRef, judgments: [id] }], ungroupedAssessments, judgments,
 * directions?, contributions?, repairs? }. Repeating it returns the stored record;
 * disagreement keeps both and holds.
 */
export function migrateRecord({ id, evidence = null, existing = null } = {}) {
  if (!isText(id)) return { ok: false, changed: false, reason: "record_id_required", record: existing };
  const migrated = importHistory(id, evidence);
  if (existing === null) {
    const reason = migrated.unresolvedUse === null ? "history_unknown" : "history_imported";
    return { ok: true, changed: true, reason, record: migrated };
  }
  if (isObject(existing) && existing.id === id && sameJson(existing.migration, migrated.migration)) {
    return { ok: true, changed: false, reason: "already_migrated", record: existing };
  }
  return { ok: false, changed: false, reason: "migration_disagrees", record: existing, conflicting: migrated };
}

function importHistory(id, evidence) {
  const record = emptyRecord(id, null);
  record.migration = { evidence: structuredClone(evidence ?? null) };
  const rounds = listOf(evidence?.rounds);
  const grouped = rounds.filter((round) => isObject(round) && isText(round.evidenceRef) &&
    ["authoritative", "one_cohort"].includes(round.grouping));
  const ungroupedKnown = isCount(evidence?.ungroupedAssessments);
  const loose = rounds.length - grouped.length + (ungroupedKnown ? evidence.ungroupedAssessments : 0);
  const possible = Math.min(MAX_ROUNDS, grouped.length + loose);
  const certain = Math.min(MAX_ROUNDS, Math.max(grouped.length, loose > 0 ? 1 : 0));
  record.consumedOrdinals = Array.from({ length: certain }, (_, index) => index + 1);
  // No recorded history is unknown, never zero.
  if (possible > 0 && ungroupedKnown) record.unresolvedUse = possible - certain;

  record.judgments = structuredClone(listOf(evidence?.judgments).filter((entry) => isObject(entry) && isText(entry.id)));
  const directed = new Map(listOf(evidence?.directions).filter(isObject).map((entry) => [entry.id, entry.decisionRef]));
  const owe = (key) => record.directions.push({ id: key, decisionRef: isText(directed.get(key)) ? directed.get(key) : null });
  record.judgments.filter((entry) => entry.verdict === "reject").forEach((entry) => owe(entry.id));
  const recognized = new Set(record.judgments.filter((entry) => VERDICTS.critic.includes(entry.verdict)).map((entry) => entry.id));
  const verdictsKnown = loose === 0 && grouped.every((round) =>
    listOf(round.judgments).length > 0 && round.judgments.every((key) => recognized.has(key)));
  // An unread verdict could be a rejection, so the owner must settle it first.
  if (possible > 0 && !verdictsKnown) owe("unverified-history");
  if (Array.isArray(evidence?.contributions)) record.contributions = structuredClone(evidence.contributions);
  if (Array.isArray(evidence?.repairs)) record.repairs = structuredClone(evidence.repairs);
  return record;
}

// ---------------------------------------------------------------------------
// Read-only facts
// ---------------------------------------------------------------------------

/**
 * Returns { eligible, reason }. Conflicted: judge_contributed or
 * inherited_producer_context. Every other ineligible reason means unproven.
 * `contributions` must be the complete history; an empty list states there is none.
 */
export function independenceOf({ contributions, judgeLineage, subject } = {}) {
  const answer = (reason) => ({ eligible: false, reason });
  if (!isText(judgeLineage)) return answer("judge_lineage_unknown");
  if (!isKnown(subject)) return answer("subject_unknown");
  if (!Array.isArray(contributions)) return answer("contribution_history_unknown");
  let incomplete = false;
  for (const entry of contributions) {
    if (isObject(entry) && isText(entry.lineage) && entry.lineage !== judgeLineage) continue;
    if (!isObject(entry) || !isText(entry.lineage) || !isKnown(entry.subject)) {
      incomplete = true;
      continue;
    }
    if (!sameSubject(entry.subject, subject)) continue;
    if (entry.inheritedContext === true) return answer("inherited_producer_context");
    const advice = entry.kind === "advised";
    if (DISQUALIFYING.has(entry.kind) || (advice && entry.material === true)) return answer("judge_contributed");
    if (!(advice && entry.material === false)) incomplete = true;
  }
  return incomplete ? answer("contribution_record_incomplete") : { eligible: true, reason: "independent" };
}

/** Every contribution kept in a record concerns that record's one decision. */
function judgeIndependence(record, judgeLineage, subject) {
  const contributions = Array.isArray(record.contributions)
    ? record.contributions.map((entry) => (isObject(entry) ? { ...entry, subject } : entry)) : null;
  return independenceOf({ contributions, judgeLineage, subject });
}

/** D06: whether a judge may reassess its own responsibility. Never adds a lineage. */
export function continuationOf({ earlierJudgment, judgeLineage, responsibility, contributions, subject } = {}) {
  const refuse = (reason) => ({ allowed: false, reason, addsIndependentLineage: false });
  if (!isObject(earlierJudgment) || !isText(earlierJudgment.id) || !isKnown(earlierJudgment.subjectIdentity)) {
    return refuse("earlier_judgment_unknown");
  }
  if (!isText(judgeLineage) || earlierJudgment.lineage !== judgeLineage) return refuse("different_lineage");
  if (!isKnown(responsibility) || !sameJson(earlierJudgment.responsibility, responsibility)) {
    return refuse("different_responsibility");
  }
  for (const target of [earlierJudgment.subjectIdentity, subject ?? earlierJudgment.subjectIdentity]) {
    const independence = independenceOf({ contributions, judgeLineage, subject: target });
    if (!independence.eligible) return refuse(independence.reason);
  }
  return {
    allowed: true,
    reason: "same_responsibility",
    addsIndependentLineage: false,
    continuationRef: earlierJudgment.id,
    requires: ["refresh_target_and_inputs"],
  };
}

/** C3.7: a finding closes only on evidence for this candidate, plus any required concurrence. */
function isClosed(record, finding, candidate) {
  const { evidence, concurrence, disposition } = finding;
  if (!DISPOSITIONS.has(disposition) || disposition === "defer") return false;
  if (!isObject(evidence) || !isText(evidence.ref) || evidence.shown !== true ||
      !sameJson(evidence.candidate, candidate)) return false;
  if (disposition !== "reject") return true;
  const needsConcurrence = finding.requiredJudge !== false ||
    listOf(finding.duties).some((duty) => /^P0[1-4]\./.test(duty));
  if (!needsConcurrence) return true;
  if (!isObject(concurrence) || !isText(concurrence.ref) || !isText(concurrence.lineage)) return false;
  return concurrence.lineage === finding.raisedBy ||
    (isText(concurrence.ownerDirectionRef) && judgeIndependence(record, concurrence.lineage, candidate).eligible);
}

/**
 * C3.7 coverage of one duty on one candidate:
 * { validLineages, favorable, openFindings: [{ id, judgmentId, disposition }], missing: [code] }.
 * duty is a sub-obligation ID or { subObligationId, requiredLineages? }.
 * With nothing missing and no open finding, favorable: false means an
 * unfavorable verdict stands. A majority never outweighs one.
 */
export function coverageOf({ record, duty, candidate } = {}) {
  const nothing = (code) => ({ validLineages: [], favorable: false, openFindings: [], missing: [code] });
  const dutyId = isObject(duty) ? duty.subObligationId : duty;
  if (!isObject(record)) return nothing("lifecycle_record");
  if (!isText(dutyId)) return nothing("duty");
  if (!isKnown(candidate)) return nothing("candidate");

  const namesDuty = (value) => isText(value) && (value === dutyId || value.startsWith(`${dutyId}:`));
  const namesAny = (value) => isText(value) && /^[A-Z]\d{2}\.[a-z]/.test(value);
  const scopeOf = (judgment) => [judgment.responsibility, judgment.coverage].flat();
  const bears = (judgment) => scopeOf(judgment).some(namesDuty);

  const judgments = listOf(record.judgments).filter(isObject);
  const current = judgments.filter((judgment) => sameJson(judgment.subjectIdentity, candidate));
  // Only the same judge's complete reassessment replaces its earlier verdict.
  const standing = current.filter((judgment) => !current.some((later) => later !== judgment &&
    isText(judgment.id) && later.continuationRef === judgment.id && later.lineage === judgment.lineage &&
    later.complete === true && bears(later)));
  const relevant = standing.filter(bears);
  const objections = standing.filter((judgment) => !FAVORABLE.has(judgment.verdict) &&
    (bears(judgment) || !scopeOf(judgment).some(namesAny)));

  const missing = [];
  const gaps = [];
  const valid = relevant.filter((judgment) => {
    const independence = judgeIndependence(record, judgment.lineage, candidate);
    const gap = judgment.complete !== true ? "incomplete_report"
      : !ALL_VERDICTS.has(judgment.verdict) ? "unrecognized_verdict"
        : dutyId === "S01.b" && !VERDICTS.critic.includes(judgment.verdict) ? "critic_verdict"
          : independence.eligible ? null : independence.reason;
    if (gap) gaps.push(gap);
    if (listOf(judgment.conditions).some((condition) => condition?.met !== true)) missing.push("unmet_condition");
    return !gap;
  });
  const validLineages = [...new Set(valid.map((judgment) => judgment.lineage))];

  const round = listOf(record.rounds).filter((entry) => entry.state !== "released" &&
    sameJson(entry.subject, candidate) && entry.seats.some((seat) => seat.coverage.some(namesDuty))).at(-1);
  const seats = round ? round.seats.filter((seat) => seat.coverage.some(namesDuty)) : [];
  for (const seat of seats) if (seat.state !== "valid") missing.push(`seat:${seat.number}`);
  if (round && round.state !== "complete") missing.push(`round:${round.state}`);

  const declared = isObject(duty) ? duty.requiredLineages : undefined;
  if (declared !== undefined && !isCount(declared)) missing.push("required_lineages");
  const required = Math.max(1, seats.length, isCount(declared) ? declared : 1);
  if (validLineages.length < required) {
    missing.push(`lineages:${validLineages.length}/${required}`, ...gaps);
    if (relevant.length === 0 && judgments.some(bears)) missing.push("stale_judgment");
  }

  const embedded = judgments.flatMap((judgment) => listOf(judgment.findings).filter(isObject).map((finding) => ({
    ...finding,
    judgmentId: judgment.id,
    raisedBy: judgment.lineage,
    duties: finding.duties ?? [judgment.coverage ?? []].flat(),
  })));
  const openFindings = [...listOf(record.findings).filter(isObject), ...embedded]
    .filter((finding) => finding.material !== false &&
      (listOf(finding.duties).some(namesDuty) || !listOf(finding.duties).some(namesAny)) &&
      !isClosed(record, finding, candidate))
    .map(({ id = null, judgmentId = null, disposition = null }) => ({ id, judgmentId, disposition }));

  return {
    validLineages,
    favorable: missing.length === 0 && objections.length === 0 && openFindings.length === 0,
    openFindings,
    missing: [...new Set(missing)],
  };
}

// ---------------------------------------------------------------------------
// Repair progress (D08)
// ---------------------------------------------------------------------------

const normalized = (value) => value.trim().toLowerCase().replace(/\s+/g, " ");

function findRepair(ledger, invariant) {
  return ledger.find((entry) => isObject(entry) &&
    (entry.invariant === invariant || listOf(entry.aliases).includes(invariant)));
}

function combineRepairs(target, other) {
  for (const field of ["attempts", "handoffs"]) {
    const known = new Set(listOf(target[field]).map((entry) => entry.id));
    target[field] = [...listOf(target[field]), ...listOf(other[field]).filter((entry) => !known.has(entry.id))];
  }
  target.aliases = [...new Set([...listOf(target.aliases), other.invariant, ...listOf(other.aliases)])]
    .filter((alias) => alias !== target.invariant);
  const budgets = [target.budget, other.budget].filter(isCount);
  target.budget = budgets.length > 0 ? Math.min(...budgets) : null;
}

/** The question that came back to a role which already held it, with no new evidence. */
function stalledQuestion(entry) {
  const handoffs = listOf(entry?.handoffs);
  const last = handoffs.at(-1);
  const returned = last && handoffs.slice(0, -1).some((earlier) =>
    sameJson([earlier.question, earlier.evidence], [last.question, last.evidence]) &&
    [earlier.from, earlier.to].includes(last.to));
  return returned ? last.question : null;
}

/**
 * Returns { status: "continue"|"stop"|"stalled", reason, failures, missingDecision? }.
 * `ledger` is record.repairs. Interrupted and reassigned attempts count as used.
 * `budget` is a stricter total of unsuccessful attempts; it can never add one.
 */
export function repairStatusOf({ ledger, invariant, claim, premise, check, budget } = {}) {
  if (!isText(invariant)) return { status: "stop", reason: "invariant_unknown", failures: 0 };
  if (!Array.isArray(ledger)) return { status: "stop", reason: "repair_history_unknown", failures: 0 };
  const entry = findRepair(ledger, invariant);
  const unsuccessful = listOf(entry?.attempts).filter((attempt) => attempt.outcome !== "succeeded");
  const failures = unsuccessful.length;
  const answer = (status, reason, extra = {}) => ({ status, reason, failures, ...extra });

  if (budget !== undefined && budget !== null && !isCount(budget)) return answer("stop", "repair_budget_unknown");
  const budgets = [entry?.budget, budget].filter(isCount);
  if (budgets.length > 0 && failures >= Math.min(...budgets)) return answer("stop", "repair_budget_exhausted");

  const isNew = (field, value) => isText(value) && !unsuccessful.some((attempt) =>
    isText(attempt[field]) && normalized(attempt[field]) === normalized(value));
  if (isNew("premise", premise) || isNew("check", check)) return answer("continue", "new_premise_or_check");
  const missingDecision = stalledQuestion(entry);
  if (missingDecision) return answer("stalled", "question_returned_without_evidence", { missingDecision });
  if (failures === 0) return answer("continue", "no_failed_repair");
  if (failures >= MAX_FAILED_REPAIRS) return answer("stop", "failed_repair_limit");
  return isNew("claim", claim) && unsuccessful.at(-1).outcome !== "no_progress"
    ? answer("continue", "new_claim") : answer("stop", "no_new_evidence");
}

function repairEntry(record, invariant, sameAs) {
  let entry = findRepair(record.repairs, invariant);
  const linked = isText(sameAs) ? findRepair(record.repairs, sameAs) : null;
  if (isText(sameAs) && !linked) return null;
  if (linked && entry && linked !== entry) {
    combineRepairs(linked, entry);
    record.repairs = record.repairs.filter((other) => other !== entry);
  }
  if (linked) {
    entry = linked;
    if (entry.invariant !== invariant && !entry.aliases.includes(invariant)) entry.aliases.push(invariant);
  }
  if (!entry) {
    entry = { invariant, aliases: [], budget: null, attempts: [], handoffs: [] };
    record.repairs.push(entry);
  }
  return entry;
}

// ---------------------------------------------------------------------------
// Attempts and ceilings
// ---------------------------------------------------------------------------

const usedBy = (ledger) => ledger.actual + ledger.reserved + ledger.uncertain;

function isLedger(ledger) {
  return isObject(ledger) && isText(ledger.id) && ["calls", "spend"].includes(ledger.unit) && isCount(ledger.revision) &&
    ["limit", "actual", "reserved", "uncertain"].every((field) => ledger[field] == null || isCount(ledger[field]));
}

/** Moves one attempt's call and spend between usage columns of its own ledgers. */
function charge({ ledgers, effects }, attempt, { call = attempt.cost.call, spend = attempt.cost.spend }) {
  const bound = attempt.ledgers.map((id) => ledgers.find((ledger) => ledger.id === id));
  if (!bound.every(Boolean)) return hold("ledger_missing");
  for (const ledger of bound) {
    const isCalls = ledger.unit === "calls";
    const from = isCalls ? { status: attempt.cost.call, amount: 1 } : attempt.cost.spend;
    const to = isCalls ? { status: call, amount: 1 } : spend;
    if (CHARGED.has(from.status)) ledger[from.status] -= from.amount;
    if (CHARGED.has(to.status)) ledger[to.status] += to.amount;
    if (isCount(ledger.limit) && usedBy(ledger) > ledger.limit) {
      effects.push({ type: "ceiling_overrun", ledger: ledger.id, used: usedBy(ledger), limit: ledger.limit });
    }
  }
  attempt.cost = { call, spend };
  return undefined;
}

/** Charges a contacted attempt: known spend is actual, otherwise its full bound stays uncertain. */
function chargeContacted(context, attempt, spend) {
  if (spend != null && !isCount(spend)) return hold("spend_invalid");
  const recorded = attempt.cost.spend;
  if (recorded.status === "actual") {
    if (spend != null && spend !== recorded.amount) return hold("cost_already_recorded");
    return charge(context, attempt, { call: "actual" });
  }
  const next = isCount(spend) ? { status: "actual", amount: spend }
    : isCount(attempt.maxSpend) ? { status: "uncertain", amount: attempt.maxSpend } : UNKNOWN_SPEND;
  return charge(context, attempt, { call: "actual", spend: next });
}

function seatHold(record, round, seat, lineage) {
  if (!seat) return hold("seat_unknown");
  if (TERMINAL_ROUNDS.has(round.state)) return hold("round_closed");
  if (round.closing) return hold("round_closing");
  if (round.state === "escalated") return hold("round_escalated");
  if (seat.state === "valid") return hold("seat_already_valid");
  if (round.seats.some((other) => other !== seat && [other.occupant, ...other.replaced].includes(lineage))) {
    return hold("lineage_already_seated");
  }
  const independence = judgeIndependence(record, lineage, round.subject);
  return independence.eligible ? null : hold(independence.reason);
}

function ceilingReason(ledger, maxSpend) {
  const amount = ledger.unit === "calls" ? 1 : maxSpend;
  if (!isCount(amount)) return "spend_unbounded";
  if (!isCount(ledger.limit)) return "limit_unknown";
  if (![ledger.actual, ledger.reserved, ledger.uncertain].every(isCount)) return "usage_unknown";
  return ledger.limit - usedBy(ledger) < amount ? "ceiling_exceeded" : null;
}

/** Reserves one call, and one spend bound, immediately before that attempt's own contact. */
function reserveAttempt({ record, ledgers, effects }, spec, round = null) {
  const seat = round?.seats.find((entry) => entry.number === spec?.seat) ?? null;
  const role = spec?.role ?? (round ? "critic" : undefined);
  const assignment = round ? `${round.id}/seat-${spec?.seat}` : spec?.assignment;
  if (![spec?.id, spec?.intent, spec?.lineage, role, assignment].every(isText)) return hold("attempt_incomplete");
  const maxSpend = isCount(spec.maxSpend) ? spec.maxSpend : null;
  const identity = { id: spec.id, intent: spec.intent, lineage: spec.lineage, role, assignment, maxSpend };

  const earlier = record.attempts.find((attempt) => attempt.id === spec.id || attempt.intent === spec.intent);
  if (earlier) {
    return Object.keys(identity).every((key) => earlier[key] === identity[key]) ? undefined : hold("attempt_id_reused");
  }
  if (round && role !== "critic") return hold("seat_requires_critic");
  if (!round && role === "critic") return hold("critic_requires_round");
  const blocked = round ? seatHold(record, round, seat, spec.lineage) : null;
  if (blocked) return blocked;

  const reasons = ledgers.map((ledger) => ({ reason: ceilingReason(ledger, maxSpend), ledger: ledger.id }))
    .filter((entry) => entry.reason);
  for (const id of new Set([...listOf(round?.ceilings), ...listOf(spec.ceilings)])) {
    if (!ledgers.some((ledger) => ledger.id === id)) reasons.push({ reason: "ledger_missing", ledger: id });
  }
  const unsettled = record.attempts.find((attempt) => attempt.assignment === assignment && OPEN_ATTEMPTS.has(attempt.state));
  if (unsettled) {
    const reason = unsettled.state === "uncertain" ? "delivery_uncertain" : "attempt_in_progress";
    reasons.push({ reason, attemptId: unsettled.id });
  }
  if (reasons.length > 0) {
    const primary = reasons.find((entry) => entry.reason === "ceiling_exceeded") ?? reasons[0];
    return hold(primary.reason, { reasons });
  }

  for (const ledger of ledgers) ledger.reserved += ledger.unit === "calls" ? 1 : maxSpend;
  record.attempts.push({
    ...identity,
    roundId: round?.id ?? null,
    seat: seat?.number ?? null,
    subject: round ? round.subject : spec.subject ?? null,
    responsibility: seat ? seat.question : spec.responsibility ?? null,
    coverage: seat ? [...seat.coverage] : [...listOf(spec.coverage)],
    required: Boolean(seat) || spec.required !== false,
    state: "reserved",
    ledgers: ledgers.map((ledger) => ledger.id),
    cost: { call: "reserved", spend: maxSpend === null ? UNKNOWN_SPEND : { status: "reserved", amount: maxSpend } },
  });
  if (seat && seat.occupant !== spec.lineage) {
    if (seat.occupant) seat.replaced.push(seat.occupant);
    seat.occupant = spec.lineage;
  }
  effects.push({ type: "contact_attempt", attemptId: spec.id });
  return undefined;
}

// ---------------------------------------------------------------------------
// Rounds (D07)
// ---------------------------------------------------------------------------

function roundAt(record, roundId) {
  return roundId ? record.rounds.find((round) => round.id === roundId)
    : record.rounds.find((round) => !TERMINAL_ROUNDS.has(round.state));
}

function attemptsOpenIn(record, round) {
  return record.attempts.filter((attempt) => attempt.roundId === round.id && OPEN_ATTEMPTS.has(attempt.state));
}

function finishRound(round, state) {
  round.state = state;
  round.missingSeats = round.seats.filter((seat) => seat.state !== "valid").map((seat) => seat.number);
  if (round.closing) round.closedBy = round.closing;
  round.closing = null;
}

/** Moves a round to its terminal state once its seats and deliveries allow it. */
function progressRound({ record, effects }, round) {
  if (TERMINAL_ROUNDS.has(round.state)) return;
  const open = attemptsOpenIn(record, round).length > 0;
  const covered = round.seats.every((seat) => seat.state === "valid");
  if (covered && !(round.closing && open)) finishRound(round, "complete");
  else if (round.closing && !open) finishRound(round, round.state === "reserved" ? "released" : "closed_incomplete");
  else if (round.state === "reserved" && !open) effects.push({ type: "round_releasable", roundId: round.id });
}

/** Blocks unsent seats at once; contacted seats settle before the round closes. */
function closeRound(context, kind) {
  const round = roundAt(context.record);
  if (!round) return;
  if (round.closing !== "superseded") round.closing = kind;
  progressRound(context, round);
  if (TERMINAL_ROUNDS.has(round.state)) return;
  for (const attempt of attemptsOpenIn(context.record, round)) {
    const type = attempt.state === "reserved" ? "withhold_or_reconcile_contact" : "await_settlement";
    context.effects.push({ type, attemptId: attempt.id });
  }
}

function isRoundDefinition(spec) {
  return isObject(spec) && ["subject", "base", "scope", "completion"].every((field) => isKnown(spec[field])) &&
    Array.isArray(spec.dependencies) && Array.isArray(spec.ceilings) && Array.isArray(spec.seats) && spec.seats.length > 0 &&
    spec.seats.every((seat) => isObject(seat) && isText(seat.question) &&
      Array.isArray(seat.coverage) && seat.coverage.length > 0 && seat.coverage.every(isText));
}

function nextRoundHold(record, subject, decisionRef) {
  if (roundAt(record)) return hold("round_unfinished");
  if (record.attempts.some((attempt) => attempt.roundId && OPEN_ATTEMPTS.has(attempt.state))) {
    return hold("predecessor_unreconciled");
  }
  if (!isCount(record.unresolvedUse)) return hold("history_unknown");
  if (roundsUsed(record) >= MAX_ROUNDS) {
    return hold(record.consumedOrdinals.length >= MAX_ROUNDS ? "rounds_exhausted" : "history_ambiguous");
  }
  const owed = record.directions.filter((entry) => !isText(entry.decisionRef)).map((entry) => entry.id);
  if (owed.length > 0) return hold("owner_direction_owed", { rejections: owed });
  if (record.stopped) return hold("owner_stop_in_effect");
  // Early acceptance stops; an unfavorable result is not shopped around.
  const assessed = record.rounds.some((round) => round.state === "complete" && sameJson(round.subject, subject));
  return assessed && !isText(decisionRef) ? hold("subject_already_assessed") : null;
}

function judgmentHold(record, attempt, judgment) {
  if (!isObject(judgment) || !isText(judgment.id)) return hold("judgment_incomplete");
  if (judgment.lineage !== attempt.lineage) return hold("judgment_lineage_mismatch");
  if (!VERDICTS[attempt.role].includes(judgment.verdict)) return hold("verdict_invalid");
  if (!isKnown(attempt.subject)) return hold("subject_unknown");
  if (judgment.subject !== undefined && !sameJson(judgment.subject, attempt.subject)) return hold("judgment_subject_mismatch");
  if (record.judgments.some((entry) => entry.attemptId === attempt.id)) return hold("attempt_already_reported");
  const ids = listOf(judgment.findings).map((finding) => finding?.id);
  if (!ids.every(isText) || new Set(ids).size !== ids.length ||
      record.findings.some((finding) => ids.includes(finding.id))) return hold("finding_invalid");
  if (judgment.continuationRef != null && !record.judgments.some((entry) =>
    entry.id === judgment.continuationRef && entry.lineage === judgment.lineage)) return hold("continuation_invalid");
  return null;
}

/** Joins a recorded judgment to its original round, whatever state that round is in. */
function joinRound(context, judgment) {
  const { record, effects } = context;
  const round = roundAt(record, judgment.roundId);
  const seat = round.seats.find((entry) => entry.number === judgment.seat);
  const rejected = judgment.verdict === "reject";
  if (!record.consumedOrdinals.includes(round.ordinal)) {
    record.consumedOrdinals = [...record.consumedOrdinals, round.ordinal].sort((a, b) => a - b);
  }
  if (rejected) record.directions.push({ id: judgment.id, decisionRef: null });
  if (TERMINAL_ROUNDS.has(round.state)) {
    judgment.late = true;
    return;
  }
  if (seat.state !== "valid") {
    const full = judgment.complete && seat.coverage.every((duty) => judgment.coverage.includes(duty));
    seat.state = full ? "valid" : "incomplete";
    if (full) Object.assign(seat, { occupant: judgment.lineage, judgmentId: judgment.id });
  }
  if (round.state === "reserved") round.state = "consumed";
  const waiting = round.seats.filter((entry) => entry.state !== "valid").map((entry) => entry.number);
  if (rejected && !round.closing && waiting.length > 0) {
    round.state = "escalated";
    effects.push({ type: "pause_undispatched_seats", roundId: round.id, seats: waiting });
  }
  progressRound(context, round);
}

// ---------------------------------------------------------------------------
// Event handlers: mutate the draft, or return a named hold
// ---------------------------------------------------------------------------

const HANDLERS = {
  reserve_round(context) {
    const { record, event } = context;
    const { round: spec, attempt, decisionRef } = event;
    if (!isRoundDefinition(spec) || !isObject(attempt)) return hold("round_definition_incomplete");
    const earlier = record.attempts.find((entry) => entry.id === attempt.id);
    if (earlier) {
      const original = earlier.roundId && roundAt(record, earlier.roundId);
      return original && sameJson(original.subject, spec.subject)
        ? reserveAttempt(context, attempt, original) : hold("attempt_id_reused");
    }
    const blocked = nextRoundHold(record, spec.subject, decisionRef);
    if (blocked) return blocked;
    const round = {
      id: `${record.id}/round-${record.rounds.length + 1}`,
      ordinal: roundsUsed(record) + 1,
      state: "reserved",
      closing: null,
      subject: spec.subject,
      base: spec.base,
      dependencies: spec.dependencies,
      scope: spec.scope,
      completion: spec.completion,
      ceilings: spec.ceilings,
      seats: spec.seats.map((seat, index) => ({
        number: index + 1,
        question: seat.question,
        scope: seat.scope ?? spec.scope,
        coverage: [...seat.coverage],
        occupant: null,
        replaced: [],
        state: "pending",
        judgmentId: null,
      })),
    };
    record.rounds.push(round);
    return reserveAttempt(context, attempt, round);
  },

  reserve_attempt(context) {
    const { record, event } = context;
    if (!isObject(event.attempt)) return hold("attempt_incomplete");
    if (event.attempt.seat === undefined) return reserveAttempt(context, event.attempt);
    const earlier = record.attempts.find((entry) => entry.id === event.attempt.id);
    const round = roundAt(record, event.roundId ?? earlier?.roundId);
    return round ? reserveAttempt(context, event.attempt, round) : hold("round_unknown");
  },

  contact(context, attempt) {
    if (attempt.state === "settled") return attempt.cost.call === "actual" ? undefined : hold("contact_contradicts_settlement");
    if (attempt.state === "reserved") attempt.state = "contacted";
    return charge(context, attempt, { call: "actual" });
  },

  uncertain(context, attempt) {
    if (attempt.state === "settled") return hold("attempt_already_settled");
    if (attempt.state === "uncertain") return undefined;
    const { call, spend } = attempt.cost;
    attempt.state = "uncertain";
    context.effects.push({ type: "reconcile_delivery", attemptId: attempt.id });
    return charge(context, attempt, {
      call: call === "actual" ? "actual" : "uncertain",
      spend: spend.status === "reserved" ? { ...spend, status: "uncertain" } : spend,
    });
  },

  settle(context, attempt) {
    const { contacted, spend, evidenceRef } = context.event;
    if (typeof contacted !== "boolean") return hold("contact_fact_missing");
    const { cost } = attempt;
    if (attempt.state === "settled") {
      const agrees = cost.call === (contacted ? "actual" : "returned") &&
        (spend == null || (cost.spend.status === "actual" && cost.spend.amount === spend));
      return agrees ? undefined : hold("attempt_already_settled");
    }
    if (attempt.state === "uncertain" && !isText(evidenceRef)) return hold("reconciliation_evidence_required");
    if (!contacted && cost.call === "actual") return hold("contact_already_confirmed");
    if (!contacted && spend) return hold("no_contact_has_no_cost");
    const blocked = contacted ? chargeContacted(context, attempt, spend)
      : charge(context, attempt, { call: "returned", spend: { status: "returned", amount: 0 } });
    if (blocked) return blocked;
    attempt.state = "settled";
    if (attempt.roundId) progressRound(context, roundAt(context.record, attempt.roundId));
    return undefined;
  },

  result(context, attempt) {
    const { record, event, effects } = context;
    const { judgment: report, spend } = event;
    if (!Object.hasOwn(VERDICTS, attempt.role)) return hold("attempt_is_not_a_judgment");
    const known = isObject(report) && record.judgments.find((entry) => entry.id === report.id);
    if (known) {
      return known.attemptId === attempt.id && known.lineage === report.lineage && known.verdict === report.verdict &&
        known.complete === (report.complete === true) ? undefined : hold("judgment_id_reused");
    }
    const blocked = judgmentHold(record, attempt, report) ?? chargeContacted(context, attempt, spend);
    if (blocked) return blocked;
    attempt.state = "settled";
    const judgment = {
      id: report.id,
      attemptId: attempt.id,
      roundId: attempt.roundId,
      seat: attempt.seat,
      subjectIdentity: attempt.subject,
      responsibility: attempt.responsibility,
      lineage: attempt.lineage,
      coverage: Array.isArray(report.coverage) ? report.coverage : [...attempt.coverage],
      verdict: report.verdict,
      complete: report.complete === true,
      conditions: listOf(report.conditions),
      findings: listOf(report.findings).map((finding) => finding.id),
      continuationRef: report.continuationRef ?? null,
      late: false,
    };
    record.judgments.push(judgment);
    for (const finding of listOf(report.findings)) {
      record.findings.push({
        id: finding.id,
        judgmentId: judgment.id,
        raisedBy: judgment.lineage,
        requiredJudge: attempt.required,
        material: finding.material !== false,
        duties: listOf(finding.duties).length > 0 ? finding.duties : [...judgment.coverage],
        disposition: null,
        evidence: null,
        concurrence: null,
      });
    }
    const unfavorable = !FAVORABLE.has(judgment.verdict);
    if (attempt.roundId) joinRound(context, judgment);
    if (unfavorable) {
      const type = ["reject", "blocking"].includes(judgment.verdict) ? "notify_owner" : "return_to_producer";
      effects.push({ type, judgmentId: judgment.id });
    }
    if (unfavorable || listOf(report.findings).some((finding) => finding.material !== false)) {
      if (judgment.late || record.resolution) effects.push({ type: "reopen_reliance", judgmentId: judgment.id });
      if (record.resolution) record.resolution.reopened = true;
    }
    return undefined;
  },

  cost(context, attempt) {
    const { spend } = context.event;
    if (attempt.state !== "settled") return hold("attempt_unsettled");
    if (!isCount(spend)) return hold("spend_invalid");
    if (attempt.cost.call === "returned") return hold("no_contact_has_no_cost");
    return chargeContacted(context, attempt, spend);
  },

  release_round({ record, event }) {
    const round = roundAt(record, event.roundId);
    if (!round) return hold("round_unknown");
    if (round.state === "released") return undefined;
    if (round.state !== "reserved") return hold("round_already_consumed");
    if (attemptsOpenIn(record, round).length > 0) return hold("delivery_unsettled");
    finishRound(round, "released");
    return undefined;
  },

  subject_changed(context) {
    const { record, event } = context;
    if (!isKnown(event.subject)) return hold("subject_unknown");
    const round = roundAt(record);
    if (!round || sameJson(round.subject, event.subject)) return undefined;
    round.supersededBy = event.subject;
    closeRound(context, "superseded");
    return undefined;
  },

  owner_stop(context) {
    const { record, event } = context;
    if (!isText(event.decisionRef)) return hold("owner_decision_required");
    record.stopped ??= { decisionRef: event.decisionRef };
    closeRound(context, "stopped");
    return undefined;
  },

  owner_resolve(context) {
    const { record, event } = context;
    if (!isText(event.decisionRef)) return hold("owner_decision_required");
    if (record.resolution?.decisionRef === event.decisionRef) return undefined;
    record.resolution = { decisionRef: event.decisionRef, subject: event.subject ?? null, reopened: false };
    closeRound(context, "stopped");
    return undefined;
  },

  /** One decision lifts one thing: a stop, or the pause after a rejection. */
  owner_resume({ record, event, effects }) {
    if (!isText(event.decisionRef)) return hold("owner_decision_required");
    if (record.resumed.includes(event.decisionRef)) return undefined;
    const round = roundAt(record);
    if (round?.closing === "superseded") return hold("superseded_round_cannot_resume");
    // An owner resolution is a separate decision, so it stays; a later objection can still reopen it.
    if (round?.closing === "stopped") [round.closing, record.stopped] = [null, null];
    else if (record.stopped) record.stopped = null;
    else if (round?.state === "escalated") round.state = "consumed";
    else return hold("nothing_to_resume");
    record.resumed.push(event.decisionRef);
    if (round) {
      const type = round.state === "escalated" ? "cohort_still_paused" : "seats_available";
      effects.push({ type, roundId: round.id });
    }
    return undefined;
  },

  owner_direction({ record, event }) {
    if (!isText(event.decisionRef)) return hold("owner_decision_required");
    const entry = record.directions.find((direction) => direction.id === event.rejection);
    if (!entry) return hold("rejection_unknown");
    if (event.authorizesNextRound !== true) return hold("next_round_not_authorized");
    entry.decisionRef ??= event.decisionRef;
    return undefined;
  },

  raise_ceiling({ ledgers, event }) {
    if (!isText(event.decisionRef)) return hold("owner_decision_required");
    const ledger = ledgers.find((entry) => entry.id === event.ledger);
    if (!ledger) return hold("ledger_missing");
    if (listOf(ledger.extensions).includes(event.decisionRef)) return undefined;
    if (!isCount(event.limit) || (isCount(ledger.limit) && event.limit <= ledger.limit)) return hold("ceiling_not_raised");
    ledger.limit = event.limit;
    ledger.extensions = [...listOf(ledger.extensions), event.decisionRef];
    return undefined;
  },

  finding({ record, event }) {
    const finding = record.findings.find((entry) => entry.id === event.findingId);
    if (!finding) return hold("finding_unknown");
    if (!DISPOSITIONS.has(event.disposition)) return hold("disposition_invalid");
    finding.disposition = event.disposition;
    finding.evidence = event.evidence ?? null;
    finding.concurrence = event.concurrence ?? null;
    return undefined;
  },

  contribution({ record, event }) {
    const entry = event.contribution;
    if (!isObject(entry) || !isText(entry.lineage) || !isKnown(entry.subject) ||
        !(DISQUALIFYING.has(entry.kind) || entry.kind === "advised" || entry.inheritedContext === true)) {
      return hold("contribution_invalid");
    }
    if (!Array.isArray(record.contributions)) return hold("contribution_history_unknown");
    if (!record.contributions.some((known) => sameJson(known, entry))) record.contributions.push(entry);
    return undefined;
  },

  repair({ record, event }) {
    if (!isText(event.invariant) || !isText(event.attemptId) || !REPAIR_OUTCOMES.has(event.outcome)) {
      return hold("repair_incomplete");
    }
    if (!Array.isArray(record.repairs)) return hold("repair_history_unknown");
    const entry = repairEntry(record, event.invariant, event.sameInvariantAs);
    if (!entry) return hold("invariant_unknown");
    const known = listOf(entry.attempts).find((attempt) => attempt.id === event.attemptId);
    if (known) return known.outcome === event.outcome ? undefined : hold("repair_attempt_reused");
    const text = (value) => (isText(value) ? value : null);
    entry.attempts = [...listOf(entry.attempts), {
      id: event.attemptId,
      outcome: event.outcome,
      claim: text(event.claim),
      premise: text(event.premise),
      check: text(event.check),
    }];
    if (isCount(event.budget)) entry.budget = isCount(entry.budget) ? Math.min(entry.budget, event.budget) : event.budget;
    return undefined;
  },

  handoff({ record, event }) {
    if (![event.id, event.invariant, event.question, event.from, event.to].every(isText)) return hold("handoff_incomplete");
    if (!Array.isArray(record.repairs)) return hold("repair_history_unknown");
    const entry = repairEntry(record, event.invariant);
    if (listOf(entry.handoffs).some((handoff) => handoff.id === event.id)) return undefined;
    const { id, question, evidence = null, from, to } = event;
    entry.handoffs = [...listOf(entry.handoffs), { id, question, evidence, from, to }];
    return undefined;
  },

  merge({ record, event }) {
    const others = listOf(event.sources);
    if (!others.every((source) => isObject(source) && isObject(source.record))) return hold("source_record_invalid");
    if (others.some((source) => source.expectedRevision !== source.record.revision)) return hold("revision_conflict");
    const originals = [structuredClone(record), ...others.map((source) => source.record)];
    const combined = inherit(event.id, originals);
    if (!combined.ok) return hold(combined.reason);
    const { revision } = record;
    for (const key of Object.keys(record)) delete record[key];
    Object.assign(record, combined.record, { revision });
    const retired = originals.filter((source) => source.id !== event.id).map((source) => ({
      expectedRevision: source.revision,
      record: { ...source, revision: source.revision + 1, mergedInto: event.id },
    }));
    return { sources: retired };
  },
};

const ATTEMPT_EVENTS = new Set(["contact", "uncertain", "settle", "result", "cost"]);

/** Applies one event, or returns the inputs unchanged with a named reason. */
export function advance({ record, ledgers = [], event, expectedRevision } = {}) {
  const refuse = (reason, extra = {}) => ({ ...extra, ok: false, reason, changed: false, record, ledgers, effects: [] });
  if (!isObject(record) || !isText(record.id) || !isCount(record.revision)) return refuse("record_invalid");
  if (!Array.isArray(ledgers) || !ledgers.every(isLedger) ||
      new Set(ledgers.map((ledger) => ledger.id)).size !== ledgers.length) return refuse("ledger_invalid");
  const expected = isObject(expectedRevision) ? expectedRevision : { record: expectedRevision };
  const stale = [
    ...(expected.record === record.revision ? [] : [record.id]),
    ...ledgers.filter((ledger) => expected.ledgers?.[ledger.id] !== ledger.revision).map((ledger) => ledger.id),
  ];
  if (stale.length > 0) return refuse("revision_conflict", { stale });
  if (record.mergedInto) return refuse("record_merged", { mergedInto: record.mergedInto });
  if (!isObject(event) || !Object.hasOwn(HANDLERS, event.type)) return refuse("event_unsupported");

  // Defaults never claim history: absent lists of use, contributions or repairs stay unknown.
  const before = { ...emptyRecord(record.id, null), ...record };
  let context;
  try {
    context = {
      record: structuredClone(before),
      ledgers: structuredClone(ledgers),
      event: structuredClone(event),
      effects: [],
    };
  } catch {
    return refuse("input_not_plain_data");
  }
  const attempt = context.record.attempts.find((entry) => entry.id === context.event.attemptId);
  if (ATTEMPT_EVENTS.has(event.type) && !attempt) return refuse("attempt_unknown");
  const { reason, ...extra } = HANDLERS[event.type](context, attempt) ?? {};
  if (reason) return refuse(reason, extra);

  const recordChanged = !sameJson(context.record, before);
  const nextLedgers = context.ledgers.map((ledger, index) =>
    (sameJson(ledger, ledgers[index]) ? ledgers[index] : { ...ledger, revision: ledger.revision + 1 }));
  const changed = recordChanged || nextLedgers.some((ledger, index) => ledger !== ledgers[index]);
  const nextRecord = recordChanged ? { ...context.record, revision: record.revision + 1 } : record;
  return {
    ...extra,
    ok: true,
    reason: changed ? "applied" : "no_change",
    changed,
    record: nextRecord,
    ledgers: changed ? nextLedgers : ledgers,
    // A repeated event must never trigger a second contact.
    effects: changed ? context.effects : [],
    nextRevision: {
      record: nextRecord.revision,
      ledgers: Object.fromEntries(nextLedgers.map((ledger) => [ledger.id, ledger.revision])),
    },
  };
}

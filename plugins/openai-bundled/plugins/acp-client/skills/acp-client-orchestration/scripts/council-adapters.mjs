// Adapters between Council packets, the obligation evaluator (council-obligations)
// and the judgment record (council-judgment). Pure: this file imports nothing,
// reads nothing, contacts nobody and stores nothing. The caller passes in the two
// modules, the parsed contract and the existing version 3 and version 1 checkers.
//
// Provenance follows the channel. Packet content is only ever `declared`; only the
// `host` or `trusted` argument supplies trusted facts. No result authorizes a dispatch.
//
// host (rounds)  { shared, assignments: { [assignmentId]: entry } }; each entry, like
//                `shared`, may hold { trusted, record, recordTrusted, subjects, ledgers,
//                attempt, selection }. An assignment's own values win.
// subjects       [{ id, proposal?, identity }]. Joins the text IDs used by the evaluator
//                to the exact subject stored in the record. A candidate row has its
//                digest as `id`. A proposal row has the version as `id` and the proposal
//                ID as `proposal`. Give identities a stable `subject` name, so that work
//                on an earlier version still counts against a judge.

export const ROUND_VERSION = 4;
export const BOOTSTRAP_SCHEMA_V2 = "council-bootstrap/2";
export const HANDOFF_SCHEMA_V2 = "council-handoff/2";
export const BUDGET_SCHEMA_V2 = "council-budget/2";

// Entry hints for ROLES[role].takes. A hint never blocks a sufficient direct brief.
export const ROLE_ENTRY_HINTS = Object.freeze({
  architect: Object.freeze(["task", "investigation", "plan"]),
  workhorse: Object.freeze(["task", "brief", "slice", "plan", "design"]),
  "code-reviewer": Object.freeze(["diff", "branch", "commit", "files", "candidate"]),
});

const COUNCIL_ROLES = ["investigator", "planner", "critic", "architect", "workhorse", "code-reviewer"];
const JUDGES = new Set(["critic", "code-reviewer"]);
const FAVORABLE = new Set(["accept", "approve"]);
const RESERVATIONS = new Set(["reserve_round", "reserve_attempt"]);
const OWN_WORK = new Set(["read", "write_own_document", "write_own_report"]);
const EFFECT_KINDS = new Set([...OWN_WORK, "product_write", "external"]);
const ACP_UNSUPPORTED = new Set(["integration", "main_shell", "build", "install", "publish"]);
const LEGACY_OUTCOMES = new Set(["investigate", "plan", "implement"]);
const MAX_ENVELOPE_BYTES = 2000;

const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
const object = value => isObject(value) ? value : {};
const array = value => Array.isArray(value) ? value : [];
const records = value => array(value).map(object);
const text = value => typeof value === "string" && value.trim() !== "";
const isCount = value => Number.isSafeInteger(value) && value >= 0;
const unique = values => [...new Set(values)];
const pick = (value, fields) => Object.fromEntries(fields.filter(field => Object.hasOwn(object(value), field)).map(field => [field, value[field]]));
const unknownFields = (value, known, label) => Object.keys(object(value)).filter(key => !known.includes(key)).map(key => `${label}.${key}`);
const stable = value => JSON.stringify(value, (_key, item) => isObject(item)
  ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : item);

function versionHold({ subject, found, required, extra }) {
  return { ...extra, ok: false, held: true, readyToClose: false, dispatchBlocked: true, dispatchAuthorized: false,
    found: found ?? null, requiredVersion: required,
    errors: [...array(extra?.errors), `${subject}: ${required} is required here. Nothing was converted or dropped.`] };
}

const contractReady = ({ obligations, contract }) => typeof obligations?.deriveDuties === "function"
  && obligations.deriveDuties({ contract, facts: {} })?.ok === true;

// ---------------------------------------------------------------------------
// Evaluator <-> judgment record
// ---------------------------------------------------------------------------

/** Seat coverage for one duty: "P05.b/premise" in the evaluator, "P05.b:premise" in the record. */
export const judgmentDutyId = dutyId => String(dutyId).replace("/", ":");

const LEDGER_REASONS = { ceiling_exceeded: "ceiling_exhausted", limit_unknown: "usage_unknown", usage_unknown: "usage_unknown",
  ledger_missing: "usage_unknown", ledger_invalid: "usage_unknown" };
const RECORD_REASONS = { attempt_in_progress: "delivery_uncertain", event_unsupported: "intent_unsupported",
  rounds_exhausted: "round_limit_reached", history_ambiguous: "history_unknown",
  round_unfinished: "predecessor_unfinished", predecessor_unreconciled: "predecessor_unfinished",
  owner_direction_owed: "owner_direction_required", round_escalated: "owner_direction_required",
  subject_already_assessed: "owner_direction_required", owner_stop_in_effect: "round_stopped" };

// Any reason without an entry keeps its own name, which the evaluator holds as uncertain.
function evaluatorReason(result, { record, ledgers, event }) {
  const reason = result?.reason;
  if (Object.hasOwn(LEDGER_REASONS, reason)) {
    const id = records(result.reasons).find(entry => entry.reason === reason)?.ledger;
    const unit = records(ledgers).find(ledger => ledger.id === id)?.unit;
    return `${unit === "spend" ? "spend" : "call"}_${LEDGER_REASONS[reason]}`;
  }
  if (reason === "round_closing" || reason === "round_closed") {
    const rounds = records(record?.rounds);
    const round = text(event.roundId) ? rounds.find(item => item.id === event.roundId) : rounds.at(-1);
    return [round?.closing, round?.closedBy].includes("stopped") ? "round_stopped" : "round_superseded";
  }
  return Object.hasOwn(RECORD_REASONS, reason) ? RECORD_REASONS[reason] : reason ?? "unnamed";
}

// An objection or finding filed on the whole sub-obligation also bears on each of its
// premises. A favorable one does not, so it can never cover a premise it did not name.
function withGeneralObjections(record, general, specific) {
  if (general === specific) return record;
  return { ...record,
    findings: array(record.findings).map(item => array(item?.duties).includes(general)
      ? { ...item, duties: [...item.duties, specific] } : item),
    judgments: array(record.judgments).map(item => isObject(item) && !FAVORABLE.has(item.verdict)
      && [item.responsibility, item.coverage].flat().includes(general)
      ? { ...item, coverage: [...array(item.coverage), specific] } : item) };
}

// The record reports an objection only through `favorable`, which is also false when a
// review is simply absent. The evaluator must tell these apart: only absence can be excepted.
function standingObjections(record, identity, dutyId) {
  const scope = item => [item.responsibility, item.coverage].flat().filter(text);
  const bears = item => scope(item).some(value => value === dutyId || value.startsWith(`${dutyId}:`));
  const current = records(record.judgments).filter(item => stable(item.subjectIdentity) === stable(identity));
  return current.filter(item => !FAVORABLE.has(item.verdict)
    && (bears(item) || !scope(item).some(value => /^[A-Z]\d{2}\.[a-z]/u.test(value)))
    && !current.some(later => later !== item && text(item.id) && later.continuationRef === item.id
      && later.lineage === item.lineage && later.complete === true && bears(later)));
}

/**
 * Presents the real judgment module in the shape the evaluator calls. `record` must be
 * the trusted record or null. A missing function stays missing, so the evaluator reports
 * it as unsupported. A fact that cannot be established throws or returns an unproven
 * answer; both hold.
 */
export function bridgeJudgment({ judgment, record = null, subjects = [] } = {}) {
  const source = object(judgment);
  // proposal: undefined matches any row, null only candidate rows, text one proposal.
  const identityOf = (id, proposal) => {
    const found = new Map(records(subjects).filter(row => text(id) && row.id === id
      && (proposal === undefined || (row.proposal ?? null) === proposal)).map(row => [stable(row.identity), row.identity]));
    const [identity] = found.values();
    return found.size === 1 && (text(identity) || Object.keys(object(identity)).length > 0) ? identity : undefined;
  };

  const bridge = {
    coverageOf({ record: held, duty, candidate }) {
      const identity = identityOf(candidate, duty.subObligation === "S01.b" ? duty.subject ?? null : null);
      if (identity === undefined) throw new Error("the exact subject is not established");
      const subObligationId = judgmentDutyId(duty.dutyId);
      const view = withGeneralObjections(held, duty.subObligation, subObligationId);
      const result = source.coverageOf({ record: view, candidate: identity,
        duty: { subObligationId, requiredLineages: duty.requiredLineages ?? 0 } });
      const objections = standingObjections(view, identity, subObligationId);
      const openFindings = [...result.openFindings, ...objections
        .filter(item => !result.openFindings.some(finding => finding.judgmentId === item.id))
        .map(item => ({ id: null, judgmentId: item.id ?? null, disposition: null }))];
      // Too few favorable judgments is an absence, reported in `missing`, not an objection.
      const unopposed = result.validLineages.length > 0 && openFindings.length === 0 && !result.missing.includes("unmet_condition");
      return { ...result, openFindings, favorable: openFindings.length === 0 && (result.favorable === true || unopposed) };
    },

    independenceOf({ contributions, judgeLineage, subject }) {
      const identity = identityOf(subject);
      return identity === undefined ? { eligible: false, reason: "subject_unknown" }
        : source.independenceOf({ contributions, judgeLineage, subject: identity });
    },

    // Only a judgment in the trusted record can continue; a supplied object is just a reference.
    // A new subject, when given, must be established and is checked for independence too.
    continuationOf(request) {
      const { judgment: reference, judgeLineage, responsibility, contributions } = request;
      const subject = identityOf(request.subject);
      if (Object.hasOwn(request, "subject") && subject === undefined)
        return { allowed: null, reason: "subject_unknown", addsIndependentLineage: false };
      const id = text(reference) ? reference : reference?.id;
      const found = records(record?.judgments).filter(item => text(id) && item.id === id);
      if (found.length !== 1) return { allowed: null, reason: "earlier_judgment_unknown", addsIndependentLineage: false };
      const result = source.continuationOf({ earlierJudgment: found[0], judgeLineage, responsibility, contributions, subject });
      return result.allowed !== true && /unknown|incomplete/u.test(String(result.reason)) ? { ...result, allowed: null } : result;
    },

    repairStatusOf({ ledger, ...repair }) {
      const result = source.repairStatusOf({ ...repair, ledger: isObject(record) ? record.repairs : ledger });
      if (/unknown/u.test(String(result?.reason))) throw new Error("the repair history is not established");
      return result;
    },

    // A dry run for dispatch. A repeated event changes nothing in the record, so it must
    // not look like permission for a second contact.
    advance({ record: held, ledgers, event, expectedRevision }) {
      const refuse = (reason, sourceReason, extra) => ({ ...extra, ok: false, reason, sourceReason, changed: false, record: held, ledgers, effects: [] });
      if (!RESERVATIONS.has(event?.type)) return refuse("intent_unsupported", "not_a_reservation");
      const result = source.advance({ record: held, ledgers, event, expectedRevision });
      if (result?.ok !== true) return refuse(evaluatorReason(result, { record: held, ledgers, event }), result?.reason, result);
      return result.changed === true ? result : refuse("delivery_uncertain", "already_reserved", result);
    },
  };
  return Object.fromEntries(Object.entries(bridge).filter(([name]) => typeof source[name] === "function"));
}

const SELECTION_STATES = new Set(["chosen", "queued", "shortage", "conflict", "uncertain"]);

/**
 * Turns a selectJudges result into the state the evaluator reads. A result that shows
 * neither a seat nor a named shortage or conflict is uncertain.
 */
export function selectionState({ selection } = {}) {
  if (selection === undefined || selection === null) return undefined;
  const { state, ok, kind, chosen } = object(selection), seats = records(chosen);
  if (text(state)) return { state: SELECTION_STATES.has(state) ? state : "uncertain" };
  if (ok === true && seats.length) return { state: seats.some(seat => seat.status === "queued") ? "queued" : "chosen" };
  if (ok === false && kind === "conflict") return { state: "conflict" };
  return { state: ok === false && kind === "missing" ? "shortage" : "uncertain" };
}

// The record owns contribution history. An unknown history stays unknown.
function withContributions(trusted, record) {
  if (!isObject(record)) return trusted;
  const { contributions, ...rest } = trusted;
  return Array.isArray(record.contributions) ? { ...rest, contributions: [...record.contributions, ...array(contributions)] } : rest;
}

/** Runs the evaluator on one boundary with the real judgment module connected. */
export function evaluateCouncil({ obligations, judgment, contract, boundary, trusted, declared, simulated = false, record = null,
  recordTrusted = false, subjects, ledgers, attempt, selection, demand, modes, safeguards, now } = {}) {
  const held = recordTrusted === true ? record : null;
  const facts = { declared: object(declared), ...(isObject(trusted) ? { trusted: withContributions(trusted, held) } : {}),
    ...(simulated === true ? { simulated: true } : {}) };
  return obligations.evaluateBoundary({ contract, facts, boundary, demand, record, recordTrusted, ledgers, attempt, modes, safeguards, now,
    selection: selectionState({ selection }), judgment: bridgeJudgment({ judgment, record: held, subjects }) });
}

// ---------------------------------------------------------------------------
// Round packets
// ---------------------------------------------------------------------------

/** Meaning of an existing version 3 planner code in the contract's terms. */
export function legacyReasonCode({ role, code } = {}) {
  if (code === "ROLE_NOT_ENABLED_THIS_TURN") return { kind: "hold", reasonCode: "G03.b:prohibited" };
  if (["NO_ELIGIBLE_SEAT", "INSUFFICIENT_ELIGIBLE_COVERAGE"].includes(code))
    return { kind: "hold", reasonCode: JUDGES.has(role) ? "G05.b:missing" : "G03.a:missing" };
  // Zero demand says nothing about whether a duty exists.
  if (["ZERO_DEMAND", "ZERO_DEMAND_ZERO_CAPACITY"].includes(code)) return { kind: "no_assignment_proposed", reasonCode: null };
  return { kind: code === "MAIN_EXECUTES_ROLE" ? "route" : "unmapped", reasonCode: null };
}

const ROUND_FIELDS = ["version", "outcome", "rationale", "complexity", "complexityReason", "consequence", "consequenceReason", "sensitivity",
  "sensitivityReason", "assignments", "targets", "demand", "declared", "claims", "requests", "mandatoryRules", "threadId", "turnId", "grant", "comparison",
  "requiredChecks", "parentExceptions", "recovery", "completion", "continuity", "seatFailures", "migratedFrom"];
const ASSIGNMENT_FIELDS = ["id", "role", "purpose", "acceptance", "scope", "dependsOn", "reviews", "output", "destination", "effects",
  "performs", "stableRead", "consequence", "optional", "contribution", "declared"];
const DECLARED_LISTS = ["matches", "disputes", "evidence", "requiredDecisions", "deliveries", "independenceClaims", "assessments", "unsupported"];
const DECLARED_OBJECTS = ["reliance", "repair"];

/**
 * Proposes a version 4 packet from a version 3 one. The original stays valid for the
 * version 3 checker; nothing here makes the proposal executable.
 */
export function migrateRoundV3({ packet } = {}) {
  if (packet?.version !== 3 || !LEGACY_OUTCOMES.has(packet.outcome)) return { ok: false, reason: "representable_version_3_required", packet: null, notes: [] };
  const { version: _version, risk, riskReason, demand, assignments, externalTargets, verification, architectureRequired, ...rest } = packet;
  const notes = ["sensitivity was not stated in version 3; read as unknown"];
  const typed = (effect, id) => {
    if (effect === "read") return { kind: "read" };
    notes.push(`${id}: a legacy ${String(effect)} effect names no target; it stays unclassified`);
    return { kind: "unclassified", legacy: effect };
  };
  return { ok: true, reason: "proposed", notes, packet: { ...rest, version: ROUND_VERSION, migratedFrom: 3,
    consequence: risk ?? "unknown", consequenceReason: riskReason, sensitivity: "unknown",
    demand: { counts: object(demand), duties: [], assignments: [] },
    assignments: records(assignments).map(row => Array.isArray(row.effects)
      ? { ...row, effects: row.effects.map(effect => typed(effect, row.id)) } : { ...row }),
    targets: records(externalTargets).map(({ producerChildId, producerLineageId, ...target }) =>
      ({ ...target, producer: { childId: producerChildId, lineage: producerLineageId } })),
    claims: verification?.present === true ? [{ kind: "verification_present", waivesJudgment: false }] : [],
    requests: architectureRequired === true ? ["architecture"] : [] } };
}

function readRound({ packet, contract }) {
  const enums = object(contract.recordContract?.enums), holds = [], notes = [];
  if (!array(enums.outcomes).includes(packet.outcome)) holds.push("outcome: one contract outcome is required");
  if (!text(packet.rationale)) holds.push("rationale: a reason is required");
  for (const field of ["complexity", "consequence", "sensitivity"])
    if (!array(enums[field]).includes(packet[field])) notes.push(`${field} is not established; read as unknown`);
  const rows = records(packet.assignments), targets = records(packet.targets), ids = [...rows, ...targets].map(item => item.id);
  if (!rows.length) holds.push("assignments: at least one is required");
  if (!ids.every(text) || new Set(ids).size !== ids.length) holds.push("assignments and targets need unique IDs");
  for (const row of rows) {
    if (!COUNCIL_ROLES.includes(row.role)) holds.push(`${row.id}: a council role is required`);
    if (!Array.isArray(row.effects) || !row.effects.length) notes.push(`${row.id}: no effects are stated`);
  }
  // Any producer may be named, not only Main, but every target must be attributed.
  for (const target of targets) if (!text(target.producer?.childId) || !text(target.producer?.lineage) || !isObject(target.artifact))
    holds.push(`${target.id}: an attributed, frozen artifact is required`);
  if (packet.outcome === "operate" && !rows.some(row => records(row.effects).some(effect => effect.kind === "external" && text(effect.name) && text(effect.target))))
    holds.push("effects: operate names each external effect and its target separately");
  const known = new Set([...records(contract.rules), ...records(contract.subObligations)].map(item => item.id));
  return { holds, notes, notEvaluable: array(packet.mandatoryRules).filter(id => !known.has(id)).map(String),
    unrecognized: [...unknownFields(packet, ROUND_FIELDS, "packet"),
      ...rows.flatMap(row => [...unknownFields(row, ASSIGNMENT_FIELDS, `assignment ${row.id}`),
        ...unknownFields(row.declared, [...DECLARED_LISTS, ...DECLARED_OBJECTS], `assignment ${row.id}.declared`)]),
      ...unknownFields(packet.declared, [...DECLARED_LISTS, ...DECLARED_OBJECTS], "packet.declared")] };
}

function declaredFacts(packet, row) {
  const round = object(packet.declared), own = object(row.declared);
  return { operation: { ...pick(row, ["effects", "performs", "stableRead"]), consequence: row.consequence ?? packet.consequence },
    request: { planRequested: array(packet.requests).includes("plan") },
    ...Object.fromEntries(DECLARED_LISTS.map(key => [key, [...array(round[key]), ...array(own[key])]])),
    ...Object.fromEntries(DECLARED_OBJECTS.filter(key => isObject(own[key] ?? round[key])).map(key => [key, own[key] ?? round[key]])) };
}

// Says what ACP can actually stop. Work outside ACP is never reported as host-blocked.
function mediationOf({ contract, boundary, effects }) {
  const outside = unique(records(effects).map(effect => effect.name).filter(name => ACP_UNSUPPORTED.has(name)));
  const label = records(contract.boundaries?.list).find(item => item.id === boundary)?.labelUntilQualified ?? "unknown";
  return { label: outside.length ? "unsupported_by_acp" : label, unsupportedEffects: outside };
}

function evaluateAssignments({ packet, host, boundary, ...engine }) {
  const shared = object(host?.shared);
  const demand = { duties: array(packet.demand?.duties), assignments: records(packet.assignments)
    .map(row => ({ role: row.role, optional: row.optional === true, purpose: row.contribution })) };
  return records(packet.assignments).map(row => {
    const own = object(object(host?.assignments)[row.id]);
    const trusted = isObject(host) ? { ...object(shared.trusted), ...object(own.trusted) } : undefined;
    const evaluation = evaluateCouncil({ ...shared, ...own, ...engine, boundary, trusted, demand, declared: declaredFacts(packet, row) });
    const acting = trusted?.operation;
    const mismatch = isObject(acting) && (acting.role !== row.role || row.output !== undefined && acting.output !== row.output);
    return { assignmentId: row.id, mismatch, mediation: mediationOf({ contract: engine.contract, boundary, effects: [...array(row.effects), ...array(acting?.effects)] }),
      ...pick(evaluation, ["boundary", "result", "would", "primaryCode", "reasonCodes", "notices", "releasePath", "unaffectedWork", "advisory", "tier", "demand", "selection", "applied"]),
      duties: evaluation.duties.filter(duty => duty.status !== "not_applicable")
        .map(duty => pick(duty, ["dutyId", "status", "origin", "resolution", "qualifier", "requiredLineages", "exceptionAvailable"])) };
  });
}

// The existing version 3 planner still owns seat eligibility, width, waves, role intent and
// the assignment graph. It sees this view and nothing else. The view labels every target as
// Main's because that planner accepts no other label; independence is never read from it.
function seatPlanPacket(packet) {
  const level = value => ["low", "medium", "high"].includes(value) ? value : "high";
  const rows = records(packet.assignments), legacy = effect => OWN_WORK.has(object(effect).kind) ? "read" : "write";
  return { ...pick(packet, ["threadId", "turnId", "grant", "comparison", "requiredChecks", "parentExceptions", "recovery", "completion",
    "continuity", "seatFailures"]),
    version: 3, outcome: LEGACY_OUTCOMES.has(packet.outcome) ? packet.outcome : "investigate", rationale: packet.rationale,
    complexity: level(packet.complexity), risk: level(packet.consequence),
    complexityReason: text(packet.complexityReason) ? packet.complexityReason : "not stated",
    riskReason: text(packet.consequenceReason) ? packet.consequenceReason : "not stated",
    architectureRequired: false, verification: { present: true },
    demand: Object.fromEntries(COUNCIL_ROLES.map(role => [role, rows.filter(row => row.role === role).length]).filter(([, count]) => count > 0)),
    assignments: rows.map(row => ({ ...pick(row, ["id", "role", "purpose", "acceptance", "scope"]), dependsOn: row.dependsOn ?? [], reviews: row.reviews ?? [],
      ...(Array.isArray(row.effects) ? { effects: unique(row.effects.map(legacy)) } : {}) })),
    externalTargets: records(packet.targets).map(target => ({ id: target.id, artifact: target.artifact,
      producerChildId: "parent:codex", producerLineageId: target.producer?.lineage })) };
}

function checkRoundV4({ packet, host, boundary = "B02", planSeats, ...engine }) {
  const { contract } = engine, read = readRound({ packet, contract });
  let plan;
  try { plan = planSeats(seatPlanPacket(packet)); } catch { /* reported below */ }
  if (!isObject(plan)) plan = { ok: false, errors: ["seat plan: eligibility and capacity could not be checked"] };
  const assignments = evaluateAssignments({ ...engine, packet, host, boundary });
  const errors = [...read.holds, ...read.notEvaluable.map(id => `mandatoryRules: ${id} is not known, so ${boundary} is not evaluable`),
    ...(plan.ok === true ? [] : array(plan.errors).length ? plan.errors : ["seat plan: held"]),
    ...assignments.filter(item => item.mismatch).map(item => `${item.assignmentId}: the packet and the host disagree on role or output`)];
  const imposed = assignments.filter(item => item.applied?.result !== "allow");
  const results = [...assignments.map(item => item.result), ...(read.notEvaluable.length ? ["not_evaluable"] : []),
    ...(errors.length > read.notEvaluable.length ? ["hold"] : [])];
  const seatCodes = Object.entries(object(plan.coverage)).map(([role, row]) => legacyReasonCode({ role, code: row?.code }).reasonCode).filter(text);
  const blocked = errors.length > 0 || imposed.length > 0;
  // `result` is the contract's answer. `ok` covers only packet, seat and enabled-mode checks.
  return { ok: !blocked, version: ROUND_VERSION, errors, held: blocked, dispatchBlocked: blocked, dispatchAuthorized: false,
    readyToClose: false, closeBlocked: true, advisory: !isObject(host), boundary,
    result: ["refuse", "hold", "not_evaluable"].find(item => results.includes(item)) ?? "allow",
    reasonCodes: unique([...seatCodes, ...assignments.flatMap(item => item.reasonCodes)]),
    notEvaluable: read.notEvaluable, notes: read.notes, unrecognized: read.unrecognized, assignments,
    seats: pick(plan, ["council", "coverage", "waves", "assignments", "roleIntent"]),
    evidenceBoundary: "offline check; refresh live authority, seats and records before any dispatch" };
}

/**
 * One entry for every round version. `checkLegacy(packet)` is the existing checker; its
 * version 3 result is returned as the same object. `planSeats(packet)` is planDemandRound
 * bound to the loaded config.
 */
export function checkRound({ packet, checkLegacy, supportedVersions = [3, ROUND_VERSION], ...context } = {}) {
  const version = packet?.version;
  if (Number.isSafeInteger(version) && version >= ROUND_VERSION) {
    if (version !== ROUND_VERSION || !supportedVersions.includes(version)) return versionHold({ subject: "round packet", found: version, required: `round version ${version}` });
    if (!contractReady(context)) return versionHold({ subject: "round packet", found: version, required: "activation doctrine version 1" });
    return checkRoundV4({ ...context, packet });
  }
  const legacy = checkLegacy(packet);
  return version === 3 && ["explain", "design", "review", "operate"].includes(packet.outcome)
    ? versionHold({ subject: `outcome ${packet.outcome}`, found: 3, required: `round version ${ROUND_VERSION}`, extra: legacy }) : legacy;
}

/** Reports derived duties for a version 3 packet. Keep it apart from the version 3 result. */
export function shadowRound({ packet, host, boundary = "B02", ...engine } = {}) {
  const migrated = migrateRoundV3({ packet });
  if (!migrated.ok || !contractReady(engine)) return { ok: false, shadow: true, reason: migrated.ok ? "activation_doctrine_required" : migrated.reason, assignments: [] };
  return { ok: true, shadow: true, dispatchAuthorized: false, notes: migrated.notes,
    assignments: evaluateAssignments({ ...engine, packet: migrated.packet, host, boundary }) };
}

// ---------------------------------------------------------------------------
// Handoff packets
// ---------------------------------------------------------------------------

const BOOTSTRAP_SHARED = ["taskId", "phaseId", "sourceRevision", "lineageId", "acceptedInputs", "question", "acceptance", "stopRules", "candidateTuples"];
const BOOTSTRAP_FIELDS = ["schema", ...BOOTSTRAP_SHARED, "output", "effects", "destination", "consequence", "ownerAuthorization"];
const ENVELOPE_SHARED = ["phaseId", "sourceRevision", "artifact", "inputs", "status"];
const REQUEST_SHARED = ["role", "preferredTuple", "fallbackTuple", "questions", "requestedCalls", "outputByteCap"];
const CEILING_FIELDS = ["id", "unit", "limit", "actual", "reserved", "uncertain", "revision", "scope"];
const V1_SUCCESSORS = { "council-bootstrap/1": BOOTSTRAP_SCHEMA_V2, "council-handoff/1": HANDOFF_SCHEMA_V2, "council-budget/1": BUDGET_SCHEMA_V2 };

/** Holds a version 1 packet offered for version 4 work; returns null otherwise. */
export function packetVersionHold({ packet, roundVersion } = {}) {
  const required = Object.hasOwn(V1_SUCCESSORS, packet?.schema) ? V1_SUCCESSORS[packet.schema] : null;
  return roundVersion === ROUND_VERSION && required
    ? versionHold({ subject: "version 4 work", found: packet.schema, required, extra: { mayDispatch: false, budgetEffect: "none" } }) : null;
}

// Offline, the live route, consent, grant and custody cannot be seen. They are assumed and
// listed, so the evaluator's answer depends only on what the packet itself states.
const ASSUMED = ["live_grant", "role_enabled", "route_supports_writing", "write_consent", "custody"];
// An owner authorization stated by the packet is a claim, not a decision. Using it is listed too.
const claimsOwner = ({ packet, role }) => text(object(packet.ownerAuthorization).decisionRef) && packet.ownerAuthorization.role === role;
function assumedFacts({ packet, role, effects }) {
  const actor = "assignee", targets = effects.map(effect => effect.target).filter(text), authorization = object(packet.ownerAuthorization);
  return {
    operation: { id: "bootstrap", actor, role, route: "assumed", folder: null, output: packet.output, destination: packet.destination ?? null,
      effects, performs: [], judge: false, routeSupportsWriting: true, writeConsent: targets },
    roles: { workflow: "council", declaration: "populated", selections: { [role]: "enabled_acp" }, assignments: targets.map(target => ({ role, actor, target })) },
    authority: { state: "live", grants: [], ownerAssignments: claimsOwner({ packet, role })
      ? [{ actor, output: authorization.output, target: authorization.target }] : [] },
    custody: { claims: targets.map(resource => ({ resource, holder: actor, state: "held", generation: 1, currentGeneration: 1 })), dirty: [] },
  };
}

/**
 * Version 2 bootstrap. `renderLegacy(role, ctx)` is renderBootstrap bound to the config; it
 * checks the shared fields only. The evaluator alone decides who may write (G03.a), from
 * `host.trusted` when given and otherwise from the packet plus the listed assumptions.
 */
export function renderBootstrapV2({ packet, role, host, renderLegacy, boundary = "B02", ...engine } = {}) {
  if (packet?.schema !== BOOTSTRAP_SCHEMA_V2) return versionHold({ subject: "bootstrap packet", found: packet?.schema, required: BOOTSTRAP_SCHEMA_V2, extra: { mayDispatch: false } });
  if (!contractReady(engine)) return versionHold({ subject: "bootstrap packet", found: packet.schema, required: "activation doctrine version 1", extra: { mayDispatch: false } });
  const base = renderLegacy(role, { ...pick(packet, BOOTSTRAP_SHARED), schema: "council-bootstrap/1", effects: ["read"] });
  const errors = [...array(base?.errors)], effects = records(packet.effects), live = isObject(host);
  if (base?.ok !== true && !errors.length) errors.push("the shared bootstrap fields could not be checked");
  if (!array(engine.contract.recordContract?.enums?.outputClasses).includes(packet.output)) errors.push("output must be one contract output class");
  if (!effects.length) errors.push("effects must name at least one typed effect");
  effects.forEach((effect, index) => {
    if (!EFFECT_KINDS.has(effect.kind)) errors.push(`effects[${index}] needs a recognized kind`);
    else if (effect.kind !== "read" && !text(effect.target)) errors.push(`effects[${index}] needs an exact target`);
  });
  const trusted = live ? object(host.trusted) : assumedFacts({ packet, role, effects });
  if (trusted.operation?.role !== role) errors.push("the host assigned another role");
  const evaluation = evaluateCouncil({ ...object(host), ...engine, boundary, trusted, simulated: !live,
    declared: { operation: pick(packet, ["effects", "consequence"]) } });
  const findings = evaluation.evaluations.filter(item => item.subObligation === "G03.a" && item.reasonCode);
  const permission = findings.some(item => item.result === "refuse") ? "refuse" : findings.length ? "hold" : "allow";
  if (permission !== "allow") errors.push(`writes: ${unique(findings.map(item => `${item.reasonCode} (${item.detail})`)).join("; ")}`);
  return { ...pick(base, ["nominationOnly", "role", "family", "takes", "verdicts"]), ...pick(packet, BOOTSTRAP_FIELDS),
    ok: errors.length === 0, schema: BOOTSTRAP_SCHEMA_V2, mayDispatch: false, dispatchAuthorized: false, dispatchBlocked: errors.length > 0, errors,
    permission: { result: permission, reasonCodes: unique(findings.map(item => item.reasonCode)), advisory: !live, assumed: live ? [] : [...ASSUMED, ...(claimsOwner({ packet, role }) ? ["owner_authorization"] : [])] },
    establishLive: evaluation.reasonCodes.filter(code => !code.startsWith("G03.a:")),
    unrecognized: unknownFields(packet, BOOTSTRAP_FIELDS, "packet") };
}

/**
 * Read-only view of named ceilings. The record module's own reservation rule answers; the
 * result of that trial is thrown away, so nothing is reserved, extended or settled.
 */
export function readBudgetV2({ budget, calls, maxSpend, judgment, obligations } = {}) {
  if (budget?.schema !== BUDGET_SCHEMA_V2) return versionHold({ subject: "budget packet", found: budget?.schema, required: BUDGET_SCHEMA_V2, extra: { budgetEffect: "none" } });
  const ledgers = records(budget.ceilings).map(item => pick(item, CEILING_FIELDS)), errors = [];
  for (const unit of ["calls", "spend"]) if (!ledgers.some(ledger => ledger.unit === unit)) errors.push(`ceilings: no ${unit} ceiling is named, so its limit is unknown`);
  const { record } = judgment.createRecord({ id: "budget-view", newDecision: true });
  const trial = ledgers.map(ledger => ledger.unit === "calls" && isCount(ledger.reserved) ? { ...ledger, reserved: ledger.reserved + calls - 1 } : ledger);
  // Without a real number of calls there is nothing to try, and a negative one would free capacity.
  const callsKnown = isCount(calls) && calls > 0;
  const result = !callsKnown ? { ok: false, reason: "call_usage_unknown" } : bridgeJudgment({ judgment }).advance({ record, ledgers: trial,
    event: { type: "reserve_attempt", attempt: { id: "view", intent: "view", lineage: "view", role: "view", assignment: "view", ...(isCount(maxSpend) ? { maxSpend } : {}) } },
    expectedRevision: { record: record.revision, ledgers: Object.fromEntries(trial.map(ledger => [ledger.id, ledger.revision])) } });
  const [sub, condition, outcome] = result.ok ? [null, null, "allow"] : obligations.ADVANCE_REASON_CODES[result.reason] ?? ["G04.a", "uncertain", "hold"];
  if (!result.ok) errors.push(callsKnown ? `ceilings: ${result.reason}` : "calls: a positive whole number is required");
  return { ok: errors.length === 0, schema: BUDGET_SCHEMA_V2, budgetEffect: "none", dispatchAuthorized: false, errors,
    result: outcome === "allow" && errors.length ? "hold" : outcome, reason: result.ok ? null : result.reason, reasonCode: sub ? `${sub}:${condition}` : null,
    ceilings: ledgers.map(ledger => ({ ...ledger, remaining: [ledger.limit, ledger.actual, ledger.reserved, ledger.uncertain].every(isCount)
      ? ledger.limit - ledger.actual - ledger.reserved - ledger.uncertain : null })),
    unrecognized: unknownFields(budget, ["schema", "ceilings", "deadline"], "budget") };
}

/** Version 2 handoff. `checkLegacy(envelope, budget, options)` is checkHandoff bound to the config. */
export function checkHandoffV2({ packet, budget, options = {}, checkLegacy, judgment, obligations } = {}) {
  const none = { budgetEffect: "none" };
  if (packet?.schema !== HANDOFF_SCHEMA_V2) return versionHold({ subject: "handoff packet", found: packet?.schema, required: HANDOFF_SCHEMA_V2, extra: none });
  if (budget?.schema !== BUDGET_SCHEMA_V2) return versionHold({ subject: "budget packet", found: budget?.schema, required: BUDGET_SCHEMA_V2, extra: none });
  const next = object(packet.nextRequest), cap = next.outputByteCap;
  // Shared fields go to the version 1 checker with neutral budget values, so that checker
  // applies none of its own call, width or cost limits.
  const base = checkLegacy({ ...pick(packet, ENVELOPE_SHARED), schema: "council-handoff/1",
    nextRequest: { ...pick(next, REQUEST_SHARED), requestedWidth: 1, costClass: "unknown", budgetId: "view" } },
  { schema: "council-budget/1", budgetId: "view", remainingCalls: isCount(next.requestedCalls) ? next.requestedCalls : 0, maxWidth: 1,
    allowedCostClasses: ["unknown"], maxOutputBytes: isCount(cap) && cap > 0 ? cap : 12000, ...pick(budget, ["deadline"]) }, options);
  const errors = [...array(base?.errors)], callsKnown = isCount(next.requestedCalls) && next.requestedCalls > 0;
  if (base?.ok !== true && !errors.length) errors.push("the shared handoff fields could not be checked");
  if (new TextEncoder().encode(JSON.stringify(packet)).length > MAX_ENVELOPE_BYTES) errors.push(`packet exceeds ${MAX_ENVELOPE_BYTES} UTF-8 bytes`);
  if (next.requestedMaxSpend !== null && !isCount(next.requestedMaxSpend)) errors.push("nextRequest.requestedMaxSpend must be a count, or null when no bound is known");
  const view = callsKnown ? readBudgetV2({ budget, calls: next.requestedCalls, maxSpend: next.requestedMaxSpend, judgment, obligations }) : null;
  errors.push(...array(view?.errors));
  return { ...pick(base, ["artifactProof", "effectiveOutputByteCap", "status", "nominatedRole"]), ok: errors.length === 0, schema: HANDOFF_SCHEMA_V2,
    ...none, dispatchAuthorized: false, dispatchBlocked: errors.length > 0, errors, warnings: array(base?.warnings),
    requested: { calls: next.requestedCalls ?? null, maxSpend: next.requestedMaxSpend ?? null }, budget: view,
    unrecognized: [...unknownFields(packet, ["schema", "nextRequest", ...ENVELOPE_SHARED], "packet"),
      ...unknownFields(packet.nextRequest, [...REQUEST_SHARED, "requestedMaxSpend"], "nextRequest")] };
}

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

/** Version 4 rounds keep Council config 2 and role policy 1, so a valid pair returns unchanged. */
export function migrateCouncilConfig({ config, rolePolicy } = {}) {
  const errors = [...(config?.version === 2 ? [] : ["Council config version 2 is required; use the existing version 1 migration"]),
    ...(rolePolicy === undefined || rolePolicy?.version === 1 ? [] : ["role policy version 1 is required"])];
  return { ok: errors.length === 0, changed: false, config, rolePolicy, errors };
}

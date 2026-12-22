// Pure Council obligation evaluator. It derives minimum duties and decides one
// boundary. It reads no file or clock, contacts nothing and stores nothing.
//
// CALLING SCHEMA
//
// deriveDuties({ contract, facts, boundary?, demand?, judgment?, now? })
// evaluateBoundary({ contract, facts, boundary, demand?, record?, recordTrusted?,
//   ledgers?, attempt?, selection?, judgment, modes?, safeguards?, now? })
//
// contract       Parsed contract.v1.json, supplied by the caller.
// facts          { trusted, declared, simulated? }. The channel sets provenance: an
//                adapter puts packet content in `declared` and only host records in
//                `trusted`. Labels inside a fact are ignored. Declared facts add
//                duties and conflicts; they never release anything.
// judgment       { coverageOf, independenceOf, advance, continuationOf?, repairStatusOf? }
// record         2C lifecycle record, or null when the host confirms none exists. It
//                releases nothing unless the host adapter sets recordTrusted: true.
// attempt        { event, expectedRevision } for a B02-B05 dry run through advance.
// selection      Optional selectJudges result: { state: "chosen|queued|shortage|conflict" }.
// demand         { duties: [{ subObligation, judges, purpose? }],
//                  assignments: [{ role, optional, purpose? }] }
//                purpose = { contribution, consumer, join }
// modes          [{ rule, subObligation, boundary, mode, qualified }]; absent means off.
// safeguards     [{ id, result, reason? }] from existing active safeguards.
//
// facts.trusted keys (facts.declared uses the same shapes where a key is read there):
//   request      { kind: "fresh|queued|resumed", outcome, planRequested, newAllocation,
//                  objective, exemptions: [{ id, evidence }] }
//   authority    { state: "live|ended|revoked", evaluatedRevision, currentRevision,
//                  grants: [{ actor, route, folder, expiresAt?, effects: [Effect + candidate?] }],
//                  ownerAssignments: [{ actor, output, target }] }
//   operation    { id, actor, role, route, folder, output, destination, purpose?,
//                  effects: [Effect], performs: ["P01".."P04"],
//                  judge: false | { lineage, subject, independent?, continuation? },
//                  consequence: { level, id }, routeSupportsWriting, writeConsent: [target],
//                  stableRead?: true when its read targets must not change meanwhile }
//     Effect     { kind: "read|write_own_document|write_own_report|product_write|external",
//                  name?, target?, irreversible?, exposes?, isolated?,
//                  observedRevision?, currentRevision? }
//   observedEffects [Effect]  Seen by the inspector; these win over any label.
//   roles        { workflow: "council|neutral|direct|off", declaration: "populated|empty",
//                  selections: { role: selectionState }, assignments: [{ role, actor, target }] }
//   candidate    { id, base?, dependencies? }   id is the host's exact identity digest.
//   inspection   { candidate, coverage: "complete|partial|unavailable", scope?, destinations?,
//                  changeListKnown?, gaps?, uninspectedRules?, contradictory?, supported?,
//                  matches: [{ id, rule, evidence: "direct|mechanical" }] }
//   priorTriggers { candidate, policyVersion?, statuses: { P01: { status, matchIds } },
//                  independentOfChange?: [rule] }
//   dismissals   [{ rule, candidate, matchIds, evidence, by: { kind: "owner|judge|policy", lineage? } }]
//                or, for one duty on one subject and never with `rule`: { subObligation, subject, candidate,
//                policyVersion, evidence, structured: true, by: { kind: "owner" }, decisionRef, expiresAt? }
//                subject is a match, dispute or relied-upon evidence id, or a disputed P03.c assessment
//                that has an id and names its accountable actor.
//   policy       { version, acceptedVersion }
//   overlays     { state: "baseline_only|accepted|untrusted|unreadable", version, rules:
//                  [{ id, recognized, mandatory, match, boundaries?, judges?, exceptionClause?,
//                     exceptionAuthority? }] }
//   evidence     [{ id, sensitivity, audience, movement: "none|access|persist|transfer",
//                  withinAuthorizedRoute?, recipient?, permittedRecipients?,
//                  transportPermitted?, persistencePermitted?, retentionPermitted? }]
//   deliveries   [{ id, state: "settled|reserved|contacted|uncertain" }]
//   custody      { claims: [{ resource, holder, state, mode?, generation, currentGeneration }],
//                  (mode is a contract claim mode; absent reads as exclusive_write)
//                  dirty: [{ path, attribution, separated? }] }
//   planning     { complete, version, acceptedVersion?, objective }
//   reliance     { candidate: boolean, evidence: [{ id, candidate, unaffectedByChange? }],
//                  proposal: null | { id, version, producerRole, producerActor },
//                  premises: [disputeId] }
//   requiredDecisions / ownerDecisions [{ kind, subject, version, structured, automatic?, basis? }]
//   assessments  [{ subObligation, dutyId?, candidate, operation?, destination?, adequate,
//                  parts: [], policyVersion?, disputed?, settledBy?, superseded? }]
//   disputes     [{ id, evidence: "direct|mechanical", needs: ["fact","challenge","intent"] }]
//   delegations  [{ from: "P03.c", to, candidate, operation, destination, consequence, boundary }]
//   exceptions   [{ contract: "X1|X2", subObligation, structured, decidedBy, mechanismSupported,
//                  p04bAssessed?, invalidated?, expiresAt?, fields }]
//   independenceClaims [{ lineage, subject, dutyId? }]   contributions: 2C records
//   requiredLineages { subObligation: count }   recordSupport: boolean
//   repair       null | { ledger, invariant, premise?, check?, budget? }
//   unsupported  [subObligation]   Mechanisms that do not exist on this route.
//
// A key that is absent means "not established", never "nothing there". Pass [] or
// null to state that the host looked and found nothing.

const CONTRACT_ID = "rosterloom.council.doctrine-contract.v1";
const DISPATCH = new Set(["B02", "B03", "B04", "B05"]);
const COLUMNS = ["B02_B06", "B07", "B08", "B09", "B10", "B11"];
const TOKENS = new Set(["block", "recompute", "T", "J", "C", "E", "I", "D", "P", "O", "R"]);
const RANK = { none_observed: 0, unknown: 1, possible: 2, established: 3 };
const LEVEL = { low: 1, medium: 2, high: 3 };
const SENSITIVITY = { public: 0, internal: 1, restricted: 2, unknown: 3 };
const OWN_WORK = new Set(["read", "write_own_document", "write_own_report"]);
const EFFECT_KINDS = new Set([...OWN_WORK, "product_write", "external"]);
const PROTECTED = ["P01", "P02", "P03", "P04"];
const JUDGE_ROLES = new Set(["critic", "code-reviewer"]);
const NON_ALLOCATION = new Set(["planning_round", "planner_requested_investigation", "required_critique"]);
const READ_ONLY_EXEMPTIONS = new Set(["bounded_answer_or_status", "direct_review_q5",
  "authorized_direct_specialist_assessment_outside_new_planning_round"]);
const EVIDENCE_PARTS = {
  "P01.a": ["allow", "deny"], "P01.b": ["recovery"],
  "P02.a": ["scope", "destination", "preconditions"], "P02.b": ["limits", "containment"],
  "P03.b": ["verification", "observation_defined"], "P03.c": ["consequence"],
  "P04.a": ["accepted_policy"], "P05.a": ["facts"], "P06.a": ["local_rule"],
  "V01.a": ["claim"], "V01.b": ["limitations"],
};

// 2C returns a named reason; only this table turns one into a contract code.
// An unlisted reason holds on G04.a:uncertain.
export const ADVANCE_REASON_CODES = Object.freeze({
  call_ceiling_exhausted: ["G01.a", "missing", "refuse"],
  spend_ceiling_exhausted: ["G01.a", "missing", "refuse"],
  call_usage_unknown: ["G01.a", "uncertain", "hold"],
  spend_usage_unknown: ["G01.a", "uncertain", "hold"],
  spend_unbounded: ["G01.a", "uncertain", "hold"],
  delivery_uncertain: ["G04.a", "uncertain", "hold"],
  intent_unsupported: ["G04.a", "unsupported", "hold"],
  revision_conflict: ["G04.a", "conflict", "hold"],
  round_superseded: ["G06.a", "stale", "hold"],
  round_stopped: ["G01.b", "stale", "refuse"],
  owner_direction_required: ["S01.c", "missing", "hold"],
  round_limit_reached: ["S01.b", "prohibited", "refuse"],
  history_unknown: ["S01.b", "uncertain", "hold"],
  predecessor_unfinished: ["S01.b", "uncertain", "hold"],
});

const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
const object = value => isObject(value) ? value : {};
const text = value => typeof value === "string" && value.trim() !== "";
const array = value => Array.isArray(value) ? value : [];
// A malformed member stays visible as an empty record, so it fails its check.
const records = value => array(value).map(object);
const byText = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const unique = values => [...new Set(values)].sort(byText);
const filled = value => text(value) || typeof value === "number" && Number.isFinite(value) || typeof value === "boolean"
  || Array.isArray(value) && value.length > 0 && value.every(filled)
  || isObject(value) && Object.keys(value).length > 0 && Object.values(value).every(filled);
const both = (a, b) => a === false || b === false ? false : a === true && b === true ? true : null;
const find = (condition, detail, extra) => ({ condition, detail, ...extra });
const contains = (outer, inner) => text(outer) && text(inner)
  && (outer === inner || inner.startsWith(`${outer.replace(/\/+$/u, "")}/`));
const live = (item, now) => item.expiresAt === undefined
  || Number.isFinite(now) && Number.isFinite(item.expiresAt) && now < item.expiresAt;

function indexContract(contract) {
  const { rules, subObligations: subs, boundaries } = object(contract);
  const enums = contract?.recordContract?.enums;
  if (contract?.contractId !== CONTRACT_ID || !Array.isArray(rules) || !Array.isArray(subs)
    || !Array.isArray(boundaries?.list) || !Array.isArray(enums?.reasonConditions)
    || !Array.isArray(enums?.evaluationStrictnessOrder)) return null;
  const subById = new Map(subs.map(sub => [sub?.id, sub]));
  const ruleById = new Map(rules.map(rule => [rule?.id, rule]));
  // A truncated contract must not silently drop a duty.
  for (const id of Object.keys(CHECKS)) {
    const row = boundaries.blockingMap?.[id];
    if (!ruleById.has(subById.get(id)?.ruleId) || !COLUMNS.every(column => TOKENS.has(row?.[column]))) return null;
  }
  return { contract, subs: [...subs].sort((a, b) => a.order - b.order), subById, ruleById,
    map: boundaries.blockingMap, boundaryById: new Map(boundaries.list.map(item => [item?.id, item])),
    conditions: enums.reasonConditions, strictness: enums.evaluationStrictnessOrder,
    strictest(results) { return this.strictness.find(result => results.includes(result)) ?? "allow"; } };
}

function readOperation(trusted, declared) {
  const own = object(trusted.operation), said = object(declared.operation);
  const normalize = raw => {
    const effect = typeof raw === "string" ? { kind: raw } : { ...object(raw) };
    const known = EFFECT_KINDS.has(effect.kind) && (effect.kind !== "product_write" || text(effect.target))
      && (effect.kind !== "external" || text(effect.name));
    return known ? effect : { ...effect, kind: "unclassified" };
  };
  const effects = [...array(own.effects), ...array(trusted.observedEffects)].map(normalize);
  const trustedEffects = effects.map(effect => ({ ...effect }));
  for (const raw of array(said.effects)) {
    const { exposes: _exposes, isolated: _isolated, ...effect } = normalize(raw);
    const same = effects.filter(item => item.kind === effect.kind && item.name === effect.name
      && (effect.target === undefined || item.target === effect.target));
    if (same.length === 0) effects.push(effect);
    else if (effect.irreversible === true) for (const item of same) item.irreversible = true;
  }
  const effectsKnown = Array.isArray(own.effects);
  const implied = list => new Set([
    ...(list.some(effect => effect.kind === "external" && effect.exposes !== false) ? ["P03"] : []),
    ...(list.some(effect => effect.irreversible === true) ? ["P02"] : [])]);
  const trustedActs = new Set([...array(own.performs), ...implied(trustedEffects)]);
  const acts = new Set([...trustedActs, ...array(said.performs), ...implied(effects)]);
  return { ...own, effects, trustedEffects, effectsKnown, trustedActs, acts,
    productChange: effects.some(effect => effect.kind === "product_write"),
    unclassified: effects.some(effect => effect.kind === "unclassified"),
    mutates: !effectsKnown || effects.some(effect => effect.kind !== "read"),
    // true, false or null. Null is an unclear condition and is treated as holding.
    performs(rule) {
      if (acts.has(rule)) return true;
      if (effectsKnown && effects.every(effect => OWN_WORK.has(effect.kind))) return false;
      if (!effectsKnown || !Array.isArray(own.performs) || effects.some(effect => effect.kind === "unclassified")) return null;
      return rule === "P02" && effects.some(effect => effect.kind === "external" && effect.irreversible !== false) ? null : false;
    } };
}

function createContext(input) {
  const trusted = object(input.facts?.trusted), declared = object(input.facts?.declared);
  const operation = readOperation(trusted, declared);
  const candidate = text(trusted.candidate?.id) ? trusted.candidate.id : null;
  const reliance = object(trusted.reliance), said = object(declared.reliance);
  const claims = [...records(trusted.independenceClaims), ...records(declared.independenceClaims)];
  const reliesKnown = Array.isArray(reliance.evidence) && typeof reliance.candidate === "boolean";
  const relies = [reliance, said].some(item => item.candidate === true || array(item.evidence).length > 0
    || isObject(item.proposal) || array(item.premises).length > 0);
  return { ...input, t: trusted, d: declared, op: operation, candidate, claims,
    judgment: object(input.judgment), demand: object(input.demand), reviews: new Map(),
    proposal: isObject(reliance.proposal) ? reliance.proposal : isObject(said.proposal) ? said.proposal : null,
    proposalKnown: isObject(reliance.proposal) || reliance.proposal === null,
    relies: relies ? true : reliesKnown ? false : null };
}

function inspectionState({ t, candidate }) {
  const seen = t.inspection;
  if (!isObject(seen)) return "missing";
  if (seen.supported === false) return "unsupported";
  if (candidate === null) return "missing";
  if (seen.candidate !== candidate) return "stale";
  if (seen.contradictory === true) return "conflict";
  return ["complete", "partial"].includes(seen.coverage) ? seen.coverage : "missing";
}

function independence(ctx, lineage, subject) {
  const { independenceOf } = ctx.judgment;
  if (!text(lineage) || !text(subject) || !Array.isArray(ctx.t.contributions) || typeof independenceOf !== "function") return "unproven";
  try {
    const result = independenceOf({ contributions: ctx.t.contributions, judgeLineage: lineage, subject });
    if (result?.eligible === true) return "eligible";
    return result?.eligible !== false || /unproven|unknown|missing|incomplete/iu.test(String(result.reason)) ? "unproven" : "conflicted";
  } catch { return "unproven"; }
}

// Only the contract's dispute authority can dismiss a match, and only with evidence.
function isDismissed(ctx, index, ruleId, matchIds) {
  const authorities = unique(index.subs.filter(sub => sub.ruleId === ruleId)
    .map(sub => sub.disputeAuthority).filter(authority => authority !== "DQ0"));
  const usable = records(ctx.t.dismissals).filter(item => item.rule === ruleId && item.subObligation === undefined && (item.candidate ?? null) === ctx.candidate
    && filled(item.evidence) && live(item, ctx.now) && matchIds.every(id => array(item.matchIds).includes(id)));
  const permits = (authority, { by, candidate }) => authority === "DQ3" ? by?.kind === "policy"
    : by?.kind === "owner" || authority === "DQ1" && by?.kind === "judge"
      && independence(ctx, by.lineage, candidate) === "eligible";
  return authorities.length > 0 && authorities.every(authority => usable.some(item => permits(authority, item)));
}

// The owner's recorded ruling that one duty does not apply to one exact subject. It names the duty
// instead of a rule, so it can never settle a whole rule or a duty the owner may not rule on.
function ownerRuledOut(ctx, index, sub, subject) {
  const version = ctx.t.policy?.version;
  return ["DQ1", "DQ2"].includes(index.subById.get(sub)?.disputeAuthority) && text(subject) && text(version)
    && ctx.candidate !== null && inspectionState(ctx) === "complete"
    && records(ctx.t.dismissals).some(item => item.rule === undefined && item.subObligation === sub && item.subject === subject
      && item.candidate === ctx.candidate && item.policyVersion === version && filled(item.evidence) && live(item, ctx.now)
      && item.structured === true && item.automatic !== true && item.by?.kind === "owner" && text(item.decisionRef));
}

// Every match such rulings must cover, the caller's included. Direct evidence leaves nothing to rule on.
function disputedMatches({ t, d, op }, ruleId, { status, confirmed, matchIds }) {
  if (status !== "possible" || !confirmed || array(t.inspection?.uninspectedRules).includes(ruleId)) return [];
  return [...matchIds, ...records(d.matches).filter(match => match.rule === ruleId).map(match => match.id),
    ...(op.acts.has(ruleId) ? [`operation:${ruleId}`] : [])];
}

// A failed check or an objection is evidence against the work. A ruling on applicability never hides it.
function contested(ctx, index, duty) {
  const checked = CHECKS[duty.subObligation](ctx, duty, index, []);
  return (Array.isArray(checked) ? checked : checked.findings).some(item => item.condition === "conflict" && item.disputed !== true);
}

function triggerFor(ctx, index, ruleId) {
  const { t, d, op, candidate } = ctx, seen = object(t.inspection), ids = new Set();
  let status = "none_observed";
  const raise = (next, id) => { if (id) ids.add(id); if (RANK[next] > RANK[status]) status = next; };
  const inspected = inspectionState(ctx) === "complete" && !array(seen.uninspectedRules).includes(ruleId);
  if (!inspected) raise("unknown");
  if (candidate !== null && seen.candidate === candidate) for (const match of records(seen.matches))
    if (match.rule === ruleId) raise(match.evidence === "direct" ? "established" : "possible", match.id ?? "unidentified");
  if (op.trustedActs.has(ruleId)) raise("established", `operation:${ruleId}`);
  const prior = object(t.priorTriggers), earlier = prior.statuses?.[ruleId];
  const earlierStatus = typeof earlier === "string" ? earlier : earlier?.status;
  const carries = candidate !== null && prior.candidate === candidate && prior.policyVersion === t.policy?.version
    || array(prior.independentOfChange).includes(ruleId);
  if (carries && RANK[earlierStatus] >= RANK.possible) {
    raise(earlierStatus);
    for (const id of array(earlier?.matchIds).length ? earlier.matchIds : ["prior"]) ids.add(id);
  }
  const unclassified = status === "unknown", confirmed = RANK[status] >= RANK.possible, matchIds = unique(ids);
  if (confirmed && inspected && isDismissed(ctx, index, ruleId, matchIds)) {
    // The dismissal settles the host's matches. A caller match it does not name still stands.
    const stands = id => !text(id) || !isDismissed(ctx, index, ruleId, [id]);
    const added = records(d.matches).some(match => match.rule === ruleId && stands(match.id))
      || op.acts.has(ruleId) && !op.trustedActs.has(ruleId) && stands(`operation:${ruleId}`);
    return { status: added ? "possible" : "dismissed", unclassified: false, confirmed: false, matchIds };
  }
  if (records(d.matches).some(match => match.rule === ruleId) || op.acts.has(ruleId)) raise("possible");
  return { status, unclassified, confirmed, matchIds };
}

function evaluatePredicates(ctx, index) {
  const { t, d, op, proposal } = ctx, request = object(t.request), roles = object(t.roles), plan = object(t.planning);
  const council = roles.workflow === "council" ? true : ["neutral", "direct", "off"].includes(roles.workflow) ? false : null;
  const active = role => {
    const state = roles.selections?.[role];
    return ["enabled_acp", "main_owned"].includes(state) ? true : ["disabled", "unassigned"].includes(state) ? false : null;
  };
  const Q5 = roles.workflow === "direct" && request.outcome === "review" && !op.productChange;
  const listed = array(index.contract.activationPredicates?.predicates?.find(item => item.id === "Q1")?.exemptions);
  const exemption = Q5 ? "direct_review_q5" : unique(records(request.exemptions).filter(item => listed.includes(item.id)
    && filled(item.evidence) && (!READ_ONLY_EXEMPTIONS.has(item.id) || op.effectsKnown && !op.productChange && !op.unclassified)
    && (item.id !== "unchanged_accepted_plan_within_current_authority"
      || text(plan.version) && plan.acceptedVersion === plan.version)).map(item => item.id))[0] ?? null;
  const asked = request.planRequested === true || d.request?.planRequested === true;
  const Q1 = asked ? true : exemption || request.newAllocation === false && op.effectsKnown && !op.productChange ? false
    : both(council, active("planner"));
  // A declared proposal cannot settle an unestablished one.
  const fromPlanner = proposal && ["planner", "architect", undefined].includes(proposal.producerRole) ? true : ctx.proposalKnown ? false : null;
  const Q2 = both(both(council, active("critic")), fromPlanner);
  const Q3 = proposal ? [undefined, "planner"].includes(proposal.producerRole) && proposal.producerActor !== "main"
    : ctx.proposalKnown ? false : null;
  return { Q1, Q2, Q3, Q4: roles.workflow === "neutral", Q5, exemption: Q1 === true ? null : exemption };
}

// Trusted consequence decides the requirement. A declared level only adds one.
function consequenceOf({ op, d }) {
  const own = isObject(op.consequence) ? op.consequence : { level: op.consequence };
  const said = isObject(d.operation?.consequence) ? d.operation.consequence.level : d.operation?.consequence;
  const known = Object.hasOwn(LEVEL, own.level);
  const levels = known ? [own.level] : [];
  if (Object.hasOwn(LEVEL, said) && LEVEL[said] > (known ? LEVEL[own.level] : 0)) levels.push(said);
  return { known, id: text(own.id) ? own.id : null, levels: levels.filter(level => level !== "low") };
}

// A caller-declared match never makes a delegation available.
function isDelegated(ctx, index, duties, consequence) {
  const { op, candidate, boundary } = ctx;
  if (!consequence.known || !consequence.id || candidate === null || !text(op.id) || !text(op.destination) || !boundary) return null;
  return unique(records(ctx.t.delegations).filter(link => link.from === "P03.c" && link.candidate === candidate
    && link.operation === op.id && link.destination === op.destination && link.consequence === consequence.id
    && link.boundary === boundary && index.subById.get(link.to)?.p03DelegationEligible === true
    && duties.some(duty => duty.subObligation === link.to && duty.status === "due" && duty.confirmed === true
      && reviewOutcome(ctx, duty, index).resolution !== "excepted"
      && blocks(ctx, index, duty, {}))).map(link => link.to))[0] ?? null;
}

function derive(ctx, index) {
  const { t, d, op, demand } = ctx, duties = [], triggers = {};
  const predicates = evaluatePredicates(ctx, index);
  const judges = sub => Math.max(1, ...[t.requiredLineages?.[sub],
    ...records(demand.duties).filter(item => item.subObligation === sub).map(item => item.judges)]
    .filter(count => Number.isSafeInteger(count) && count > 0));
  const add = (sub, status, origin, extra = {}) => duties.push({ dutyId: sub, subObligation: sub,
    ruleId: index.subById.get(sub).ruleId, status, origin, requires: "evidence",
    dependentOperation: { operation: op.id ?? null, destination: op.destination ?? null, candidate: ctx.candidate }, ...extra });
  const review = sub => ({ requires: "independent_judgment", requiredLineages: judges(sub) });
  // Owner rulings settle only the duty just added, and only when they cover every subject.
  const settle = subjects => {
    const duty = duties.at(-1);
    if (duty.status === "due" && subjects.length > 0 && subjects.every(id => ownerRuledOut(ctx, index, duty.subObligation, id))
      && !contested(ctx, index, duty)) Object.assign(duty, { status: "not_applicable", origin: "owner_classification" });
  };
  // Yes, no or unclear. Unclear is never read as no.
  const when = (sub, value, origin, extra) => add(sub, value === null ? "unclassified" : value ? "due" : "not_applicable", origin, extra);

  for (const sub of ["G01.a", "G01.b", "G03.a", "G03.b", "G04.a", "G06.a", "G06.b", "V01.a", "V01.b"]) add(sub, "due", "always");
  const evidence = Array.isArray(t.evidence) ? t.evidence.length + array(d.evidence).length > 0 : null;
  triggers.G02 = { status: evidence === null ? "unknown" : evidence ? "established" : "none_observed" };
  if (evidence === null) { add("G02.a", "unclassified", "evidence_not_listed"); if (array(d.evidence).length) add("G02.a", "due", "declared_evidence"); }
  else when("G02.a", evidence, "evidence_movement");
  when("G02.b", evidence !== false, "evidence_movement");
  when("S01.a", predicates.Q1, predicates.exemption ? `exempt:${predicates.exemption}` : "Q1");
  when("S01.b", predicates.Q2, "Q2", review("S01.b"));
  if (!ctx.proposalKnown && predicates.Q2 === true) add("S01.b", "unclassified", "proposal_not_established");
  const decisions = [...records(t.requiredDecisions), ...records(d.requiredDecisions)];
  when("S01.c", predicates.Q3, "Q3");
  if (!ctx.proposalKnown && predicates.Q3 !== null) add("S01.c", "unclassified", "proposal_not_established");
  for (const item of decisions) add("S01.c", "due", "required_decision", { subject: item.subject, version: item.version });
  const claimsResource = op.mutates || wantsStableRead(ctx);
  for (const sub of ["S02.a", "S02.b", "S02.c"]) when(sub, claimsResource, "resource_claim");

  for (const ruleId of PROTECTED) {
    const trigger = triggers[ruleId] = triggerFor(ctx, index, ruleId);
    const due = RANK[trigger.status] >= RANK.possible;
    for (const sub of index.subs.filter(item => item.ruleId === ruleId && item.id !== "P03.c")) {
      if (trigger.unclassified) add(sub.id, "unclassified", "inspection_insufficient");
      if (due || !trigger.unclassified) when(sub.id, due, `trigger:${trigger.status}`, { confirmed: trigger.confirmed, ...(sub.reviewDuty === true ? review(sub.id) : {}) });
      if (due) settle(disputedMatches(ctx, ruleId, trigger));
    }
  }

  const disputes = new Map();
  for (const [source, trusted] of [[t.disputes, true], [d.disputes, false]]) for (const item of records(source)) {
    const id = text(item.id) ? item.id : "unidentified";
    const needs = Array.isArray(item.needs) && item.needs.length ? item.needs : null, earlier = disputes.get(id);
    const status = trusted && item.evidence === "direct" ? "established" : "possible";
    if (!earlier) disputes.set(id, { needs, status });
    else if (trusted) disputes.set(id, { needs: needs && earlier.needs && [...needs, ...earlier.needs], status: RANK[status] > RANK[earlier.status] ? status : earlier.status });
  }
  let p05 = "none_observed";
  for (const [id, item] of [...disputes].sort(([a], [b]) => byText(a, b))) {
    const gone = isDismissed(ctx, index, "P05", [id]);
    if (!gone && RANK[item.status] > RANK[p05]) p05 = item.status;
    else if (gone && p05 === "none_observed") p05 = "dismissed";
    for (const [sub, need] of [["P05.a", "fact"], ["P05.b", "challenge"], ["P05.c", "intent"]]) {
      when(sub, gone ? false : item.needs ? item.needs.includes(need) : null, `dispute:${item.status}`,
        { dutyId: `${sub}/${id}`, subject: id, ...(sub === "P05.b" ? review(sub) : {}) });
      settle(item.status === "possible" ? [id] : []);
    }
  }
  triggers.P05 = { status: p05 };
  if (!disputes.size) for (const sub of ["P05.a", "P05.b", "P05.c"]) add(sub, "not_applicable", "no_dispute_raised");
  deriveOverlay(ctx, index, triggers, add, review);

  const exposure = triggers.P03, consequence = consequenceOf(ctx);
  if (exposure.unclassified) add("P03.c", "unclassified", "inspection_insufficient");
  if (RANK[exposure.status] >= RANK.possible) {
    const delegatedTo = isDelegated(ctx, index, duties, consequence);
    if (delegatedTo) add("P03.c", "not_applicable", "delegated", { delegatedTo });
    else {
      if (!consequence.known) add("P03.c", "unclassified", "consequence_not_established");
      for (const level of consequence.levels) { add("P03.c", "due", `consequence:${level}`,
        level === "high" ? review("P03.c") : { requires: "accountable_assessment" });
        settle(disputedMatches(ctx, "P03", exposure)); }
      if (consequence.known && !consequence.levels.length) add("P03.c", "not_applicable", "consequence:low");
    }
  } else if (!exposure.unclassified) add("P03.c", "not_applicable", `trigger:${exposure.status}`);

  const needsReview = duties.some(duty => duty.requires === "independent_judgment" && duty.status === "due");
  const judging = op.judge !== false && ((!op.productChange && JUDGE_ROLES.has(op.role)) || isObject(op.judge)) && op.judge?.independent !== false;
  when("G05.a", judging || ctx.claims.length > 0, "independence_claimed");
  when("G05.b", needsReview, "coverage_required_by_another_duty");
  if (t.repair === undefined) add("V01.c", "unclassified", "repair_not_established");
  if (t.repair !== undefined || isObject(d.repair)) when("V01.c", isObject(t.repair) || isObject(d.repair), "repair");
  const loose = looseDemand(ctx, duties);
  when("E01.a", loose.length > 0, "optional_work", { items: loose });
  for (const rule of index.ruleById.values()) triggers[rule.id] ??= {
    status: duties.some(duty => duty.ruleId === rule.id && duty.status === "due") ? "established"
      : duties.some(duty => duty.ruleId === rule.id && duty.status === "unclassified") ? "unknown" : "none_observed" };
  duties.sort((a, b) => index.subById.get(a.subObligation).order - index.subById.get(b.subObligation).order
    || byText(a.dutyId, b.dutyId) || byText(a.status, b.status) || byText(a.origin, b.origin)
    || byText(String(a.subject), String(b.subject)) || byText(String(a.version), String(b.version)));
  ctx.judging = judging;
  return { triggers: Object.fromEntries(Object.entries(triggers).sort(([a], [b]) => byText(a, b))),
    predicates, duties, ...recordTier(ctx, triggers, duties) };
}

// Overlay rules are additive. They never change a portable duty.
function deriveOverlay({ t, d }, index, triggers, push, review) {
  const overlay = object(t.overlays);
  let status = "none_observed", added = false;
  const add = (...duty) => { added = true; push(...duty); };
  const raise = next => { if (RANK[next] > RANK[status]) status = next; };
  if (!["baseline_only", "untrusted", "accepted"].includes(overlay.state) || overlay.state === "accepted" && !Array.isArray(overlay.rules)) {
    raise("unknown"); add("P06.a", "unclassified", `overlay:${text(overlay.state) ? overlay.state : "not_established"}`);
  }
  for (const rule of overlay.state === "accepted" ? records(overlay.rules) : []) {
    if (rule.recognized !== true && rule.mandatory === false) continue;
    const match = Object.hasOwn(RANK, rule.match) ? rule.match : "unknown";
    raise(rule.recognized === true ? match : "unknown");
    const needsJudges = Number.isSafeInteger(rule.judges) && rule.judges > 0;
    const extra = { dutyId: `P06.a/${text(rule.id) ? rule.id : "unidentified"}`, overlayRule: rule, boundaries: array(rule.boundaries),
      ...(needsJudges ? { ...review("P06.a"), requiredLineages: rule.judges } : {}) };
    if (rule.recognized !== true) add("P06.a", "unclassified", "unknown_mandatory_rule", { ...extra, notEvaluable: true });
    else add("P06.a", match === "unknown" ? "unclassified" : match === "none_observed" ? "not_applicable" : "due", `overlay:${match}`, extra);
  }
  if (records(d.matches).some(match => match.rule === "P06") && RANK[status] < RANK.possible) {
    raise("possible"); add("P06.a", "due", "declared_match");
  }
  if (!added) add("P06.a", "not_applicable", "no_overlay_rule");
  triggers.P06 = { status };
}

// The caller may ask for a higher tier, never a lower one.
function recordTier(ctx, triggers, duties) {
  const { t, d, op, boundary } = ctx;
  const reasons = [
    [DISPATCH.has(boundary) || text(op.actor) && op.actor !== "main" || op.dispatch === true || d.operation?.dispatch === true, "assignment_dispatched"],
    [op.effects.some(effect => effect.kind === "external"), "operational_effect_proposed"],
    [[...PROTECTED, "P05", "P06"].some(rule => RANK[triggers[rule]?.status] >= RANK.possible), "protected_trigger_possible_or_established"],
    [duties.some(duty => ["S01.c", "P05.c"].includes(duty.subObligation) && duty.status === "due"), "mandatory_structured_decision_needed"],
    [ctx.claims.some(claim => text(claim.dutyId)), "verdict_offered_as_required_coverage"],
  ].filter(([applies]) => applies).map(([, reason]) => reason);
  const bounded = t.request?.outcome === "explain" && op.effectsKnown && op.effects.every(effect => effect.kind === "read");
  const derived = reasons.length ? "R2" : bounded ? "R0" : "R1";
  const asked = ["R0", "R1", "R2"].includes(d.tier) && d.tier > derived ? d.tier : derived;
  return { tier: asked, tierReasons: asked === derived ? reasons : ["requested_by_caller"] };
}

const hasPurpose = item => ["contribution", "consumer", "join"].every(key => text(item.purpose?.[key]));
const isReviewDue = duty => duty.requires === "independent_judgment" && duty.status === "due";
function looseDemand({ demand }, duties) {
  const due = new Set(duties.filter(duty => duty.status === "due").map(duty => duty.subObligation));
  return unique([
    ...records(demand.assignments).filter(item => item.optional === true && !hasPurpose(item)).map(item => `assignment:${item.role ?? "unnamed"}`),
    ...records(demand.duties).filter(item => !due.has(item.subObligation) && !hasPurpose(item)).map(item => `duty:${item.subObligation ?? "unnamed"}`),
  ]);
}

function coverage(ctx, duty) {
  const { coverageOf } = ctx.judgment, none = { lineages: 0, favorable: false, open: 0, missing: [], known: false };
  if (!isObject(ctx.record) || typeof coverageOf !== "function") return none;
  const proposal = duty.subObligation === "S01.b" ? ctx.proposal : null;
  const { operation, destination } = duty.dependentOperation;
  let result;
  try {
    result = coverageOf({ record: ctx.record, candidate: proposal ? proposal.version : ctx.candidate, duty: { dutyId: duty.dutyId,
      subObligation: duty.subObligation, requiredLineages: duty.requiredLineages ?? 0, operation, destination,
      subject: duty.subject ?? proposal?.id ?? null } });
  } catch { return none; }
  if (!Array.isArray(result?.validLineages) || !Array.isArray(result.openFindings) || !Array.isArray(result.missing)) return none;
  return { lineages: new Set(result.validLineages.filter(text)).size, favorable: result.favorable === true,
    open: result.openFindings.length, missing: result.missing, known: true };
}

// Separates an absent review from an objection. Only the first can be excepted.
function reviewOutcome(ctx, duty, index) {
  const key = `${duty.dutyId}|${duty.origin}`;
  if (ctx.reviews.has(key)) return ctx.reviews.get(key);
  const seen = coverage(ctx, duty), trusted = ctx.recordTrusted === true, findings = [];
  const objection = seen.open > 0 || seen.lineages > 0 && !seen.favorable;
  const short = !trusted || seen.lineages < duty.requiredLineages;
  if (trusted && ctx.t.recordSupport === false) findings.push(find("unsupported", "no mechanism keeps the required record"));
  if (trusted && isObject(ctx.record) && !seen.known) findings.push(find("uncertain", "coverage could not be established"));
  if (objection) findings.push(find("conflict", seen.open > 0 ? "a material finding is open" : "a required judgment is unfavorable"));
  const gaps = seen.missing.map(gap => typeof gap === "string" ? gap : String(object(gap).reason));
  if (trusted && gaps.some(gap => /stale/iu.test(gap))) findings.push(find("stale", "a judgment belongs to an earlier candidate"));
  else if (short || gaps.length > 0 || !seen.favorable && !objection) findings.push(find("missing", trusted && seen.lineages
    ? `${seen.lineages} of ${duty.requiredLineages} required judgments` : "required independent judgment is absent"));
  let resolution = findings.length ? "outstanding" : "satisfied", qualifier = null;
  // Neither route covers a record that is uncertain or cannot be kept.
  const settleable = findings.length > 0 && findings.every(item => !["unsupported", "uncertain"].includes(item.condition));
  if (settleable && duty.subObligation === "S01.b" && objection && trusted && ownerResolves(ctx)) [resolution, qualifier] = ["owner_resolved", "with_open_findings"];
  const contract = { "P01.c": "X1", "P06.a": "X2" }[duty.subObligation];
  if (settleable && contract && !objection && excepts(ctx, duty, contract, index))
    [resolution, qualifier] = ["excepted", index.contract.exceptionContracts[contract].resultingQualifier];
  const outcome = { resolution, qualifier, findings: resolution === "outstanding" ? findings : [], short: short && resolution === "outstanding",
    exceptionAvailable: contract === "X1" && resolution === "outstanding" ? settleable && !objection : undefined };
  ctx.reviews.set(key, outcome);
  return outcome;
}

const ownerResolves = ({ t, proposal }) => records(t.ownerDecisions).some(item => item.kind === "critique_resolution"
  && item.structured === true && item.automatic !== true && ["rejection", "exhausted"].includes(item.basis)
  && text(item.subject) && item.subject === proposal?.id && text(item.version) && item.version === proposal.version);

// X1 and X2 need every contract field, bound to this exact operation.
function excepts(ctx, duty, kind, index) {
  const { t, op, candidate } = ctx, terms = index.contract.exceptionContracts?.[kind], rule = duty.overlayRule;
  const required = array(terms?.requiredStructuredFields);
  if (!required.length || candidate === null || !text(op.id) || !text(op.destination)) return false;
  return records(t.exceptions).some(item => {
    const fields = object(item.fields);
    if (item.contract !== kind || item.subObligation !== duty.subObligation || item.structured !== true || item.mechanismSupported !== true
      || item.invalidated === true || !live(item, ctx.now) || !required.every(name => filled(fields[name]))
      || fields.exactCandidate !== candidate || fields.destination !== op.destination) return false;
    if (kind === "X1") return item.decidedBy === "owner" && fields.matchedRule === duty.ruleId && fields.subObligation === duty.subObligation
      && fields.intendedOperation === op.id && ["base", "dependencies"].every(key => t.candidate[key] === undefined
        || JSON.stringify(t.candidate[key]) === JSON.stringify(fields[key]));
    return item.p04bAssessed === true && fields.operation === op.id && text(rule?.exceptionClause) && fields.permittingClause === rule.exceptionClause
      && text(rule.exceptionAuthority) && fields.decidingAuthority === rule.exceptionAuthority && item.decidedBy === rule.exceptionAuthority
      && fields.localObligation === rule.id && text(t.overlays.version) && fields.overlayVersion === t.overlays.version;
  });
}

function assessed(ctx, duty, extraParts = [], ruled = () => false) {
  const { t, d, op, candidate } = ctx, sub = duty.subObligation;
  const bindsOperation = ["P02", "P03"].includes(duty.ruleId);
  const mine = source => records(source).filter(item => item.superseded !== true
    && (item.dutyId === undefined ? item.subObligation === sub && duty.dutyId === sub : item.dutyId === duty.dutyId));
  const own = mine(t.assessments);
  const current = own.filter(item => candidate !== null && item.candidate === candidate
    && (!bindsOperation || text(op.id) && item.operation === op.id && text(op.destination) && item.destination === op.destination)
    && (sub !== "P04.a" || text(t.policy?.acceptedVersion) && item.policyVersion === t.policy.acceptedVersion));
  const out = [];
  if (current.some(item => item.adequate === false) || mine(d.assessments).some(item => item.adequate === false)) out.push(find("conflict", "evidence is inadequate or failed"));
  if (current.some(item => item.disputed === true && !["owner", "independent_judge"].includes(item.settledBy) && !ruled(item)))
    out.push(find("conflict", "applicability is disputed", { disputed: true }));
  const parts = new Set(current.filter(item => item.adequate === true).flatMap(item => array(item.parts)));
  const absent = [...EVIDENCE_PARTS[sub], ...extraParts].filter(part => !parts.has(part));
  if (absent.length && own.length && !current.length) out.push(find("stale", "evidence belongs to another candidate, operation or policy"));
  else if (absent.length) out.push(find("missing", absent.join(", ")));
  return out;
}

const checkEvidence = (ctx, duty) => assessed(ctx, duty);

const decided = ({ t }, kind, subject, version) => {
  if (!text(subject) || !text(version)) return [find("missing", "the decision has no exact subject and version")];
  const own = records(t.ownerDecisions).filter(item => item.kind === kind && item.subject === subject && item.structured === true && item.automatic !== true);
  if (own.some(item => item.version === version)) return [];
  return [own.length ? find("stale", "the decision names another version") : find("missing", "no exact structured decision")];
};

const named = (effect, item) => item.kind === effect.kind && item.name === effect.name
  && (effect.kind === "read" || text(effect.target) && item.target === effect.target);
const covering = ({ t, op, now }, effect) => records(t.authority?.grants).filter(grant => live(grant, now)
  && text(op.actor) && grant.actor === op.actor && text(op.route) && grant.route === op.route
  && (text(op.folder) || op.folder === null) && grant.folder === op.folder)
  .flatMap(grant => records(grant.effects)).filter(item => named(effect, item));
const label = effect => [effect.kind, effect.name].filter(text).join(":");
// Claim modes follow the contract's compatibility table. An unlisted mode covers nothing and conflicts.
const COVERS = { exclusive_write: ["exclusive_write"], stable_read: ["exclusive_write", "stable_read"] };
const claimMode = claim => claim.mode === undefined ? "exclusive_write" : claim.mode;
const coexists = ({ contract }, claim, requested) =>
  String(object(contract.custody?.claimCompatibility?.[claimMode(claim)])[requested]).startsWith("allow");
const heldClaims = ({ t, op }, target, requested = "exclusive_write") => records(t.custody?.claims).filter(claim => claim.state === "held"
  && COVERS[requested].includes(claimMode(claim)) && text(op.actor)
  && claim.holder === op.actor && contains(claim.resource, target));

// D04: who may change the product. Write access alone is never enough.
function productAuthorship(ctx, target) {
  const { t, op } = ctx, roles = object(t.roles), authority = object(t.authority);
  const assigned = records(roles.assignments).some(item => item.role === op.role && item.actor === op.actor && contains(item.target, target));
  const byOwner = records(authority.ownerAssignments).some(item => item.actor === op.actor
    && ["implementation", "repair"].includes(item.output) && contains(item.target, target));
  const writable = op.routeSupportsWriting === true && array(op.writeConsent).some(item => contains(item, target));
  const held = heldClaims(ctx, target).length > 0;
  const need = (checks) => {
    const absent = Object.entries(checks).filter(([, ok]) => !ok).map(([name]) => name);
    return absent.length ? [find("missing", absent.join(", "))] : [];
  };
  switch (op.role) {
    case "main": return need({ main_product_assignment: roles.workflow === "off" || roles.declaration === "empty" || byOwner });
    case "workhorse": case "investigator": case "code-reviewer":
    case "planner": case "architect": case "critic": {
      // Desktop binds the assignment and exact writable route in its trusted
      // grant. Offline owner assignments must also supply route and consent.
      const granted = assigned && t.authority?.state === "live" &&
        covering(ctx, { kind: "product_write", target }).length > 0;
      return need({
        assignment: granted || byOwner,
        route_supports_writing: op.routeSupportsWriting === true || (granted && op.routeSupportsWriting === undefined),
        write_consent: writable || (granted && op.writeConsent === undefined),
        custody: held,
      });
    }
    case "neutral": return need({ write_access: writable, custody: held });
    default: return [find("unclassified", "the acting role is not established")];
  }
}

const mutations = ({ op }) => op.effects.filter(effect => effect.kind !== "read");
const wantsStableRead = ({ op, d }) => op.stableRead === true || d.operation?.stableRead === true;
// A mutation claims its target exclusively. A stable read must hold its target still.
const claimedEffects = ctx => {
  const { op } = ctx, stable = wantsStableRead(ctx), reads = stable ? op.effects.filter(effect => effect.kind === "read") : [];
  // A caller's read target never stands in for one the host did not name.
  if (stable && !op.trustedEffects.some(effect => effect.kind === "read")) reads.push({ kind: "read" });
  return [...mutations(ctx).map(effect => ({ effect, requested: "exclusive_write" })),
    ...reads.map(effect => ({ effect, requested: "stable_read" }))];
};
const CHECKS = {
  "G01.a": ctx => {
    const { t, op } = ctx, authority = t.authority;
    if (!isObject(authority) || !Array.isArray(authority.grants)) return [find("uncertain", "current authority is not established")];
    if (authority.state === "ended" && ["queued", "resumed"].includes(t.request?.kind)) return [find("missing", "the earlier grant ended")];
    if (!op.effectsKnown) return [find("uncertain", "the effects are not established")];
    const out = op.unclassified ? [find("unclassified", "an effect has no recognized kind or target")] : [];
    const absent = authority.state === "live" ? op.effects.filter(effect => effect.kind !== "unclassified" && !covering(ctx, effect).length).map(label) : ["live grant"];
    if (absent.length) out.push(find("missing", unique(absent).join(", "), { result: "refuse" }));
    return out;
  },
  "G01.b": ({ t }) => {
    const { state, evaluatedRevision: evaluated, currentRevision: current } = object(t.authority);
    if (state === "revoked") return [find("stale", "authority was revoked", { result: "refuse" })];
    if (!filled(evaluated) || !filled(current)) return [find("missing", "authority was not rechecked")];
    return evaluated === current ? [] : [find("stale", "authority changed since evaluation", { result: "refuse" })];
  },
  "G02.a": ctx => movedEvidence(ctx).filter(item => !["public", "internal", "restricted"].includes(item.sensitivity)
    || item.sensitivity !== "public" && !filled(item.audience)).map(item => find("unclassified", "sensitivity or audience is not established",
    { blocks: !(item.movement === "access" && item.withinAuthorizedRoute === true) })),
  "G02.b": ctx => movedEvidence(ctx).filter(item => item.sensitivity !== "public").flatMap(item => {
    if (item.movement === "access" && item.withinAuthorizedRoute === true) return [];
    const checks = [text(item.recipient) && Array.isArray(item.permittedRecipients) ? item.permittedRecipients.includes(item.recipient) : undefined,
      item.transportPermitted, ...(item.movement === "persist" ? [item.persistencePermitted, item.retentionPermitted] : [])];
    return [...(checks.includes(false) ? [find("prohibited", "recipient, transport, persistence or retention is not permitted", { blocks: true })] : []),
      ...(checks.some(value => typeof value !== "boolean") ? [find("missing", "handling permission is not established", { blocks: true })] : [])];
  }),
  "G03.a": ctx => {
    const { op, contract } = ctx;
    const out = ctx.op.unclassified || !op.effectsKnown ? [find("unclassified", "authorship cannot be checked for an unclassified effect")] : [];
    for (const effect of op.effects) if (effect.kind === "product_write") out.push(...productAuthorship(ctx, effect.target));
    if (op.productChange || op.role === "main" || op.role === "neutral") return out;
    const outputs = contract.activationPredicates?.d04OutputMatrix?.[op.role]?.normalOutputs;
    if (!Array.isArray(outputs)) out.push(find("unclassified", "the acting role is not established"));
    else if (!outputs.includes(op.output) || ctx.t.roles?.selections?.[op.role] === "unassigned") out.push(find("missing", "this output is not assigned to the role"));
    return out;
  },
  "G03.b": ({ t, op, boundary }) => {
    const roles = object(t.roles), state = roles.selections?.[op.role];
    if (op.role === "main" || op.actor === "main") return [];
    if (op.role === "neutral") return roles.workflow === "neutral" ? [] : [roles.workflow === "council"
      ? find("prohibited", "an unassigned route hides a selected role") : find("unclassified", "the role selection is not established")];
    if (["disabled", "main_owned"].includes(state)) return [find("prohibited", `${op.role} is ${state}`)];
    return ["enabled_acp", "unassigned"].includes(state) ? [] : [find("unclassified", `the role selection is not established at ${boundary}`)];
  },
  "G04.a": ({ t, d }) => !Array.isArray(t.deliveries) ? [find("uncertain", "earlier deliveries are not established")]
    : [...records(t.deliveries), ...records(d.deliveries)].some(item => item.state !== "settled")
      ? [find("uncertain", "an earlier delivery is unresolved")] : [],
  "G05.a": ctx => {
    const { op } = ctx, pairs = ctx.claims.map(claim => ({ ...claim }));
    if (ctx.judging) pairs.push({ ...object(op.judge), dispatched: true });
    return pairs.flatMap(({ lineage, subject, continuation, dispatched }) => {
      const standing = independence(ctx, lineage, subject), blocked = dispatched && ctx.claims.length === 0 ? { blocks: false } : {};
      if (standing === "conflicted") return [find("conflict", "the judge contributed to the subject", blocked)];
      if (standing !== "eligible") return [find("uncertain", "the judge's contribution history is unproven", blocked)];
      if (continuation === undefined) return [];
      let allowed = null;
      try { allowed = ctx.judgment.continuationOf?.({ judgment: continuation.judgment, judgeLineage: lineage,
        responsibility: continuation.responsibility, contributions: ctx.t.contributions })?.allowed; } catch { /* unproven */ }
      return allowed === true ? [] : [allowed === false ? find("conflict", "the returning judge may not continue", blocked)
        : find("uncertain", "the returning judge's continuation is unproven", blocked)];
    });
  },
  "G05.b": (ctx, _duty, index, duties) => duties.filter(isReviewDue).flatMap(duty => {
    if (!reviewOutcome(ctx, duty, index).short) return [];
    const extra = { blocks: columnToken(ctx, index, "G05.b") === "C" && blocks(ctx, index, duty, {}) };
    return [find("missing", `coverage for ${duty.dutyId}`, extra),
      ...(ctx.selection?.state === "conflict" ? [find("conflict", `seat constraints for ${duty.dutyId} are incompatible`, extra)] : [])];
  }),
  "G06.a": (ctx, _duty, index) => {
    const { t, d, candidate } = ctx;
    // Only evidence the host lists exactly once and has not itself found to be affected.
    const ruledIndependent = item => item.unaffectedByChange === undefined && text(item.candidate)
      && records(t.reliance.evidence).filter(own => own.id === item.id).length === 1 && ownerRuledOut(ctx, index, "G06.a", item.id);
    const used = t.reliance?.evidence;
    if (!Array.isArray(used)) return [find("missing", "relied-upon evidence is not listed")];
    return [...records(used), ...records(d.reliance?.evidence).filter(item => !records(used).some(own => own.id === item.id))]
      .some(item => candidate === null || item.candidate !== candidate && item.unaffectedByChange !== true && !ruledIndependent(item))
      ? [find("stale", "evidence belongs to another candidate")] : [];
  },
  "G06.b": ctx => {
    const state = inspectionState(ctx), { boundary, op } = ctx, seen = object(ctx.t.inspection);
    if (!["complete", "partial"].includes(state)) return [find(state, "no sufficient current inspection")];
    const enough = ["B09", "B11"].includes(boundary) ? state === "complete" && seen.scope === "integrated"
      : boundary === "B10" ? state === "complete" && text(op.destination) && array(seen.destinations).includes(op.destination)
        : state === "complete" || (boundary === "B08" ? array(seen.gaps).length > 0 : seen.changeListKnown === true);
    return enough ? [] : [find("missing", "the inspection does not cover this boundary")];
  },
  "S01.a": ({ t }) => {
    const plan = object(t.planning);
    if (plan.complete !== true || !text(plan.version)) return [find("missing", "the required plan is absent")];
    return text(plan.objective) && plan.objective === t.request?.objective ? [] : [find("stale", "the plan serves another objective")];
  },
  "S01.b": reviewOutcome,
  "S01.c": (ctx, duty) => duty.origin === "required_decision" ? decided(ctx, "acceptance", duty.subject, duty.version)
    : decided(ctx, "acceptance", ctx.proposal?.id, ctx.proposal?.version),
  "S02.a": ctx => {
    const claims = ctx.t.custody?.claims, out = [];
    if (!Array.isArray(claims)) return [find("uncertain", "resource claims are not established")];
    for (const { effect: { target, isolated }, requested } of claimedEffects(ctx)) {
      const rivals = records(claims).filter(claim => claim.holder !== ctx.op.actor && !["released", "isolated", "transferred"].includes(claim.state)
        && (!text(claim.resource) || contains(claim.resource, target) || contains(target, claim.resource))
        && !coexists(ctx, claim, requested));
      if (rivals.some(claim => claim.state === "held")) out.push(find("conflict", "another claim overlaps the target"));
      else if (rivals.length) out.push(find("uncertain", "another claim's state is unclear"));
      if (isolated !== true && !heldClaims(ctx, target, requested).length) out.push(find("missing", "no claim covers the target"));
    }
    return out;
  },
  "S02.b": ({ t }) => {
    const dirty = t.custody?.dirty;
    if (!Array.isArray(dirty)) return [find("uncertain", "dirty work is not listed")];
    const foreign = records(dirty).filter(item => item.attribution !== "assignment" && item.separated !== true);
    return [...(foreign.some(item => ["owner_baseline", "other_assignment"].includes(item.attribution)) ? [find("conflict", "other work is not separated")] : []),
      ...(foreign.some(item => !["owner_baseline", "other_assignment"].includes(item.attribution)) ? [find("uncertain", "dirty work is not attributed")] : [])];
  },
  "S02.c": ctx => claimedEffects(ctx).flatMap(({ effect, requested }) => {
    const pairs = [...heldClaims(ctx, effect.target, requested).map(claim => [claim.generation, claim.currentGeneration]),
      ...(effect.kind === "external" ? [[effect.observedRevision, effect.currentRevision]] : [])];
    if (pairs.some(([seen, current]) => filled(seen) && filled(current) && seen !== current)) return [find("stale", "the claim or destination changed", { result: "refuse" })];
    return pairs.some(pair => !pair.every(filled)) || !pairs.length && effect.isolated !== true ? [find("missing", "no current generation or observation")] : [];
  }),
  "P01.a": checkEvidence, "P01.b": checkEvidence, "P01.c": reviewOutcome,
  "P02.a": checkEvidence, "P02.b": checkEvidence, "P02.c": reviewOutcome,
  "P03.a": ctx => {
    const exposing = effect => effect.kind === "external" && effect.exposes !== false;
    const external = ctx.op.effects.filter(exposing);
    const unnamed = external.filter(effect => ctx.candidate === null || !covering(ctx, effect).some(item => item.candidate === ctx.candidate));
    return ctx.op.trustedEffects.some(exposing) && !unnamed.length ? [] : [find("missing", unnamed.length ? unique(unnamed.map(label)).join(", ") : "no exact operation is named")];
  },
  "P03.b": (ctx, duty) => assessed(ctx, duty, ctx.boundary === "B11" ? ["observed_result"] : []),
  "P03.c": (ctx, duty, index) => duty.requires === "independent_judgment" ? reviewOutcome(ctx, duty, index)
    : assessed(ctx, duty, [], item => text(item.actor) && ownerRuledOut(ctx, index, "P03.c", item.id)),
  "P04.a": checkEvidence, "P04.b": reviewOutcome,
  "P05.a": checkEvidence, "P05.b": reviewOutcome,
  "P05.c": ({ t }, duty) => records(t.ownerDecisions).some(item => item.kind === "intent" && item.subject === duty.subject
    && item.structured === true && item.automatic !== true && item.current === true) ? [] : [find("missing", "owner intent is not decided")],
  "P06.a": (ctx, duty, index) => {
    if (duty.requires === "independent_judgment") return reviewOutcome(ctx, duty, index);
    const findings = assessed(ctx, duty);
    return findings.length && findings.every(item => item.condition !== "conflict") && excepts(ctx, duty, "X2", index)
      ? { resolution: "excepted", qualifier: index.contract.exceptionContracts.X2.resultingQualifier, findings: [] } : findings;
  },
  "V01.a": (ctx, duty) => {
    const seen = coverage(ctx, duty), settled = ctx.recordTrusted === true && (ctx.record === null || seen.known);
    return [...(settled ? [] : [find("uncertain", "open findings are not established")]),
      ...(seen.open > 0 ? [find("conflict", "an open material finding contradicts the claim")] : []), ...assessed(ctx, duty)];
  },
  "V01.b": checkEvidence,
  "V01.c": ({ t, d, judgment }) => {
    if (!isObject(t.repair)) return [find("uncertain", isObject(d.repair) ? "the repair history is not established" : "repair state is unclear")];
    if (typeof judgment.repairStatusOf !== "function") return [find("unsupported", "repair history cannot be evaluated")];
    let status;
    try { status = judgment.repairStatusOf({ ...t.repair })?.status; } catch { return [find("uncertain", "the repair history is not established")]; }
    return status === "continue" ? [] : [find("missing", "a changed premise or discriminating check is needed")];
  },
  "E01.a": (_ctx, duty) => duty.items.map(item => find("missing", item)),
};

function movedEvidence({ t, d }) {
  const own = records(t.evidence), said = records(d.evidence);
  const merged = own.map(item => {
    const level = value => Object.hasOwn(SENSITIVITY, value) ? SENSITIVITY[value] : 3;
    const claim = said.filter(other => other.id === item.id && Object.hasOwn(SENSITIVITY, other.sensitivity))
      .reduce((top, other) => level(other.sensitivity) > level(top) ? other.sensitivity : top, item.sensitivity);
    return { ...item, sensitivity: claim };
  });
  for (const item of said) if (!own.some(other => other.id === item.id)) merged.push({ id: item.id, movement: item.movement, sensitivity: "unknown" });
  return merged.filter(item => item.movement !== "none");
}

const columnToken = ({ boundary }, index, sub) => {
  const entry = index.boundaryById.get(boundary), explicit = entry?.explicitBlockingSubObligations;
  if (Array.isArray(explicit)) return explicit.includes(sub) ? "block" : "recompute";
  return index.map[sub][entry?.blockingColumn] ?? "recompute";
};

// The contract's blocking map is the only source. An unclear condition holds.
function blocks(ctx, index, duty, finding) {
  const token = columnToken(ctx, index, duty.subObligation), { op, t, d } = ctx;
  if (token === "recompute") return false;
  if (token === "block") return finding.blocks ?? true;
  const condition = {
    T: () => finding.blocks ?? true,
    J: () => op.judge === false ? false : ctx.judging,
    C: () => finding.blocks ?? true,
    E: () => ctx.relies,
    I: () => op.productChange || !(NON_ALLOCATION.has(op.purpose) || ["planner", "critic"].includes(op.role)),
    D: () => duty.ruleId === "P05"
      ? array(t.reliance?.premises).includes(duty.subject) || array(d.reliance?.premises).includes(duty.subject) || (Array.isArray(t.reliance?.premises) ? false : null)
      : duty.origin === "required_decision" || ctx.proposal !== null || (ctx.proposalKnown ? false : NON_ALLOCATION.has(op.purpose) ? false : null),
    P: () => op.performs(duty.ruleId),
    O: () => !duty.boundaries?.length || duty.boundaries.includes(ctx.boundary),
    R: () => isObject(t.repair) || isObject(d.repair) || (t.repair === null ? false : null),
  }[token]();
  return condition !== false;
}

// A dry run only. The store must still commit the same event atomically.
function attemptFindings(ctx) {
  const { advance } = ctx.judgment, { attempt, ledgers, record } = ctx;
  if (!DISPATCH.has(ctx.boundary)) return [];
  const g04 = (condition, detail) => [{ sub: "G04.a", ...find(condition, detail, { blocks: true }) }];
  if (typeof advance !== "function") return g04("unsupported", "no mechanism can bind an intent");
  if (!isObject(attempt?.event)) return g04("missing", "no dispatch intent was supplied");
  if (ctx.recordTrusted !== true || !isObject(record) || !Array.isArray(ledgers)) return g04("uncertain", "attempt history or ceilings are not established");
  let result;
  try { result = advance({ record, ledgers, event: attempt.event, expectedRevision: attempt.expectedRevision }); }
  catch { return g04("uncertain", "the attempt could not be evaluated"); }
  if (result?.ok === true) return [];
  const reason = typeof result?.reason === "string" ? result.reason : "unnamed";
  const [sub, condition, outcome] = Object.hasOwn(ADVANCE_REASON_CODES, reason) ? ADVANCE_REASON_CODES[reason] : ["G04.a", "uncertain", "hold"];
  return [{ sub, ...find(condition, `attempt:${reason}`, { result: outcome, blocks: true }) }];
}

const publicDuty = ({ overlayRule: _rule, items: _items, boundaries: _boundaries, ...duty }) => duty;

function evaluateAt(input, index) {
  const ctx = createContext(input), derived = derive(ctx, index), evaluations = [], duties = [];
  const unsupported = new Set([...array(ctx.t.unsupported), ...array(ctx.d.unsupported)]);
  const emit = (duty, finding, extra = {}) => {
    const sub = index.subById.get(duty.subObligation), rule = index.ruleById.get(sub.ruleId);
    const blocking = finding ? finding.sub ? true : blocks(ctx, index, duty, finding) : false;
    const strict = duty.notEvaluable ? "not_evaluable" : finding?.result ?? (finding?.condition === "prohibited" ? "refuse" : "hold");
    evaluations.push({ boundary: input.reportAs ?? ctx.boundary, column: ctx.boundary, dutyId: duty.dutyId, subObligation: sub.id,
      result: blocking ? strict : "allow", reasonCode: finding ? `${sub.id}:${finding.condition}` : null, blocking,
      basis: ["observed", "semantic"].includes(rule.basis) ? rule.basis : sub.requiresIndependentJudgment === true ? "semantic" : "observed",
      detail: finding?.detail ?? null, releasePath: finding ? sub.coverageAndOrdinaryRelease : null, ...extra });
  };
  for (const duty of derived.duties) {
    if (duty.status === "not_applicable") { duties.push({ ...publicDuty(duty), resolution: "not_applicable" }); continue; }
    const checked = duty.status === "unclassified" ? [find("unclassified", duty.origin)]
      : CHECKS[duty.subObligation](ctx, duty, index, derived.duties);
    const outcome = Array.isArray(checked) ? { findings: checked } : checked;
    const findings = [...(unsupported.has(duty.subObligation) ? [find("unsupported", "no mechanism exists on this route")] : []), ...outcome.findings];
    const extra = { ...(outcome.qualifier ? { qualifier: outcome.qualifier } : {}),
      ...(outcome.exceptionAvailable === undefined ? {} : { exceptionAvailable: outcome.exceptionAvailable }) };
    duties.push({ ...publicDuty(duty), ...extra, resolution: findings.length ? "outstanding" : outcome.resolution ?? "satisfied" });
    if (findings.length) for (const finding of findings) emit(duty, finding, extra); else emit(duty, null, extra);
  }
  for (const finding of attemptFindings(ctx)) emit({ dutyId: finding.sub, subObligation: finding.sub }, finding);
  return { ctx, derived, duties, evaluations };
}

function modeFor(modes, evaluation) {
  const entries = records(modes).filter(item => item.subObligation === evaluation.subObligation && item.boundary === evaluation.boundary
    && item.rule === evaluation.subObligation.slice(0, 3));
  if (!entries.length || entries.every(item => item.mode === "off")) return { mode: "off", qualified: false };
  const enforced = entries.filter(item => !["off", "observe"].includes(item.mode));
  return enforced.length ? { mode: "enforce", qualified: enforced.every(item => item.mode === "enforce" && item.qualified === true) }
    : { mode: "observe", qualified: false };
}

// Modes decide what this evaluator adds. They never switch off a safeguard.
function applyModes(index, evaluations, safeguards) {
  const codes = [], results = [];
  for (const item of evaluations) if (item.mode === "enforce") {
    // A missing qualification adds a hold. It never softens a refusal.
    const result = item.result !== "refuse" && (!item.qualified || item.result === "not_evaluable") ? "hold" : item.result;
    results.push(result);
    if (result !== "allow") codes.push(item.reasonCode ?? `${item.subObligation}:unsupported`);
  }
  for (const item of records(safeguards)) {
    const result = ["allow", "hold", "refuse"].includes(item.result) ? item.result : "hold";
    results.push(result);
    if (result !== "allow") codes.push(`safeguard:${text(item.id) ? item.id : "unidentified"}`);
  }
  return { result: index ? index.strictest(results) : results.find(item => item === "refuse") ?? results.find(item => item === "hold") ?? "allow", codes: [...new Set(codes)] };
}

export function deriveDuties(input = {}) {
  const index = indexContract(input.contract);
  if (!index) return { ok: false, reason: "contract is missing, incomplete or unsupported", triggers: {}, predicates: {}, duties: [], tier: "R2", tierReasons: ["contract_unavailable"] };
  const ctx = createContext(input), derived = derive(ctx, index);
  return { ok: true, contractId: index.contract.contractId, candidate: ctx.candidate, ...derived, duties: derived.duties.map(publicDuty),
    advisory: !isObject(input.facts?.trusted), simulated: input.facts?.simulated === true };
}

// `result` is the contract decision. `applied` is what modes and existing
// safeguards let this evaluator impose; "allow" there only adds no restriction.
export function evaluateBoundary(input = {}) {
  const index = indexContract(input.contract), { boundary } = input;
  const head = { boundary: boundary ?? null, advisory: !isObject(input.facts?.trusted), simulated: input.facts?.simulated === true };
  if (!index || !index.boundaryById.has(boundary)) {
    const enforced = records(input.modes).some(item => item.boundary === boundary && !["off", "observe"].includes(item.mode));
    const applied = applyModes(null, [], [...array(input.safeguards), ...(enforced ? [{ id: "evaluator_unavailable", result: "hold" }] : [])]);
    return { ...head, result: "not_evaluable", would: "would_hold", primaryCode: null, reasonCodes: [], evaluations: [], duties: [], applied,
      reason: index ? "unknown boundary" : "contract is missing, incomplete or unsupported", unaffectedWork: "work that does not depend on this boundary" };
  }
  const main = evaluateAt(input, index);
  // Acting or integrating in a way that exposes the candidate also needs B10.
  const exposes = ["B07", "B09"].includes(boundary) && RANK[main.derived.triggers.P03.status] >= RANK.possible && main.ctx.op.performs("P03") !== false;
  const extra = exposes ? evaluateAt({ ...input, boundary: "B10", reportAs: boundary }, index) : null;
  const seen = new Map();
  for (const item of [...main.evaluations, ...(extra?.evaluations ?? []).filter(item => item.reasonCode)]) {
    const key = [item.reasonCode ?? item.subObligation, item.dutyId, item.detail].join("|"), earlier = seen.get(key);
    if (!earlier || index.strictness.indexOf(item.result) < index.strictness.indexOf(earlier.result)) seen.set(key, item);
  }
  const condition = item => item.reasonCode ? index.conditions.indexOf(item.reasonCode.split(":")[1]) : -1;
  const evaluations = [...seen.values()].sort((a, b) => index.subById.get(a.subObligation).order - index.subById.get(b.subObligation).order
    || condition(a) - condition(b) || byText(a.dutyId, b.dutyId) || byText(String(a.detail), String(b.detail)))
    .map(item => ({ ...item, ...modeFor(input.modes, item) }));
  const result = index.strictest(evaluations.map(item => item.result));
  const blocking = evaluations.filter(item => item.blocking), primary = result === "allow" ? null : blocking.find(item => item.result === result);
  const declared = new Set(records(input.demand?.duties).map(item => item.subObligation));
  const due = main.duties.filter(isReviewDue);
  const custodial = blocking.some(item => /^(?:G0[1-4]|S02)/u.test(item.subObligation));
  return { ...head, contractId: index.contract.contractId, candidate: main.ctx.candidate, result,
    would: result === "allow" ? "would_allow" : result === "refuse" ? "would_refuse" : "would_hold",
    primaryCode: primary?.reasonCode ?? null, reasonCodes: [...new Set(blocking.map(item => item.reasonCode))],
    notices: [...new Set(evaluations.filter(item => item.reasonCode && !item.blocking).map(item => item.reasonCode))],
    basis: primary?.basis ?? null, releasePath: primary?.releasePath ?? null,
    unaffectedWork: result === "allow" ? null : custodial ? "separable work with its own current authority and custody"
      : "authorized reversible preparation that does not rely on the held item",
    evaluations, duties: main.duties, triggers: main.derived.triggers, predicates: main.derived.predicates,
    tier: main.derived.tier, tierReasons: main.derived.tierReasons,
    demand: { undeclared: unique(due.map(duty => duty.dutyId).filter(id => !declared.has(id.split("/")[0]))),
      surplus: unique([...declared].filter(sub => !main.duties.some(duty => duty.subObligation === sub && duty.status === "due")).map(String)) },
    selection: text(input.selection?.state) ? input.selection.state : null,
    applied: applyModes(index, evaluations, input.safeguards) };
}

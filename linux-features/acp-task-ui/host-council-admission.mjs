// Council host admission. It turns host records into evaluator facts, calls the real
// evaluator and applies the answer before each kind of contact. No rule logic lives here.
// It contacts nobody, and nothing imports it in production yet.
//
// API FOR THE SERVICE WIRING
//
//   policy     = createPolicySnapshot({ lookup, targets })           host-council-policy.mjs
//   facts      = captureFacts({ route, request, host, policy, now, ownAttempt? })
//   admission  = createHostAdmission({ store, evaluate?, onObservation? })
//
//   T1 T2 T5 T6  admission.admit({ facts, lifecycle, existing?, demand?, selection?, subjects? })
//   preview      admission.preview(same)   dry run: no record, no reservation
//   T2w          admission.recheck({ admission, facts })
//   T3           admission.admitAndReserve({ capture, ...same })  or  reserveAttempt({ admission, facts })
//                markContactPossible(reservation); finish every other await;
//                checkBeforeContact({ reservation, facts }); call the adapter with no await between
//   T3..result   recordAttemptEvent(reservation, { type, spend?, judgment?, evidenceRef? })
//                type: session_contacted | session_unknown | prompt_confirmed | prompt_unknown | completed
//   T4           markPromptPossible(reservation); checkBeforePrompt({ reservation, facts })
//   any stop     stop(reservation, { contact?, evidenceRef?, spend?, workspace? })
//   T7           recover()
//   B07          commitMutation({ capture, existing?, commit })  isolated test consumer only
//
// Act only when `proceed` is true. In `off`, skip all of this: admit returns the existing
// decision and no admission. In `observe`, `proceed` repeats the existing decision and `would`
// holds the new one. A missing admission or reservation never proceeds, so skip later steps
// when observe returns none.
//
// route          a key of ROUTES. request.existingChild turns a launch route into a follow-up.
// request        { intent, message, purpose, existingChild?, claimedRole?, packetVersion?,
//                declared? }. `declared` is client or model content and can only add duties.
// host           host records only:
//   control      { enabled, paused }
//   grant        { state: "live" | "revoked" | "lost", revision, evaluatedRevision?, grants,
//                ownerAssignments? }, or null when it was lost
//   operation, roles, request, and the HOST_KEYS below, in the evaluator's shapes
//   approval     { id, version, role, route, target, access, output }, when a plan approval applies
//   commitmentCheck  true only for a route shown to recheck a protected act when it happens
//   relied       revisions of other records this operation relies on
// existing       { id, result: "allow" | "hold" | "refuse" } from today's checks. It is never softened.
// lifecycle      { recordId, ledgerIds, sessionStep, attempt: { id, lineage, seat?, maxSpend?,
//                assignment?, parent? }, roundId? | round? , decisionRef? }. ledgerIds [] means
//                that no ceiling is set. A fallback is a second attempt on the same assignment.
import { evaluateCouncil } from "./council-adapters.mjs";
import * as obligations from "./council-obligations.mjs";
import { HOST_JUDGMENT } from "./host-council-attempts.mjs";
import { COUNCIL_HOST_CAPABILITY, digest, loadContract } from "./host-council-policy.mjs";

export const ROUTES = Object.freeze({
  EP01: ["B02", "fresh"], EP02: ["B02", "fresh"], EP03: ["B02", "fresh"], EP04: ["B02", "fresh"], EP05: ["B02", "fresh"],
  EP06: ["B03", "resumed"], STEER: ["B03", "resumed"], EP07: ["B04", "queued"], EP08: ["B03", "resumed"], EP09: ["B03", "resumed"],
  EP10: ["B03", "resumed"], EP11: ["B05", "resumed"], EP12: ["B06", "queued"], MUTATION: ["B07", "fresh"],
});
const HOST_KEYS = ["candidate", "inspection", "observedEffects", "priorTriggers", "dismissals", "evidence", "custody", "planning", "reliance",
  "disputes", "delegations", "exceptions", "independenceClaims", "contributions", "requiredLineages", "recordSupport", "repair", "assessments",
  "ownerDecisions", "requiredDecisions"];
const DISPATCH = new Set(["B02", "B03", "B04", "B05"]);
const PROTECTED = new Set(["P01", "P02", "P03", "P04"]);
const WORKSPACE = new Set(["none", "removed", "preserved", "unknown"]);
const MAX_REEVALUATIONS = 2;
// A changed operation fact stops the attempt. Own and shared records have their own rules.
const DRIFT = { request: ["G01.b:stale", "refuse"], grant: ["G01.b:stale", "refuse"], control: ["G01.b:stale", "refuse"], route: ["G01.b:stale", "refuse"],
  role: ["G01.b:stale", "refuse"], target: ["G01.b:stale", "refuse"], delivery: ["G04.a:uncertain", "hold"], policy: ["G06.a:stale", "hold"], relied: ["G06.a:stale", "hold"] };

const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
const object = value => isObject(value) ? value : {};
const array = value => Array.isArray(value) ? value : [];
const records = value => array(value).map(object);
const text = value => typeof value === "string" && value.trim() !== "";
const unique = values => [...new Set(values)];
const strictest = results => ["refuse", "hold", "allow"].find(item => results.includes(item)) ?? "allow";
const limit = result => ["allow", "refuse"].includes(result) ? result : "hold";
const finding = (code, result, reason) => ({ code, result, reason });

function unavailable({ boundary, modes, safeguards }) {
  const enforced = records(modes).some(item => item.boundary === boundary && !["off", "observe"].includes(item.mode));
  return { boundary: boundary ?? null, result: "not_evaluable", would: "would_hold", failed: true, primaryCode: null, reasonCodes: [], notices: [],
    evaluations: [], duties: [], applied: { result: strictest([...records(safeguards).map(item => limit(item.result)), ...(enforced ? ["hold"] : [])]),
      codes: enforced ? ["safeguard:evaluator_unavailable"] : [] } };
}

/**
 * The shared call into the real evaluator for every host module. `trusted` must come from
 * host records; client or model content belongs in `declared`. `record` is the host's
 * lifecycle record, null when the host confirms there is none, and undefined when unknown.
 */
export function evaluateHostBoundary({ boundary, trusted, declared, record, subjects, ledgers, attempt, selection, demand, modes, safeguards, now,
  contract = loadContract() } = {}) {
  try {
    if (isObject(trusted) && trusted === declared) throw new Error("caller content cannot be a host fact");
    return evaluateCouncil({ obligations, judgment: HOST_JUDGMENT, contract, boundary, trusted, declared, record, recordTrusted: record !== undefined,
      subjects, ledgers, attempt, selection, demand, modes, safeguards, now });
  } catch { return unavailable({ boundary, modes, safeguards }); }
}

// ---------------------------------------------------------------------------
// Facts
// ---------------------------------------------------------------------------

const captured = new WeakSet();

function authorityOf(grant, now) {
  if (grant === undefined) return undefined;
  // Authority held only in memory ends with the process. That is a loss, not a revocation.
  if (!isObject(grant) || grant.state === "lost") return { state: "ended", grants: [], ownerAssignments: [] };
  const revisions = { evaluatedRevision: grant.evaluatedRevision ?? grant.revision, currentRevision: grant.revision };
  if (grant.state !== "live") return { state: grant.state, ...revisions, grants: [], ownerAssignments: [] };
  return { state: "live", ...revisions, ownerAssignments: array(grant.ownerAssignments),
    grants: records(grant.grants).filter(item => item.expiresAt === undefined || Number.isFinite(item.expiresAt) && now < item.expiresAt) };
}

const accessOf = effects => ["external", "product_write"].find(kind => effects.some(effect => effect.kind === kind))
  ?? (effects.some(effect => effect.kind !== "read") ? "report_write" : "read");

const protectedActs = ({ performs, effects }) => unique([...array(performs), ...records(effects).flatMap(effect => [
  ...(effect.kind === "external" && effect.exposes !== false ? ["P03"] : []), ...(effect.irreversible === true ? ["P02"] : [])])]).filter(rule => PROTECTED.has(rule));

/** Builds evaluator facts and the fact vector. Only facts made here are accepted later. */
export function captureFacts({ route, request, host, policy, now, ownAttempt } = {}) {
  const own = object(host), asked = object(request), operation = object(own.operation), effects = records(operation.effects), findings = [];
  const [base, kind] = Object.hasOwn(ROUTES, route) ? ROUTES[route] : ["B02", "fresh"];
  const boundary = base === "B02" && asked.existingChild === true ? "B03" : base;
  const access = accessOf(effects), control = object(own.control), authority = authorityOf(own.grant, now);

  if (!Object.hasOwn(ROUTES, route)) findings.push(finding(null, "hold", "route_unknown"));
  if (!text(asked.intent) || !text(asked.message) || !text(asked.purpose)) findings.push(finding("G04.a:missing", "hold", "intent_missing"));
  if (typeof control.enabled !== "boolean" || typeof control.paused !== "boolean") findings.push(finding("G01.a:uncertain", "hold", "control_state_unknown"));
  // A queued item is kept when ACP is off, as it is today.
  else if (!control.enabled || control.paused) findings.push(finding("G01.a:missing", kind === "queued" ? "hold" : "refuse", "acp_off_or_route_paused"));
  if (asked.claimedRole !== undefined && asked.claimedRole !== operation.role) findings.push(finding("G03.b:prohibited", "refuse", "role_claim_conflicts"));
  if (asked.packetVersion !== undefined && ![3, 4].includes(asked.packetVersion))
    findings.push({ ...finding(null, "hold", "packet_version_unsupported"), missingVersion: asked.packetVersion });

  // A plan approval covers only the fields it names, so any gap leaves its decision missing.
  const approval = isObject(own.approval) ? own.approval : null;
  const actual = { role: operation.role, route: operation.route, target: operation.target ?? operation.folder, access, output: operation.output, version: own.request?.version };
  const approved = approval && Object.keys(actual).every(key => approval[key] !== undefined && approval[key] === actual[key]);
  const decision = approval ? { kind: "acceptance", subject: `approval:${approval.id}`, version: String(approval.version), structured: true } : null;

  const deliveries = Array.isArray(own.deliveries) ? own.deliveries.filter(item => item?.id !== (ownAttempt ?? null)) : undefined;
  // No later gate is shown for an agent's protected act, so the missing mechanism holds dispatch.
  const uncommitted = DISPATCH.has(boundary) && own.commitmentCheck !== true ? protectedActs(operation).map(rule => `${rule}.a`) : [];
  const trusted = { ...Object.fromEntries(HOST_KEYS.filter(key => own[key] !== undefined).map(key => [key, own[key]])),
    request: { ...object(own.request), kind }, operation: { ...operation, id: asked.intent }, roles: own.roles,
    ...(authority ? { authority } : {}), ...(deliveries ? { deliveries } : {}), policy: policy?.policy, overlays: policy?.overlays,
    ...(decision ? { requiredDecisions: [...array(own.requiredDecisions), decision], ownerDecisions: [...array(own.ownerDecisions), ...(approved ? [decision] : [])] } : {}),
    unsupported: unique([...array(own.unsupported), ...array(policy?.unsupported), ...uncommitted]) };
  const { authority: _authority, deliveries: _deliveries, roles: _roles, operation: _operation, policy: _policy, overlays: _overlays, ...relied } = trusted;
  const binding = { intent: asked.intent, message: asked.message, purpose: asked.purpose, actor: operation.actor, route, role: operation.role,
    target: actual.target, access, output: operation.output, boundary, policy: policy?.digest, capability: COUNCIL_HOST_CAPABILITY };
  const groups = { request: [asked.intent, asked.message, asked.purpose], grant: trusted.authority, control, route: [route, operation.route, operation.actor],
    role: [own.roles, operation.role, asked.claimedRole], target: trusted.operation, delivery: deliveries, policy: policy?.digest, relied: [relied, own.relied] };
  const facts = Object.freeze({ boundary, trusted, declared: object(asked.declared), findings, binding, policy, now,
    preparationOnly: uncommitted.length === 0, vector: Object.freeze(Object.fromEntries(Object.entries(groups).map(([key, value]) => [key, digest(value)]))) });
  captured.add(facts);
  return facts;
}

const driftBetween = (before, after) => Object.keys(DRIFT).filter(group => before[group] !== after[group]);

function driftFindings(before, facts) {
  if (!captured.has(facts)) return [finding(null, "hold", "facts_not_captured")];
  return driftBetween(before.vector, facts.vector).map(group => group === "grant" && facts.trusted.authority?.state === "ended"
    ? finding("G01.a:missing", "hold", "grant_lost") : finding(...DRIFT[group], `${group}_changed`));
}

// ---------------------------------------------------------------------------
// Admission, reservation and contact
// ---------------------------------------------------------------------------

export function createHostAdmission({ store, evaluate = evaluateHostBoundary, onObservation } = {}) {
  // Private to this instance, so a copied, forged or model-supplied record is never accepted.
  const admissions = new WeakMap(), reservations = new WeakMap();

  function outcome(mode, findings, extra = {}) {
    const result = strictest(findings.map(item => item.result)), codes = unique(findings.map(item => item.code).filter(text));
    return { ...extra, mode, result: mode === "enforce" ? result : "allow", would: result, proceed: mode !== "enforce" || result === "allow",
      primaryCode: findings.find(item => item.result === result && item.code)?.code ?? null, codes, reasons: findings.map(item => item.reason) };
  }
  const notIssued = () => ({ ...outcome("enforce", [finding(null, "hold", "not_issued_by_this_host")]), reservation: null });

  function eventOf(facts, { attempt, round, roundId, decisionRef }) {
    const { parent: _parent, ...spec } = object(attempt);
    // The record treats a repeated intent as the same attempt, so it gets the attempt ID.
    // The logical intent, shared by a fallback, is the assignment.
    const bound = { ...spec, intent: spec.id, role: facts.trusted.operation.role, assignment: spec.assignment ?? facts.binding.intent };
    return round ? { type: "reserve_round", round, attempt: bound, ...(decisionRef ? { decisionRef } : {}) }
      : { type: "reserve_attempt", attempt: bound, ...(roundId ? { roundId } : {}) };
  }

  function decide({ facts, lifecycle, existing, demand, selection, subjects }, issue) {
    if (!captured.has(facts)) return { ...notIssued(), admission: null };
    const { boundary, policy } = facts, mode = policy?.modeAt(boundary) ?? "off", prior = existing ? limit(existing.result) : "allow";
    const base = { boundary, mode, route: facts.binding.route, admission: null };
    if (mode === "off") return { ...base, proceed: prior === "allow", result: prior, would: null, primaryCode: null, codes: [], evaluation: null, capability: policy?.capability ?? null };

    const safeguards = existing ? [{ id: existing.id ?? "existing_check", result: existing.result }] : [];
    const current = lifecycle && store ? store.read(lifecycle) : {}, event = lifecycle ? eventOf(facts, lifecycle) : undefined;
    const findings = [...facts.findings];
    if (DISPATCH.has(boundary) && store?.delivered(facts.binding)) findings.push(finding("G04.a:conflict", "hold", "already_delivered"));
    let evaluation;
    try {
      evaluation = evaluate({ boundary, trusted: facts.trusted, declared: facts.declared, demand, record: current.record, ledgers: current.ledgers, subjects, selection,
        attempt: event && { event, expectedRevision: current.revisions }, modes: policy.modes, safeguards, now: facts.now, contract: policy.contract });
      if (!isObject(evaluation?.applied)) throw new Error("the evaluator returned no decision");
    } catch { evaluation = unavailable({ boundary, modes: policy.modes, safeguards }); }

    const would = strictest([prior, limit(evaluation.result), ...findings.map(item => item.result)]);
    const result = mode === "enforce" ? strictest([prior, limit(evaluation.applied.result), ...findings.map(item => item.result)]) : prior;
    const codes = unique([...findings.map(item => item.code).filter(text), ...evaluation.reasonCodes]);
    const revoked = facts.trusted.authority?.state === "revoked" && codes.includes("G01.b:stale");
    const answer = { ...base, proceed: result === "allow", result, would, codes, reasons: findings.map(item => item.reason), failed: evaluation.failed === true,
      primaryCode: revoked ? "G01.b:stale" : findings.find(item => item.result === would && item.code)?.code ?? evaluation.primaryCode,
      basis: evaluation.basis ?? null, releasePath: evaluation.releasePath ?? null, unaffectedWork: evaluation.unaffectedWork ?? null,
      alternative: facts.preparationOnly || result === "allow" ? null : "preparation_only",
      missingVersion: findings.find(item => item.missingVersion !== undefined)?.missingVersion ?? null, evaluation };
    if (mode === "observe") try { onObservation?.({ boundary, route: answer.route, would, codes, failed: answer.failed }); } catch { /* observing never affects the route */ }
    if (!issue || !answer.proceed || !DISPATCH.has(boundary) || !event || !store) return answer;
    const admission = Object.freeze({ kind: "council_admission", boundary });
    admissions.set(admission, { mode, facts, event, expected: current.revisions, lifecycle, used: false });
    return { ...answer, admission };
  }

  function reserveAttempt({ admission, facts }) {
    const held = admissions.get(admission);
    if (!held || held.used) return notIssued();
    const { mode, lifecycle, event, expected } = held, drift = driftFindings(held.facts, facts);
    if (drift.length) return { ...outcome(mode, drift), status: "changed", reservation: null };
    const { intent, message, purpose } = held.facts.binding;
    let result;
    try {
      result = store.reserve({ recordId: lifecycle.recordId, ledgerIds: lifecycle.ledgerIds, event, expected,
        meta: { intent, message, purpose, parent: lifecycle.attempt.parent ?? null, sessionStep: lifecycle.sessionStep !== false } });
    } catch { result = { ok: false, code: null, result: "hold", reason: "store_unavailable" }; }
    if (!result.ok) return { ...outcome(mode, [finding(result.code, result.result, result.reason)]), status: result.reason === "revision_conflict" ? "changed" : "held", reservation: null };
    held.used = true;
    const reservation = Object.freeze({ kind: "council_reservation", attemptId: result.ref.attemptId });
    reservations.set(reservation, { mode, facts: held.facts, ref: result.ref, own: store.own(result.ref) });
    return { ...outcome(mode, []), status: "reserved", reservation, revisions: result.revisions };
  }

  // Reads facts, evaluates and reserves. A lost race contacts nobody and starts again.
  // An `admission` from an earlier check is tried first, and counts as the first evaluation.
  function admitAndReserve({ capture, admission, ...request }) {
    let last;
    for (let round = 0; round <= MAX_REEVALUATIONS; round += 1) {
      const admitted = round === 0 && admission ? { proceed: true, admission } : decide({ ...request, facts: capture() }, true);
      if (!admitted.proceed || !admitted.admission) return { ...admitted, reservation: null };
      last = { ...admitted, ...reserveAttempt({ admission: admitted.admission, facts: capture() }) };
      if (last.status !== "changed" || last.mode !== "enforce") return last;
    }
    return { ...last, result: "hold", proceed: false, reasons: ["facts_still_changing"] };
  }

  function commitMark(reservation, change) {
    const held = reservations.get(reservation);
    if (!held || !store.mark(held.ref, change)) return notIssued();
    held.own = store.own(held.ref);
    return outcome(held.mode, []);
  }

  // Synchronous by design: nothing may be awaited between a passing check and the adapter call.
  function check({ reservation, facts }, gate, release) {
    const held = reservations.get(reservation);
    if (!held) return notIssued();
    const findings = [...driftFindings(held.facts, facts), ...gate(store.attempt(held.ref)), ...store.conditions(held.ref)];
    if (store.own(held.ref) !== held.own) findings.push(finding("G04.a:conflict", "hold", "own_record_changed"));
    const answer = outcome(held.mode, findings);
    if (answer.proceed && release) commitMark(reservation, release);
    return answer;
  }

  function recordAttemptEvent(reservation, { type, ...detail }) {
    const held = reservations.get(reservation);
    if (!held) return { ok: false, reason: "not_issued_by_this_host" };
    const { meta } = store.attempt(held.ref);
    const [event, change] = {
      session_contacted: [{ type: "contact" }, {}],
      session_unknown: [{ type: "uncertain" }, {}],
      prompt_confirmed: [{ type: "contact" }, { prompt: "confirmed" }],
      prompt_unknown: [{ type: "uncertain" }, { prompt: "unknown" }],
      completed: [detail.judgment ? { type: "result", judgment: detail.judgment, spend: detail.spend }
        : { type: "settle", contacted: true, spend: detail.spend, evidenceRef: detail.evidenceRef }, meta.promptReleased ? { prompt: "confirmed" } : {}],
    }[type] ?? [];
    if (!event) return { ok: false, reason: "event_unsupported" };
    const result = store.event(held.ref, event, change);
    if (result.ok) held.own = store.own(held.ref);
    return result;
  }

  /**
   * Settles an attempt that will go no further. "none" is believed only if the final check
   * never released the adapter call, or with evidence from the adapter. Anything else
   * unproven stays uncertain and blocks a fallback.
   */
  function stop(reservation, { contact, evidenceRef, spend, workspace = "unknown" } = {}) {
    const held = reservations.get(reservation);
    if (!held) return { ok: false, reason: "not_issued_by_this_host" };
    const { attempt, meta } = store.attempt(held.ref);
    const actual = attempt.state === "contacted" || contact === "confirmed" ? "confirmed"
      : attempt.state !== "uncertain" && !meta.contactReleased || contact === "none" && text(evidenceRef) ? "none" : "unknown";
    const promptUnknown = meta.promptReleased && meta.prompt !== "confirmed";
    const event = actual === "unknown" || promptUnknown && actual !== "none" ? { type: "uncertain" }
      : { type: "settle", contacted: actual === "confirmed", evidenceRef, ...(actual === "confirmed" ? { spend } : {}) };
    const result = store.event(held.ref, event, promptUnknown && actual !== "none" ? { prompt: "unknown" } : {});
    if (result.ok) held.own = store.own(held.ref);
    return { ok: result.ok, reason: result.reason, contact: actual, workspace: WORKSPACE.has(workspace) ? workspace : "unknown",
      prompt: meta.prompt === "confirmed" ? "confirmed" : promptUnknown && actual !== "none" ? "unknown" : "not-dispatched" };
  }

  return Object.freeze({
    admit: request => decide(request, true),
    preview: request => ({ ...decide(request, false), preview: true }),
    reserveAttempt,
    admitAndReserve,
    recordAttemptEvent,
    stop,
    recover: () => store.recover(),

    recheck({ admission, facts }) {
      const held = admissions.get(admission);
      if (!held) return { ...notIssued(), status: "not_evaluable" };
      const findings = driftFindings(held.facts, facts);
      return { ...outcome(held.mode, findings), status: !captured.has(facts) ? "not_evaluable" : findings.length ? "changed" : "current" };
    },

    markContactPossible: reservation => commitMark(reservation, { marker: true }),
    markPromptPossible: reservation => commitMark(reservation, { promptPossible: true }),
    /** The same facts and conditions, without releasing a contact. */
    checkCurrent: request => check(request, () => [], null),
    checkBeforeContact: request => check(request, ({ meta }) => meta.marker ? [] : [finding("G04.a:missing", "hold", "contact_marker_missing")], { contactReleased: true }),
    checkBeforePrompt: request => check(request, ({ attempt, meta }) => [
      ...(meta.promptPossible && meta.contactReleased ? [] : [finding("G04.a:missing", "hold", "prompt_marker_missing")]),
      ...(meta.sessionStep && attempt.state === "reserved" ? [finding("G04.a:uncertain", "hold", "session_contact_not_recorded")] : []),
    ], { promptReleased: true }),

    /** Shows the B07 interface in isolation. Agent tool writes do not pass through here. */
    commitMutation({ capture, commit, ...request }) {
      const facts = capture();
      const answer = facts.boundary === "B07" ? decide({ ...request, facts }, false) : { ...notIssued(), reasons: ["wrong_boundary"] };
      const latest = answer.mode === "enforce" && answer.proceed ? outcome("enforce", driftFindings(facts, capture())) : answer;
      if (!latest.proceed) return { ...answer, ...latest, committed: false };
      return { ...answer, committed: true, value: commit() };
    },
  });
}

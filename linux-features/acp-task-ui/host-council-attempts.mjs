// Isolated attempt store for Council host admission. It applies the judgment module's own
// `advance` to one in-memory state, all or nothing. It is not durable: Phase 4 replaces it.
//
// meta, per attempt (host facts the judgment record does not hold):
//   { intent, message, purpose, parent?, sessionStep, marker, contactReleased,
//     promptPossible, promptReleased, prompt: "none" | "confirmed" | "unknown" }
//   marker           committed before the first call that may reach a provider
//   contactReleased  the final check passed, so the adapter call may have started
import { bridgeJudgment } from "./council-adapters.mjs";
import * as judgment from "./council-judgment.mjs";
import { ADVANCE_REASON_CODES } from "./council-obligations.mjs";
import { stable } from "./host-council-policy.mjs";

const OPEN = new Set(["reserved", "contacted", "uncertain"]);
const CLOSED_ROUNDS = new Set(["complete", "closed_incomplete", "released"]);
const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
const array = value => Array.isArray(value) ? value : [];
const isCount = value => Number.isSafeInteger(value) && value >= 0;
const keyOf = ({ recordId, attemptId }) => JSON.stringify([recordId, attemptId]);
const attemptIn = (record, attemptId) => array(record?.attempts).find(item => item.id === attemptId);
const finding = (code, result, reason) => ({ code, result, reason });

/**
 * The judgment module's `advance`, except that a ceiling which is full only because of
 * uncertain usage is reported as unknown. It still holds, but not as a known overrun.
 */
function hostAdvance(input) {
  const result = judgment.advance(input);
  if (result.ok || !["ceiling_exceeded", "usage_unknown"].includes(result.reason)) return result;
  const reasons = array(result.reasons).map(entry => {
    const ledger = array(input.ledgers).find(item => item.id === entry.ledger);
    const amount = ledger?.unit === "calls" ? 1 : input.event?.attempt?.maxSpend;
    return entry.reason === "ceiling_exceeded" && ledger && ledger.limit - ledger.actual - ledger.reserved >= amount
      ? { ...entry, reason: "usage_unknown" } : entry;
  });
  // An unresolved delivery must not be hidden by the uncertain usage it caused.
  const primary = reasons.find(entry => entry.reason === "ceiling_exceeded") ?? reasons.find(entry => entry.reason !== "usage_unknown") ?? reasons[0];
  return { ...result, reason: primary?.reason ?? result.reason, reasons };
}

/** The real judgment module, with the host's reading of uncertain usage. */
export const HOST_JUDGMENT = Object.freeze({ ...judgment, advance: hostAdvance });
const dispatch = bridgeJudgment({ judgment: HOST_JUDGMENT });

function refusal(reason) {
  const [sub, condition, result] = Object.hasOwn(ADVANCE_REASON_CODES, reason) ? ADVANCE_REASON_CODES[reason] : ["G04.a", "uncertain", "hold"];
  return { ok: false, reason, code: `${sub}:${condition}`, result };
}

const revisionsOf = (record, ledgers) => ({ record: record.revision, ledgers: Object.fromEntries(ledgers.map(item => [item.id, item.revision])) });

export function createAttemptStore(initial = {}) {
  const source = structuredClone(initial), byId = items => new Map(array(items).map(item => [item.id, item]));
  let state = { records: byId(source.records), ledgers: byId(source.ledgers), meta: new Map(array(source.meta)), costs: new Map(array(source.costs)) };

  // While a total and its shares disagree, usage under their ceilings is unknown. A proven total
  // that still waits for shares is already known under a ceiling that covers all its attempts.
  // An unproven one stands in for its named attempt, under each of that attempt's ceilings.
  const view = (from, id) => {
    const ledger = from.ledgers.get(id);
    if (!ledger) return ledger;
    const costs = [...from.costs.values()], waiting = costs.filter(cost => cost.shares === null && array(cost.standIn?.ledgers).includes(id));
    if (costs.some(cost => cost.disputed && cost.ledgers.includes(id))) return { ...ledger, actual: null };
    if (!waiting.length) return ledger;
    const known = { ...ledger };
    for (const { body, standIn } of waiting) {
      for (const ref of standIn.covers.map(index => body.covers[index])) {
        const { status, amount } = attemptIn(from.records.get(ref.recordId), ref.attemptId).cost.spend;
        if (["uncertain", "actual"].includes(status)) known[status] -= amount;
      }
      known.actual += body.total;
    }
    return known;
  };

  // Computes the next state. Nothing is visible until the caller assigns it.
  const apply = (from, recordId, event, { ledgerIds, expected, reserving = false } = {}) => {
    const record = from.records.get(recordId);
    if (!record) return { ok: false, reason: "history_unknown" };
    const ids = ledgerIds ?? attemptIn(record, event.attemptId)?.ledgers ?? [];
    const ledgers = ids.map(id => reserving ? view(from, id) : from.ledgers.get(id));
    if (!ledgers.every(Boolean)) return { ok: false, reason: "call_usage_unknown" };
    const result = (reserving ? dispatch : judgment).advance({ record, ledgers, event, expectedRevision: expected ?? revisionsOf(record, ledgers) });
    if (!result.ok) return { ok: false, reason: result.reason };
    const next = { ...from, records: new Map(from.records).set(recordId, result.record), ledgers: new Map(from.ledgers) };
    // A reservation was decided on the view, so only what it changed goes back to the ledger.
    for (const ledger of result.ledgers) next.ledgers.set(ledger.id, reserving
      ? { ...from.ledgers.get(ledger.id), reserved: ledger.reserved, revision: ledger.revision } : ledger);
    return { ok: true, reason: result.reason, state: next, effects: result.effects, revisions: revisionsOf(result.record, result.ledgers) };
  };
  const withMeta = (from, ref, change) => ({ ...from, meta: new Map(from.meta).set(keyOf(ref), { ...from.meta.get(keyOf(ref)), ...change }) });
  const spendLedgers = (from, attempt) => array(attempt?.ledgers).filter(id => from.ledgers.get(id)?.unit === "spend").sort();

  // Several cost events in one commit: all of them apply, or none does.
  const applyCosts = (from, covers, amounts) => {
    let next = from;
    for (const [index, ref] of covers.entries()) {
      if (amounts[index] === null) continue;
      const result = apply(next, ref.recordId, { type: "cost", attemptId: ref.attemptId, spend: amounts[index] });
      if (!result.ok) return result;
      next = result.state;
    }
    return { ok: true, state: next };
  };

  const store = {
    isolated: true,

    read({ recordId, ledgerIds = [] }) {
      const record = state.records.get(recordId), ledgers = ledgerIds.map(id => view(state, id));
      const known = record !== undefined && ledgers.every(Boolean);
      return structuredClone({ record, ledgers: known ? ledgers : undefined, revisions: known ? revisionsOf(record, ledgers) : undefined });
    },

    /** The only way to reserve. `expected` must be the revisions that were evaluated. */
    reserve({ recordId, ledgerIds = [], event, expected, meta = {} }) {
      const result = apply(state, recordId, event, { ledgerIds, expected, reserving: true });
      if (!result.ok) return refusal(result.reason);
      const ref = { recordId, attemptId: event.attempt.id };
      state = withMeta(result.state, ref, { ...meta, marker: false, contactReleased: false, promptPossible: false, promptReleased: false, prompt: "none" });
      return { ok: true, ref, revisions: result.revisions };
    },

    /** An event about one attempt, with the host facts that belong in the same commit. */
    event(ref, event, change = {}) {
      const result = apply(state, ref.recordId, { ...event, attemptId: ref.attemptId });
      if (!result.ok) return { ok: false, reason: result.reason };
      state = withMeta(result.state, ref, change);
      return { ok: true, reason: result.reason, effects: result.effects, revisions: result.revisions };
    },

    /** Owner, subject and ceiling events. Reservations are refused here. */
    recordEvent({ recordId, event, ledgerIds = [] }) {
      if (["reserve_round", "reserve_attempt"].includes(event?.type)) return { ok: false, reason: "reserve_through_admission" };
      const result = apply(state, recordId, event, { ledgerIds });
      if (result.ok) state = result.state;
      return { ok: result.ok, reason: result.reason, effects: result.effects ?? [] };
    },

    mark(ref, change) {
      if (!attemptIn(state.records.get(ref.recordId), ref.attemptId)) return false;
      state = withMeta(state, ref, change);
      return true;
    },

    attempt(ref) {
      return structuredClone({ attempt: attemptIn(state.records.get(ref.recordId), ref.attemptId), meta: state.meta.get(keyOf(ref)) });
    },

    /** Own records must equal what this attempt last committed. */
    own: ref => stable(store.attempt(ref)),

    /** True once this exact message was delivered. A new revision of the request has a new message. */
    delivered: ({ intent, message, purpose }) => [...state.meta.values()].some(item => item.prompt === "confirmed"
      && item.intent === intent && item.message === message && item.purpose === purpose),

    /** Shared records may move. These conditions must still hold for this attempt. */
    conditions(ref) {
      const record = state.records.get(ref.recordId), attempt = attemptIn(record, ref.attemptId), found = [];
      if (!attempt || !OPEN.has(attempt.state)) return [finding("G04.a:conflict", "hold", "attempt_not_open")];
      if (attempt.state === "uncertain") found.push(finding("G04.a:uncertain", "hold", "delivery_uncertain"));
      for (const id of attempt.ledgers) {
        const { limit, actual, reserved, uncertain } = view(state, id) ?? {};
        if (![limit, actual, reserved, uncertain].every(isCount)) found.push(finding("G01.a:uncertain", "hold", "usage_unknown"));
        else if (actual + reserved > limit) found.push(finding("G01.a:missing", "refuse", "ceiling_exceeded"));
        else if (actual + reserved + uncertain > limit) found.push(finding("G01.a:uncertain", "hold", "usage_unknown"));
      }
      for (const [key, meta] of state.meta) {
        const [recordId, attemptId] = JSON.parse(key);
        if (recordId === ref.recordId && meta.parent === ref.attemptId && attemptIn(record, attemptId)?.state !== "settled")
          found.push(finding("G04.a:uncertain", "hold", "nested_attempt_unsettled"));
      }
      if (!attempt.roundId) return found;
      const round = array(record.rounds).find(item => item.id === attempt.roundId), ended = round?.closing ?? round?.closedBy;
      if (!round) found.push(finding("G04.a:conflict", "hold", "round_unknown"));
      else if (ended === "stopped") found.push(finding("G01.b:stale", "refuse", "round_stopped"));
      else if (ended || CLOSED_ROUNDS.has(round.state)) found.push(finding("G06.a:stale", "hold", "round_superseded"));
      else if (round.state === "escalated") found.push(finding("S01.c:missing", "hold", "owner_direction_required"));
      else if (round.seats.find(item => item.number === attempt.seat)?.occupant !== attempt.lineage) found.push(finding("G04.a:conflict", "hold", "seat_reassigned"));
      return found;
    },

    /**
     * One report for attempts that already settled with unknown spend.
     * covers [{ recordId, attemptId }]; `proven` means the total is shown to cover them all.
     * One attempt holds one spend amount for all its ceilings. So a proven total is charged
     * once only when every attempt has the same spend ceilings. Otherwise it is known only
     * under the ceilings that cover every attempt, and a narrower ceiling keeps its
     * reservations uncertain until shares arrive. An unproven total goes to `named` alone.
     */
    recordCost({ reportId, total, covers, named, proven = false }) {
      const body = { total, covers, named: named ?? null, proven }, known = state.costs.get(reportId);
      if (known) return stable(known.body) === stable(body) ? { ok: true, changed: false, allocation: known.allocation } : { ok: false, reason: "report_id_reused" };
      const refs = array(covers), attempts = refs.map(ref => attemptIn(state.records.get(ref.recordId), ref.attemptId));
      if (typeof reportId !== "string" || !isCount(total) || !refs.length || new Set(refs.map(keyOf)).size !== refs.length) return { ok: false, reason: "report_invalid" };
      if (attempts.some(item => item?.state !== "settled")) return { ok: false, reason: "attempt_unsettled" };
      // A second report, or a cost the attempt already has, would count the same spend twice.
      const reported = new Set([...state.costs.values()].flatMap(cost => cost.body.covers.map(keyOf)));
      if (refs.some(ref => reported.has(keyOf(ref)))) return { ok: false, reason: "attempt_already_reported" };
      if (attempts.some(item => !["uncertain", "unknown"].includes(item.cost.spend.status))) return { ok: false, reason: "cost_already_recorded" };
      const together = new Set(attempts.map(item => stable(spendLedgers(state, item)))).size === 1;
      const allocation = refs.length === 1 || !proven ? "named" : together ? "combined" : "unallocated";
      // An attempt's actual spend cannot change later. So it is written now only when no share can
      // alter it; otherwise the view shows the total and the shares are written when they arrive.
      const final = refs.length === 1 || allocation === "combined";
      const waiting = final ? [] : allocation === "named" ? [refs.findIndex(ref => ref.attemptId === named)] : refs.map((_ref, index) => index);
      if (waiting.includes(-1)) return { ok: false, reason: "named_attempt_required" };
      const standIn = final ? null : { covers: waiting, ledgers: spendLedgers(state, attempts[waiting[0]])
        .filter(id => waiting.every(index => attempts[index].ledgers.includes(id))) };
      const result = applyCosts(state, refs, refs.map((_ref, index) => !final ? null : index === 0 ? total : 0));
      if (!result.ok) return result;
      const cost = { body: structuredClone(body), allocation, shares: null, disputed: false, ledgers: [...new Set(attempts.flatMap(item => spendLedgers(state, item)))],
        standIn };
      // The visible usage of these ceilings changes, so an earlier evaluation of them is stale.
      const ledgers = new Map(result.state.ledgers);
      for (const id of standIn?.ledgers ?? []) ledgers.set(id, { ...ledgers.get(id), revision: ledgers.get(id).revision + 1 });
      state = { ...result.state, ledgers, costs: new Map(state.costs).set(reportId, cost) };
      return { ok: true, changed: true, allocation };
    },

    /** Shares for an earlier report, in the order of its `covers`. They never raise its total. */
    itemizeCost({ reportId, shares }) {
      const cost = state.costs.get(reportId);
      if (!cost || !Array.isArray(shares) || shares.length !== cost.body.covers.length || !shares.every(isCount)) return { ok: false, reason: "shares_invalid" };
      if (!cost.disputed && stable(cost.shares) === stable(shares)) return { ok: true, changed: false, disputed: false };
      const sum = shares.reduce((total, share) => total + share, 0);
      if (sum !== cost.body.total) {
        state = { ...state, costs: new Map(state.costs).set(reportId, { ...cost, disputed: true, disputedShares: [...shares] }) };
        return { ok: true, changed: true, disputed: true, countedAtLeast: Math.max(sum, cost.body.total) };
      }
      if (cost.shares) return cost.disputed && stable(cost.shares) === stable(shares)
        ? (state = { ...state, costs: new Map(state.costs).set(reportId, { ...cost, disputed: false }) }, { ok: true, changed: true, disputed: false })
        : { ok: false, reason: "shares_already_recorded" };
      // Every attempt takes its own share, unless the whole total was already written.
      const result = applyCosts(state, cost.body.covers, shares.map(share => cost.standIn ? share : null));
      if (!result.ok) return result;
      state = { ...result.state, costs: new Map(state.costs).set(reportId, { ...cost, shares: [...shares], disputed: false }) };
      return { ok: true, changed: true, disputed: false };
    },

    /** After a restart: no marker proves no contact; a marker leaves delivery uncertain. */
    recover() {
      const returned = [], uncertain = [];
      for (const record of state.records.values()) for (const { id: attemptId, state: was } of record.attempts) {
        if (!OPEN.has(was)) continue;
        const ref = { recordId: record.id, attemptId }, unsent = was === "reserved" && state.meta.get(keyOf(ref))?.marker === false;
        const result = unsent ? store.event(ref, { type: "settle", contacted: false }) : store.event(ref, { type: "uncertain" });
        (unsent && result.ok ? returned : uncertain).push(ref);
      }
      return { returned, uncertain };
    },

    snapshot: () => structuredClone({ records: [...state.records.values()], ledgers: [...state.ledgers.values()], meta: [...state.meta], costs: [...state.costs] }),

    /** Replace in-memory state from a durably stored Phase 4 snapshot. */
    hydrate(next) {
      if (!isObject(next)) throw new TypeError("attempt store hydrate requires a snapshot object");
      const copy = structuredClone(next);
      state = {
        records: byId(copy.records),
        ledgers: byId(copy.ledgers),
        meta: new Map(array(copy.meta)),
        costs: new Map(array(copy.costs)),
      };
    },
  };
  return Object.freeze(store);
}

export const isAttemptRef = value => isObject(value) && typeof value.recordId === "string" && typeof value.attemptId === "string";

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  advance,
  continuationOf,
  coverageOf,
  createRecord,
  independenceOf,
  migrateRecord,
  repairStatusOf,
} from "../../plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration/scripts/council-judgment.mjs";

const DUTY = "S01.b";
const QUESTION = "Is the whole proposal sound?";

function deepFreeze(value) {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    Object.values(value).forEach(deepFreeze);
  }
  return value;
}

const fresh = (ledgers = [], id = "decision") => ({
  record: createRecord({ id, newDecision: true }).record,
  ledgers,
});

const ledger = (id, unit, limit, usage = {}) => ({
  id, unit, limit, actual: 0, reserved: 0, uncertain: 0, revision: 1, ...usage,
});

const revisionsOf = ({ record, ledgers }) => ({
  record: record.revision,
  ledgers: Object.fromEntries(ledgers.map((entry) => [entry.id, entry.revision])),
});

/** Runs one event on frozen inputs, so any mutation of them throws. */
function run({ record, ledgers }, event, expectedRevision = revisionsOf({ record, ledgers })) {
  return advance(deepFreeze({ record, ledgers, event, expectedRevision }));
}

function apply(state, ...events) {
  return events.reduce((current, event) => {
    const next = run(current, event);
    assert.equal(next.ok, true, `${event.type}: ${next.reason}`);
    return next;
  }, state);
}

function assertHeld(state, event, reason) {
  const result = run(state, event);
  assert.equal(result.ok, false, event.type);
  assert.equal(result.reason, reason);
  assert.equal(result.record, state.record);
  assert.equal(result.ledgers, state.ledgers);
  assert.deepEqual(result.effects, []);
  return result;
}

const attempt = (id, seat, lineage, extra = {}) => ({ id, intent: `intent-${id}`, seat, lineage, ...extra });

const reserveRound = (subject, first, { seats = 3, ceilings = [], ...extra } = {}) => ({
  type: "reserve_round",
  round: {
    subject,
    base: "base-1",
    dependencies: [],
    scope: "whole proposal",
    completion: "every seat valid",
    ceilings,
    seats: Array.from({ length: seats }, () => ({ question: QUESTION, coverage: [DUTY] })),
  },
  attempt: first,
  ...extra,
});

const reserve = (spec) => ({ type: "reserve_attempt", attempt: spec });

const report = (attemptId, lineage, verdict, extra = {}, event = {}) => ({
  type: "result",
  attemptId,
  judgment: { id: `judgment-${attemptId}`, lineage, verdict, complete: true, ...extra },
  ...event,
});

/** Dispatches a full cohort, then reports one verdict per seat. */
function fullRound(state, subject, verdicts) {
  const lineages = ["A", "B", "C"];
  const ids = verdicts.map((_, index) => `${subject}-${lineages[index]}`);
  return apply(
    state,
    reserveRound(subject, attempt(ids[0], 1, "A"), { seats: verdicts.length }),
    ...ids.slice(1).map((id, index) => reserve(attempt(id, index + 2, lineages[index + 1]))),
    ...ids.map((id, index) => report(id, lineages[index], verdicts[index])),
  );
}

const lastRound = (state) => state.record.rounds.at(-1);
const coverage = (state, candidate, duty = DUTY) => coverageOf({ record: state.record, duty, candidate });
const effectTypes = (result) => result.effects.map((effect) => effect.type);

describe("critique rounds", () => {
  it("keeps three identical questions as one round with three seats and judgments", () => {
    const state = fullRound(fresh(), "v1", ["accept", "accept", "accept"]);
    assert.equal(state.record.rounds.length, 1);
    assert.deepEqual(lastRound(state).seats.map((seat) => [seat.number, seat.occupant]), [[1, "A"], [2, "B"], [3, "C"]]);
    assert.equal(lastRound(state).state, "complete");
    assert.deepEqual(state.record.consumedOrdinals, [1]);
    assert.equal(state.record.judgments.length, 3);
    assert.deepEqual(coverage(state, "v1"), {
      validLineages: ["A", "B", "C"], favorable: true, openFindings: [], missing: [],
    });
    // Early acceptance stops; unused rounds create no obligation.
    assertHeld(state, reserveRound("v1", attempt("again", 1, "A")), "subject_already_assessed");
  });

  it("reaches the same state whichever first result commits first", () => {
    const start = apply(fresh(), reserveRound("v1", attempt("a", 1, "A")), reserve(attempt("b", 2, "B")));
    const results = [report("a", "A", "accept"), report("b", "B", "revise")];
    for (const order of [results, results.toReversed()]) {
      const state = apply(start, ...order);
      assert.deepEqual(state.record.consumedOrdinals, [1]);
      assert.equal(state.record.judgments.length, 2);
      assert.equal(lastRound(state).state, "consumed");
    }
  });

  it("treats repeated events as harmless and emits no second contact", () => {
    const events = [reserveRound("v1", attempt("a", 1, "A")), { type: "contact", attemptId: "a" }, report("a", "A", "accept")];
    const state = apply(fresh([ledger("calls", "calls", 3)]), ...events);
    for (const event of events) {
      const repeated = run(state, event);
      assert.equal(repeated.ok, true);
      assert.equal(repeated.changed, false);
      assert.equal(repeated.record, state.record);
      assert.deepEqual(repeated.effects, []);
    }
    assertHeld(state, report("a", "A", "revise", { id: "another" }), "attempt_already_reported");
  });

  it("stops after three consumed rounds and shows a later change as unassessed (A05, A19)", () => {
    let state = fresh();
    for (const subject of ["v1", "v2", "v3"]) state = fullRound(state, subject, ["revise"]);
    assert.deepEqual(state.record.consumedOrdinals, [1, 2, 3]);
    assertHeld(state, reserveRound("v4", attempt("d", 1, "D")), "rounds_exhausted");
    const changed = coverage(state, "v4");
    assert.equal(changed.favorable, false);
    assert.ok(changed.missing.includes("stale_judgment"));
    // The owner may resolve the critique; that adds no round and no acceptance.
    const resolved = apply(state, { type: "owner_resolve", decisionRef: "owner-1", subject: "v3" });
    assertHeld(resolved, reserveRound("v4", attempt("d", 1, "D")), "rounds_exhausted");
    assert.equal(coverage(resolved, "v3").favorable, false);
  });

  it("escalates an early reject and resumes only on an owner decision (A42)", () => {
    const state = apply(
      fresh(),
      reserveRound("v1", attempt("a", 1, "A")),
      reserve(attempt("b", 2, "B")),
      report("a", "A", "reject"),
    );
    assert.equal(lastRound(state).state, "escalated");
    assert.deepEqual(effectTypes(state), ["pause_undispatched_seats", "notify_owner"]);
    assertHeld(state, reserve(attempt("c", 3, "C")), "round_escalated");
    const finished = apply(
      state,
      report("b", "B", "accept"),
      { type: "owner_resume", decisionRef: "owner-1" },
      reserve(attempt("c", 3, "C")),
      report("c", "C", "accept"),
    );
    assert.equal(lastRound(finished).state, "complete");
    // Resuming the cohort is not direction for a later ordinal.
    assertHeld(finished, reserveRound("v2", attempt("d", 1, "A")), "owner_direction_owed");
  });

  it("requires owner direction after a reject that arrives last (A43)", () => {
    const state = fullRound(fresh(), "v1", ["accept", "accept", "reject"]);
    assert.equal(lastRound(state).state, "complete");
    const result = coverage(state, "v1");
    assert.deepEqual([result.favorable, result.missing], [false, []]);
    const next = reserveRound("v2", attempt("d", 1, "A"));
    assertHeld(state, next, "owner_direction_owed");
    const direction = { type: "owner_direction", rejection: "judgment-v1-C", decisionRef: "owner-1" };
    assertHeld(state, direction, "next_round_not_authorized");
    const directed = apply(state, { ...direction, authorizesNextRound: true }, next);
    assert.equal(lastRound(directed).ordinal, 2);
    // Releasing that ordinal unused leaves the same direction in force.
    const reused = apply(
      directed,
      { type: "settle", attemptId: "d", contacted: false },
      { type: "release_round" },
      reserveRound("v3", attempt("e", 1, "A")),
    );
    assert.equal(lastRound(reused).ordinal, 2);
  });

  it("consumes the ordinal on a partial report but leaves its seat incomplete", () => {
    const state = apply(fresh(), reserveRound("v1", attempt("a", 1, "A"), { seats: 1 }), report("a", "A", "accept", { complete: false }));
    assert.deepEqual(state.record.consumedOrdinals, [1]);
    assert.equal(lastRound(state).seats[0].state, "incomplete");
    const partial = coverage(state, "v1");
    assert.equal(partial.favorable, false);
    assert.ok(partial.missing.includes("seat:1") && partial.missing.includes("incomplete_report"));
    const completed = apply(
      state,
      reserve(attempt("a2", 1, "A")),
      report("a2", "A", "accept", { continuationRef: "judgment-a" }),
    );
    assert.equal(lastRound(completed).state, "complete");
    assert.deepEqual(coverage(completed, "v1").validLineages, ["A"]);
    assert.equal(coverage(completed, "v1").favorable, true);
  });

  it("drains a superseded round before the next ordinal", () => {
    const closing = apply(
      fresh(),
      reserveRound("v1", attempt("a", 1, "A")),
      reserve(attempt("b", 2, "B")),
      { type: "contact", attemptId: "b" },
      report("a", "A", "accept"),
      { type: "subject_changed", subject: "v2" },
    );
    assert.deepEqual([lastRound(closing).state, lastRound(closing).closing], ["consumed", "superseded"]);
    assertHeld(closing, reserve(attempt("c", 3, "C")), "round_closing");
    assertHeld(closing, reserveRound("v2", attempt("d", 1, "A")), "round_unfinished");
    assertHeld(closing, { type: "owner_resume", decisionRef: "owner-1" }, "superseded_round_cannot_resume");
    const closed = apply(closing, report("b", "B", "accept"));
    assert.equal(lastRound(closed).state, "closed_incomplete");
    assert.deepEqual(lastRound(closed).missingSeats, [3]);
    assert.ok(coverage(closed, "v1").missing.includes("round:closed_incomplete"));
    assert.equal(lastRound(apply(closed, reserveRound("v2", attempt("d", 1, "A")))).ordinal, 2);
  });

  it("lets the owner withdraw a stop while the round is closing", () => {
    const stopped = apply(
      fresh(),
      reserveRound("v1", attempt("a", 1, "A")),
      { type: "contact", attemptId: "a" },
      { type: "owner_stop", decisionRef: "owner-1" },
    );
    assertHeld(stopped, reserve(attempt("b", 2, "B")), "round_closing");
    const resumed = apply(stopped, { type: "owner_resume", decisionRef: "owner-2" }, reserve(attempt("b", 2, "B")));
    assert.equal(lastRound(resumed).closing, null);
    const released = apply(stopped, { type: "settle", attemptId: "a", contacted: true });
    assert.equal(lastRound(released).state, "released");
    assertHeld(released, reserveRound("v1", attempt("c", 1, "A")), "owner_stop_in_effect");
  });

  it("attaches a late objection to its original round and reopens reliance", () => {
    const state = apply(
      fresh(),
      reserveRound("v1", attempt("a", 1, "A"), { seats: 2 }),
      reserve(attempt("b", 2, "B")),
      report("a", "A", "accept"),
      { type: "settle", attemptId: "b", contacted: true },
      reserve(attempt("c", 2, "C")),
      report("c", "C", "accept"),
    );
    assert.equal(coverage(state, "v1").favorable, true);
    const late = apply(state, report("b", "B", "reject"));
    assert.equal(late.record.judgments.at(-1).late, true);
    assert.equal(lastRound(late).state, "complete");
    assert.deepEqual(late.record.consumedOrdinals, [1]);
    assert.ok(effectTypes(late).includes("reopen_reliance"));
    assert.equal(coverage(late, "v1").favorable, false);
    assertHeld(late, reserveRound("v2", attempt("d", 1, "A")), "owner_direction_owed");
  });

  it("rejects verdicts from another vocabulary and critics outside a round (A29)", () => {
    const state = apply(fresh(), reserveRound("v1", attempt("a", 1, "A")));
    for (const verdict of ["block", "blocking", "approve", undefined]) {
      assertHeld(state, report("a", "A", verdict), "verdict_invalid");
    }
    const loose = { id: "x", intent: "intent-x", lineage: "X", role: "critic", assignment: "extra critique" };
    assertHeld(state, reserve(loose), "critic_requires_round");
  });
});

describe("attempts and ceilings", () => {
  it("lets one of two racing reservations commit", () => {
    const state = fresh([ledger("shared", "calls", 1)]);
    const expected = revisionsOf(state);
    const winner = apply(state, reserveRound("v1", attempt("a", 1, "A")));
    assert.deepEqual(winner.nextRevision, { record: 1, ledgers: { shared: 2 } });
    const loser = run(winner, reserveRound("v1", attempt("b", 1, "B")), expected);
    assert.equal(loser.reason, "revision_conflict");
    assert.deepEqual(loser.stale, ["decision", "shared"]);
    assert.equal(loser.record, winner.record);

    // Another decision did not change, but the ceiling it shares did.
    const other = { record: fresh([], "other").record, ledgers: winner.ledgers };
    const work = reserve({ id: "w", intent: "intent-w", lineage: "W", role: "workhorse", assignment: "slice-1" });
    assert.deepEqual(run(other, work, { record: 0, ledgers: { shared: 1 } }).stale, ["shared"]);
    assertHeld(other, work, "ceiling_exceeded");
    const roomy = apply({ ...other, ledgers: [ledger("shared", "calls", 1)] }, work);
    assert.deepEqual(roomy.record.consumedOrdinals, []);
  });

  it("never lets a raised ceiling replace reconciliation", () => {
    const state = apply(
      fresh([ledger("calls", "calls", 1)]),
      reserveRound("v1", attempt("a", 1, "A")),
      { type: "uncertain", attemptId: "a" },
    );
    assert.equal(state.ledgers[0].uncertain, 1);
    const replacement = reserve(attempt("b", 1, "B"));
    const refused = assertHeld(state, replacement, "ceiling_exceeded");
    assert.deepEqual(refused.reasons.map((entry) => entry.reason), ["ceiling_exceeded", "delivery_uncertain"]);
    const raised = apply(state, { type: "raise_ceiling", ledger: "calls", limit: 3, decisionRef: "owner-1" });
    assert.equal(raised.record, state.record);
    assertHeld(raised, replacement, "delivery_uncertain");
    assertHeld(raised, { type: "settle", attemptId: "a", contacted: true }, "reconciliation_evidence_required");
    const settled = apply(raised, { type: "settle", attemptId: "a", contacted: true, evidenceRef: "log-1" }, replacement);
    assert.deepEqual([settled.ledgers[0].actual, settled.ledgers[0].reserved, settled.ledgers[0].uncertain], [1, 1, 0]);
    assert.deepEqual(lastRound(settled).seats[0].replaced, ["A"]);
  });

  it("requires room for both calls and spend", () => {
    const start = (calls, spend) => fresh([ledger("calls", "calls", calls), ledger("spend", "spend", spend)]);
    const event = (extra) => reserveRound("v1", attempt("a", 1, "A", extra));
    assertHeld(start(1, 0), event({ maxSpend: 5 }), "ceiling_exceeded");
    assertHeld(start(0, 9), event({ maxSpend: 5 }), "ceiling_exceeded");
    assertHeld(start(1, 9), event({}), "spend_unbounded");
    assert.equal(run(start(1, 5), event({ maxSpend: 5 })).ok, true);
    // With only a call ceiling, unknown cost does not hold the attempt.
    assert.equal(run(fresh([ledger("calls", "calls", 1)]), event({})).ok, true);
    assertHeld(fresh([ledger("calls", "calls", 3, { actual: null })]), event({}), "usage_unknown");
    assertHeld(fresh(), reserveRound("v1", attempt("a", 1, "A"), { ceilings: ["grant"] }), "ledger_missing");
  });

  it("keeps unknown spend charged until late evidence replaces it once", () => {
    const state = apply(
      fresh([ledger("spend", "spend", 6)]),
      reserveRound("v1", attempt("a", 1, "A", { maxSpend: 5 })),
      { type: "settle", attemptId: "a", contacted: true },
    );
    assert.equal(state.ledgers[0].uncertain, 5);
    assertHeld(state, reserve(attempt("b", 1, "A", { maxSpend: 5 })), "ceiling_exceeded");
    const known = apply(state, { type: "cost", attemptId: "a", spend: 1 });
    assert.deepEqual([known.ledgers[0].actual, known.ledgers[0].uncertain], [1, 0]);
    assert.equal(run(known, { type: "cost", attemptId: "a", spend: 1 }).changed, false);
    assertHeld(known, { type: "cost", attemptId: "a", spend: 2 }, "cost_already_recorded");
    assert.equal(run(known, reserve(attempt("b", 1, "A", { maxSpend: 5 }))).ok, true);
  });

  it("shows an overrun in full and blocks further attempts", () => {
    const state = apply(
      fresh([ledger("spend", "spend", 6)]),
      reserveRound("v1", attempt("a", 1, "A", { maxSpend: 5 })),
      { type: "settle", attemptId: "a", contacted: true, spend: 8 },
    );
    assert.equal(state.ledgers[0].actual, 8);
    assert.ok(effectTypes(state).includes("ceiling_overrun"));
    assertHeld(state, reserve(attempt("b", 1, "A", { maxSpend: 0 })), "ceiling_exceeded");
  });

  it("returns a no-contact reservation but never refunds a contacted one", () => {
    const start = apply(fresh([ledger("calls", "calls", 3)]), reserveRound("v1", attempt("a", 1, "A")));
    const returned = apply(start, { type: "settle", attemptId: "a", contacted: false });
    assert.equal(returned.ledgers[0].actual + returned.ledgers[0].reserved, 0);
    const released = apply(
      start,
      { type: "contact", attemptId: "a" },
      { type: "settle", attemptId: "a", contacted: true },
      { type: "subject_changed", subject: "v2" },
    );
    assert.equal(lastRound(released).state, "released");
    assert.deepEqual(released.record.consumedOrdinals, []);
    const reused = apply(released, reserveRound("v2", attempt("b", 1, "A")));
    assert.equal(lastRound(reused).ordinal, 1);
    assert.equal(reused.ledgers[0].actual, 1);
  });
});

describe("history", () => {
  const withRounds = (id, count) => ({
    ...createRecord({ id, newDecision: true }).record,
    consumedOrdinals: Array.from({ length: count }, (_, index) => index + 1),
  });
  const source = (record) => ({ record, expectedRevision: record.revision });

  it("starts at zero only for a new decision", () => {
    const next = reserveRound("v1", attempt("a", 1, "A"));
    assert.equal(run(fresh(), next).ok, true);
    const unknown = { record: createRecord({ id: "old" }).record, ledgers: [] };
    assertHeld(unknown, next, "history_unknown");
    const renamed = createRecord({ id: "renamed", newDecision: true, ancestors: [withRounds("old", 3)] });
    assertHeld({ record: renamed.record, ledgers: [] }, next, "rounds_exhausted");
  });

  it("merges to the lowest remaining allowance and retires its sources (A43)", () => {
    const state = { record: withRounds("one", 1), ledgers: [] };
    const merged = apply(state, { type: "merge", id: "shared", sources: [source(withRounds("three", 3))] });
    assertHeld(merged, reserveRound("v9", attempt("a", 1, "A")), "rounds_exhausted");
    assert.deepEqual(merged.record.ancestors, ["one", "three"]);
    assert.equal(merged.sources.length, 2);
    assertHeld({ record: merged.sources[0].record, ledgers: [] }, reserveRound("v9", attempt("a", 1, "A")), "record_merged");
    const staleSource = { record: withRounds("three", 3), expectedRevision: 9 };
    assertHeld(state, { type: "merge", id: "shared", sources: [staleSource] }, "revision_conflict");
  });

  it("waits for unfinished rounds and carries owed direction through a merge", () => {
    const running = apply(fresh([], "running"), reserveRound("v1", attempt("a", 1, "A")));
    const merge = (record) => ({ type: "merge", id: "shared", sources: [source(record)] });
    assertHeld(fresh(), merge(running.record), "merge_waits_for_round");
    const rejected = fullRound(fresh([], "rejected"), "v1", ["reject"]);
    const merged = apply(fresh(), merge(rejected.record));
    assertHeld(merged, reserveRound("v2", attempt("b", 1, "A")), "owner_direction_owed");
  });

  it("imports known cohorts, holds ambiguity, and repeats safely", () => {
    const cohort = (index) => ({ grouping: "one_cohort", evidenceRef: `log-${index}`, judgments: [`old-${index}`] });
    const judged = (index) => ({ id: `old-${index}`, lineage: "A", verdict: "revise" });
    const next = reserveRound("v9", attempt("z", 1, "Z"));
    const importing = (evidence) => migrateRecord({ id: "old", evidence });
    const known = importing({ rounds: [cohort(1)], ungroupedAssessments: 0, judgments: [judged(1)], contributions: [] });
    assert.equal(lastRound(apply({ record: known.record, ledgers: [] }, next)).ordinal, 2);

    const ambiguous = { rounds: [cohort(1), cohort(2)], ungroupedAssessments: 1, judgments: [judged(1), judged(2)] };
    const first = importing(ambiguous);
    assertHeld({ record: first.record, ledgers: [] }, next, "history_ambiguous");
    const repeated = migrateRecord({ id: "old", evidence: ambiguous, existing: first.record });
    assert.deepEqual([repeated.ok, repeated.changed, repeated.record], [true, false, first.record]);
    const disagreeing = migrateRecord({ id: "old", evidence: { rounds: [], ungroupedAssessments: 0 }, existing: first.record });
    assert.deepEqual([disagreeing.ok, disagreeing.reason, disagreeing.record], [false, "migration_disagrees", first.record]);

    for (const evidence of [null, {}, { rounds: [], ungroupedAssessments: 0 }, { rounds: [cohort(1)] }]) {
      assertHeld({ record: importing(evidence).record, ledgers: [] }, next, "history_unknown");
    }
    // A cohort whose verdicts were never recorded could hide a rejection.
    const unread = importing({ rounds: [cohort(1)], ungroupedAssessments: 0, contributions: [] });
    assertHeld({ record: unread.record, ledgers: [] }, next, "owner_direction_owed");
  });
});

describe("independence and continuity", () => {
  it("separates eligible, conflicted, and unproven judges", () => {
    const check = (contributions) => independenceOf({ contributions, judgeLineage: "A", subject: "v1" });
    const entry = (extra) => [{ lineage: "A", subject: "v1", ...extra }];
    assert.deepEqual(check([]), { eligible: true, reason: "independent" });
    assert.equal(check([{ lineage: "B", subject: "v1", kind: "authored" }]).eligible, true);
    assert.equal(check(entry({ kind: "advised", material: false })).eligible, true);
    for (const kind of ["authored", "coauthored", "adopted_repair"]) {
      assert.deepEqual(check(entry({ kind })), { eligible: false, reason: "judge_contributed" });
    }
    assert.equal(check(entry({ inheritedContext: true })).reason, "inherited_producer_context");
    assert.equal(check(undefined).reason, "contribution_history_unknown");
    for (const unclear of [entry({ kind: "advised" }), entry({ kind: "other" }), [{ kind: "authored" }], [null]]) {
      assert.deepEqual(check(unclear), { eligible: false, reason: "contribution_record_incomplete" });
    }
  });

  it("lets a returning judge reassess without adding a lineage (A34)", () => {
    let state = fullRound(fresh(), "v1", ["revise"]);
    const earlierJudgment = state.record.judgments[0];
    const ask = (extra = {}) => continuationOf({
      earlierJudgment, judgeLineage: "A", responsibility: QUESTION, contributions: [], subject: "v2", ...extra,
    });
    assert.equal(ask().allowed, true);
    assert.equal(ask().addsIndependentLineage, false);
    assert.equal(ask({ judgeLineage: "B" }).reason, "different_lineage");
    assert.equal(ask({ responsibility: "Another question" }).reason, "different_responsibility");
    assert.equal(ask({ contributions: null }).reason, "contribution_history_unknown");
    const contribution = { lineage: "A", subject: "v2", kind: "adopted_repair" };
    assert.equal(ask({ contributions: [contribution] }).reason, "judge_contributed");

    const contributed = apply(state, { type: "contribution", contribution });
    assertHeld(contributed, reserveRound("v2", attempt("next", 1, "A")), "judge_contributed");
    assert.equal(run(contributed, reserveRound("v2", attempt("next", 1, "B"))).ok, true);

    state = fullRound(state, "v2", ["accept"]);
    assert.deepEqual(coverage(state, "v2").validLineages, ["A"]);
    const two = coverage(state, "v2", { subObligationId: DUTY, requiredLineages: 2 });
    assert.deepEqual([two.favorable, two.missing], [false, ["lineages:1/2"]]);
  });

  it("gives one lineage one seat", () => {
    const state = apply(fresh(), reserveRound("v1", attempt("a", 1, "A")));
    assertHeld(state, reserve(attempt("a2", 2, "A")), "lineage_already_seated");
  });
});

describe("findings and coverage", () => {
  const reviewed = (verdict, extra = {}) => apply(
    fresh(),
    reserve({
      id: "r", intent: "intent-r", lineage: "R", role: "code-reviewer", assignment: "review",
      subject: "c1", responsibility: "review", coverage: ["P01.c"],
    }),
    report("r", "R", verdict, extra),
  );
  const close = (disposition, extra = {}) => ({
    type: "finding",
    findingId: "f1",
    disposition,
    evidence: { ref: "check-1", candidate: "c1", shown: true },
    ...extra,
  });

  it("keeps Code Reviewer judgments outside critique rounds", () => {
    const state = reviewed("approve");
    assert.deepEqual(state.record.consumedOrdinals, []);
    assert.equal(coverage(state, "c1", "P01.c").favorable, true);
    assert.equal(coverage(state, "c2", "P01.c").favorable, false);
    assert.deepEqual(coverage(state, "c1", "P02.c").validLineages, []);
    assert.deepEqual(effectTypes(reviewed("changes-requested")), ["return_to_producer"]);
    assert.deepEqual(effectTypes(reviewed("blocking")), ["notify_owner"]);
  });

  it("closes a material finding only on evidence and required concurrence", () => {
    const state = reviewed("approve", { findings: [{ id: "f1" }] });
    const favorable = (event) => coverage(apply(state, event), "c1", "P01.c").favorable;
    assert.equal(coverage(state, "c1", "P01.c").openFindings[0].id, "f1");
    assert.equal(favorable(close("accept")), true);
    assert.equal(favorable(close("accept", { evidence: undefined })), false);
    assert.equal(favorable(close("accept", { evidence: { ref: "check-1", candidate: "c0", shown: true } })), false);
    assert.equal(favorable(close("defer")), false);
    assert.equal(favorable(close("reject")), false);
    assert.equal(favorable(close("reject", { concurrence: { lineage: "R", ref: "reply-1" } })), true);
    const other = { lineage: "S", ref: "reply-2" };
    assert.equal(favorable(close("reject", { concurrence: other })), false);
    assert.equal(favorable(close("reject", { concurrence: { ...other, ownerDirectionRef: "owner-1" } })), true);
    assert.equal(coverage(reviewed("approve", { findings: [{ id: "f1", material: false }] }), "c1", "P01.c").favorable, true);
  });

  it("holds on an unmet condition and on missing facts", () => {
    const conditional = (met) => coverage(reviewed("approve", { conditions: [{ text: "run the check", met }] }), "c1", "P01.c");
    assert.equal(conditional(true).favorable, true);
    assert.deepEqual(conditional(false).missing, ["unmet_condition"]);
    const state = reviewed("approve");
    for (const input of [{}, { record: state.record }, { record: state.record, duty: "P01.c" }]) {
      const result = coverageOf(input);
      assert.equal(result.favorable, false);
      assert.equal(result.missing.length, 1);
    }
    const unproven = { ...state.record, contributions: null };
    assert.ok(coverageOf({ record: unproven, duty: "P01.c", candidate: "c1" }).missing.includes("contribution_history_unknown"));
  });
});

describe("repair progress (A24)", () => {
  const repair = (attemptId, extra = {}) => ({
    type: "repair", invariant: "cache stays valid", attemptId, outcome: "failed", claim: `claim ${attemptId}`, ...extra,
  });
  const status = (state, extra = {}) => repairStatusOf({
    ledger: state.record.repairs, invariant: "cache stays valid", ...extra,
  });

  it("stops after two failures whoever repaired and whatever it is called", () => {
    const once = apply(fresh(), repair("r1"));
    assert.equal(status(once, { claim: "a different claim" }).status, "continue");
    assert.equal(status(once, { claim: "Claim  R1" }).reason, "no_new_evidence");
    const twice = apply(once, repair("r2", { invariant: "cache is fresh", sameInvariantAs: "cache stays valid", outcome: "reassigned" }));
    for (const invariant of ["cache stays valid", "cache is fresh"]) {
      assert.deepEqual(
        repairStatusOf({ ledger: twice.record.repairs, invariant, claim: "another claim" }),
        { status: "stop", reason: "failed_repair_limit", failures: 2 },
      );
    }
    assert.equal(run(twice, repair("r1")).changed, false);
    assert.deepEqual(twice.record.consumedOrdinals, []);
  });

  it("allows one more attempt on a new premise or check within any stricter budget", () => {
    const twice = apply(fresh(), repair("r1"), repair("r2"));
    assert.equal(status(twice, { premise: "the clock was wrong" }).status, "continue");
    assert.equal(status(twice, { check: "compare both clocks" }).status, "continue");
    assert.equal(status(twice, { premise: "the clock was wrong", budget: 2 }).reason, "repair_budget_exhausted");
    const thrice = apply(twice, repair("r3", { premise: "the clock was wrong" }));
    assert.equal(status(thrice, { premise: "The clock was wrong" }).status, "stop");
    assert.equal(repairStatusOf({ ledger: null, invariant: "x" }).reason, "repair_history_unknown");
  });

  it("stops early without progress and names a question that returns unanswered", () => {
    const stuck = apply(fresh(), repair("r1", { outcome: "no_progress" }));
    assert.equal(status(stuck, { claim: "a different claim" }).reason, "no_new_evidence");
    const handoff = (id, from, to, evidence = "trace-1") => ({
      type: "handoff", id, invariant: "cache stays valid", question: "Who owns expiry?", evidence, from, to,
    });
    const looped = apply(fresh(), handoff("h1", "investigator", "architect"), handoff("h2", "architect", "planner"));
    assert.equal(status(looped).status, "continue");
    const returned = status(apply(looped, handoff("h3", "planner", "investigator")));
    assert.deepEqual([returned.status, returned.missingDecision], ["stalled", "Who owns expiry?"]);
    assert.equal(status(apply(looped, handoff("h3", "planner", "investigator", "trace-2"))).status, "continue");
  });
});


describe("owner resume", () => {
  it("lifts the stop and keeps a separate owner resolution", () => {
    const stopped = apply(
      fresh(),
      reserveRound("v1", attempt("a", 1, "A")),
      { type: "contact", attemptId: "a" },
      { type: "owner_stop", decisionRef: "owner-1" },
      { type: "owner_resolve", decisionRef: "owner-2", subject: "v1" },
    );
    const resumed = apply(stopped, { type: "owner_resume", decisionRef: "owner-3" });
    assert.equal(lastRound(resumed).closing, null);
    assert.equal(resumed.record.stopped, null);
    assert.deepEqual(resumed.record.resolution, { decisionRef: "owner-2", subject: "v1", reopened: false });

    const objected = apply(resumed, { type: "result", attemptId: "a", judgment: { id: "judgment-a", lineage: "A", verdict: "revise", complete: true } });
    assert.equal(objected.record.resolution.reopened, true);
  });
});

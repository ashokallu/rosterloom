import assert from "node:assert/strict";
import test from "node:test";
import { createRecord } from "./council-judgment.mjs";
import { createAttemptStore } from "./host-council-attempts.mjs";

const ledger = (id, unit, limit) => ({ id, unit, limit, actual: 0, reserved: 0, uncertain: 0, revision: 0 });
const open = (...ledgers) => createAttemptStore({ records: [createRecord({ id: "task", newDecision: true }).record], ledgers });
const ref = attemptId => ({ recordId: "task", attemptId });
const usage = (store, id) => { const { actual, reserved, uncertain } = store.read({ recordId: "task", ledgerIds: [id] }).ledgers[0]; return [actual, reserved, uncertain]; };
const reserve = (store, id, ledgerIds, maxSpend, expected) => store.reserve({ recordId: "task", ledgerIds, expected: expected ?? store.read({ recordId: "task", ledgerIds }).revisions,
  event: { type: "reserve_attempt", attempt: { id, intent: id, lineage: `lineage-${id}`, role: "workhorse", assignment: id, maxSpend } } });
const settled = (store, id, ledgerIds, maxSpend) => {
  assert.equal(reserve(store, id, ledgerIds, maxSpend).ok, true);
  assert.equal(store.event(ref(id), { type: "settle", contacted: true }).ok, true);
};

test("a reservation commits every ledger or none, and only once", () => {
  const store = open(ledger("calls", "calls", 2), ledger("spend", "spend", 5));
  const stale = store.read({ recordId: "task", ledgerIds: ["calls", "spend"] }).revisions;
  assert.deepEqual([reserve(store, "a", ["calls", "spend"], 6).code, usage(store, "calls")], ["G01.a:missing", [0, 0, 0]]);
  assert.equal(reserve(store, "a", ["calls", "spend"], 3).ok, true);
  assert.deepEqual([usage(store, "calls"), usage(store, "spend")], [[0, 1, 0], [0, 3, 0]]);
  assert.equal(reserve(store, "b", ["calls", "spend"], 1, stale).reason, "revision_conflict");
  assert.equal(reserve(store, "a", ["calls", "spend"], 3).code, "G04.a:uncertain");
  assert.deepEqual(usage(store, "calls"), [0, 1, 0]);
  assert.equal(reserve(store, "b", ["absent"]).code, "G01.a:uncertain");
  assert.equal(store.recordEvent({ recordId: "task", event: { type: "reserve_attempt" } }).reason, "reserve_through_admission");
});

test("unknown cost holds a spend ceiling but not a call ceiling", () => {
  const store = open(ledger("calls", "calls", 2), ledger("spend", "spend", 5));
  assert.equal(reserve(store, "a", ["calls", "spend"]).code, "G01.a:uncertain");
  assert.equal(reserve(store, "a", ["calls"]).ok, true);
  assert.equal(reserve(store, "b", []).ok, true);
});

test("TR15: a restart returns unmarked attempts and keeps marked ones uncertain", () => {
  const store = open(ledger("calls", "calls", 3));
  for (const id of ["unmarked", "marked", "sent"]) reserve(store, id, ["calls"]);
  store.mark(ref("marked"), { marker: true });
  store.mark(ref("sent"), { marker: true });
  store.event(ref("sent"), { type: "contact" });
  const restarted = createAttemptStore(store.snapshot()), result = restarted.recover();
  assert.deepEqual([result.returned, result.uncertain], [[ref("unmarked")], [ref("marked"), ref("sent")]]);
  assert.deepEqual(usage(restarted, "calls"), [1, 0, 1]);
  assert.equal(reserve(restarted, "marked", ["calls"]).code, "G04.a:uncertain");
});

test("TR22: one trusted total is charged once to a shared ceiling", () => {
  const store = open(ledger("spend", "spend", 10)), covers = [ref("turn"), ref("steer")];
  settled(store, "turn", ["spend"], 8);
  settled(store, "steer", ["spend"], 2);
  const report = { reportId: "report-1", total: 9, covers, proven: true };
  assert.deepEqual(store.recordCost(report), { ok: true, changed: true, allocation: "combined" });
  assert.deepEqual(usage(store, "spend"), [9, 0, 0]);
  assert.equal(store.recordCost(report).changed, false);
  assert.equal(store.recordCost({ ...report, total: 8 }).reason, "report_id_reused");
  assert.equal(store.itemizeCost({ reportId: "report-1", shares: [7, 2] }).ok, true);
  assert.deepEqual(usage(store, "spend"), [9, 0, 0]);
  assert.deepEqual([reserve(store, "large", ["spend"], 2).code, reserve(store, "small", ["spend"], 1).ok], ["G01.a:missing", true]);
});

test("TR23: a partly shared ceiling stays uncertain until shares arrive", () => {
  const store = open(ledger("shared", "spend", 10), ledger("steers", "spend", 5));
  settled(store, "turn", ["shared"], 8);
  settled(store, "steer", ["shared", "steers"], 2);
  assert.equal(store.recordCost({ reportId: "report-1", total: 9, covers: [ref("turn"), ref("steer")], proven: true }).allocation, "unallocated");
  assert.deepEqual([usage(store, "shared"), usage(store, "steers")], [[9, 0, 0], [0, 0, 2]]);
  for (const changed of [true, false]) {
    assert.equal(store.itemizeCost({ reportId: "report-1", shares: [7, 2] }).changed, changed);
    assert.deepEqual([usage(store, "shared"), usage(store, "steers")], [[9, 0, 0], [2, 0, 0]]);
  }
});

test("shares of an unproven total replace it under every ceiling", () => {
  const store = open(ledger("shared", "spend", 20), ledger("first", "spend", 10), ledger("second", "spend", 10));
  const all = () => ["shared", "first", "second"].map(id => usage(store, id));
  settled(store, "turn", ["shared", "first"], 8);
  settled(store, "steer", ["shared", "second"], 2);
  const before = store.read({ recordId: "task", ledgerIds: ["shared"] }).revisions;
  assert.equal(store.recordCost({ reportId: "report-1", total: 9, covers: [ref("turn"), ref("steer")], named: "turn" }).allocation, "named");
  assert.deepEqual(all(), [[9, 0, 2], [9, 0, 0], [0, 0, 2]]);
  assert.equal(reserve(store, "late", ["shared"], 1, before).reason, "revision_conflict");
  for (const changed of [true, false]) {
    assert.equal(store.itemizeCost({ reportId: "report-1", shares: [7, 2] }).changed, changed);
    assert.deepEqual(all(), [[9, 0, 0], [7, 0, 0], [2, 0, 0]]);
  }
});

test("shares of an unproven total also settle attempts with the same ceiling", () => {
  const store = open(ledger("spend", "spend", 10));
  settled(store, "turn", ["spend"], 8);
  settled(store, "steer", ["spend"], 2);
  store.recordCost({ reportId: "report-1", total: 9, covers: [ref("turn"), ref("steer")], named: "turn" });
  assert.equal(store.itemizeCost({ reportId: "report-1", shares: [7, 2] }).ok, true);
  assert.deepEqual(usage(store, "spend"), [9, 0, 0]);
  assert.deepEqual(["turn", "steer"].map(id => store.attempt(ref(id)).attempt.cost.spend.amount), [7, 2]);
});

test("an attempt's spend is never reported twice", () => {
  const store = open(ledger("shared", "spend", 40), ledger("steers", "spend", 10));
  settled(store, "turn", ["shared"], 8);
  settled(store, "steer", ["shared", "steers"], 2);
  settled(store, "other", ["shared"], 4);
  settled(store, "known", ["shared"], 5);
  assert.equal(store.event(ref("known"), { type: "cost", spend: 3 }).ok, true);
  assert.equal(store.recordCost({ reportId: "report-1", total: 9, covers: [ref("turn"), ref("steer")], proven: true }).allocation, "unallocated");
  const before = store.snapshot();
  assert.deepEqual(usage(store, "shared"), [12, 0, 4]);
  for (const [covers, reason] of [[["steer", "other"], "attempt_already_reported"], [["turn"], "attempt_already_reported"],
    [["known", "other"], "cost_already_recorded"], [["known"], "cost_already_recorded"]])
    assert.equal(store.recordCost({ reportId: "report-2", total: 5, covers: covers.map(ref), named: covers[0], proven: true }).reason, reason);
  assert.deepEqual(store.snapshot(), before);
  assert.equal(store.recordCost({ reportId: "report-2", total: 4, covers: [ref("other")] }).ok, true);
  assert.deepEqual(usage(store, "shared"), [16, 0, 0]);
});

test("TR24: unproven coverage holds as unknown usage, not as an overrun", () => {
  const store = open(ledger("spend", "spend", 10)), covers = [ref("turn"), ref("steer")];
  settled(store, "turn", ["spend"], 8);
  settled(store, "steer", ["spend"], 2);
  assert.equal(store.recordCost({ reportId: "report-1", total: 9, covers }).reason, "named_attempt_required");
  assert.equal(store.recordCost({ reportId: "report-1", total: 9, covers, named: "turn" }).allocation, "named");
  assert.deepEqual(usage(store, "spend"), [9, 0, 2]);
  const next = reserve(store, "next", ["spend"], 1);
  assert.deepEqual([next.code, next.result], ["G01.a:uncertain", "hold"]);
  assert.equal(reserve(store, "known", ["spend"], 2).code, "G01.a:missing");
});

test("shares that disagree with the total hold further attempts until corrected", () => {
  const store = open(ledger("spend", "spend", 20));
  settled(store, "turn", ["spend"], 8);
  settled(store, "steer", ["spend"], 2);
  store.recordCost({ reportId: "report-1", total: 9, covers: [ref("turn"), ref("steer")], proven: true });
  const disputed = store.itemizeCost({ reportId: "report-1", shares: [8, 2] });
  assert.deepEqual([disputed.disputed, disputed.countedAtLeast], [true, 10]);
  assert.equal(reserve(store, "next", ["spend"], 1).code, "G01.a:uncertain");
  assert.equal(store.itemizeCost({ reportId: "report-1", shares: [7, 2] }).disputed, false);
  assert.equal(reserve(store, "next", ["spend"], 1).ok, true);
  assert.equal(store.recordCost({ reportId: "report-2", total: 1, covers: [ref("next")] }).reason, "attempt_unsettled");
});

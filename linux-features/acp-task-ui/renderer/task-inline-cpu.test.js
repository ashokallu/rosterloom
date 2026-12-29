"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const vm = require("node:vm");
const { acpTaskInlineFactory } = require("./task-inline.js");

const now = Date.UTC(2026, 0, 1);
const timestamp = (offset = 0) => new Date(now + offset).toISOString();
const id = (index) => index.toString(36).padStart(12, "0");

function renderer() {
  const work = { timestamps: 0, retainedRows: 0, comparisons: 0 };
  const clock = { now };
  const host = { acpEnabledForChat: () => true };
  class TestDate extends Date {
    static now() { return clock.now; }
  }
  // Instrument the injected factory without adding desktop exports or hooks.
  const source = acpTaskInlineFactory.toString()
    .replace("function activityTime(item) {", "function activityTime(item) { work.timestamps++;")
    .replace("function retainedTurnIdsForItem(item) {", "function retainedTurnIdsForItem(item) { work.retainedRows++;")
    .replace("return function (left, right) {\n      var a = key(left)",
      "return function (left, right) {\n      work.comparisons++; var a = key(left)")
    .replace("  return { Entry: Entry,", `  return { activitySourceRows, orderActivityPage, activityTurnHistory, activityResumeRecentTurn, turnScopeEvidence,
      retainedActivityIndex, sortActivitySessions, resolveResumeScopeState, activityDisplayFreshness,
      nextActivityExpiry, needsOlderTurnHistory, cardRenderSignature, cardViewSignature, Entry: Entry,`);
  const view = vm.runInNewContext(`(${source})()`, { Date: TestDate, work, __codexLinuxAcpTaskUiBridge: host });
  return { view, work, clock, host };
}

function fixture(size = 978) {
  return {
    taskId: id(size + 1), turnId: id(size + 2), previousTurnId: id(size + 3),
    pastTurnIds: Array.from({ length: 32 }, (_, index) => id(size + 4 + index)),
    snapshotAt: now, hasSnapshot: true, cards: new Map(),
    children: Array.from({ length: size }, (_, index) => ({
      childId: id(index), originTurnId: id(size + 4 + index % 32),
      status: index < 15 ? "running" : "succeeded", activityState: "idle",
      createdAt: timestamp(-index * 100), agentKind: "codex", label: "[workhorse] Session",
    })),
    resumeSort: { value: "activity" },
    resumeFilters: { roleInputs: { workhorse: { checked: true } }, agentInputs: { codex: { checked: true } } },
  };
}

function derive(view, state, reuse) {
  const history = view.activityTurnHistory(state, reuse);
  const recent = view.activityResumeRecentTurn(state, history);
  const index = view.retainedActivityIndex(state, history, history.recentTurnId, false);
  const ordered = view.sortActivitySessions(state, state.children, "activity", "sessionOrderCache");
  return { history, recent, index, ordered };
}

test("quiet renders between unchanged polls reuse derivations in host order", () => {
  const { view, work } = renderer();
  const state = fixture();
  const incoming = state.children.reverse();
  state.sort = { value: "activity" };
  const render = () => {
    const rows = view.activitySourceRows(state);
    const history = view.activityTurnHistory(state, true, rows);
    view.retainedActivityIndex(state, history, history.recentTurnId, false, rows);
    view.orderActivityPage(state, rows, false);
    return history;
  };

  const first = render();
  assert.ok(state.children[0] !== incoming[0], "the display order differs from the host order");
  const measured = { ...work };
  for (let poll = 0; poll < 3; poll++) {
    assert.ok(render() === first, "a quiet in-place render reuses host-order history");
    state.children = structuredClone(incoming);
    const latest = state.children.at(-1);
    latest.recoveryPending = true;
    assert.ok(render() === first, "the next unchanged host list still reuses history");
    assert.equal(state.children[0], latest);
    assert.deepEqual(work, measured);
  }

  state.sessionOrder = state.children.map(row => row.childId);
  state.children = structuredClone(incoming);
  const rows = view.activitySourceRows(state);
  view.orderActivityPage(state, rows, true);
  assert.equal(state.children[0], rows.at(-1), "an expanded card retains the display order");
  assert.equal(view.activitySourceRows(state), rows);
});

test("unchanged large polls reuse history and order and bind the incoming rows", () => {
  const { view, work, clock } = renderer();
  const state = fixture();
  for (const item of state.children.slice(0, 15)) item.activityObservedAt = timestamp();
  const first = derive(view, state, false);
  assert.equal(state.children.filter((row) => row.status === "running").length, 15);
  const measured = { ...work };
  assert.ok(measured.timestamps >= 978);
  assert.equal(measured.retainedRows, 978);
  assert.ok(measured.comparisons >= 977);
  for (let poll = 0; poll < 5; poll++) {
    clock.now += 3000;
    state.snapshotAt = clock.now;
    state.children = structuredClone(state.children);
    for (const item of state.children.slice(0, 15)) item.activityObservedAt = timestamp(state.snapshotAt - now);
    const next = derive(view, state, true);
    assert.deepEqual(work, measured);
    assert.equal(next.history, first.history);
    assert.equal(next.index, first.index);
    assert.equal(next.ordered[0], state.children[0]);
  }

  const changed = state.children[900];
  changed.lastActivity = { at: timestamp(100), sourceTurnId: state.turnId };
  const next = derive(view, state, true);
  assert.notEqual(next.history, first.history);
  assert.equal(view.turnScopeEvidence(next.history, state.turnId).count, 1);
  assert.equal(view.turnScopeEvidence(next.history, state.turnId).latestAt, now + 100);
  assert.equal(next.ordered[0], changed);
  assert.equal(work.retainedRows - measured.retainedRows, 978);
  assert.ok(work.timestamps > measured.timestamps && work.comparisons > measured.comparisons);

  const afterChange = { ...work };
  derive(view, state, true);
  assert.deepEqual(work, afterChange);
  const manual = derive(view, state, false);
  assert.notEqual(manual.history, next.history);
  assert.equal(work.retainedRows - afterChange.retainedRows, 978);
});

test("automatic history paging detects new council attribution on a previously known list", () => {
  const { view, work } = renderer();
  const state = fixture();
  const history = view.activityTurnHistory(state, true);
  assert.equal(view.needsOlderTurnHistory(state, history), false);
  assert.equal(work.retainedRows, 0);
  state.children = structuredClone(state.children);
  const assignedTurn = state.turnId;
  state.children[900].council = { assignments: [{ turnId: assignedTurn }] };
  const changed = view.activityTurnHistory(state, true);
  assert.notEqual(changed, history);
  assert.equal(view.needsOlderTurnHistory(state, changed), true);
  assert.equal(view.needsOlderTurnHistory(state, changed), view.needsOlderTurnHistory(state));
  state.activeTurnId = assignedTurn;
  assert.equal(view.needsOlderTurnHistory(state, changed), false);
});

test("live expiry, stale snapshots, recovery and card evidence can change Resume on identical history", () => {
  const { view, clock, host } = renderer();
  const state = fixture(2);
  const [live, closed] = state.children;
  live.activityState = "working";
  live.activityObservedAt = timestamp();
  closed.status = "succeeded";
  // A newer closed row takes priority as soon as the live observation expires.
  closed.createdAt = timestamp(1);
  const history = view.activityTurnHistory(state, true);
  const index = () => view.retainedActivityIndex(state, history, view.activityResumeRecentTurn(state, history), true);
  assert.equal(view.activityResumeRecentTurn(state, history), closed.originTurnId);
  assert.equal(index().byTurn.has(live.originTurnId), false);
  assert.equal(view.nextActivityExpiry(state, "live", state.children), now + 45000);
  const sort = () => view.sortActivitySessions(state, state.children, "active", "sessionOrderCache");
  assert.equal(sort()[0], live);

  clock.now = now + 45001;
  state.snapshotAt = clock.now;
  assert.equal(view.activityTurnHistory(state, true), history);
  assert.equal(view.activityResumeRecentTurn(state, history), live.originTurnId);
  assert.equal(index().byTurn.has(live.originTurnId), true);
  assert.equal(view.nextActivityExpiry(state, "live", state.children), 0);
  assert.equal(sort()[0], closed);

  clock.now = now;
  state.snapshotAt = now;
  assert.equal(index().byTurn.has(live.originTurnId), false);
  state.snapshotFailed = true;
  assert.equal(view.activityDisplayFreshness(state), "unavailable");
  assert.equal(index().byTurn.has(live.originTurnId), true);
  state.snapshotFailed = false;
  live.recoveryPending = true;
  assert.equal(index().byTurn.has(live.originTurnId), true);
  live.recoveryPending = false;
  assert.equal(index().byTurn.has(live.originTurnId), false);
  state.cards.set(live.childId, { resumeResult: { textContent: "Checked" } });
  assert.equal(index().byTurn.has(live.originTurnId), true);
  host.acpEnabledForChat = () => false;
  assert.equal(view.activityDisplayFreshness(state), "unavailable");
});

test("turn and filter changes recompute candidates and order reuse retains new action data", () => {
  const { view, work } = renderer();
  const state = fixture(2);
  const [first, second] = state.children;
  state.resumeScope = "all";
  const resolve = () => view.resolveResumeScopeState(state, null, state.previousTurnId,
    state.pastTurnIds[0], 1, state.turnId, "resumeOrder");
  assert.equal(resolve().candidates.length, 2);
  state.resumeFilters.agentInputs.codex.checked = false;
  assert.equal(resolve().candidates.length, 0);
  state.resumeFilters.agentInputs.codex.checked = true;
  state.resumeScope = "current";
  state.turnId = first.originTurnId;
  assert.equal(resolve().candidates[0], first);
  const before = view.activityTurnHistory(state, true);
  state.turnId = second.originTurnId;
  state.pastTurnIds.reverse();
  assert.notEqual(view.activityTurnHistory(state, true), before);
  assert.equal(resolve().candidates[0], second);

  const sort = () => view.sortActivitySessions(state, state.children, "activity", "sessionOrderCache");
  const original = sort()[0];
  const comparisons = work.comparisons;
  state.children[0] = { ...original, recoveryPending: true, targetMode: "read-only" };
  assert.equal(sort()[0], state.children[0]);
  assert.equal(work.comparisons, comparisons);
  assert.notEqual(view.cardRenderSignature(state, original, view.cardViewSignature(state)),
    view.cardRenderSignature(state, state.children[0], view.cardViewSignature(state)));
});

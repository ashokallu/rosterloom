import assert from "node:assert/strict";
import test from "node:test";

import { createRecord } from "./council-judgment.mjs";
import { isolatedActivation } from "./host-council-policy.mjs";
import { createProductionCouncilRoutes, createSeededAttemptStore } from "./host-council-production-routes.mjs";
import { buildStoredCouncilFacts } from "./host-council-view.mjs";

const unavailable = { dutyEvaluation: null, operationalUsage: null };
const task = "reporting-task";
const otherTask = "other-reporting-task";
const candidate = "reporting-candidate";

function productionFixture(parts = []) {
  const calls = { state: 0, authority: 0, protectedFacts: 0, save: 0, events: 0 };
  let grant = { state: "live", source: {}, revision: 1 };
  let control = { enabled: true, paused: false, generation: 0 };
  let covered = true;
  const authorityFor = conversationId => conversationId === task
    ? { ...grant, control } : { state: "lost", source: null };
  const routes = createProductionCouncilRoutes({
    activation: isolatedActivation({ mode: "observe" }),
    history: {
      read: () => ({ parts, usage: [] }),
      save: () => { calls.save++; },
    },
    onObservation: () => { calls.events++; },
    recordEvent: () => { calls.events++; },
  });
  routes.connect({
    authority(conversationId) {
      calls.authority++;
      return authorityFor(conversationId);
    },
    state(request) {
      calls.state++;
      return {
        covered: covered && request.parentTaskId === task,
        authority: authorityFor(request.parentTaskId),
        control,
      };
    },
    protectedFacts(request, _view, facts) {
      calls.protectedFacts++;
      const authorized = authorityFor(request.parentTaskId).state === "live" && facts.mediated;
      return { mediated: authorized, commitmentCheck: authorized, record: null };
    },
  });
  return {
    routes, calls, authorityFor,
    setGrant: value => { grant = value; },
    setControl: value => { control = { ...control, ...value }; },
    setCovered: value => { covered = value; },
  };
}

function evaluateExposure(routes, conversationId, overrides) {
  return routes.evaluateProtectedAct({ parentTaskId: conversationId, actor: "codex", targetMode: "read-only" }, {
    candidate,
    boundary: "B10",
    mediated: true,
    operation: "publish",
    destination: "release-channel",
    effects: [{ kind: "external", candidate, destination: "release-channel" }],
    performs: ["P03"],
    ...overrides,
  });
}

function attempt(id, state, call, ledgers) {
  return { id, state, ledgers, cost: { call, spend: { status: "returned", amount: 0 } } };
}

function ledger(id, actual, reserved = 0, uncertain = 0, unit = "calls") {
  return { id, unit, revision: 0, limit: 50, actual, reserved, uncertain };
}

function checkpoint(recordId, attempts, ledgers) {
  const { record } = createRecord({ id: recordId, newDecision: true });
  record.attempts = attempts;
  return { records: [record], ledgers, meta: [], costs: [] };
}

test("production reports duties from the authenticated task's mediated candidate evaluation", () => {
  const { routes, calls } = productionFixture();
  assert.deepEqual(routes.readCouncilReporting(task), unavailable);
  evaluateExposure(routes, otherTask);
  assert.deepEqual(routes.readCouncilReporting(otherTask), unavailable);

  const evaluation = evaluateExposure(routes, task);
  assert.equal(evaluation.mediated, true);
  const before = { ...calls };
  const report = routes.readCouncilReporting(task);
  assert.equal(report.dutyEvaluation?.boundary, "B10");
  assert.ok(report.dutyEvaluation.duties.some(duty => duty.status === "due" && duty.subObligation === "P03.a"));
  const facts = buildStoredCouncilFacts({ councilReporting: report });
  assert.ok(facts.duties.obligations.some(duty => duty.ruleId === "P03.a" && duty.scope === "B10"));
  assert.equal(report.operationalUsage, null);
  assert.deepEqual(routes.readCouncilReporting(otherTask), unavailable);
  assert.deepEqual(routes.readCouncilReporting(task), report);
  assert.deepEqual(calls, { ...before, authority: before.authority + 2 });
  assert.ok(!JSON.stringify(report).includes(candidate));
  assert.ok(!JSON.stringify(report).includes(task));
});

test("ACP control changes and uncovered acts clear a cached duty report", () => {
  for (const transition of [
    f => { f.setControl({ enabled: false, generation: 1 }); },
    f => { f.setControl({ generation: 2 }); },
    f => { f.setControl({ paused: true }); evaluateExposure(f.routes, task); },
    f => { f.setCovered(false); evaluateExposure(f.routes, task); },
  ]) {
    const f = productionFixture();
    evaluateExposure(f.routes, task);
    assert.ok(f.routes.readCouncilReporting(task).dutyEvaluation);
    transition(f);
    assert.equal(f.routes.readCouncilReporting(task).dutyEvaluation, null);
  }
});

test("production leaves duties unavailable for an unmediated or candidate-less observation", () => {
  const { routes } = productionFixture();
  evaluateExposure(routes, task, { mediated: false });
  assert.deepEqual(routes.readCouncilReporting(task), unavailable);
  evaluateExposure(routes, task, { boundary: "B07" });
  assert.deepEqual(routes.readCouncilReporting(task), unavailable);
  evaluateExposure(routes, task);
  assert.ok(routes.readCouncilReporting(task).dutyEvaluation);
  evaluateExposure(routes, task, { candidate: null });
  assert.deepEqual(routes.readCouncilReporting(task), unavailable);
});

test("replacing or revoking the live grant drops the previous duty evaluation", () => {
  const { routes, authorityFor, setGrant } = productionFixture();
  const original = authorityFor(task);
  evaluateExposure(routes, task);
  assert.ok(routes.readCouncilReporting(task).dutyEvaluation);

  const replacement = { ...original, source: {} };
  setGrant(replacement);
  assert.deepEqual(routes.readCouncilReporting(task), unavailable);
  setGrant(original);
  assert.deepEqual(routes.readCouncilReporting(task), unavailable);

  setGrant(replacement);
  evaluateExposure(routes, task);
  assert.ok(routes.readCouncilReporting(task).dutyEvaluation);
  setGrant({ ...replacement, state: "revoked" });
  assert.deepEqual(routes.readCouncilReporting(task), unavailable);
  setGrant(replacement);
  assert.deepEqual(routes.readCouncilReporting(task), unavailable);
});

test("a new revision of the same grant source invalidates the duty evaluation", () => {
  const { routes, authorityFor, setGrant } = productionFixture();
  const original = authorityFor(task);
  evaluateExposure(routes, task);
  assert.ok(routes.readCouncilReporting(task).dutyEvaluation);
  setGrant({ ...original, revision: original.revision + 1 });
  assert.deepEqual(routes.readCouncilReporting(task), unavailable);
  evaluateExposure(routes, task);
  assert.ok(routes.readCouncilReporting(task).dutyEvaluation);
});

test("production usage reads only the requested task's call charges and never counts overlapping bounds twice", () => {
  const parts = [
    checkpoint(task, [attempt("first-attempt", "settled", "actual", ["project-cap", "task-cap"])],
      [ledger("project-cap", 17), ledger("task-cap", 1)]),
    checkpoint(otherTask, [attempt("other-attempt", "settled", "returned", ["other-cap"])], [ledger("other-cap", 0)]),
    checkpoint("ledgerless-task", [attempt("ledgerless-attempt", "settled", "actual", [])], []),
  ];
  const { routes, calls } = productionFixture(parts);
  const before = { ...calls };
  assert.deepEqual(routes.readCouncilReporting(task), {
    dutyEvaluation: null,
    operationalUsage: { presence: "none", callsActual: 1, callsReserved: 0, callsUncertain: 0 },
  });
  assert.deepEqual(routes.readCouncilReporting(otherTask).operationalUsage,
    { presence: "none", callsActual: 0, callsReserved: 0, callsUncertain: 0 });
  assert.deepEqual(routes.readCouncilReporting("ledgerless-task").operationalUsage,
    { presence: "none", callsActual: 1, callsReserved: 0, callsUncertain: 0 });
  assert.deepEqual(routes.readCouncilReporting("unknown-task"), unavailable);
  assert.deepEqual(calls, before);
});

test("the ordinary ledgerless lifecycle reports explicit reserved, actual, uncertain and returned charges", () => {
  const store = createSeededAttemptStore();
  const counts = (callsActual, callsReserved, callsUncertain) => ({
    presence: "none", callsActual, callsReserved, callsUncertain,
  });
  function reserve(id) {
    const { revisions } = store.read({ recordId: task });
    const result = store.reserve({
      recordId: task,
      ledgerIds: [],
      expected: revisions,
      event: { type: "reserve_attempt", attempt: { id, intent: id, lineage: "worker", role: "workhorse", assignment: id } },
    });
    assert.equal(result.ok, true);
    return result.ref;
  }

  assert.equal(store.readCallUsage(task), null);
  const first = reserve("first-ledgerless");
  assert.deepEqual(store.readCallUsage(task), counts(0, 1, 0));
  assert.equal(store.event(first, { type: "contact" }).ok, true);
  assert.deepEqual(store.readCallUsage(task), counts(1, 0, 0));
  assert.equal(store.event(first, { type: "settle", contacted: true }).ok, true);
  const ambiguous = reserve("ambiguous-ledgerless");
  assert.equal(store.event(ambiguous, { type: "uncertain" }).ok, true);
  assert.deepEqual(store.readCallUsage(task), counts(1, 0, 1));
  const returned = reserve("returned-ledgerless");
  assert.equal(store.event(returned, { type: "settle", contacted: false }).ok, true);
  assert.deepEqual(store.readCallUsage(task), counts(1, 0, 1));
});

test("bound call reporting preserves reservations and uncertainty, and reads do not rotate stored tasks", () => {
  const parts = [checkpoint(task, [
    attempt("reserved-attempt", "reserved", "reserved", ["task-cap"]),
    attempt("uncertain-attempt", "uncertain", "uncertain", ["task-cap"]),
  ], [ledger("task-cap", 0, 1, 1)])];
  const store = createSeededAttemptStore({ restored: parts, tasks: 1, attempts: 2 });
  const expected = { presence: "none", callsActual: 0, callsReserved: 1, callsUncertain: 1 };
  assert.deepEqual(store.readCallUsage(task), expected);
  assert.equal(store.readCallUsage(otherTask), null);
  assert.deepEqual(store.readCallUsage(task), expected);
  assert.deepEqual(store.size(), { tasks: 1, attempts: 2 });
});

test("partial or inconsistent call ledgers do not become reported totals", () => {
  const store = createSeededAttemptStore({ restored: [
    checkpoint(task, [
      attempt("bounded-attempt", "settled", "actual", ["task-cap"]),
      attempt("incomplete-attempt", "settled", undefined, ["spend-cap"]),
    ], [ledger("task-cap", 1), ledger("spend-cap", 0, 0, 0, "spend")]),
    checkpoint(otherTask, [attempt("unaccounted-attempt", "settled", "actual", ["empty-cap"])], [ledger("empty-cap", 0)]),
    checkpoint("missing-bound-task", [attempt("missing-bound", "settled", "actual", ["missing-cap"])], []),
    checkpoint("incomplete-bound-task", [attempt("incomplete-bound", "settled", "actual", ["incomplete-cap"])],
      [ledger("incomplete-cap", null)]),
  ] });
  assert.equal(store.readCallUsage(task), null);
  assert.equal(store.readCallUsage(otherTask), null);
  assert.equal(store.readCallUsage("missing-bound-task"), null);
  assert.equal(store.readCallUsage("incomplete-bound-task"), null);
});

test("production reports real current-turn dispatch duties and clears them on grant, control or coverage changes", async () => {
  const f = productionFixture();
  const dispatchRequest = overrides => ({
    parentTaskId: task,
    actor: "codex",
    agentKind: "claude-code",
    agentConfig: { modelId: "claude-opus", effortId: "high" },
    targetMode: "read-only",
    message: "review",
    councilAssignment: { role: "critic" },
    ...overrides,
  });

  await f.routes.admit(dispatchRequest({ actor: "user" }));
  assert.deepEqual(f.routes.readCouncilReporting(task), unavailable);

  await f.routes.admit(dispatchRequest());
  const report = f.routes.readCouncilReporting(task);
  assert.equal(report.dutyEvaluation?.boundary, "B02");
  assert.equal(report.dutyEvaluation?.advisory, false);
  assert.equal(report.dutyEvaluation?.simulated, false);
  assert.ok(report.dutyEvaluation.duties.some(duty => duty.status === "due" && duty.subObligation === "G01.a"));
  const facts = buildStoredCouncilFacts({ councilReporting: report });
  assert.equal(facts.duties.presence, "none");
  assert.ok(facts.duties.obligations.some(duty => duty.ruleId === "G01.a" && duty.scope === "B02"));
  assert.deepEqual(f.routes.readCouncilReporting(otherTask), unavailable);
  assert.ok(!JSON.stringify(report).includes(task));

  // A mediated protected-act report on the same live grant is not downgraded by a later dispatch.
  evaluateExposure(f.routes, task);
  assert.equal(f.routes.readCouncilReporting(task).dutyEvaluation?.boundary, "B10");
  await f.routes.admit(dispatchRequest());
  assert.equal(f.routes.readCouncilReporting(task).dutyEvaluation?.boundary, "B10");

  // Pausing, disabling, losing coverage, or replacing the grant clears duties with no cross-turn carry-over.
  for (const transition of [
    async fx => { fx.setControl({ paused: true }); },
    async fx => { fx.setControl({ enabled: false, generation: 1 }); },
    async fx => { fx.setControl({ generation: 2 }); },
    async fx => { fx.setCovered(false); await fx.routes.admit(dispatchRequest()); },
    async fx => { fx.setGrant({ state: "live", source: {}, revision: 2 }); },
    async fx => { fx.setGrant({ ...fx.authorityFor(task), state: "revoked" }); },
  ]) {
    const fx = productionFixture();
    await fx.routes.admit(dispatchRequest());
    assert.equal(fx.routes.readCouncilReporting(task).dutyEvaluation?.boundary, "B02");
    await transition(fx);
    assert.equal(fx.routes.readCouncilReporting(task).dutyEvaluation, null);
  }
});

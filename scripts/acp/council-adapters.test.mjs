import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import * as adapters from "../../plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration/scripts/council-adapters.mjs";
import { checkHandoff, renderBootstrap } from "../../plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration/scripts/council-handoff.mjs";
import * as judgment from "../../plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration/scripts/council-judgment.mjs";
import * as obligations from "../../plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration/scripts/council-obligations.mjs";

const contract = JSON.parse(readFileSync(new URL("./council-contract/contract.v1.json", import.meta.url), "utf8"));
const engine = { obligations, judgment, contract };

const change = { subject: "change-a", digest: "d1" };
const nextChange = { subject: "change-a", digest: "d2" };
const plan = { subject: "plan-a", version: "v1" };
const subjects = [{ id: "d1", identity: change }, { id: "d2", identity: nextChange }, { id: "v1", proposal: "plan-a", identity: plan }];
const QUESTION = "Is it sound?";

const ledger = (id, limit) => ({ id, unit: id, limit, actual: 0, reserved: 0, uncertain: 0, revision: 0 });
const start = (calls = ledger("calls", 6), spend = ledger("spend", 100)) =>
  ({ record: judgment.createRecord({ id: "decision", newDecision: true }).record, ledgers: [calls, spend] });
const revisions = ({ record, ledgers }) => ({ record: record.revision, ledgers: Object.fromEntries(ledgers.map(item => [item.id, item.revision])) });
const step = (state, event) => {
  const next = judgment.advance({ ...state, event, expectedRevision: revisions(state) });
  assert.equal(next.ok, true, "fixture event must apply");
  return { record: next.record, ledgers: next.ledgers };
};
const attempt = (number, seat = number) => ({ id: `attempt-${number}`, intent: `intent-${number}`, lineage: `judge-${number}`, seat, role: "critic", maxSpend: 5 });
const reserve = ({ subject = change, coverage = ["P01.c"], seats = 1, first = attempt(1) } = {}) => ({ type: "reserve_round", attempt: first,
  round: { subject, base: "base", dependencies: [], scope: "whole", completion: "every seat", ceilings: ["calls", "spend"],
    seats: Array.from({ length: seats }, () => ({ question: QUESTION, coverage })) } });
const judged = (verdict, options) => [{ type: "contact", attemptId: "attempt-1" },
  { type: "result", attemptId: "attempt-1", spend: 3, judgment: { id: "judgment-1", lineage: "judge-1", verdict, complete: true } }]
  .reduce(step, step(start(), reserve(options)));

const facts = (extra = {}) => ({ candidate: { id: "d1" }, inspection: { candidate: "d1", coverage: "complete", matches: [] },
  operation: { id: "change", actor: "worker", role: "workhorse", output: "implementation", destination: "local",
    effects: [{ kind: "product_write", target: "src/a" }], performs: ["P01"], judge: false }, ...extra });
const evaluate = (state, trusted, extra = {}) => adapters.evaluateCouncil({ ...engine, boundary: "B02", trusted, subjects,
  record: state.record, recordTrusted: true, ledgers: state.ledgers, ...extra });
const codes = (evaluation, dutyId) => evaluation.evaluations.filter(item => item.dutyId === dutyId && item.reasonCode).map(item => item.reasonCode);
const due = (evaluation, dutyId) => evaluation.duties.find(item => item.dutyId === dutyId && item.status === "due");

test("a recorded judgment covers exactly its own duty and subject", () => {
  const planned = facts({ roles: { workflow: "council", selections: { planner: "enabled_acp", critic: "enabled_acp" } },
    reliance: { candidate: false, evidence: [], premises: [], proposal: { id: "plan-a", version: "v1", producerRole: "planner", producerActor: "author" } } });
  const disputed = facts({ disputes: [{ id: "premise-1", evidence: "direct", needs: ["challenge"] }] });
  for (const [trusted, dutyId, options] of [
    [facts(), "P01.c", {}],
    [planned, "S01.b", { subject: plan, coverage: ["S01.b"] }],
    [disputed, "P05.b/premise-1", { coverage: [adapters.judgmentDutyId("P05.b/premise-1")] }],
  ]) {
    assert.equal(due(evaluate(start(), trusted), dutyId).resolution, "outstanding");
    assert.equal(due(evaluate(judged("accept", options), trusted), dutyId).resolution, "satisfied");
  }
  for (const coverage of [["P05.b:premise-2"], ["P05.b"], ["P01.c"]])
    assert.equal(due(evaluate(judged("accept", { coverage }), disputed), "P05.b/premise-1").resolution, "outstanding");
  assert.ok(codes(evaluate(judged("reject", { coverage: ["P05.b"] }), disputed), "P05.b/premise-1").includes("P05.b:conflict"));
});

test("absence, objection, staleness and an unknown subject stay distinct", () => {
  const absent = due(evaluate(start(), facts()), "P01.c");
  assert.equal(absent.exceptionAvailable, true);

  const contributed = step(judged("reject"), { type: "contribution", contribution: { lineage: "judge-1", subject: change, kind: "authored" } });
  const objected = evaluate(contributed, facts());
  assert.ok(codes(objected, "P01.c").includes("P01.c:conflict"));
  assert.equal(due(objected, "P01.c").exceptionAvailable, false);

  assert.deepEqual(codes(evaluate(judged("accept"), facts({ requiredLineages: { "P01.c": 2 } })), "P01.c"), ["P01.c:missing"]);
  const moved = facts({ candidate: { id: "d2" }, inspection: { candidate: "d2", coverage: "complete", matches: [] } });
  assert.deepEqual(codes(evaluate(judged("accept"), moved), "P01.c"), ["P01.c:stale"]);
  assert.ok(codes(evaluate(judged("accept"), facts(), { subjects: [] }), "P01.c").includes("P01.c:uncertain"));
  assert.equal(due(evaluate(judged("accept"), facts(), { recordTrusted: false }), "P01.c").resolution, "outstanding");
});

test("independence covers earlier versions, and continuation needs a recorded judgment", () => {
  const judging = judge => facts({ operation: { id: "review", actor: "critic-1", role: "critic", output: "assessment", destination: "local",
    effects: [{ kind: "read" }], performs: [], judge: { lineage: "judge-1", subject: "d1", ...judge } } });
  const author = step(start(), { type: "contribution", contribution: { lineage: "judge-1", subject: { subject: "change-a", digest: "d0" }, kind: "authored" } });
  assert.deepEqual(codes(evaluate(author, judging()), "G05.a"), ["G05.a:conflict"]);
  assert.deepEqual(codes(evaluate(start(), judging()), "G05.a"), []);
  const unknown = { ...start(), record: { ...start().record, contributions: null } };
  assert.deepEqual(codes(evaluate(unknown, judging()), "G05.a"), ["G05.a:uncertain"]);

  const state = judged("accept");
  for (const [reference, responsibility, expected] of [
    ["judgment-1", QUESTION, []],
    ["judgment-1", "Is it fast?", ["G05.a:conflict"]],
    ["judgment-9", QUESTION, ["G05.a:uncertain"]],
    [{ id: "judgment-9", lineage: "judge-1", subjectIdentity: change, responsibility: QUESTION }, QUESTION, ["G05.a:uncertain"]],
  ]) assert.deepEqual(codes(evaluate(state, judging({ continuation: { judgment: reference, responsibility } })), "G05.a"), expected);
});

test("every reservation refusal reaches its contract code", () => {
  const { maxSpend: _bound, ...unbounded } = attempt(1);
  const opened = step(start(), reserve({ seats: 2 }));
  const contacted = step(opened, { type: "contact", attemptId: "attempt-1" });
  const roundId = opened.record.rounds[0].id;
  const second = { type: "reserve_attempt", roundId, attempt: attempt(2) };
  const cases = [
    ["call_ceiling_exhausted", start(ledger("calls", 0)), reserve()],
    ["spend_ceiling_exhausted", start(undefined, ledger("spend", 1)), reserve()],
    ["call_usage_unknown", start(ledger("calls", null)), reserve()],
    ["spend_usage_unknown", start(undefined, ledger("spend", null)), reserve()],
    ["spend_unbounded", start(), reserve({ first: unbounded })],
    ["delivery_uncertain", opened, reserve({ seats: 2 })],
    ["delivery_uncertain", opened, { type: "reserve_attempt", roundId, attempt: attempt(9, 1) }],
    ["predecessor_unfinished", opened, reserve({ first: { ...attempt(9), seat: 1 } })],
    ["round_superseded", step(contacted, { type: "subject_changed", subject: nextChange }), second],
    ["round_stopped", step(contacted, { type: "owner_stop", decisionRef: "decision-1" }), second],
    ["round_stopped", step(start(), { type: "owner_stop", decisionRef: "decision-1" }), reserve()],
    ["owner_direction_required", judged("reject"), reserve({ subject: nextChange, first: { ...attempt(2), seat: 1 } })],
    ["history_unknown", { ...start(), record: judgment.createRecord({ id: "old" }).record }, reserve()],
    ["intent_unsupported", start(), { type: "owner_stop", decisionRef: "decision-1" }],
  ];
  for (const [reason, state, event] of cases) {
    const found = evaluate(state, facts(), { attempt: { event, expectedRevision: revisions(state) } }).evaluations.filter(item => item.detail?.startsWith("attempt:"));
    const [sub, condition, result] = obligations.ADVANCE_REASON_CODES[reason];
    assert.deepEqual(found.map(item => [item.detail, item.reasonCode, item.result]), [[`attempt:${reason}`, `${sub}:${condition}`, result]]);
    const refused = adapters.bridgeJudgment({ judgment }).advance({ ...state, event, expectedRevision: revisions(state) });
    assert.equal(refused.record, state.record);
    assert.equal(refused.ledgers, state.ledgers);
    assert.deepEqual(refused.effects, []);
  }
  const conflict = evaluate(start(), facts(), { attempt: { event: reserve(), expectedRevision: { record: 9, ledgers: {} } } });
  assert.ok(conflict.reasonCodes.includes("G04.a:conflict"));
  const allowed = evaluate(start(), facts(), { attempt: { event: reserve(), expectedRevision: revisions(start()) } });
  assert.equal(allowed.evaluations.some(item => item.detail?.startsWith("attempt:")), false);
});

test("repair progress comes from the record, not from the supplied history", () => {
  const trusted = facts({ repair: { ledger: [], invariant: "invariant-1" } });
  const failed = ["repair-1", "repair-2"].reduce((state, attemptId) =>
    step(state, { type: "repair", invariant: "invariant-1", attemptId, outcome: "failed" }), start());
  assert.deepEqual(codes(evaluate(start(), trusted), "V01.c"), []);
  assert.deepEqual(codes(evaluate(failed, trusted), "V01.c"), ["V01.c:missing"]);
  const unknown = { ...start(), record: { ...start().record, repairs: null } };
  assert.deepEqual(codes(evaluate(unknown, trusted), "V01.c"), ["V01.c:uncertain"]);
});

test("selection results map to evaluator states", () => {
  for (const [selection, state] of [
    [{ ok: true, chosen: [{ status: "ready" }] }, "chosen"], [{ ok: true, chosen: [{ status: "ready" }, { status: "queued" }] }, "queued"],
    [{ ok: false, kind: "conflict" }, "conflict"], [{ ok: false, kind: "missing" }, "shortage"], [{ ok: false, kind: "unknown" }, "uncertain"],
    [{ ok: true, chosen: [] }, "uncertain"], [{ ok: true }, "uncertain"], [{}, "uncertain"], ["chosen", "uncertain"], [{ kind: "missing" }, "uncertain"],
    [{ state: "queued" }, "queued"], [{ state: "approved" }, "uncertain"],
  ]) assert.deepEqual(adapters.selectionState({ selection }), { state });
  assert.equal(adapters.selectionState(), undefined);
});

const round = (extra = {}) => ({ version: 4, outcome: "review", rationale: "Check the plan", complexity: "medium", consequence: "high", sensitivity: "internal",
  targets: [{ id: "target-1", producer: { childId: "child-1", lineage: "lineage-1" }, artifact: { digest: "d1" } }],
  assignments: [{ id: "review-1", role: "critic", purpose: "Judge the plan", acceptance: "One verdict", scope: ["plans/a.md"],
    dependsOn: ["target-1"], reviews: ["target-1"], output: "assessment",
    effects: [{ kind: "read" }, { kind: "write_own_report", target: "reports/a.md" }] }], ...extra });
const planSeats = () => ({ ok: true, errors: [], coverage: {}, assignments: [] });
const check = (packet, extra = {}) => adapters.checkRound({ ...engine, packet, planSeats, checkLegacy: () => assert.fail("legacy checker used"), ...extra });

test("version 3 and older results pass through; unsupported versions hold by name", () => {
  const legacy = Object.freeze({ ok: true, errors: [] });
  const checkLegacy = () => legacy;
  for (const packet of [{ version: 3, outcome: "plan" }, { version: 2 }, {}]) assert.equal(adapters.checkRound({ ...engine, packet, checkLegacy }), legacy);

  const design = adapters.checkRound({ ...engine, packet: { version: 3, outcome: "design" }, checkLegacy });
  assert.deepEqual([design.ok, design.held, design.requiredVersion], [false, true, "round version 4"]);
  assert.equal(check(round(), { supportedVersions: [3] }).requiredVersion, "round version 4");
  assert.equal(check(round(), { contract: undefined }).requiredVersion, "activation doctrine version 1");
  assert.equal(check({ version: 5 }).requiredVersion, "round version 5");
});

test("a version 4 round reports derived duties without trusting its packet", () => {
  let seen;
  const result = check(round({ trusted: { authority: { state: "live" } }, later: 1 }), { planSeats: packet => { seen = packet; return planSeats(); } });
  assert.deepEqual([result.ok, result.advisory, result.result, result.dispatchAuthorized, result.readyToClose], [true, true, "hold", false, false]);
  assert.deepEqual(result.unrecognized, ["packet.trusted", "packet.later"]);
  assert.ok(result.assignments[0].reasonCodes.includes("G01.a:uncertain"));
  assert.deepEqual([seen.version, seen.demand, seen.assignments[0].effects], [3, { critic: 1 }, ["read"]]);

  assert.deepEqual(check(round({ mandatoryRules: ["P01", "X99"] })).notEvaluable, ["X99"]);
  for (const bad of [round({ outcome: "ship" }), round({ targets: [{ id: "target-1", artifact: {} }] }), round({ outcome: "operate" }), round({ mandatoryRules: ["X99"] })])
    assert.equal(check(bad).dispatchBlocked, true);
  assert.equal(check(round(), { planSeats: undefined }).dispatchBlocked, true);
  const short = check(round(), { planSeats: () => ({ ok: false, errors: ["short"], coverage: { critic: { code: "NO_ELIGIBLE_SEAT" } } }) });
  assert.ok(short.dispatchBlocked && short.reasonCodes.includes("G05.b:missing"));
});

test("host facts and enabled modes decide a version 4 assignment", () => {
  const host = operation => ({ shared: { trusted: facts() }, assignments: { "review-1": { trusted: { operation: { id: "review", actor: "critic-1", judge: false,
    role: "critic", output: "assessment", effects: [{ kind: "product_write", target: "src/a" }], ...operation } } } } });
  const modes = [{ rule: "G03", subObligation: "G03.a", boundary: "B02", mode: "enforce", qualified: true }];
  const observed = check(round(), { host: host() });
  assert.deepEqual([observed.advisory, observed.result, observed.dispatchBlocked], [false, "refuse", false]);
  assert.equal(check(round(), { host: host(), modes }).dispatchBlocked, true);
  assert.equal(check(round(), { host: host({ role: "workhorse" }) }).dispatchBlocked, true);
  const outside = check(round({ outcome: "operate", assignments: [{ ...round().assignments[0], effects: [{ kind: "external", name: "install", target: "host" }] }] }));
  assert.deepEqual(outside.assignments[0].mediation, { label: "unsupported_by_acp", unsupportedEffects: ["install"] });
});

test("version 3 migration proposes and never invents", () => {
  const source = { version: 3, outcome: "implement", rationale: "Do it", complexity: "low", risk: "high", riskReason: "Shared state", architectureRequired: true,
    verification: { present: true }, demand: { workhorse: 1 }, assignments: [{ id: "build-1", role: "workhorse", effects: ["read", "write"] }],
    externalTargets: [{ id: "target-1", producerChildId: "parent:codex", producerLineageId: "lineage-1", artifact: {} }], later: 1 };
  const before = structuredClone(source), { packet, ok } = adapters.migrateRoundV3({ packet: source });
  assert.equal(ok, true);
  assert.deepEqual(source, before);
  assert.deepEqual([packet.version, packet.consequence, packet.sensitivity, packet.later], [4, "high", "unknown", 1]);
  assert.deepEqual(packet.assignments[0].effects.map(effect => effect.kind), ["read", "unclassified"]);
  assert.deepEqual([packet.requests, packet.claims[0].waivesJudgment, packet.demand.counts], [["architecture"], false, { workhorse: 1 }]);
  assert.equal(adapters.migrateRoundV3({ packet: { version: 3, outcome: "design" } }).ok, false);
  const shadow = adapters.shadowRound({ ...engine, packet: source });
  assert.deepEqual([shadow.shadow, shadow.dispatchAuthorized, shadow.assignments.length], [true, false, 1]);
});

test("legacy planner codes keep their meaning", () => {
  const map = (role, code) => adapters.legacyReasonCode({ role, code });
  assert.equal(map("critic", "ROLE_NOT_ENABLED_THIS_TURN").reasonCode, "G03.b:prohibited");
  assert.equal(map("critic", "NO_ELIGIBLE_SEAT").reasonCode, "G05.b:missing");
  assert.equal(map("planner", "INSUFFICIENT_ELIGIBLE_COVERAGE").reasonCode, "G03.a:missing");
  assert.deepEqual(map("critic", "ZERO_DEMAND"), { kind: "no_assignment_proposed", reasonCode: null });
  assert.deepEqual(map("critic", "MAIN_EXECUTES_ROLE"), { kind: "route", reasonCode: null });
});

const tuple = { agent: "codex-acp", model: "model-a", "reasoning-effort": "high" };
const config = { ok: true, roles: { critic: { width: 1, seats: [tuple] } } };
const bootstrap = (role, output, effects, extra = {}, context = {}) => adapters.renderBootstrapV2({ ...engine, role,
  renderLegacy: (name, ctx) => renderBootstrap(config, name, ctx),
  packet: { schema: "council-bootstrap/2", taskId: "task", phaseId: "phase", sourceRevision: "revision", lineageId: "lineage", acceptedInputs: [],
    question: "What changes?", acceptance: ["Checked"], stopRules: ["Stop on doubt"], candidateTuples: [], output, effects, ...extra }, ...context });

test("the evaluator alone decides who may write in a version 2 bootstrap", () => {
  const product = [{ kind: "product_write", target: "src/a" }], document = [{ kind: "write_own_document", target: "plans/a.md" }];
  const ownerAuthorization = { decisionRef: "decision-1", role: "investigator", output: "implementation", target: "src" };
  for (const [role, output, effects, extra, result, reasonCodes] of [
    ["planner", "proposal", document, {}, "allow", []],
    ["architect", "design", document, {}, "allow", []],
    ["critic", "assessment", [{ kind: "write_own_report", target: "reports/a.md" }], {}, "allow", []],
    ["investigator", "investigation", [{ kind: "read" }], {}, "allow", []],
    ["workhorse", "implementation", product, {}, "allow", []],
    ["investigator", "implementation", product, {}, "hold", ["G03.a:missing"]],
    ["investigator", "implementation", product, { ownerAuthorization }, "allow", []],
    ["code-reviewer", "repair", product, { ownerAuthorization }, "hold", ["G03.a:missing"]],
    ["planner", "implementation", product, { ownerAuthorization: { ...ownerAuthorization, role: "planner" } }, "refuse", ["G03.a:prohibited"]],
  ]) {
    const rendered = bootstrap(role, output, effects, extra);
    assert.deepEqual([rendered.permission.result, rendered.permission.reasonCodes, rendered.permission.advisory], [result, reasonCodes, true]);
    assert.deepEqual([rendered.ok, rendered.mayDispatch, rendered.dispatchAuthorized], [result === "allow", false, false]);
  }
  // Live facts replace the packet's own claim of an owner authorization.
  const trusted = facts({ roles: { workflow: "council", selections: { investigator: "enabled_acp" } } });
  trusted.operation = { ...trusted.operation, role: "investigator" };
  assert.equal(bootstrap("investigator", "implementation", product, { ownerAuthorization }, { host: { trusted } }).permission.result, "hold");
  assert.equal(bootstrap("workhorse", "implementation", [{ kind: "product_write" }]).ok, false);
  assert.equal(bootstrap("workhorse", "implementation", ["write"]).ok, false);
  assert.equal(bootstrap("workhorse", "implementation", product, { schema: "council-bootstrap/1" }).requiredVersion, "council-bootstrap/2");
});

test("version 2 handoffs check calls and spend separately and change no ceiling", () => {
  const budget = { schema: "council-budget/2", ceilings: [{ ...ledger("calls", 6), actual: 1 }, ledger("spend", 100)] };
  const before = structuredClone(budget);
  const handoff = (requestedCalls, requestedMaxSpend, view = budget) => adapters.checkHandoffV2({ judgment, obligations, budget: view,
    checkLegacy: (...args) => checkHandoff(config, ...args),
    packet: { schema: "council-handoff/2", phaseId: "phase", sourceRevision: "revision", artifact: { id: "artifact", sha256: "0".repeat(64), bytes: 10 },
      inputs: [], status: "complete", nextRequest: { role: "critic", preferredTuple: tuple, questions: [], requestedCalls, requestedMaxSpend } } });
  const accepted = handoff(5, 100);
  assert.deepEqual([accepted.ok, accepted.budgetEffect, accepted.dispatchAuthorized, accepted.nominatedRole], [true, "none", false, "critic"]);
  for (const [calls, spend, reason, result] of [[6, 1, "call_ceiling_exhausted", "refuse"], [1, 101, "spend_ceiling_exhausted", "refuse"], [1, null, "spend_unbounded", "hold"]]) {
    const held = handoff(calls, spend);
    assert.deepEqual([held.ok, held.budget.reason, held.budget.result], [false, reason, result]);
  }
  assert.equal(handoff(1, undefined).ok, false);
  assert.equal(handoff(0, 1).ok, false);
  assert.equal(handoff(1, 1, { ...budget, ceilings: budget.ceilings.slice(0, 1) }).budget.result, "hold");
  assert.equal(handoff(1, 1, { schema: "council-budget/1" }).requiredVersion, "council-budget/2");
  assert.deepEqual(budget, before);
});

test("version 1 packets hold only when offered for version 4 work", () => {
  const packet = { schema: "council-handoff/1" };
  assert.equal(adapters.packetVersionHold({ packet, roundVersion: 3 }), null);
  assert.equal(adapters.packetVersionHold({ packet, roundVersion: 4 }).requiredVersion, "council-handoff/2");
  assert.equal(adapters.packetVersionHold({ packet: { schema: "council-judge-packet/1" }, roundVersion: 4 }), null);
});

test("config 2 and role policy 1 stay unchanged", () => {
  const current = { version: 2, roles: {} }, rolePolicy = { version: 1 };
  const kept = adapters.migrateCouncilConfig({ config: current, rolePolicy });
  assert.deepEqual([kept.ok, kept.changed], [true, false]);
  assert.equal(kept.config, current);
  assert.equal(adapters.migrateCouncilConfig({ config: { version: 1 } }).ok, false);
  assert.equal(adapters.migrateCouncilConfig({ config: current, rolePolicy: { version: 2 } }).ok, false);
});


// Regressions from the Phase 2 implementation review. The round cases use the real planner.
import { parseCouncilConfig } from "../../plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration/scripts/council-config.mjs";
import { checkCouncilRound, planCouncilRound } from "../../plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration/scripts/council-round.mjs";

const seatOf = model => ({ ...tuple, model });
const council = parseCouncilConfig(JSON.stringify({ version: 2, roles: Object.fromEntries(
  ["investigator", "planner", "critic", "architect", "workhorse", "code-reviewer"].map(role => [role,
    { seats: role === "critic" ? [{ ...seatOf("model-a"), rank: 1 }, { ...seatOf("model-b"), rank: 2 }] : [] }])) }));
const turn = { threadId: "thread", turnId: "turn" };
const grant = { ...turn, councilWorkflow: { turnPreferences: { parallelAgents: { critic: 1 } } },
  agents: ["model-a", "model-b"].map(modelId => ({ kind: tuple.agent, modelId, effortId: "high", catalogRevision: "catalog",
    runtimeRevision: "runtime", targetMode: "read-only" })) };
const artifact = { sha256: "0".repeat(64), bytes: 10, baseRevision: "base", sourceRevision: "revision", contextDigest: "1".repeat(64), complete: true };
const session = (childId, modelId, extra = {}) => ({ childId, parentTaskId: "thread", projectRoot: "/project", agentKind: tuple.agent, modelId,
  effortId: "high", status: "running", progress: { status: "idle" }, lastActivity: { stage: "complete" }, targetMode: "read-only",
  catalogRevision: "catalog", runtimeRevision: "runtime",
  continuity: { version: 1, lineageId: `lineage-${childId}`, rolesSeen: ["critic"], history: [{ role: "critic", phaseId: "phase", sourceRevision: "revision" }] }, ...extra });
const continuing = (...sessions) => ({ projectRoot: "/project", objectiveId: "objective", sourceRevision: "revision", briefDigest: "brief",
  phaseIds: { critic: "phase" }, sessions });
const versionFour = extra => round({ ...turn, grant, targets: [{ id: "target-1", producer: { childId: "child-1", lineage: "lineage-1" }, artifact }], ...extra });
const versionThree = extra => ({ ...turn, grant, version: 3, outcome: "plan", rationale: "Check the plan", complexity: "medium", complexityReason: "Two parts",
  risk: "medium", riskReason: "Reversible", architectureRequired: false, verification: { present: true }, demand: { critic: 1 },
  assignments: [{ id: "review-1", role: "critic", purpose: "Judge the plan", acceptance: "One verdict", scope: ["plans/a.md"],
    dependsOn: ["target-1"], reviews: ["target-1"], effects: ["read"] }],
  externalTargets: [{ id: "target-1", artifact, producerChildId: "parent:codex", producerLineageId: "lineage-1" }], ...extra });
const checked = packet => checkCouncilRound(council, packet, { contract });
const seated = assignments => assignments.map(({ seat, childId, action }) => [seat.model, childId, action]);

test("version 4 seat planning keeps the incumbent, the queue and ambiguous-incumbent holds", () => {
  const working = session("child-a", "model-a", { progress: { status: "working" } });
  for (const [continuity, expected] of [
    [undefined, ["model-a", null, "create"]],
    [continuing(session("child-b", "model-b")), ["model-b", "child-b", "continue"]],
    [continuing(working), ["model-a", null, "queue"]],
  ]) {
    const extra = continuity ? { continuity } : {}, old = versionThree(extra);
    const planned = planCouncilRound(council, old);
    assert.deepEqual(planned.errors, []);
    assert.deepEqual(seated(planned.assignments), [expected]);
    for (const packet of [versionFour(extra), adapters.migrateRoundV3({ packet: old }).packet]) {
      const result = checked(packet);
      assert.deepEqual([result.errors, result.unrecognized, result.dispatchAuthorized], [[], [], false]);
      assert.deepEqual(seated(result.seats.assignments), [expected]);
    }
  }
  const ambiguous = { continuity: continuing(session("child-b", "model-b"), session("child-c", "model-b")) };
  for (const packet of [versionFour(ambiguous), adapters.migrateRoundV3({ packet: versionThree(ambiguous) }).packet]) {
    const result = checked(packet);
    assert.deepEqual([result.ok, result.dispatchBlocked], [false, true]);
    assert.ok(result.errors.includes("critic: ambiguous same-phase incumbents"));
  }
  assert.ok(checked(versionFour({ continuity: {} })).errors.includes("invalid bounded continuity context"));
});

test("version 4 seat planning skips a seat with a recorded failure", () => {
  const extra = { seatFailures: [{ ...turn, role: "critic", seat: seatOf("model-a"), reason: "route failed", evidence: "log" }] };
  for (const packet of [versionFour(extra), adapters.migrateRoundV3({ packet: versionThree(extra) }).packet]) {
    const result = checked(packet);
    assert.deepEqual([result.errors, result.unrecognized], [[], []]);
    assert.deepEqual(seated(result.seats.assignments), [["model-b", null, "create"]]);
  }
});

test("version 4 seat planning stays bound to the exact task and turn", () => {
  for (const other of [{ threadId: "another" }, { turnId: "another" }, { threadId: undefined }]) {
    const result = checked(versionFour(other));
    assert.equal(result.ok, false);
    assert.ok(result.errors.includes("grant does not match the exact task and turn"));
  }
});

test("a direct continuation check covers the new subject", () => {
  const { record } = judged("accept");
  const bridge = adapters.bridgeJudgment({ judgment, record, subjects });
  const contributions = [{ lineage: "judge-1", subject: plan, kind: "authored" }];
  const ask = extra => {
    const { allowed, reason } = bridge.continuationOf({ judgment: "judgment-1", judgeLineage: "judge-1", responsibility: QUESTION, contributions, ...extra });
    return [allowed, reason];
  };
  assert.deepEqual(ask(), [true, "same_responsibility"]);
  assert.deepEqual(ask({ subject: "d2" }), [true, "same_responsibility"]);
  assert.deepEqual(ask({ subject: "v1" }), [false, "judge_contributed"]);
  for (const subject of ["unmapped", null, undefined]) assert.deepEqual(ask({ subject }), [null, "subject_unknown"]);
});

test("an offline bootstrap lists an owner authorization it relied on", () => {
  const product = [{ kind: "product_write", target: "src/a" }];
  const ownerAuthorization = { decisionRef: "decision-1", role: "investigator", output: "implementation", target: "src" };
  const assumed = (extra, context) => bootstrap("investigator", "implementation", product, extra, context).permission.assumed;
  assert.ok(assumed({ ownerAuthorization }).includes("owner_authorization"));
  for (const extra of [{}, { ownerAuthorization: { ...ownerAuthorization, role: "workhorse" } }, { ownerAuthorization: { ...ownerAuthorization, decisionRef: "" } }])
    assert.equal(assumed(extra).includes("owner_authorization"), false);
  assert.deepEqual(assumed({ ownerAuthorization }, { host: { trusted: facts() } }), []);
});

test("a budget view needs a positive whole number of calls", () => {
  const budget = { schema: "council-budget/2", ceilings: [{ ...ledger("calls", 2), reserved: 2 }, ledger("spend", 100)] };
  const view = calls => adapters.readBudgetV2({ budget, calls, maxSpend: 1, judgment, obligations });
  for (const calls of [0, -1, -5, 1.5, "1", null, undefined]) {
    const result = view(calls);
    assert.deepEqual([result.ok, result.result, result.reasonCode, result.budgetEffect], [false, "hold", "G01.a:uncertain", "none"]);
    assert.deepEqual(result.errors, ["calls: a positive whole number is required"]);
    assert.equal(result.ceilings[0].remaining, 0);
  }
  assert.deepEqual([view(1).result, view(1).reason], ["refuse", "call_ceiling_exhausted"]);
});

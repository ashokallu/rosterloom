// Isolated checks with the real evaluator, judgment module and attempt store. The
// "adapter" is only a pair of counters, so nothing here proves live provider behavior.
import assert from "node:assert/strict";
import test from "node:test";
import { createRecord } from "./council-judgment.mjs";
import { captureFacts, createHostAdmission, evaluateHostBoundary } from "./host-council-admission.mjs";
import { createAttemptStore } from "./host-council-attempts.mjs";
import { createPolicySnapshot, isolatedActivation } from "./host-council-policy.mjs";

const clean = { ok: true, trusted: true, overlay: null, acceptance: { known: true, accepted: false } };
const policyFor = (mode, lookup = clean) => createPolicySnapshot({ lookup, activation: mode === "off" ? null : isolatedActivation({ mode }) });
const grant = (effects = [{ kind: "read" }], extra = {}) => ({ state: "live", revision: 1, grants: [{ actor: "agent-a", route: "route-a", folder: "project", effects }], ...extra });
const investigator = { actor: "agent-a", role: "investigator", route: "route-a", folder: "project", output: "investigation", destination: null,
  purpose: "planner_requested_investigation", effects: [{ kind: "read" }], performs: [], judge: false };
const hostFacts = (change = {}) => ({ control: { enabled: true, paused: false }, grant: grant(), operation: investigator,
  request: { outcome: "investigate", newAllocation: false, objective: "question" },
  roles: { workflow: "council", declaration: "populated", selections: { investigator: "enabled_acp", critic: "enabled_acp" }, assignments: [] },
  deliveries: [], evidence: [], disputes: [], repair: null, reliance: { candidate: false, evidence: [], proposal: null, premises: [] }, ...change });
const plan = { subject: "plan", version: "v1" }, subjects = [{ id: "v1", proposal: "plan", identity: plan }];
const critic = lineage => hostFacts({ operation: { ...investigator, role: "critic", output: "assessment", purpose: "required_critique", judge: { lineage, subject: "v1" } } });

function world({ limit = 3, revision = 0, mode = "enforce", store, ...options } = {}) {
  const held = store ?? createAttemptStore({ records: [createRecord({ id: "task", newDecision: true }).record],
    ledgers: [{ id: "calls", unit: "calls", limit, actual: 0, reserved: 0, uncertain: 0, revision }] });
  const policy = policyFor(mode), admission = createHostAdmission({ store: held, ...options }), calls = { session: 0, prompt: 0 };
  const capture = ({ request, host = hostFacts(), route = "EP01", ...extra } = {}) => captureFacts({ route, policy, now: 100, host,
    request: { intent: "intent-1", message: "message-1", purpose: "launch", ...request }, ...extra });
  const lifecycle = (id, attempt = {}, extra = {}) => ({ recordId: "task", ledgerIds: ["calls"], sessionStep: true, attempt: { id, lineage: `lineage-${id}`, ...attempt }, ...extra });
  return { admission, store: held, calls, capture, lifecycle,
    ledger: () => held.read({ recordId: "task", ledgerIds: ["calls"] }).ledgers[0],
    usage: () => { const { actual, reserved, uncertain } = held.read({ recordId: "task", ledgerIds: ["calls"] }).ledgers[0]; return [actual, reserved, uncertain]; },
    reserve: (id, facts, attempt, extra) => admission.admitAndReserve({ capture: () => capture(facts), subjects, lifecycle: lifecycle(id, attempt, extra) }),
    session(reservation, facts) {
      admission.markContactPossible(reservation);
      const answer = admission.checkBeforeContact({ reservation, facts: capture(facts) });
      if (answer.proceed) calls.session += 1;
      return answer;
    },
    prompt(reservation, facts) {
      admission.markPromptPossible(reservation);
      const answer = admission.checkBeforePrompt({ reservation, facts: capture(facts) });
      if (answer.proceed) calls.prompt += 1;
      return answer;
    } };
}
const contacted = (w, id, facts, attempt, extra) => {
  const { reservation } = w.reserve(id, facts, attempt, extra);
  assert.equal(w.session(reservation, facts).proceed, true);
  assert.equal(w.admission.recordAttemptEvent(reservation, { type: "session_contacted" }).ok, true);
  return reservation;
};

test("TR1 and TR2: a launch survives its own events and unrelated ledger use", () => {
  const w = world({ revision: 7 }), started = w.reserve("a");
  assert.deepEqual([started.proceed, w.ledger().revision], [true, 8]);
  assert.equal(w.session(started.reservation).proceed, true);
  w.admission.recordAttemptEvent(started.reservation, { type: "session_contacted" });
  assert.equal(w.ledger().revision, 9);
  assert.equal(w.reserve("other", { request: { intent: "intent-2", message: "message-2" } }).proceed, true);
  assert.equal(w.ledger().revision, 10);
  assert.equal(w.prompt(started.reservation).proceed, true);
  for (const type of ["prompt_confirmed", "completed"]) assert.equal(w.admission.recordAttemptEvent(started.reservation, { type }).ok, true);
  assert.deepEqual([w.calls, w.usage()], [{ session: 1, prompt: 1 }, [1, 1, 0]]);
  // The same message is never sent twice.
  assert.ok(w.reserve("again").codes.includes("G04.a:conflict"));
});

test("a refusal known before contact reserves and contacts nothing", () => {
  for (const [host, code, result] of [
    [hostFacts({ grant: grant([]) }), "G01.a:missing", "refuse"],
    [hostFacts({ grant: undefined }), "G01.a:uncertain", "hold"],
    [hostFacts({ grant: grant([{ kind: "read" }], { grants: [{ ...grant().grants[0], expiresAt: 50 }] }) }), "G01.a:missing", "refuse"],
    [hostFacts({ control: { enabled: false, paused: false } }), "G01.a:missing", "refuse"],
    [hostFacts({ control: { enabled: true, paused: true } }), "G01.a:missing", "refuse"],
    [hostFacts({ deliveries: [{ id: "earlier", state: "uncertain" }] }), "G04.a:uncertain", "hold"],
    [hostFacts({ deliveries: undefined }), "G04.a:uncertain", "hold"],
    [hostFacts({ roles: { ...hostFacts().roles, selections: { investigator: "disabled" } } }), "G03.b:prohibited", "refuse"],
  ]) {
    const w = world(), answer = w.reserve("a", { host });
    assert.deepEqual([answer.proceed, answer.result, answer.codes.includes(code), answer.reservation, w.usage()], [false, result, true, null, [0, 0, 0]]);
  }
  const full = world({ limit: 0 }).reserve("a");
  assert.deepEqual([full.result, full.primaryCode], ["refuse", "G01.a:missing"]);
});

test("TR3: revocation after session contact stops the prompt and keeps the charge", () => {
  for (const [changed, code, result] of [[grant([], { state: "revoked", revision: 2 }), "G01.b:stale", "refuse"], [null, "G01.a:missing", "hold"]]) {
    const w = world(), reservation = contacted(w, "a");
    const answer = w.prompt(reservation, { host: hostFacts({ grant: changed }) });
    assert.deepEqual([answer.result, answer.primaryCode], [result, code]);
    const stopped = w.admission.stop(reservation, { workspace: "preserved" });
    assert.deepEqual([stopped.contact, stopped.prompt, stopped.workspace], ["confirmed", "not-dispatched", "preserved"]);
    assert.deepEqual([w.calls, w.usage()], [{ session: 1, prompt: 0 }, [1, 0, 0]]);
  }
});

test("TR5: the loser of the last shared call rereads, refuses and contacts nobody", () => {
  const w = world({ limit: 1 }), second = { request: { intent: "intent-2", message: "message-2" } };
  const admit = (facts, id) => w.admission.admit({ facts: w.capture(facts), lifecycle: w.lifecycle(id) });
  const first = admit({}, "a"), loser = admit(second, "b");
  assert.equal(w.admission.reserveAttempt({ admission: first.admission, facts: w.capture() }).status, "reserved");
  assert.equal(w.admission.reserveAttempt({ admission: loser.admission, facts: w.capture(second) }).status, "changed");
  const retried = w.reserve("b", second);
  assert.deepEqual([retried.result, retried.primaryCode, w.usage()], ["refuse", "G01.a:missing", [0, 1, 0]]);
});

test("facts that keep changing end in a hold", () => {
  const w = world();
  let revision = 1;
  const answer = w.admission.admitAndReserve({ lifecycle: w.lifecycle("a"), capture: () => w.capture({ host: hostFacts({ grant: grant(undefined, { revision: revision += 1 }) }) }) });
  assert.deepEqual([answer.proceed, answer.result, answer.reasons, revision, w.usage()], [false, "hold", ["facts_still_changing"], 7, [0, 0, 0]]);
});

test("TR6 to TR8 and TR25: a steer is its own attempt", () => {
  const steer = { route: "STEER", request: { intent: "steer-1", message: "steer-1", purpose: "steer", existingChild: true } };
  const direct = { sessionStep: false };
  const w = world({ limit: 2 }), turn = contacted(w, "turn");
  const delivered = w.reserve("steer", steer, {}, direct).reservation;
  assert.equal(w.session(delivered, steer).proceed && w.prompt(delivered, steer).proceed, true);
  assert.equal(w.admission.recordAttemptEvent(delivered, { type: "prompt_unknown" }).ok, true);
  assert.deepEqual(w.usage(), [1, 0, 1]);
  assert.ok(w.reserve("steer-again", steer, {}, direct).codes.includes("G04.a:uncertain"));
  assert.equal(w.prompt(turn).proceed, true);

  const exhausted = world({ limit: 1 });
  contacted(exhausted, "turn");
  assert.equal(exhausted.reserve("steer", steer, {}, direct).primaryCode, "G01.a:missing");
  assert.deepEqual([exhausted.calls.session, exhausted.usage()], [1, [1, 0, 0]]);

  // The grant changes while the steer's marker update is awaited.
  const late = world({ limit: 2 }), { reservation } = late.reserve("steer", steer, {}, direct);
  const answer = late.session(reservation, { ...steer, host: hostFacts({ grant: grant(undefined, { revision: 2 }) }) });
  assert.deepEqual([answer.result, answer.primaryCode], ["refuse", "G01.b:stale"]);
  assert.deepEqual([late.admission.stop(reservation).contact, late.calls.session, late.usage()], ["none", 0, [0, 0, 0]]);
});

test("TR9 to TR11: a fallback needs a settled first attempt and room for a second call", () => {
  for (const [limit, evidence, usage, code] of [
    [1, { contact: "none", evidenceRef: "adapter-proof" }, [0, 0, 0], null],
    [2, { contact: "confirmed" }, [1, 0, 0], null],
    [1, { contact: "confirmed" }, [1, 0, 0], "G01.a:missing"],
    [3, { contact: "none" }, [0, 0, 1], "G04.a:uncertain"],
    [3, {}, [0, 0, 1], "G04.a:uncertain"],
  ]) {
    const w = world({ limit }), { reservation } = w.reserve("resume");
    assert.equal(w.session(reservation).proceed, true);
    assert.equal(w.reserve("early").proceed, false);
    w.admission.stop(reservation, evidence);
    assert.deepEqual(w.usage(), usage);
    const fallback = w.reserve("load");
    assert.deepEqual([fallback.proceed, fallback.primaryCode], [code === null, code]);
  }
});

test("TR12 to TR14: revocation, restart loss and unresolved delivery differ in the queue", () => {
  const queued = change => ({ route: "EP07", host: hostFacts(change) });
  const revoked = world().reserve("a", queued({ grant: grant([], { state: "revoked", revision: 2 }) }));
  assert.deepEqual([revoked.result, revoked.primaryCode], ["refuse", "G01.b:stale"]);
  const w = world(), lost = w.reserve("a", queued({ grant: null }));
  assert.deepEqual([lost.result, lost.primaryCode], ["hold", "G01.a:missing"]);
  assert.equal(w.reserve("a", queued({})).proceed, true);
  assert.equal(world().reserve("a", queued({ control: { enabled: false, paused: false } })).result, "hold");

  const unresolved = world({ limit: 9 }), { reservation } = unresolved.reserve("first");
  unresolved.session(reservation);
  unresolved.admission.recordAttemptEvent(reservation, { type: "session_unknown" });
  for (const change of [{}, { grant: null }, { grant: grant(undefined, { revision: 5 }) }]) {
    const answer = unresolved.reserve("second", queued(change));
    assert.ok(answer.result === "hold" && answer.codes.includes("G04.a:uncertain"));
  }
});

test("TR16: a nested compaction has its own attempt and must settle before the parent prompt", () => {
  const compaction = { route: "EP09", request: { intent: "compact-1", message: "compact-1", purpose: "compaction", existingChild: true } };
  for (const [type, proceed] of [["completed", true], ["session_unknown", false]]) {
    const w = world(), parent = contacted(w, "parent"), nested = contacted(w, "nested", compaction, { parent: "parent" });
    w.admission.recordAttemptEvent(nested, { type });
    const answer = w.prompt(parent);
    assert.deepEqual([answer.proceed, answer.primaryCode], [proceed, proceed ? null : "G04.a:uncertain"]);
  }
  const full = world({ limit: 1 });
  contacted(full, "parent");
  assert.equal(full.reserve("nested", compaction, { parent: "parent" }).primaryCode, "G01.a:missing");
});

test("TR18 and TR19: an unknown prompt is not replayed, and a resume may send none", () => {
  const w = world(), reservation = contacted(w, "a");
  w.prompt(reservation);
  const stopped = w.admission.stop(reservation);
  assert.deepEqual([stopped.contact, stopped.prompt, w.usage()], ["confirmed", "unknown", [1, 0, 0]]);
  assert.ok(w.reserve("b").codes.includes("G04.a:uncertain"));

  const quiet = world(), resumed = contacted(quiet, "a");
  assert.equal(quiet.admission.recordAttemptEvent(resumed, { type: "completed" }).ok, true);
  const { attempt, meta } = quiet.store.attempt({ recordId: "task", attemptId: "a" });
  assert.deepEqual([attempt.state, meta.prompt, quiet.calls.prompt], ["settled", "none", 0]);
  // A prompt may not go out before its session contact is recorded.
  const early = world(), { reservation: unrecorded } = early.reserve("a");
  early.session(unrecorded);
  assert.equal(early.prompt(unrecorded).primaryCode, "G04.a:uncertain");
});

const seats = Array.from({ length: 3 }, () => ({ question: "Is it sound?", coverage: ["S01.b"] }));
const reserveDirect = (w, event) => w.store.reserve({ recordId: "task", ledgerIds: ["calls"], event, expected: w.store.read({ recordId: "task", ledgerIds: ["calls"] }).revisions });
const seat = (id, number) => ({ id, intent: id, lineage: `judge-${id}`, seat: number, role: "critic" });
const roundOf = (subject, attempt) => ({ type: "reserve_round", attempt, round: { subject, base: "base", dependencies: [], scope: "whole", completion: "every seat", ceilings: ["calls"], seats } });
const verdict = (w, id, value) => {
  const ref = { recordId: "task", attemptId: id };
  assert.equal(w.store.event(ref, { type: "contact" }).ok, true);
  assert.equal(w.store.event(ref, { type: "result", judgment: { id: `judgment-${id}`, lineage: `judge-${id}`, verdict: value, complete: true } }).ok, true);
};
const record = w => w.store.read({ recordId: "task" }).record;
const thirdFacts = { host: critic("judge-c"), request: { intent: "critique-c", message: "critique-c", purpose: "critique" } };
const third = [{ lineage: "judge-c", seat: 3 }, { roundId: "task/round-1" }];
function cohort(first) {
  const w = world({ limit: 9 });
  assert.equal(reserveDirect(w, roundOf(plan, seat("a", 1))).ok, true);
  assert.equal(reserveDirect(w, { type: "reserve_attempt", roundId: "task/round-1", attempt: seat("b", 2) }).ok, true);
  verdict(w, "a", first);
  return w;
}

test("TR20: a resumed seat finishes its round while later direction is still owed", () => {
  const w = cohort("reject");
  assert.equal(w.reserve("c", thirdFacts, ...third).primaryCode, "S01.c:missing");
  assert.equal(w.store.recordEvent({ recordId: "task", event: { type: "owner_resume", decisionRef: "owner-1" } }).ok, true);
  const reservation = contacted(w, "c", thirdFacts, ...third);
  assert.equal(w.prompt(reservation, thirdFacts).proceed, true);
  assert.equal(w.admission.recordAttemptEvent(reservation, { type: "completed", judgment: { id: "judgment-c", lineage: "judge-c", verdict: "accept", complete: true } }).ok, true);
  verdict(w, "b", "accept");
  const { rounds, directions, judgments } = record(w);
  assert.deepEqual([rounds.length, rounds[0].state, judgments.length, directions[0].decisionRef], [1, "complete", 3, null]);
  assert.equal(reserveDirect(w, roundOf({ ...plan, version: "v2" }, seat("d", 1))).code, "S01.c:missing");
});

test("TR4, TR21 and TR26: a paused or closing round stops an unsent seat and uses no other ordinal", () => {
  for (const [first, change, code, result] of [
    ["reject", w => verdict(w, "b", "reject"), "S01.c:missing", "hold"],
    ["accept", w => w.store.recordEvent({ recordId: "task", event: { type: "subject_changed", subject: { ...plan, version: "v2" } } }), "G06.a:stale", "hold"],
    ["accept", w => w.store.recordEvent({ recordId: "task", event: { type: "owner_stop", decisionRef: "owner-2" } }), "G01.b:stale", "refuse"],
  ]) {
    const w = cohort(first);
    if (first === "reject") w.store.recordEvent({ recordId: "task", event: { type: "owner_resume", decisionRef: "owner-1" } });
    const reservation = contacted(w, "c", thirdFacts, ...third);
    change(w);
    const answer = w.prompt(reservation, thirdFacts);
    assert.deepEqual([answer.result, answer.primaryCode, w.calls.prompt], [result, code, 0]);
    assert.equal(w.admission.stop(reservation).contact, "confirmed");
    assert.deepEqual(record(w).consumedOrdinals, [1]);
  }
});

test("a delegated protected act holds while its preparation proceeds", () => {
  const effects = [{ kind: "external", name: "publish", target: "site" }];
  const act = extra => hostFacts({ operation: { ...investigator, effects }, grant: grant(effects), ...extra });
  const w = world(), held = w.reserve("a", { host: act() });
  assert.ok(!held.proceed && held.codes.includes("P03.a:unsupported") && held.alternative === "preparation_only");
  assert.equal(w.reserve("a", { host: act({ commitmentCheck: true }) }).codes.includes("P03.a:unsupported"), false);
  assert.deepEqual([w.calls.session, w.usage()], [0, [0, 0, 0]]);
  assert.equal(w.reserve("a").proceed, true);
});

test("claims, approvals and packets cannot widen a request", () => {
  const w = world(), ask = facts => w.admission.preview({ facts: w.capture(facts), lifecycle: w.lifecycle("a") });
  assert.equal(ask({ request: { claimedRole: "workhorse" } }).primaryCode, "G03.b:prohibited");
  assert.equal(ask({ request: { intent: undefined } }).proceed, false);
  assert.equal(ask({ route: "EP99" }).proceed, false);
  const newer = ask({ request: { packetVersion: 5 } });
  assert.deepEqual([newer.result, newer.missingVersion], ["hold", 5]);
  // Declared statements only add duties.
  assert.equal(ask({ host: hostFacts({ grant: grant([]) }), request: { declared: { authority: grant(), deliveries: [] } } }).proceed, false);
  assert.ok(ask({ request: { declared: { deliveries: [{ id: "earlier", state: "uncertain" }] } } }).codes.includes("G04.a:uncertain"));

  const approval = { id: "plan-1", version: 1, role: "investigator", route: "route-a", target: "project", access: "read", output: "investigation" };
  const approved = change => ask({ host: hostFacts({ request: { ...hostFacts().request, version: 1 }, approval: { ...approval, ...change } }) });
  assert.equal(approved({}).proceed, true);
  for (const change of [{ access: undefined }, { access: "product_write" }, { role: "critic" }, { version: 2 }]) assert.ok(approved(change).codes.includes("S01.c:missing"));
});

test("preview, forged and reused records authorize nothing", () => {
  const w = world(), preview = w.admission.preview({ facts: w.capture(), lifecycle: w.lifecycle("a") });
  assert.deepEqual([preview.proceed, preview.admission, w.usage()], [true, null, [0, 0, 0]]);
  const { admission } = w.admission.admit({ facts: w.capture(), lifecycle: w.lifecycle("a") });
  assert.equal(w.admission.recheck({ admission, facts: w.capture() }).status, "current");
  // A repair has its own message and purpose, so it cannot use the launch record.
  const repair = w.capture({ route: "EP10", request: { purpose: "repair" } });
  assert.equal(w.admission.recheck({ admission, facts: repair }).status, "changed");
  assert.equal(w.admission.recheck({ admission, facts: { ...w.capture() } }).status, "not_evaluable");
  assert.equal(w.admission.reserveAttempt({ admission: { ...admission }, facts: w.capture() }).proceed, false);
  assert.equal(w.admission.admit({ facts: { ...w.capture() }, lifecycle: w.lifecycle("a") }).proceed, false);
  assert.equal(w.admission.reserveAttempt({ admission, facts: w.capture() }).proceed, true);
  assert.equal(w.admission.reserveAttempt({ admission, facts: w.capture() }).proceed, false);
  for (const answer of [w.admission.markContactPossible(null), w.admission.checkBeforeContact({ reservation: {}, facts: w.capture() })]) assert.equal(answer.proceed, false);
});

test("modes: off skips the evaluator, observe never changes a route, enforce fails closed", () => {
  const seen = [], failing = () => { throw new Error("unavailable"); };
  const run = (mode, existing, evaluate, change) => {
    const w = world({ mode, ...(evaluate ? { evaluate } : {}), onObservation: item => { seen.push(item); throw new Error("ignored"); } });
    return w.admission.admitAndReserve({ capture: () => w.capture({ host: hostFacts(change) }), lifecycle: w.lifecycle("a"), existing });
  };
  const refused = { id: "existing", result: "refuse" };
  assert.deepEqual([run("off", undefined, failing).proceed, run("off", refused, failing).proceed, seen.length], [true, false, 0]);
  const broken = run("observe", undefined, failing);
  assert.deepEqual([broken.proceed, seen.at(-1).failed], [true, true]);
  const would = run("observe", undefined, undefined, { grant: grant([]) });
  assert.deepEqual([would.proceed, seen.at(-1).would], [true, "refuse"]);
  assert.deepEqual([run("observe", refused).proceed, seen.length], [false, 3]);
  assert.deepEqual([run("enforce", undefined, failing).result, run("enforce", refused).result, run("enforce").proceed], ["hold", "refuse", true]);
});

test("an unsupported overlay holds without falling back to baseline", () => {
  const w = world(), policy = policyFor("enforce", { ...clean, overlay: {} });
  const facts = captureFacts({ route: "EP01", policy, now: 100, host: hostFacts(), request: { intent: "intent-1", message: "message-1", purpose: "launch" } });
  const answer = w.admission.admit({ facts, lifecycle: w.lifecycle("a") });
  assert.deepEqual([answer.result, answer.primaryCode], ["hold", "P06.a:unsupported"]);
});

test("a mediated mutation commits once with current values and never with stale ones", () => {
  const effects = [{ kind: "product_write", target: "src/a" }];
  const writer = (currentGeneration = 1) => hostFacts({ grant: grant(effects), operation: { ...investigator, role: "workhorse", output: "implementation", purpose: undefined, effects },
    roles: { workflow: "council", declaration: "populated", selections: { workhorse: "enabled_acp", planner: "unassigned", critic: "unassigned" }, assignments: [{ role: "workhorse", actor: "agent-a", target: "src" }] },
    custody: { claims: [{ resource: "src", holder: "agent-a", state: "held", generation: 1, currentGeneration }], dirty: [] } });
  let commits = 0;
  const attempt = (hosts, route = "MUTATION") => {
    const w = world(), queue = [...hosts];
    return w.admission.commitMutation({ capture: () => w.capture({ route, host: queue.length > 1 ? queue.shift() : queue[0] }), commit: () => { commits += 1; } });
  };
  assert.deepEqual([attempt([writer()]).committed, commits], [true, 1]);
  const stale = attempt([writer(2)]);
  assert.ok(!stale.committed && stale.result === "refuse" && stale.codes.includes("S02.c:stale"));
  assert.equal(attempt([writer(), writer(2)]).committed, false);
  assert.equal(attempt([writer()], "EP01").committed, false);
  assert.equal(commits, 1);
});

test("evaluateHostBoundary keeps caller content out of host facts and fails closed", () => {
  const policy = policyFor("enforce"), facts = { authority: { state: "live", grants: [] } };
  const shared = evaluateHostBoundary({ boundary: "B09", trusted: facts, declared: facts, modes: policy.modes });
  assert.deepEqual([shared.result, shared.applied.result], ["not_evaluable", "hold"]);
  const declared = evaluateHostBoundary({ boundary: "B09", declared: facts, modes: policy.modes });
  assert.deepEqual([declared.advisory, declared.applied.result], [true, "hold"]);
  assert.equal(evaluateHostBoundary({ boundary: "B09", trusted: {}, contract: null, modes: policy.modes }).applied.result, "hold");
  assert.equal(evaluateHostBoundary({ boundary: "B09", trusted: {}, safeguards: [{ id: "existing", result: "refuse" }] }).applied.result, "refuse");
});

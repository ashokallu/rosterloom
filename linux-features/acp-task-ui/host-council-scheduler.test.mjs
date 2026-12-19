import assert from "node:assert/strict";
import { after, describe, test } from "node:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { canonicalize, providerKey } from "./host-resource-identity.mjs";
import { checkLedgers, selectAdmissions } from "./host-council-scheduler.mjs";

const root = await realpath(await mkdtemp(join(tmpdir(), "council-scheduler-")));
after(() => rm(root, { recursive: true, force: true }));

const dependencies = { readMountInfo: async () => "1 0 8:1 / / rw - ext4 /dev/sda1 rw\n" };
const file = (name) => canonicalize({ class: "fs", path: join(root, name) }, dependencies);
const group = (name, account = "acct") => canonicalize({ class: "provider", account, group: name });
const write = (resource) => ({ resource, mode: "write" });

const [F, G, H, P, Q] = [
  await file("F"), await file("G"), await file("H"),
  await group("P"), await group("Q"),
];
const PK = providerKey(P);
const QK = providerKey(Q);

let sequence = 0;
function item(id, overrides = {}) {
  sequence += 1;
  return {
    id, revision: 1, taskId: id, role: "workhorse", intentKey: `intent-${id}`, order: sequence,
    mandatory: false, dependenciesMet: true, authorized: true, ready: true, resources: [], provider: null,
    ...overrides,
  };
}
const holder = (id, state, resources, extra = {}) => ({ holderId: id, intentKey: `held-${id}`, state, resources, ...extra });
const slot = (id, key, state = "active", extra = {}) => ({
  holderId: id, intentKey: `held-${id}`, role: "workhorse", providerKey: key, providerSlot: 0, state, ...extra,
});
const select = (input) => selectAdmissions({ now: 100, ...input });
const ids = (result) => result.admissions.map((entry) => entry.demandId);
const why = (result, id) => result.waiting.find((entry) => entry.demandId === id);

describe("capacity and demand (A06)", () => {
  test("third fix waits on global capacity and starts when a slot settles", () => {
    const demand = [item("f1", { resources: [write(F)] }), item("f2", { resources: [write(G)] }), item("f3", { resources: [write(H)] })];
    const first = select({ demand, capacity: { global: 2 } });
    assert.deepEqual(ids(first), ["f1", "f2"]);
    assert.equal(why(first, "f3").reason, "global-capacity");
    const live = [slot("x", null), slot("y", null)];
    const waiting = select({ demand: [demand[2]], capacity: { global: 2, allocations: live } });
    assert.deepEqual(ids(waiting), []);
    live[1] = slot("y", null, "active", { capacityDependents: [] });
    assert.deepEqual(ids(select({ demand: [demand[2]], capacity: { global: 2, allocations: live } })), ["f3"]);
  });

  test("a serial provider group admits one item and leaves other groups running", () => {
    const demand = [
      item("w1", { provider: P }), item("i1", { provider: P, role: "investigator" }), item("w2", { provider: Q }),
    ];
    const result = select({ demand, capacity: { global: 3, providers: { [PK]: 1, [QK]: 1 } } });
    assert.deepEqual(ids(result), ["w1", "w2"]);
    assert.equal(why(result, "i1").reason, "provider");
    assert.deepEqual(result.admissions.map((entry) => entry.providerSlot), [0, 0]);
  });

  test("role ceilings apply and an unconfigured global limit is reported, not invented", () => {
    const demand = [item("a"), item("b"), item("c", { role: "critic" })];
    const result = select({ demand, capacity: { roles: { workhorse: 1 } } });
    assert.deepEqual(ids(result), ["a", "c"]);
    assert.equal(why(result, "b").reason, "role-capacity");
    assert.deepEqual(result.notConfigured, ["global"]);
    assert.deepEqual(select({ demand, capacity: { global: 5 } }).notConfigured, []);
  });

  test("demand survives a full system and is never shrunk", () => {
    const demand = [item("a"), item("b")];
    const before = JSON.stringify(demand);
    const result = select({ demand, capacity: { global: 1, allocations: [slot("x", null)] } });
    assert.deepEqual(ids(result), []);
    assert.deepEqual(result.waiting.map((entry) => entry.demandId), ["a", "b"]);
    assert.equal(JSON.stringify(demand), before);
  });

  test("partial release frees slots while the file claim keeps blocking (R4-34)", () => {
    const released = slot("x", null, "active", { capacityDependents: [] });
    const claims = [holder("x", "active", [write(F)])];
    const demand = [item("unrelated", { resources: [write(G)] }), item("conflicting", { resources: [write(F)] })];
    const result = select({ demand, claims, capacity: { global: 1, allocations: [released] } });
    assert.deepEqual(ids(result), ["unrelated"]);
    assert.equal(why(result, "conflicting").reason, "S02.a:conflict");
  });

  test("compatible reads share a resource and uncertain claims still block", () => {
    const read = (resource) => ({ resource, mode: "stable-read" });
    const claims = [holder("r", "active", [read(F)])];
    const result = select({ demand: [item("reader", { resources: [read(F)] }), item("writer", { resources: [write(F)] })], claims });
    assert.deepEqual(ids(result), ["reader"]);
    const uncertain = select({ demand: [item("w", { resources: [write(F)] })], claims: [holder("u", "uncertain", [write(F)])] });
    assert.deepEqual(ids(uncertain), []);
    const finished = select({ demand: [item("w", { resources: [write(F)] })], claims: [holder("d", "released", [write(F)])] });
    assert.deepEqual(ids(finished), ["w"]);
  });

  test("work that is not ready keeps its demand and does not block others", () => {
    const demand = [
      item("deps", { mandatory: true, dependenciesMet: false }),
      item("auth", { mandatory: true, authorized: false }),
      item("idle", { mandatory: true, ready: false }),
      item("owner", { mandatory: true, awaitingOwnerDecision: true }),
      item("unknown", { mandatory: true, resources: undefined }),
      item("go"),
    ];
    const result = select({ demand, capacity: { global: 1 } });
    assert.deepEqual(ids(result), ["go"]);
    assert.deepEqual(
      ["deps", "auth", "idle", "owner", "unknown"].map((id) => why(result, id).reason),
      ["dependencies", "authority", "readiness", "owner-decision", "effects-unknown"],
    );
  });
});

describe("order and rolling admission", () => {
  test("mandatory work goes first, oldest first, even when newer", () => {
    const demand = [item("optional"), item("late", { mandatory: true, order: 900 }), item("early", { mandatory: true, order: 800 })];
    assert.deepEqual(ids(select({ demand, capacity: { global: 2 } })), ["early", "late"]);
  });

  test("optional work serves the least recently served task, then its oldest item", () => {
    const demand = [item("a1", { taskId: "A" }), item("a2", { taskId: "A" }), item("b1", { taskId: "B" })];
    const service = { A: 5, B: 1 };
    assert.deepEqual(ids(select({ demand, taskService: service, capacity: { global: 1 } })), ["b1"]);
    assert.deepEqual(ids(select({ demand, taskService: service, capacity: { global: 2 } })), ["b1", "a1"]);
    assert.deepEqual(ids(select({ demand, taskService: {}, capacity: { global: 3 } })), ["a1", "b1", "a2"]);
  });

  test("blocked items do not stop unrelated work and no wave is awaited", () => {
    const claims = [holder("x", "active", [write(F)])];
    const demand = [item("blocked", { resources: [write(F)] }), item("free", { resources: [write(G)] })];
    assert.deepEqual(ids(select({ demand, claims })), ["free"]);
  });

  test("is deterministic, does not mutate its input and echoes the revision", () => {
    const input = { demand: [item("a", { resources: [write(F)] }), item("b", { mandatory: true })], capacity: { global: 1 }, revision: 7 };
    const before = JSON.stringify(input);
    const first = select(input);
    assert.deepEqual(select(input), first);
    assert.equal(JSON.stringify(input), before);
    assert.equal(first.revision, 7);
    assert.equal(first.decidedAt, 100);
  });

  test("rejects malformed input", () => {
    assert.throws(() => select({ demand: [item("a"), item("a")] }), TypeError);
    assert.throws(() => select({ demand: [item("a", { mandatory: undefined })] }), TypeError);
    assert.throws(() => selectAdmissions({ demand: [] }), TypeError);
    assert.throws(() => select({ demand: [], capacity: { global: -1 } }), TypeError);
    assert.throws(() => select({ demand: [], capacity: { roles: { workhorse: 1.5 } } }), TypeError);
  });
});

describe("fairness for mandatory work (R4-16, R4-30, R4-31, A37)", () => {
  const busyP = { global: 8, providers: { [PK]: 1, [QK]: 1 }, allocations: [slot("o1", PK)] };

  test("a bypass is recorded once and then protects every resource the item needs", () => {
    const mandatory = item("M", { mandatory: true, order: 1, provider: P, resources: [write(F)] });
    const first = select({ demand: [mandatory, item("o2", { resources: [write(F)] })], capacity: busyP });
    assert.deepEqual(ids(first), ["o2"]);
    assert.deepEqual(first.admissions[0].bypasses, ["M"]);
    assert.deepEqual(first.admissions[0].expectedRevisions, { o2: 1, M: 1 });
    assert.equal(why(first, "M").reason, "provider");
    assert.equal(why(first, "M").protected, true);

    const persisted = { ...mandatory, bypass: { count: 1, protected: true } };
    const second = select({
      demand: [persisted, item("o4", { resources: [write(F)] }), item("o5", { provider: P })],
      capacity: busyP,
    });
    assert.deepEqual(ids(second), []);
    assert.equal(why(second, "o4").reason, "reserved-for-mandatory");
    assert.equal(why(second, "o5").reason, "provider");
  });

  test("two proposals cannot both bypass the same waiting item", () => {
    const mandatory = item("M", { mandatory: true, order: 1, provider: P, resources: [write(F), write(G)] });
    const result = select({
      demand: [mandatory, item("o2", { resources: [write(F)] }), item("o3", { resources: [write(G)] })],
      capacity: busyP,
    });
    assert.deepEqual(ids(result), ["o2"]);
    assert.equal(why(result, "o3").reason, "reserved-for-mandatory");
  });

  test("a waiting resource is never available to later work, even before any bypass", () => {
    const claims = [holder("h", "active", [write(F)])];
    const mandatory = item("M", { mandatory: true, order: 1, resources: [write(F), write(G)] });
    const result = select({ demand: [mandatory, item("o", { resources: [write(F)] })], claims });
    assert.deepEqual(ids(result), []);
    assert.equal(why(result, "o").reason, "S02.a:conflict");
    assert.equal(why(result, "M").protected, false);
  });

  test("a reserved winner still protects the item it bypassed", () => {
    const mandatory = { ...item("M", { mandatory: true, order: 1, provider: P, resources: [write(F)] }), bypass: { count: 1, protected: true } };
    const claims = [holder("winner", "reserved", [write(G)])];
    const result = select({ demand: [mandatory, item("o", { resources: [write(F)] })], claims, capacity: busyP });
    assert.equal(why(result, "o").reason, "reserved-for-mandatory");
  });

  test("items with disjoint needs proceed independently", () => {
    const m1 = item("M1", { mandatory: true, order: 1, provider: P, resources: [write(F)] });
    const m2 = item("M2", { mandatory: true, order: 2, provider: Q, resources: [write(G)] });
    const result = select({ demand: [m1, m2], capacity: busyP });
    assert.deepEqual(ids(result), ["M2"]);
    assert.deepEqual(result.admissions[0].bypasses, []);
    assert.equal(why(result, "M1").reason, "provider");
  });

  test("an older item may take what a newer protected item needs", () => {
    const older = item("old", { mandatory: true, order: 1, resources: [write(F)] });
    const newer = { ...item("new", { mandatory: true, order: 2, resources: [write(F)] }), bypass: { count: 1, protected: true } };
    assert.deepEqual(ids(select({ demand: [newer, older] })), ["old"]);
  });

  test("scarce ceilings: the last slot is not given away alternately", () => {
    const capacity = { global: 2, providers: { [PK]: 1 }, allocations: [slot("o1", PK)] };
    const mandatory = item("M", { mandatory: true, order: 1, provider: P });
    const first = select({ demand: [mandatory, item("w")], capacity });
    assert.deepEqual(ids(first), ["w"]);
    assert.deepEqual(first.admissions[0].bypasses, ["M"]);
    const protectedItem = { ...mandatory, bypass: { count: 1, protected: true } };
    const second = select({ demand: [protectedItem, item("w2")], capacity });
    assert.deepEqual(ids(second), []);
    assert.equal(why(second, "w2").reason, "reserved-for-mandatory");
  });

  test("uncertainty suspends protection and keeps the item's position", () => {
    const claims = [holder("u", "uncertain", [write(F)])];
    const mandatory = { ...item("M", { mandatory: true, order: 1, resources: [write(F), write(G)] }), bypass: { count: 1, protected: true } };
    const result = select({ demand: [mandatory, item("o", { resources: [write(G)] })], claims });
    assert.deepEqual(ids(result), ["o"]);
    assert.deepEqual(result.admissions[0].bypasses, []);
    assert.equal(why(result, "M").suspended, true);
    assert.equal(why(result, "M").protected, true);
  });

  test("required review outranks optional work on its group and is not preempted (A37)", () => {
    const capacity = { global: 8, providers: { [PK]: 1, [QK]: 1 }, allocations: [slot("o1", PK)] };
    const demand = [
      item("R", { mandatory: true, order: 1, provider: P }),
      item("O2", { provider: P }), item("O3", { provider: P }), item("O4", { provider: Q }),
      item("R2", { mandatory: true, order: 2, resources: [write(H)] }),
    ];
    const result = select({ demand, capacity });
    assert.deepEqual(ids(result).sort(), ["O4", "R2"]);
    assert.equal(why(result, "R").reason, "provider");
    assert.equal(why(result, "O2").reason, "provider");
    assert.equal(result.admissions.every((entry) => entry.providerKey !== PK), true);
  });
});

describe("call and spend budgets (R4-37)", () => {
  const blocker = [holder("h", "active", [write(F)])];
  const required = () => item("M", { mandatory: true, order: 1, ledgerIds: ["L"], resources: [write(F)] });

  test("optional work leaves room for ready mandatory minimum calls", () => {
    const demand = [required(), item("O1", { ledgerIds: ["L"] }), item("O2", { ledgerIds: ["L"] })];
    const result = select({ demand, claims: blocker, ledgers: { L: { calls: 2 } } });
    assert.deepEqual(ids(result), ["O1"]);
    assert.deepEqual(result.admissions[0].usage, { ledgerIds: ["L"], calls: 1, spend: null, rounds: 0 });
    assert.equal(why(result, "O2").reason, "mandatory-budget");
  });

  test("the store can re-evaluate the same invariant against current ledgers", () => {
    const demand = [required(), item("O2", { ledgerIds: ["L"] })];
    assert.deepEqual(checkLedgers({ item: demand[1], demand, ledgers: { L: { calls: 2 } } }), { ok: true, reason: null });
    assert.deepEqual(checkLedgers({ item: demand[1], demand, ledgers: { L: { calls: 1 } } }), { ok: false, reason: "mandatory-budget" });
    assert.deepEqual(checkLedgers({ item: demand[1], demand, ledgers: { L: { calls: 0 } } }), { ok: false, reason: "calls" });
    assert.equal(checkLedgers({ item: demand[1], demand, ledgers: { L: { calls: null } } }).ok, true);
    assert.equal(checkLedgers({ item: demand[1], demand, ledgers: {} }).reason, "ledger-unknown");
  });

  test("a mandatory item with unbounded spend holds with its optional peers", () => {
    const demand = [
      item("Mu", { mandatory: true, order: 1, ledgerIds: ["S"], spend: null }),
      item("Ou", { ledgerIds: ["S"], spend: 1 }),
      item("Ox", { ledgerIds: ["T"], spend: 1 }),
    ];
    const result = select({ demand, ledgers: { S: { spend: 10 }, T: { spend: 10 } } });
    assert.deepEqual(ids(result), ["Ox"]);
    assert.equal(why(result, "Mu").reason, "spend-unbounded");
    assert.equal(why(result, "Ou").reason, "mandatory-budget");
    assert.equal(why(result, "Mu").suspended, true);
  });

  test("bounded spend and rounds are checked and deducted within a pass", () => {
    const demand = [item("a", { ledgerIds: ["L"], spend: 6 }), item("b", { ledgerIds: ["L"], spend: 6 }), item("c", { ledgerIds: ["L"], spend: 1, rounds: 2 })];
    const result = select({ demand, ledgers: { L: { spend: 10, rounds: 1 } } });
    assert.deepEqual(ids(result), ["a"]);
    assert.equal(why(result, "b").reason, "spend");
    assert.equal(why(result, "c").reason, "rounds");
  });
});

describe("continuity and no speculative sessions", () => {
  const retained = (extra = []) => [
    { sessionId: "cold", compatible: true, warmth: 1 },
    { sessionId: "warm", compatible: true, warmth: 9 },
    { sessionId: "other", compatible: false, warmth: 99 },
    ...extra,
  ];
  const request = (overrides = {}) => ({ retained: retained(), newAllowed: true, ...overrides });

  test("prefers a compatible idle retained session, warmth only breaking ties, then a new one", () => {
    const pick = (input) => select(input).admissions[0].session;
    assert.deepEqual(pick({ demand: [item("a", { session: request() })] }), { mode: "retained", sessionId: "warm" });
    const busy = [holder("x", "active", [], { sessionId: "warm" })];
    assert.deepEqual(pick({ demand: [item("a", { session: request() })], claims: busy }), { mode: "retained", sessionId: "cold" });
    const none = { retained: [{ sessionId: "other", compatible: false }], newAllowed: true };
    assert.deepEqual(pick({ demand: [item("a", { session: none })] }), { mode: "new" });
    assert.equal(pick({ demand: [item("a")] }), null);
  });

  test("a session serves one admission per pass", () => {
    const only = { retained: [{ sessionId: "s", compatible: true }], newAllowed: false };
    const result = select({ demand: [item("a", { session: only }), item("b", { session: only })] });
    assert.deepEqual(ids(result), ["a"]);
    assert.equal(why(result, "b").reason, "session-busy");
  });

  test("a named seat queues while busy and is never replaced", () => {
    const named = request({ named: "cold" });
    const claims = [holder("x", "active", [], { sessionId: "cold" })];
    const result = select({ demand: [item("judge", { session: named })], claims });
    assert.deepEqual(ids(result), []);
    assert.equal(why(result, "judge").reason, "seat-busy");
    assert.equal(why(result, "judge").suspended, false);
    assert.equal(why(select({ demand: [item("judge", { session: request({ named: "other" }) })] }), "judge").reason, "seat-unavailable");
    assert.equal(why(select({ demand: [item("judge", { session: request({ named: "absent" }) })] }), "judge").reason, "seat-unavailable");
    assert.deepEqual(select({ demand: [item("judge", { session: named })] }).admissions[0].session, { mode: "retained", sessionId: "cold" });
  });

  test("an intent has at most one unsettled attempt", () => {
    const first = item("a", { intentKey: "same" });
    const second = item("b", { intentKey: "same" });
    const result = select({ demand: [first, second] });
    assert.deepEqual(ids(result), ["a"]);
    assert.equal(why(result, "b").reason, "intent-unsettled");
    assert.equal(why(select({ demand: [second], unsettledIntents: ["same"] }), "b").reason, "intent-unsettled");
    const active = [holder("x", "active", [], { intentKey: "same" })];
    assert.equal(why(select({ demand: [second], claims: active }), "b").reason, "intent-unsettled");
    const slots = [slot("x", null, "active", { intentKey: "same" })];
    assert.equal(why(select({ demand: [second], capacity: { allocations: slots } }), "b").reason, "intent-unsettled");
  });

  test("a replacement must name a reason and prove the earlier attempt settled", () => {
    const attempt = (replaces) => select({ demand: [item("r", { replaces })] });
    assert.equal(why(attempt({ reason: "late", settled: false }), "r").reason, "replacement-unproven");
    assert.equal(why(attempt({ settled: true }), "r").reason, "replacement-unproven");
    assert.deepEqual(ids(attempt({ reason: "late", settled: true })), ["r"]);
  });
});

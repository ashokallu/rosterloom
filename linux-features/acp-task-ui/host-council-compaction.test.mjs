// Phase 4 host hooks: send-intent contact retraction (§6.7) and the service's custody binding.
// Nested compaction borrowing is decided by the Council routes and custody, not here.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createChildTaskStore } from "./child-task-store-v2.mjs";
import { createAcpChildTaskHost } from "./host-child-task-service.mjs";
import { attachSendIntent, createSendIntentRetractor, transitionSendIntent } from "./host-send-intent.mjs";

const LIVE_STOP = { kind: "live_stop_before_call" };
const RECOVERY = { kind: "recovery_existing_marker_only", intactLog: true, enforceRecord: true };
const PARENT = "parent-a";

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "council-retraction-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "send-intents"), { mode: 0o700 });
  let tail = Promise.resolve();
  const locked = work => {
    const run = tail.then(work);
    tail = run.catch(() => {});
    return run;
  };
  const ledger = bootId => attachSendIntent({}, { root, locked, bootId });
  const claim = intentId => ({ parentTaskId: PARENT, intentId, requestDigest: "a".repeat(64), fieldDigests: {} });
  const contacted = async (host, intentId) => {
    await host.reserveSendIntent(claim(intentId));
    await host.updateSendIntent(PARENT, intentId, { contactPossible: true, requireCurrentDispatcher: true });
  };
  return { ledger, claim, contacted };
}

const retraction = (intentId, proof = LIVE_STOP) =>
  ({ intentId, attemptId: "attempt-a", parentTaskId: PARENT, provenNoContact: true, proof });
const marker = view => ({ state: view.state, contactPossible: view.contactPossible, delivery: view.delivery });
const RETRACTED = { state: "reserved", contactPossible: false, delivery: "not-dispatched" };
const MARKED = { state: "contact-possible", contactPossible: true, delivery: "invoked-unconfirmed" };

test("a live-stop proof lowers the marker and leaves the owner to settle", async t => {
  const fx = await fixture(t);
  const host = fx.ledger("boot-a");
  const retract = createSendIntentRetractor({ ledger: host });
  await fx.contacted(host, "live");
  assert.deepEqual(marker(await host.readSendIntent(PARENT, "live")), MARKED);
  assert.deepEqual(await retract(retraction("live")), { ok: true, status: "retracted" });
  assert.deepEqual(marker(await host.readSendIntent(PARENT, "live")), RETRACTED);
  assert.equal((await retract(retraction("live"))).ok, true);

  await host.updateSendIntent(PARENT, "live", { settled: true, provenNoContact: true,
    receipt: { ok: false, delivery: "not-dispatched", code: "council_admission_refused" } });
  const settled = await host.readSendIntent(PARENT, "live");
  assert.equal(settled.state, "settled");
  assert.equal(settled.delivery, "not-dispatched");
  assert.deepEqual(await retract(retraction("live")), { ok: true, status: "settled" });
  assert.equal((await host.readSendIntent(PARENT, "live")).state, "settled");
});

test("a stopped host's marker holds replay until recovery retracts it", async t => {
  const fx = await fixture(t);
  await fx.contacted(fx.ledger("boot-a"), "crashed");
  const next = fx.ledger("boot-b");
  assert.equal((await next.reserveSendIntent(fx.claim("crashed"))).role, "follower");
  const retract = createSendIntentRetractor({ ledger: next });
  assert.deepEqual(await retract(retraction("crashed", RECOVERY)), { ok: true, status: "retracted" });
  assert.equal((await next.reserveSendIntent(fx.claim("crashed"))).role, "owner");
});

test("anything short of a host proof keeps the marker", async t => {
  const fx = await fixture(t);
  const host = fx.ledger("boot-a");
  const retract = createSendIntentRetractor({ ledger: host });
  await fx.contacted(host, "kept");
  const proofs = [undefined, null, {}, { kind: "crash_or_unknown_fallback" }, { kind: "crash_no_markers" },
    { ...RECOVERY, intactLog: false }, { ...RECOVERY, enforceRecord: false }, { ...RECOVERY, contraryEvidence: true }];
  for (const proof of proofs) {
    assert.deepEqual(await retract({ ...retraction("kept"), proof }), { ok: false, reason: "conflict" });
  }
  assert.deepEqual(await retract({ ...retraction("kept"), provenNoContact: false }), { ok: false, reason: "unproven" });
  assert.deepEqual(await retract({ ...retraction("kept"), parentTaskId: undefined }),
    { ok: false, reason: "intent-unidentified" });
  assert.deepEqual(marker(await host.readSendIntent(PARENT, "kept")), MARKED);
  assert.deepEqual(await retract(retraction("never-reserved")), { ok: true, status: "absent" });
});

test("an invoked or held intent is never retracted", async t => {
  const fx = await fixture(t);
  const host = fx.ledger("boot-a");
  const retract = createSendIntentRetractor({ ledger: host });
  await fx.contacted(host, "invoked");
  await host.updateSendIntent(PARENT, "invoked", { invoked: true });
  await fx.contacted(host, "held");
  await host.updateSendIntent(PARENT, "held", { held: true });
  for (const intentId of ["invoked", "held"]) {
    assert.deepEqual(await retract(retraction(intentId)), { ok: false, reason: "conflict" });
    assert.equal((await host.readSendIntent(PARENT, intentId)).contactPossible, true);
  }
});

test("a marker restored for a fallback attempt survives a late retraction", async t => {
  const fx = await fixture(t);
  const host = fx.ledger("boot-a");
  const retract = createSendIntentRetractor({ ledger: host });
  await fx.contacted(host, "fallback");
  assert.equal((await retract(retraction("fallback"))).ok, true);
  await host.updateSendIntent(PARENT, "fallback",
    { contactPossible: true, contactPinned: true, requireCurrentDispatcher: true });
  assert.deepEqual(await retract(retraction("fallback")), { ok: false, reason: "conflict" });
  assert.deepEqual(marker(await host.readSendIntent(PARENT, "fallback")), MARKED);
});

test("a retraction cannot be combined with another transition", () => {
  const record = { schema: 1, state: "contact-possible", delivery: "invoked-unconfirmed", contactPossible: true };
  const base = { provenNoContact: true, hostProof: LIVE_STOP };
  for (const extra of [{ settled: true }, { invoked: true }, { contactPossible: true }]) {
    assert.throws(() => transitionSendIntent(record, { ...base, ...extra }), { code: "CONFLICT" });
  }
  assert.equal(transitionSendIntent(record, base).contactPossible, false);
  assert.equal(record.contactPossible, true);
});

test("the host binds its ledger retractor before recovery can run", async t => {
  const rootDir = await mkdtemp(join(tmpdir(), "council-binding-"));
  const calls = [];
  let retract;
  const councilRoutes = {
    controls: {},
    bindSendIntentRetractor(retractor) {
      calls.push("bind");
      retract = retractor;
      return true;
    },
    connect() { calls.push("connect"); },
  };
  const host = createAcpChildTaskHost({ rootDir, storeFactory: createChildTaskStore, councilRoutes });
  t.after(async () => {
    await host.shutdown();
    await rm(rootDir, { recursive: true, force: true });
  });
  assert.deepEqual(calls, ["bind", "connect"]);
  assert.deepEqual(await retract(retraction("never-reserved")), { ok: true, status: "absent" });
});

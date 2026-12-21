import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { captureBaseline } from "./host-output-inventory.mjs";
import { createProductionCouncil } from "./host-council-production.mjs";
import { createObservationAccounting } from "./host-council-production-routes.mjs";
import { PRODUCTION_ENFORCEMENT_LOCKED } from "./host-council-rollout.mjs";

function root(t) {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "observe-"));
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
  const dir = path.join(rootDir, "council-production");
  fs.mkdirSync(dir, { mode: 0o700 });
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({version: 1, mode: "observe"}), { mode: 0o600 });
  return rootDir;
}

test("observation restores fresh history and counts each delivered intent once across restarts", async t => {
  const rootDir = root(t), gaps = [];
  const open = () => createProductionCouncil({rootDir});
  const host = open();
  assert.equal(host.activation.mode, "observe");
  assert.equal(PRODUCTION_ENFORCEMENT_LOCKED, true);
  const account = createObservationAccounting(host.history, code => gaps.push(code));
  account.connect({ history: async () => [] });
  const request = {parentTaskId: "task", intentId: "op", targetMode: "read-only"};
  await account.refresh(request);
  const q = {recordId: request.parentTaskId};
  assert.equal(account.store.read(q).record.unresolvedUse, 0);
  const op = Promise.resolve({turnComplete: true, usageUsd: 0, usageSource: "provider-reported"});
  account.start(request, op, {});
  account.start(request, op, {});
  await op;
  await account.flush();
  assert.deepEqual(gaps, []);
  const restored = open().history.read();
  assert.equal(restored.parts.length, 1);
  assert.equal(restored.usage.length, 1);
  assert.equal(restored.usage[0][1].usd, 0);
  const restarted = createObservationAccounting(open().history, code => gaps.push(code));
  assert.equal(restarted.store.read(q).record.unresolvedUse, 0);
  assert.deepEqual(gaps, []);
});

test("unavailable history and uncertain spend remain unknown", async () => {
  let checkpoint;
  const gaps = [], state = createObservationAccounting({ read: () => null, save: x => { checkpoint = structuredClone(x); } },
    code => gaps.push(code));
  const req = {parentTaskId:"legacy", childId:"existing", intentId:"retry"};
  state.connect({history: async () => [{councilAssignments: []}]});
  await state.refresh(req);
  state.start(req, Promise.reject(new Error("uncertain")), {});
  await Promise.resolve();
  await state.flush();
  assert.equal(checkpoint.usage[0][1].usd, null);
  assert.equal(checkpoint.usage[0][1].status, "uncertain");
  assert.ok(gaps.includes("round_history_unknown"));
  assert.ok(gaps.includes("spend_ledger_not_tracked"));
});

test("a corrupt history remains untouched and observation continues", async t => {
  const rootDir = root(t), host = createProductionCouncil({rootDir});
  host.history.save({parts: [], usage: []});
  const dir = path.join(rootDir, "council-production");
  const file = path.join(dir, fs.readdirSync(dir).find(f => f.startsWith("observation-history-")));
  fs.writeFileSync(file, "broken");
  const gaps = [];
  const account = createObservationAccounting(host.history, code => gaps.push(code));
  await account.flush();
  assert.ok(gaps.includes("attempt_state_not_durable"));
  assert.equal(fs.readFileSync(file, "utf8"), "broken");
});

test("historical summaries count unique critique replies, never code reviews", async () => {
  const account = createObservationAccounting(null, () => {});
  const completed = {role:"critic", state:"reply-ready", replyMessageId:"one"};
  account.connect({history: async () => [{childId:"member", councilAssignments:[
    completed, {...completed}, {...completed,role:"code-reviewer",replyMessageId:"two"}
  ]}]});
  await account.refresh({parentTaskId:"task"});
  const record = account.store.read({recordId:"task"}).record;
  assert.equal(record.consumedOrdinals.length, 1);
  assert.equal(record.unresolvedUse, 0);
});

test("newly settled assessments advance history and delayed reported cost replaces an estimate", async () => {
  let checkpoint, children = [];
  const account = createObservationAccounting({read: () => null, save: x => { checkpoint = structuredClone(x); }}, () => {});
  account.connect({history:async () => children});
  const request = {parentTaskId:"task",intentId:"first",intent:"first",targetMode:"read-only"};
  await account.refresh(request);
  const op = Promise.resolve({turnComplete: true, usageUsd:2, usageSource:"estimated"});
  account.start(request, op, {});
  await op;
  account.accountCost(request,{usageUsd:3,usageSource:"provider-reported"});
  account.accountCost(request,{usageUsd:5,usageSource:"estimated"});
  children = [{childId:"member", councilAssignments:[{role:"critic",state:"reply-ready",replyMessageId:"reply"}]}];
  await account.refresh({...request,intent:"next"});
  await account.flush();
  assert.equal(checkpoint.parts[0].records[0].consumedOrdinals.length,1);
  assert.equal(checkpoint.usage[0][1].usd,3);
});

test("a real isolated candidate supplies identity without overstating inspection", async t => {
  const dir = root(t);
  const git = (...args) => execFileSync("git", args, {cwd:dir, stdio:"ignore"});
  git("init", "-q");
  git("-c", "user.email=test@example.invalid", "-c", "user.name=Fixture",
    "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "fixture");
  const baseline = await captureBaseline(dir);
  fs.writeFileSync(path.join(dir,"result.txt"),"changed");
  const account = createObservationAccounting(null, () => {});
  account.connect({history:async () => []});
  const view = {parentTaskId:"task", childId:"worker"};
  const request = {...view, targetMode:"isolated-worktree", stagedBaseline:baseline, writeScope:{prefixes:["result.txt"]}};
  const op = Promise.resolve({turnComplete: true, usageUsd:1,usageSource:"estimated"});
  account.start(request,op,{root:dir,childId:view.childId});
  await op;
  const submission = await account.observed({ request });
  assert.equal(submission?.state, "observed");
  await account.flush();
  const facts = account.facts(view,await account.refresh(view));
  assert.equal(typeof facts.candidate?.id,"string");
  assert.equal(facts.inspection.coverage,"partial");
  fs.writeFileSync(path.join(dir, "result.txt"), "intervening edit");
  const updated = account.facts(view, await account.refresh(view));
  assert.equal(typeof updated.candidate.id, "string");
  assert.notEqual(updated.candidate.id, facts.candidate.id);
});

function observationHarness() {
  let latest;
  const history = { save(value) { latest = structuredClone(value); }, read: () => structuredClone(latest) };
  const gaps = [];
  const open = () => createObservationAccounting(history, code => gaps.push(code));
  const account = open();
  const recordId = "task";
  const { revisions } = account.store.read({ recordId });
  const reservation = account.store.reserve({ recordId, expected: revisions, event: { type: "reserve_attempt",
    attempt: { id: "attempt", intent: "dispatch", lineage: "worker", role: "workhorse", assignment: "edit" } } });
  assert.ok(reservation.ok);
  return { account, ref: reservation.ref, checkpoint: history.read, open, gaps };
}

test("contact marker survives a crash in the same tick before adapter completion", () => {
  const { account, ref, open, gaps } = observationHarness();
  assert.ok(account.store.mark(ref, { marker: true }));
  const restored = open();
  assert.equal(restored.store.attempt(ref).attempt.state, "uncertain");
  assert.ok(gaps.includes("attempt_recovery_uncertain"));
});

test("session snapshots remain one cumulative observation across retained turns and restart", async () => {
  const { account, open, checkpoint } = observationHarness();
  async function report(owner, n, total) {
    const request = { parentTaskId: "task", intentId: String(n) };
    const operation = Promise.resolve({ turnComplete: true });
    owner.start(request, operation, { childId: "same", sessionId: "same" });
    await operation;
    owner.accountCost(request, { usageUsd: total, usageSource: "estimated", usageScope: "session",
      usageObservedAt: new Date(n * 1000).toISOString() });
    await owner.flush();
  }
  await report(account, 1, 2);
  await report(open(), 2, 3);
  await report(open(), 3, 1);
  const saved = checkpoint();
  assert.equal(saved.sessionCosts.length, 1);
  assert.equal(saved.sessionCosts[0][1].usd, 3);
  assert.ok(saved.usage.every(([, row]) => row.usd === null));
});

test("a fulfilled Codex pre-write refusal has no cost or candidate and ambiguous failures stay uncertain", async () => {
  const { account, checkpoint, gaps } = observationHarness();
  const reason = "PROMPT_PRE_WRITE_REFUSED";
  const refusal = { turnComplete: false, sessionClosed: false, sessionRetained: true,
    terminalSummary: { outcome: "BLOCKED", completeness: "COMPLETE", reason, failure: { code: reason } } };
  for (const [i, result] of [refusal, { ...refusal, sessionRetained: false }, { ok: false }].entries()) {
    const request = { parentTaskId: "task", intentId: String(i), writeScope: { prefixes: [] } };
    const op = Promise.resolve({ ...result, usageUsd: 1, usageSource: "estimated" });
    account.start(request, op, { childId: "same" });
    await op;
  }
  await account.flush();
  assert.deepEqual(checkpoint().usage.map(([, row]) => row.status), ["not_dispatched", "uncertain", "uncertain"]);
  assert.ok(checkpoint().usage.every(([, row]) => row.usd === null && !row.submission));
  assert.ok(!gaps.includes("candidate_facts_unavailable"));
});

test("confirmed dispatch spend reconciles with the attempt in integral micro-USD", async () => {
  const { account, ref } = observationHarness();
  const request = { parentTaskId: ref.recordId, intentId: "dispatch" };
  const op = Promise.resolve({ turnComplete: true, usageUsd: 0.125, usageSource: "provider-reported" });
  account.start(request, op, { childId: "same" });
  await op;
  const { spend } = account.result({ parentTaskId: ref.recordId, attemptId: ref.attemptId }, {}, request);
  assert.equal(spend, 125000);
  assert.ok(account.store.event(ref, { type: "settle", contacted: true, spend }).ok);
  assert.equal(account.store.attempt(ref).attempt.cost.spend.amount, spend);
  await account.flush();
});

test("cumulative evidence supersedes additive rows without fabricating dispatch amounts or missing totals", async () => {
  const { account, checkpoint, gaps } = observationHarness();
  for (let n = 1; n <= 3; n++) {
    const request = { parentTaskId: "task", intentId: String(n) };
    const op = Promise.resolve({ turnComplete: true, ...(n < 3 ? { usageUsd: 1, usageSource: "provider-reported",
      usageObservedAt: new Date(n * 1000).toISOString() } : {}) });
    account.start(request, op, { childId: "child", sessionId: "retained" });
    await op;
    if (n >= 2) account.accountCost(request, { usageScope: "session", usageUsd: n,
      usageSource: "provider-reported", usageObservedAt: new Date(n * 1000).toISOString() });
  }
  await account.flush();
  const { usage, sessionCosts } = checkpoint();
  assert.ok(usage.every(([, entry]) => !entry.additive));
  assert.equal(usage[2][1].usd, null);
  assert.equal(sessionCosts[0][1].usd, 3);
  assert.ok(!gaps.includes("spend_ledger_not_tracked"));
});

test("only turns covered by a cumulative observation lose additive status", async () => {
  const { account, checkpoint, gaps } = observationHarness();
  for (const [index, scope, at] of [[1, "session", 1], [2, "turn", 2], [3, "turn", null]]) {
    const request = { parentTaskId: "task", intentId: String(index) };
    const op = Promise.resolve({ turnComplete: true, usageUsd: 1, usageScope: scope, usageSource: "provider-reported",
      usageObservedAt: at && new Date(at * 1000).toISOString() });
    account.start(request, op, { childId: "child", sessionId: "retained" });
    await op;
  }
  await account.flush();
  assert.deepEqual(checkpoint().usage.map(([, row]) => row.additive), [false, true, null]);
  assert.ok(gaps.includes("spend_ledger_not_tracked"));
});

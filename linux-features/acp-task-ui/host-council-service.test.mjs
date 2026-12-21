// Runs the real host service, child store, evaluator and attempt store. Only the agent is
// replaced, by an adapter that counts calls. This is not evidence about a live provider.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createChildTaskStore } from "./child-task-store-v2.mjs";
import { createRecord } from "./council-judgment.mjs";
import { createAcpChildTaskHost } from "./host-child-task-service.mjs";
import { createAttemptStore } from "./host-council-attempts.mjs";
import { isolatedActivation } from "./host-council-policy.mjs";
import { createCouncilRoutes, routeOf } from "./host-council-routes.mjs";

const modelOptions = [{ id: "test-model", label: "Test model", effortOptions: [{ id: "high", label: "High" }] }];
const agentConfig = { kind: "test-agent", modelId: "test-model", effortId: "high", runtimeRevision: "a".repeat(64),
  catalogRevision: createHash("sha256").update(JSON.stringify(modelOptions)).digest("hex") };
const established = { request: { outcome: "investigate", newAllocation: false, objective: "question" }, operation: { destination: null, performs: [] },
  evidence: [], disputes: [], repair: null, reliance: { candidate: false, evidence: [], proposal: null, premises: [] } };
const uncertain = { deliveries: [{ id: "earlier", state: "uncertain" }] };

async function until(check) {
  for (let tries = 0; tries < 500; tries += 1) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail("the expected state was not reached");
}

async function world(t, { mode = "enforce", limit = 9, connected = true, adapter = {}, evaluate } = {}) {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "council-service-"));
  const calls = { create: 0, resume: 0, load: 0, prompt: 0, steer: 0 }, seen = [], observations = [], told = { facts: () => ({}) };
  const attempts = createAttemptStore({ records: [createRecord({ id: "parent", newDecision: true }).record],
    ledgers: [{ id: "calls", unit: "calls", limit, actual: 0, reserved: 0, uncertain: 0, revision: 0 }] });
  const councilRoutes = createCouncilRoutes({ activation: mode === "off" ? null : isolatedActivation({ mode }), store: attempts, evaluate,
    lookup: () => ({ ok: true, trusted: true, overlay: null, acceptance: { known: true, accepted: false } }),
    onObservation: item => observations.push(item),
    hooks: { lifecycle: () => ({ ledgerIds: ["calls"] }), facts: view => { seen.push(view.route); return { ...established, ...told.facts(view) }; } } });
  const host = createAcpChildTaskHost({ rootDir, storeFactory: createChildTaskStore, ...(connected ? { councilRoutes } : {}) });
  t.after(async () => { await host.shutdown(); await fs.rm(rootDir, { recursive: true, force: true }); });
  const session = (childId, sessionId = `session-${childId}`) => ({ sessionId, connectionId: `connection-${childId}`, jobId: `job-${childId}`, provider: "test-agent", model: "test-model" });
  const hooks = { onCreate() {}, onPrompt() {}, beforePrompt() {} };
  host.registerAgentAdapter({ kind: "test-agent", label: "Test agent", resumeNeedsSessionHome: false,
    readOnlyRole: { roleId: "readonly" }, worktreeRole: { roleId: "worktree" },
    readinessCheck: async () => ({ eligible: true, status: "ready", expectedVersion: "1", installedVersion: "1", expectedCliVersion: "1", installedCliVersion: "1",
      runtimeIdentityVerified: true, confinementVerified: true, runtimeRevision: agentConfig.runtimeRevision, modelOptions,
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => ({ target: rootDir }),
    createSession: async ({ childId }) => { calls.create += 1; await hooks.onCreate(); return session(childId); },
    resumeSession: async ({ childId, sessionId }) => { calls.resume += 1; return { ...session(childId, sessionId), resumed: true, resumedFromSessionId: sessionId }; },
    loadSession: async ({ childId, sessionId }) => { calls.load += 1; return { ...session(childId, sessionId), loaded: true }; },
    sendMessage: async ({ text, assertPromptRouteNotPaused }) => {
      hooks.beforePrompt(text);
      await assertPromptRouteNotPaused();
      calls.prompt += 1;
      await hooks.onPrompt(text);
      return { turnComplete: true, sessionClosed: false, cleanupComplete: true, nextJobId: `next-${calls.prompt}`,
        messages: [{ messageId: `reply-${calls.prompt}`, actor: "agent", text: "answer" }] };
    },
    cancel: async ({ jobId }) => ({ cancelled: true, reconciled: true, jobId, descendants: [] }),
    shutdown: async () => ({ confirmedEmpty: true }),
    ...(typeof adapter === "function" ? adapter(calls) : adapter) });

  const ownerSend = async extra => {
    const request = { conversationId: "parent", agentKind: "test-agent", targetMode: "read-only", acknowledgedDirectBranch: false, agentConfig, message: "Do the work", ...extra };
    const granted = await host.commitOwnerDirectSend(request);
    assert.equal(granted.ok, true);
    return host.send({ ...request, ownerDirectToken: granted.json.ownerDirectToken });
  };
  const activate = async turnId => {
    const selection = { conversationId: "parent", agentKinds: ["test-agent"], agentConfigs: [agentConfig] };
    const prepared = await host.prepareGrant(selection);
    assert.equal(prepared.ok, true);
    assert.equal((await host.grantCommit({ ...selection, threadId: "parent", turnId, intentId: prepared.json.intentId })).ok, true);
  };
  const codexSend = (turnId, callId, childId, message) => host.codexSend({ conversationId: "parent", sourceThreadId: "parent", sourceTurnId: turnId, sourceHostId: "local",
    sourceCallId: callId, childId, agentKind: "test-agent", modelId: "test-model", effortId: "high", targetMode: "read-only", message });
  async function seedClosed() {
    const store = createChildTaskStore({ rootDir });
    const { childId } = await store.create({ parentTaskId: "parent", agentKind: "test-agent", targetMode: "read-only", target: rootDir, modelId: "test-model", effortId: "high",
      catalogRevision: agentConfig.catalogRevision, runtimeRevision: agentConfig.runtimeRevision, actor: "user", text: "Investigate" });
    await store.setBinding({ childId, sessionId: `session-${childId}`, connectionId: `connection-${childId}`, provider: "test-agent", model: "test-model" });
    await store.setStatus({ childId, status: "failed" });
    return childId;
  }
  return { host, rootDir, calls, seen, observations, told, hooks, ownerSend, activate, codexSend, seedClosed, attempts,
    usage: () => { const { actual, reserved, uncertain: open } = attempts.read({ recordId: "parent", ledgerIds: ["calls"] }).ledgers[0]; return [actual, reserved, open]; },
    settled: () => attempts.snapshot().records[0].attempts.map(item => item.state) };
}

test("a lawful owner launch reaches the agent once and is charged once", async t => {
  const w = await world(t), result = await w.ownerSend();
  assert.equal(result.ok, true);
  assert.deepEqual([w.calls.create, w.calls.prompt, w.usage(), w.settled()], [1, 1, [1, 0, 0], ["settled"]]);
  assert.ok(w.seen.every(route => route === "EP03"));
});

test("a known refusal or hold creates no session and reserves nothing", async t => {
  for (const [facts, code, primary] of [
    [uncertain, "council_admission_held", "G04.a:uncertain"],
    [{ effects: [{ kind: "external", name: "publish", target: "site", exposes: false }] }, "council_admission_refused", "G01.a:missing"],
  ]) {
    const w = await world(t);
    w.told.facts = () => facts;
    const result = await w.ownerSend();
    assert.deepEqual([result.ok, result.code, result.delivery, result.council.primaryCode], [false, code, "not-dispatched", primary]);
    assert.deepEqual([w.calls.create, w.calls.prompt, w.usage(), w.settled()], [0, 0, [0, 0, 0], []]);
  }
  const full = await world(t, { limit: 0 }), refused = await full.ownerSend();
  assert.deepEqual([refused.code, full.calls.create], ["council_admission_refused", 0]);
});

test("a change after session contact stops the prompt and keeps the charge", async t => {
  for (const point of ["onCreate", "beforePrompt"]) {
    const w = await world(t);
    let changed = false;
    w.told.facts = () => ({ relied: changed ? "second" : "first" });
    w.hooks[point] = () => { changed = true; };
    const result = await w.ownerSend();
    assert.deepEqual([result.ok, result.council.contact, result.council.prompt], [false, "confirmed", "not-dispatched"]);
    assert.deepEqual([w.calls.create, w.calls.prompt, w.usage()], [1, 0, [1, 0, 0]]);
  }
});

test("a granted follow-up is admitted under its own route, and a held one is not sent", async t => {
  const w = await world(t), started = await w.ownerSend();
  await w.activate("turn-1");
  const childId = started.json.childId;
  assert.equal((await w.codexSend("turn-1", "call-1", childId, "Continue")).ok, true);
  assert.deepEqual([w.calls.create, w.calls.prompt, w.usage(), w.seen.includes("EP06")], [1, 2, [2, 0, 0], true]);
  w.told.facts = () => uncertain;
  assert.equal((await w.codexSend("turn-1", "call-2", childId, "Continue again")).ok, false);
  assert.deepEqual([w.calls.prompt, w.usage()], [2, [2, 0, 0]]);
});

test("a queued follow-up is evaluated again when it is claimed", async t => {
  const w = await world(t), started = await w.ownerSend(), childId = started.json.childId, gate = Promise.withResolvers(), entered = Promise.withResolvers();
  await w.activate("turn-1");
  w.hooks.onPrompt = text => { if (text.includes("First")) { entered.resolve(); return gate.promise; } return undefined; };
  const first = w.codexSend("turn-1", "call-1", childId, "First");
  await entered.promise;
  const second = w.codexSend("turn-1", "call-2", childId, "Second");
  try {
    await until(async () => (await fs.readdir(path.join(w.rootDir, "follow-up-queues", childId)).catch(() => [])).some(name => name.endsWith(".json")));
    assert.equal(w.seen.includes("EP07"), false);
    w.told.facts = view => view.route === "EP07" ? uncertain : {};
  } finally { gate.resolve(); }
  await Promise.all([first, second]);
  await until(() => w.seen.includes("EP07"));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual([w.calls.prompt, w.usage()], [2, [2, 0, 0]]);
});

test("a load after a refused resume is a second attempt and needs proof about the first", async t => {
  for (const [message, loads, usage] of [["capability is not effective: session.resume", 1, [1, 0, 0]], ["resume is unavailable", 0, [0, 0, 1]]]) {
    const w = await world(t, { adapter: calls => ({ resumeSession: async () => {
      calls.resume += 1;
      throw Object.assign(new Error(message), { code: "CAPABILITY_DENIED" });
    } }) });
    const result = await w.ownerSend({ resumeChildId: await w.seedClosed(), message: "Resume" });
    assert.deepEqual([result.ok, w.calls.resume, w.calls.load, w.calls.prompt, w.usage()], [loads === 1, 1, loads, loads, usage]);
  }
});

test("a steer is its own attempt, and a held steer leaves the running turn alone", async t => {
  const gate = Promise.withResolvers(), entered = Promise.withResolvers();
  const w = await world(t, { adapter: calls => ({ turnControls: () => ({ steer: true, interrupt: true }), cancelTurn: async () => ({ sent: false }),
    steerMessage: async request => { await request.assertPromptRouteNotPaused(); calls.steer += 1; return { steered: true }; } }) });
  const resumed = await w.ownerSend({ resumeChildId: await w.seedClosed(), message: "Setup" });
  assert.equal(resumed.ok, true);
  const scope = { conversationId: "parent", childId: resumed.json.childId };
  w.hooks.onPrompt = () => { entered.resolve(); return gate.promise; };
  const turn = w.host.sendGrantedFollowUp({ ...scope, message: "Work", idempotencyKey: "work" });
  try {
    await entered.promise;
    const { messageId } = (await w.host.read(scope)).json.child.turnControls;
    const steer = key => w.host.sendGrantedFollowUp({ ...scope, message: "Adjust", idempotencyKey: key, steerTurnMessageId: messageId });
    assert.equal((await steer("steer-1")).json?.steered, true);
    assert.deepEqual([w.calls.steer, w.usage(), w.seen.includes("STEER")], [1, [2, 1, 0], true]);
    w.told.facts = view => view.route === "STEER" ? uncertain : {};
    assert.equal((await steer("steer-2")).delivery, "not-dispatched");
    assert.deepEqual([w.calls.steer, w.usage()], [1, [2, 1, 0]]);
  } finally { gate.resolve(); }
  assert.equal((await turn).ok, true);
  assert.deepEqual(w.usage(), [3, 0, 0]);
});

test("a stopped steer explains itself, and only proof from before the write returns its charge", async t => {
  const gate = Promise.withResolvers(), entered = Promise.withResolvers();
  let answer = {}, beforeCheck = () => {};
  const w = await world(t, { adapter: calls => ({ turnControls: () => ({ steer: true, interrupt: true }), cancelTurn: async () => ({ sent: false }),
    steerMessage: async request => { calls.steer += 1; beforeCheck(); await request.assertPromptRouteNotPaused(); return answer; } }) });
  const resumed = await w.ownerSend({ resumeChildId: await w.seedClosed(), message: "Setup" });
  assert.equal(resumed.ok, true);
  const scope = { conversationId: "parent", childId: resumed.json.childId };
  w.hooks.onPrompt = () => { entered.resolve(); return gate.promise; };
  const turn = w.host.sendGrantedFollowUp({ ...scope, message: "Work", idempotencyKey: "work" });
  try {
    await entered.promise;
    const { messageId } = (await w.host.read(scope)).json.child.turnControls;
    const steer = key => w.host.sendGrantedFollowUp({ ...scope, message: "Adjust", idempotencyKey: key, steerTurnMessageId: messageId });
    const refusedBy = async key => {
      const result = await steer(key);
      assert.deepEqual([result.ok, result.code, result.delivery], [false, "council_admission_held", "not-dispatched"]);
      assert.deepEqual([result.council.route, result.council.contact, result.council.prompt], ["STEER", "none", "not-dispatched"]);
      assert.ok(result.council.codes.includes("G04.a:uncertain"));
      assert.deepEqual(w.usage(), [1, 1, 0]);
    };
    // Held at the last check before the adapter call.
    w.told.facts = view => view.route === "STEER" && view.attemptId ? uncertain : {};
    await refusedBy("before-call");
    assert.equal(w.calls.steer, 0);
    // Held at the last check before the write.
    w.told.facts = () => ({});
    beforeCheck = () => { w.told.facts = view => view.route === "STEER" ? uncertain : {}; };
    await refusedBy("before-write");
    assert.equal(w.calls.steer, 1);

    w.told.facts = () => ({});
    beforeCheck = () => {};
    answer = { notDispatched: true, provenNoContact: true };
    assert.equal((await steer("proven")).code, "follow_up_steering_failed");
    assert.deepEqual([w.calls.steer, w.usage()], [2, [1, 1, 0]]);
    answer = { notDispatched: true };
    const unproven = await steer("unproven");
    assert.deepEqual([unproven.ok, unproven.code, unproven.delivery, unproven.council], [false, "follow_up_steering_failed", "not-dispatched", undefined]);
    assert.deepEqual([w.calls.steer, w.usage()], [3, [1, 1, 1]]);
    const after = await steer("after");
    assert.deepEqual([after.code, after.council.primaryCode], ["council_admission_held", "G04.a:uncertain"]);
    assert.equal(w.calls.steer, 3);
  } finally { gate.resolve(); }
  assert.equal((await turn).ok, true);
  assert.deepEqual(w.usage(), [2, 0, 1]);

  // The hold outlasts the turn, covers this child only, and ends with evidence about that steer.
  const next = key => w.host.sendGrantedFollowUp({ ...scope, message: "Continue", idempotencyKey: key });
  const held = await next("held");
  assert.deepEqual([held.code, held.council.primaryCode], ["council_admission_held", "G04.a:uncertain"]);
  assert.equal((await w.ownerSend()).ok, true);
  assert.deepEqual(w.usage(), [3, 0, 1]);
  const open = w.attempts.snapshot().records[0].attempts.find(item => item.state === "uncertain");
  w.attempts.event({ recordId: "parent", attemptId: open.id }, { type: "settle", contacted: false, evidenceRef: "receipt" });
  assert.equal((await next("released")).ok, true);
  assert.deepEqual(w.usage(), [4, 0, 0]);
});

test("off never calls the evaluator, and observe reports without changing the send", async t => {
  let evaluated = 0;
  const failing = () => { evaluated += 1; throw new Error("unavailable"); };
  for (const options of [{ connected: false }, { mode: "off" }]) {
    const w = await world(t, { ...options, evaluate: failing });
    assert.equal((await w.ownerSend()).ok, true);
    assert.deepEqual([w.calls.prompt, evaluated, w.seen.length, w.usage()], [1, 0, 0, [0, 0, 0]]);
  }
  const observed = await world(t, { mode: "observe" });
  observed.told.facts = () => uncertain;
  assert.equal((await observed.ownerSend()).ok, true);
  assert.deepEqual([observed.calls.prompt, observed.observations[0].would], [1, "hold"]);
  const broken = await world(t, { mode: "observe", evaluate: failing });
  broken.told.facts = () => { throw new Error("unavailable"); };
  assert.deepEqual([(await broken.ownerSend()).ok, broken.observations[0].failed], [true, true]);
  const closed = await world(t, { evaluate: failing });
  assert.deepEqual([(await closed.ownerSend()).code, closed.calls.create], ["council_admission_held", 0]);
});

test("actions without a mechanism are labelled unsupported", async t => {
  const w = await world(t), { status, transition, redeemDecision } = w.host.councilControls;
  assert.ok(status().unsupported.includes("expose") && status().unmediated.includes("agent_file_writes"));
  for (const action of [transition, redeemDecision]) assert.equal((await action({})).code, "council_boundary_unsupported");
  assert.equal((await world(t, { connected: false })).host.councilControls, undefined);
});

test("routes are told apart, and nested work keeps its own label", () => {
  for (const [request, route] of [[{ actor: "codex" }, "EP02"], [{ actor: "codex", councilAssignment: { role: "planner" } }, "EP01"], [{ actor: "user" }, "EP03"],
    [{ actor: "codex", autopilotCapability: {} }, "EP04"], [{ actor: "codex", nativeOrigin: {} }, "EP05"], [{ resumeChildId: "c" }, "EP06"],
    [{ childId: "c", fromFollowUpQueue: true }, "EP07"], [{ childId: "c", automaticResumeGuard() {} }, "EP08"], [{ childId: "c", fromFollowUpQueue: true, autoCompact: true }, "EP09"],
    [{ childId: "c", automaticResumeGuard() {}, workspaceRepairContact() {} }, "EP10"], [{ reopenChildId: "c" }, "EP11"], [{ childId: "c", steerTurnMessageId: "m" }, "STEER"]])
    assert.equal(routeOf(request), route);
});

test("production wires only the observe-only Council routes, and the files are registered", async () => {
  const read = name => fs.readFile(new URL(name, import.meta.url), "utf8");
  const runtime = await read("./host-runtime.mjs");
  assert.match(runtime, /from '\.\/host-council-production\.mjs';/u);
  assert.match(runtime, /createProductionCouncilRoutes\(/u);
  // Never the admission routes themselves, a test activation or an enforcing mode.
  assert.doesNotMatch(runtime, /host-council-routes|createCouncilRoutes|isolatedActivation|mode:\s*["']enforce["']/u);
  assert.doesNotMatch(await read("./host-child-task-service.mjs"), /from "\.\/(?:host-council-(?:routes|admission|attempts|policy)|council-[a-z]+)\.mjs"/u);
  const files = ["contract.v1.json", ...["adapters", "demand", "judgment", "obligations"].map(name => `council-${name}.mjs`),
    ...["admission", "attempts", "policy", "routes", "production", "production-routes", "observation", "capture", "rollout"]
      .map(name => `host-council-${name}.mjs`)];
  const manifest = JSON.parse(await read("./feature.json"));
  for (const name of files) assert.ok(manifest.resources.some(row => row.source === name && row.target.endsWith(`/acp-task-ui/${name}`)), name);
  for (const runtime of ["./host-codex-runtime.mjs", "./host-deepseek-runtime.mjs"]) {
    const source = await read(runtime);
    for (const name of files) assert.ok(source.includes(`"${name}"`), name);
  }
});

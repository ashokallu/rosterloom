// Production Council wiring: it only observes, and it records what actually happened.
// Assertions compare event tags, never requests or records.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { createChildTaskStore } from "./child-task-store-v2.mjs";
import { createAcpChildTaskHost } from "./host-child-task-service.mjs";
import { isolatedActivation } from "./host-council-policy.mjs";
import { createProductionCouncilRoutes, createSeededAttemptStore, PRODUCTION_BOUNDS, PRODUCTION_GAPS } from "./host-council-production-routes.mjs";

const modelOptions = [{ id: "test-model", label: "Test model", effortOptions: [{ id: "high", label: "High" }] }];
const agentConfig = { kind: "test-agent", modelId: "test-model", effortId: "high", runtimeRevision: "a".repeat(64),
  catalogRevision: createHash("sha256").update(JSON.stringify(modelOptions)).digest("hex") };

// Stands in for createProductionCouncil. The activation is a test one; the shape is the shared contract.
function fakeCouncil(overrides = {}) {
  const events = [], observations = [], flushes = [];
  const council = {
    activation: isolatedActivation({ mode: "observe" }),
    lookup: () => ({ ok: true, trusted: true, overlay: null, acceptance: { known: true, accepted: false } }),
    policyProvider: null,
    onObservation: item => observations.push(item),
    recordEvent: event => events.push(event),
    flush: async () => { flushes.push(true); },
    ...overrides,
  };
  const tags = () => events.map(event => `${event.stage}:${event.outcome}`);
  return { council, events, observations, flushes, tags };
}

async function until(check) {
  for (let tries = 0; tries < 500; tries += 1) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail("the expected state was not reached");
}

const turnAnswer = calls => ({ turnComplete: true, sessionClosed: false, cleanupComplete: true, nextJobId: `next-${calls}`,
  messages: [{ messageId: `reply-${calls}`, actor: "agent", text: "answer" }] });

async function hostWorld(t, { council, answer = turnAnswer } = {}) {
  const rootDir = await fs.mkdtemp(path.join(tmpdir(), "council-production-"));
  const calls = { create: 0, prompt: 0 };
  const councilRoutes = createProductionCouncilRoutes(council);
  const host = createAcpChildTaskHost({ rootDir, storeFactory: createChildTaskStore, councilRoutes });
  assert.equal(Object.hasOwn(host, "councilControls"), false);
  t.after(async () => { await host.shutdown(); await fs.rm(rootDir, { recursive: true, force: true }); });
  const session = childId => ({ sessionId: `session-${childId}`, connectionId: `connection-${childId}`, jobId: `job-${childId}`,
    provider: "test-agent", model: "test-model" });
  host.registerAgentAdapter({ kind: "test-agent", label: "Test agent", resumeNeedsSessionHome: false,
    readOnlyRole: { roleId: "readonly" }, worktreeRole: { roleId: "worktree" },
    readinessCheck: async () => ({ eligible: true, status: "ready", expectedVersion: "1", installedVersion: "1",
      expectedCliVersion: "1", installedCliVersion: "1", runtimeIdentityVerified: true, confinementVerified: true,
      runtimeRevision: agentConfig.runtimeRevision, modelOptions,
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => ({ target: rootDir }),
    createSession: async ({ childId }) => { calls.create += 1; return session(childId); },
    resumeSession: async ({ childId, sessionId }) => ({ ...session(childId), sessionId, resumed: true, resumedFromSessionId: sessionId }),
    loadSession: async ({ childId, sessionId }) => ({ ...session(childId), sessionId, loaded: true }),
    sendMessage: async ({ assertPromptRouteNotPaused }) => {
      await assertPromptRouteNotPaused();
      calls.prompt += 1;
      return answer(calls.prompt);
    },
    cancel: async ({ jobId }) => ({ cancelled: true, reconciled: true, jobId, descendants: [] }),
    shutdown: async () => ({ confirmedEmpty: true }) });
  const ownerSend = async () => {
    const request = { conversationId: "parent", agentKind: "test-agent", targetMode: "read-only",
      acknowledgedDirectBranch: false, agentConfig, message: "Do the work" };
    const granted = await host.commitOwnerDirectSend(request);
    assert.equal(granted.ok, true);
    return host.send({ ...request, ownerDirectToken: granted.json.ownerDirectToken });
  };
  return { host, calls, ownerSend };
}

test("the routes stay wired whatever the mode is, so a first enablement needs no restart", () => {
  assert.equal(createProductionCouncilRoutes(null), null);
  const off = createProductionCouncilRoutes(fakeCouncil({ activation: null }).council);
  assert.ok(off);
  assert.equal(off.observeOnly, true);
  const enforcing = createProductionCouncilRoutes(fakeCouncil({ activation: isolatedActivation({ mode: "enforce" }) }).council);
  assert.ok(enforcing);
  assert.equal(enforcing.observeOnly, false);
});

test("a new task record has unknown earlier history", () => {
  const store = createSeededAttemptStore();
  const { record } = store.read({ recordId: "task" });
  assert.equal(record.unresolvedUse, null);
  assert.equal(store.read({ recordId: "task" }).record.revision, record.revision);
});

test("no step refuses, throws or changes a result when every Council input fails", async () => {
  const fail = () => { throw new Error("fault"); };
  const { council } = fakeCouncil({ lookup: fail, policyProvider: fail, onObservation: async () => fail(),
    recordEvent: async () => fail(), flush: fail });
  const routes = createProductionCouncilRoutes(council);
  routes.connect({ state: fail, authority: fail, child: async () => fail(), retryQueue: fail });
  const request = { actor: "codex", parentTaskId: "task", childId: null, resumeChildId: null, message: "work" };
  for (const step of ["admit", "claim", "check", "prepareWorkspace", "prepareContact", "preparePrompt", "submitted"])
    assert.equal(await routes[step](request), null, step);
  for (const step of ["framed", "assertWorkspace", "assertContact", "sessionOpened", "previewPrompt", "assertPrompt",
    "steerDelivered", "nestedCompaction"]) assert.equal(routes[step](request), null, step);
  assert.equal(routes.fallback(request, new Error("resume")), null);
  assert.equal(routes.promptStarted(request, Promise.reject(new Error("lost"))), null);
  const result = Object.freeze({ ok: false, delivery: "uncertain", code: "failed" });
  assert.equal(routes.finish(request, result), null);
  // A frozen request cannot carry state. The host must still be unaffected.
  assert.equal(await routes.admit(Object.freeze({ ...request })), null);
  assert.equal(routes.assertContact(Object.freeze({ actor: "codex" })), null);
  await routes.flush();
});

test("a frozen request is recorded and the event layer writes nothing onto a request", async () => {
  const { council, tags } = fakeCouncil();
  const routes = createProductionCouncilRoutes(council);
  const frozen = Object.freeze({ actor: "codex", parentTaskId: "task" });
  routes.assertContact(frozen);
  routes.finish(frozen, { ok: true });
  assert.deepEqual(tags(), ["contact:attempted", "dispatch:returned"]);
  const plain = { actor: "codex", parentTaskId: "task" };
  routes.sessionOpened(plain);
  assert.equal(Object.getOwnPropertySymbols(plain).length, 0);
});

test("a provider turn is recorded by how it ended", async () => {
  const { council, events, tags } = fakeCouncil();
  const routes = createProductionCouncilRoutes(council);
  const ends = [
    [async () => ({ turnComplete: true }), "prompt:completed"],
    [async () => ({ turnComplete: false, cancelled: true }), "prompt:cancelled"],
    [async () => ({ turnComplete: true, terminalSummary: { outcome: "FAILED" } }), "prompt:failed"],
    [async () => ({ turnComplete: false }), "prompt:incomplete"],
    [async () => { throw new Error("transport"); }, "prompt:uncertain"],
    [async () => { throw Object.assign(new Error("refused"), { notDispatched: true }); }, "prompt:not_dispatched"],
  ];
  for (const [operation, expected] of ends) {
    const before = events.length;
    routes.promptStarted({ actor: "codex", parentTaskId: "task" }, operation());
    await until(() => events.length > before);
    assert.equal(tags().at(-1), expected);
  }
});

test("a claimed queue item still records its own admission", async () => {
  const { council, tags } = fakeCouncil();
  const routes = createProductionCouncilRoutes(council);
  const request = { actor: "codex", parentTaskId: "task", childId: "child", fromFollowUpQueue: true, message: "work" };
  await routes.claim(request);
  await routes.admit(request);
  await routes.admit(request);
  assert.deepEqual(tags().map(tag => tag.split(":")[0]), ["queue_claim", "admission"]);
});

test("an admission step that faults inside the routes is recorded as failed, not observed", async () => {
  const { council, events } = fakeCouncil();
  const routes = createProductionCouncilRoutes(council);
  // No host is connected, so reading the child fails inside the routes.
  assert.equal(await routes.admit({ actor: "codex", parentTaskId: "task", childId: "child", message: "work" }), null);
  assert.deepEqual(events.map(event => [event.stage, event.outcome, event.reason]), [["admission", "failed", "observation_failed"]]);
});

test("flush is bounded and reports a turn that never ended as uncertain", async () => {
  const { council, events } = fakeCouncil({ flush: () => new Promise(() => {}) });
  const routes = createProductionCouncilRoutes(council, { flushDeadlineMs: 20 });
  routes.promptStarted({ actor: "codex", parentTaskId: "task" }, new Promise(() => {}));
  await routes.flush();
  assert.deepEqual(events.map(event => [event.stage, event.outcome, event.reason]), [["prompt", "uncertain", "unsettled_at_flush"]]);
});

test("a turn that ends after flush reported it is not recorded again", async () => {
  const { council, tags } = fakeCouncil();
  const routes = createProductionCouncilRoutes(council);
  let end;
  const operation = new Promise(resolve => { end = resolve; });
  routes.promptStarted({ actor: "codex", parentTaskId: "task" }, operation);
  await routes.flush();
  end({ turnComplete: true });
  await operation;
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(tags(), ["prompt:uncertain"]);
});

test("each child keeps one opaque reference, without an extra host read", async () => {
  const { council, events } = fakeCouncil();
  const routes = createProductionCouncilRoutes(council);
  const send = childId => ({ actor: "codex", parentTaskId: "task", childId, message: "work" });
  for (const request of [send("one"), send("one"), send("two")]) routes.assertContact(request);
  // A new task has no id in its request until the host reserves one.
  routes.assertContact({ actor: "codex", parentTaskId: "task", childId: null, reservedChildId: "one" });
  const [first, again, other, reserved] = events.map(event => event.child);
  assert.ok(first === again && first === reserved);
  assert.ok(first !== other);
  assert.deepEqual([Object.keys(first), Object.isFrozen(first)], [[], true]);
});

test("the attempt store stays bounded and never copies other tasks to open one", () => {
  const store = createSeededAttemptStore({ tasks: 4, attempts: 2 });
  for (let index = 0; index < 50; index += 1) store.read({ recordId: `task-${index}` });
  assert.equal(store.size().tasks, 4);
  assert.equal(store.snapshot().records.length, 4);
  assert.ok(PRODUCTION_BOUNDS.tasks > 0 && PRODUCTION_BOUNDS.attempts > 0 && PRODUCTION_BOUNDS.children > 0);
});

test("a task full of unfinished attempts still cannot grow past twice its bound", () => {
  const store = createSeededAttemptStore({ tasks: 2, attempts: 2 });
  let largest = 0;
  for (let index = 0; index < 20; index += 1) {
    const { revisions } = store.read({ recordId: "task" });
    const attempt = { id: `attempt-${index}`, intent: `attempt-${index}`, assignment: `intent-${index}`, lineage: "child", role: "neutral" };
    const reserved = store.reserve({ recordId: "task", event: { type: "reserve_attempt", attempt }, expected: revisions });
    assert.equal(reserved.ok, true);
    assert.equal(store.stateOf(attempt.id), "reserved");
    largest = Math.max(largest, store.size().attempts);
  }
  assert.ok(largest <= 4);
});

// Runs against the real factory, so it needs both halves of the change.
test("the real factory persists host and branch routes and one reference per child", async t => {
  const { createProductionCouncil } = await import("./host-council-production.mjs");
  const rootDir = await fs.mkdtemp(path.join(tmpdir(), "council-factory-"));
  t.after(() => fs.rm(rootDir, { recursive: true, force: true }));
  const directory = path.join(rootDir, "council-production");
  await fs.mkdir(directory, { mode: 0o700 });
  await fs.writeFile(path.join(directory, "config.json"), JSON.stringify({ version: 1, mode: "observe" }), { mode: 0o600 });
  const routes = createProductionCouncilRoutes(createProductionCouncil({ rootDir }));
  assert.ok(routes);
  const absent = () => null;
  routes.connect({ state: absent, authority: absent, child: async () => null, retryQueue: absent });
  const childId = "child-under-test";
  routes.note({ childId }, "branch", { route: "branch", outcome: "attempted" });
  const request = { actor: "codex", parentTaskId: "task", childId, fromFollowUpQueue: true, message: "work" };
  await routes.claim(request);
  await routes.admit(request);
  await routes.flush();

  const evidence = path.join(directory, "evidence");
  const names = (await fs.readdir(evidence)).filter(name => name.endsWith(".jsonl"));
  const text = (await Promise.all(names.map(name => fs.readFile(path.join(evidence, name), "utf8")))).join("");
  const rows = text.split("\n").filter(Boolean).map(line => JSON.parse(line)).filter(row => row.kind === "event");
  const routeNames = new Set(rows.map(row => row.route));
  assert.ok(routeNames.has("host") && routeNames.has("branch"));
  const references = rows.filter(row => ["branch", "queue_claim", "admission"].includes(row.stage)).map(row => row.childRef);
  assert.equal(references.length, 3);
  assert.equal(new Set(references).size, 1);
  assert.ok(Number.isSafeInteger(references[0]));
  assert.ok(!text.includes(childId), "no child id on disk");
});

test("the host records a new task and a follow-up at their real boundaries", async t => {
  const { council, events, observations, flushes, tags } = fakeCouncil();
  const { host, calls, ownerSend } = await hostWorld(t, { council });
  assert.deepEqual(events.filter(event => event.route === "host" && event.stage === "gap").map(event => event.reason)
    .slice(0, PRODUCTION_GAPS.length), [...PRODUCTION_GAPS]);

  const first = await ownerSend();
  assert.equal(first.ok, true);
  await until(() => tags().includes("prompt:completed"));
  for (const tag of ["admission:observed", "contact:attempted", "session:confirmed", "prompt:attempted"])
    assert.ok(tags().includes(tag), tag);
  assert.equal(tags().filter(tag => tag === "admission:observed").length, 1, "one admission per send");
  assert.ok(observations.length > 0);

  const before = events.length;
  const selection = { conversationId: "parent", agentKinds: ["test-agent"], agentConfigs: [agentConfig] };
  const prepared = await host.prepareGrant(selection);
  assert.equal(prepared.ok, true);
  assert.equal((await host.grantCommit({ ...selection, threadId: "parent", turnId: "turn", intentId: prepared.json.intentId })).ok, true);
  const second = await host.codexSend({ conversationId: "parent", sourceThreadId: "parent", sourceTurnId: "turn",
    sourceHostId: "local", sourceCallId: "call", childId: first.json.childId, agentKind: "test-agent", modelId: "test-model",
    effortId: "high", targetMode: "read-only", message: "Continue" });
  assert.equal(second.ok, true);
  await until(() => calls.prompt === 2 && events.slice(before).some(event => event.stage === "prompt" && event.outcome === "completed"));
  assert.ok(events.slice(before).some(event => event.stage === "admission" && event.child !== null));

  await host.shutdown();
  assert.ok(flushes.length >= 1);
});

test("a rejected provider turn is recorded as uncertain by the host path", async t => {
  const { council, tags } = fakeCouncil();
  const { ownerSend } = await hostWorld(t, { council, answer: () => { throw new Error("transport lost"); } });
  await ownerSend();
  await until(() => tags().includes("prompt:uncertain"));
  assert.ok(!tags().includes("prompt:completed"));
});

test("a failing evidence writer does not change the host's answer", async t => {
  const fail = () => { throw new Error("fault"); };
  const { council } = fakeCouncil({ recordEvent: fail, lookup: fail, onObservation: fail });
  const { calls, ownerSend } = await hostWorld(t, { council });
  assert.equal((await ownerSend()).ok, true);
  await until(() => calls.prompt === 1);
  assert.equal(calls.create, 1);
});

test("the production router builds the routes from the factory and both runtimes stage the modules", async () => {
  const read = name => fs.readFile(new URL(name, import.meta.url), "utf8");
  const runtime = await read("./host-runtime.mjs");
  assert.ok(runtime.includes("import { createProductionCouncil } from './host-council-production.mjs';"));
  assert.ok(/createHost\(\{[^\n]*\n\s*councilRoutes,/u.test(runtime));
  const files = ["host-council-production.mjs", "host-council-production-routes.mjs"];
  const manifest = JSON.parse(await read("./feature.json"));
  for (const name of files) assert.ok(manifest.resources.some(row => row.source === name), name);
  for (const source of [await read("./host-codex-runtime.mjs"), await read("./host-deepseek-runtime.mjs")])
    for (const name of files) assert.ok(source.includes(`"${name}"`), name);
});

test("production host records contact before dispatch and applies the confirmed spend to the same attempt", async t => {
  let latest, markerAtPrompt;
  const history = { read: () => null, save(value) { latest = structuredClone(value); } };
  const { council } = fakeCouncil({ history });
  const { ownerSend } = await hostWorld(t, { council, answer(calls) {
    markerAtPrompt = latest?.parts.flatMap(part => part.meta).some(([, meta]) => meta.marker && meta.promptReleased);
    return { ...turnAnswer(calls), usageUsd: 0.25, usageSource: "provider-reported",
      usageObservedAt: new Date().toISOString(), usageScope: "turn" };
  } });
  const result = await ownerSend();
  assert.equal(result.ok, true);
  await until(() => latest?.usage.some(([, row]) => row.status === "confirmed"));
  assert.equal(markerAtPrompt, true);
  const [attempt] = latest.parts.flatMap(part => part.records).flatMap(record => record.attempts);
  assert.equal(attempt.cost.spend.status, "actual");
  assert.equal(attempt.cost.spend.amount, 250000);
  assert.equal(typeof latest.usage[0][1].attempt, "string");
});

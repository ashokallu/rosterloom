// What the production routes and the real host tell the Phase 6 capture. The capture here is a
// recorder: B's module owns what is kept. Assertions compare counts, codes and identity, so a
// failure prints no request content or identifier.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { createChildTaskStore } from "./child-task-store-v2.mjs";
import { councilRoleBriefBinding, createAcpChildTaskHost } from "./host-child-task-service.mjs";
import { loadProjectCouncilDefaults } from "./host-council-defaults.mjs";
import { isolatedActivation } from "./host-council-policy.mjs";
import { createProductionCouncilRoutes } from "./host-council-production-routes.mjs";

const modelOptions = [{ id: "test-model", label: "Test model", effortOptions: [{ id: "high", label: "High" }] }];
const agentConfig = { kind: "test-agent", modelId: "test-model", effortId: "high", runtimeRevision: "a".repeat(64),
  catalogRevision: createHash("sha256").update(JSON.stringify(modelOptions)).digest("hex") };

const recorder = (seen = () => ({})) => {
  const log = [], flushes = [];
  return { log, flushes,
    decided: decision => { log.push({ kind: "decided", ...decision, ...seen() }); },
    settled: (request, outcome) => { log.push({ kind: "settled", request, ...outcome }); },
    flush: async () => { flushes.push(true); },
    of: kind => log.filter(item => item.kind === kind) };
};

function fakeCouncil(capture) {
  const events = [];
  const council = {
    activation: isolatedActivation({ mode: "observe" }),
    lookup: () => ({ ok: true, trusted: true, overlay: null, acceptance: { known: true, accepted: false } }),
    policyProvider: null,
    onObservation: () => {},
    recordEvent: event => events.push(event),
    flush: async () => {},
    ...(capture ? { capture } : {}),
  };
  const count = tag => events.filter(event => `${event.stage}:${event.outcome}` === tag).length;
  return { council, events, count };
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

async function hostWorld(t, { council, answer = turnAnswer, calls = { create: 0, prompt: 0 } }) {
  const rootDir = await fs.mkdtemp(path.join(tmpdir(), "council-capture-"));
  const host = createAcpChildTaskHost({ rootDir, storeFactory: createChildTaskStore,
    councilRoutes: createProductionCouncilRoutes(council) });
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
  let followUps = 0;
  const followUp = async childId => {
    const call = followUps += 1, turn = `turn-${call}`;
    const selection = { conversationId: "parent", agentKinds: ["test-agent"], agentConfigs: [agentConfig] };
    const prepared = await host.prepareGrant(selection);
    assert.equal(prepared.ok, true);
    const committed = await host.grantCommit({ ...selection, threadId: "parent", turnId: turn, intentId: prepared.json.intentId });
    assert.equal(committed.ok, true);
    return host.codexSend({ conversationId: "parent", sourceThreadId: "parent", sourceTurnId: turn, sourceHostId: "local",
      sourceCallId: `call-${call}`, childId, agentKind: "test-agent", modelId: "test-model", effortId: "high",
      targetMode: "read-only", message: "Continue" });
  };
  return { host, calls, ownerSend, followUp };
}

test("capture gets each decision as it is made and one final outcome for each send", async t => {
  const calls = { create: 0, prompt: 0 };
  const capture = recorder(() => ({ promptsThen: calls.prompt }));
  const { council, events, count } = fakeCouncil(capture);
  const { host, ownerSend, followUp } = await hostWorld(t, { council, calls });
  const first = await ownerSend();
  assert.equal(first.ok, true);
  await until(() => capture.of("settled").length === 1);
  assert.equal((await followUp(first.json.childId)).ok, true);
  await until(() => count("prompt:completed") === 2 && capture.of("settled").length >= 2);
  await host.shutdown();

  const decided = capture.of("decided"), settled = capture.of("settled");
  assert.equal(settled.length, 2);
  assert.equal(new Set(settled.map(item => item.request)).size, 2);
  for (const item of decided) {
    assert.match(item.route, /^EP\d{2}$/u);
    assert.ok(item.view.route === item.route, "view matches the route");
    assert.ok(Object.isFrozen(item.facts) && Object.isFrozen(item.answer), "copies cannot be changed");
  }
  for (const ending of settled) {
    const own = decided.filter(item => item.request === ending.request);
    for (const stage of ["admission", "contact"]) assert.ok(own.some(item => item.stage === stage), stage);
    // The prompt checks run only for an attempt that was reserved.
    if (own.some(item => item.answer.reservation)) assert.ok(own.some(item => item.stage === "prompt"), "prompt");
    assert.ok(own.every(item => capture.log.indexOf(item) < capture.log.indexOf(ending)), "decided before the outcome");
    assert.ok(events.some(event => event.request === ending.request && event.stage === ending.stage &&
      event.outcome === ending.outcome), "the outcome M1 records");
    assert.equal(ending.outcome, "completed");
  }
  assert.ok(decided.filter(item => item.request === settled[0].request).every(item => item.promptsThen === 0),
    "every decision for the first send precedes its prompt");
  assert.ok(settled[0].child !== null && settled[0].child === settled[1].child, "one reference for one child");
  assert.equal(capture.flushes.length, 1);
  assert.ok(decided.some(item => item.stage === "prompt"), "the prompt boundary is reached");
  assert.ok(decided.every(item => item.facts !== null), "no check failed");
  // The checks that share a stage can be told apart.
  for (const item of decided) assert.ok(typeof item.site === "string" && item.site !== "", "site");
  for (const stage of ["contact", "prompt"]) {
    const sites = new Set(decided.filter(item => item.stage === stage).map(item => item.site));
    assert.equal(sites.size, 2, stage);
  }
  // No role brief was sent, so there is no binding to report.
  assert.ok(capture.of("decided").every(item => item.binding === undefined));
});

test("a follow-up that waits in the queue ends as queued, and its delivery is decided under EP07", async t => {
  const capture = recorder();
  const { council } = fakeCouncil(capture);
  let release = null;
  t.after(() => release?.());
  const answer = calls => calls === 2
    ? new Promise(resolve => { release = () => resolve(turnAnswer(calls)); }) : turnAnswer(calls);
  const { host, calls, ownerSend, followUp } = await hostWorld(t, { council, answer });
  const first = await ownerSend();
  await until(() => capture.of("settled").length === 1);
  const running = followUp(first.json.childId);
  await until(() => calls.prompt === 2);
  const waiting = followUp(first.json.childId);
  await until(() => capture.of("settled").some(item => item.outcome === "queued"));
  const enqueued = capture.of("settled").find(item => item.outcome === "queued");
  assert.equal(enqueued.stage, "queue");
  assert.notEqual(enqueued.route, "EP07");
  release();
  await Promise.all([running, waiting]);
  const delivery = () => capture.of("settled").find(item => item.request === enqueued.request && item.route === "EP07");
  await until(() => calls.prompt === 3 && delivery() !== undefined);
  await host.shutdown();

  const own = capture.log.filter(item => item.request === enqueued.request);
  assert.equal(own.filter(item => item.kind === "settled").length, 2, "one outcome for each phase");
  assert.equal(delivery().outcome, "completed");
  for (const stage of ["queue_claim", "admission", "contact"])
    assert.ok(own.some(item => item.kind === "decided" && item.route === "EP07" && item.stage === stage), stage);
  assert.ok(own.slice(0, own.indexOf(enqueued)).every(item => item.route !== "EP07"), "EP07 begins after the enqueue ends");
});

test("a claimed message ends the queued phase first, and a drop before dispatch ends the claimed one", async () => {
  const capture = recorder();
  const routes = createProductionCouncilRoutes(fakeCouncil(capture).council);
  const send = () => ({ actor: "codex", parentTaskId: "task", childId: "child", message: "work" });
  const queued = { ok: true, json: { queued: true, delivery: "queued" } };
  const endings = request => capture.of("settled").filter(item => item.request === request)
    .map(item => `${item.route}:${item.stage}:${item.outcome}`);

  // The drain can claim before the host has reported the queued receipt.
  for (const claimFirst of [false, true]) {
    const request = send();
    await routes.admit(request);
    if (!claimFirst) routes.note(request, "queue", { result: queued });
    await routes.claim(request);
    if (claimFirst) routes.note(request, "queue", { result: queued });
    assert.deepEqual(endings(request), ["EP06:queue:queued"]);
    request.fromFollowUpQueue = true;
    await routes.admit(request);
    routes.note(request, "send", { result: { ok: true } });
    assert.deepEqual(endings(request), ["EP06:queue:queued", "EP07:send:returned"]);
  }

  const dropped = send();
  await routes.admit(dropped);
  routes.note(dropped, "queue", { result: queued });
  await routes.claim(dropped);
  routes.note(dropped, "send", { result: { ok: false, delivery: "not-dispatched" } });
  assert.deepEqual(endings(dropped), ["EP06:queue:queued", "EP07:send:not_dispatched"]);

  // A delivery that goes back to the queue has not ended.
  const requeued = send();
  requeued.fromFollowUpQueue = true;
  await routes.claim(requeued);
  await routes.admit(requeued);
  routes.note(requeued, "send", { result: queued });
  assert.deepEqual(endings(requeued), []);
});

test("a check that cannot be made is told as failed, with no proposed decision", async () => {
  const capture = recorder();
  // No host is connected, so the admission facts cannot be read.
  const routes = createProductionCouncilRoutes(fakeCouncil(capture).council);
  const request = { actor: "codex", parentTaskId: "task", childId: "child", message: "work" };
  assert.equal(await routes.admit(request), null);
  const [failed, ...more] = capture.of("decided");
  assert.equal(more.length, 0);
  assert.deepEqual([failed.route, failed.stage, failed.site, failed.facts], ["EP06", "admission", "admission", null]);
  assert.deepEqual([failed.answer.failed, failed.answer.would, failed.answer.result], [true, null, "allow"]);
});

test("a capture that throws or rejects changes nothing", async t => {
  const tried = { decided: 0, settled: 0, flush: 0 };
  const capture = {
    decided: () => { tried.decided += 1; throw new Error("capture failed"); },
    settled: () => { tried.settled += 1; return Promise.reject(new Error("capture failed")); },
    flush: () => { tried.flush += 1; throw new Error("capture failed"); },
  };
  const broken = fakeCouncil(capture), plain = fakeCouncil(null);
  const tags = world => world.events.map(event => `${event.route}:${event.stage}:${event.outcome}`).sort().join();
  const run = async world => {
    const { host, calls, ownerSend } = await hostWorld(t, { council: world.council });
    const sent = await ownerSend();
    await until(() => world.count("prompt:completed") === 1);
    await host.shutdown();
    return { ok: sent.ok, delivery: sent.delivery ?? null, ...calls };
  };
  assert.deepEqual(await run(broken), await run(plain));
  assert.ok(tried.decided > 0);
  assert.deepEqual([tried.settled, tried.flush], [1, 1]);
  // With or without a capture, M1 records the same events.
  assert.equal(tags(broken), tags(plain));
});

for (const [name, answer] of [
  ["failed", () => { throw new Error("transport lost"); }],
  ["cancelled", () => ({ cancelled: true, turnComplete: false, sessionClosed: false, cleanupComplete: true, messages: [] })],
]) {
  test(`a ${name} turn ends once, as M1 records it`, async t => {
    const capture = recorder();
    const { council, events } = fakeCouncil(capture);
    const { host, ownerSend } = await hostWorld(t, { council, answer });
    await ownerSend().catch(() => {});
    await until(() => capture.of("settled").length >= 1);
    await host.shutdown();
    const [ending, ...more] = capture.of("settled");
    assert.equal(more.length, 0);
    assert.notEqual(ending.outcome, "completed");
    assert.ok(events.some(event => event.request === ending.request && event.stage === ending.stage &&
      event.outcome === ending.outcome), "the outcome M1 records");
  });
}

test("only an answer that ends a send is an outcome, and a send ends once", async () => {
  const capture = recorder();
  const routes = createProductionCouncilRoutes(fakeCouncil(capture).council, { flushDeadlineMs: 50 });
  const send = () => ({ actor: "codex", parentTaskId: "task", childId: "child", message: "work" });
  const endings = request => capture.of("settled").filter(item => item.request === request)
    .map(item => `${item.stage}:${item.outcome}`);

  const queued = send();
  await routes.admit(queued);
  routes.note(queued, "queue", { result: { ok: true } });
  assert.deepEqual(endings(queued), []);

  const refused = send();
  await routes.admit(refused);
  routes.note(refused, "queue", { result: { ok: false, delivery: "not-dispatched" } });
  routes.finish(refused, { ok: false, delivery: "not-dispatched" });
  assert.deepEqual(endings(refused), ["queue:not_dispatched"]);

  const thrown = send();
  await routes.admit(thrown);
  routes.note(thrown, "send", { error: new Error("lost") });
  assert.deepEqual(endings(thrown), ["send:failed"]);

  const steered = send();
  routes.steerDelivered(steered);
  routes.finish(steered, null);
  routes.finish(steered, null);
  assert.deepEqual(endings(steered), ["steer:confirmed"]);

  routes.note({}, "branch", { route: "branch", result: { ok: true } });
  assert.equal(capture.of("settled").length, 3);

  // A turn that never settles has no outcome, at flush either.
  const running = send();
  routes.promptStarted(running, new Promise(() => {}));
  routes.finish(running, { ok: true });
  await routes.flush();
  assert.deepEqual(endings(running), []);
  assert.equal(capture.flushes.length, 1);
});

test("a capture whose flush never finishes does not hold up the host", async () => {
  const capture = { ...recorder(), flush: () => new Promise(() => {}) };
  const routes = createProductionCouncilRoutes(fakeCouncil(capture).council, { flushDeadlineMs: 20 });
  assert.equal(await routes.flush(), null);
});

// Needs host-council-capture.mjs beside the production module.
test("the production factory adds no capture for a version 1 config, and none when off", async t => {
  const { createProductionCouncil } = await import("./host-council-production.mjs");
  const rootDir = await fs.mkdtemp(path.join(tmpdir(), "council-capture-config-"));
  t.after(() => fs.rm(rootDir, { recursive: true, force: true }));
  // With no config the mode is off, but the host stays wired for a later enablement.
  const withoutConfig = createProductionCouncil({ rootDir });
  assert.ok(withoutConfig !== null);
  assert.equal(withoutConfig.mode(), "off");
  assert.ok(!Object.hasOwn(withoutConfig, "capture"));
  await fs.mkdir(path.join(rootDir, "council-production"), { mode: 0o700 });
  await fs.writeFile(path.join(rootDir, "council-production", "config.json"),
    JSON.stringify({ version: 1, mode: "observe" }), { mode: 0o600 });
  const council = createProductionCouncil({ rootDir });
  assert.ok(council !== null && !Object.hasOwn(council, "capture"));
  await council.flush();
});

const digest = text => createHash("sha256").update(text).digest("hex");

// Starts one Council investigator on a temporary project through the real host, so the host reads
// and verifies the role brief itself.
async function councilLaunch(t, routes, { brief, release }) {
  const root = await fs.mkdtemp(path.join(tmpdir(), "council-capture-project-"));
  const projectRoot = path.join(root, "project"), folder = path.join(projectRoot, ".codex-council");
  const host = createAcpChildTaskHost({ rootDir: path.join(root, "state"), storeFactory: createChildTaskStore,
    councilRoutes: routes });
  // The host stops before anything it writes to is removed.
  t.after(async () => { await host.shutdown(); await fs.rm(root, { recursive: true, force: true }); release(); });

  const kinds = ["muse", "pi"];
  const roleNames = ["investigator", "planner", "architect", "workhorse", "critic", "code-reviewer"];
  const seat = agent => ({ agent, model: "test-model", "reasoning-effort": "high" });
  const roles = Object.fromEntries(roleNames.map(role => [role, role === "investigator"
    ? { quorum: 1, width: 2, seats: kinds.map((kind, index) => ({ ...seat(kind), rank: (index + 1) * 10 })) }
    : { quorum: 1, width: 1, seats: [seat(["critic", "code-reviewer"].includes(role) ? "pi" : "muse")] }]));
  await fs.mkdir(folder, { recursive: true });
  await fs.writeFile(path.join(folder, "config.jsonc"), JSON.stringify({ version: 2, roles }));
  for (const name of ["principles", ...roleNames])
    await fs.writeFile(path.join(folder, `${name}.md`), name === "investigator" ? brief : `# ${name}\n`);
  const git = (...args) => execFileSync("/usr/bin/git", ["-C", projectRoot, "-c", "core.hooksPath=/dev/null", ...args],
    { encoding: "utf8" });
  git("init", "-q", "-b", "main");
  git("add", ".");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "initial");

  const configs = kinds.map(kind => ({ ...agentConfig, kind }));
  for (const kind of kinds) host.registerAgentAdapter({ kind, label: `Fixture ${kind}`, resumeNeedsSessionHome: false,
    readOnlyRole: { roleId: "readonly" }, worktreeRole: { roleId: "worktree" },
    readinessCheck: async () => ({ eligible: true, status: "ready", expectedVersion: "1", installedVersion: "1",
      expectedCliVersion: "1", installedCliVersion: "1", runtimeIdentityVerified: true, confinementVerified: true,
      runtimeRevision: agentConfig.runtimeRevision, catalogRevision: agentConfig.catalogRevision, modelOptions,
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => ({ target: projectRoot }),
    createSession: async ({ childId }) => ({ sessionId: `session-${childId}`, connectionId: `connection-${childId}`,
      jobId: `job-${childId}`, provider: kind, model: "test-model" }),
    sendMessage: async ({ jobId, assertPromptRouteNotPaused }) => {
      await assertPromptRouteNotPaused();
      return { turnComplete: true, sessionClosed: true, cleanupComplete: true, nextJobId: `${jobId}-next`,
        messages: [{ messageId: `${kind}-reply`, actor: "agent", text: "answer" }] };
    },
    cancel: async ({ jobId }) => ({ cancelled: true, reconciled: true, jobId, descendants: [] }),
    shutdown: async () => ({ confirmedEmpty: true }) });

  const { turnPolicy } = await loadProjectCouncilDefaults({ projectRoot });
  const selection = { conversationId: "parent", projectRoot, agentKinds: kinds, agentConfigs: configs,
    councilPreferences: { version: 1, revision: turnPolicy.revision, rankWorkhorses: false,
      parallelAgents: Object.fromEntries(roleNames.map(role => [role, role === "investigator" ? 1 : 0])) } };
  const prepared = await host.prepareGrant(selection);
  assert.equal(prepared.ok, true);
  const granted = await host.grantCommit({ ...selection, threadId: "parent", turnId: "turn",
    intentId: prepared.json.intentId });
  assert.equal(granted.ok, true);
  const launched = await host.codexSend({ conversationId: "parent", sourceThreadId: "parent", sourceTurnId: "turn",
    sourceHostId: "local", sourceCallId: "call-1", agentKind: "muse", modelId: "test-model", effortId: "high",
    message: "Inspect the issue", councilRole: "investigator", phaseId: "phase-1", sourceRevision: "revision-1" });
  assert.equal(launched.ok, true);
  return { host, root };
}

// Needs host-council-capture.mjs and its fixture beside the production module. A binding reaches the
// store only if the capture accepts one that arrives after admission, where no brief is read yet.
for (const pinsHostBrief of [true, false]) {
  const title = pinsHostBrief ? "a brief the host verified reaches the version 2 store"
    : "a protocol that pins another brief leaves the send ineligible";
  test(title, async t => {
    const { createProductionCouncil } = await import("./host-council-production.mjs");
    const { CAPTURE_EXCLUDED_DIR } = await import("./host-council-capture.mjs");
    const { createCaptureFixture, storedCaptures } = await import("./host-council-capture.fixture.mjs");

    const brief = "# investigator\n\nA synthetic role brief.\n";
    const measured = councilRoleBriefBinding(digest(brief));
    const pinned = pinsHostBrief ? measured : { ...measured, boundBriefDigest: digest("another brief") };
    const fixture = createCaptureFixture({
      editProtocol: protocol => { protocol.samplingWindow.endAt = new Date(Date.now() + 3_600_000).toISOString(); },
      editIdentity: identity => { identity.instructions = [{ ...pinned }]; } });

    const production = createProductionCouncil({ rootDir: fixture.rootDir });
    assert.ok(typeof production?.capture?.decided === "function", "the factory enrols this host");
    const offered = [];
    let reported = false;
    const council = { ...production, capture: {
      decided: decision => {
        offered.push({ stage: decision.stage, binding: decision.binding, reported });
        return production.capture.decided(decision);
      },
      settled: (...args) => production.capture.settled(...args),
      flush: () => production.capture.flush() } };

    const inner = createProductionCouncilRoutes(council);
    const routes = { ...inner, briefed: (request, binding) => { reported = true; return inner.briefed(request, binding); } };
    const { host, root } = await councilLaunch(t, routes, { brief, release: () => fixture.cleanup() });
    const stored = async () => [
      ...await storedCaptures(fixture.captureRoot).catch(() => []),
      ...await storedCaptures(path.join(fixture.captureRoot, CAPTURE_EXCLUDED_DIR)).catch(() => [])];
    await until(async () => (await stored()).length > 0);
    await host.shutdown();

    // The host names its own brief, whatever the protocol pins. Admission runs before the brief is
    // read, so its decisions are held and told only once the host has reported it.
    const measuredBy = item => item.reported && item.binding?.boundBriefDigest === measured.boundBriefDigest &&
      item.binding?.instructionVersion === measured.instructionVersion;
    for (const stage of ["admission", "contact", "prompt"])
      assert.ok(offered.some(item => item.stage === stage), "each stage is told");
    assert.ok(offered.every(measuredBy), "every decision carries the brief the host had verified");

    // A launch that ends before its brief is read is told without one, ahead of its outcome.
    const capture = recorder();
    const unread = createProductionCouncilRoutes(fakeCouncil(capture).council);
    const request = { actor: "codex", parentTaskId: "task", childId: null, message: "work",
      councilAssignment: { role: "investigator" } };
    await unread.admit(request);
    assert.equal(capture.of("decided").length, 0);
    unread.finish(request, { ok: false, delivery: "not-dispatched" });
    assert.ok(capture.log.length > 1 && capture.log.at(-1).kind === "settled" &&
      capture.log.slice(0, -1).every(item => item.kind === "decided" && item.binding === undefined),
      "an unread brief is never named");

    const records = await stored();
    assert.equal(records.length, 1);
    const [record] = records;
    assert.equal(record.completionOrRecoveryStatus, "completed");
    const reasons = record.eligibilityAndSelectionLimits?.exclusionReasons ?? [];
    assert.equal(reasons.includes("instruction_binding_unmeasured"), !pinsHostBrief);
    assert.ok(!reasons.includes("instruction_binding_changed"));
    if (pinsHostBrief) {
      assert.equal(reasons.length, 0, "nothing else excludes the record");
      assert.ok(record.eligibility !== "exploratory", "the record is eligible");
      assert.ok(record.versions.boundBriefDigest === measured.boundBriefDigest &&
        record.versions.instructionVersion === measured.instructionVersion, "the record names the brief");
    } else {
      assert.ok(record.versions.boundBriefDigest === "unversioned", "an ineligible record names no brief");
    }
    const kept = JSON.stringify(records);
    assert.ok(!kept.includes("Inspect the issue") && !kept.includes("synthetic role brief") && !kept.includes(root),
      "no request, brief or path text is kept");
  });
}

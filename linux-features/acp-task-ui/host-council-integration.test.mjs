// Runs the real host service, child store, evaluator, attempt store, Git observation, owner decision
// log and task state. Only the agent is replaced. Journal entries are fixtures written by this test,
// so they say nothing about what the desktop records.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { createChildTaskStore } from "./child-task-store-v2.mjs";
import { createRecord } from "./council-judgment.mjs";
import { createAcpChildTaskHost } from "./host-child-task-service.mjs";
import { createAttemptStore } from "./host-council-attempts.mjs";
import { createCouncilIntegration } from "./host-council-integration.mjs";
import { isolatedActivation } from "./host-council-policy.mjs";

const run = promisify(execFile);
const modelOptions = [{ id: "test-model", label: "Test model", effortOptions: [{ id: "high", label: "High" }] }];
const agentConfig = { kind: "test-agent", modelId: "test-model", effortId: "high", runtimeRevision: "a".repeat(64),
  catalogRevision: createHash("sha256").update(JSON.stringify(modelOptions)).digest("hex") };
const quiet = ["P01", "P02", "P03", "P04"].map(rule => ({ id: `quiet-${rule}`, rule, detect: () => null }));
const disclosed = { reason: "needed", residualRisk: "low", alternatives: "wait", availableVerification: "a check",
  containmentAndRecovery: "revert", invalidationConditions: "any change" };
const disputed = { disputes: [{ id: "dispute", evidence: "mechanical", needs: ["intent"] }],
  reliance: { candidate: false, evidence: [], proposal: null, premises: ["dispute"] } };

async function until(check) {
  for (let tries = 0; tries < 500; tries += 1) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail("the expected state was not reached");
}

async function world(t, { adapter = {}, detectors = quiet, active = true } = {}) {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "council-integration-")));
  const at = name => path.join(base, name), rootDir = at("host"), repo = at("repo"), codexHome = at("codex");
  for (const folder of [rootDir, path.join(repo, "src"), codexHome]) await fs.mkdir(folder, { recursive: true, mode: 0o700 });
  const write = (name, body) => fs.writeFile(path.join(repo, name), body);
  const git = (...args) => run("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: repo });
  await write("src/main.txt", "one\n");
  await git("init", "-q", "-b", "main");
  await git("add", ".");
  await git("commit", "-q", "-m", "base");

  const calls = { create: 0, prompt: 0, steer: 0 }, seen = [], captured = {}, journal = [];
  const told = { claim: true, facts: () => ({}) }, hooks = { onCreate() {}, onPrompt() {} };
  const readHost = ({ stage, view, operation, candidate, part }) => {
    if (view) seen.push(view.route);
    const assess = (subObligation, parts, extra = {}) => ({ subObligation, candidate, adequate: true, parts, ...extra });
    return { ledgerIds: ["calls"], request: { outcome: "investigate", newAllocation: false, objective: "question" }, evidence: [], disputes: [],
      reliance: { candidate: false, evidence: [], proposal: null, premises: [] },
      operation: { destination: null, performs: [], ...(stage === "dispatch" ? {} : { consequence: { level: "low", id: "note" }, irreversible: false }) },
      ...(candidate && stage !== "dispatch" ? { assessments: [assess("V01.b", ["limitations"]), ...(told.claim ? [assess("V01.a", ["claim"])] : []),
        ...(operation ? [assess("P03.b", ["verification", "observation_defined"], { operation: operation.id, destination: operation.destination })] : [])] } : {}),
      ...told.facts({ stage, view, operation, candidate, part }) };
  };
  const ledger = (id, unit, limit) => ({ id, unit, limit, actual: 0, reserved: 0, uncertain: 0, revision: 0 });
  const attempts = createAttemptStore({ records: [createRecord({ id: "parent", newDecision: true }).record],
    ledgers: [ledger("calls", "calls", 20), ledger("shared", "spend", 10), ledger("steers", "spend", 5)] });
  const council = createCouncilIntegration({ activation: active ? isolatedActivation({ mode: "enforce" }) : null, store: attempts, readHost, detectors,
    lookup: () => ({ ok: true, trusted: true, overlay: null, acceptance: { known: true, accepted: false } }), stateRoot: at("state"), codexHome,
    capture: { posting: () => captured.posting, origin: () => captured.origin, costReport: () => captured.cost } });
  const host = createAcpChildTaskHost({ rootDir, storeFactory: createChildTaskStore, councilRoutes: council.routes });
  t.after(async () => { await host.shutdown(); await fs.rm(base, { recursive: true, force: true }); });

  const session = (childId, sessionId = `session-${childId}`) => ({ sessionId, connectionId: `connection-${childId}`, jobId: `job-${childId}`, provider: "test-agent", model: "test-model" });
  host.registerAgentAdapter({ kind: "test-agent", label: "Test agent", resumeNeedsSessionHome: false,
    readOnlyRole: { roleId: "readonly" }, worktreeRole: { roleId: "worktree" },
    readinessCheck: async () => ({ eligible: true, status: "ready", expectedVersion: "1", installedVersion: "1", expectedCliVersion: "1", installedCliVersion: "1",
      runtimeIdentityVerified: true, confinementVerified: true, runtimeRevision: agentConfig.runtimeRevision, modelOptions,
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => ({ target: rootDir }),
    createSession: async ({ childId }) => { calls.create += 1; await hooks.onCreate(); return session(childId); },
    resumeSession: async ({ childId, sessionId }) => ({ ...session(childId, sessionId), resumed: true, resumedFromSessionId: sessionId }),
    loadSession: async ({ childId, sessionId }) => ({ ...session(childId, sessionId), loaded: true }),
    sendMessage: async ({ text, assertPromptRouteNotPaused }) => {
      await assertPromptRouteNotPaused();
      calls.prompt += 1;
      await hooks.onPrompt(text);
      return { turnComplete: true, sessionClosed: false, cleanupComplete: true, nextJobId: `next-${calls.prompt}`,
        messages: [{ messageId: `reply-${calls.prompt}`, actor: "agent", text: "done" }] };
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
    const selection = { conversationId: "parent", agentKinds: ["test-agent"], agentConfigs: [agentConfig] }, prepared = await host.prepareGrant(selection);
    assert.equal(prepared.ok, true);
    assert.equal((await host.grantCommit({ ...selection, threadId: "parent", turnId, intentId: prepared.json.intentId })).ok, true);
  };
  const codexSend = (turnId, callId, childId, message) => host.codexSend({ conversationId: "parent", sourceThreadId: "parent", sourceTurnId: turnId,
    sourceHostId: "local", sourceCallId: callId, childId, agentKind: "test-agent", modelId: "test-model", effortId: "high", targetMode: "read-only", message });
  async function seedClosed() {
    const store = createChildTaskStore({ rootDir });
    const { childId } = await store.create({ parentTaskId: "parent", agentKind: "test-agent", targetMode: "read-only", target: rootDir, modelId: "test-model",
      effortId: "high", catalogRevision: agentConfig.catalogRevision, runtimeRevision: agentConfig.runtimeRevision, actor: "user", text: "Investigate" });
    await store.setBinding({ childId, sessionId: `session-${childId}`, connectionId: `connection-${childId}`, provider: "test-agent", model: "test-model" });
    await store.setStatus({ childId, status: "failed" });
    return childId;
  }

  const controls = host.councilControls, taskId = "parent";
  const verify = async () => controls.transition({ taskId, expectedRevision: (await controls.readTask({ taskId })).task.revision, state: "verified" });
  const move = async request => controls.transition({ taskId, expectedRevision: (await controls.readTask({ taskId })).task.revision, ...request });
  /** Opens a second real checkout of the same commit and returns a writer for its files. */
  async function openInput(name) {
    const root = at(name);
    await fs.mkdir(root, { mode: 0o700 });
    await git("clone", "-q", repo, root);
    const opened = await controls.openInput({ taskId, name, checkout: { root, resource: name, kind: "isolated", scope: ["src"] } });
    assert.equal(opened.ok, true);
    return (file, body) => fs.writeFile(path.join(root, file), body);
  }
  /** Posts the prepared card, writes the approval to the journal and redeems it. */
  async function approve(prepared) {
    assert.equal(prepared.ok, true);
    const { decisionId, version, cardDigest } = prepared.decision;
    const origin = { threadId: "parent", turnId: "decision-turn", callId: `decision-${journal.length}`, hostId: "local", authMode: "test",
      requestDigest: `sha256:${"b".repeat(64)}`, profileId: "c".repeat(64), authRevision: 1 };
    Object.assign(captured, { origin, posting: { threadId: origin.threadId, turnId: origin.turnId, itemId: "card", cardDigest } });
    assert.equal((await controls.recordPosting({ decisionId, version })).ok, true);
    const folder = path.join(codexHome, "structured-user-decisions", origin.profileId);
    await fs.mkdir(folder, { recursive: true, mode: 0o700 });
    journal.push({ binding: { schema_version: 1, namespace: "codex_app", tool: "request_user_decision", mode: "approval", decision_id: decisionId,
      version: String(version), artifact_digest: cardDigest, request_digest: origin.requestDigest, thread_id: origin.threadId, turn_id: origin.turnId,
      call_id: origin.callId, profile_id: origin.profileId, host_id: origin.hostId, auth_mode: origin.authMode, auth_revision: origin.authRevision },
    state: { status: "resolved", disposition: "approved", answers: ["Approve"] } });
    await fs.writeFile(path.join(folder, "journal.json"), JSON.stringify({ schema_version: 2, records: journal }), { mode: 0o600 });
    assert.equal((await controls.redeemDecision({ decisionId, version })).ok, true);
    return decisionId;
  }
  if (active) {
    const opened = await controls.openTask({ taskId, subject: "Answer the question", checkout: { root: repo, resource: "copy", kind: "isolated", scope: ["src"] } });
    assert.equal(opened.ok, true);
  }
  return { host, rootDir, calls, seen, told, hooks, captured, attempts, council, controls, write, ownerSend, activate, codexSend, seedClosed, verify, approve, move, openInput,
    read: () => controls.readTask({ taskId }),
    usage: id => { const { actual, reserved, uncertain } = attempts.read({ recordId: "parent", ledgerIds: [id] }).ledgers[0]; return [actual, reserved, uncertain]; } };
}

test("a lawful turn is submitted, and only host evidence can verify the task", async t => {
  const w = await world(t), sent = await w.ownerSend();
  assert.equal(sent.ok, true);
  assert.equal(sent.council.submission.state, "submitted");
  assert.equal((await w.verify()).ok, false, "Main has no live grant yet");
  await w.activate("turn-1");
  w.told.claim = false;
  const unproven = await w.verify();
  assert.ok(unproven.hold.blocking.includes("V01.a:missing"), "the agent's own words are not evidence");
  w.told.claim = true;
  assert.equal((await w.verify()).ok, true);
  assert.equal((await w.read()).task.state, "verified");
  await w.write("src/main.txt", "two\n");
  const { task } = await w.read();
  assert.deepEqual([task.state, task.recordedState], ["held", "verified"]);
});

test("a change outside the scope keeps the result and blocks completion", async t => {
  const w = await world(t);
  w.hooks.onPrompt = () => w.write("outside.txt", "extra\n");
  const sent = await w.ownerSend();
  assert.deepEqual([sent.ok, w.calls.prompt], [true, 1]);
  assert.ok(sent.council.submission.notices.includes("G01.a:missing"));
  await w.activate("turn-1");
  const held = await w.verify();
  assert.equal(held.ok, false);
  assert.ok(held.hold.blocking.includes("G01.a:missing"));
});

test("an observed protected change cannot be declared away", async t => {
  const detectors = [...quiet.slice(1), { id: "api", rule: "P01", detect: ({ path: name }) => name.startsWith("src/api") ? "direct" : null }];
  const w = await world(t, { detectors });
  w.hooks.onPrompt = () => w.write("src/api.txt", "contract\n");
  assert.equal((await w.ownerSend()).ok, true);
  await w.activate("turn-1");
  const blockedWith = async declared => {
    w.told.facts = () => declared === undefined ? {} : { declared };
    const answer = await w.verify();
    assert.equal(answer.ok, false);
    return answer.hold.blocking;
  };
  const omitted = await blockedWith();
  assert.ok(omitted.some(code => code.startsWith("P01.")));
  const denied = { operation: { performs: [], effects: [{ kind: "read" }], consequence: { level: "low", id: "note" } }, inspection: { coverage: "complete", matches: [] } };
  for (const declared of [denied, { operation: { performs: ["P03"], consequence: { level: "high", id: "note" } } }]) {
    const found = await blockedWith(declared);
    assert.deepEqual(omitted.filter(code => !found.includes(code)), []);
  }
});

test("a combined result is verified only while its inputs and its own files stay as observed", async t => {
  const w = await world(t), docs = await w.openInput("docs"), code = await w.openInput("code");
  w.hooks.onPrompt = async () => { await docs("src/docs.txt", "docs\n"); await code("src/code.txt", "code\n"); };
  const sent = await w.ownerSend();
  assert.equal(sent.ok, true);
  assert.deepEqual(sent.council.submission.inputs.map(item => item.name), ["docs", "code"]);
  await w.activate("turn-1");
  const early = await w.verify();
  assert.ok(early.hold.blocking.includes("G06.b:missing"), "no integration was observed");

  await w.write("src/docs.txt", "docs\n");
  const unfinished = await w.controls.integrate({ taskId: "parent" });
  assert.deepEqual([unfinished.ok, unfinished.state], [false, "held"]);
  assert.ok(unfinished.codes.includes("integration:input_not_combined"));
  await w.write("src/code.txt", "code\n");
  const observed = await w.controls.integrate({ taskId: "parent" });
  assert.deepEqual([observed.ok, observed.state, observed.mediated, observed.integrationOnlyChanges], [true, "observed", false, []]);
  assert.equal((await w.read()).task.state, "open", "observing a combination records no state");
  assert.equal((await w.verify()).ok, true);
  assert.equal((await w.read()).task.state, "verified");

  await code("src/code.txt", "changed\n");
  const { task } = await w.read();
  assert.deepEqual([task.state, task.recordedState], ["held", "verified"]);
  await code("src/code.txt", "code\n");
  assert.equal((await w.read()).task.state, "verified");
  await w.write("src/code.txt", "edited after the merge\n");
  assert.equal((await w.read()).task.state, "held");
  assert.equal((await w.verify()).ok, false);
});

test("a protected change that appears only in the combined result raises its own duty", async t => {
  const detectors = [...quiet.slice(1), { id: "api", rule: "P01", detect: ({ path: name }) => name.startsWith("src/api") ? "direct" : null }];
  const w = await world(t, { detectors }), docs = await w.openInput("docs");
  await w.activate("turn-1");
  await docs("src/docs.txt", "docs\n");
  await w.write("src/docs.txt", "docs\n");
  const clean = await w.controls.integrate({ taskId: "parent" });
  assert.deepEqual([clean.ok, clean.integrationOnly, clean.invalidations], [true, [], []]);
  assert.equal((await w.verify()).ok, true);

  await w.write("src/api.txt", "contract\n");
  assert.equal((await w.read()).task.state, "held");
  const combined = await w.controls.integrate({ taskId: "parent" });
  assert.deepEqual([combined.integrationOnly.length, combined.integrationOnlyChanges.length, combined.invalidations], [1, 1, ["I-INT"]]);
  const held = await w.verify();
  assert.equal(held.ok, false);
  assert.ok(held.hold.blocking.some(code => code.startsWith("P01.")));
});

test("an input must be a separate checkout, and each one must be decided", async t => {
  const w = await world(t), docs = await w.openInput("docs");
  await w.activate("turn-1");
  const again = await w.controls.openInput({ taskId: "parent", name: "again", checkout: { root: path.join(path.dirname(w.rootDir), "docs"),
    resource: "again", kind: "isolated", scope: ["src"] } });
  assert.equal(again.code, "council_input_not_separate");
  await docs("src/docs.txt", "docs\n");
  await w.write("src/docs.txt", "docs\n");
  assert.equal((await w.controls.integrate({ taskId: "parent" })).ok, true);
  await w.openInput("late");
  assert.equal((await w.verify()).ok, false);
  assert.equal((await w.controls.integrate({ taskId: "parent", excluded: ["unknown"] })).code, "council_request_invalid");
  assert.equal((await w.controls.integrate({ taskId: "parent", excluded: ["late"] })).ok, true);
  assert.equal((await w.verify()).ok, true);
});

test("a verified part rests on its own evidence and its own files", async t => {
  const w = await world(t), docs = await w.openInput("docs"), code = await w.openInput("code"), ask = extra => w.move({ state: "partially_verified", ...extra });
  await w.activate("turn-1");
  await docs("src/docs.txt", "docs\n");
  await code("src/code.txt", "code\n");
  let docsCandidate = null;
  w.told.facts = ({ part, candidate }) => {
    if (part === "docs" && candidate) docsCandidate = candidate;
    // The host wrongly offers the evidence about docs for code.
    return part !== "code" ? {} : { assessments: [["V01.a", "claim"], ["V01.b", "limitations"]]
      .map(([subObligation, name]) => ({ subObligation, candidate: docsCandidate, adequate: true, parts: [name] })) };
  };
  assert.ok((await ask({ parts: ["docs"] })).hold.blocking.includes("parts:remaining_not_listed"));
  assert.ok((await ask({ parts: ["unknown"], remaining: ["the rest"] })).hold.blocking.includes("G06.b:missing"));
  const both = await ask({ parts: ["docs", "code"], remaining: ["the combined result"] });
  assert.ok(both.hold.blocking.includes("V01.a:missing"));
  assert.equal((await ask({ parts: ["docs"], remaining: ["the combined result"] })).ok, true);
  const recorded = (await w.read()).task;
  assert.deepEqual([recorded.state, recorded.parts, recorded.remaining], ["partially_verified", ["docs"], ["code", "the combined result"]]);

  await code("src/code.txt", "changed\n");
  assert.equal((await w.read()).task.state, "partially_verified", "another part does not matter");
  await docs("src/docs.txt", "changed\n");
  const { task } = await w.read();
  assert.deepEqual([task.state, task.recordedState], ["held", "partially_verified"]);
  assert.ok(task.heldBecause.includes("I-CAND"));
  assert.equal((await ask({ parts: ["docs"], remaining: ["the combined result"] })).ok, true, "it can be verified again as it is now");
});

test("an owner ruling covers one duty on one exact record until that record changes", async t => {
  const w = await world(t), [dispute] = disputed.disputes;
  await w.activate("turn-1");
  const rule = (subObligation, subject) => w.controls.prepareDecision({ taskId: "parent", type: "classification", disclosed,
    fields: { subObligation, subject, missingCoverage: [], acceptedScope: "this record" } });
  const disputes = (...items) => { w.told.facts = () => ({ disputes: items }); };

  disputes({ ...dispute, evidence: "direct" });
  assert.deepEqual((await rule("P05.c", "dispute")).reasons, ["classification:duty_applies"]);
  disputes(dispute);
  assert.ok((await w.verify()).hold.blocking.includes("P05.c:missing"));
  assert.deepEqual((await rule("P05.c", "other")).reasons, ["classification:subject_not_exact"]);
  assert.deepEqual((await rule("P05.a", "dispute")).reasons, ["classification:duty_not_in_dispute"]);
  const decisionId = await w.approve(await rule("P05.c", "dispute"));
  assert.equal((await w.verify()).ok, true);
  disputes({ ...dispute, note: "new evidence" });
  assert.equal((await w.read()).task.state, "held");
  assert.ok((await w.verify()).hold.blocking.includes("P05.c:missing"));
  disputes(dispute, { ...dispute, id: "second" });
  assert.ok((await w.verify()).hold.blocking.includes("P05.c:missing"), "a second dispute needs its own ruling");
  disputes(dispute);
  assert.equal((await w.read()).task.state, "verified");
  assert.equal((await w.controls.withdrawDecision({ decisionId, reportedBy: "owner" })).ok, true);
  assert.ok((await w.read()).task.heldBecause.includes("I-AUTH"));
});

test("a ruling reads the current reliance and assessments", async t => {
  const w = await world(t);
  await w.activate("turn-1");
  const rule = (subObligation, subject) => w.controls.prepareDecision({ taskId: "parent", type: "classification", disclosed,
    fields: { subObligation, subject, missingCoverage: [], acceptedScope: "this record" } });
  const relies = extra => { w.told.facts = () => ({ reliance: { candidate: false, evidence: [{ id: "old", candidate: "earlier", ...extra }], proposal: null, premises: [] } }); };
  relies();
  assert.ok((await w.verify()).hold.blocking.includes("G06.a:stale"));
  await w.approve(await rule("G06.a", "old"));
  assert.equal((await w.verify()).ok, true);
  relies({ note: "rerun" });
  assert.equal((await w.read()).task.state, "held");
  assert.ok((await w.verify()).hold.blocking.includes("G06.a:stale"));

  const judged = extra => { w.told.facts = ({ candidate }) => candidate ? { assessments: [{ id: "view", subObligation: "P03.c", candidate, adequate: true,
    disputed: true, parts: [], ...extra }] } : {}; };
  judged({});
  assert.deepEqual((await rule("P03.c", "view")).reasons, ["classification:accountability_missing"]);
  judged({ actor: "main" });
  assert.equal((await rule("P03.c", "view")).ok, true);
  assert.deepEqual((await rule("P03.c", "gone")).reasons, ["classification:subject_not_exact"]);
});

test("a missing detector leaves the task unverified", async t => {
  const w = await world(t, { detectors: quiet.slice(0, 3) });
  assert.equal((await w.ownerSend()).ok, true);
  await w.activate("turn-1");
  assert.equal((await w.verify()).ok, false);
});

test("an approved intent releases its own hold until the evidence or the owner changes", async t => {
  const w = await world(t);
  w.told.facts = () => disputed;
  const held = await w.ownerSend();
  assert.deepEqual([held.ok, held.code, w.calls.create], [false, "council_admission_held", 0]);
  assert.ok(held.council.codes.includes("P05.c:missing"));
  const { alternatives: _alternatives, ...rest } = disclosed;
  const prepared = await w.controls.prepareDecision({ taskId: "parent", type: "owner_intent", disclosed: rest, fields: { disputeId: "dispute", question: "Which reading?",
    alternatives: ["first", "second"], outcome: "first", objective: "question", scope: "this question", evidenceVersion: "1", missingCoverage: [], acceptedScope: "this question" } });
  assert.equal((await w.ownerSend()).ok, false, "a prepared card releases nothing");
  const decisionId = await w.approve(prepared);
  assert.equal((await w.ownerSend()).ok, true);
  assert.deepEqual([w.calls.create, w.calls.prompt], [1, 1]);

  w.told.facts = () => ({ ...disputed, evidence: [{ id: "note", revision: "2" }] });
  assert.equal((await w.ownerSend()).ok, false);
  assert.equal(w.calls.create, 1);

  w.told.facts = () => disputed;
  w.hooks.onCreate = async () => assert.equal((await w.controls.withdrawDecision({ decisionId, reportedBy: "owner" })).ok, true);
  assert.equal((await w.ownerSend()).ok, false);
  assert.deepEqual([w.calls.create, w.calls.prompt], [2, 1], "the session opened but the prompt was stopped");
  w.hooks.onCreate = () => {};
  assert.equal((await w.ownerSend()).ok, false);
  assert.equal(w.calls.create, 2);
});

test("one approval allows one exact exposure", async t => {
  const w = await world(t), commits = [];
  await w.activate("turn-1");
  let current = "r1";
  w.told.facts = ({ stage }) => stage !== "exposure" ? {} : { destinations: [{ id: "site", currentRevision: current }],
    custody: { claims: [{ resource: "site/page", holder: "main", state: "held", generation: 1, currentGeneration: 1 }], dirty: [] } };
  const operation = id => ({ id, destination: "site", name: "publish", target: "site/page", observedRevision: "r1" });
  const expose = (id, commit = () => ({ applied: true, evidenceRef: "receipt" })) =>
    w.controls.expose({ taskId: "parent", operation: operation(id), commit: () => { commits.push(id); return commit(); } });
  const prepare = id => w.controls.prepareDecision({ taskId: "parent", type: "operation_authority", operation: operation(id), disclosed,
    fields: { missingCoverage: [], acceptedScope: "this operation" } });

  assert.equal((await expose("one")).code, "council_exposure_held");
  await w.approve(await prepare("one"));
  assert.equal((await expose("other")).ok, false);
  assert.deepEqual(commits, []);
  assert.deepEqual(await expose("one"), { ok: true, settled: true });
  assert.equal((await expose("one")).ok, false);
  assert.deepEqual(commits, ["one"]);

  await w.approve(await prepare("two"));
  current = "r2";
  assert.equal((await expose("two")).ok, false);
  current = "r1";
  assert.deepEqual(commits, ["one"]);

  await w.approve(await prepare("three"));
  assert.equal((await expose("three", () => { throw new Error("connection lost"); })).code, "council_effect_uncertain");
  assert.equal((await expose("three")).ok, false);
  assert.deepEqual(commits, ["one", "three"]);

  // The owner withdraws while the effect is being applied, and the effect does not wait for that.
  const decisionId = await w.approve(await prepare("four"));
  let withdrawal = null;
  assert.deepEqual(await expose("four", () => {
    withdrawal = w.controls.withdrawDecision({ decisionId, reportedBy: "owner" });
    return { applied: true, evidenceRef: "receipt" };
  }), { ok: true, settled: true });
  assert.equal((await withdrawal).ok, true);
  assert.equal((await expose("four")).ok, false, "the withdrawn approval is not used again");
  assert.deepEqual(commits, ["one", "three", "four"]);
  assert.equal((await prepare("four")).ok, true, "no unsettled use is left behind");
});

test("a critique direction is written to the record once", async t => {
  const w = await world(t), proposal = { id: "plan", version: "1", digest: "d".repeat(64) };
  await w.activate("turn-1");
  w.told.facts = () => ({ proposal });
  const decisionId = await w.approve(await w.controls.prepareDecision({ taskId: "parent", type: "critique_direction", disclosed,
    fields: { proposal, action: "stop", missingCoverage: [], acceptedScope: "this plan" } }));
  assert.equal(Boolean(w.attempts.snapshot().records[0].stopped), false);
  assert.deepEqual(await w.controls.applyDecision({ decisionId }), { ok: true, applied: 1 });
  const [{ stopped, revision }] = w.attempts.snapshot().records;
  assert.equal(Boolean(stopped), true);
  assert.equal((await w.controls.applyDecision({ decisionId })).ok, false);
  assert.equal(w.attempts.snapshot().records[0].revision, revision);
});

test("a queued message held at its claim is delivered once after a retry", async t => {
  const w = await world(t), childId = (await w.ownerSend()).json.childId, gate = Promise.withResolvers(), entered = Promise.withResolvers();
  await w.activate("turn-1");
  w.hooks.onPrompt = text => { if (text.includes("First")) { entered.resolve(); return gate.promise; } return undefined; };
  const first = w.codexSend("turn-1", "call-1", childId, "First");
  await entered.promise;
  const second = w.codexSend("turn-1", "call-2", childId, "Second");
  try {
    await until(async () => (await fs.readdir(path.join(w.rootDir, "follow-up-queues", childId)).catch(() => [])).some(name => name.endsWith(".json")));
    w.told.facts = ({ view }) => view?.route === "EP07" ? disputed : {};
  } finally { gate.resolve(); }
  await Promise.all([first, second]);
  await until(() => w.seen.includes("EP07"));
  assert.equal(w.calls.prompt, 2);
  w.told.facts = () => ({});
  assert.equal((await w.controls.retryQueue(childId)).ok, true);
  await until(() => w.calls.prompt === 3);
  await w.controls.retryQueue(childId);
  await until(() => w.usage("calls")[1] === 0);
  assert.deepEqual([w.calls.prompt, w.usage("calls")], [3, [3, 0, 0]]);
});

test("one total for a turn and its steer is charged once under the shared ceiling", async t => {
  const gate = Promise.withResolvers(), entered = Promise.withResolvers();
  const w = await world(t, { adapter: calls => ({ turnControls: () => ({ steer: true, interrupt: true }), cancelTurn: async () => ({ sent: false }),
    steerMessage: async request => { await request.assertPromptRouteNotPaused(); calls.steer += 1; return { steered: true }; } }) });
  w.told.facts = () => ({ ledgerIds: [] });
  const resumed = await w.ownerSend({ resumeChildId: await w.seedClosed(), message: "Setup" });
  assert.equal(resumed.ok, true);
  const scope = { conversationId: "parent", childId: resumed.json.childId };
  w.told.facts = ({ view }) => view?.route === "STEER" ? { ledgerIds: ["shared", "steers"], maxSpend: 2 } : { ledgerIds: ["shared"], maxSpend: 8 };
  w.hooks.onPrompt = () => { entered.resolve(); return gate.promise; };
  const turn = w.host.sendGrantedFollowUp({ ...scope, message: "Work", idempotencyKey: "work" });
  try {
    await entered.promise;
    const { messageId } = (await w.host.read(scope)).json.child.turnControls;
    const steered = await w.host.sendGrantedFollowUp({ ...scope, message: "Adjust", idempotencyKey: "steer", steerTurnMessageId: messageId });
    assert.equal(steered.json?.steered, true);
  } finally { gate.resolve(); }
  assert.equal((await turn).ok, true);
  w.hooks.onPrompt = () => {};
  assert.deepEqual([w.usage("shared"), w.usage("steers")], [[0, 0, 10], [0, 0, 2]]);

  const covers = w.attempts.snapshot().records[0].attempts.filter(item => item.ledgers.includes("shared")).map(item => item.id);
  assert.equal(covers.length, 2);
  const report = cost => { w.captured.cost = { reportId: "bill", ...cost }; return w.controls.reportCost({ taskId: "parent" }); };
  assert.equal((await report({ total: 9, covers, proven: true })).ok, true);
  assert.deepEqual([w.usage("shared"), w.usage("steers")], [[9, 0, 0], [0, 0, 2]]);
  assert.equal((await report({ total: 9, covers, proven: true })).changed, false);
  assert.equal((await report({ shares: [7, 2] })).ok, true);
  assert.equal((await report({ shares: [7, 2] })).changed, false);
  assert.deepEqual([w.usage("shared"), w.usage("steers")], [[9, 0, 0], [2, 0, 0]]);

  w.told.facts = () => ({ ledgerIds: ["shared"], maxSpend: 2 });
  assert.equal((await w.ownerSend()).code, "council_admission_refused");
  w.told.facts = () => ({ ledgerIds: ["shared"], maxSpend: 1 });
  assert.equal((await w.ownerSend()).ok, true);
});

test("an uncertain prompt blocks completion", async t => {
  const w = await world(t);
  w.hooks.onPrompt = () => { throw new Error("connection lost"); };
  await w.ownerSend();
  await w.activate("turn-1");
  const held = await w.verify();
  assert.equal(held.ok, false);
  assert.ok(held.hold.blocking.includes("G04.a:uncertain"));
});

test("without an activation the factory is inert, and production does not load it", async t => {
  const w = await world(t, { active: false });
  assert.equal((await w.ownerSend()).ok, true);
  assert.deepEqual([w.seen.length, w.controls.status().active], [0, false]);
  for (const action of ["openTask", "openInput", "integrate"]) assert.equal((await w.controls[action]({})).code, "council_boundary_unsupported");
  const source = name => fs.readFile(new URL(name, import.meta.url), "utf8"), file = "host-council-integration.mjs";
  assert.equal((await source("./host-child-task-service.mjs")).includes(file), false);
  for (const name of ["./feature.json", "./host-codex-runtime.mjs", "./host-deepseek-runtime.mjs"]) assert.equal((await source(name)).includes(file), true);
});

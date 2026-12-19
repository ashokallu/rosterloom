// Council checks on the launch, transfer, checkout, compaction, Autopilot, reopen and repair routes,
// through the real host service. Adapters are controlled fixtures: no provider is contacted.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createChildTaskStore } from "./child-task-store-v2.mjs";
import { createRecord } from "./council-judgment.mjs";
import { createAcpChildTaskHost } from "./host-child-task-service.mjs";
import { createAttemptStore } from "./host-council-attempts.mjs";
import { loadProjectCouncilDefaults } from "./host-council-defaults.mjs";
import { isolatedActivation } from "./host-council-policy.mjs";
import { createCouncilRoutes } from "./host-council-routes.mjs";
import { createReuseFixture } from "./host-isolated-worktree-reuse.fixture.mjs";

const GIT = "/usr/bin/git";
const modelOptions = [{ id: "test-model", label: "Test model", effortOptions: [{ id: "high", label: "High" }], contextLimit: 256000 }];
const configFor = kind => ({ kind, modelId: "test-model", effortId: "high", runtimeRevision: "a".repeat(64),
  catalogRevision: createHash("sha256").update(JSON.stringify(modelOptions)).digest("hex") });
const established = { request: { outcome: "investigate", newAllocation: false, objective: "question" }, operation: { destination: null, performs: [] },
  evidence: [], disputes: [], repair: null, reliance: { candidate: false, evidence: [], proposal: null, premises: [] } };
const uncertain = { deliveries: [{ id: "earlier", state: "uncertain" }] };
const on = route => view => view.route === route;

async function until(check, what) {
  for (let tries = 0; tries < 1000; tries += 1) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail(`not reached: ${what}`);
}
// A refused send has no later event to wait for, so give a wrongly sent prompt time to appear.
const quiet = () => new Promise(resolve => setTimeout(resolve, 100));
const succeeded = (result, what) => assert.equal(result.ok, true, `${what}: ${result.code ?? "no code"}`);

/** Real Council routes over a real attempt store. `hold` selects the checks that see an unresolved delivery. */
function council() {
  const control = { hold: null, beforeWorkspace: null }, seen = [], workspace = [];
  const attempts = createAttemptStore({ records: [createRecord({ id: "parent", newDecision: true }).record],
    ledgers: [{ id: "calls", unit: "calls", limit: 10, actual: 0, reserved: 0, uncertain: 0, revision: 0 }] });
  const routes = createCouncilRoutes({ activation: isolatedActivation({ mode: "enforce" }), store: attempts,
    lookup: () => ({ ok: true, trusted: true, overlay: null, acceptance: { known: true, accepted: false } }),
    hooks: { lifecycle: () => ({ ledgerIds: ["calls"] }),
      facts: view => { seen.push(view.route); return { ...established, ...(control.hold?.(view) ? uncertain : {}) }; } } });
  // Observes the checkout check. The answer is always the real one.
  const councilRoutes = { ...routes, assertWorkspace(request) {
    control.beforeWorkspace?.(request);
    const refusal = routes.assertWorkspace(request);
    workspace.push(refusal === null ? "allowed" : "held");
    return refusal;
  } };
  const usage = () => {
    const { actual, reserved, uncertain: unknown } = attempts.read({ recordId: "parent", ledgerIds: ["calls"] }).ledgers[0];
    return [actual, reserved, unknown];
  };
  const charged = count => until(() => JSON.stringify(usage()) === JSON.stringify([count, 0, 0]), `${count} settled calls`);
  return { control, seen, workspace, councilRoutes, usage, charged };
}

function register(host, kind, { target, ready = () => true, sessionClosed = false, extra = {} }) {
  const calls = { create: 0, prompts: [] }, config = configFor(kind);
  host.registerAgentAdapter({ kind, label: `Fixture ${kind}`, resumeNeedsSessionHome: false,
    readOnlyRole: { roleId: "readonly" }, worktreeRole: { roleId: "worktree" },
    readinessCheck: async () => ({ eligible: ready(), status: ready() ? "ready" : "unavailable", expectedVersion: "1", installedVersion: "1",
      expectedCliVersion: "1", installedCliVersion: "1", runtimeIdentityVerified: true, confinementVerified: true,
      runtimeRevision: config.runtimeRevision, catalogRevision: config.catalogRevision, modelOptions,
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => ({ target }),
    createSession: async ({ childId }) => {
      calls.create += 1;
      return { sessionId: `session-${childId}`, connectionId: `connection-${childId}`, jobId: `job-${childId}`, provider: kind, model: "test-model" };
    },
    sendMessage: async ({ text, sessionId, jobId, assertPromptRouteNotPaused }) => {
      await assertPromptRouteNotPaused();
      calls.prompts.push({ text, sessionId });
      return { turnComplete: true, sessionClosed, cleanupComplete: true, nextJobId: `${jobId}-next`,
        messages: [{ messageId: `${kind}-${calls.prompts.length}`, actor: "agent", text: "answer" }] };
    },
    cancel: async ({ jobId }) => ({ cancelled: true, reconciled: true, jobId, descendants: [] }),
    shutdown: async () => ({ confirmedEmpty: true }), ...extra });
  return calls;
}

/** The shared reuse fixture, with its host stopped before the fixture deletes its folder. */
async function reuseFixture(t, c) {
  let fx = null;
  t.after(() => fx?.host.shutdown());
  fx = await createReuseFixture(t, { councilRoutes: c.councilRoutes });
  return fx;
}

async function scratch(t, name) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), name));
  const hosts = [];
  // After-hooks run in registration order, so one hook stops the host before its folder goes.
  t.after(async () => {
    for (const host of hosts) await host.shutdown();
    await fs.rm(root, { recursive: true, force: true });
  });
  return { root, owns: host => { hosts.push(host); return host; } };
}

/** One read-only agent in a task without a project. */
async function plainWorld(t, kind, extra) {
  const { root: rootDir, owns } = await scratch(t, "council-routes-"), c = council(), agentConfig = configFor(kind);
  const host = owns(createAcpChildTaskHost({ rootDir, storeFactory: createChildTaskStore, councilRoutes: c.councilRoutes }));
  const calls = register(host, kind, { target: rootDir, extra });
  async function ownerSend(request) {
    const full = { conversationId: "parent", agentKind: kind, targetMode: "read-only", acknowledgedDirectBranch: false, agentConfig, ...request };
    const granted = await host.commitOwnerDirectSend(full);
    succeeded(granted, "owner authorization");
    return host.send({ ...full, ownerDirectToken: granted.json.ownerDirectToken });
  }
  async function launch() {
    const started = await ownerSend({ message: "First question" });
    succeeded(started, "launch");
    await c.charged(1);
    return started.json.childId;
  }
  return { ...c, rootDir, host, agentConfig, calls, ownerSend, launch };
}

/** Two ranked read-only investigators in a committed project. */
async function projectWorld(t) {
  const { root, owns } = await scratch(t, "council-transfer-"), c = council();
  const projectRoot = path.join(root, "project"), rootDir = path.join(root, "state"), folder = path.join(projectRoot, ".codex-council");
  const kinds = ["muse", "pi"], roleNames = ["investigator", "planner", "architect", "workhorse", "critic", "code-reviewer"];
  const seat = agent => ({ agent, model: "test-model", "reasoning-effort": "high" });
  const roles = Object.fromEntries(roleNames.map(role => [role, role === "investigator"
    ? { quorum: 1, width: 2, seats: kinds.map((kind, index) => ({ ...seat(kind), rank: (index + 1) * 10 })) }
    : { quorum: 1, width: 1, seats: [seat(["critic", "code-reviewer"].includes(role) ? "pi" : "muse")] }]));
  await fs.mkdir(folder, { recursive: true });
  await fs.writeFile(path.join(folder, "config.jsonc"), JSON.stringify({ version: 2, roles }));
  for (const name of ["principles", ...roleNames]) await fs.writeFile(path.join(folder, `${name}.md`), `# ${name}\n`);
  const git = (...args) => execFileSync(GIT, ["-C", projectRoot, "-c", "core.hooksPath=/dev/null", ...args], { encoding: "utf8" });
  git("init", "-q", "-b", "main");
  git("add", ".");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "initial");

  const host = owns(createAcpChildTaskHost({ rootDir, storeFactory: createChildTaskStore, councilRoutes: c.councilRoutes }));
  const ready = { muse: true, pi: true };
  const calls = Object.fromEntries(kinds.map(kind => [kind, register(host, kind, { target: projectRoot, ready: () => ready[kind], sessionClosed: true })]));
  const { turnPolicy } = await loadProjectCouncilDefaults({ projectRoot });
  const selection = { conversationId: "parent", projectRoot, agentKinds: kinds, agentConfigs: kinds.map(configFor),
    councilPreferences: { version: 1, revision: turnPolicy.revision, rankWorkhorses: false,
      parallelAgents: Object.fromEntries(roleNames.map(role => [role, role === "investigator" ? 1 : 0])) } };
  const prepared = await host.prepareGrant(selection);
  succeeded(prepared, "grant preparation");
  succeeded(await host.grantCommit({ ...selection, threadId: "parent", turnId: "turn", intentId: prepared.json.intentId }), "grant");

  let call = 0;
  const origin = () => ({ conversationId: "parent", sourceThreadId: "parent", sourceTurnId: "turn", sourceHostId: "local", sourceCallId: `call-${call += 1}` });
  const assignment = { councilRole: "investigator", phaseId: "phase-1", sourceRevision: "revision-1" };
  const launch = () => host.codexSend({ ...origin(), agentKind: "muse", modelId: "test-model", effortId: "high", message: "Inspect the issue", ...assignment });
  const receipts = async () => (await fs.readdir(path.join(rootDir, "transfers")).catch(() => [])).filter(name => name.endsWith(".json"));
  return { ...c, host, ready, calls, origin, assignment, launch, receipts };
}

test("EP01: a held Council launch contacts nobody; a lawful one starts one investigator", async t => {
  const w = await projectWorld(t);
  w.control.hold = on("EP01");
  const held = await w.launch();
  assert.equal(held.ok, false);
  assert.equal(held.code, "council_admission_held");
  await quiet();
  assert.equal(w.calls.muse.create + w.calls.pi.create, 0);
  assert.equal(w.calls.muse.prompts.length + w.calls.pi.prompts.length, 0);
  assert.deepEqual(w.usage(), [0, 0, 0]);

  w.control.hold = null;
  succeeded(await w.launch(), "lawful Council launch");
  await w.charged(1);
  assert.deepEqual([w.calls.muse.create, w.calls.muse.prompts.length, w.calls.pi.create], [1, 1, 0]);
});

test("EP11: a read-only transfer is checked before its receipt and again before dispatch", async t => {
  const w = await projectWorld(t);
  const source = await w.launch();
  succeeded(source, "source launch");
  await w.charged(1);
  const read = await w.host.codexRead({ ...w.origin(), childId: source.json.childId });
  succeeded(read, "source read");
  w.ready.muse = false;
  const prepare = () => w.host.codexPrepareTransfer({ ...w.origin(), ...w.assignment, sourceChildId: source.json.childId,
    expectedHistoryHead: read.json.child.historyHead, idempotencyKey: "transfer-1", objective: "Finish the inspection", acceptance: "Return evidence" });
  const untouched = () => {
    assert.deepEqual([w.calls.muse.create, w.calls.muse.prompts.length], [1, 1]);
    assert.deepEqual([w.calls.pi.create, w.calls.pi.prompts.length], [0, 0]);
    assert.deepEqual(w.usage(), [1, 0, 0]);
  };

  w.control.hold = on("EP11");
  const heldPrepare = await prepare();
  assert.equal(heldPrepare.ok, false);
  assert.equal(heldPrepare.code, "council_admission_held");
  assert.equal(heldPrepare.council.route, "EP11");
  assert.equal((await w.receipts()).length, 0, "a held transfer writes no receipt");
  untouched();

  w.control.hold = null;
  const prepared = await prepare();
  succeeded(prepared, "lawful transfer preparation");
  assert.equal(prepared.json.destination.agentKind, "pi");
  assert.equal((await w.receipts()).length, 1);
  untouched();

  const dispatch = () => w.host.codexDispatchTransfer({ ...w.origin(), transferId: prepared.json.transferId });
  w.control.hold = on("EP11");
  const heldDispatch = await dispatch();
  assert.equal(heldDispatch.ok, false);
  assert.equal(heldDispatch.code, "council_admission_held");
  await quiet();
  untouched();

  w.control.hold = null;
  succeeded(await dispatch(), "the same transfer after the hold");
  await w.charged(2);
  assert.deepEqual([w.calls.pi.create, w.calls.pi.prompts.length], [1, 1]);
  assert.deepEqual([w.calls.muse.create, w.calls.muse.prompts.length], [1, 1], "the source is not prompted again");
});

test("EP11: reopening a cancelled session needs its own admission", async t => {
  const w = await plainWorld(t, "test-agent"), childId = await w.launch();
  succeeded(await w.host.cancel({ conversationId: "parent", childId }), "cancel");
  const reopen = () => w.ownerSend({ reopenChildId: childId, label: "Replacement", message: "Continue in a new session" });

  w.control.hold = on("EP11");
  const held = await reopen();
  assert.equal(held.ok, false);
  assert.equal(held.code, "council_admission_held");
  await quiet();
  assert.deepEqual([w.calls.create, w.calls.prompts.length], [1, 1]);
  assert.deepEqual(w.usage(), [1, 0, 0]);

  w.control.hold = null;
  const reopened = await reopen();
  succeeded(reopened, "lawful reopen");
  assert.notEqual(reopened.json.childId, childId);
  await w.charged(2);
  assert.deepEqual([w.calls.create, w.calls.prompts.length], [2, 2]);
});

test("EP05: an isolated launch creates its checkout only after both checks pass", async t => {
  const modes = ["held at admission", "held at the checkout", "message changed at the checkout", "lawful"];
  for (const folder of [null, "src"]) for (const mode of modes) await t.test(`${folder ? "project folder" : "whole project"}: ${mode}`, async t => {
    const c = council(), fx = await reuseFixture(t, c);
    if (folder) {
      const selection = { ...fx.selection, agentConfigs: fx.selection.agentConfigs.map(config =>
        config.kind === "muse" ? { ...config, projectFolder: folder } : config) };
      const prepared = await fx.host.prepareGrant(selection);
      succeeded(prepared, "folder grant preparation");
      succeeded(await fx.host.grantCommit({ ...selection, threadId: "parent", turnId: "turn", intentId: prepared.json.intentId }), "folder grant");
    }
    if (mode === "held at admission") c.control.hold = on("EP05");
    // Admission passes; the fact changes just before the checkout is created.
    if (mode === "held at the checkout") c.control.beforeWorkspace = () => { c.control.hold = on("EP05"); };
    // The host's own framing is accepted; text added after it is not.
    if (mode.startsWith("message")) c.control.beforeWorkspace = request => { request.message = `Added later. ${request.message}`; };
    const sent = await fx.invokeNativeSend({ agentKind: "muse", modelId: fx.museSeat.model, intentId: "isolated-launch",
      writeScope: { prefixes: [folder ? "app.js" : "."] }, message: "Write in an isolated checkout." });
    const phase = name => fx.observedSessions.filter(row => row.phase === name).length;
    const checkouts = async () => (await fs.readdir(path.join(fx.source, "tmp/worktrees")).catch(() => [])).filter(name => name.startsWith("ct_"));
    assert.ok(c.seen.includes("EP05"));
    if (mode === "lawful") {
      assert.equal(sent.ok, true, sent.body?.code);
      await c.charged(1);
      assert.deepEqual(await checkouts(), [sent.body.childId]);
      assert.deepEqual(c.workspace, ["allowed"]);
      assert.deepEqual([phase("createSession"), phase("sendMessage")], [1, 1]);
      return;
    }
    assert.equal(sent.ok, false);
    await quiet();
    assert.deepEqual(c.workspace, mode === "held at admission" ? [] : ["held"]);
    assert.equal((await checkouts()).length, 0);
    assert.deepEqual([phase("createSession"), phase("sendMessage")], [0, 0]);
    assert.deepEqual(c.usage(), [0, 0, 0]);
  });
});

test("EP10: workspace repair has its own admission, and a held repair also stops the original message", async t => {
  for (const mode of ["held", "lawful"]) await t.test(mode, async t => {
    const c = council(), fx = await reuseFixture(t, c);
    const prompts = [], original = "Continue the authorized work after preparation.";
    const isRepair = prompt => prompt.text.startsWith("Workspace repair only.");
    let worktree, sourceHead;
    const inWorktree = (...args) => execFileSync(GIT, ["-C", worktree, "-c", "core.hooksPath=/dev/null", ...args], { encoding: "utf8" }).trim();
    fx.sessionHooks.museSend = async req => {
      worktree = req.target;
      prompts.push({ text: req.text, sessionId: req.sessionId });
      const overlap = path.join(worktree, "p00-overlap.txt");
      if (prompts.length === 1) await fs.writeFile(overlap, "retained local work\n");
      if (isRepair(req)) {
        await fs.writeFile(path.join(worktree, "p00-retained.txt"), await fs.readFile(overlap));
        await fs.rm(overlap);
        inWorktree("merge", "--ff-only", sourceHead);
      }
      return { turnComplete: true, sessionClosed: false, cleanupComplete: true, nextJobId: req.jobId,
        messages: [{ actor: "agent", messageId: `repair-${prompts.length}`, text: "Fixture turn complete." }] };
    };
    const common = { agentKind: "muse", modelId: fx.museSeat.model, writeScope: { prefixes: ["."] } };
    const start = await fx.invokeNativeSend({ ...common, intentId: "repair-start", message: "Establish the retained writer." });
    assert.equal(start.ok, true, start.body?.code);
    await c.charged(1);

    await fs.writeFile(path.join(fx.source, "p00-overlap.txt"), "updated source work\n");
    fx.git("add", "p00-overlap.txt");
    fx.git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "conflicting source work");
    sourceHead = fx.git("rev-parse", "HEAD");
    if (mode === "held") c.control.hold = on("EP10");
    const sent = await fx.invokeNativeSend({ ...common, childId: start.body.childId, originHead: sourceHead, sourceRevision: sourceHead,
      intentId: "repair-original", message: original });

    assert.ok(c.seen.includes("EP10"), "the repair was evaluated on its own route");
    if (mode === "held") {
      assert.equal(sent.ok, false);
      await quiet();
      assert.equal(prompts.length, 1, "neither the repair nor the original message was sent");
      assert.equal(await fs.readFile(path.join(worktree, "p00-overlap.txt"), "utf8"), "retained local work\n");
      assert.ok(inWorktree("rev-parse", "HEAD") === fx.head, "the checkout did not move");
      assert.deepEqual(c.usage(), [1, 0, 0]);
    } else {
      assert.equal(sent.ok, true, sent.body?.code);
      await c.charged(3);
      assert.deepEqual(prompts.map(prompt => isRepair(prompt) ? "repair" : prompt.text === original ? "original" : "start"), ["start", "repair", "original"]);
      assert.equal(new Set(prompts.map(prompt => prompt.sessionId)).size, 1);
      assert.ok(inWorktree("rev-parse", "HEAD") === sourceHead);
    }
    assert.equal(fx.observedSessions.filter(row => row.phase === "createSession").length, 1);
  });
});

test("EP09: automatic compaction is admitted and charged separately from the work around it", async t => {
  for (const mode of ["held", "lawful"]) await t.test(mode, async t => {
    const w = await plainWorld(t, "mcode", { resumeUnsupported: true, toolNetworkIsolation: false }), childId = await w.launch();
    await createChildTaskStore({ rootDir: w.rootDir }).setStatus({ childId, status: "running", usageTokens: { agentReportedTokens: 80_000,
      agentReportedWindowTokens: 200_000, source: "acp-usage-update", observedAt: new Date().toISOString() } });
    const occupancy = await w.host.readContextOccupancy({ conversationId: "parent", childId });
    succeeded(occupancy, "occupancy");
    assert.equal(occupancy.json.autoCompactEligible, true);

    if (mode === "held") w.control.hold = on("EP09");
    succeeded(await w.host.sendGrantedFollowUp({ conversationId: "parent", childId, message: "Second question" }), "follow-up");
    const compactions = () => w.calls.prompts.filter(prompt => prompt.text === "/compact").length;
    await until(() => w.seen.includes("EP09"), "a compaction admission");
    if (mode === "held") {
      await w.charged(2);
      await quiet();
      assert.equal(compactions(), 0);
      assert.equal(w.calls.prompts.length, 2);
      assert.deepEqual(w.usage(), [2, 0, 0]);
    } else {
      await w.charged(3);
      assert.equal(compactions(), 1);
      assert.equal(w.calls.prompts.length, 3);
    }
    assert.equal(w.calls.create, 1);
  });
});

test("EP04: Autopilot sends are checked as follow-ups to the exact live session", async t => {
  const w = await plainWorld(t, "test-agent"), { host, agentConfig } = w;
  const selection = { conversationId: "parent", agentKinds: [agentConfig.kind], agentConfigs: [agentConfig] };
  const prepared = await host.prepareGrant(selection);
  succeeded(prepared, "grant preparation");
  succeeded(await host.grantCommit({ ...selection, threadId: "parent", turnId: "turn", intentId: prepared.json.intentId }), "grant");
  const childId = await w.launch();
  const choices = [{ kind: agentConfig.kind, modelId: agentConfig.modelId, effortId: agentConfig.effortId }];
  const setMode = enabled => host.setAutopilotMode({ conversationId: "parent", enabled, allowAll: false, choices,
    expectedRevision: host.readAutopilotMode({ conversationId: "parent" }).json.revision });
  succeeded(setMode(true), "Autopilot on");
  // Without the turn grant, only the owner's Autopilot choice can authorize the send.
  succeeded(await host.revokeGrant({ conversationId: "parent", threadId: "parent", turnId: "turn" }), "grant revocation");
  const send = callId => host.nativeAutopilot({ conversationId: "parent", sourceThreadId: "parent", sourceTurnId: "turn", sourceHostId: "local",
    sourceCallId: callId, action: "send", childId, message: "Continue the question" },
  { tool: "acp_autopilot", hostId: "local", threadId: "parent", turnId: "turn", callId,
    assertCurrent() {}, assertCheckout: async () => {}, assertSource: async () => {} }, []);

  w.control.hold = view => view.route === "EP04" && view.purpose === "follow_up";
  const held = await send("autopilot-held");
  assert.equal(held.ok, false);
  assert.equal(held.code, "council_admission_held");
  assert.deepEqual([held.council.route, held.council.boundary], ["EP04", "B03"], "named as Autopilot, evaluated as a follow-up");
  await quiet();
  assert.equal(w.calls.prompts.length, 1);
  assert.deepEqual(w.usage(), [1, 0, 0]);

  w.control.hold = null;
  succeeded(await send("autopilot-lawful"), "lawful Autopilot send");
  await w.charged(2);
  assert.equal(w.calls.prompts.length, 2);
  assert.equal(new Set(w.calls.prompts.map(prompt => prompt.sessionId)).size, 1);
  assert.equal(w.calls.create, 1);

  succeeded(setMode(false), "Autopilot off");
  const checks = w.seen.length;
  assert.equal((await send("autopilot-off")).ok, false, "Council admission does not replace the Autopilot switch");
  await quiet();
  assert.equal(w.calls.prompts.length, 2);
  assert.equal(w.seen.length, checks, "the existing safeguard refuses before any Council check");
});

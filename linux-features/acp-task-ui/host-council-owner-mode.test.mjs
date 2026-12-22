// The owner's private mode for the whole application: off, observe or enforce.
//
// These are focused checks on the owner switch itself: what the config decides,
// what an unsafe config does, how the same send differs per mode, that one mode
// covers every project, that a first enablement and a fallback need no restart,
// that diagnostics are optional, and that a fault never lets a send through.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { createChildTaskStore } from "./child-task-store-v2.mjs";
import { createRecord } from "./council-judgment.mjs";
import { createAcpChildTaskHost } from "./host-child-task-service.mjs";
import { createAttemptStore } from "./host-council-attempts.mjs";
import { loadProjectCouncilDefaults } from "./host-council-defaults.mjs";
import { captureBaseline } from "./host-output-inventory.mjs";
import { currentMode, writeProductionMode } from "./host-council-mode.mjs";
import { isolatedActivation } from "./host-council-policy.mjs";
import { createProductionCouncil } from "./host-council-production.mjs";
import { createProductionCouncilRoutes } from "./host-council-production-routes.mjs";
import { createCouncilRoutes } from "./host-council-routes.mjs";

const quiet = t => t.mock.method(console, "warn", () => {});

async function rootWith(t, config = null) {
  const rootDir = await mkdtemp(path.join(tmpdir(), "council-owner-mode-"));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  if (config !== null) {
    await mkdir(path.join(rootDir, "council-production"), { mode: 0o700 });
    await writeFile(path.join(rootDir, "council-production", "config.json"), config, { mode: 0o600 });
  }
  return rootDir;
}

// A send with no live authority. The packaged rules hold it, so the mode decides
// whether that hold reaches the host.
const request = (extra = {}) => ({ actor: "codex", parentTaskId: "task", childId: null, resumeChildId: null,
  intentId: "intent-1", message: "work", agentKind: "codex-acp", ...extra });

function councilFor(rootDir) {
  const council = createProductionCouncil({ rootDir });
  return { council, routes: createProductionCouncilRoutes(council) };
}

// What the host knows of the evidence a send moves: a send with nothing moved is known none,
// and a send that moves anything the host has not recorded is unknown, never none.
const hostEvidence = request => {
  if (!request || typeof request !== "object") return undefined;
  const moves = (Array.isArray(request.inputs) ? request.inputs.length > 0 : request.inputs != null)
    || request.retainedEvidence === true || request.transfer != null || request.reopenChildId != null
    || request.attachments != null || request.evidence !== undefined;
  return moves ? undefined : [];
};

const evidenceOf = rootDir => path.join(rootDir, "council-production", "evidence");

test("the owner's private file decides the mode and nothing else does", async t => {
  quiet(t);
  for (const [config, mode] of [
    [null, "off"],
    ['{"version":1,"mode":"off"}', "off"],
    ['{"version":1,"mode":"observe"}', "observe"],
    ['{"version":1,"mode":"enforce"}', "enforce"],
  ]) {
    const rootDir = await rootWith(t, config);
    assert.equal(currentMode({ rootDir }), mode, `config ${config}`);
    const { council } = councilFor(rootDir);
    // The host stays wired whatever the mode is, so a first enablement needs no restart.
    assert.equal(council.mode(), mode, `config ${config}`);
    if (mode === "off") {
      // A host that starts with Council off writes nothing at all.
      await assert.rejects(stat(evidenceOf(rootDir)), { code: "ENOENT" });
    }
  }
});

test("an unsafe, unknown or unreadable config leaves Council off", async t => {
  quiet(t);
  for (const config of ['{"version":1,"mode":"enforce","extra":true}', '{"version":1,"mode":"enforce","mode":"observe"}',
    '{"version":1,"mode":"strict"}', '{"version":3,"mode":"enforce"}', "not json", '{"version":2,"mode":"enforce"}']) {
    const rootDir = await rootWith(t, config);
    assert.equal(currentMode({ rootDir }), "off", `config ${config}`);
    const { council, routes } = councilFor(rootDir);
    assert.equal(council.mode(), "off", `config ${config}`);
    // Nothing is checked and nothing is recorded while the mode is off.
    assert.equal(await routes.admit(request()), null);
    await assert.rejects(stat(evidenceOf(rootDir)), { code: "ENOENT" });
  }
  // A file that is not private is not the owner's request.
  const shared = await rootWith(t, '{"version":1,"mode":"enforce"}');
  await chmod(path.join(shared, "council-production", "config.json"), 0o644);
  assert.equal(currentMode({ rootDir: shared }), "off");
  assert.equal(councilFor(shared).council.mode(), "off");
  // A symlink is never followed, so it cannot point the host at another file.
  const linked = await rootWith(t, '{"version":1,"mode":"observe"}');
  await rm(path.join(linked, "council-production", "config.json"));
  await writeFile(path.join(linked, "target.json"), '{"version":1,"mode":"enforce"}', { mode: 0o600 });
  await symlink(path.join(linked, "target.json"), path.join(linked, "council-production", "config.json"));
  assert.equal(currentMode({ rootDir: linked }), "off");
  assert.equal(councilFor(linked).council.mode(), "off");
});

test("the same send is observed under observe and held under enforce", async t => {
  quiet(t);
  const observed = await rootWith(t, '{"version":1,"mode":"observe"}');
  const { routes: watched } = councilFor(observed);
  assert.equal(await watched.admit(request()), null);
  assert.equal(watched.observeOnly, true);

  const enforced = await rootWith(t, '{"version":1,"mode":"enforce"}');
  const { routes: held } = councilFor(enforced);
  const refusal = await held.admit(request());
  assert.ok(refusal, "the enforcing host must be told");
  assert.equal(refusal.ok, false);
  assert.equal(refusal.delivery, "not-dispatched");
  assert.equal(refusal.council.mode, "enforce");
  assert.equal(held.observeOnly, false);
});

test("one mode covers every project and no project can widen it", async t => {
  quiet(t);
  const rootDir = await rootWith(t, '{"version":1,"mode":"enforce"}');
  const { routes } = councilFor(rootDir);
  for (const projectRoot of [null, "/synthetic/project", "/synthetic/other"]) {
    const refusal = await routes.admit(request({ projectRoot, intentId: `intent-${projectRoot ?? "none"}` }));
    assert.ok(refusal, `project ${projectRoot}`);
    assert.equal(refusal.council.mode, "enforce");
  }
  // A request cannot ask for a wider mode, and a project file cannot either.
  const asking = await routes.admit(request({ mode: "observe", councilMode: "observe", activation: { mode: "observe" } }));
  assert.ok(asking);
  assert.equal(asking.council.mode, "enforce");
});

test("a live fallback needs no restart and the decision in flight stays", async t => {
  quiet(t);
  const rootDir = await rootWith(t, '{"version":1,"mode":"enforce"}');
  const { council, routes } = councilFor(rootDir);
  const held = await routes.admit(request());
  assert.ok(held);
  const answer = { ...held };

  // The owner falls back to observation: the next send is observed, not held.
  assert.equal(writeProductionMode({ rootDir, mode: "observe" }), "observe");
  assert.equal(council.mode(), "observe");
  assert.equal(routes.observeOnly, true);
  assert.equal(await routes.admit(request({ intentId: "intent-2" })), null);

  // And off: nothing is checked and nothing is recorded.
  assert.equal(writeProductionMode({ rootDir, mode: "off" }), "off");
  assert.equal(council.mode(), "off");
  assert.equal(await routes.admit(request({ intentId: "intent-3" })), null);

  // The decision already made is unchanged by the fallback.
  assert.deepEqual(held, answer);
  assert.equal(held.council.mode, "enforce");

  // Enforcement can be asked for again without a restart.
  assert.equal(writeProductionMode({ rootDir, mode: "enforce" }), "enforce");
  const again = await routes.admit(request({ intentId: "intent-4" }));
  assert.ok(again);
  assert.equal(again.council.mode, "enforce");
});

test("unusable diagnostics leave enforcement effective and write nothing there", async t => {
  quiet(t);
  const rootDir = await rootWith(t, '{"version":1,"mode":"enforce"}');
  // The evidence path is occupied by a regular file.
  const occupied = path.join(rootDir, "council-production", "evidence");
  await writeFile(occupied, "occupied");
  const { council, routes } = councilFor(rootDir);
  assert.equal(council.mode(), "enforce");
  const refusal = await routes.admit(request());
  assert.ok(refusal);
  assert.equal(refusal.council.mode, "enforce");
  // Nothing was written there, and no other file appeared beside the config.
  assert.equal(await readFile(occupied, "utf8"), "occupied");
  assert.deepEqual((await readdir(path.join(rootDir, "council-production"))).sort(), ["config.json", "evidence"]);
});

// The real host, with the real production wiring. The mode decides whether the
// send reaches the provider, and the host's own checks keep running either way.
const modelOptions = [{ id: "test-model", label: "Test model", effortOptions: [{ id: "high", label: "High" }] }];
const agentConfig = { kind: "test-agent", modelId: "test-model", effortId: "high", runtimeRevision: "a".repeat(64),
  catalogRevision: createHash("sha256").update(JSON.stringify(modelOptions)).digest("hex") };

async function hostWorld(t, mode) {
  const rootDir = await rootWith(t, mode === null ? null : JSON.stringify({ version: 1, mode }));
  const projectRoot = await mkdtemp(path.join(tmpdir(), "council-owner-proj-"));
  t.after(() => rm(projectRoot, { recursive: true, force: true }));
  const git = (...args) => execFileSync("/usr/bin/git", ["-C", projectRoot, "-c", "core.hooksPath=/dev/null", ...args], { encoding: "utf8" });
  git("init", "-q", "-b", "main");
  await writeFile(path.join(projectRoot, "README.md"), "# fixture\n");
  git("add", ".");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "initial");

  const calls = { create: 0, prompt: 0 };
  const councilRoutes = createProductionCouncilRoutes(createProductionCouncil({ rootDir }));
  const host = createAcpChildTaskHost({ rootDir, storeFactory: createChildTaskStore, councilRoutes });
  t.after(async () => { await host.shutdown(); await rm(rootDir, { recursive: true, force: true }); });
  const session = childId => ({ sessionId: `session-${childId}`, connectionId: "connection", jobId: "job",
    provider: "test-agent", model: "test-model" });
  host.registerAgentAdapter({ kind: "test-agent", label: "Test agent", resumeNeedsSessionHome: false,
    preparedInputs: true,
    readOnlyRole: { roleId: "readonly" }, worktreeRole: { roleId: "worktree" },
    readinessCheck: async () => ({ eligible: true, status: "ready", expectedVersion: "1", installedVersion: "1",
      expectedCliVersion: "1", installedCliVersion: "1", runtimeIdentityVerified: true, confinementVerified: true,
      runtimeRevision: agentConfig.runtimeRevision, modelOptions,
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => ({ target: projectRoot }),
    createSession: async ({ childId }) => { calls.create += 1; return session(childId); },
    resumeSession: async ({ childId, sessionId }) => ({ ...session(childId), sessionId, resumed: true }),
    loadSession: async ({ childId, sessionId }) => ({ ...session(childId), sessionId, loaded: true }),
    sendMessage: async ({ assertPromptRouteNotPaused }) => {
      await assertPromptRouteNotPaused();
      calls.prompt += 1;
      return { turnComplete: true, sessionClosed: false, cleanupComplete: true, nextJobId: `next-${calls.prompt}`,
        messages: [{ messageId: "reply", actor: "agent", text: "answer" }] };
    },
    cancel: async () => ({ cancelled: true, reconciled: true, jobId: "job", descendants: [] }),
    shutdown: async () => ({ confirmedEmpty: true }) });
  const send = async (extra = {}) => {
    const isWrite = extra.targetMode === "isolated-worktree";
    const ask = { conversationId: "parent", agentKind: "test-agent", targetMode: "read-only",
      acknowledgedDirectBranch: false, agentConfig, message: "Do the work",
      ...(isWrite ? { sourceCheckout: projectRoot } : { projectRoot }), ...extra };
    const granted = await host.commitOwnerDirectSend(ask);
    assert.equal(granted.ok, true, granted.error ?? granted.code);
    return host.send({ ...ask, ownerDirectToken: granted.json.ownerDirectToken });
  };
  return { calls, send, host, rootDir, projectRoot };
}

test("the real dispatch gate allows confined reads and isolated writes and holds unclassified inputs under enforce", async t => {
  quiet(t);
  const enforced = await hostWorld(t, "enforce");
  // Ordinary authorized owner-direct read-only launch and follow-up both pass enforce.
  const read = await enforced.send();
  assert.equal(read.ok, true, read.error ?? read.code);
  assert.deepEqual(enforced.calls, { create: 1, prompt: 1 });
  const followUp = await enforced.send({ childId: read.json.childId, message: "Follow-up read" });
  assert.equal(followUp.ok, true, followUp.error ?? followUp.code);
  assert.deepEqual(enforced.calls, { create: 1, prompt: 2 });

  // Confined isolated-worktree launch and active follow-up also pass enforce.
  const iso = await enforced.send({ targetMode: "isolated-worktree" });
  assert.equal(iso.ok, true, iso.error ?? iso.code);
  assert.deepEqual(enforced.calls, { create: 2, prompt: 3 });
  const isoFollowUp = await enforced.send({ targetMode: "isolated-worktree", childId: iso.json.childId, message: "Continue isolated edit" });
  assert.equal(isoFollowUp.ok, true, isoFollowUp.error ?? isoFollowUp.code);
  assert.deepEqual(enforced.calls, { create: 2, prompt: 4 });

  // Unclassified staged inputs hold under enforce and never contact the provider.
  const staged = id => ({ targetMode: "isolated-worktree", intentId: id, writeScope: { prefixes: ["README.md"] },
    inputs: [{ source: "README.md", destination: "README.md", purpose: "working-baseline" }] });
  const held = await enforced.send(staged("inputs-1"));
  assert.equal(held.ok, false);
  assert.equal(held.code, "council_admission_held");
  assert.equal(held.delivery, "not-dispatched");
  assert.deepEqual(enforced.calls, { create: 2, prompt: 4 });

  const watched = await hostWorld(t, "observe");
  const sent = await watched.send(staged("inputs-obs"));
  assert.equal(sent.ok, true, sent.error ?? sent.code);
  assert.deepEqual(watched.calls, { create: 1, prompt: 1 });
});

test("a first enablement and live rollback need no restart, and nothing is written while the mode is off", async t => {
  quiet(t);
  const { calls, send, rootDir } = await hostWorld(t, null);
  const staged = id => ({ targetMode: "isolated-worktree", intentId: id, writeScope: { prefixes: ["README.md"] },
    inputs: [{ source: "README.md", destination: "README.md", purpose: "working-baseline" }] });
  // The host runs without Council, and the diagnostics stay away.
  const first = await send(staged("off-1"));
  assert.equal(first.ok, true, first.error ?? first.code);
  assert.deepEqual(calls, { create: 1, prompt: 1 });
  await assert.rejects(stat(evidenceOf(rootDir)), { code: "ENOENT" });

  // The owner turns enforcement on. Confined read and isolated write pass, while unclassified inputs hold.
  assert.equal(writeProductionMode({ rootDir, mode: "enforce" }), "enforce");
  const allowedRead = await send();
  assert.equal(allowedRead.ok, true, allowedRead.error ?? allowedRead.code);
  assert.deepEqual(calls, { create: 2, prompt: 2 });
  const allowedIso = await send({ targetMode: "isolated-worktree" });
  assert.equal(allowedIso.ok, true, allowedIso.error ?? allowedIso.code);
  assert.deepEqual(calls, { create: 3, prompt: 3 });
  const heldInputs = await send(staged("enf-1"));
  assert.equal(heldInputs.ok, false);
  assert.equal(heldInputs.code, "council_admission_held");
  assert.deepEqual(calls, { create: 3, prompt: 3 });

  // Live rollback to observe and off applies immediately without restart.
  assert.equal(writeProductionMode({ rootDir, mode: "observe" }), "observe");
  const observedInputs = await send(staged("obs-1"));
  assert.equal(observedInputs.ok, true, observedInputs.error ?? observedInputs.code);
  assert.deepEqual(calls, { create: 4, prompt: 4 });

  assert.equal(writeProductionMode({ rootDir, mode: "off" }), "off");
  const offInputs = await send(staged("off-2"));
  assert.equal(offInputs.ok, true, offInputs.error ?? offInputs.code);
  assert.deepEqual(calls, { create: 5, prompt: 5 });

  // Re-enabling enforce restores the hold while confined isolated writes still pass.
  assert.equal(writeProductionMode({ rootDir, mode: "enforce" }), "enforce");
  const heldAgain = await send(staged("enf-2"));
  assert.equal(heldAgain.ok, false);
  assert.equal(heldAgain.code, "council_admission_held");
  assert.deepEqual(calls, { create: 5, prompt: 5 });
});

// The real routes with a controlled evaluator, so the decision under enforcement is
// the one the test makes it.
const established = { request: { outcome: "investigate", newAllocation: false, objective: "question" },
  operation: { destination: null, performs: [] }, evidence: [], disputes: [], repair: null,
  reliance: { candidate: false, evidence: [], proposal: null, premises: [] } };
const allows = { result: "allow", applied: { result: "allow" }, reasonCodes: [] };
const holds = { result: "hold", applied: { result: "hold" }, reasonCodes: ["G01.a:stale"] };

function innerRoutes(mode, evaluate) {
  const attempts = createAttemptStore({ records: [createRecord({ id: "parent", newDecision: true }).record],
    ledgers: [{ id: "calls", unit: "calls", limit: 9, actual: 0, reserved: 0, uncertain: 0, revision: 0 }] });
  const routes = createCouncilRoutes({ activation: isolatedActivation({ mode }), store: attempts, evaluate,
    lookup: () => ({ ok: true, trusted: true, overlay: null, acceptance: { known: true, accepted: false } }),
    hooks: { lifecycle: () => ({ ledgerIds: ["calls"] }), facts: () => established } });
  // The routes read the host's own records, so the host is connected first.
  routes.connect({
    state: () => ({ control: { enabled: true, paused: false }, authority: { state: "live", source: null, roles: null },
      covered: true, roles: null, uncertainDelivery: false }),
    authority: () => ({ state: "live", source: null, roles: null }),
    child: async () => null,
    retryQueue: () => {},
  });
  return routes;
}

test("an eligible send passes enforcement, and a stale refusal does not stick", async () => {
  let answer = holds;
  const routes = innerRoutes("enforce", () => answer);
  const send = request();
  const held = await routes.admit(send, "EP02");
  assert.ok(held);
  assert.equal(held.council.result, "hold");
  assert.equal(held.council.mode, "enforce");
  // The cause is gone. The earlier refusal does not follow the send.
  answer = allows;
  assert.equal(await routes.admit(send, "EP02"), null);
});

test("a fault in the evaluation holds the send under enforce and never blocks under observe", async () => {
  const faulty = () => { throw new Error("evaluator fault"); };
  const held = await innerRoutes("enforce", faulty).admit(request(), "EP02");
  assert.ok(held);
  assert.equal(held.council.result, "hold");
  assert.equal(await innerRoutes("observe", faulty).admit(request(), "EP02"), null);
});

test("a telemetry fault never decides the send", async () => {
  const broken = () => { throw new Error("telemetry fault"); };
  const council = { activation: isolatedActivation({ mode: "enforce" }), mode: () => "enforce",
    lookup: () => ({ ok: true, trusted: true, overlay: null, acceptance: { known: true, accepted: false } }),
    policyProvider: null, onObservation: broken, recordEvent: broken, flush: async () => { broken(); } };
  const routes = createProductionCouncilRoutes(council);
  const refusal = await routes.admit(request());
  // The decision is the rules' own. The broken telemetry changes nothing.
  assert.ok(refusal);
  assert.equal(refusal.council.mode, "enforce");
  assert.equal(refusal.council.result, "hold");
});

test("the host keeps its own safeguards while Council enforces", async t => {
  quiet(t);
  const rootDir = await rootWith(t, '{"version":1,"mode":"enforce"}');
  const { routes } = councilFor(rootDir);
  // Every gate of the host still runs and is still recorded under enforcement.
  const send = request();
  await routes.admit(send);
  routes.assertWorkspace(send);
  routes.assertContact(send);
  routes.assertPrompt(send);
  routes.usageObserved(send, { usageUsd: 0.25, usageSource: "provider-reported" });
  await routes.flush();
  const files = await readdir(evidenceOf(rootDir));
  const segments = files.filter(name => name.endsWith(".jsonl"));
  assert.ok(segments.length > 0);
});

// A fresh read-only code-reviewer launch is admitted only on the host's own proof that it reviews
// a pinned, clean source: the host-resolved branch commit is the assignment's source revision and
// the host re-read the branch tip, HEAD and tree for this admission. Nothing the caller says counts.
const PIN = "a".repeat(40);
const OTHER = "b".repeat(40);

async function pinnedReviewWorld(t) {
  quiet(t);
  const rootDir = await rootWith(t, '{"version":1,"mode":"enforce"}');
  const { routes } = councilFor(rootDir);
  const world = { reads: [], answer: () => ({ clean: true, commit: PIN, branch: "review" }) };
  world.state = {
    control: { enabled: true, paused: false },
    authority: { state: "live", source: { rev: 1 } },
    covered: true,
    roles: { known: ["code-reviewer", "critic"], enabled: ["code-reviewer", "critic"], main: [] },
    uncertainDelivery: false,
  };
  world.children = new Map();
  routes.connect({
    state: () => world.state,
    authority: () => world.state.authority,
    history: async () => [],
    child: async id => world.children.get(id) ?? null,
    retryQueue: () => {},
    evidence: hostEvidence,
    sourcePin: async (req, view) => { world.reads.push(view.role); return world.answer(req, view); },
  });
  let n = 0;
  world.review = (extra = {}) => ({
    actor: "codex", parentTaskId: `task-review-${n += 1}`, childId: null, resumeChildId: null,
    intentId: `intent-review-${n}`, message: "Review", agentKind: "muse", projectRoot: "/folder",
    agentConfig: { modelId: "test-model", effortId: "high" }, targetMode: "read-only",
    councilAssignment: { role: "code-reviewer", phaseId: "phase-1", sourceRevision: PIN },
    readOnlyBranch: { name: "review", commit: PIN, checkoutIdentity: "checkout-1" },
    declaresReadOnlyBranch: true, ...extra,
  });
  world.routes = routes;
  return world;
}

test("a read-only code-reviewer launch on a host-verified clean pinned source is admitted under enforce", async t => {
  const world = await pinnedReviewWorld(t);
  assert.equal(await world.routes.admit(world.review(), "EP01"), null);
  assert.ok(world.reads.length > 0 && world.reads.every(role => role === "code-reviewer"), "the host read the pin");
});

test("an unpinned, stale, dirty or mismatched code-reviewer source keeps the unestablished-facts holds", async t => {
  const world = await pinnedReviewWorld(t);
  const held = async (label, req) => {
    const res = await world.routes.admit(req, "EP01");
    assert.ok(res, `${label} must hold`);
    assert.equal(res.council.result, "hold", `${label} result`);
    for (const code of ["G06.a:missing", "G06.b:missing", "S01.c:unclassified", "V01.c:unclassified"]) {
      assert.ok(res.council.codes.includes(code), `${label} keeps ${code}`);
    }
  };
  // Live files with no host pin: the assignment's revision is only the caller's claim.
  await held("no pin", world.review({ readOnlyBranch: undefined, declaresReadOnlyBranch: false }));
  await held("pin the host did not declare", world.review({ declaresReadOnlyBranch: false }));
  // The host's re-read refuses, throws, finds the tree dirty, or finds the tip moved.
  world.answer = () => null;
  await held("source not verified", world.review());
  world.answer = () => { throw new Error("git failed"); };
  await held("source unreadable", world.review());
  world.answer = () => ({ clean: false, commit: PIN });
  await held("dirty source", world.review());
  world.answer = () => ({ clean: true, commit: OTHER });
  await held("stale source", world.review());
  world.answer = () => ({ commit: PIN });
  await held("clean not established", world.review());
  // The caller's revision and the host's pin must be one commit.
  world.answer = () => ({ clean: true, commit: PIN });
  await held("assignment revision differs from the pin",
    world.review({ councilAssignment: { role: "code-reviewer", phaseId: "phase-1", sourceRevision: OTHER } }));
  await held("no assignment revision",
    world.review({ councilAssignment: { role: "code-reviewer", phaseId: "phase-1" } }));
});

test("the pinned review admission does not widen judges, follow-ups, evidence, custody or access", async t => {
  const world = await pinnedReviewWorld(t);
  const holds = async (label, req, route = "EP01") => {
    const res = await world.routes.admit(req, route);
    assert.ok(res, `${label} must hold`);
    assert.equal(res.council.result, "hold", `${label} result`);
  };
  // A critic never takes this path, even on a verified pin; the host is not even asked.
  const before = world.reads.length;
  await holds("critic on a verified pin", world.review({ councilAssignment: { role: "critic", phaseId: "phase-1", sourceRevision: PIN } }));
  assert.equal(world.reads.length, before, "a critic start is not a pinned review");
  // Only a fresh launch is a pinned start.
  world.children.set("ro-child", { childId: "ro-child", targetMode: "read-only", worktree: null, councilAssignments: [] });
  await holds("follow-up", world.review({ childId: "ro-child" }), "EP06");
  await holds("resume", world.review({ resumeChildId: "ro-child" }));
  await holds("reopen", world.review({ reopenChildId: "ro-child" }));
  // Moved evidence, staged inputs, writes and trusted-host access stay held.
  await holds("staged inputs", world.review({ inputs: [{ path: "doc.md" }] }));
  await holds("retained evidence", world.review({ retainedEvidence: true }));
  await holds("declared evidence", world.review({ declared: { evidence: [{ id: "e1" }] } }));
  await holds("write scope", world.review({ writeScope: { prefixes: ["src/"] } }));
  await holds("isolated write", world.review({ targetMode: "isolated-worktree" }));
  await holds("trusted full host", world.review({ trustedHostSelection: { routeId: "r1" } }));
  await holds("trusted access mode", world.review({ agentConfig: { modelId: "test-model", effortId: "high", accessMode: "trusted-full-host" } }));
  await holds("repair contact", world.review({ workspaceRepairContact: true }), "EP10");
  // A transfer to another role contradicts the assignment's role claim, so it is refused, not held.
  const conflicting = await world.routes.admit(world.review({ transfer: { role: "investigator" } }), "EP11");
  assert.ok(conflicting, "a transfer to another role must be refused");
  assert.equal(conflicting.council.result, "refuse", "conflicting transfer result");
  assert.ok(conflicting.council.codes.includes("G03.b:prohibited"), `conflicting transfer codes=${conflicting.council.codes}`);
  // A transfer in the same role is no pinned launch: its evidence is unknown, so it stays held.
  const sameRole = await world.routes.admit(world.review({ transfer: { role: "code-reviewer" } }), "EP11");
  assert.ok(sameRole, "a same-role transfer must hold");
  assert.equal(sameRole.council.result, "hold", "same-role transfer result");
  assert.ok(sameRole.council.codes.includes("G02.a:unclassified"), `same-role transfer codes=${sameRole.council.codes}`);
});

test("production routes classify trusted read-only dispatch without failing open on holds or refusals", async t => {
  quiet(t);
  const rootDir = await rootWith(t, '{"version":1,"mode":"enforce"}');
  const { routes } = councilFor(rootDir);
  let state = {
    control: { enabled: true, paused: false },
    authority: { state: "live", source: { rev: 1 } },
    covered: true,
    roles: null,
    uncertainDelivery: false,
  };
  let children = new Map();
  let childThrows = false;
  let stateThrows = false;
  routes.connect({
    state: () => { if (stateThrows) throw new Error("state fault"); return state; },
    authority: () => state.authority,
    history: async () => [],
    child: async id => {
      if (childThrows) throw new Error("child read fault");
      return children.get(id) ?? null;
    },
    retryQueue: () => {},
    // The host's reading of the evidence a send moves, as the real host reads it.
    evidence: hostEvidence,
  });

  const ro = (extra = {}) => ({
    actor: "codex", parentTaskId: "task-ro", childId: null, resumeChildId: null,
    intentId: "intent-ro", message: "Inspect", agentKind: "muse",
    agentConfig: { modelId: "test-model", effortId: "high" }, targetMode: "read-only", ...extra,
  });

  // Real allows: owner-direct read, Codex neutral read, enabled Workhorse read, read-only follow-up and compaction.
  assert.equal(await routes.admit(ro({ actor: "user", intentId: "a1" }), "EP03"), null);
  assert.equal(await routes.admit(ro({ intentId: "a2" }), "EP02"), null);
  state = { ...state, roles: { known: ["workhorse", "planner", "critic"], enabled: ["workhorse"], main: [] } };
  assert.equal(await routes.admit(ro({ parentTaskId: "task-wh", intentId: "a3", councilAssignment: { role: "workhorse" } }), "EP01"), null);

  // Read-only follow-up and compaction on a verified read-only child.
  state = { ...state, roles: null };
  children.set("ro-child", { childId: "ro-child", targetMode: "read-only", worktree: null, councilAssignments: [] });
  assert.equal(await routes.admit(ro({ childId: "ro-child", intentId: "a4" }), "EP06"), null);
  assert.equal(await routes.admit(ro({ childId: "ro-child", autoCompact: true, intentId: "a5" }), "EP09"), null);

  // Confined isolated-worktree writes: neutral (EP02/EP03/EP05), enabled Workhorse (EP01), active follow-up/steer/queue/compaction.
  assert.equal(await routes.admit(ro({ intentId: "w1", targetMode: "isolated-worktree" }), "EP02"), null);
  assert.equal(await routes.admit(ro({ actor: "user", intentId: "w2", targetMode: "isolated-worktree" }), "EP03"), null);
  assert.equal(await routes.admit(ro({ nativeOrigin: { tool: "acp_send" }, intentId: "w3", targetMode: "isolated-worktree" }), "EP05"), null);
  state = { ...state, roles: { known: ["workhorse", "planner", "critic", "investigator", "architect"], enabled: ["workhorse"], main: [] } };
  assert.equal(await routes.admit(ro({ parentTaskId: "task-wh-w", intentId: "w4", targetMode: "isolated-worktree", writeScope: { prefixes: ["src"] }, councilAssignment: { role: "workhorse" } }), "EP01"), null);
  state = { ...state, roles: null };
  children.set("wt-active", { childId: "wt-active", targetMode: "isolated-worktree", worktree: { lifecycleState: "active" }, councilAssignments: [] });
  assert.equal(await routes.admit(ro({ childId: "wt-active", targetMode: "isolated-worktree", intentId: "w5" }), "EP06"), null);
  assert.equal(await routes.admit(ro({ childId: "wt-active", targetMode: "isolated-worktree", steerTurnMessageId: "m1", intentId: "w6" }), "STEER"), null);
  assert.equal(await routes.claim(ro({ childId: "wt-active", targetMode: "isolated-worktree", fromFollowUpQueue: true, intentId: "w7" })), null);
  assert.equal(await routes.admit(ro({ childId: "wt-active", targetMode: "isolated-worktree", autoCompact: true, intentId: "w8" }), "EP09"), null);

  // Preserved holds: unverified writes, missing/invalid targetMode, staged inputs, transfer, repair, judge roles, trusted-host, inactive/reopened/missing child.
  const expectHold = async (label, req, route, expectedCode) => {
    const res = await routes.admit(req, route);
    assert.ok(res, `${label} must hold`);
    assert.equal(res.council.result, "hold", `${label} result`);
    if (expectedCode) assert.ok(res.council.codes.includes(expectedCode), `${label} codes=${res.council.codes}`);
  };
  await expectHold("current-branch write", ro({ intentId: "h2", targetMode: "current-branch" }), "EP02", "S02.a:uncertain");
  await expectHold("assigned-folder write", ro({ intentId: "h2a", targetMode: "assigned-folder", assignedWorkspace: { path: "/tmp/x" } }), "EP02", "P01.a:unclassified");
  await expectHold("isolated write with trusted-full-host", ro({ intentId: "h2b", targetMode: "isolated-worktree", trustedHostSelection: { routeId: "r1" } }), "EP02", "P01.a:unclassified");
  await expectHold("isolated write with malformed writeScope", ro({ intentId: "h2c", targetMode: "isolated-worktree", writeScope: "bad" }), "EP02", "P01.a:unclassified");
  await expectHold("isolated write with staged inputs", ro({ intentId: "h2d", targetMode: "isolated-worktree", inputs: [{ path: "doc.md" }] }), "EP02", "G02.a:unclassified");
  children.set("wt-archived", { childId: "wt-archived", targetMode: "isolated-worktree", worktree: { lifecycleState: "archived" }, councilAssignments: [] });
  await expectHold("follow-up to inactive isolated worktree", ro({ childId: "wt-archived", targetMode: "isolated-worktree", intentId: "h2e" }), "EP06", "S02.a:uncertain");
  children.set("wt-reopened", { childId: "wt-reopened", targetMode: "isolated-worktree", worktree: { lifecycleState: "active" }, reopenedFromChildId: "prior-child", councilAssignments: [] });
  await expectHold("follow-up to reopened isolated worktree", ro({ childId: "wt-reopened", targetMode: "isolated-worktree", intentId: "h2f" }), "EP06", "G02.a:unclassified");
  state = { ...state, roles: { known: ["investigator", "planner", "architect", "critic"], enabled: ["investigator", "planner", "architect", "critic"], main: [] } };
  // Every role's write is authorized the same way by the matching grant and assignment. These
  // fixtures record no plan, so each still holds on that, and never on authorship (G03.a).
  const everyRole = ["investigator", "planner", "architect", "workhorse", "critic", "code-reviewer"];
  state = { ...state, roles: { known: everyRole, enabled: everyRole, main: [] } };
  const roleWrite = (role, taskId, intentId) => ro({ parentTaskId: taskId, intentId,
    targetMode: "isolated-worktree", councilAssignment: { role } });
  const writeCodes = async (role, taskId, intentId, expected) => {
    const res = await routes.admit(roleWrite(role, taskId, intentId), "EP01");
    assert.equal(res?.council.result, expected, `${role} isolated write codes=${res?.council.codes}`);
    return res.council.codes;
  };
  for (const role of everyRole) {
    const codes = await writeCodes(role, `task-${role}-w`, `h2g-${role}`, "hold");
    assert.ok(codes.includes("S01.a:missing"), `${role} granted write codes=${codes}`);
    assert.ok(!codes.some(code => code.startsWith("G03.a:")), `${role} granted write codes=${codes}`);
  }
  // Without a grant covering the write, the assignment alone authorizes no role: it is refused.
  state = { ...state, covered: false };
  for (const role of everyRole) {
    const codes = await writeCodes(role, `task-${role}-u`, `h2h-${role}`, "refuse");
    for (const code of ["G01.a:missing", "G03.a:missing"])
      assert.ok(codes.includes(code), `${role} uncovered write codes=${codes}`);
  }
  state = { ...state, covered: true };
  state = { ...state, roles: null };
  // These move no evidence, so the host reads it as known none. They hold on the facts the
  // classifier could not establish, not on evidence it does not know.
  await expectHold("missing targetMode", ro({ intentId: "h3", targetMode: undefined }), "EP02", "P01.a:unclassified");
  await expectHold("staged inputs", ro({ intentId: "h4", inputs: [{ path: "doc.md" }] }), "EP02", "G02.a:unclassified");
  await expectHold("retained evidence", ro({ intentId: "h5", retainedEvidence: true }), "EP02", "G02.a:unclassified");
  await expectHold("writeScope contradiction", ro({ intentId: "h6", writeScope: { prefixes: ["src/"] } }), "EP02", "S01.c:unclassified");
  await expectHold("workspace refresh", ro({ intentId: "h7", refreshWorkspace: true }), "EP02", "S01.c:unclassified");
  await expectHold("trusted-full-host", ro({ intentId: "h8", trustedHostSelection: { routeId: "r1" } }), "EP02", "S01.c:unclassified");
  await expectHold("accessMode trusted-full-host", ro({ intentId: "h8b", agentConfig: { modelId: "test-model", effortId: "high", accessMode: "trusted-full-host" } }), "EP02", "S01.c:unclassified");
  await expectHold("explicit performs", ro({ intentId: "h9", performs: ["P01"] }), "EP02", "S01.c:unclassified");
  await expectHold("explicit declared", ro({ intentId: "h10", declared: { evidence: [{ id: "e1" }] } }), "EP02", "S01.c:unclassified");
  await expectHold("repair EP10", ro({ childId: "ro-child", workspaceRepairContact: true, intentId: "h11" }), "EP10", "V01.c:unclassified");
  await expectHold("transfer EP11", ro({ intentId: "h12", transfer: { role: "investigator" } }), "EP11", "G02.a:unclassified");
  await expectHold("qualification EP16", ro({ intentId: "h13", isolatedQualification: true, isolatedConsumer: "EP16" }), "EP16", "S01.c:unclassified");

  children.set("wt-child", { childId: "wt-child", targetMode: "isolated-worktree", worktree: { lifecycleState: "active" }, councilAssignments: [] });
  await expectHold("follow-up to writable child", ro({ childId: "wt-child", intentId: "h14" }), "EP06", "S01.c:unclassified");
  await expectHold("follow-up to missing child", ro({ childId: "absent-child", intentId: "h15" }), "EP06", "S01.c:unclassified");
  childThrows = true;
  const childFault = await routes.admit(ro({ childId: "ro-child", intentId: "h16" }), "EP06");
  assert.ok(childFault, "follow-up when child reader throws must hold");
  assert.equal(childFault.council.result, "hold");
  assert.ok(childFault.council.codes.includes("council_check_failed") || childFault.council.reasons.includes("council_check_failed"));
  childThrows = false;

  // Planner enabled holds Workhorse without a plan; Critic stays held.
  state = { ...state, roles: { known: ["workhorse", "planner", "critic"], enabled: ["workhorse", "planner", "critic"], main: [] } };
  await expectHold("workhorse without plan when planner enabled", ro({ parentTaskId: "task-plan", intentId: "h17", councilAssignment: { role: "workhorse" } }), "EP01", "S01.a:missing");
  await expectHold("critic judge role", ro({ parentTaskId: "task-crit", intentId: "h18", councilAssignment: { role: "critic" } }), "EP01", "S01.b:unclassified");

  // Preserved refusals: disabled role, paused route, ACP disabled, missing/lost/revoked/uncovered authority.
  const expectRefuse = async (label, req, route, expectedCode) => {
    const res = await routes.admit(req, route);
    assert.ok(res, `${label} must refuse`);
    assert.equal(res.council.result, "refuse", `${label} result`);
    assert.ok(res.council.codes.includes(expectedCode), `${label} codes=${res.council.codes}`);
  };
  state = { ...state, roles: { known: ["workhorse"], enabled: [], main: [] } };
  await expectRefuse("disabled workhorse", ro({ intentId: "r1", councilAssignment: { role: "workhorse" } }), "EP01", "G03.b:prohibited");
  state = { ...state, roles: null, control: { enabled: true, paused: true } };
  await expectRefuse("paused route", ro({ intentId: "r2" }), "EP02", "G01.a:missing");
  const queuedPaused = await routes.claim(ro({ childId: "ro-child", fromFollowUpQueue: true, intentId: "r2q" }));
  assert.equal(queuedPaused?.council.result, "hold");
  assert.ok(queuedPaused?.council.codes.includes("G01.a:missing"));
  state = { ...state, control: { enabled: false, paused: false } };
  await expectRefuse("ACP disabled", ro({ intentId: "r3" }), "EP02", "G01.a:missing");
  state = { ...state, control: { enabled: true, paused: false }, authority: { state: "lost", source: null } };
  await expectRefuse("lost authority", ro({ intentId: "r4" }), "EP02", "G01.a:missing");
  state = { ...state, authority: { state: "revoked", source: { rev: 1 } } };
  await expectRefuse("revoked/stale authority", ro({ intentId: "r5" }), "EP02", "G01.b:stale");
  state = { ...state, authority: { state: "live", source: { rev: 2 } }, covered: false };
  await expectRefuse("uncovered route", ro({ intentId: "r6" }), "EP02", "G01.a:missing");

  // Mid-flight drift: admitted read-only request whose grant revokes or gains inputs before contact holds/refuses.
  state = { control: { enabled: true, paused: false }, authority: { state: "live", source: { rev: 3 } }, covered: true, roles: null, uncertainDelivery: false };
  const drifting = ro({ intentId: "d1" });
  assert.equal(await routes.admit(drifting, "EP02"), null);
  assert.equal(await routes.prepareContact(drifting), null);
  drifting.inputs = [{ path: "late-attachment.txt" }];
  const drifted = routes.assertContact(drifting);
  assert.ok(drifted);
  assert.equal(drifted.council.result, "hold");
  assert.ok(drifted.council.codes.includes("G06.a:stale"));

  // Fault hold: host state reader throwing holds under enforce.
  stateThrows = true;
  const faulted = await routes.admit(ro({ intentId: "f1" }), "EP02");
  assert.ok(faulted);
  assert.equal(faulted.council.result, "hold");
  assert.ok(faulted.council.codes.includes("council_check_failed") || faulted.council.reasons.includes("council_check_failed"));
  stateThrows = false;

  // Concurrent request isolation: an interleaved write/inputs send never leaks into a read-only send.
  const [readConc, inputsConc] = await Promise.all([
    routes.admit(ro({ childId: "ro-child", intentId: "c1" }), "EP06"),
    routes.admit(ro({ childId: "ro-child", intentId: "c2", inputs: [{ path: "x.txt" }] }), "EP06"),
  ]);
  assert.equal(readConc, null);
  assert.equal(inputsConc?.council.result, "hold");
  await routes.flush();
});

test("production host enforces real Codex neutral, investigator, planner allows and disabled/policy-fault holds", async t => {
  quiet(t);
  const rootDir = await rootWith(t, '{"version":1,"mode":"enforce"}');
  const projectRoot = await mkdtemp(path.join(tmpdir(), "council-codex-proj-"));
  t.after(() => rm(projectRoot, { recursive: true, force: true }));
  const roleNames = ["investigator", "planner", "architect", "workhorse", "critic", "code-reviewer"];
  const folder = path.join(projectRoot, ".codex-council");
  await mkdir(folder, { recursive: true });
  const seat = agent => ({ agent, model: "test-model", "reasoning-effort": "high" });
  const roles = Object.fromEntries(roleNames.map(role => [role, { quorum: 1, width: 1, seats: [seat(["critic", "code-reviewer"].includes(role) ? "pi" : "muse")] }]));
  await writeFile(path.join(folder, "config.jsonc"), JSON.stringify({ version: 2, roles }));
  for (const name of ["principles", ...roleNames]) await writeFile(path.join(folder, `${name}.md`), `# ${name}\n`);
  const git = (...args) => execFileSync("/usr/bin/git", ["-C", projectRoot, "-c", "core.hooksPath=/dev/null", ...args], { encoding: "utf8" });
  git("init", "-q", "-b", "main");
  git("add", ".");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "initial");

  const configFor = kind => ({ kind, modelId: "test-model", effortId: "high", runtimeRevision: "a".repeat(64),
    catalogRevision: createHash("sha256").update(JSON.stringify(modelOptions)).digest("hex") });
  const council = createProductionCouncil({ rootDir });
  let failPolicy = false;
  const routes = createProductionCouncilRoutes({ ...council,
    policyProvider: req => { if (failPolicy) throw new Error("policy fault"); return council.policyProvider(req); } });
  const host = createAcpChildTaskHost({ rootDir, storeFactory: createChildTaskStore, councilRoutes: routes });
  t.after(() => host.shutdown());
  const calls = { muse: 0, pi: 0 };
  for (const kind of ["muse", "pi"]) {
    const cfg = configFor(kind);
    host.registerAgentAdapter({ kind, label: `Fixture ${kind}`, resumeNeedsSessionHome: false,
      readOnlyRole: { roleId: "readonly" }, worktreeRole: { roleId: "worktree" },
      readinessCheck: async () => ({ eligible: true, status: "ready", expectedVersion: "1", installedVersion: "1",
        expectedCliVersion: "1", installedCliVersion: "1", runtimeIdentityVerified: true, confinementVerified: true,
        runtimeRevision: cfg.runtimeRevision, modelOptions,
        modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
      discoverModelOptions: async () => ({ refreshed: false }),
      resolveTarget: async () => ({ target: projectRoot }),
      createSession: async () => ({ sessionId: `s-${kind}`, connectionId: "c", jobId: "j", provider: kind, model: "test-model" }),
      resumeSession: async () => ({ sessionId: `s-${kind}`, connectionId: "c", jobId: "j", provider: kind, model: "test-model", resumed: true }),
      loadSession: async () => ({ sessionId: `s-${kind}`, connectionId: "c", jobId: "j", provider: kind, model: "test-model", loaded: true }),
      sendMessage: async () => { calls[kind] += 1; return { turnComplete: true, sessionClosed: false, cleanupComplete: true,
        nextJobId: `n-${calls[kind]}`, messages: [{ messageId: `m-${calls[kind]}`, actor: "agent", text: "ok" }] }; },
      cancel: async () => ({ cancelled: true, reconciled: true, jobId: "j", descendants: [] }),
      shutdown: async () => ({ confirmedEmpty: true }) });
  }

  const { turnPolicy } = await loadProjectCouncilDefaults({ projectRoot });
  const kinds = ["muse", "pi"], configs = kinds.map(configFor);
  const commit = async (conv, turn, prefs) => {
    const sel = { conversationId: conv, projectRoot, agentKinds: kinds, agentConfigs: configs, ...(prefs ? { councilPreferences: prefs } : {}) };
    const prep = await host.prepareGrant(sel);
    assert.equal(prep.ok, true, prep.error ?? prep.code);
    const done = await host.grantCommit({ ...sel, threadId: conv, turnId: turn, intentId: prep.json.intentId });
    assert.equal(done.ok, true, done.error ?? done.code);
  };

  // Codex neutral read-only passes under enforce.
  await commit("p-neutral", "t1", null);
  const neutral = await host.codexSend({ conversationId: "p-neutral", sourceThreadId: "p-neutral", sourceTurnId: "t1",
    sourceHostId: "local", sourceCallId: "c1", agentKind: "muse", modelId: "test-model", effortId: "high", targetMode: "read-only", message: "Inspect" });
  assert.equal(neutral.ok, true, neutral.error ?? neutral.code);
  assert.equal(calls.muse, 1);

  // Enabled investigator read-only passes; disabled workhorse still rejected.
  await commit("p-inv", "t2", { version: 1, revision: turnPolicy.revision, rankWorkhorses: false,
    parallelAgents: Object.fromEntries(roleNames.map(r => [r, r === "investigator" ? 1 : 0])) });
  const inv = await host.codexSend({ conversationId: "p-inv", sourceThreadId: "p-inv", sourceTurnId: "t2",
    sourceHostId: "local", sourceCallId: "c2", agentKind: "muse", modelId: "test-model", effortId: "high",
    targetMode: "read-only", message: "Investigate", councilRole: "investigator", phaseId: "ph1", sourceRevision: "rev1" });
  assert.equal(inv.ok, true, inv.error ?? inv.code);
  assert.equal(calls.muse, 2);

  // Enabled planner read-only passes even with planner active.
  await commit("p-plan", "t3", { version: 1, revision: turnPolicy.revision, rankWorkhorses: false,
    parallelAgents: Object.fromEntries(roleNames.map(r => [r, r === "planner" ? 1 : 0])) });
  const plan = await host.codexSend({ conversationId: "p-plan", sourceThreadId: "p-plan", sourceTurnId: "t3",
    sourceHostId: "local", sourceCallId: "c3", agentKind: "muse", modelId: "test-model", effortId: "high",
    targetMode: "read-only", message: "Plan", councilRole: "planner", phaseId: "ph1", sourceRevision: "rev1" });
  assert.equal(plan.ok, true, plan.error ?? plan.code);
  assert.equal(calls.muse, 3);

  // Policy provider fault holds even on an ordinary read-only send.
  failPolicy = true;
  const policyFault = await host.codexSend({ conversationId: "p-neutral", sourceThreadId: "p-neutral", sourceTurnId: "t1",
    sourceHostId: "local", sourceCallId: "c4", agentKind: "muse", modelId: "test-model", effortId: "high", targetMode: "read-only", message: "Inspect again" });
  assert.equal(policyFault.ok, false);
  assert.equal(policyFault.code, "council_admission_held");
  assert.equal(calls.muse, 3);
  failPolicy = false;

  // Enabled Workhorse confined isolated-worktree launch passes under enforce with planner disabled.
  const writableConfigs = [{ ...configFor("muse"), targetMode: "isolated-worktree", sourceCheckout: projectRoot }, configFor("pi")];
  const whSel = { conversationId: "p-wh", projectRoot, agentKinds: kinds, agentConfigs: writableConfigs,
    councilPreferences: { version: 1, revision: turnPolicy.revision, rankWorkhorses: false,
      parallelAgents: Object.fromEntries(roleNames.map(r => [r, r === "workhorse" ? 1 : 0])) } };
  const whPrep = await host.prepareGrant(whSel);
  assert.equal(whPrep.ok, true, whPrep.error ?? whPrep.code);
  const whGrant = await host.grantCommit({ ...whSel, threadId: "p-wh", turnId: "t4", intentId: whPrep.json.intentId });
  assert.equal(whGrant.ok, true, whGrant.error ?? whGrant.code);
  const whWrite = await host.nativeSend({ conversationId: "p-wh", sourceThreadId: "p-wh", sourceTurnId: "t4",
    sourceHostId: "local", sourceCallId: "c5", agentKind: "muse", modelId: "test-model", effortId: "high",
    targetMode: "isolated-worktree", sourceCheckout: projectRoot, intentId: "wh-iso-1",
    writeScope: { prefixes: ["principles.md"] },
    message: "Implement change", councilRole: "workhorse", phaseId: "ph1", sourceRevision: "rev1" },
    { tool: "acp_send_child_task", callId: "c5", checkout: { checkoutRoot: projectRoot }, assertCurrent: () => {}, assertCheckout: async () => {} });
  assert.equal(whWrite.ok, true, whWrite.error ?? whWrite.code);
  assert.equal(calls.muse, 4);
});

test("post-submission observed isolated candidate allows clean follow-up and holds dirty-baseline and unavailable drift", async t => {
  quiet(t);
  const rootDir = await rootWith(t, '{"version":1,"mode":"enforce"}');
  const makeWorktree = async (prefix, preDirty) => {
    const dir = await mkdtemp(path.join(tmpdir(), prefix));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const git = (...args) => execFileSync("/usr/bin/git", ["-C", dir, "-c", "core.hooksPath=/dev/null", ...args], { encoding: "utf8" });
    git("init", "-q", "-b", "main");
    await writeFile(path.join(dir, "app.txt"), "initial\n");
    git("add", ".");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "initial");
    if (preDirty) await writeFile(path.join(dir, "app.txt"), "owner pre-existing dirty edit\n");
    const baseline = await captureBaseline(dir);
    return { dir, baseline };
  };
  const cleanWt = await makeWorktree("council-cand-clean-", false);
  const dirtyWt = await makeWorktree("council-cand-dirty-", true);

  let observedCount = 0;
  const baseCouncil = createProductionCouncil({ rootDir });
  const routes = createProductionCouncilRoutes({
    ...baseCouncil,
    recordEvent(event) {
      if (event?.stage === "submission" && event?.outcome === "observed") observedCount += 1;
      return baseCouncil.recordEvent(event);
    },
  });
  const state = { control: { enabled: true, paused: false }, authority: { state: "live", source: { rev: 1 } }, covered: true, roles: null, uncertainDelivery: false };
  routes.connect({
    state: () => state,
    authority: () => state.authority,
    history: async () => [],
    child: async id => ["wt-clean", "wt-dirty"].includes(id)
      ? { childId: id, targetMode: "isolated-worktree", worktree: { lifecycleState: "active" }, councilAssignments: [] } : null,
    retryQueue: () => {},
    // The host's reading of the evidence a send moves, as the real host reads it.
    evidence: hostEvidence,
  });

  // 1. Clean baseline + isolated in-scope edit -> observed candidate attributed to assignment -> follow-up ALLOWS.
  const firstClean = { actor: "codex", parentTaskId: "task-cand-c", childId: null, resumeChildId: null, intentId: "cand-c1",
    message: "First turn", agentKind: "muse", agentConfig: { modelId: "test-model", effortId: "high" },
    targetMode: "isolated-worktree", writeScope: { prefixes: ["app.txt"] }, stagedBaseline: cleanWt.baseline };
  assert.equal(await routes.admit(firstClean, "EP02"), null);
  await writeFile(path.join(cleanWt.dir, "app.txt"), "assignment edit\n");
  const op1 = Promise.resolve({ turnComplete: true, usageUsd: 0.01, usageSource: "estimated" });
  routes.promptStarted(firstClean, op1, { root: cleanWt.dir, childId: "wt-clean" });
  await op1;
  for (let i = 0; i < 200 && observedCount < 1; i += 1) await new Promise(r => setTimeout(r, 10));
  assert.equal(observedCount, 1, "clean candidate submission must be observed");
  const cleanFollowUp = { actor: "codex", parentTaskId: "task-cand-c", childId: "wt-clean", resumeChildId: null, intentId: "cand-c2",
    message: "Follow-up clean", agentKind: "muse", agentConfig: { modelId: "test-model", effortId: "high" }, targetMode: "isolated-worktree" };
  assert.equal(await routes.admit(cleanFollowUp, "EP06"), null);

  // 2. Dirty baseline + in-scope edit -> mixed unattributed dirty entry -> follow-up HOLDS with S02.b:uncertain.
  const firstDirty = { actor: "codex", parentTaskId: "task-cand-d", childId: null, resumeChildId: null, intentId: "cand-d1",
    message: "First turn", agentKind: "muse", agentConfig: { modelId: "test-model", effortId: "high" },
    targetMode: "isolated-worktree", writeScope: { prefixes: ["app.txt"] }, stagedBaseline: dirtyWt.baseline };
  assert.equal(await routes.admit(firstDirty, "EP02"), null);
  await writeFile(path.join(dirtyWt.dir, "app.txt"), "mixed edit on pre-dirty file\n");
  const op2 = Promise.resolve({ turnComplete: true, usageUsd: 0.01, usageSource: "estimated" });
  routes.promptStarted(firstDirty, op2, { root: dirtyWt.dir, childId: "wt-dirty" });
  await op2;
  for (let i = 0; i < 200 && observedCount < 2; i += 1) await new Promise(r => setTimeout(r, 10));
  assert.equal(observedCount, 2, "dirty candidate submission must be observed");
  const dirtyFollowUp = { actor: "codex", parentTaskId: "task-cand-d", childId: "wt-dirty", resumeChildId: null, intentId: "cand-d2",
    message: "Follow-up dirty", agentKind: "muse", agentConfig: { modelId: "test-model", effortId: "high" }, targetMode: "isolated-worktree" };
  const heldDirty = await routes.admit(dirtyFollowUp, "EP06");
  assert.ok(heldDirty, "mixed dirty candidate must hold under enforce");
  assert.equal(heldDirty.council.result, "hold");
  assert.ok(heldDirty.council.codes.includes("S02.b:uncertain"), `expected S02.b:uncertain in ${heldDirty.council.codes}`);

  // 3. Removing the observed worktree makes re-inspection fail -> follow-up HOLDS fail-closed.
  await rm(cleanWt.dir, { recursive: true, force: true });
  const missingFollowUp = { actor: "codex", parentTaskId: "task-cand-c", childId: "wt-clean", resumeChildId: null, intentId: "cand-c3",
    message: "Follow-up missing wt", agentKind: "muse", agentConfig: { modelId: "test-model", effortId: "high" }, targetMode: "isolated-worktree" };
  const heldMissing = await routes.admit(missingFollowUp, "EP06");
  assert.ok(heldMissing, "failed candidate re-observation must hold under enforce");
  assert.equal(heldMissing.council.result, "hold");
  await routes.flush();
});

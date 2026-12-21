// Regression coverage for the Enforce production consumer. The real production routes
// (createProductionCouncilRoutes over createProductionCouncil) are wired to the real host
// producers for current-checkout and assigned-folder writes, and to the real protected-act
// evidence producer for the mediated P01..P04 boundary. Nothing here approves a hold: a hold
// is released only by evidence the host itself produced.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { createChildTaskStore } from "./child-task-store-v2.mjs";
import { createAcpChildTaskHost } from "./host-child-task-service.mjs";
import { writeProductionMode } from "./host-council-mode.mjs";
import { createPolicySnapshot } from "./host-council-policy.mjs";
import { createProductionCouncil } from "./host-council-production.mjs";
import { createRecord } from "./council-judgment.mjs";
import { createProductionCouncilRoutes } from "./host-council-production-routes.mjs";
import { inspectCurrentCheckout } from "./host-current-checkout-target.mjs";

const quiet = t => t.mock.method(console, "warn", () => {});
const modelOptions = [{ id: "test-model", label: "Test model", effortOptions: [{ id: "high", label: "High" }] }];
const agentConfig = {
  kind: "test-agent",
  modelId: "test-model",
  effortId: "high",
  runtimeRevision: "a".repeat(64),
  catalogRevision: createHash("sha256").update(JSON.stringify(modelOptions)).digest("hex"),
};

const HOLDS = new Set(["hold", "refuse"]);
const isHeld = answer => answer !== null && answer !== undefined && answer.ok === false
  && HOLDS.has(answer.council?.result);
const passes = answer => answer === null || answer === undefined || answer.ok !== false;

async function rootWith(t, mode) {
  const rootDir = await mkdtemp(path.join(tmpdir(), "council-enforce-regression-"));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  if (mode !== null) {
    await mkdir(path.join(rootDir, "council-production"), { recursive: true, mode: 0o700 });
    await writeFile(path.join(rootDir, "council-production", "config.json"),
      JSON.stringify({ version: 1, mode }), { mode: 0o600 });
  }
  return rootDir;
}

// The real production routes, optionally observing a point between admission and contact so a
// test can change the checkout the way a concurrent writer would.
function productionRoutesFor(council, { beforePrepareContact = null } = {}) {
  const routes = createProductionCouncilRoutes(council);
  if (typeof beforePrepareContact !== "function") return routes;
  return Object.create(routes, {
    prepareContact: {
      value: async request => {
        await beforePrepareContact(request);
        return routes.prepareContact(request);
      },
    },
  });
}

async function createServiceWorld(t, mode = "enforce", { beforePrepareContact = null, slowPrompt = null, onProve = null } = {}) {
  const base = await mkdtemp(path.join(tmpdir(), "council-enforce-world-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const rootDir = path.join(base, "state");
  const repoDir = path.join(base, "repo");
  const plainDir = path.join(base, "assigned-folder");
  await mkdir(path.join(rootDir, "council-production"), { recursive: true, mode: 0o700 });
  await writeFile(path.join(rootDir, "council-production", "config.json"),
    JSON.stringify({ version: 1, mode }), { mode: 0o600 });
  await mkdir(path.join(repoDir, "src"), { recursive: true });
  await writeFile(path.join(repoDir, "src", "app.js"), "export const v = 1;\n");
  await writeFile(path.join(repoDir, "other.txt"), "baseline\n");
  const git = (...args) => execFileSync("/usr/bin/git",
    ["-C", repoDir, "-c", "core.hooksPath=/dev/null", ...args], { encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  git("add", ".");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "initial");
  await mkdir(plainDir, { recursive: true });

  const council = createProductionCouncil({ rootDir });
  const councilRoutes = productionRoutesFor(council, { beforePrepareContact });
  const calls = { create: 0, prompt: 0 };
  const host = createAcpChildTaskHost({
    rootDir,
    storeFactory: createChildTaskStore,
    councilRoutes,
    protectedEvidence: council.protectedEvidence,
  });
  t.after(() => host.shutdown());

  host.registerAgentAdapter({
    kind: "test-agent",
    label: "Test agent",
    resumeNeedsSessionHome: false,
    readOnlyRole: { roleId: "readonly" },
    worktreeRole: { roleId: "worktree" },
    directBranchRole: { roleId: "direct" },
    nativeCurrentBranchRole: { roleId: "direct" },
    assignedFolderWriterRole: { roleId: "assigned-writer" },
    readinessCheck: async () => ({
      eligible: true, status: "ready", expectedVersion: "1", installedVersion: "1",
      expectedCliVersion: "1", installedCliVersion: "1", runtimeIdentityVerified: true, confinementVerified: true,
      runtimeRevision: agentConfig.runtimeRevision, modelOptions,
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() },
    }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => ({ target: repoDir }),
    createSession: async ({ childId }) => {
      calls.create += 1;
      return { sessionId: `s-${childId}`, connectionId: "conn", jobId: "job", provider: "test-agent", model: "test-model" };
    },
    resumeSession: async ({ sessionId }) => ({ sessionId, connectionId: "conn", jobId: "job", provider: "test-agent", model: "test-model", resumed: true }),
    loadSession: async ({ sessionId }) => ({ sessionId, connectionId: "conn", jobId: "job", provider: "test-agent", model: "test-model", loaded: true }),
    sendMessage: async ({ assertPromptRouteNotPaused }) => {
      await assertPromptRouteNotPaused();
      calls.prompt += 1;
      if (slowPrompt) await slowPrompt(calls.prompt);
      return {
        turnComplete: true, sessionClosed: false, cleanupComplete: true, nextJobId: `n-${calls.prompt}`,
        messages: [{ messageId: `m-${calls.prompt}`, actor: "agent", text: "done" }],
      };
    },
    cancel: async ({ jobId }) => ({ cancelled: true, reconciled: true, jobId, descendants: [] }),
    shutdown: async () => ({ confirmedEmpty: true }),
  });

  host.registerCheckoutWriterProver("test-agent", async ({ checkout }) => (onProve?.(), {
    verified: true,
    ...(await inspectCurrentCheckout({ checkoutPath: checkout.checkoutRoot, headCommit: checkout.head, writerId: "test-agent-direct" })),
  }));

  const sendCurrentBranch = async (extra = {}) => {
    const ask = {
      conversationId: "parent",
      projectRoot: repoDir,
      agentKind: "test-agent",
      targetMode: "current-branch",
      acknowledgedDirectBranch: true,
      agentConfig,
      message: "Edit checkout",
      ...extra,
    };
    const granted = await host.commitOwnerDirectSend(ask);
    assert.equal(granted.ok, true, granted.error ?? granted.code);
    return host.send({ ...ask, ownerDirectToken: granted.json.ownerDirectToken });
  };

  let assignedTurn = 0;
  const sendAssignedFolder = async (extra = {}) => {
    assignedTurn += 1;
    const turnId = `af-turn-${assignedTurn}`;
    const workspace = extra.workspace ?? { path: plainDir, access: "read-write" };
    const selection = {
      conversationId: "parent", agentKinds: ["test-agent"],
      agentConfigs: [{ ...agentConfig, targetMode: "current-branch", workspace }], projectRoot: null,
    };
    const prepared = await host.prepareGrant(selection);
    assert.equal(prepared.ok, true, prepared.error ?? prepared.code);
    const committed = await host.grantCommit({ ...selection, threadId: "parent", turnId, intentId: prepared.json.intentId });
    assert.equal(committed.ok, true, committed.error ?? committed.code);
    return host.startGrantedChild({
      conversationId: "parent",
      agentKind: "test-agent",
      modelId: "test-model",
      effortId: "high",
      message: "Edit assigned folder",
      ...extra,
    });
  };

  const setMode = value => assert.equal(writeProductionMode({ rootDir, mode: value }), value);
  const finish = (result) => host.cancel({ conversationId: "parent", childId: result.json.childId });
  return { rootDir, repoDir, plainDir, git, council, councilRoutes, host, calls, setMode, finish, sendCurrentBranch, sendAssignedFolder };
}

test("the real current-checkout write path holds a conflicting dirty checkout, honours a separated scope and rolls back live", async t => {
  quiet(t);
  const w = await createServiceWorld(t, "enforce");

  // A clean checkout with a verified writer is allowed under enforce.
  const clean = await w.sendCurrentBranch();
  assert.equal(clean.ok, true, clean.error ?? clean.code);
  assert.deepEqual(w.calls, { create: 1, prompt: 1 });
  await w.finish(clean);

  // The owner's dirty file outside the declared scope is separated and does not block.
  await writeFile(path.join(w.repoDir, "other.txt"), "owner edit outside scope\n");
  const separated = await w.sendCurrentBranch({ intentId: "cb-sep", writeScope: { prefixes: ["src"] } });
  assert.equal(separated.ok, true, separated.error ?? separated.code);
  assert.deepEqual(w.calls, { create: 2, prompt: 2 });
  await w.finish(separated);

  // With no declared scope the same dirty file conflicts and the provider is never contacted.
  const unscoped = await w.sendCurrentBranch();
  assert.equal(unscoped.ok, false);
  assert.equal(unscoped.code, "council_admission_held");
  assert.equal(unscoped.delivery, "not-dispatched");
  assert.ok(unscoped.council.codes.includes("S02.b:conflict"), `codes=${unscoped.council.codes}`);

  // A dirty file inside the declared scope conflicts too.
  await writeFile(path.join(w.repoDir, "src", "app.js"), "owner dirty inside scope\n");
  const inScope = await w.sendCurrentBranch({ intentId: "cb-in", writeScope: { prefixes: ["src"] } });
  assert.equal(inScope.ok, false);
  assert.equal(inScope.code, "council_admission_held");
  assert.ok(inScope.council.codes.includes("S02.b:conflict"), `codes=${inScope.council.codes}`);
  assert.deepEqual(w.calls, { create: 2, prompt: 2 });

  // Observe and Off release the hold without a restart, and Enforce restores it.
  w.setMode("observe");
  const observed = await w.sendCurrentBranch();
  assert.equal(observed.ok, true, observed.error ?? observed.code);
  await w.finish(observed);
  w.setMode("off");
  const off = await w.sendCurrentBranch();
  assert.equal(off.ok, true, off.error ?? off.code);
  await w.finish(off);
  assert.deepEqual(w.calls, { create: 4, prompt: 4 });
  w.setMode("enforce");
  const again = await w.sendCurrentBranch();
  assert.equal(again.ok, false);
  assert.equal(again.code, "council_admission_held");
  assert.deepEqual(w.calls, { create: 4, prompt: 4 });
});

// An ignored file is not in the Git baseline, so a clean `git status` does not make the checkout
// reversible when the write scope lets the writer touch it.
const ignoreRule = async w => {
  await writeFile(path.join(w.repoDir, ".gitignore"), "*.local\n");
  w.git("add", ".gitignore");
  w.git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "ignore");
};
const ignoredScope = { prefixes: ["src"], ignoredPrefixes: ["src"] };

test("the real current-checkout write path holds unbacked ignored owner data inside the write scope and releases it elsewhere", async t => {
  quiet(t);
  const w = await createServiceWorld(t, "enforce");
  await ignoreRule(w);

  // An ignored file outside the declared scope does not conflict.
  await writeFile(path.join(w.repoDir, "outside.local"), "owner data outside scope\n");
  const outside = await w.sendCurrentBranch({ intentId: "ig-out", writeScope: ignoredScope });
  assert.equal(outside.ok, true, outside.error ?? outside.code);
  assert.deepEqual(w.calls, { create: 1, prompt: 1 });
  await w.finish(outside);

  // The same checkout reads clean to Git, yet an ignored file inside the scope is unbacked.
  assert.equal(w.git("status", "--porcelain").length, 0);
  await writeFile(path.join(w.repoDir, "src", "owner.local"), "unbacked owner data\n");
  assert.equal(w.git("status", "--porcelain").length, 0);
  const inside = await w.sendCurrentBranch({ intentId: "ig-in", writeScope: ignoredScope });
  assert.equal(inside.ok, false);
  assert.equal(inside.code, "council_admission_held");
  assert.equal(inside.delivery, "not-dispatched");
  assert.ok(inside.council.codes.includes("S02.b:conflict"), `codes=${inside.council.codes}`);
  assert.deepEqual(w.calls, { create: 1, prompt: 1 });

  // A scope that does not cover ignored paths keeps the separated-scope behaviour.
  const separated = await w.sendCurrentBranch({ intentId: "ig-sep", writeScope: { prefixes: ["docs"] } });
  assert.equal(separated.ok, true, separated.error ?? separated.code);
  await w.finish(separated);
  assert.deepEqual(w.calls, { create: 2, prompt: 2 });

  // Observe and Off are unchanged, and Enforce restores the hold.
  w.setMode("observe");
  const observed = await w.sendCurrentBranch({ intentId: "ig-obs", writeScope: ignoredScope });
  assert.equal(observed.ok, true, observed.error ?? observed.code);
  await w.finish(observed);
  w.setMode("off");
  const off = await w.sendCurrentBranch({ intentId: "ig-off", writeScope: ignoredScope });
  assert.equal(off.ok, true, off.error ?? off.code);
  await w.finish(off);
  assert.deepEqual(w.calls, { create: 4, prompt: 4 });
  w.setMode("enforce");
  const again = await w.sendCurrentBranch({ intentId: "ig-again", writeScope: ignoredScope });
  assert.equal(again.ok, false);
  assert.equal(again.code, "council_admission_held");
  assert.deepEqual(w.calls, { create: 4, prompt: 4 });
});

test("an ignored file created between admission and provider contact stops the startup under enforce and not under observe", async t => {
  quiet(t);
  const lateWorld = async mode => {
    let created = false;
    let world;
    world = await createServiceWorld(t, mode, {
      beforePrepareContact: async () => {
        if (created) return;
        created = true;
        await writeFile(path.join(world.repoDir, "src", "late.local"), "created after admission\n");
      },
    });
    await ignoreRule(world);
    return world;
  };
  const enforced = await lateWorld("enforce");
  const held = await enforced.sendCurrentBranch({ writeScope: ignoredScope });
  assert.equal(held.ok, false);
  assert.equal(held.delivery, "not-dispatched");
  assert.deepEqual(enforced.calls, { create: 0, prompt: 0 });
  const observing = await lateWorld("observe");
  const observed = await observing.sendCurrentBranch({ writeScope: ignoredScope });
  assert.equal(observed.ok, true, observed.error ?? observed.code);
  assert.deepEqual(observing.calls, { create: 1, prompt: 1 });
});

test("a clean send verifies the checkout writer a bounded number of times and Off pays for the Council-only preflight in no mode", async t => {
  quiet(t);
  const proofCalls = async mode => {
    let proofs = 0;
    const w = await createServiceWorld(t, mode, { onProve: () => { proofs += 1; } });
    // An intent id on a new current-branch send needs a write scope, so this send carries neither.
    const result = await w.sendCurrentBranch();
    assert.equal(result.ok, true, result.error ?? result.code);
    await w.finish(result);
    return proofs;
  };
  const off = await proofCalls("off");
  const observe = await proofCalls("observe");
  const enforce = await proofCalls("enforce");
  assert.ok(off <= observe && off <= enforce, `off=${off} observe=${observe} enforce=${enforce}`);
  assert.ok(enforce <= 4, `a clean enforce send verifies the writer a bounded number of times: ${enforce}`);
});

test("the real current-checkout write path holds a rival writer and a checkout that moved before provider contact", async t => {
  quiet(t);
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  t.after(() => release());
  const rival = await createServiceWorld(t, "enforce", {
    slowPrompt: async count => { if (count === 1) await gate; },
  });
  const first = rival.sendCurrentBranch({ message: "First active writer" });
  for (let i = 0; i < 200 && rival.calls.prompt < 1; i += 1) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(rival.calls.prompt, 1);
  const second = await rival.sendCurrentBranch({ message: "Rival writer" });
  assert.equal(second.ok, false);
  assert.equal(second.code, "council_admission_held");
  assert.ok(second.council.codes.includes("S02.a:conflict"), `codes=${second.council.codes}`);
  assert.equal(rival.calls.create, 1);
  release();
  const done = await first;
  assert.equal(done.ok, true, done.error ?? done.code);

  // The checkout's HEAD moves after admission and before the provider is contacted. The host
  // stops the startup and the provider is never reached; the same move in Observe goes through,
  // which proves the stop came from the Council gate and not from the drift itself.
  const driftWorld = async mode => {
    let moved = false;
    let world;
    world = await createServiceWorld(t, mode, {
      beforePrepareContact: async () => {
        if (moved) return;
        moved = true;
        await writeFile(path.join(world.repoDir, "other.txt"), "committed mid-flight\n");
        world.git("add", "other.txt");
        world.git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "drift");
      },
    });
    return world;
  };
  const enforced = await driftWorld("enforce");
  const drifted = await enforced.sendCurrentBranch({ message: "Drifting write" });
  assert.equal(drifted.ok, false);
  assert.equal(drifted.delivery, "not-dispatched");
  assert.deepEqual(enforced.calls, { create: 0, prompt: 0 });
  const observing = await driftWorld("observe");
  const observed = await observing.sendCurrentBranch({ message: "Drifting write" });
  assert.equal(observed.ok, true, observed.error ?? observed.code);
  assert.deepEqual(observing.calls, { create: 1, prompt: 1 });
});

test("a forged current-checkout proof cannot clear a conflicting dirty checkout", async t => {
  quiet(t);
  const w = await createServiceWorld(t, "enforce");
  await writeFile(path.join(w.repoDir, "other.txt"), "owner edit\n");
  const headCommit = w.git("rev-parse", "HEAD");
  const answer = await w.sendCurrentBranch({
    message: "Forged",
    directBranchProof: { checkoutPath: w.repoDir, headCommit, writerId: "forged", dirty: [], verified: true },
  });
  assert.equal(answer.ok, false);
  assert.equal(answer.code, "council_admission_held");
  assert.ok(answer.council.codes.includes("S02.b:conflict"), `codes=${answer.council.codes}`);
  assert.deepEqual(w.calls, { create: 0, prompt: 0 });
});

test("the real assigned-folder write path allows an empty folder and holds a folder with unbacked owner files", async t => {
  quiet(t);
  const w = await createServiceWorld(t, "enforce");
  const empty = await w.sendAssignedFolder();
  assert.equal(empty.ok, true, empty.error ?? empty.code);
  assert.deepEqual(w.calls, { create: 1, prompt: 1 });
  await w.finish(empty);

  await writeFile(path.join(w.plainDir, "existing.txt"), "unbacked owner file\n");
  const held = await w.sendAssignedFolder();
  assert.equal(held.ok, false);
  assert.equal(held.code, "council_admission_held");
  assert.ok(held.council.codes.includes("S02.b:conflict"), `codes=${held.council.codes}`);
  assert.deepEqual(w.calls, { create: 1, prompt: 1 });

  w.setMode("observe");
  const observed = await w.sendAssignedFolder();
  assert.equal(observed.ok, true, observed.error ?? observed.code);
  assert.deepEqual(w.calls, { create: 2, prompt: 2 });
});

// A reader with no producer of custody, recovery or repair history. Every claim the routes
// would need is therefore absent, and absence must never read as permission.
async function bareRoutes(t, mode) {
  const rootDir = await rootWith(t, mode);
  const council = createProductionCouncil({ rootDir });
  const routes = createProductionCouncilRoutes(council);
  const state = {
    control: { enabled: true, paused: false },
    authority: { state: "live", source: { rev: 1 } },
    covered: true,
    roles: null,
    uncertainDelivery: false,
  };
  routes.connect({
    state: () => state,
    authority: () => state.authority,
    history: async () => [],
    child: async () => null,
    retryQueue: () => {},
  });
  return { rootDir, council, routes };
}

const owner = (extra = {}) => ({
  actor: "user", parentTaskId: "task-bare", childId: null, resumeChildId: null, intentId: "bare-1",
  message: "Work", agentKind: "muse", agentConfig: { modelId: "test-model", effortId: "high" },
  targetMode: "read-only", ...extra,
});

test("without trusted evidence the consumer holds checkout writes, EP10 repair contact and EP11 transfer under enforce and releases them in Observe and Off", async t => {
  quiet(t);
  const { rootDir, routes } = await bareRoutes(t, "enforce");
  const cases = [
    ["EP03", owner({ targetMode: "current-branch", projectRoot: "/proj", acknowledgedDirectBranch: true })],
    ["EP03", owner({ targetMode: "current-branch", projectRoot: "/proj", acknowledgedDirectBranch: true, writeScope: { prefixes: ["src"] } })],
    ["EP03", owner({ targetMode: "current-branch", projectRoot: "/folder", workspace: { path: "/folder", access: "read-write" } })],
    ["EP10", owner({ workspaceRepairContact: true })],
    ["EP11", owner({ transfer: { to: "other" } })],
    ["EP11", owner({ reopenChildId: "closed-child" })],
  ];
  for (const [route, req] of cases) {
    const answer = await routes.admit(req, route);
    assert.equal(isHeld(answer), true, `${route} must hold under enforce: ${JSON.stringify(answer?.council?.codes)}`);
    assert.equal(answer.delivery, "not-dispatched");
  }
  assert.equal(writeProductionMode({ rootDir, mode: "observe" }), "observe");
  for (const [route, req] of cases) assert.equal(passes(await routes.admit(req, route)), true, `${route} observe`);
  assert.equal(writeProductionMode({ rootDir, mode: "off" }), "off");
  for (const [route, req] of cases) assert.equal(passes(await routes.admit(req, route)), true, `${route} off`);
  assert.equal(writeProductionMode({ rootDir, mode: "enforce" }), "enforce");
  for (const [route, req] of cases) assert.equal(isHeld(await routes.admit(req, route)), true, `${route} enforce again`);
});

test("malformed scopes, a full-host target and a read-only assigned folder write never pass under enforce", async t => {
  quiet(t);
  const { routes } = await bareRoutes(t, "enforce");
  const bad = [
    owner({ targetMode: "isolated-worktree", writeScope: { prefixes: "src" } }),
    owner({ targetMode: "isolated-worktree", writeScope: { prefixes: ["../escape"] } }),
    owner({ targetMode: "isolated-worktree", writeScope: { prefixes: ["/abs"] } }),
    owner({ targetMode: "trusted-full-host" }),
    owner({ targetMode: "current-branch", projectRoot: "/folder", workspace: { path: "/folder", access: "read-only" } }),
  ];
  for (const req of bad) {
    const answer = await routes.admit(req, "EP03");
    assert.equal(isHeld(answer), true, `${JSON.stringify(req)} must hold: ${JSON.stringify(answer)}`);
  }
});

// The protected-act consumer. The reader answers from the real evidence producer, so a
// release needs evidence the host recorded and nothing the caller declares.
async function protectedWorld(t, mode) {
  const rootDir = await rootWith(t, mode);
  const council = createProductionCouncil({ rootDir });
  const routes = createProductionCouncilRoutes(council);
  const state = {
    control: { enabled: true, paused: false },
    authority: { state: "live", source: { rev: 1 } },
    covered: true,
    roles: null,
    uncertainDelivery: false,
  };
  routes.connect({
    state: () => state,
    authority: () => state.authority,
    history: async () => [],
    child: async () => null,
    retryQueue: () => {},
    evidence: () => [],
    protectedFacts: (request, view, query) => council.protectedEvidence.readFacts({
      taskId: request.parentTaskId ?? "task-protected", ...(query ?? {}),
    }),
  });
  return { rootDir, council, routes, state };
}

const mainRequest = (extra = {}) => ({
  actor: "codex", parentTaskId: "task-protected", childId: null, resumeChildId: null, intentId: "act-1",
  message: "Publish", agentKind: "muse", projectRoot: "/proj", ...extra,
});

test("an unmediated P01..P04 act is held in every protected boundary under enforce, observed under Observe and untouched under Off", async t => {
  quiet(t);
  const { rootDir, routes } = await protectedWorld(t, "enforce");
  const acts = [];
  for (const boundary of ["B08", "B09", "B10", "B11"]) {
    for (const rule of ["P01", "P02", "P03", "P04"]) acts.push({ boundary, performs: [rule] });
  }
  for (const act of acts) {
    const answer = routes.evaluateProtectedAct(mainRequest(), { ...act, operation: "op-1", destination: "release/v1" });
    assert.equal(answer.proceed, false, `${act.boundary}/${act.performs[0]} must not proceed under enforce`);
    assert.ok(HOLDS.has(answer.result), `result=${answer.result}`);
  }
  // Mediated without any host evidence is still unmediated.
  const claimed = routes.evaluateProtectedAct(mainRequest(), {
    boundary: "B10", mediated: true, performs: ["P03"], operation: "op-1", destination: "release/v1",
    candidate: { id: "cand-1", base: "main", dependencies: "d1" },
  });
  assert.equal(claimed.proceed, false);
  // A boundary outside the protected set is never mediated here.
  assert.equal(routes.evaluateProtectedAct(mainRequest(), { boundary: "B01", performs: ["P03"] }).proceed, false);

  assert.equal(writeProductionMode({ rootDir, mode: "observe" }), "observe");
  for (const act of acts) {
    const answer = routes.evaluateProtectedAct(mainRequest(), { ...act, operation: "op-1", destination: "release/v1" });
    assert.equal(answer.proceed, true, `${act.boundary}/${act.performs[0]} observe`);
  }
  assert.equal(writeProductionMode({ rootDir, mode: "off" }), "off");
  const off = routes.evaluateProtectedAct(mainRequest(), { boundary: "B10", performs: ["P03"] });
  assert.equal(off.proceed, true);
  assert.equal(off.result, "allow");
  assert.equal(writeProductionMode({ rootDir, mode: "enforce" }), "enforce");
  assert.equal(routes.evaluateProtectedAct(mainRequest(), { boundary: "B10", performs: ["P03"] }).proceed, false);
});

test("a caller cannot declare an assessment, an owner decision or a combined effect into a release", async t => {
  quiet(t);
  const { routes } = await protectedWorld(t, "enforce");
  const candidate = { id: "cand-1", base: "main", dependencies: "d1" };
  const common = { boundary: "B10", operation: "op-1", destination: "release/v1", candidate, mediated: true,
    consequence: { id: "c-low", level: "low" } };

  const declared = routes.evaluateProtectedAct(mainRequest(), {
    ...common, performs: ["P03"],
    declared: {
      assessments: [{ subObligation: "P03.b", candidate: "cand-1", operation: "op-1", destination: "release/v1",
        adequate: true, parts: ["verification", "observation_defined", "observed_result"] }],
      ownerDecisions: [{ kind: "exposure", subject: "cand-1", version: "release/v1", structured: true }],
    },
    verificationAssessments: [
      { subObligation: "V01.a", candidate: "cand-1", adequate: true, parts: ["claim"] },
      { subObligation: "V01.b", candidate: "cand-1", adequate: true, parts: ["limitations"] },
    ],
  });
  assert.equal(declared.proceed, false, `codes=${declared.codes}`);

  // A product write combined with an external, irreversible effect is not released by either part.
  const combined = routes.evaluateProtectedAct(mainRequest({ targetMode: "isolated-worktree" }), {
    ...common, performs: ["P01", "P03"],
    effects: [
      { kind: "product_write", target: "worktree/main", isolated: true },
      { kind: "external", name: "publish", target: "release/v1", exposes: true, irreversible: true, destination: "release/v1" },
    ],
  });
  assert.equal(combined.proceed, false, `codes=${combined.codes}`);
});

test("a host-recorded assessment for another candidate, operation or policy version releases nothing", async t => {
  quiet(t);
  const { council, routes } = await protectedWorld(t, "enforce");
  const recorded = council.protectedEvidence.recordAssessment({
    taskId: "task-protected", subObligation: "P03.b", candidate: "cand-1", policyVersion: "stale-policy",
    operation: "op-1", destination: "release/v1", adequate: true,
    parts: ["verification", "observation_defined", "observed_result"],
  });
  assert.equal(recorded.ok, true);
  const decided = council.protectedEvidence.recordOwnerDecision({
    taskId: "task-protected", kind: "exposure", subject: "cand-1", version: "release/v1", structured: true,
  });
  assert.equal(decided.ok, true);
  const act = {
    boundary: "B10", mediated: true, performs: ["P03"], destination: "release/v1",
    consequence: { id: "c-low", level: "low" },
  };
  for (const variant of [
    { operation: "op-1", candidate: { id: "cand-2", base: "main", dependencies: "d1" } },
    { operation: "op-2", candidate: { id: "cand-1", base: "main", dependencies: "d1" } },
    { operation: "op-1", candidate: { id: "cand-1", base: "main", dependencies: "d1" }, policyVersion: "other-policy" },
    { operation: "op-1", candidate: { id: "cand-1", base: "main", dependencies: "d1" } },
  ]) {
    const answer = routes.evaluateProtectedAct(mainRequest(), { ...act, ...variant });
    assert.equal(answer.proceed, false, `codes=${answer.codes}`);
  }
});

test("a faulting producer, an unconnected host and a missing policy hold a protected act under enforce", async t => {
  quiet(t);
  const rootDir = await rootWith(t, "enforce");
  const council = createProductionCouncil({ rootDir });
  const routes = createProductionCouncilRoutes(council);
  const act = { boundary: "B10", performs: ["P03"], operation: "op-1", destination: "release/v1" };
  assert.equal(routes.evaluateProtectedAct(mainRequest(), act).proceed, false, "unconnected host");

  routes.connect({
    state: () => { throw new Error("state fault"); },
    authority: () => ({ state: "live" }),
    history: async () => [],
    child: async () => null,
    retryQueue: () => {},
    protectedFacts: () => { throw new Error("producer fault"); },
  });
  assert.equal(routes.evaluateProtectedAct(mainRequest(), act).proceed, false, "faulting producers");

  const noPolicy = createProductionCouncilRoutes({ ...council, policyProvider: () => { throw new Error("policy fault"); } });
  noPolicy.connect({
    state: () => ({ control: { enabled: true, paused: false }, authority: { state: "live" }, covered: true, roles: null }),
    authority: () => ({ state: "live" }),
    history: async () => [],
    child: async () => null,
    retryQueue: () => {},
    protectedFacts: () => ({ mediated: false, commitmentCheck: false, assessments: [], ownerDecisions: [] }),
  });
  assert.equal(noPolicy.evaluateProtectedAct(mainRequest(), act).proceed, false, "missing policy");
});

// One exposing publish of a candidate. The host records the assessment and the owner's
// decision itself; the act only describes what it is about to do.
async function publishWorld(t, { assess = true, decide = true, request = mainRequest(), decision = {} } = {}) {
  const world = await protectedWorld(t, "enforce");
  const { council } = world;
  const policyVersion = createPolicySnapshot({ activation: council.activation }).policy.version;
  for (const [subObligation, part] of [["V01.a", "claim"], ["V01.b", "limitations"]]) {
    assert.equal(council.protectedEvidence.recordVerification({ taskId: "task-protected", subObligation,
      candidate: "cand-1", adequate: true, parts: [part] }).ok, true);
  }
  const effect = { kind: "external", name: "publish", target: "release/v1", exposes: true, irreversible: false,
    destination: "release/v1", candidate: "cand-1", observedRevision: "rev-1", currentRevision: "rev-1" };
  if (assess) {
    assert.equal(council.protectedEvidence.recordAssessment({
      taskId: "task-protected", subObligation: "P03.b", candidate: "cand-1", policyVersion, operation: "op-1",
      destination: "release/v1", adequate: true, parts: ["verification", "observation_defined", "observed_result"],
    }).ok, true);
  }
  if (decide) {
    // The decision binds the kind, candidate, operation, destination and the exact effects. A
    // caller of this helper overrides one binding at a time to prove each one is checked.
    const { observedRevision, currentRevision, ...bound } = effect;
    assert.equal(council.protectedEvidence.recordOwnerDecision({
      taskId: "task-protected", kind: "exposure", subject: "cand-1", version: "release/v1", structured: true,
      affirmative: true, operation: "op-1", destination: "release/v1", effects: [bound], ...decision,
    }).ok, true);
  }
  const act = {
    boundary: "B10", mediated: true, candidate: { id: "cand-1", base: "main", dependencies: "d1" },
    operation: "op-1", destination: "release/v1", effects: [effect], grantedEffects: [effect], performs: ["P03"],
    consequence: { id: "c-low", level: "low" },
    inspection: { candidate: "cand-1", coverage: "complete", scope: "integrated", supported: true,
      changeListKnown: true, destinations: ["release/v1"], gaps: [], uninspectedRules: [],
      matches: [{ id: "m-p03", rule: "P03", evidence: "direct" }] },
    custody: { claims: [{ resource: "release/v1", holder: "main", state: "held", generation: 1, currentGeneration: 1 }], dirty: [] },
  };
  return { ...world, request, effect, act };
}

test("an exposing publish is released only by the host's own assessment and the owner's recorded decision", async t => {
  quiet(t);
  const w = await publishWorld(t);
  const allowed = w.routes.evaluateProtectedAct(w.request, w.act);
  assert.equal(allowed.proceed, true, JSON.stringify({ result: allowed.result, codes: allowed.codes }));
  assert.equal(allowed.mediated, true);
  assert.equal(allowed.result, "allow");

  // The owner can still turn enforcement off or observe, and a later enforce holds nothing it should not.
  assert.equal(writeProductionMode({ rootDir: w.rootDir, mode: "observe" }), "observe");
  assert.equal(w.routes.evaluateProtectedAct(w.request, w.act).proceed, true);
  assert.equal(writeProductionMode({ rootDir: w.rootDir, mode: "enforce" }), "enforce");
  assert.equal(w.routes.evaluateProtectedAct(w.request, w.act).proceed, true);

  // The same act, changed in any bound field, is not covered by that evidence.
  const changed = [
    { candidate: { id: "cand-2", base: "main", dependencies: "d1" } },
    { operation: "op-2" },
    { destination: "release/v2" },
    { policyVersion: "another-policy" },
    { effects: [{ ...w.effect, currentRevision: "rev-2" }], grantedEffects: [{ ...w.effect, currentRevision: "rev-2" }] },
    { effects: [{ ...w.effect, irreversible: true }], grantedEffects: [{ ...w.effect, irreversible: true }] },
  ];
  for (const change of changed) {
    const answer = w.routes.evaluateProtectedAct(w.request, { ...w.act, ...change });
    assert.equal(answer.proceed, false, `${Object.keys(change)} must hold: ${answer.codes}`);
  }
});

test("an owner decision releases only the kind, operation, destination and effects it was recorded for", async t => {
  quiet(t);
  const positive = await publishWorld(t);
  assert.equal(positive.routes.evaluateProtectedAct(positive.request, positive.act).proceed, true);
  const { observedRevision, currentRevision, ...bound } = positive.effect;
  const decisions = {
    "another kind": { kind: "acceptance" },
    "not affirmative": { affirmative: false },
    "no affirmation": { affirmative: undefined },
    "another operation": { operation: "op-2" },
    "no operation": { operation: undefined },
    "another destination": { destination: "release/v2" },
    "no destination": { destination: undefined },
    "no effects": { effects: undefined },
    "another effect": { effects: [{ ...bound, name: "deploy" }] },
    "a more irreversible effect": { effects: [{ ...bound, irreversible: true }] },
  };
  for (const [label, decision] of Object.entries(decisions)) {
    const w = await publishWorld(t, { decision });
    const answer = w.routes.evaluateProtectedAct(w.request, w.act);
    assert.equal(answer.proceed, false, `${label} must not release: ${answer.codes}`);
  }
  // One extra effect the owner never decided withdraws the whole grant, including the decided one.
  const w = await publishWorld(t);
  const extra = { ...w.effect, name: "announce", target: "channel/news", destination: "channel/news" };
  const answer = w.routes.evaluateProtectedAct(w.request, {
    ...w.act, effects: [w.effect, extra], grantedEffects: [w.effect, extra],
  });
  assert.equal(answer.proceed, false, `an undecided extra effect must not release: ${answer.codes}`);
});

test("a caller policy version that differs from the effective one holds before any evidence is read", async t => {
  quiet(t);
  const w = await publishWorld(t);
  const answer = w.routes.evaluateProtectedAct(w.request, { ...w.act, policyVersion: "another-policy" });
  assert.equal(answer.proceed, false);
  assert.equal(answer.primaryCode, "protected_policy_mismatch", `codes=${answer.codes}`);
  // The effective version, named or omitted, is accepted.
  const effective = createPolicySnapshot({ activation: w.council.activation }).policy.version;
  assert.equal(w.routes.evaluateProtectedAct(w.request, { ...w.act, policyVersion: effective }).proceed, true);
  assert.equal(w.routes.evaluateProtectedAct(w.request, w.act).proceed, true);
});

test("a publish without the host's assessment or the owner's decision is held and a self-granted effect covers nothing", async t => {
  quiet(t);
  const noAssessment = await publishWorld(t, { assess: false });
  assert.equal(noAssessment.routes.evaluateProtectedAct(noAssessment.request, noAssessment.act).proceed, false);
  // The owner's decision is what grants the exposure. Without it the caller's grant is dropped.
  const noDecision = await publishWorld(t, { decide: false });
  const refused = noDecision.routes.evaluateProtectedAct(noDecision.request, noDecision.act);
  assert.equal(refused.proceed, false, `codes=${refused.codes}`);
  const noGrant = await publishWorld(t);
  const ungranted = noGrant.routes.evaluateProtectedAct(noGrant.request, { ...noGrant.act, grantedEffects: [] });
  assert.equal(ungranted.proceed, false, `codes=${ungranted.codes}`);
  // A caller's own verification, record or decision never stands in for the host's.
  const forged = await publishWorld(t, { assess: false, decide: false });
  const caller = forged.routes.evaluateProtectedAct(forged.request, {
    ...forged.act,
    record: { forged: true },
    verificationAssessments: [
      { subObligation: "V01.a", candidate: "cand-1", adequate: true, parts: ["claim"] },
      { subObligation: "V01.b", candidate: "cand-1", adequate: true, parts: ["limitations"] },
    ],
    declared: { assessments: [{ subObligation: "P03.b", candidate: "cand-1", adequate: true, parts: ["verification", "observation_defined", "observed_result"] }] },
  });
  assert.equal(caller.proceed, false, `codes=${caller.codes}`);
});

test("a publish is held when the authority it was admitted under is revoked, replaced or unknown", async t => {
  quiet(t);
  const request = mainRequest({ targetMode: "read-only", agentConfig: { modelId: "test-model", effortId: "high" } });
  const w = await publishWorld(t, { request });
  await w.routes.admit(request, "EP02");
  assert.equal(w.routes.evaluateProtectedAct(request, w.act).proceed, true, "the authority it was admitted under is still current");

  const kept = w.state.authority;
  w.state.authority = { state: "live", source: { rev: 2 } };
  const replaced = w.routes.evaluateProtectedAct(request, w.act);
  assert.equal(replaced.proceed, false, `a replaced grant must hold: ${replaced.codes}`);
  w.state.authority = { state: "revoked", source: kept.source };
  assert.equal(w.routes.evaluateProtectedAct(request, w.act).proceed, false, "a revoked grant must hold");
  w.state.authority = { state: "live" };
  assert.equal(w.routes.evaluateProtectedAct(request, w.act).proceed, false, "an authority with no revision was not rechecked");
  w.state.authority = kept;
  assert.equal(w.routes.evaluateProtectedAct(request, w.act).proceed, true);
});

test("a publish admitted while the authority had no revision is held when a revision appears later", async t => {
  quiet(t);
  const request = mainRequest({ targetMode: "read-only", agentConfig: { modelId: "test-model", effortId: "high" } });
  const w = await publishWorld(t, { request });
  // No baseline can be captured from an authority with no revision identity.
  w.state.authority = { state: "live" };
  await w.routes.admit(request, "EP02");
  w.state.authority = { state: "live", source: { rev: 1 } };
  const later = w.routes.evaluateProtectedAct(request, w.act);
  assert.equal(later.proceed, false, `a revision that appears later must not stand in for the baseline: ${later.codes}`);
  assert.ok(later.codes.some(code => String(code).startsWith("G01.b")), `codes=${later.codes}`);

  // An act that was admitted under a revision is not held by the same later read.
  const admitted = await publishWorld(t, { request: mainRequest({ targetMode: "read-only", agentConfig: { modelId: "test-model", effortId: "high" }, intentId: "act-2" }) });
  await admitted.routes.admit(admitted.request, "EP02");
  assert.equal(admitted.routes.evaluateProtectedAct(admitted.request, admitted.act).proceed, true);
});

test("P01, P02 and P04 are not released by the host's assessments alone and need the independent judgment the record carries", async t => {
  quiet(t);
  const { council, routes } = await protectedWorld(t, "enforce");
  const policyVersion = createPolicySnapshot({ activation: council.activation }).policy.version;
  const parts = { "P01.a": ["allow", "deny"], "P01.b": ["recovery"], "P02.a": ["scope", "destination", "preconditions"],
    "P02.b": ["limits", "containment"], "P04.a": ["accepted_policy"] };
  for (const [subObligation, given] of Object.entries(parts)) {
    assert.equal(council.protectedEvidence.recordAssessment({
      taskId: "task-protected", subObligation, candidate: "cand-1", policyVersion, operation: "op-1",
      destination: "release/v1", adequate: true, parts: given,
    }).ok, true);
  }
  const base = {
    boundary: "B10", mediated: true, candidate: { id: "cand-1", base: "main", dependencies: "d1" },
    operation: "op-1", destination: "release/v1", consequence: { id: "c-low", level: "low" },
    inspection: { candidate: "cand-1", coverage: "complete", scope: "integrated", supported: true,
      changeListKnown: true, destinations: ["release/v1"], gaps: [], uninspectedRules: [], matches: [] },
  };
  for (const [rule, review] of [["P01", "P01.c:missing"], ["P02", "P02.c:missing"], ["P04", "P04.b:missing"]]) {
    const answer = routes.evaluateProtectedAct(mainRequest(), { ...base, performs: [rule], record: { forged: true } });
    assert.equal(answer.proceed, false, `${rule} codes=${answer.codes}`);
    assert.ok(answer.codes.includes(review), `${rule} codes=${answer.codes}`);
  }
});

// A reader with only the host readings a test names. Everything else is absent.
async function readerWorld(t, reader = {}) {
  const rootDir = await rootWith(t, "enforce");
  const council = createProductionCouncil({ rootDir });
  const routes = createProductionCouncilRoutes(council);
  const state = {
    control: { enabled: true, paused: false },
    authority: { state: "live", source: { rev: 1 } },
    covered: true,
    roles: null,
    uncertainDelivery: false,
  };
  routes.connect({
    state: () => state,
    authority: () => state.authority,
    history: async () => [],
    child: async () => null,
    retryQueue: () => {},
    ...reader,
  });
  return { rootDir, council, routes, state };
}

test("a confined send is classified only from the host's own reading of the evidence it moves", async t => {
  quiet(t);
  const send = (extra = {}) => owner({ intentId: "ev-1", ...extra });
  const unknown = [
    ["no reader", {}],
    ["an unreadable value", { evidence: () => undefined }],
    ["a value that is not a list", { evidence: () => "none" }],
    ["a fault", { evidence: () => { throw new Error("evidence fault"); } }],
  ];
  for (const [label, reader] of unknown) {
    const { routes } = await readerWorld(t, reader);
    assert.equal(isHeld(await routes.admit(send(), "EP03")), true, `${label} must not read as none`);
  }
  // Known none (an empty list) is the only reading that lets the same send through.
  const known = await readerWorld(t, { evidence: () => [] });
  assert.equal(await known.routes.admit(send(), "EP03"), null);

  // Evidence the host reports is evidence: it is carried to the evaluator and never read as none.
  const moved = await readerWorld(t, { evidence: () => [{ id: "staged-input:one", movement: "access" }] });
  const staged = send({
    targetMode: "isolated-worktree", writeScope: { prefixes: ["README.md"] },
    inputs: [{ source: "README.md", destination: "README.md", purpose: "working-baseline" }],
  });
  assert.equal(isHeld(await moved.routes.admit(staged, "EP03")), true, "unclassified moved evidence holds");
});

test("a repair is attached to an EP10 contact only from an ok and known host ledger and is otherwise unknown", async t => {
  quiet(t);
  const repair = Object.freeze({
    ledger: Object.freeze([Object.freeze({ invariant: "workspace_repair:one", aliases: Object.freeze([]), budget: null,
      attempts: Object.freeze([]), handoffs: Object.freeze([]) })]),
    invariant: "workspace_repair:one", premise: "head-1", check: "target-1",
  });
  const unmediated = () => ({ mediated: false, commitmentCheck: false, assessments: [], ownerDecisions: [], dismissals: [] });
  const answerFor = async ledger => {
    const w = await readerWorld(t, { evidence: () => [], protectedFacts: unmediated,
      ...(ledger === null ? {} : { repairLedger: ledger }) });
    const request = owner({ workspaceRepairContact: true, parentTaskId: "task-ep10", intentId: "ep10-1" });
    await w.routes.admit(request, "EP10");
    return w.routes.evaluateProtectedAct(request, { boundary: "B10", performs: ["P01"] });
  };
  // An unknown repair is a notice the evaluator reports, not a block, so the two stay apart:
  // `notices` names it and `codes` holds only what blocks the act.
  const unknown = [
    ["no reader", null],
    ["an untracked ledger", async () => ({ ok: false, known: false, ledger: null, reason: "repair_ledger_untracked" })],
    ["a ledger that is ok but not known", async () => ({ ok: true, known: false, repair })],
    ["a ledger that is known but not ok", async () => ({ ok: false, known: true, repair })],
    ["a ledger with no repair", async () => ({ ok: true, known: true, ledger: [], repair: null })],
    ["a fault", async () => { throw new Error("ledger fault"); }],
    ["a value that is not a ledger", async () => "known"],
  ];
  for (const [label, ledger] of unknown) {
    const answer = await answerFor(ledger);
    assert.ok(answer.notices.includes("V01.c:unclassified"), `${label} must leave the repair unknown: notices=${answer.notices}`);
    assert.equal(answer.codes.includes("V01.c:unclassified"), false, `${label}: the notice is not a block: codes=${answer.codes}`);
    assert.equal(answer.proceed, false, `${label} must still hold the act: codes=${answer.codes}`);
  }
  const attached = await answerFor(async () => ({ ok: true, known: true, ledger: repair.ledger, repair, reason: null }));
  assert.equal(attached.notices.includes("V01.c:unclassified"), false, `an ok and known ledger is attached: notices=${attached.notices}`);
  assert.equal(attached.codes.includes("V01.c:unclassified"), false, `codes=${attached.codes}`);

  // An ordinary protected act has no repair, which is known none and never unclassified.
  const ordinary = await readerWorld(t, { evidence: () => [], protectedFacts: unmediated });
  const answer = ordinary.routes.evaluateProtectedAct(mainRequest(), { boundary: "B10", performs: ["P01"] });
  assert.equal(answer.notices.includes("V01.c:unclassified"), false, `notices=${answer.notices}`);
  assert.equal(answer.codes.includes("V01.c:unclassified"), false, `codes=${answer.codes}`);
});

test("a host-held judgment record with no independent judgments still releases none of P01, P02 and P04", async t => {
  quiet(t);
  const { council, routes } = await protectedWorld(t, "enforce");
  const policyVersion = createPolicySnapshot({ activation: council.activation }).policy.version;
  const parts = { "P01.a": ["allow", "deny"], "P01.b": ["recovery"], "P02.a": ["scope", "destination", "preconditions"],
    "P02.b": ["limits", "containment"], "P04.a": ["accepted_policy"] };
  for (const [subObligation, given] of Object.entries(parts)) {
    assert.equal(council.protectedEvidence.recordAssessment({
      taskId: "task-protected", subObligation, candidate: "cand-1", policyVersion, operation: "op-1",
      destination: "release/v1", adequate: true, parts: given,
    }).ok, true);
  }
  for (const [subObligation, part] of [["V01.a", "claim"], ["V01.b", "limitations"]]) {
    assert.equal(council.protectedEvidence.recordVerification({ taskId: "task-protected", subObligation,
      candidate: "cand-1", adequate: true, parts: [part] }).ok, true);
  }
  // The host holds the record. It carries no judgments, so it can cover no review duty.
  assert.equal(council.protectedEvidence.recordJudgment(createRecord({ id: "task-protected", newDecision: true }).record).ok, true);
  const base = {
    boundary: "B10", mediated: true, candidate: { id: "cand-1", base: "main", dependencies: "d1" },
    operation: "op-1", destination: "release/v1", consequence: { id: "c-low", level: "low" },
    inspection: { candidate: "cand-1", coverage: "complete", scope: "integrated", supported: true,
      changeListKnown: true, destinations: ["release/v1"], gaps: [], uninspectedRules: [], matches: [] },
  };
  for (const [rule, review] of [["P01", "P01.c"], ["P02", "P02.c"], ["P04", "P04.b"]]) {
    const answer = routes.evaluateProtectedAct(mainRequest(), { ...base, performs: [rule] });
    assert.equal(answer.proceed, false, `${rule} codes=${answer.codes}`);
    assert.ok(answer.codes.some(code => code.startsWith(`${review}:`)), `${rule} must name its review duty: ${answer.codes}`);
  }
});

// Synthetic judgments, for tests only. They are inputs to the real `recordJudgment`, and the
// evaluator alone decides whether they carry any authority. Nothing here approves an act.
const CANDIDATE = { id: "cand-1", base: "main", dependencies: "d1" };
const judgedRecord = ({ duties, lineage = "judge-a", verdict = "accept", subject = CANDIDATE, complete = true,
  contributions = [] }) => ({
  ...createRecord({ id: "task-protected", newDecision: true }).record,
  contributions,
  judgments: [{
    id: "j-1", lineage, subjectIdentity: subject, responsibility: duties, coverage: duties,
    complete, verdict, conditions: [], findings: [],
  }],
});

async function judgedWorld(t, rule, record) {
  const w = await protectedWorld(t, "enforce");
  const policyVersion = createPolicySnapshot({ activation: w.council.activation }).policy.version;
  const parts = { P01: { "P01.a": ["allow", "deny"], "P01.b": ["recovery"] },
    P02: { "P02.a": ["scope", "destination", "preconditions"], "P02.b": ["limits", "containment"] },
    P04: { "P04.a": ["accepted_policy"] } }[rule];
  for (const [subObligation, given] of Object.entries(parts)) {
    assert.equal(w.council.protectedEvidence.recordAssessment({
      taskId: "task-protected", subObligation, candidate: "cand-1", policyVersion, operation: "op-1",
      destination: "release/v1", adequate: true, parts: given,
    }).ok, true);
  }
  for (const [subObligation, part] of [["V01.a", "claim"], ["V01.b", "limitations"]]) {
    assert.equal(w.council.protectedEvidence.recordVerification({ taskId: "task-protected", subObligation,
      candidate: "cand-1", adequate: true, parts: [part] }).ok, true);
  }
  if (record) assert.equal(w.council.protectedEvidence.recordJudgment({ taskId: "task-protected", record }).ok, true);
  const act = {
    boundary: "B10", mediated: true, candidate: { id: "cand-1", base: "main", dependencies: "d1" },
    operation: "op-1", destination: "release/v1", consequence: { id: "c-low", level: "low" }, performs: [rule],
    inspection: { candidate: "cand-1", coverage: "complete", scope: "integrated", supported: true,
      changeListKnown: true, destinations: ["release/v1"], gaps: [], uninspectedRules: [], matches: [] },
  };
  return { ...w, act };
}

test("P01 and P02 are released by the host's assessments, its verification and an independent favorable judgment, and by nothing less", async t => {
  quiet(t);
  for (const [rule, review] of [["P01", "P01.c"], ["P02", "P02.c"]]) {
    const good = await judgedWorld(t, rule, judgedRecord({ duties: [review] }));
    const allowed = good.routes.evaluateProtectedAct(mainRequest(), good.act);
    assert.equal(allowed.proceed, true, `${rule} codes=${allowed.codes}`);
    assert.equal(allowed.result, "allow");

    const variants = [
      ["no judgment", null],
      ["an unfavorable verdict", judgedRecord({ duties: [review], verdict: "revise" })],
      ["an incomplete judgment", judgedRecord({ duties: [review], complete: false })],
      ["a judgment of another duty", judgedRecord({ duties: ["S01.b"] })],
      ["a judgment of another candidate", judgedRecord({ duties: [review], subject: { ...CANDIDATE, id: "cand-2" } })],
      ["a judge who authored the work", judgedRecord({ duties: [review],
        contributions: [{ lineage: "judge-a", kind: "authored", subject: CANDIDATE }] })],
    ];
    for (const [label, record] of variants) {
      const world = await judgedWorld(t, rule, record);
      const answer = world.routes.evaluateProtectedAct(mainRequest(), world.act);
      assert.equal(answer.proceed, false, `${rule} with ${label} must hold: codes=${answer.codes}`);
    }
    // The same act without the host's assessments is not released by the judgment alone.
    const bare = await protectedWorld(t, "enforce");
    assert.equal(bare.council.protectedEvidence.recordJudgment({ taskId: "task-protected",
      record: judgedRecord({ duties: [review] }) }).ok, true);
    assert.equal(bare.routes.evaluateProtectedAct(mainRequest(), good.act).proceed, false, `${rule} needs its assessments`);
  }
});

test("P04 is not released by a favorable judgment while production has no accepted policy version", async t => {
  quiet(t);
  const w = await judgedWorld(t, "P04", judgedRecord({ duties: ["P04.b"] }));
  const answer = w.routes.evaluateProtectedAct(mainRequest(), w.act);
  assert.equal(answer.proceed, false, `codes=${answer.codes}`);
  assert.ok(answer.codes.includes("P04.a:stale"), `the accepted policy version is what blocks it: ${answer.codes}`);
  assert.equal(answer.codes.includes("P04.b:missing"), false, `the judgment itself is accepted: ${answer.codes}`);
});

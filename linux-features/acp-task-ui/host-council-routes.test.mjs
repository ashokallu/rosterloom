// End-to-end tests for host-side Council trusted fact producers (current-branch and
// assigned-folder custody, dirty scope, rival writers, recovery, stale recheck, and
// mediated P01..P04 assessed evidence) through actual createAcpChildTaskHost routes.
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { createChildTaskStore } from "./child-task-store-v2.mjs";
import { createRecord } from "./council-judgment.mjs";
import { createAcpChildTaskHost } from "./host-child-task-service.mjs";
import { createAttemptStore } from "./host-council-attempts.mjs";
import { evaluateHostBoundary } from "./host-council-admission.mjs";
import { writeProductionMode } from "./host-council-mode.mjs";
import { createPolicySnapshot, isolatedActivation } from "./host-council-policy.mjs";
import { createProductionCouncil, createProtectedActEvidenceProducer } from "./host-council-production.mjs";
import { createCouncilRoutes, routeOf } from "./host-council-routes.mjs";
import { inspectCurrentCheckout } from "./host-current-checkout-target.mjs";
import { validateAssignedFolder } from "./host-assigned-folder.mjs";

const quiet = t => t.mock.method(console, "warn", () => {});
const modelOptions = [{ id: "test-model", label: "Test model", effortOptions: [{ id: "high", label: "High" }] }];
const agentConfig = {
  kind: "test-agent",
  modelId: "test-model",
  effortId: "high",
  runtimeRevision: "a".repeat(64),
  catalogRevision: createHash("sha256").update(JSON.stringify(modelOptions)).digest("hex"),
};

/**
 * Minimal route adapter that mirrors how host-council-production-routes.mjs will
 * consume the host's new `reader.custody`, `reader.custodySync`, and `reader.protectedFacts`
 * producers while honoring live Off/Observe/Enforce mode from createProductionCouncil.
 */
function buildProducerConsumerRoutes(council, { beforePrepareContact = null } = {}) {
  const activeRequest = new AsyncLocalStorage();
  const attempts = createAttemptStore({
    records: [createRecord({ id: "parent", newDecision: true }).record],
    ledgers: [],
  });
  let reader = null;
  const modeOf = () => council.mode();

  const inner = createCouncilRoutes({
    activation: council.activation,
    store: attempts,
    lookup: req => council.lookup(req),
    policyProvider: req => council.policyProvider(req),
    hooks: {
      async refresh(view) {
        const req = activeRequest.getStore();
        if (!reader || !req) return {};
        if (req.targetMode === "current-branch" || req.assignedWorkspace != null) {
          const custody = await reader.custody(req, view);
          const protectedFacts = reader.protectedFacts(req, view);
          return { request: req, custody, protectedFacts };
        }
        return { request: req };
      },
      facts(view, snapshot) {
        const req = activeRequest.getStore();
        if (!reader || !req || snapshot?.request !== req) return {};
        if (req.targetMode === "current-branch" || req.assignedWorkspace != null) {
          const liveCustody = reader.custodySync(req, view);
          const active = liveCustody.ok ? liveCustody : snapshot.custody;
          if (!active || !active.ok || active.stale) return {};
          const recovery = reader.protectedFacts(req, view).checkoutRecovery;
          return {
            custody: active.custody,
            evidence: [],
            reliance: { candidate: false, evidence: [], proposal: null, premises: [] },
            repair: null,
            ...(recovery.mediated && recovery.reversible ? { operation: { destination: null, performs: [] } } : {}),
          };
        }
        return {};
      },
      lifecycle: () => ({ ledgerIds: [] }),
    },
  });

  const run = (request, work) => {
    const mode = modeOf();
    if (mode === "off") return null;
    const out = activeRequest.run(request, work);
    if (typeof out?.then === "function") return out.then(val => (mode === "enforce" ? val ?? null : null));
    return mode === "enforce" ? out ?? null : null;
  };

  return {
    get reader() { return reader; },
    get observeOnly() { return modeOf() !== "enforce"; },
    connect(hostReader) { reader = hostReader; inner.connect(hostReader); },
    admit: (req, route) => run(req, () => inner.admit(req, route)),
    check: (req, route) => run(req, () => inner.check(req, route)),
    claim: req => run(req, () => inner.claim(req)),
    framed: req => { if (modeOf() !== "off") inner.framed(req); return null; },
    prepareWorkspace: req => run(req, () => inner.prepareWorkspace(req)),
    assertWorkspace: req => run(req, () => inner.assertWorkspace(req)),
    async prepareContact(req) {
      if (typeof beforePrepareContact === "function") await beforePrepareContact(req);
      return run(req, () => inner.prepareContact(req));
    },
    assertContact: (req, opts) => run(req, () => inner.assertContact(req, opts)),
    sessionOpened: req => { inner.sessionOpened(req); },
    fallback: (req, err) => { inner.fallback(req, err); },
    preparePrompt: req => run(req, () => inner.preparePrompt(req)),
    previewPrompt: req => run(req, () => inner.previewPrompt(req)),
    assertPrompt: req => run(req, () => inner.assertPrompt(req)),
    promptStarted: (req, op) => { inner.promptStarted(req, op); },
    steerDelivered: req => { inner.steerDelivered(req); },
    submitted: async () => null,
    finish: (req, res, opts) => { inner.finish(req, res, opts); },
    note: () => {},
    flush: async () => { await inner.flush(); },
  };
}

async function createServiceWorld(t, mode = "enforce", { beforePrepareContact = null, slowPrompt = null } = {}) {
  const base = await mkdtemp(path.join(tmpdir(), "council-host-producers-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const rootDir = path.join(base, "state");
  const repoDir = path.join(base, "repo");
  const plainDir = path.join(base, "assigned-folder");
  await mkdir(path.join(rootDir, "council-production"), { recursive: true, mode: 0o700 });
  if (mode !== null) {
    await writeFile(path.join(rootDir, "council-production", "config.json"), JSON.stringify({ version: 1, mode }), { mode: 0o600 });
  }
  await mkdir(path.join(repoDir, "src"), { recursive: true });
  await writeFile(path.join(repoDir, "src", "app.js"), "export const v = 1;\n");
  await writeFile(path.join(repoDir, "other.txt"), "baseline\n");
  const git = (...args) => execFileSync("/usr/bin/git", ["-C", repoDir, "-c", "core.hooksPath=/dev/null", ...args], { encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  git("add", ".");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "initial");
  await mkdir(plainDir, { recursive: true });

  const council = createProductionCouncil({ rootDir });
  const councilRoutes = buildProducerConsumerRoutes(council, { beforePrepareContact });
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
    resumeSession: async ({ childId, sessionId }) => ({ sessionId, connectionId: "conn", jobId: "job", provider: "test-agent", model: "test-model", resumed: true }),
    loadSession: async ({ childId, sessionId }) => ({ sessionId, connectionId: "conn", jobId: "job", provider: "test-agent", model: "test-model", loaded: true }),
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

  // Register real current-checkout writer prover using inspectCurrentCheckout.
  host.registerCheckoutWriterProver("test-agent", async ({ checkout }) => ({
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

  let afTurn = 0;
  const sendAssignedFolder = async (extra = {}) => {
    afTurn += 1;
    const turnId = `af-turn-${afTurn}`;
    const workspace = extra.workspace ?? { path: plainDir, access: "read-write" };
    const cfg = { ...agentConfig, targetMode: "current-branch", workspace };
    const sel = { conversationId: "parent", agentKinds: ["test-agent"], agentConfigs: [cfg], projectRoot: null };
    const prep = await host.prepareGrant(sel);
    assert.equal(prep.ok, true, prep.error ?? prep.code);
    const committed = await host.grantCommit({ ...sel, threadId: "parent", turnId, intentId: prep.json.intentId });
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

  return { rootDir, repoDir, plainDir, git, council, councilRoutes, host, calls, sendCurrentBranch, sendAssignedFolder };
}

test("current-branch write passes on clean or scope-separated checkout and holds on conflicting dirty checkout across Off/Observe/Enforce/rollback", async t => {
  quiet(t);
  const w = await createServiceWorld(t, "enforce");

  // 1. Clean current-branch write with real grant + pre-gate checkout proof + P02 recovery -> ALLOW.
  const clean = await w.sendCurrentBranch();
  assert.equal(clean.ok, true, clean.error ?? clean.code);
  assert.deepEqual(w.calls, { create: 1, prompt: 1 });

  // Cancel first child so it is not an active rival writer for the next checks.
  await w.host.cancel({ conversationId: "parent", childId: clean.json.childId });

  // 2. Dirty file outside explicit writeScope -> separated: true -> ALLOW.
  await writeFile(path.join(w.repoDir, "other.txt"), "owner edit outside scope\n");
  const separated = await w.sendCurrentBranch({ intentId: "cb-sep-1", writeScope: { prefixes: ["src"] } });
  assert.equal(separated.ok, true, separated.error ?? separated.code);
  assert.deepEqual(w.calls, { create: 2, prompt: 2 });
  await w.host.cancel({ conversationId: "parent", childId: separated.json.childId });

  // 3. Unscoped dirty checkout -> separated: false -> HOLD under enforce (provider never contacted).
  const heldUnscoped = await w.sendCurrentBranch();
  assert.equal(heldUnscoped.ok, false);
  assert.equal(heldUnscoped.code, "council_admission_held");
  assert.ok(heldUnscoped.council.codes.includes("S02.b:conflict"), `codes=${heldUnscoped.council.codes}`);
  assert.deepEqual(w.calls, { create: 2, prompt: 2 });

  // 4. Dirty file inside writeScope -> S02.b:conflict HOLD under enforce.
  await writeFile(path.join(w.repoDir, "src", "app.js"), "owner dirty inside scope\n");
  const heldInScope = await w.sendCurrentBranch({ intentId: "cb-in-1", writeScope: { prefixes: ["src"] } });
  assert.equal(heldInScope.ok, false);
  assert.equal(heldInScope.code, "council_admission_held");
  assert.ok(heldInScope.council.codes.includes("S02.b:conflict"), `codes=${heldInScope.council.codes}`);
  assert.deepEqual(w.calls, { create: 2, prompt: 2 });

  // 5. Live rollback to observe and off allows the send without restart; re-enabling enforce restores hold.
  assert.equal(writeProductionMode({ rootDir: w.rootDir, mode: "observe" }), "observe");
  const observed = await w.sendCurrentBranch();
  assert.equal(observed.ok, true, observed.error ?? observed.code);
  assert.deepEqual(w.calls, { create: 3, prompt: 3 });
  await w.host.cancel({ conversationId: "parent", childId: observed.json.childId });

  assert.equal(writeProductionMode({ rootDir: w.rootDir, mode: "off" }), "off");
  const offSend = await w.sendCurrentBranch();
  assert.equal(offSend.ok, true, offSend.error ?? offSend.code);
  assert.deepEqual(w.calls, { create: 4, prompt: 4 });
  await w.host.cancel({ conversationId: "parent", childId: offSend.json.childId });

  assert.equal(writeProductionMode({ rootDir: w.rootDir, mode: "enforce" }), "enforce");
  const heldAgain = await w.sendCurrentBranch();
  assert.equal(heldAgain.ok, false);
  assert.equal(heldAgain.code, "council_admission_held");
  assert.deepEqual(w.calls, { create: 4, prompt: 4 });
});

test("current-branch write holds on active rival writer, stale checkout HEAD drift, and forged proof", async t => {
  quiet(t);
  // 1. Active rival writer on same checkout triggers S02.a:conflict under enforce.
  let releaseFirst;
  const firstHold = new Promise(resolve => { releaseFirst = resolve; });
  t.after(() => releaseFirst());
  const wRival = await createServiceWorld(t, "enforce", {
    slowPrompt: async count => { if (count === 1) await firstHold; },
  });
  const firstPromise = wRival.sendCurrentBranch({ message: "First active writer" });
  // Wait until first writer has created its session and entered sendMessage.
  for (let i = 0; i < 200 && wRival.calls.prompt < 1; i += 1) await new Promise(r => setTimeout(r, 10));
  assert.equal(wRival.calls.prompt, 1);

  const second = await wRival.sendCurrentBranch({ message: "Rival writer" });
  assert.equal(second.ok, false);
  assert.equal(second.code, "council_admission_held");
  assert.ok(second.council.codes.includes("S02.a:conflict"), `codes=${second.council.codes}`);
  assert.equal(wRival.calls.create, 1);
  releaseFirst();
  const firstDone = await firstPromise;
  assert.equal(firstDone.ok, true, firstDone.error ?? firstDone.code);

  // 2. Stale checkout drift: HEAD advances between admit and prepareContact -> held before provider contact.
  let mutated = false;
  let wStale;
  wStale = await createServiceWorld(t, "enforce", {
    beforePrepareContact: async () => {
      if (mutated) return;
      mutated = true;
      await writeFile(path.join(wStale.repoDir, "other.txt"), "committed mid-flight\n");
      wStale.git("add", "other.txt");
      wStale.git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "drift");
    },
  });
  const drifted = await wStale.sendCurrentBranch({ message: "Drifting write" });
  assert.equal(drifted.ok, false);
  assert.equal(drifted.code, "council_admission_held");
  assert.deepEqual(wStale.calls, { create: 0, prompt: 0 });

  // 3. Forged/unverified directBranchProof on an arbitrary request object is rejected by reader.custody.
  const forgedReq = {
    actor: "user", parentTaskId: "parent", childId: null, resumeChildId: null,
    projectRoot: wStale.repoDir, targetMode: "current-branch", acknowledgedDirectBranch: true,
    directBranchProof: { checkoutPath: wStale.repoDir, headCommit: "a".repeat(40), writerId: "forged" },
  };
  const forgedCustody = await wStale.councilRoutes.reader.custody(forgedReq, { route: "EP03", actor: "new/forged" });
  assert.equal(forgedCustody.ok, false);
  assert.equal(forgedCustody.reason, "checkout_proof_missing");

  // 4. Repair ledger honestly reports unknown (never fabricates EP10 repair history).
  const repair = await wStale.councilRoutes.reader.repairLedger(forgedReq, { route: "EP10" });
  assert.equal(repair.ok, false);
  assert.equal(repair.known, false);
  assert.equal(repair.ledger, null);
});

test("assigned-folder write allows clean empty folder and holds non-empty unbacked folder under enforce", async t => {
  quiet(t);
  const w = await createServiceWorld(t, "enforce");

  // 1. Clean empty assigned folder -> ALLOW under enforce.
  const emptyOk = await w.sendAssignedFolder();
  assert.equal(emptyOk.ok, true, emptyOk.error ?? emptyOk.code);
  assert.deepEqual(w.calls, { create: 1, prompt: 1 });
  await w.host.cancel({ conversationId: "parent", childId: emptyOk.json.childId });

  // 2. Non-empty unbacked assigned folder -> S02.b:conflict & P02 unbacked HOLD under enforce.
  await writeFile(path.join(w.plainDir, "existing.txt"), "unbacked owner file\n");
  const heldPlain = await w.sendAssignedFolder();
  assert.equal(heldPlain.ok, false);
  assert.equal(heldPlain.code, "council_admission_held");
  assert.ok(heldPlain.council.codes.includes("S02.b:conflict"), `codes=${heldPlain.council.codes}`);
  assert.deepEqual(w.calls, { create: 1, prompt: 1 });

  // 3. Observe mode allows the non-empty assigned folder without blocking host.
  assert.equal(writeProductionMode({ rootDir: w.rootDir, mode: "observe" }), "observe");
  const obsPlain = await w.sendAssignedFolder();
  assert.equal(obsPlain.ok, true, obsPlain.error ?? obsPlain.code);
  assert.deepEqual(w.calls, { create: 2, prompt: 2 });
});

test("mediated P01..P04 assessed evidence releases only with exact host assessments/decisions and keeps unmediated/stale/caller acts blocked", () => {
  const producer = createProtectedActEvidenceProducer();
  const policy = createPolicySnapshot({ activation: isolatedActivation({ mode: "enforce" }) });
  const policyVersion = policy.policy.version;
  const candidate = { id: "cand-1", base: "main", dependencies: "d1" };
  const inspection = {
    candidate: "cand-1", coverage: "complete", scope: "integrated", supported: true,
    changeListKnown: true, destinations: ["release/v1"], gaps: [], uninspectedRules: [],
    matches: [{ id: "m-p03", rule: "P03", evidence: "direct" }],
  };
  const baseTrusted = {
    request: { kind: "fresh", outcome: "release", newAllocation: false, objective: "ship" },
    authority: {
      state: "live", evaluatedRevision: 1, currentRevision: 1,
      grants: [{
        actor: "main", route: "release", folder: "/proj",
        effects: [{ kind: "external", name: "publish", target: "release/v1", exposes: true, irreversible: false, destination: "release/v1", candidate: "cand-1", observedRevision: "rev-1", currentRevision: "rev-1" }],
      }],
    },
    operation: {
      id: "op-1", actor: "main", role: "main", route: "release", folder: "/proj", target: "release/v1", destination: "release/v1",
      effects: [{ kind: "external", name: "publish", target: "release/v1", exposes: true, irreversible: false, destination: "release/v1", candidate: "cand-1", observedRevision: "rev-1", currentRevision: "rev-1" }],
      performs: ["P03"], consequence: { id: "c-low", level: "low" },
    },
    roles: { workflow: "neutral", declaration: "empty", selections: {} },
    evidence: [],
    deliveries: [],
    custody: { claims: [{ resource: "release/v1", holder: "main", state: "held", generation: 1, currentGeneration: 1 }], dirty: [] },
    reliance: { candidate: true, evidence: [], proposal: null, premises: [] },
    disputes: [],
    repair: null,
    recordSupport: true,
    candidate,
    inspection,
    policy: policy.policy,
    overlays: { state: "baseline_only", rules: [] },
  };
  // Real producer accepts verified V01.a/V01.b assessments; rejected shapes stay out.
  assert.equal(producer.recordVerification({
    taskId: "t-p03", subObligation: "V01.a", candidate: "cand-1", adequate: true, parts: ["claim"],
  }).ok, true);
  assert.equal(producer.recordVerification({
    taskId: "t-p03", subObligation: "V01.b", candidate: "cand-1", adequate: true, parts: ["limitations"],
  }).ok, true);
  assert.equal(producer.recordVerification({
    taskId: "t-p03", subObligation: "V01.a", candidate: "cand-1", adequate: true, parts: ["claim"], verified: false,
  }).ok, false);
  assert.equal(producer.recordVerification({
    taskId: "t-p03", subObligation: "P03.b", candidate: "cand-1", adequate: true, parts: ["verification", "observation_defined"],
  }).ok, false);
  assert.equal(producer.recordAssessment({
    taskId: "t-v01", subObligation: "V01.a", candidate: "cand-1", policyVersion, adequate: true, parts: ["claim"],
  }).ok, true);
  const modes = policy.modes.map(item => ({ ...item, mode: "enforce", qualified: true }));

  // 1. Unmediated boundary -> commitmentCheck: false, no assessments/decisions -> BLOCKS.
  const unmediatedFacts = producer.readFacts({ taskId: "t-p03", candidate: "cand-1", policyVersion, operation: "op-1", destination: "release/v1", mediated: false });
  assert.equal(unmediatedFacts.commitmentCheck, false);
  const unmedEval = evaluateHostBoundary({
    boundary: "B10",
    trusted: { ...baseTrusted, assessments: unmediatedFacts.assessments, ownerDecisions: unmediatedFacts.ownerDecisions },
    declared: { assessments: [{ subObligation: "P03.b", candidate: "cand-1", operation: "op-1", destination: "release/v1", adequate: true, parts: ["verification", "observation_defined", "observed_result"] }] },
    record: createRecord({ id: "t-p03", newDecision: true }).record,
    ledgers: [],
    modes,
    now: Date.now(),
  });
  assert.notEqual(unmedEval.applied.result, "allow");
  assert.ok(unmedEval.applied.codes.includes("P03.b:missing"), `codes=${unmedEval.applied.codes}`);

  // 2. Record real host P03.b assessment -> mediated B10 ALLOWS.
  assert.equal(producer.recordAssessment({
    taskId: "t-p03", subObligation: "P03.b", candidate: "cand-1", policyVersion, operation: "op-1", destination: "release/v1",
    adequate: true, parts: ["verification", "observation_defined", "observed_result"],
  }).ok, true);
  assert.equal(producer.recordOwnerDecision({
    taskId: "t-p03", kind: "exposure", subject: "cand-1", version: "release/v1", structured: true,
  }).ok, true);
  const medFacts = producer.readFacts({ taskId: "t-p03", candidate: "cand-1", policyVersion, operation: "op-1", destination: "release/v1", mediated: true });
  const medEval = evaluateHostBoundary({
    boundary: "B10",
    trusted: { ...baseTrusted, assessments: medFacts.assessments, ownerDecisions: medFacts.ownerDecisions },
    declared: {},
    record: null,
    ledgers: [],
    modes,
    now: Date.now(),
  });
  assert.equal(medEval.applied.result, "allow", `codes=${medEval.applied.codes}`);

  // 3. Changed candidate invalidates prior assessment -> BLOCKS fail-closed.
  const staleFacts = producer.readFacts({ taskId: "t-p03", candidate: "cand-2", policyVersion, operation: "op-1", destination: "release/v1", mediated: true });
  assert.deepEqual(staleFacts.assessments, []);
  const staleEval = evaluateHostBoundary({
    boundary: "B10",
    trusted: {
      ...baseTrusted,
      candidate: { ...candidate, id: "cand-2" },
      inspection: { ...inspection, candidate: "cand-2" },
      assessments: staleFacts.assessments,
      ownerDecisions: staleFacts.ownerDecisions,
    },
    declared: {},
    record: createRecord({ id: "t-p03", newDecision: true }).record,
    ledgers: [],
    modes,
    now: Date.now(),
  });
  assert.notEqual(staleEval.applied.result, "allow");
  assert.ok(staleEval.applied.codes.includes("P03.b:missing"), `codes=${staleEval.applied.codes}`);

  // A caller-supplied record never becomes the host-held record; only the host recorder does.
  const forgedQuery = producer.readFacts({ taskId: "t-p03", candidate: "cand-1", policyVersion, mediated: true, record: { forged: true } });
  assert.equal(forgedQuery.record, null);
  const hostRecord = createRecord({ id: "t-p03", newDecision: true }).record;
  assert.equal(producer.recordJudgment(hostRecord).ok, true);
  const withRecord = producer.readFacts({ taskId: "t-p03", candidate: "cand-1", policyVersion, mediated: true });
  assert.equal(withRecord.record.id, "t-p03");
  assert.equal(withRecord.record.revision, hostRecord.revision);
  assert.equal(producer.readFacts({ taskId: "t-p03", candidate: "cand-1", policyVersion, mediated: false }).record, null);
});

test("the host producers revalidate live custody and expose only verified evidence facts", async t => {
  quiet(t);
  let captured = null;
  let releasePrompt;
  const gate = new Promise(resolve => { releasePrompt = resolve; });
  t.after(() => releasePrompt());
  const w = await createServiceWorld(t, "enforce", {
    slowPrompt: async count => { if (count === 1) await gate; },
    beforePrepareContact: async request => { captured = request; },
  });
  const pending = w.sendCurrentBranch({ intentId: "sync-producer", writeScope: { prefixes: ["src"] } });
  for (let i = 0; i < 200 && (w.calls.prompt < 1 || captured === null); i += 1)
    await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(w.calls.prompt, 1);
  assert.ok(captured, "prepareContact observed the admitted host request");
  const view = { route: "EP03", actor: "new/sync-producer", intent: "sync-producer" };
  const fresh = w.councilRoutes.reader.custodySync(captured, view);
  assert.equal(fresh.ok, true);
  assert.equal(fresh.stale, false);
  assert.equal(fresh.rivalCount, 0);
  assert.equal(typeof fresh.custody.claims[0].generation, "string");
  assert.ok(fresh.custody.claims[0].generation.length > 0);
  assert.equal(fresh.custody.claims[0].generation, fresh.custody.claims[0].currentGeneration);
  // Host-verified absence of moved evidence is stated; unverified evidence facts are not.
  assert.deepEqual(w.councilRoutes.reader.evidence(captured, view), []);
  assert.equal(w.councilRoutes.reader.evidence({ inputs: [{ destination: "doc.md" }] }, view), undefined);
  assert.equal(w.councilRoutes.reader.evidence({ transfer: { role: "workhorse" } }, view), undefined);
  const unknownRepair = await w.councilRoutes.reader.repairLedger(captured, { route: "EP10" });
  assert.deepEqual([unknownRepair.ok, unknownRepair.known, unknownRepair.ledger], [false, false, null]);
  releasePrompt();
  const completed = await pending;
  assert.equal(completed.ok, true, completed.error ?? completed.code);
});

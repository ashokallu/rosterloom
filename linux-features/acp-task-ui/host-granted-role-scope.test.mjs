import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createChildTaskStore } from "./child-task-store-v2.mjs";
import { createAcpChildTaskHost } from "./host-child-task-service.mjs";
import { createChildTransferLedger } from "./host-child-transfer-ledger.mjs";
import { loadProjectCouncilDefaults } from "./host-council-defaults.mjs";
import { declaredFieldDigests } from "./host-release-contracts.mjs";

// Role-assigned one-click starts: a supported role writer on the owner's
// granted writable target derives a whole-target write scope when the caller
// omits one, while an explicit narrower scope is preserved and investigator /
// code-reviewer keep their explicit scope-and-intent boundary. Provider-free.

const modelOptions = [{ id: "model", label: "Model",
  effortOptions: [{ id: "high", label: "High" }] }];
const catalogRevision = createHash("sha256").update(JSON.stringify(modelOptions)).digest("hex");
const runtimeRevision = "a".repeat(64);
const TASK = "task-role-scope";
const ROLE_NAMES = ["investigator", "planner", "architect", "workhorse", "critic", "code-reviewer"];

function git(cwd, args) {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
}

function fixture(t) {
  const rootDir = mkdtempSync(path.join(os.tmpdir(), "acp-role-scope-"));
  const source = path.join(rootDir, "source");
  mkdirSync(source);
  git(source, ["init", "-q", "-b", "main"]);
  mkdirSync(path.join(source, ".codex-council"));
  const seat = { agent: "pi", model: "model", "reasoning-effort": "high" };
  const roles = Object.fromEntries(ROLE_NAMES.map((role) => [role,
    { quorum: 1, width: 1, seats: [seat] }]));
  writeFileSync(path.join(source, ".codex-council", "config.jsonc"),
    JSON.stringify({ version: 2, roles }));
  for (const role of ROLE_NAMES) {
    writeFileSync(path.join(source, ".codex-council", `${role}.md`),
      `---\nrole: ${role}\n---\nBounded fixture brief for ${role}.\n`);
  }
  git(source, ["add", "."]);
  git(source, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
    "commit", "-qm", "fixture"]);
  const head = git(source, ["rev-parse", "HEAD"]);
  const events = [];
  const host = createAcpChildTaskHost({ rootDir: path.join(rootDir, "state"),
    storeFactory: createChildTaskStore, diagnostics: (event) => events.push(event) });
  const sessions = [], prompts = [];
  const role = { admittedBy: "fixture", roleId: "fixture", evidence: "fake adapter" };
  host.registerAgentAdapter({
    kind: "pi", label: "Pi", admission: role, readOnlyRole: role, worktreeRole: role,
    directBranchRole: role, nativeCurrentBranchRole: role,
    readinessCheck: async () => ({ eligible: true, status: "ready",
      expectedVersion: "1", installedVersion: "1", expectedCliVersion: "1", installedCliVersion: "1",
      runtimeIdentityVerified: true, confinementVerified: true,
      runtimeRevision, modelOptions,
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async ({ targetMode }) => ({
      target: targetMode === "current-branch" ? source : "/workspace" }),
    createSession: async ({ targetMode, target }) => {
      sessions.push({ targetMode, target });
      return { sessionId: `session-${sessions.length}`, connectionId: "connection",
        jobId: "job", provider: "pi", model: "model" };
    },
    resumeSession: async ({ sessionId, target }) => {
      sessions.push({ targetMode: "current-branch", target });
      return { sessionId, connectionId: "resumed-connection", jobId: "resumed-job",
        provider: "pi", model: "model" };
    },
    sendMessage: async ({ text }) => {
      prompts.push(text);
      return { messages: [{ messageId: `reply-${prompts.length}`, actor: "agent", text: "done" }],
        turnComplete: true, sessionClosed: false, cleanupComplete: false, nextJobId: "job-2" };
    },
    cancel: async ({ jobId }) => ({ cancelled: true, reconciled: true, jobId, descendants: [] }),
    shutdown: async () => ({ confirmedEmpty: true }),
  });
  host.registerCheckoutWriterProver("pi", async ({ checkout }) => ({ verified: true,
    writerId: "fixture-writer", checkoutPath: checkout.checkoutRoot, headCommit: checkout.head }));
  t.after(async () => {
    await host.shutdown();
    rmSync(rootDir, { recursive: true, force: true });
  });
  const origin = { checkout: { checkoutRoot: source, head },
    assertCurrent() {}, assertCheckout: async () => {}, assertSource: async () => {} };
  let callSequence = 0;
  async function grant({ role, targetMode, turnId, projectFolder = null }) {
    const turnPolicy = (await loadProjectCouncilDefaults({ projectRoot: source })).turnPolicy;
    const preferences = {
      version: 1, revision: turnPolicy.revision, rankWorkhorses: false,
      parallelAgents: Object.fromEntries(ROLE_NAMES.map((name) => [name, name === role ? 1 : 0])),
      selectedMembers: Object.fromEntries(ROLE_NAMES.map((name) => [name,
        name === role ? [{ kind: "pi", modelId: "model", effortId: "high" }] : []])),
    };
    const config = { kind: "pi", modelId: "model", effortId: "high",
      catalogRevision, runtimeRevision, ...(targetMode === "read-only" ? {} : { targetMode }),
      ...(projectFolder === null ? {} : { projectFolder }) };
    const selection = { conversationId: TASK, agentKinds: ["pi"], agentConfigs: [config],
      projectRoot: source, ...(role == null ? {} : { councilPreferences: preferences }) };
    const prepared = await host.prepareGrant(selection);
    assert.equal(prepared.ok, true, prepared.error);
    const committed = await host.grantCommit({ ...selection, threadId: TASK, turnId,
      intentId: prepared.json.intentId });
    assert.equal(committed.ok, true, committed.error);
    return config;
  }
  async function start({ role, targetMode, turnId, writeScope = null, intentId = null,
    childId = null, callSuffix = "" }) {
    const callId = `call-${++callSequence}`;
    const params = { conversationId: TASK, sourceThreadId: TASK, sourceTurnId: turnId,
      sourceHostId: "local", sourceCallId: callId, agentKind: "pi",
      message: `role ${role} start`, targetMode, councilRole: role,
      ...(role == null ? {} : { phaseId: "implement", sourceRevision: head }) };
    if (writeScope !== null) params.writeScope = writeScope;
    if (intentId !== null) params.intentId = intentId;
    if (childId !== null) params.childId = childId;
    params.sourceCallId = callId + callSuffix;
    const callOrigin = { ...origin, threadId: TASK, turnId, callId: params.sourceCallId };
    return { callId: params.sourceCallId, result: await host.nativeSend(params, callOrigin, []) };
  }
  return { rootDir, host, source, events, sessions, prompts, grant, start, origin };
}

const roleDefaultEvents = (events) => events.filter((event) => event.type === "role-writer-defaults");

test("supported role writers derive the whole-target scope for a granted isolated start", async (t) => {
  const f = fixture(t);
  for (const role of ["workhorse", "planner", "architect", "critic"]) {
    const turnId = `turn-${role}`;
    await f.grant({ role, targetMode: "isolated-worktree", turnId });
    const { result } = await f.start({ role, targetMode: "isolated-worktree", turnId });
    assert.equal(result.ok, true, `${role}: ${result.error}`);
    const defaults = roleDefaultEvents(f.events).filter((event) => event.role === role);
    assert.equal(defaults.length, 1, `${role} reports one derived scope`);
    assert.deepEqual(defaults[0].writeScope, { prefixes: ["."] });
    assert.equal(defaults[0].targetMode, "isolated-worktree");
    const prompt = f.prompts.at(-1);
    assert.ok(prompt.startsWith("Host-bound project context:\n"));
    const briefPath = `.codex-council/${role}.md`;
    assert.ok(prompt.includes(`Read and follow \`${briefPath}\` in your assigned project checkout before starting.`));
    const brief = readFileSync(path.join(f.sessions.at(-1).target, briefPath), "utf8");
    assert.ok(brief.includes(`Bounded fixture brief for ${role}.`));
    assert.ok(!prompt.includes(brief.trim()));
    assert.ok(prompt.endsWith(`### Assigned task\n\nrole ${role} start`));
    assert.equal(prompt.split("### Council role brief").length, 2);
  }
  assert.equal(f.sessions.length, 4);
  assert.equal(f.prompts.length, 4);
  const list = await f.host.codexList({ conversationId: TASK, sourceThreadId: TASK,
    sourceTurnId: "turn-critic", sourceHostId: "local", roles: ["workhorse"],
    agentKinds: ["pi"], view: "summary", limit: 1, sessionState: "all" });
  assert.equal(list.ok, true, list.error);
  assert.equal(list.json.totalMatching, 1);
  assert.equal(list.json.children[0].councilRole, "workhorse");
  assert.equal(list.json.children[0].phaseEvidence, undefined);
  assert.equal(list.json.nextOffset, null);
  assert.equal(f.prompts.length, 4);
});

test("a fresh role assignment with a missing project brief stops before dispatch", async (t) => {
  const f = fixture(t);
  const assignment = { role: "workhorse", targetMode: "isolated-worktree", turnId: "turn-workhorse" };
  await f.grant(assignment);
  rmSync(path.join(f.source, ".codex-council", "workhorse.md"));
  const { result } = await f.start(assignment);
  assert.equal(result.ok, false);
  assert.equal(result.code, "council_role_brief_unavailable");
  assert.equal(result.delivery, "not-dispatched");
  assert.deepEqual(f.sessions, []);
  assert.deepEqual(f.prompts, []);
});

test("a fresh role assignment stops when the isolated checkout has a different brief", async (t) => {
  const f = fixture(t);
  const assignment = { role: "workhorse", targetMode: "isolated-worktree", turnId: "turn-brief-revised" };
  writeFileSync(path.join(f.source, ".codex-council", "workhorse.md"), "# Revised Workhorse\n");
  await f.grant(assignment);
  const { result } = await f.start(assignment);
  assert.equal(result.ok, false);
  assert.equal(result.code, "council_role_brief_unavailable");
  assert.equal(result.delivery, "not-dispatched");
  assert.equal(f.sessions.length, 0);
  assert.equal(f.prompts.length, 0);
});

test("a follow-up to a role-assigned session sends only the new assignment", async (t) => {
  const f = fixture(t);
  const assignment = { role: "workhorse", targetMode: "isolated-worktree", turnId: "turn-role-follow-up" };
  await f.grant(assignment);
  const { result: started } = await f.start(assignment);
  assert.equal(started.ok, true, started.error);
  assert.ok(f.prompts[0].includes(".codex-council/workhorse.md"));

  const message = "Continue with the next verified change.";
  const result = await f.host.sendGrantedFollowUp({ conversationId: TASK, childId: started.json.childId, message });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.json.childId, started.json.childId);
  assert.equal(f.sessions.length, 1);
  assert.equal(f.prompts.length, 2);
  assert.ok(f.prompts[1].endsWith(message));
  assert.ok(!f.prompts[1].includes(".codex-council/workhorse.md"));
  assert.ok(!f.prompts[1].includes("Bounded fixture brief"));
});

test("a granted Planner start derives scope and intent for the current checkout", async (t) => {
  const f = fixture(t);
  const turnId = "turn-planner-current";
  await f.grant({ role: "planner", targetMode: "current-branch", turnId });
  const { callId, result } = await f.start({ role: "planner", targetMode: "current-branch", turnId });
  assert.equal(result.ok, true, result.error);
  const defaults = roleDefaultEvents(f.events);
  assert.equal(defaults.length, 1);
  assert.deepEqual(defaults[0].writeScope, { prefixes: ["."] });
  assert.equal(defaults[0].targetMode, "current-branch");
  const intentId = `native_${createHash("sha256").update(JSON.stringify([TASK, turnId, callId]))
    .digest("hex")}`;
  const intent = await createChildTransferLedger({ rootDir: path.join(f.rootDir, "state") })
    .readSendIntent(TASK, intentId);
  assert.ok(intent, "the derived intent is durable");
  assert.equal(intent.fieldDigests.writeScope,
    declaredFieldDigests({ writeScope: { prefixes: ["."], ignoredPrefixes: [] } }).writeScope);
  assert.equal(f.sessions.length, 1);
});

test("an explicit narrower scope is preserved for a role writer", async (t) => {
  const f = fixture(t);
  const turnId = "turn-planner-narrow";
  await f.grant({ role: "planner", targetMode: "isolated-worktree", turnId });
  const scope = { prefixes: ["owned"] };
  const { callId, result } = await f.start({ role: "planner", targetMode: "isolated-worktree",
    turnId, writeScope: scope });
  assert.equal(result.ok, true, result.error);
  assert.equal(roleDefaultEvents(f.events).length, 0,
    "an explicit scope is never replaced by a derived one");
  const intentId = `native_${createHash("sha256").update(JSON.stringify([TASK, turnId, callId]))
    .digest("hex")}`;
  const intent = await createChildTransferLedger({ rootDir: path.join(f.rootDir, "state") })
    .readSendIntent(TASK, intentId);
  assert.equal(intent.fieldDigests.writeScope,
    declaredFieldDigests({ writeScope: { prefixes: ["owned"], ignoredPrefixes: [] } }).writeScope,
    "the explicit narrower scope reaches the durable intent");
});

for (const role of ["code-reviewer", "investigator"]) {
  test(`a ${role} uses the exact granted whole checkout`, async t => {
    const f = await fixture(t);
    const turnId = "whole-checkout-scope";
    await f.grant({ role, targetMode: "current-branch", turnId });
    const refused = await f.start({ role, targetMode: "read-only", turnId, callSuffix: "-wrong-target" });
    assert.equal(refused.result.ok, false);
    assert.equal(refused.result.code, "grant_tuple_missing");
    assert.equal(f.sessions.length, 0);

    const intentId = role === "code-reviewer" ? "explicit-writer-intent" : null;
    const { result } = await f.start({ role, targetMode: "current-branch", turnId, intentId });
    assert.equal(result.ok, true, result.error);
    assert.equal(f.sessions.length, 1);
    assert.deepEqual(roleDefaultEvents(f.events)[0].writeScope, { prefixes: ["."] });
  });
}

test("a read-only choice refuses a write scope and starts without writer defaults", async t => {
  const f = await fixture(t);
  const selection = { role: "code-reviewer", targetMode: "read-only", turnId: "read-only-scope" };
  await f.grant(selection);
  const refused = await f.start({ ...selection, writeScope: { prefixes: ["."] }, callSuffix: "-write" });
  assert.equal(refused.result.ok, false);
  assert.equal(refused.result.code, "WRITE_SCOPE_READ_ONLY");
  assert.equal(f.sessions.length, 0);

  const { result } = await f.start(selection);
  assert.equal(result.ok, true, result.error);
  assert.equal(f.sessions.length, 1);
  assert.equal(roleDefaultEvents(f.events).length, 0);
});

test("an explicitly scoped workspace never gets an implicit whole-target scope", async t => {
  const f = await fixture(t);
  const selection = { role: "workhorse", targetMode: "current-branch", turnId: "folder-scope" };
  mkdirSync(path.join(f.source, "restricted"));
  await f.grant({ ...selection, projectFolder: "restricted" });
  const missing = await f.start({ ...selection, intentId: "scoped-intent" });
  assert.equal(missing.result.ok, false);
  assert.equal(missing.result.code, "WRITE_SCOPE_REQUIRED");

  const invalid = await f.start({ ...selection, intentId: "invalid-scope",
    writeScope: { prefixes: ["../outside"] }, callSuffix: "-invalid" });
  assert.equal(invalid.result.ok, false);
  assert.equal(invalid.result.code, "invalid_write_scope");
  assert.equal(f.sessions.length, 0);
  assert.equal(roleDefaultEvents(f.events).length, 0);

  const approved = await f.start({ ...selection, intentId: "approved-folder-scope",
    writeScope: { prefixes: ["."] }, callSuffix: "-approved" });
  assert.equal(approved.result.ok, true, approved.result.error);
  assert.equal(f.sessions.length, 1);
  assert.equal(roleDefaultEvents(f.events).length, 0);
});

test("a native retained writer inherits its exact scope and cannot widen", async t => {
  const f = await fixture(t);
  const selection = { role: "code-reviewer", targetMode: "current-branch", turnId: "retained-scope" };
  const writeScope = { prefixes: ["restricted"] };
  const config = await f.grant(selection);
  const started = await f.start({ ...selection, writeScope, intentId: "start-restricted" });
  assert.equal(started.result.ok, true, started.result.error);
  const childId = started.result.json.childId;
  const widened = await f.start({ ...selection, childId, writeScope: { prefixes: ["."] },
    intentId: "widen-restricted", callSuffix: "-widen" });
  assert.equal(widened.result.ok, false);
  assert.equal(widened.result.code, "scope_changed");
  assert.equal(f.prompts.length, 1);

  const approval = await f.host.commitOwnerDirectSend({
    conversationId: TASK, childId, agentKind: config.kind, agentConfig: config,
    targetMode: selection.targetMode, acknowledgedDirectBranch: true,
    message: "Continue under the same approval", intentId: "owner-widen-restricted",
    writeScope: { prefixes: ["."] },
  });
  assert.equal(approval.ok, false);
  assert.equal(approval.code, "scope_changed");
  assert.equal(f.prompts.length, 1);

  const next = await f.start({ ...selection, childId, intentId: "continue-restricted", callSuffix: "-continue" });
  assert.equal(next.result.ok, true, next.result.error);
  assert.equal(next.result.json.childId, childId);
  assert.equal(f.sessions.length, 1);
  assert.equal(f.prompts.length, 2);
  const ledger = createChildTransferLedger({ rootDir: path.join(f.rootDir, "state") });
  const intent = await ledger.readSendIntent(TASK, "continue-restricted");
  assert.equal(intent.fieldDigests.writeScope,
    declaredFieldDigests({ writeScope: { ...writeScope, ignoredPrefixes: [] } }).writeScope);
});

async function sendOwnerPrompt(host, request) {
  const approval = await host.commitOwnerDirectSend(request);
  if (!approval.ok) return approval;
  return await host.send({ ...request, ownerDirectToken: approval.json.ownerDirectToken });
}

for (const action of ["resumeChildId", "reopenChildId"]) {
  test("owner " + action + " inherits the predecessor scope and refuses widening", async (t) => {
    const f = fixture(t);
    const selection = { role: "code-reviewer", targetMode: "current-branch", turnId: "owner-recovery-turn" };
    const config = await f.grant(selection);
    const { result } = await f.start({ ...selection, writeScope: { prefixes: ["docs"] },
      intentId: "restricted-predecessor" });
    assert.equal(result.ok, true);
    const childId = result.json.childId;
    assert.equal((await f.host.cancel({ conversationId: TASK, childId })).ok, true);
    const request = {
      conversationId: TASK, [action]: childId, agentKind: config.kind, agentConfig: config,
      targetMode: selection.targetMode, acknowledgedDirectBranch: true, projectRoot: f.source,
      message: "Continue the restricted work",
    };
    const widened = await sendOwnerPrompt(f.host, { ...request, writeScope: { prefixes: ["."] } });
    assert.equal(widened.code, "scope_changed");
    assert.equal(f.prompts.length, 1);
    const recovered = await sendOwnerPrompt(f.host, request);
    assert.equal(recovered.ok, true, recovered.code ?? recovered.error);
    assert.equal(f.prompts.length, 2);
    const followUp = await f.start({ ...selection, childId: recovered.json.childId,
      writeScope: { prefixes: ["."] }, callSuffix: "try-widen-recovered" });
    assert.equal(followUp.result.code, "scope_changed");
    assert.equal(f.prompts.length, 2);
    const continued = await sendOwnerPrompt(f.host, {
      conversationId: TASK, childId: recovered.json.childId, agentKind: config.kind, agentConfig: config,
      targetMode: selection.targetMode, acknowledgedDirectBranch: true, projectRoot: f.source,
      message: "Use the same scope for the next owner prompt",
    });
    assert.equal(continued.ok, true, continued.code ?? continued.error);
    assert.equal(f.prompts.length, 3);
  });
}

for (const route of ["native", "autopilot", "closed"]) {
  test("fresh owner whole-target evidence controls " + route + " continuation", async (t) => {
    const f = fixture(t);
    const selection = { role: "code-reviewer", targetMode: "current-branch", turnId: "owner-whole-turn" };
    const config = await f.grant({ ...selection, role: route === "native" ? null : selection.role });
    const started = await sendOwnerPrompt(f.host, {
      conversationId: TASK, agentKind: config.kind, agentConfig: config,
      targetMode: selection.targetMode, acknowledgedDirectBranch: true, projectRoot: f.source,
      message: "Start in the selected checkout",
    });
    assert.equal(started.ok, true, started.code ?? started.error);
    const childId = started.json.childId;
    if (route === "closed") {
      assert.equal((await f.host.cancel({ conversationId: TASK, childId })).ok, true);
      for (const action of ["resumeChildId", "reopenChildId"]) {
        const attempted = await sendOwnerPrompt(f.host, {
          conversationId: TASK, [action]: childId, agentKind: config.kind, agentConfig: config,
          targetMode: selection.targetMode, acknowledgedDirectBranch: true, projectRoot: f.source,
          message: "This predecessor has no durable scope",
        });
        assert.equal(attempted.code, action === "resumeChildId" ? "resume_scope_unavailable" : "WRITE_SCOPE_UNVERIFIED");
      }
      assert.equal(f.prompts.length, 1);
      return;
    }
    if (route === "autopilot") {
      const mode = f.host.readAutopilotMode({ conversationId: TASK }).json;
      assert.equal(f.host.setAutopilotMode({ conversationId: TASK, enabled: true, allowAll: false,
        choices: [{ kind: config.kind, modelId: config.modelId, effortId: config.effortId }],
        expectedRevision: mode.revision }).ok, true);
      assert.equal((await f.host.revokeGrant({ conversationId: TASK, threadId: TASK, turnId: selection.turnId })).ok, true);
      const callId = "owner-whole-autopilot";
      const followed = await f.host.nativeAutopilot({
        conversationId: TASK, sourceThreadId: TASK, sourceTurnId: selection.turnId,
        sourceHostId: "local", sourceCallId: callId, action: "send", childId,
        message: "Autopilot continues the exact writer",
      }, { ...f.origin, tool: "acp_autopilot", hostId: "local", threadId: TASK,
        turnId: selection.turnId, callId }, []);
      assert.equal(followed.ok, true, followed.error);
    } else {
      const followed = await f.start({ ...selection, role: undefined, childId, callSuffix: "owner-whole-follow-up" });
      assert.equal(followed.result.ok, true, followed.result.error ?? followed.result.code);
    }
    assert.equal(f.sessions.length, 1);
    assert.equal(f.prompts.length, 2);
  });
}

test("a read-only route refuses a malformed write scope before choosing a writer policy", async (t) => {
  const f = fixture(t);
  const selection = { role: "code-reviewer", targetMode: "read-only", turnId: "read-only-invalid-scope" };
  const config = await f.grant(selection);
  const writeScope = { prefixes: ["/outside"] };
  const owner = await sendOwnerPrompt(f.host, {
    conversationId: TASK, agentKind: config.kind, agentConfig: config,
    targetMode: selection.targetMode, projectRoot: f.source, message: "Read only", writeScope,
  });
  assert.equal(owner.code, "WRITE_SCOPE_READ_ONLY");
  const native = await f.start({ ...selection, writeScope });
  assert.equal(native.result.code, "WRITE_SCOPE_READ_ONLY");
  assert.equal(f.sessions.length, 0);
  assert.equal(f.prompts.length, 0);
});

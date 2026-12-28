import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
const TASK = "00000000-0000-4000-8000-000000000001";
const ROLE_NAMES = ["investigator", "planner", "architect", "workhorse", "critic", "code-reviewer"];

function git(cwd, args) {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
}

function fixture(t, beforeReply) {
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
  const sessions = [], prompts = [], hooks = {};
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
    sendMessage: async ({ text, assertPromptRouteNotPaused }) => {
      // Every real adapter asks the host again right before it prompts.
      await assertPromptRouteNotPaused();
      prompts.push(text);
      if (beforeReply) await beforeReply(prompts.length);
      return { messages: [{ messageId: `reply-${prompts.length}`, actor: "agent", text: "done" }],
        turnComplete: true, sessionClosed: false, cleanupComplete: false, nextJobId: "job-2" };
    },
    cancel: async ({ jobId }) => ({ cancelled: true, reconciled: true, jobId, descendants: [] }),
    shutdown: async () => ({ confirmedEmpty: true }),
  });
  host.registerCheckoutWriterProver("pi", async ({ checkout }) => {
    await hooks.onProve?.();
    return { verified: true, writerId: "fixture-writer", checkoutPath: checkout.checkoutRoot, headCommit: checkout.head };
  });
  t.after(async () => {
    await host.shutdown();
    rmSync(rootDir, { recursive: true, force: true });
  });
  const origin = { checkout: { checkoutRoot: source, head },
    assertCurrent() {}, assertCheckout: async () => {}, assertSource: async () => {} };
  let callSequence = 0;
  async function grant({ role, roles = [role], targetMode, turnId, projectFolder = null }) {
    const turnPolicy = (await loadProjectCouncilDefaults({ projectRoot: source })).turnPolicy;
    const preferences = {
      version: 1, revision: turnPolicy.revision, rankWorkhorses: false,
      parallelAgents: Object.fromEntries(ROLE_NAMES.map((name) => [name, roles.includes(name) ? 1 : 0])),
      selectedMembers: Object.fromEntries(ROLE_NAMES.map((name) => [name,
        roles.includes(name) ? [{ kind: "pi", modelId: "model", effortId: "high" }] : []])),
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
  return { rootDir, host, source, events, sessions, prompts, hooks, grant, start, origin };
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

async function reassign(f, selection, childId, previous, next, intent, extra = {}) {
  const { dispatchNative } = await import("./host-native-dispatch.mjs");
  return dispatchNative(f.host, {
    ...f.origin, tool: "acp_send_child_task", threadId: TASK, turnId: selection.turnId,
    hostId: "local", callId: "move-" + intent,
    readThread: async () => ({ thread: { id: TASK, cwd: f.source } }),
  }, { child_id: childId, message: "Work on the next folder.", intent_id: intent,
    replace_write_scope: previous, write_scope: next, ...extra });
}

for (const targetMode of ["current-branch", "isolated-worktree"]) {
  test("explicit writer reassignment replaces the proven scope on one live " + targetMode + " child", async t => {
    const f = await fixture(t);
    const selection = { role: "workhorse", targetMode, turnId: "turn-reassign" };
    await f.grant(selection);
    const first = { prefixes: ["before"] };
    const second = { prefixes: ["after"] };
    const started = await f.start({ ...selection, writeScope: first, intentId: "first" });
    assert.equal(started.result.ok, true, started.result.code);
    const { childId } = started.result.json;
    const prior = path.join(f.sessions[0].target, "before");
    mkdirSync(prior);
    writeFileSync(path.join(prior, "work"), "preserve");
    const moved = await reassign(f, selection, childId, first, second, "second");
    assert.equal(moved.ok, true, moved.code);
    assert.equal(moved.json.childId, childId);
    assert.equal(f.sessions.length, 1);
    assert.equal(f.prompts.length, 2);
    assert.match(f.prompts.at(-1), /previous write scope is retired/);
    assert.ok(f.prompts.at(-1).includes(JSON.stringify({ ...second, ignoredPrefixes: [] })));
    const stale = await reassign(f, selection, childId, first, { prefixes: ["third"] }, "stale");
    assert.equal(stale.delivery, "not-dispatched");
    const retired = await f.start({ ...selection, childId, writeScope: first, intentId: "retired", callSuffix: "old" });
    assert.equal(retired.result.code, "scope_changed");
    const follow = await f.start({ ...selection, childId, intentId: "inherited", callSuffix: "next" });
    assert.equal(follow.result.ok, true, follow.result.code);
    assert.equal(f.prompts.length, 3);
    const ledger = createChildTransferLedger({ rootDir: path.join(f.rootDir, "state") });
    for (const [id, scope] of [["first", first], ["second", second], ["inherited", second]]) {
      const intent = await ledger.readSendIntent(TASK, id);
      assert.equal(intent.state, "settled");
      assert.equal(intent.scopePublicationPending, false);
      assert.deepEqual(intent.targetReceipt.writeScope.prefixes, scope.prefixes);
      assert.deepEqual(intent.baseline.writeScope.prefixes, scope.prefixes);
    }
    const third = await reassign(f, selection, childId, second, first, "third");
    assert.equal(third.ok, true, third.code);
    assert.equal(readFileSync(path.join(prior, "work"), "utf8"), "preserve");
    assert.equal(f.sessions.length, 1);
  });
}

test("explicit writer reassignment rejects unsafe and stale changes without retiring prior scope", async t => {
  const f = await fixture(t);
  const selection = { role: null, targetMode: "current-branch", turnId: "turn-unsafe" };
  await f.grant(selection);
  const previous = { prefixes: ["old"] };
  const started = await f.start({ ...selection, writeScope: previous, intentId: "original" });
  assert.equal(started.result.ok, true);
  const { childId } = started.result.json;
  for (const [i, prefixes] of [["."], ["old", "new"], ["old/sub"], ["../escape"], [".git"]].entries()) {
    const refused = await reassign(f, selection, childId, previous, { prefixes }, "unsafe" + i);
    assert.equal(refused.ok, false);
    assert.equal(refused.delivery, "not-dispatched", refused.code);
  }
  const replay = await reassign(f, selection, childId, previous, { prefixes: ["new"] }, "original");
  assert.equal(replay.ok, false);
  const changed = await reassign(f, selection, childId, { prefixes: ["stale"] }, { prefixes: ["new"] }, "mismatch");
  assert.equal(changed.code, "scope_changed");
  assert.equal(f.prompts.length, 1);
  const follow = await f.start({ ...selection, childId, writeScope: previous, intentId: "same", callSuffix: "same" });
  assert.equal(follow.result.ok, true);
  assert.equal(f.prompts.length, 2);
});

test("explicit writer reassignment rejects a symlink before dispatch", async t => {
  const f = await fixture(t);
  const selection = { role: null, targetMode: "current-branch", turnId: "turn-link" };
  await f.grant(selection);
  const previous = { prefixes: ["old"] };
  const started = await f.start({ ...selection, writeScope: previous, intentId: "original" });
  assert.equal(started.result.ok, true);
  const { symlinkSync } = await import("node:fs");
  symlinkSync("old", path.join(f.source, "shortcut"));
  const refused = await reassign(f, selection, started.result.json.childId, previous,
    { prefixes: ["shortcut/sub"] }, "unsafe");
  assert.equal(refused.code, "invalid_write_scope");
  assert.equal(refused.delivery, "not-dispatched");
  assert.equal(f.prompts.length, 1);
});

test("explicit writer reassignment holds the paths during dispatch and never queues", async t => {
  let entered, release;
  const started = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const f = await fixture(t, async count => {
    if (count === 3) { entered(true); await gate; }
  });
  const selection = { role: null, targetMode: "current-branch", turnId: "turn-busy" };
  await f.grant(selection);
  const left = { prefixes: ["left"] }, right = { prefixes: ["right"] }, next = { prefixes: ["next"] };
  const open = async (scope, name) => {
    const { result } = await f.start({ ...selection, writeScope: scope, intentId: name, callSuffix: name });
    assert.equal(result.ok, true, result.code);
    return result.json.childId;
  };
  const a = await open(left, "left");
  const b = await open(right, "right");
  const pending = reassign(f, selection, a, left, next, "moving");
  try {
    assert.equal(await Promise.race([started, pending.then(() => false)]), true);
    const busy = await reassign(f, selection, a, left, { prefixes: ["other"] }, "busy");
    assert.equal(busy.code, "scope_busy");
    const queued = await f.start({ ...selection, childId: a, intentId: "pending", callSuffix: "pending" });
    assert.equal(queued.result.code, "scope_busy");
    assert.equal(queued.result.delivery, "not-dispatched");
    const notReleased = await reassign(f, selection, b, right, left, "still-owned");
    assert.equal(notReleased.code, "scope_conflict");
    const conflict = await reassign(f, selection, b, right, { prefixes: ["next/sub"] }, "conflict");
    assert.equal(conflict.code, "scope_conflict");
    assert.equal(f.prompts.length, 3);
  } finally { release(); }
  assert.equal((await pending).ok, true);
  const overlaps = await reassign(f, selection, b, right, next, "overlaps");
  assert.equal(overlaps.code, "scope_conflict");
  assert.equal((await reassign(f, selection, b, right, left, "released")).ok, true);
  assert.equal(f.prompts.length, 4);
});

test("explicit writer reassignment needs a current writer grant and cannot use deferred completion", async t => {
  const f = await fixture(t);
  const selection = { role: null, targetMode: "current-branch", turnId: "turn-granted" };
  await f.grant(selection);
  const previous = { prefixes: ["first"] }, next = { prefixes: ["second"] };
  const start = await f.start({ ...selection, writeScope: previous, intentId: "writer" });
  assert.equal(start.result.ok, true);
  const { childId } = start.result.json;
  for (const completion of ["accepted", "dispatch"]) {
    const refused = await reassign(f, selection, childId, previous, next, completion, { completion });
    assert.equal(refused.delivery, "not-dispatched");
  }
  const revoked = { role: null, targetMode: "read-only", turnId: "turn-revoked" };
  await f.grant(revoked);
  const denied = await reassign(f, revoked, childId, previous, next, "denied");
  assert.equal(denied.code, "scope_changed");
  assert.equal(denied.delivery, "not-dispatched");
  assert.equal(f.prompts.length, 1);
});

test("retrying a scope replacement intent replays settled receipts, reports uncertain in-flight/held delivery, and rejects conflicts without claiming not-dispatched", async (t) => {
  let enterInFlight;
  const inFlightEntered = new Promise((resolve) => { enterInFlight = resolve; });
  let releaseInFlight;
  const inFlightRelease = new Promise((resolve) => { releaseInFlight = resolve; });
  const f = fixture(t, async (count) => {
    if (count === 2) {
      enterInFlight();
      await inFlightRelease;
    }
  });
  const selection = { role: "workhorse", targetMode: "isolated-worktree", turnId: "turn-replay-1" };
  await f.grant(selection);
  const scopeA = { prefixes: ["docs"] };
  const scopeB = { prefixes: ["src"] };
  const started = await f.start({ ...selection, writeScope: scopeA, intentId: "intent-replay-init" });
  assert.equal(started.result.ok, true, started.result.error);
  const childId = started.result.json.childId;

  const firstPromise = reassign(f, selection, childId, scopeA, scopeB, "intent-replay-move");
  await inFlightEntered;

  // Retry while replacement turn is still in flight: never claims not-dispatched.
  const retryInFlight = await reassign(f, selection, childId, scopeA, scopeB, "intent-replay-move");
  assert.equal(retryInFlight.ok, false);
  assert.notEqual(retryInFlight.delivery, "not-dispatched");
  assert.equal(retryInFlight.delivery, "uncertain");

  releaseInFlight();
  const first = await firstPromise;
  assert.equal(first.ok, true, first.error);
  assert.equal(f.prompts.length, 2);

  // Retry after settlement: replays exact saved receipt without re-dispatching.
  const retrySettled = await reassign(f, selection, childId, scopeA, scopeB, "intent-replay-move");
  assert.equal(retrySettled.ok, true, retrySettled.error);
  assert.equal(retrySettled.json.childId, childId);
  assert.equal(f.prompts.length, 2);

  // Reusing the same intentId with a different message refuses as conflict without claiming not-dispatched.
  const conflict = await reassign(f, selection, childId, scopeA, scopeB, "intent-replay-move",
    { message: "different task on reused intent" });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, "intent-conflict");
  assert.notEqual(conflict.delivery, "not-dispatched");

  // Retry after uncertain post-contact delivery never regresses to not-dispatched.
  const fUncertain = fixture(t, async (count) => {
    if (count === 2) throw new Error("transport dropped after contact");
  });
  const sel2 = { role: "workhorse", targetMode: "isolated-worktree", turnId: "turn-replay-2" };
  await fUncertain.grant(sel2);
  const started2 = await fUncertain.start({ ...sel2, writeScope: scopeA, intentId: "intent-uncertain-init" });
  assert.equal(started2.result.ok, true, started2.result.error);
  const child2 = started2.result.json.childId;
  const failed = await reassign(fUncertain, sel2, child2, scopeA, scopeB, "intent-uncertain-move");
  assert.equal(failed.ok, false);
  assert.equal(failed.delivery, "uncertain");
  const retryUncertain = await reassign(fUncertain, sel2, child2, scopeA, scopeB, "intent-uncertain-move");
  assert.equal(retryUncertain.ok, false);
  assert.equal(retryUncertain.delivery, "uncertain");
  assert.equal(fUncertain.prompts.length, 2);
});

test("interrupted custody rebind on isolated-worktree scope replacement fences the writer and blocks ordinary follow-ups from resurrecting retired scope", async (t) => {
  let lockDir = null;
  t.after(() => { if (lockDir) { try { chmodSync(lockDir, 0o700); } catch {} } });
  const f = fixture(t, async (count) => {
    if (count === 2) {
      lockDir = path.join(f.rootDir, "state", "checkout-locks");
      chmodSync(lockDir, 0o500);
    }
  });
  const selection = { role: "workhorse", targetMode: "isolated-worktree", turnId: "turn-custody-1" };
  await f.grant(selection);
  const scopeA = { prefixes: ["docs"] };
  const scopeB = { prefixes: ["src"] };
  const started = await f.start({ ...selection, writeScope: scopeA, intentId: "intent-custody-init" });
  assert.equal(started.result.ok, true, started.result.error);
  const childId = started.result.json.childId;

  const held = await reassign(f, selection, childId, scopeA, scopeB, "intent-custody-move");
  chmodSync(lockDir, 0o700);
  lockDir = null;
  assert.equal(held.ok, false);
  assert.equal(held.code, "intent-held");
  assert.equal(held.delivery, "uncertain");
  assert.equal(f.prompts.length, 2);

  // Subsequent ordinary follow-up must be fenced and never resurrect retired scopeA.
  const ordinary = await f.start({ ...selection, childId, writeScope: scopeA, intentId: "intent-custody-followup" });
  assert.equal(ordinary.result.ok, false);
  assert.equal(f.prompts.length, 2);
});

test("uncertain current-branch scope replacement keeps destination paths reserved against peer writers after followUpClaims clears", async (t) => {
  const f = fixture(t, async (count) => {
    if (count === 3) throw new Error("provider disconnect after contact");
  });

  const selection = { role: "workhorse", targetMode: "current-branch", turnId: "turn-cb-uncertain" };
  await f.grant(selection);
  const scopeA = { prefixes: ["left"] };
  const scopeB = { prefixes: ["middle"] };
  const scopeC = { prefixes: ["right"] };
  const w1 = await f.start({ ...selection, writeScope: scopeA, intentId: "intent-cb-w1-init", callSuffix: "w1" });
  assert.equal(w1.result.ok, true, w1.result.error);
  const w2 = await f.start({ ...selection, writeScope: scopeC, intentId: "intent-cb-w2-init", callSuffix: "w2" });
  assert.equal(w2.result.ok, true, w2.result.error);

  // Writer 1 attempts current-branch replacement docs/ -> src/ and fails uncertainly after contact.
  const uncertain = await reassign(f, selection, w1.result.json.childId, scopeA, scopeB, "intent-cb-w1-move");
  assert.equal(uncertain.ok, false);
  assert.equal(uncertain.delivery, "uncertain");

  // Writer 2 attempts current-branch replacement extra/ -> src/ after followUpClaims has cleared: must conflict.
  const peerAttempt = await reassign(f, selection, w2.result.json.childId, scopeC, scopeB, "intent-cb-w2-move");
  assert.equal(peerAttempt.ok, false);
  assert.equal(peerAttempt.code, "scope_conflict");
  assert.equal(f.prompts.length, 3);
});

for (const targetMode of ["current-branch", "isolated-worktree"]) {
  test("idle Critic writer can replace a report-only scope for a changed task on " + targetMode + " without bypassing read-only revocation", async (t) => {
    const f = await fixture(t);
    const selection = { role: "critic", targetMode, turnId: "turn-critic-reassign" };
    await f.grant(selection);
    const reportScope = { prefixes: ["reports"] };
    const codeScope = { prefixes: ["src"] };
    const started = await f.start({ ...selection, writeScope: reportScope, intentId: "critic-report" });
    assert.equal(started.result.ok, true, started.result.code);
    const { childId } = started.result.json;
    const reportDir = path.join(f.sessions[0].target, "reports");
    mkdirSync(reportDir);
    writeFileSync(path.join(reportDir, "review.md"), "keep report");

    const moved = await reassign(f, selection, childId, reportScope, codeScope, "critic-changed-task");
    assert.equal(moved.ok, true, moved.code);
    assert.equal(moved.json.childId, childId);
    assert.equal(f.sessions.length, 1);
    assert.equal(f.prompts.length, 2);
    assert.match(f.prompts.at(-1), /previous write scope is retired/);
    assert.ok(f.prompts.at(-1).includes(JSON.stringify({ ...codeScope, ignoredPrefixes: [] })));
    assert.equal(readFileSync(path.join(reportDir, "review.md"), "utf8"), "keep report");

    const revoked = { role: "critic", targetMode: "read-only", turnId: "turn-critic-revoked" };
    await f.grant(revoked);
    const denied = await reassign(f, revoked, childId, codeScope, { prefixes: ["docs"] }, "critic-revoked-move");
    assert.equal(denied.ok, false);
    assert.equal(denied.code, "scope_changed");
    assert.equal(denied.delivery, "not-dispatched");
    assert.equal(f.prompts.length, 2);
  });
}

const NARROW = { role: "workhorse", targetMode: "current-branch", turnId: "turn-shared-checkout" };
const WHOLE = { ...NARROW, role: "investigator" };

// One session with whole-checkout access beside a writer with an explicit
// narrow scope, both selected for the same turn.
async function sharedCheckout(t, beforeReply, peerScope = null) {
  const f = fixture(t, beforeReply);
  const config = await f.grant({ ...NARROW, roles: ["investigator", "workhorse"] });
  const peer = await f.start({ ...WHOLE, ...(peerScope === null ? {} : { writeScope: peerScope }), intentId: "peer", callSuffix: "peer" });
  assert.equal(peer.result.ok, true, peer.result.code);
  const writer = await f.start({ ...NARROW, writeScope: { prefixes: ["before"] }, intentId: "writer", callSuffix: "writer" });
  assert.equal(writer.result.ok, true, writer.result.code);
  const move = (from, to, intent) => reassign(f, NARROW, writer.result.json.childId, { prefixes: [from] }, { prefixes: [to] }, intent);
  const wakePeer = async intentId => (await f.start({ ...WHOLE,
    childId: peer.result.json.childId, intentId, callSuffix: intentId })).result;
  const ownerWakesPeer = message => sendOwnerPrompt(f.host, { conversationId: TASK, childId: peer.result.json.childId,
    agentKind: config.kind, agentConfig: config, targetMode: NARROW.targetMode, projectRoot: f.source,
    acknowledgedDirectBranch: true, message });
  return { ...f, ownerWakesPeer, peerId: peer.result.json.childId, writerId: writer.result.json.childId, move, wakePeer };
}
const heldTurn = () => {
  let enter, release;
  const entered = new Promise(resolve => { enter = resolve; }), gate = new Promise(resolve => { release = resolve; });
  // A turn that ends without ever reaching the hold is a failure, not a wait.
  const reached = async turn => assert.equal(await Promise.race([entered.then(() => "held"), turn.then(() => "ended")]), "held");
  return { reached, release, hold: async () => { enter(); await gate; } };
};

test("a finished peer with only whole-checkout access does not block a writer's new scope", async t => {
  const f = await sharedCheckout(t);
  const moved = await f.move("before", "after", "moved");
  assert.equal(moved.ok, true, moved.code);
  assert.equal(f.prompts.length, 3);
  // The peer keeps its own session and access afterwards.
  const woken = await f.wakePeer("woken");
  assert.equal(woken.ok, true, woken.error);
  assert.equal(f.sessions.length, 2);
});

test("a peer with an explicit scope still reserves it while idle", async t => {
  const f = await sharedCheckout(t, null, { prefixes: ["after"] });
  const refused = await f.move("before", "after/sub", "reserved");
  assert.equal(refused.code, "scope_conflict");
  assert.equal(refused.delivery, "not-dispatched");
  assert.equal(f.prompts.length, 2);
  assert.equal((await f.move("before", "elsewhere", "free")).ok, true);
});

test("a working or queued whole-checkout peer blocks a new scope until it settles", async t => {
  const turn = heldTurn();
  const f = await sharedCheckout(t, async count => { if (count === 3) await turn.hold(); });
  const working = f.wakePeer("working");
  try {
    await turn.reached(working);
    assert.equal((await f.move("before", "after", "while-working")).code, "scope_conflict");
    const queued = await f.ownerWakesPeer("queued");
    assert.equal(queued.ok, true, queued.error);
    assert.equal((await f.move("before", "after", "while-queued")).code, "scope_conflict");
    assert.equal(f.prompts.length, 3);
  } finally { turn.release(); }
  assert.equal((await working).ok, true);
  for (let i = 0; i < 200 && f.prompts.length < 4; i += 1) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(f.prompts.length, 4, "the queued message was delivered once");
  let settled;
  for (let i = 0; i < 200 && settled?.ok !== true; i += 1) {
    settled = await f.move("before", "after", "settled-" + i);
    if (!settled.ok) { assert.equal(settled.delivery, "not-dispatched"); await new Promise(resolve => setTimeout(resolve, 10)); }
  }
  assert.equal(settled.ok, true, settled.code);
});

test("a whole-checkout peer cannot start working while a writer changes scope", async t => {
  const turn = heldTurn();
  const f = await sharedCheckout(t, async count => { if (count === 3) await turn.hold(); });
  const moving = f.move("before", "after", "moving");
  try {
    await turn.reached(moving);
    const refused = await f.wakePeer("during-move");
    assert.equal(refused.code, "checkout_writer_busy");
    assert.equal(refused.delivery, "not-dispatched");
    assert.equal(f.prompts.length, 3);
  } finally { turn.release(); }
  assert.equal((await moving).ok, true);
  assert.equal((await f.wakePeer("after-move")).ok, true);
  assert.equal(f.prompts.length, 4);
});

test("a whole-checkout peer whose next turn is only being prepared blocks a new scope", async t => {
  const f = await sharedCheckout(t);
  const turn = heldTurn();
  f.hooks.onProve = async () => { f.hooks.onProve = null; await turn.hold(); };
  const preparing = f.wakePeer("preparing");
  try {
    await turn.reached(preparing);
    assert.equal(f.prompts.length, 2, "nothing of the new turn is recorded or sent yet");
    const refused = await f.move("before", "after", "while-preparing");
    assert.equal(refused.code, "scope_conflict");
    assert.equal(refused.delivery, "not-dispatched");
  } finally { turn.release(); }
  assert.equal((await preparing).ok, true);
  assert.equal((await f.move("before", "after", "prepared")).ok, true);
  assert.equal(f.prompts.length, 4);
});

test("a peer turn and a scope change that start together never run together", async t => {
  for (const peerFirst of [true, false]) {
    let running = 0, most = 0;
    const f = await sharedCheckout(t, async () => {
      most = Math.max(most, ++running);
      await new Promise(resolve => setTimeout(resolve, 30));
      running -= 1;
    });
    const starts = [() => f.wakePeer("together"), () => f.move("before", "after", "together-move")];
    const results = await Promise.all((peerFirst ? starts : starts.reverse()).map(start => start()));
    assert.equal(most, 1);
    for (const result of results.filter(entry => !entry.ok)) assert.equal(result.delivery, "not-dispatched");
    assert.equal(f.prompts.length, 2 + results.filter(entry => entry.ok).length);
  }
});

test("a whole-checkout peer with an unproven last turn or saved message still blocks a new scope", async t => {
  const failed = await sharedCheckout(t, async count => {
    if (count === 3) throw new Error("provider disconnect after contact");
  });
  assert.equal((await failed.wakePeer("lost")).ok, false);
  assert.equal((await failed.move("before", "after", "after-loss")).code, "scope_conflict");
  assert.equal(failed.prompts.length, 3);

  const saved = await sharedCheckout(t);
  const pending = path.join(saved.rootDir, "state", "follow-up-queues", saved.peerId);
  mkdirSync(pending, { recursive: true });
  writeFileSync(path.join(pending, "saved.json"), "{}");
  assert.equal((await saved.move("before", "after", "saved-message")).code, "scope_conflict");
  assert.equal(saved.prompts.length, 2);
  rmSync(pending, { recursive: true });
  assert.equal((await saved.move("before", "after", "message-gone")).ok, true);
});

test("a peer's saved message that was never sent stops blocking a new scope once the peer settles", async t => {
  const turn = heldTurn();
  const f = await sharedCheckout(t, async count => { if (count === 3) await turn.hold(); });
  const working = f.wakePeer("working");
  const next = { ...NARROW, turnId: "turn-next" };
  const pending = path.join(f.rootDir, "state", "follow-up-queues", f.peerId);
  const saved = () => readdirSync(pending).map(name => JSON.parse(readFileSync(path.join(pending, name), "utf8")));
  try {
    await turn.reached(working);
    // Desktop keeps the sending turn's origin with a message that has to wait.
    f.origin.retainFollowUpTurn = async () => ({ ...f.origin, threadId: TASK, turnId: NARROW.turnId, release() {} });
    const queued = await f.wakePeer("queued");
    assert.equal(queued.ok, true, queued.error);
    // The next turn's grant ends the authority the queued message was sent under.
    await f.grant({ ...next, roles: ["investigator", "workhorse"] });
    assert.equal((await reassign(f, next, f.writerId, { prefixes: ["before"] }, { prefixes: ["after"] }, "while-queued")).code,
      "scope_conflict");
  } finally { turn.release(); }
  assert.equal((await working).ok, true);
  for (let i = 0; i < 300 && saved()[0]?.state !== "failed"; i += 1) await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(saved().map(row => [row.state, row.delivery]), [["failed", "not-dispatched"]]);
  assert.equal(f.prompts.length, 3, "the expired message was never sent");
  const woken = (await f.start({ ...WHOLE, turnId: next.turnId, childId: f.peerId, intentId: "woken", callSuffix: "woken" })).result;
  assert.equal(woken.ok, true, woken.error);
  assert.equal(saved().length, 1, "the owner can still read the failed message");

  // The same record blocks again if it might have been sent or cannot be read.
  const file = path.join(pending, readdirSync(pending)[0]), original = readFileSync(file, "utf8");
  const move = intent => reassign(f, next, f.writerId, { prefixes: ["before"] }, { prefixes: ["after"] }, intent);
  const { integrity, ...body } = JSON.parse(original);
  const digest = value => createHash("sha256").update(value).digest("hex");
  assert.equal(digest(JSON.stringify(body)), integrity);
  for (const [name, change] of [["uncertain", { delivery: "uncertain" }], ["queued", { state: "queued", delivery: "queued" }],
    ["held", { state: "held" }], ["damaged", null]]) {
    const changed = { ...body, ...change };
    writeFileSync(file, change === null ? original.slice(1) : JSON.stringify({ ...changed, integrity: digest(JSON.stringify(changed)) }));
    assert.equal((await move("blocked-" + name)).code, "scope_conflict", name);
  }
  writeFileSync(file, original);
  const moved = await move("settled");
  assert.equal(moved.ok, true, moved.code);
});

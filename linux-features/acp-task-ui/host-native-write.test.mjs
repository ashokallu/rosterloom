import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, writeFile, readFile, rm, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { createAcpChildTaskHost } from "./host-child-task-service.mjs";
import { createChildTaskStore } from "./child-task-store-v2.mjs";
import { inventoryCheckout } from "./host-output-inventory.mjs";
import { createChildTransferLedger } from "./host-child-transfer-ledger.mjs";
import { loadProjectCouncilDefaults } from "./host-council-defaults.mjs";
import { readProjectAgentConfig } from "./host-agent-config.mjs";
import { dispatchNative } from "./host-native-dispatch.mjs";
import { projectBootstrap } from "./host-project-context.mjs";
import { catalogSelectionRefused } from './host-catalog-lease.mjs';
import { verifyHarnessView } from "./host-input-staging.mjs";
const { coreIngress, mcpIngress, observeMcpSource } = createRequire(import.meta.url)("./host-native-origin.js");

test("a scoped isolated council assignment takes its approved root brief inline, not from the flattened checkout", async (t) => {
  const councilRole = "workhorse";
  const root = await mkdtemp(join(tmpdir(), "native-write-inputs-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, "source");
  await mkdir(source);
  const git = (...args) => execFileSync("git", ["-C", source, ...args], { encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  await mkdir(join(source, ".codex-council"));
  const seat = { agent: "pi", model: "model", "reasoning-effort": "high" };
  const roles = Object.fromEntries(["investigator", "planner", "architect", "workhorse", "critic", "code-reviewer"]
    .map((role) => [role, { quorum: 1, width: 1, seats: [seat] }]));
  await writeFile(join(source, ".codex-council/config.jsonc"), JSON.stringify({ version: 2, roles }));
  await mkdir(join(source, "pkg"));
  await writeFile(join(source, "pkg", "file.txt"), "scoped\n");
  await writeFile(join(source, `.codex-council/${councilRole}.md`), `---\nrole: ${councilRole}\n---\nBounded fixture brief.\n`);
  git("add", ".");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "fixture");
  const head = git("rev-parse", "HEAD");
  const models = [{ id: "model", label: "Model", effortOptions: [{ id: "high", label: "High" }] }];
  const tuple = {
    kind: "pi",
    modelId: "model",
    effortId: "high",
    catalogRevision: createHash("sha256").update(JSON.stringify(models)).digest("hex"),
    runtimeRevision: "a".repeat(64),
  };

  let sessionOptions = null, lastSend = null;
  let starts = 0, calls = 0;
  let diagnosticResult = null;

  const host = createAcpChildTaskHost({
    rootDir: join(root, "state"),
    storeFactory: createChildTaskStore,
  });

  const role = { admittedBy: "fixture", roleId: "fixture", evidence: "fake adapter" };
  host.registerAgentAdapter({
    kind: "pi",
    label: "Pi",
    admission: role,
    readOnlyRole: role,
    worktreeRole: role,
    preparedInputs: true,
    readinessCheck: async () => ({
      eligible: true,
      status: "ready",
      expectedVersion: "1",
      installedVersion: "1",
      expectedCliVersion: "1",
      installedCliVersion: "1",
      runtimeIdentityVerified: true,
      confinementVerified: true,
      runtimeRevision: tuple.runtimeRevision,
      modelOptions: models,
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() },
    }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => ({ target: "/workspace" }),
    createSession: async (options = {}) => {
      starts++;
      sessionOptions = options;
      return { sessionId: "s", connectionId: "c", jobId: "j", provider: "pi", model: "model" };
    },
    sendMessage: async (sent) => {
      lastSend = sent;
      calls++;
      diagnosticResult = await sessionOptions.diagnostics.request({ operation: 'host-resource-summary' });
      return {
        messages: [{ messageId: "reply-" + calls, actor: "agent", text: "done" }],
        turnComplete: true,
        sessionClosed: false,
        cleanupComplete: false,
        nextJobId: "job-" + (calls + 1),
      };
    },
    cancel: async ({ jobId }) => ({ cancelled: true, reconciled: true, jobId, descendants: [] }),
    shutdown: async () => ({ confirmedEmpty: true }),
  });

  const write = { ...tuple, targetMode: "isolated-worktree", projectFolder: "pkg" };
  const taskId = "01a00000-0000-7000-8000-000000000010";
  const turnPolicy = (await loadProjectCouncilDefaults({ projectRoot: source })).turnPolicy;
  const councilPreferences = { version: 1, revision: turnPolicy.revision, rankWorkhorses: false,
    parallelAgents: Object.fromEntries(Object.keys(roles).map(name => [name, name === councilRole ? 1 : 0])) };
  const selection = { conversationId: taskId, agentKinds: ["pi"], agentConfigs: [write], projectRoot: source,
    diagnostics: ['host-resource-summary'], councilPreferences };
  const p = await host.prepareGrant(selection);
  assert.equal(p.ok, true, p.error);
  const c = await host.grantCommit({ ...selection, threadId: taskId, turnId: "write-turn", intentId: p.json.intentId });
  assert.equal(c.ok, true, c.error);

  const mcpConnection = {
    hostId: "local",
    connection: {},
    disposed: false,
    isLocalAppServerConnection: () => true,
    captureRequestLifetime: () => () => {},
    registerInternalNotificationHandler: () => () => {},
  };

  const mcpCall = (input) => {
    const args = {
      ...(input.intentId ? { intent_id: input.intentId } : {}),
      ...(input.inputs ? { inputs: input.inputs } : {}),
      ...(input.writeScope ? { write_scope: input.writeScope } : {}),
      ...(input.completion ? { completion: input.completion } : {}),
      ...(input.childId ? { child_id: input.childId } : {}),
      message: input.message,
      target_mode: input.targetMode,
      agent_kind: input.agentKind,
      council_role: input.councilRole,
      phase_id: input.phaseId,
      source_revision: input.sourceRevision,
      purpose_label: `[${input.councilRole}] prepared input test`,
    };
    const item = {
      type: "mcpToolCall",
      id: input.sourceCallId,
      server: "codex_app",
      tool: "acp_send_child_task",
      status: "inProgress",
      arguments: structuredClone(args),
    };
    mcpConnection.readThread = async () => ({
      id: taskId,
      cwd: source,
      turns: [{ id: input.sourceTurnId, status: "inProgress", items: [item] }],
    });
    observeMcpSource(mcpConnection, {
      method: "turn/started",
      params: { threadId: taskId, turn: { id: input.sourceTurnId, status: "inProgress" } },
    });
    observeMcpSource(mcpConnection, {
      method: "item/started",
      params: { threadId: taskId, turnId: input.sourceTurnId, item },
    });
    return mcpIngress(
      () => mcpConnection,
      {
        callerSource: "codex",
        hostId: "local",
        params: {
          namespace: "codex_app",
          tool: item.tool,
          threadId: taskId,
          turnId: input.sourceTurnId,
          callId: input.sourceCallId,
          arguments: args,
        },
      },
      new AbortController().signal,
      (bound, argumentsValue) => dispatchNative(host, bound, argumentsValue),
      coreIngress
    );
  };

  const params = { conversationId: taskId, sourceThreadId: taskId, sourceTurnId: "write-turn", sourceHostId: "local",
    sourceCallId: "scoped-brief-1", agentKind: "pi", message: "scoped task", targetMode: "isolated-worktree", councilRole,
    phaseId: "implement", sourceRevision: head, intentId: "intent_scoped_brief", writeScope: { prefixes: ["file.txt"] } };
  const result = await mcpCall(params);
  assert.equal(result.success, true, result.contentItems?.[0]?.text);
  assert.equal(starts, 1);
  assert.equal(calls, 1);
  const sentText = JSON.stringify(lastSend ?? {});
  assert.equal(sentText.includes("Bounded fixture brief."), true, "the approved brief travels in the prompt");
  assert.equal(sentText.includes("Read and follow"), false, "the prompt does not point at a file the flattened checkout lacks");
  await host.shutdown();
});

for (const councilRole of ["workhorse", "investigator", "code-reviewer"]) test(`ordinary settled ${councilRole} native send delivers prepared inputs to guest verifier unchanged`, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "native-write-inputs-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, "source");
  await mkdir(source);
  const git = (...args) => execFileSync("git", ["-C", source, ...args], { encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  await mkdir(join(source, ".codex-council"));
  const seat = { agent: "pi", model: "model", "reasoning-effort": "high" };
  const roles = Object.fromEntries(["investigator", "planner", "architect", "workhorse", "critic", "code-reviewer"]
    .map((role) => [role, { quorum: 1, width: 1, seats: [seat] }]));
  await writeFile(join(source, ".codex-council/config.jsonc"), JSON.stringify({ version: 2, roles }));
  await writeFile(join(source, `.codex-council/${councilRole}.md`), `---\nrole: ${councilRole}\n---\nBounded fixture brief.\n`);
  git("add", ".");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "fixture");
  const head = git("rev-parse", "HEAD");
  const models = [{ id: "model", label: "Model", effortOptions: [{ id: "high", label: "High" }] }];
  const tuple = {
    kind: "pi",
    modelId: "model",
    effortId: "high",
    catalogRevision: createHash("sha256").update(JSON.stringify(models)).digest("hex"),
    runtimeRevision: "a".repeat(64),
  };

  let sessionOptions = null;
  let attestCalls = 0, denyAttest = false;
  let starts = 0, calls = 0;
  let diagnosticResult = null;

  const host = createAcpChildTaskHost({
    rootDir: join(root, "state"),
    storeFactory: createChildTaskStore,
  });

  const role = { admittedBy: "fixture", roleId: "fixture", evidence: "fake adapter" };
  host.registerAgentAdapter({
    kind: "pi",
    label: "Pi",
    admission: role,
    readOnlyRole: role,
    worktreeRole: role,
    preparedInputs: true,
    // The exact live-guest proof the real adapter gives: the staged files must
    // be visible at the recorded path with the recorded bytes.
    attestRetainedInputs: async ({ targetRoot, preparedInputs }) => {
      attestCalls++;
      if (denyAttest) throw new Error("the guest does not see the staged files");
      const view = await verifyHarnessView({ targetRoot, guestRoot: targetRoot, ...preparedInputs });
      if (!view.ok || !view.guestVerified) throw new Error(view.reason);
    },
    readinessCheck: async () => ({
      eligible: true,
      status: "ready",
      expectedVersion: "1",
      installedVersion: "1",
      expectedCliVersion: "1",
      installedCliVersion: "1",
      runtimeIdentityVerified: true,
      confinementVerified: true,
      runtimeRevision: tuple.runtimeRevision,
      modelOptions: models,
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() },
    }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => ({ target: "/workspace" }),
    createSession: async (options = {}) => {
      starts++;
      sessionOptions = options;
      return { sessionId: "s", connectionId: "c", jobId: "j", provider: "pi", model: "model" };
    },
    sendMessage: async () => {
      calls++;
      diagnosticResult = await sessionOptions.diagnostics.request({ operation: 'host-resource-summary' });
      return {
        messages: [{ messageId: "reply-" + calls, actor: "agent", text: "done" }],
        turnComplete: true,
        sessionClosed: false,
        cleanupComplete: false,
        nextJobId: "job-" + (calls + 1),
      };
    },
    cancel: async ({ jobId }) => ({ cancelled: true, reconciled: true, jobId, descendants: [] }),
    shutdown: async () => ({ confirmedEmpty: true }),
  });

  const write = { ...tuple, targetMode: "isolated-worktree" };
  const taskId = "01a00000-0000-7000-8000-000000000010";
  const turnPolicy = (await loadProjectCouncilDefaults({ projectRoot: source })).turnPolicy;
  const councilPreferences = { version: 1, revision: turnPolicy.revision, rankWorkhorses: false,
    parallelAgents: Object.fromEntries(Object.keys(roles).map(name => [name, name === councilRole ? 1 : 0])) };
  const selection = { conversationId: taskId, agentKinds: ["pi"], agentConfigs: [write], projectRoot: source,
    diagnostics: ['host-resource-summary'], councilPreferences };
  const p = await host.prepareGrant(selection);
  assert.equal(p.ok, true, p.error);
  const c = await host.grantCommit({ ...selection, threadId: taskId, turnId: "write-turn", intentId: p.json.intentId });
  assert.equal(c.ok, true, c.error);

  const mcpConnection = {
    hostId: "local",
    connection: {},
    disposed: false,
    isLocalAppServerConnection: () => true,
    captureRequestLifetime: () => () => {},
    registerInternalNotificationHandler: () => () => {},
  };

  const mcpCall = (input) => {
    const args = {
      ...(input.intentId ? { intent_id: input.intentId } : {}),
      ...(input.inputs ? { inputs: input.inputs } : {}),
      ...(input.writeScope ? { write_scope: input.writeScope } : {}),
      ...(input.completion ? { completion: input.completion } : {}),
      ...(input.childId ? { child_id: input.childId } : {}),
      message: input.message,
      target_mode: input.targetMode,
      agent_kind: input.agentKind,
      council_role: input.councilRole,
      phase_id: input.phaseId,
      source_revision: input.sourceRevision,
      purpose_label: `[${input.councilRole}] prepared input test`,
    };
    const item = {
      type: "mcpToolCall",
      id: input.sourceCallId,
      server: "codex_app",
      tool: "acp_send_child_task",
      status: "inProgress",
      arguments: structuredClone(args),
    };
    mcpConnection.readThread = async () => ({
      id: taskId,
      cwd: source,
      turns: [{ id: input.sourceTurnId, status: "inProgress", items: [item] }],
    });
    observeMcpSource(mcpConnection, {
      method: "turn/started",
      params: { threadId: taskId, turn: { id: input.sourceTurnId, status: "inProgress" } },
    });
    observeMcpSource(mcpConnection, {
      method: "item/started",
      params: { threadId: taskId, turnId: input.sourceTurnId, item },
    });
    return mcpIngress(
      () => mcpConnection,
      {
        callerSource: "codex",
        hostId: "local",
        params: {
          namespace: "codex_app",
          tool: item.tool,
          threadId: taskId,
          turnId: input.sourceTurnId,
          callId: input.sourceCallId,
          arguments: args,
        },
      },
      new AbortController().signal,
      (bound, argumentsValue) => dispatchNative(host, bound, argumentsValue),
      coreIngress
    );
  };

  // 1. Prepare input on source
  await writeFile(join(source, "input.txt"), "exact prepared input content\n", "utf8");
  const patchBytes = "diff --git a/owned/x b/owned/x\n+uncommitted review change\n";
  const patchSha = createHash("sha256").update(patchBytes).digest("hex");
  await writeFile(join(source, "frozen.patch"), patchBytes, "utf8");
  const params = {
    conversationId: taskId,
    sourceThreadId: taskId,
    sourceTurnId: "write-turn",
    sourceHostId: "local",
    sourceCallId: "prepared-call-1",
    agentKind: "pi",
    message: "process prepared input",
    targetMode: "isolated-worktree",
    councilRole,
    phaseId: "implement",
    sourceRevision: head,
    intentId: "intent_prepared_inputs",
    writeScope: { prefixes: ["owned"] },
    inputs: [{ source: "input.txt", destination: "owned/input.txt", purpose: "working-baseline" }],
  };

  const earlyReceipt = await mcpCall({ ...params, completion: "dispatch", inputs: [],
    intentId: `intent_${councilRole}_early_receipt`, sourceCallId: `${councilRole}-early-receipt` });
  assert.equal(earlyReceipt.success, false);
  const earlyBody = JSON.parse(earlyReceipt.contentItems[0].text);
  assert.equal(earlyBody.code, "dispatch-lifetime-unsupported", earlyBody.error);
  assert.equal(starts, 0, "a writable dispatch receipt must fail before creating a session");

  if (councilRole === "investigator" || councilRole === "code-reviewer") {
    const refused = [
      ["unscoped", { writeScope: null, inputs: [] }, /writable (investigator|code-reviewer) requires an explicit write_scope and intent_id/i],
      ["unbound", { intentId: null, inputs: [] }, /intent_id/i],
      ["invalid-intent", { intentId: "bad/intent", inputs: [] }, /intent/i],
      ["invalid-scope", { writeScope: { prefixes: [] }, inputs: [] }, /scope|prefix/i],
      ["wrong-target", { targetMode: "current-branch", inputs: [] }, /owner did not allow current-branch writes/],
      ["unselected-role", { councilRole: "workhorse", inputs: [] }, /without enabling the workhorse role/],
      ...(councilRole === "investigator" ? [["reviewer-not-enabled", { councilRole: "code-reviewer", inputs: [] }, /without enabling the code-reviewer role/]] : []),
    ];
    for (const [name, changes, reason] of refused) {
      const result = await mcpCall({ ...params, ...changes, sourceCallId: `${councilRole}-${name}` });
      assert.equal(result.success, false, name);
      assert.match(result.contentItems[0].text, reason, name);
      assert.equal(starts, 0, `${name} must fail before creating a session`);
    }
  }

  const frame = await mcpCall(params);
  assert.equal(frame.success, true, frame.contentItems?.[0]?.text);
  assert.equal(starts, 1);
  assert.equal(calls, 1);
  assert.equal(diagnosticResult?.ok, true, 'the selected diagnostics category is usable during the writable prompt');

  if (councilRole === "investigator" || councilRole === "code-reviewer") {
    // An idle existing scoped writer: a follow-up that omits the saved scope is
    // refused before provider contact with a specific code, and the exact saved
    // scope is then accepted. The host never supplies or widens the scope.
    const childId = JSON.parse(frame.contentItems[0].text).childId;
    assert.equal(typeof childId, "string");
    const followUp = { ...params, childId, inputs: [], message: "follow up" };
    let callsBefore = calls;
    // Both omitted: the missing intent is named, the scope is never guessed.
    const bare = await mcpCall({ ...followUp, writeScope: null, intentId: null,
      sourceCallId: `${councilRole}-followup-bare` });
    assert.equal(bare.success, false);
    const bareBody = JSON.parse(bare.contentItems[0].text);
    assert.ok(["WRITE_INTENT_REQUIRED", "intent_id_required"].includes(bareBody.code), bareBody.code);
    assert.equal(bareBody.delivery, "not-dispatched");
    assert.match(bareBody.error, /intent_id/);
    assert.equal(calls, callsBefore, "the refused follow-up must make no provider call");
    assert.equal(starts, 1);
    // An omitted scope with a stable intent recovers the exact saved scope.
    const omitted = await mcpCall({ ...followUp, writeScope: null, intentId: `${councilRole}_followup_omitted`,
      sourceCallId: `${councilRole}-followup-omitted` });
    assert.equal(omitted.success, true, omitted.contentItems?.[0]?.text);
    assert.equal(calls, callsBefore + 1);
    assert.equal(starts, 1, "the retained session is reused");
    callsBefore = calls;
    // An explicit different scope is the caller's own declaration under a new
    // intent: the host honours exactly that scope (an existing, intent-recorded
    // scope change) and never substitutes the saved one for it.
    const widened = await mcpCall({ ...followUp, writeScope: { prefixes: ["elsewhere"] },
      intentId: `${councilRole}_followup_different`, sourceCallId: `${councilRole}-followup-different` });
    assert.equal(widened.success, true, widened.contentItems?.[0]?.text);
    assert.equal(calls, callsBefore + 1);
    assert.equal(starts, 1);
    callsBefore = calls;
    const resent = await mcpCall({ ...followUp, intentId: `${councilRole}_followup_saved`,
      sourceCallId: `${councilRole}-followup-saved` });
    assert.equal(resent.success, true, resent.contentItems?.[0]?.text);
    assert.equal(calls, callsBefore + 1);
  }

  {
    // Verified capability limit: fresh prepared inputs need a new target, so an
    // existing child refuses them before provider contact. Nothing is widened.
    const childId = JSON.parse(frame.contentItems[0].text).childId;
    const callsBefore = calls;
    const refusedInputs = await mcpCall({ ...params, childId, message: "follow up with new evidence",
      intentId: `${councilRole}_followup_inputs`, sourceCallId: `${councilRole}-followup-inputs` });
    assert.equal(refusedInputs.success, false);
    const body = JSON.parse(refusedInputs.contentItems[0].text);
    assert.equal(body.code, "retained-evidence-invalid", body.error);
    assert.equal(body.delivery, "not-dispatched");
    assert.equal(body.beforeContact, true);
    assert.equal(calls, callsBefore);
    assert.equal(starts, 1);
  }

  if (councilRole === "investigator" || councilRole === "code-reviewer") {
    // Frozen uncommitted evidence into the retained sandbox: a host-owned
    // per-intent slot, hash-bound, proved visible to the live guest, with no
    // provider contact on any failure and an exact replay that sends nothing.
    const childId = JSON.parse(frame.contentItems[0].text).childId;
    const worktree = sessionOptions.target;
    const send = (intent, inputs, extra = {}) => mcpCall({ ...params, childId, message: "review the frozen patch",
      inputs, intentId: intent, sourceCallId: `${intent}-call`, ...extra });
    const slot = intent => join(worktree, ".codex-evidence", intent, "review.patch");
    const entry = { source: "frozen.patch", destination: "review.patch", purpose: "working-baseline", expectedSha256: patchSha };
    const refused = async (result, code) => {
      assert.equal(result.success, false, result.contentItems?.[0]?.text);
      const refusal = JSON.parse(result.contentItems[0].text);
      assert.equal(refusal.code, code, refusal.error);
      assert.equal(refusal.delivery, "not-dispatched");
      return refusal;
    };
    let before = calls, attests = attestCalls;

    // Positive: the exact bytes land in the intent's slot and the session replies.
    const ok = await send(`${councilRole}_evidence_ok`, [entry]);
    assert.equal(ok.success, true, ok.contentItems?.[0]?.text);
    assert.equal(calls, before + 1);
    assert.equal(starts, 1, "the retained sandbox is reused");
    assert.equal(attestCalls, attests + 1, "the live guest was attested once");
    assert.equal(await readFile(slot(`${councilRole}_evidence_ok`), "utf8"), patchBytes);

    // Exact replay: same intent, new call id. The slot is unchanged and nothing is sent again.
    before = calls; attests = attestCalls;
    const replay = await send(`${councilRole}_evidence_ok`, [entry], { sourceCallId: `${councilRole}-evidence-replay` });
    assert.equal(calls, before, "a replay sends no second prompt");
    assert.equal(await readFile(slot(`${councilRole}_evidence_ok`), "utf8"), patchBytes);
    assert.equal(replay.success, true, replay.contentItems?.[0]?.text);
    assert.equal(attestCalls, attests, "a replay does not re-attest or restage");

    // A hash mismatch is refused before staging or contact.
    await refused(await send(`${councilRole}_evidence_hash`, [{ ...entry, expectedSha256: "0".repeat(64) }]), "digest-mismatch");
    assert.equal(calls, before);
    await assert.rejects(readFile(slot(`${councilRole}_evidence_hash`)), { code: "ENOENT" });

    // A collision on the slot is refused, and the occupant is not overwritten.
    await mkdir(join(worktree, ".codex-evidence", `${councilRole}_evidence_collide`), { recursive: true });
    await writeFile(slot(`${councilRole}_evidence_collide`), "someone else's bytes\n", "utf8");
    await refused(await send(`${councilRole}_evidence_collide`, [entry]), "retained-evidence-destination-exists");
    assert.equal(await readFile(slot(`${councilRole}_evidence_collide`), "utf8"), "someone else's bytes\n");
    assert.equal(calls, before);

    // A send whose scope is not the saved scope cannot take evidence.
    await refused(await send(`${councilRole}_evidence_scope`, [entry], { writeScope: { prefixes: ["elsewhere"] } }),
      "retained-evidence-scope-changed");
    assert.equal(calls, before);
    await assert.rejects(readFile(slot(`${councilRole}_evidence_scope`)), { code: "ENOENT" });

    // The guest cannot be proved: refused before contact, earlier evidence preserved.
    denyAttest = true;
    try {
      await refused(await send(`${councilRole}_evidence_guest`, [entry]), "retained-evidence-guest-unverified");
    } finally { denyAttest = false; }
    assert.equal(calls, before);
    assert.equal(await readFile(slot(`${councilRole}_evidence_ok`), "utf8"), patchBytes);

    // No arbitrary host path or nested destination is accepted.
    await refused(await send(`${councilRole}_evidence_abs`, [{ ...entry, source: "/etc/hostname" }]), "source-absolute");
    await refused(await send(`${councilRole}_evidence_nested`, [{ ...entry, destination: "../escape" }]), "retained-evidence-invalid");
    assert.equal(calls, before);
    assert.equal(starts, 1);
  }

  if (councilRole === "investigator" || councilRole === "code-reviewer") {
    // Last, because a turn without a grant ends the harness's active turn. A
    // stale grant never lends its saved scope: the refusal is a certified
    // no-contact one, so the caller retries this same session on a current turn.
    const childId = JSON.parse(frame.contentItems[0].text).childId;
    const callsBefore = calls;
    const stale = await mcpCall({ ...params, childId, inputs: [], writeScope: null, message: "follow up",
      sourceTurnId: "stale-unauthorized-turn", intentId: `${councilRole}_followup_stale`,
      sourceCallId: `${councilRole}-followup-stale` });
    assert.equal(stale.success, false, "an ungranted turn must not recover a saved scope");
    const staleBody = JSON.parse(stale.contentItems[0].text);
    assert.equal(staleBody.delivery, "not-dispatched");
    assert.equal(staleBody.code, "council_not_recorded");
    assert.equal(calls, callsBefore);
    assert.equal(starts, 1);
  }

  // 2. Positive control: verify that preparedInputs reached createSession
  assert.ok(sessionOptions?.preparedInputs, "sessionOptions must receive preparedInputs");
  assert.equal(sessionOptions.preparedInputs.manifest.entries.length, 1);
  assert.equal(sessionOptions.preparedInputs.manifest.entries[0].destination, "owned/input.txt");

  // 3. Verify that prepared input delivery reaches actual guest verifier unchanged
  const targetPath = sessionOptions.target;
  const guestVerification = await verifyHarnessView({
    sourceRoot: source,
    targetRoot: targetPath,
    guestRoot: targetPath,
    manifest: sessionOptions.preparedInputs.manifest,
    staged: sessionOptions.preparedInputs.staged,
  });
  assert.equal(guestVerification.ok, true, "prepared input delivery must reach guest verifier unchanged");
  assert.equal(guestVerification.guestVerified, true);

  // 4. Negative control: tamper in guest causes verifier rejection
  const guestFile = join(targetPath, "owned", "input.txt");
  await writeFile(guestFile, "tampered content in guest\n", "utf8");
  const tamperedGuestVerification = await verifyHarnessView({
    sourceRoot: source,
    targetRoot: targetPath,
    guestRoot: targetPath,
    manifest: sessionOptions.preparedInputs.manifest,
    staged: sessionOptions.preparedInputs.staged,
  });
  assert.equal(tamperedGuestVerification.ok, false);
  assert.equal(tamperedGuestVerification.reason, "mutated");

  // Unowned adapter capability gap note:
  // Full production guest mount attestation (attestPreparedInputView) requires an active
  // container PID and bwrap kernel namespaces provided by production adapters
  // (host-pi-adapter.mjs / host-opencode-adapter.mjs), which are not owned under this assignment.

  await host.shutdown();
});

test("unassigned write-enabled selection dispatches native isolated-worktree writes without a council role while preserving scope and anti-smuggling checks", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "native-unassigned-write-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, "source");
  await mkdir(source);
  const git = (...args) => execFileSync("git", ["-C", source, ...args], { encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  await mkdir(join(source, ".codex-council"));
  const seat = { agent: "pi", model: "model", "reasoning-effort": "high" };
  const roles = Object.fromEntries(["investigator", "planner", "architect", "workhorse", "critic", "code-reviewer"]
    .map((role) => [role, { quorum: 1, width: 1, seats: [seat,
      // A second roster seat lets the owner hold a council role with a
      // different tuple than the write-enabled unassigned selection.
      { agent: "pi", model: "other-model", "reasoning-effort": "high" }] }]));
  await writeFile(join(source, ".codex-council/config.jsonc"), JSON.stringify({ version: 2, roles }));
  git("add", ".");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "fixture");
  const head = git("rev-parse", "HEAD");
  const models = ["model", "other-model"].map(id => ({ id, label: id,
    effortOptions: [{ id: "high", label: "High" }] }));
  const tuple = {
    kind: "pi", modelId: "model", effortId: "high",
    catalogRevision: createHash("sha256").update(JSON.stringify(models)).digest("hex"),
    runtimeRevision: "a".repeat(64),
  };
  let starts = 0, calls = 0, writerAuthority = null, sessionOptions = null, lastPrompt = null, approveRolePlan = false, activeSource = source;
  const diagnostics = [];
  const host = createAcpChildTaskHost({
    rootDir: join(root, "state"),
    storeFactory: createChildTaskStore,
    readProjectAgentConfig,
    agentCandidates: [{ kind: "pi", label: "Pi", status: "not-ready", reason: "checking runtime readiness", expectedVersion: "1.0.0", installedVersion: "1.0.0",
      expectedCliVersion: "1.0.0", cliInstalledVersion: "1.0.0", components: { adapter: { expectedVersion: "1.0.0", installedVersion: "1.0.0" }, cli: { expectedVersion: "1.0.0", installedVersion: "1.0.0" } }, modelOptions: models, modelDiscovery: null,
      catalogRevision: null, runtimeRevision: "a".repeat(64),
      capabilities: { readOnly: false, isolatedWorktree: false, currentBranch: false }, eligible: false }],
    checkPlanApproval: (_params, { autoApprove }) => autoApprove === true || approveRolePlan,
    diagnostics: event => diagnostics.push(event),
  });
  const role = { admittedBy: "fixture", roleId: "fixture", evidence: "fake adapter" };
  host.registerAgentAdapter({
    kind: "pi", label: "Pi", admission: role, readOnlyRole: role, worktreeRole: role,
    directBranchRole: role, nativeCurrentBranchRole: role,
    readinessCheck: async () => ({
      eligible: true, status: "ready", expectedVersion: "1", installedVersion: "1",
      expectedCliVersion: "1", installedCliVersion: "1", runtimeIdentityVerified: true, confinementVerified: true,
      runtimeRevision: tuple.runtimeRevision, modelOptions: models,
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() },
    }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async ({ targetMode }) => ({ target: targetMode === "current-branch" ? activeSource : "/workspace" }),
    createSession: async (options) => {
      starts++;
      writerAuthority = options.writerScopeAuthority;
      sessionOptions = options;
      return { sessionId: "s", connectionId: "c", jobId: "j", provider: "pi", model: "model" };
    },
    sendMessage: async ({ target, text }) => {
      lastPrompt = text;
      if (target === '/workspace') {
        calls++;
        return { messages: [{ messageId: 'reply' + calls, actor: 'agent', text: 'read-only reply' }],
          turnComplete: true, sessionClosed: false, cleanupComplete: false, nextJobId: 'job' + calls };
      }
      if (target !== activeSource)
        assert.equal(writerAuthority?.isCurrent(), true, 'the active prompt must own the isolated writer scope');
      calls++;
      await mkdir(join(target, "owned"), { recursive: true });
      await writeFile(join(target, "owned", "out.txt"), "edited-" + calls + "\n", "utf8");
      return {
        messages: [{ messageId: "reply" + calls, actor: "agent", text: "done " + calls }],
        turnComplete: true, sessionClosed: false, cleanupComplete: false, nextJobId: "job" + calls,
      };
    },
    cancel: async ({ jobId }) => ({ cancelled: true, reconciled: true, jobId, descendants: [] }),
    shutdown: async () => ({ confirmedEmpty: true }),
  });
  host.registerCheckoutWriterProver('pi', async ({ checkout }) => ({ verified: true, writerId: 'fixture-writer', checkoutPath: activeSource, headCommit: checkout.head }));

  const taskId = "01a00000-0000-7000-8000-000000000099";
  const turnPolicy = (await loadProjectCouncilDefaults({ projectRoot: source })).turnPolicy;
  const unassignedPreferences = {
    version: 1, revision: turnPolicy.revision, rankWorkhorses: false,
    parallelAgents: Object.fromEntries(Object.keys(roles).map((name) => [name, 0])),
    selectedMembers: Object.fromEntries(Object.keys(roles).map((name) => [name, []])),
  };
  const writeTuple = { ...tuple, targetMode: "isolated-worktree" };
  const prepareTurn = async (configs, turnId, preferences = unassignedPreferences, projectRoot = source) => {
    const selected = {
      conversationId: taskId, agentKinds: ["pi"], agentConfigs: configs,
      projectRoot, councilPreferences: preferences,
    };
    const p = await host.prepareGrant(selected);
    assert.equal(p.ok, true, p.error);
    const c = await host.grantCommit({ ...selected, threadId: taskId, turnId, intentId: p.json.intentId });
    assert.equal(c.ok, true, c.error);
  };

  await prepareTurn([tuple], "unassigned-readonly-turn");
  const roGrant = await host.codexGrant({
    conversationId: taskId, sourceThreadId: taskId, sourceTurnId: "unassigned-readonly-turn",
    sourceHostId: "local", sourceCallId: "grant-ro",
  });
  assert.equal(roGrant.ok, true, roGrant.error);
  assert.equal(roGrant.json.councilWorkflow.roleIntent.mode, "unassigned");
  // A grant with no role selection takes the direct branch, whose wording names
  // the role fields to omit and the selected access; the declared-roles branch
  // keeps its own "unassigned with their selected access" wording.
  assert.match(roGrant.json.councilWorkflow.roleIntent.instruction,
    /no council roles\. Omit council_role, phase_id and source_revision; use each tuple with its selected read-only, write-target or trusted-host access/);
  // Unassigned agents are still orchestrated under the round-plan approval
  // setting; the grant never marks them as bypassing it.
  assert.equal(roGrant.json.orchestrationPolicy.unassignedDirect, false);
  assert.match(roGrant.json.orchestrationPolicy.planApproval, /including unassigned agents/);

  await prepareTurn([writeTuple], "unassigned-write-turn");
  const rwGrant = await host.codexGrant({
    conversationId: taskId, sourceThreadId: taskId, sourceTurnId: "unassigned-write-turn",
    sourceHostId: "local", sourceCallId: "grant-rw",
  });
  assert.equal(rwGrant.ok, true, rwGrant.error);
  assert.equal(rwGrant.json.councilWorkflow.roleIntent.mode, "unassigned");
  assert.match(rwGrant.json.councilWorkflow.roleIntent.instruction, /target_mode: "isolated-worktree"/);
  // With plan approval required, dispatch.nextAction is the approval step; the writable target is named by the role intent.
  assert.match(rwGrant.json.councilWorkflow.dispatch.nextAction, /round plan and request owner approval/);
  assert.match(rwGrant.json.orchestrationPolicy.customReadOnly, /narrower write_scope/);

  const mcpConnection = {
    hostId: "local", connection: {}, disposed: false,
    isLocalAppServerConnection: () => true, captureRequestLifetime: () => () => {},
    registerInternalNotificationHandler: () => () => {},
  };
  const mcpCall = (input) => {
    const args = {
      ...(input.intentId ? { intent_id: input.intentId } : {}),
      ...(input.writeScope ? { write_scope: input.writeScope } : {}),
      ...(input.councilRole ? { council_role: input.councilRole } : {}),
      ...(input.phaseId ? { phase_id: input.phaseId } : {}),
      ...(input.sourceRevision ? { source_revision: input.sourceRevision } : {}),
      ...(input.targetMode ? { target_mode: input.targetMode } : {}),
      ...(input.completion ? { completion: input.completion } : {}),
      ...(input.modelId ? { model_id: input.modelId, effort_id: input.effortId } : {}),
      message: input.message,
      agent_kind: input.agentKind,
      ...(input.childId ? { child_id: input.childId } : { purpose_label: input.purposeLabel ?? "Unassigned isolated writer" }),
    };
    const item = {
      type: "mcpToolCall", id: input.sourceCallId, server: "codex_app",
      tool: "acp_send_child_task", status: "inProgress", arguments: structuredClone(args),
    };
    mcpConnection.getConversation = () => null;
    mcpConnection.getTurn = () => null;
    observeMcpSource(mcpConnection, { method: "turn/started", params: { threadId: taskId, turn: { id: input.sourceTurnId, status: "inProgress" } } });
    observeMcpSource(mcpConnection, { method: "item/started", params: { threadId: taskId, turnId: input.sourceTurnId, item } });
    mcpConnection.readThread = async () => ({
      id: taskId, cwd: activeSource, turns: [{ id: input.sourceTurnId, status: "inProgress", items: [item] }],
    });
    return mcpIngress(() => mcpConnection, {
      callerSource: "codex", hostId: "local", params: {
        namespace: "codex_app", tool: item.tool, threadId: taskId, turnId: input.sourceTurnId,
        callId: input.sourceCallId, arguments: args,
      },
    }, new AbortController().signal, (bound, argumentsValue) => dispatchNative(host, bound, argumentsValue), coreIngress);
  };

  // Unassigned agents still run under round-plan approval: the owner approved this plan.
  approveRolePlan = true;
  const smuggled = await mcpCall({
    conversationId: taskId, sourceThreadId: taskId, sourceTurnId: "unassigned-write-turn",
    sourceHostId: "local", sourceCallId: "smuggled-role", agentKind: "pi",
    targetMode: "isolated-worktree", intentId: "intent_smuggled", writeScope: { prefixes: ["owned"] },
    purposeLabel: "[task:workhorse] smuggled role", message: "attempt smuggled write",
  });
  assert.equal(smuggled.success, false);
  assert.match(smuggled.contentItems[0].text, /cannot substitute for owner role intent/);
  assert.equal(starts, 0);

  // The host supplies durable intent and the owner's selected whole target
  // when an unassigned writer omits those mechanics. Explicit invalid scopes
  // must still be refused before reaching the adapter.
  const invalidScope = await mcpCall({
    conversationId: taskId, sourceThreadId: taskId, sourceTurnId: "unassigned-write-turn",
    sourceHostId: "local", sourceCallId: "unassigned-invalid-scope", agentKind: "pi",
    targetMode: "isolated-worktree", writeScope: { prefixes: ["../escape"] },
    message: "attempt invalid scope",
  });
  assert.equal(invalidScope.success, false);
  assert.equal(starts, 0);

  const started = await mcpCall({
    conversationId: taskId, sourceThreadId: taskId, sourceTurnId: "unassigned-write-turn",
    sourceHostId: "local", sourceCallId: "unassigned-start", agentKind: "pi",
    targetMode: "isolated-worktree",
    message: "perform unassigned isolated write",
  });
  assert.equal(started.success, true, started.contentItems[0]?.text);
  const childId = JSON.parse(started.contentItems[0].text).childId;
  assert.equal(starts, 1);
  assert.equal(calls, 1);
  const expectedIntent = `native_${createHash('sha256').update(JSON.stringify([taskId, 'unassigned-write-turn', 'unassigned-start'])).digest('hex')}`;
  const defaults = diagnostics.find(event => event.type === 'unassigned-writer-defaults' && event.intentId === expectedIntent);
  assert.deepEqual(defaults?.writeScope, { prefixes: ['.'] });
  assert.equal(defaults?.targetMode, 'isolated-worktree');

  const read = await host.read({ conversationId: taskId, childId });
  assert.equal(read.json.child.continuity, undefined);
  assert.equal(read.json.child.worktree.proofKind, "native-core-project");
  assert.equal(read.json.child.worktree.path, join(source, "tmp", "worktrees", childId));

  const inv = await host.codexRead({
    conversationId: taskId, sourceThreadId: taskId, sourceTurnId: "unassigned-write-turn",
    sourceHostId: "local", sourceCallId: "unassigned-inv", childId,
    intentId: expectedIntent, inventory: true,
  });
  assert.equal(inv.ok, true, inv.error);
  assert.equal(inv.json.inventory.complete, true);

  const defaultCount = diagnostics.filter(event => event.type === 'unassigned-writer-defaults').length;
  const follow = await mcpCall({
    conversationId: taskId, sourceThreadId: taskId, sourceTurnId: "unassigned-write-turn",
    sourceHostId: "local", sourceCallId: "unassigned-follow", agentKind: "pi",
    childId, intentId: "intent_unassigned_2", writeScope: { prefixes: ["owned"] },
    message: "follow up in unassigned writer",
  });
  assert.equal(follow.success, true, follow.contentItems[0]?.text);
  assert.equal(diagnostics.filter(event => event.type === 'unassigned-writer-defaults').length, defaultCount,
    'an explicitly scoped and identified follow-up has no host defaults to report');
  assert.equal(starts, 1);
  assert.equal(calls, 2);

  const followInv = await host.codexRead({
    conversationId: taskId, sourceThreadId: taskId, sourceTurnId: "unassigned-write-turn",
    sourceHostId: "local", sourceCallId: "unassigned-follow-inv", childId,
    intentId: "intent_unassigned_2", inventory: true,
  });
  assert.equal(followInv.ok, true, followInv.error);
  assert.equal(followInv.json.inventory.complete, true);

  // A writer session must also continue in a later Codex turn. Its scope
  // authority must follow the newly granted prompt, not the original call.
  await prepareTurn([writeTuple], "unassigned-next-write-turn");
  assert.equal(writerAuthority.isCurrent(), false, 'the old call cannot authorize work by itself');
  const nextTurnFollow = await mcpCall({
    conversationId: taskId, sourceThreadId: taskId, sourceTurnId: "unassigned-next-write-turn",
    sourceHostId: "local", sourceCallId: "unassigned-next-follow", agentKind: "pi",
    childId, intentId: "intent_unassigned_3", writeScope: { prefixes: ["owned"] },
    message: "continue the same writer in the next turn",
  });
  assert.equal(nextTurnFollow.success, true, nextTurnFollow.contentItems[0]?.text);
  assert.equal(starts, 1);
  assert.equal(calls, 3);

  // The owner's other selections may already hold council roles. A write-enabled
  // tuple that the owner left unassigned still edits its isolated checkout, and
  // it never borrows another tuple's role.
  const rolesEnabledPreferences = {
    version: 1, revision: turnPolicy.revision, rankWorkhorses: false,
    parallelAgents: Object.fromEntries(Object.keys(roles).map((name) => [name, name === "workhorse" ? 1 : 0])),
    selectedMembers: Object.fromEntries(Object.keys(roles).map((name) => [name,
      name === "workhorse" ? [{ kind: "pi", modelId: "other-model", effortId: "high" }] : []])),
  };
  // Make the workhorse roster tuple writable to satisfy write-access validation;
  // the unassigned write-enabled tuple (model) remains isolated-worktree.
  await prepareTurn([writeTuple, { ...tuple, modelId: "other-model", targetMode: "isolated-worktree" }], "roles-enabled-write-turn", rolesEnabledPreferences);
  const rolesGrant = await host.codexGrant({
    conversationId: taskId, sourceThreadId: taskId, sourceTurnId: "roles-enabled-write-turn",
    sourceHostId: "local", sourceCallId: "grant-roles",
  });
  assert.equal(rolesGrant.ok, true, rolesGrant.error);
  assert.equal(rolesGrant.json.councilWorkflow.roleIntent.mode, "roles-enabled");
  assert.match(rolesGrant.json.councilWorkflow.roleIntent.instruction, /outside active role selections may run unassigned/);
  assert.match(rolesGrant.json.councilWorkflow.dispatch.nextAction, /round plan and request owner approval/);

  const rolesWrite = await mcpCall({
    conversationId: taskId, sourceThreadId: taskId, sourceTurnId: "roles-enabled-write-turn",
    sourceHostId: "local", sourceCallId: "roles-enabled-write", agentKind: "pi",
    modelId: "model", effortId: "high",
    targetMode: "isolated-worktree", intentId: "intent_roles_1", writeScope: { prefixes: ["owned"] },
    message: "perform unassigned write while a council role is enabled",
  });
  assert.equal(rolesWrite.success, true, rolesWrite.contentItems[0]?.text);
  const rolesChildId = JSON.parse(rolesWrite.contentItems[0].text).childId;
  assert.equal(starts, 2);
  assert.equal(calls, 4);
  const rolesRead = await host.read({ conversationId: taskId, childId: rolesChildId });
  assert.equal(rolesRead.json.child.continuity, undefined);

  // A role member dispatched without its role is still refused.
  approveRolePlan = true;
  const roleMemberWrite = await mcpCall({
    conversationId: taskId, sourceThreadId: taskId, sourceTurnId: "roles-enabled-write-turn",
    sourceHostId: "local", sourceCallId: "roles-member-write", agentKind: "pi",
    modelId: "model", effortId: "high",
    targetMode: "isolated-worktree", intentId: "intent_roles_2", writeScope: { prefixes: ["owned"] },
    councilRole: "workhorse", purposeLabel: "[workhorse] borrow a role",
    message: "attempt role borrow",
  });
  assert.equal(roleMemberWrite.success, false);
  assert.match(roleMemberWrite.contentItems[0].text, /did not select this exact model and effort for the workhorse role/);
  assert.equal(starts, 2);

  await rm(join(source, '.codex-council'), { recursive: true });
  // Without a project council the unassigned writer still needs the owner's approved plan.
  approveRolePlan = true;
  await prepareTurn([writeTuple], 'no-council-write-turn', null);
  const noCouncilWrite = await mcpCall({
    conversationId: taskId, sourceThreadId: taskId, sourceTurnId: 'no-council-write-turn',
    sourceHostId: 'local', sourceCallId: 'no-council-write', agentKind: 'pi',
    targetMode: 'isolated-worktree', message: 'perform an unassigned write without a project council',
  });
  assert.equal(noCouncilWrite.success, true, noCouncilWrite.contentItems[0]?.text);
  assert.equal(starts, 3); assert.equal(calls, 5);

  activeSource = join(root, 'current-source');
  const currentSource = activeSource;
  await mkdir(activeSource);
  execFileSync('git', ['-C', activeSource, 'init', '-q', '-b', 'main']);
  execFileSync('git', ['-C', activeSource, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    'commit', '--allow-empty', '-qm', 'fixture']);
  await prepareTurn([{ ...tuple, targetMode: 'current-branch' }], 'no-council-current-turn', null, activeSource);
  const currentWrite = await mcpCall({
    conversationId: taskId, sourceThreadId: taskId, sourceTurnId: 'no-council-current-turn',
    sourceHostId: 'local', sourceCallId: 'no-council-current', agentKind: 'pi',
    targetMode: 'current-branch', intentId: 'intent_current_1', writeScope: { prefixes: ['owned'] },
    message: 'perform the selected shared checkout write',
  });
  assert.equal(currentWrite.success, true, currentWrite.contentItems[0]?.text);
  const currentChildId = JSON.parse(currentWrite.contentItems[0].text).childId;
  assert.equal(await readFile(join(activeSource, 'owned', 'out.txt'), 'utf8'), 'edited-6\n');
  assert.equal(starts, 4); assert.equal(calls, 6);

  // A project-free chat can grant a private writer without borrowing either
  // the previous checkout or a role from its council.
  activeSource = null;
  // A chat without a project needs the owner's explicit eligibility check for the agent.
  const eligibility = await host.checkProjectlessAgent({ kind: 'pi' });
  assert.equal(eligibility.ok, true, eligibility.error);
  assert.equal(eligibility.json.evaluated.eligible, true, JSON.stringify({ s: eligibility.json.evaluated.status, r: eligibility.json.evaluated.reason }));
  await prepareTurn([writeTuple], 'projectless-write-turn', null, null);
  const projectlessWrite = await mcpCall({
    conversationId: taskId, sourceThreadId: taskId, sourceTurnId: 'projectless-write-turn',
    sourceHostId: 'local', sourceCallId: 'projectless-write', agentKind: 'pi',
    targetMode: 'isolated-worktree', message: 'write in a private workspace without a project',
  });
  assert.equal(projectlessWrite.success, true, projectlessWrite.contentItems[0]?.text);
  const projectlessId = JSON.parse(projectlessWrite.contentItems[0].text).childId;
  const projectlessRead = await host.read({ conversationId: taskId, childId: projectlessId });
  assert.equal(projectlessRead.json.child.projectRoot ?? null, null);
  assert.equal(projectlessRead.json.child.worktree.proofKind, 'native-projectless-workspace');
  assert.ok(projectlessRead.json.child.target.startsWith(join(root, 'state', 'projectless-workspaces') + '/'));
  assert.equal(sessionOptions.projectRoot, projectlessRead.json.child.worktree.sourcePath,
    'the adapter receives the private source for workspace attestation');
  assert.match(lastPrompt, /^Host-bound workspace context:\nNo project is selected\. Your working directory is a private writable workspace\./);
  assert.doesNotMatch(lastPrompt, /follow repository instructions/i);
  assert.equal(await readFile(join(projectlessRead.json.child.target, 'owned', 'out.txt'), 'utf8'), 'edited-7\n');
  assert.equal(starts, 5); assert.equal(calls, 7);

  // A follow-up may omit targetMode; even with an ambient checkout it must
  // retain the project-free binding and the same private workspace.
  activeSource = source;
  const projectlessFollowUp = await mcpCall({
    conversationId: taskId, sourceThreadId: taskId, sourceTurnId: 'projectless-write-turn',
    sourceHostId: 'local', sourceCallId: 'projectless-followup', agentKind: 'pi', childId: projectlessId,
    message: 'continue writing in the same workspace',
  });
  assert.equal(projectlessFollowUp.success, true, projectlessFollowUp.contentItems[0]?.text);
  assert.equal(await readFile(join(projectlessRead.json.child.target, 'owned', 'out.txt'), 'utf8'), 'edited-8\n');
  assert.equal(starts, 5); assert.equal(calls, 8);

  await prepareTurn([tuple], 'projectless-readonly-turn', null, null);
  const ungrantedWrite = await mcpCall({
    conversationId: taskId, sourceThreadId: taskId, sourceTurnId: 'projectless-readonly-turn',
    sourceHostId: 'local', sourceCallId: 'projectless-denied', agentKind: 'pi',
    targetMode: 'isolated-worktree', message: 'attempt an ungranted write',
  });
  assert.equal(ungrantedWrite.success, false);
  assert.equal(starts, 5); assert.equal(calls, 8);

  // A default cwd inside a real checkout must not silently make that
  // checkout the source for a project-free owner's grant.
  activeSource = source;
  await prepareTurn([writeTuple], 'projectless-ambient-checkout-turn', null, null);
  const ambientWrite = await mcpCall({
    conversationId: taskId, sourceThreadId: taskId, sourceTurnId: 'projectless-ambient-checkout-turn',
    sourceHostId: 'local', sourceCallId: 'projectless-ambient-checkout', agentKind: 'pi',
    targetMode: 'isolated-worktree', message: 'write without using the ambient checkout',
  });
  assert.equal(ambientWrite.success, true, ambientWrite.contentItems[0]?.text);
  const ambientId = JSON.parse(ambientWrite.contentItems[0].text).childId;
  const ambientRead = await host.read({ conversationId: taskId, childId: ambientId });
  assert.notEqual(ambientRead.json.child.worktree.sourcePath, source);
  assert.equal(await readFile(join(ambientRead.json.child.target, 'owned', 'out.txt'), 'utf8'), 'edited-9\n');
  assert.equal(starts, 6); assert.equal(calls, 9);

  await prepareTurn([tuple], 'projectless-ambient-read-turn', null, null);
  const ambientReadOnly = await mcpCall({
    conversationId: taskId, sourceThreadId: taskId, sourceTurnId: 'projectless-ambient-read-turn',
    sourceHostId: 'local', sourceCallId: 'projectless-ambient-read', agentKind: 'pi',
    targetMode: 'read-only', completion: 'dispatch', intentId: 'projectless_ambient_read_intent',
    message: 'read without using the ambient checkout',
  });
  assert.equal(ambientReadOnly.success, true, ambientReadOnly.contentItems[0]?.text);
  const ambientReadId = JSON.parse(ambientReadOnly.contentItems[0].text).childId;
  assert.equal((await host.read({ conversationId: taskId, childId: ambientReadId })).json.child.projectRoot ?? null, null);
  assert.equal(sessionOptions.projectRoot, null);
  assert.equal(starts, 7); assert.equal(calls, 10);

  // Autopilot continues the existing writer after ordinary grant revocation,
  // retains its narrow scope, and cannot promote it to the whole checkout.
  activeSource = currentSource;
  await prepareTurn([{ ...tuple, targetMode: 'current-branch' }], 'autopilot-current-turn', null, currentSource);
  const mode = host.readAutopilotMode({ conversationId: taskId }).json;
  assert.equal(host.setAutopilotMode({ conversationId: taskId, enabled: true, allowAll: false,
    choices: [{ kind: 'pi', modelId: 'model', effortId: 'high' }], expectedRevision: mode.revision }).ok, true);
  assert.equal((await host.revokeGrant({ conversationId: taskId, threadId: taskId, turnId: 'autopilot-current-turn' })).ok, true);
  let autopilotCallId = 0;
  const autopilotCall = (args) => {
    const callId = `autopilot-current-${++autopilotCallId}`;
    const item = { type: 'mcpToolCall', id: callId, server: 'codex_app', tool: 'acp_autopilot',
      status: 'inProgress', arguments: structuredClone(args) };
    observeMcpSource(mcpConnection, { method: 'turn/started', params: { threadId: taskId,
      turn: { id: 'autopilot-continuation', status: 'inProgress' } } });
    observeMcpSource(mcpConnection, { method: 'item/started', params: { threadId: taskId,
      turnId: 'autopilot-continuation', item } });
    mcpConnection.readThread = async () => ({ id: taskId, cwd: currentSource,
      turns: [{ id: 'autopilot-continuation', status: 'inProgress', items: [item] }] });
    return mcpIngress(() => mcpConnection, { callerSource: 'codex', hostId: 'local', params: {
      namespace: 'codex_app', tool: item.tool, threadId: taskId, turnId: 'autopilot-continuation',
      callId, arguments: args,
    } }, new AbortController().signal, (bound, values, witnesses) => dispatchNative(host, bound, values, witnesses), coreIngress);
  };
  const rejected = await autopilotCall({ action: 'send', child_id: currentChildId,
    write_scope: { prefixes: ['.'] }, message: 'attempt a broader scope' });
  assert.equal(rejected.success, false);
  assert.match(rejected.contentItems[0].text, /does not match/);
  assert.equal(calls, 10);
  const continued = await autopilotCall({ action: 'send', child_id: currentChildId,
    completion: 'settled', message: 'continue in the existing scope' });
  assert.equal(continued.success, true, continued.contentItems[0]?.text);
  assert.equal(starts, 7, 'the same provider session remains in use');
  assert.equal(calls, 11);
  assert.equal(await readFile(join(currentSource, 'owned', 'out.txt'), 'utf8'), 'edited-11\n');

  // Even the all-agents selection cannot reach an old live session from a
  // different project merely because its model, effort and access match.
  await prepareTurn([{ ...tuple, targetMode: 'current-branch' }], 'autopilot-other-project', null, source);
  const otherMode = host.readAutopilotMode({ conversationId: taskId }).json;
  assert.equal(host.setAutopilotMode({ conversationId: taskId, enabled: true, allowAll: true,
    choices: [], expectedRevision: otherMode.revision }).ok, true);
  const crossProject = await autopilotCall({ action: 'read', child_id: currentChildId });
  assert.equal(crossProject.success, false);
  assert.match(crossProject.contentItems[0].text, /session is unavailable/);

  await host.shutdown();
});

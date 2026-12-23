// Owner-granted workspace folders through the native grant and tool path. The
// fixture adapter is provider-free and records exactly what the host launches.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { link, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { createAcpChildTaskHost } from "./host-child-task-service.mjs";
import { createChildTaskStore } from "./child-task-store-v2.mjs";
import { createChildTransferLedger } from "./host-child-transfer-ledger.mjs";
import { dispatchNative } from "./host-native-dispatch.mjs";
import { createTrustedHostRoutes } from "./host-trusted-host-access.mjs";
import { currentCheckoutMountArgs, projectReadOnlyMount } from "./host-project-context.mjs";

const { coreIngress, mcpIngress, observeMcpSource } = createRequire(import.meta.url)("./host-native-origin.js");
const GIT = ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid"];
const MODELS = [{ id: "model", label: "Model", effortOptions: [{ id: "high", label: "High" }] }];
const CATALOG = createHash("sha256").update(JSON.stringify(MODELS)).digest("hex");
const RUNTIME = "a".repeat(64);
const PARENT_B = "01a00000-0000-7000-8000-00000000b002";

async function treeSnapshot(root) {
  const entries = [];
  const walk = async (dir) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const info = await lstat(full);
      const rel = path.relative(root, full);
      const stamp = `${info.mode}:${info.size}:${info.mtimeMs}`;
      if (info.isDirectory()) { entries.push(`${rel}/ ${stamp}`); await walk(full); }
      else entries.push(`${rel} ${stamp} ${createHash("sha256").update(await readFile(full)).digest("hex")}`);
    }
  };
  await walk(root);
  return entries.sort();
}

async function setup(t, { trustedHost = false, checkPlanFolderApproval = null } = {}) {
  const root = await mkdtemp(path.join(process.env.TMPDIR || tmpdir(), "assigned-workspace-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = path.join(root, "chat-project");
  await mkdir(source);
  execFileSync("git", ["init", "-q", "-b", "main", source]);
  await writeFile(path.join(source, "README.md"), "project\n");
  execFileSync("git", ["-C", source, "add", "."]);
  execFileSync("git", ["-C", source, ...GIT, "commit", "-qm", "project"]);

  // An existing folder with committed, staged, modified and untracked work.
  const folder = path.join(root, "owner-folder");
  await mkdir(folder);
  execFileSync("git", ["init", "-q", "-b", "main", folder]);
  await writeFile(path.join(folder, "tracked.txt"), "committed\n");
  execFileSync("git", ["-C", folder, "add", "."]);
  execFileSync("git", ["-C", folder, ...GIT, "commit", "-qm", "folder"]);
  await writeFile(path.join(folder, "tracked.txt"), "owner edit, not committed\n");
  await writeFile(path.join(folder, "staged.txt"), "staged\n");
  execFileSync("git", ["-C", folder, "add", "staged.txt"]);
  await writeFile(path.join(folder, "untracked.txt"), "scratch\n");

  const plain = path.join(root, "owner-plain");
  await mkdir(plain);
  await writeFile(path.join(plain, "notes.txt"), "keep this\n");

  const calls = { sessions: [], prompts: [], closeAfterPrompt: false, failNextPrompt: false };
  // A fake home keeps the desktop's own state roots out of the fixture's paths.
  const home = path.join(root, "home");
  await mkdir(home);
  const routes = createTrustedHostRoutes();
  if (trustedHost) routes.register("pi", { routeId: "pi-host", accessModes: ["trusted-full-host"],
    runtimeDigest: RUNTIME, runtimeDescriptor: { runtimeDigest: RUNTIME }, launchReady: true });
  const host = createAcpChildTaskHost({ rootDir: path.join(root, "state"), storeFactory: createChildTaskStore,
    trustedHostRoutes: routes, checkPlanFolderApproval,
    assignedFolder: { home, env: {}, uid: process.getuid() } });
  t.after(() => host.shutdown());
  const role = { admittedBy: "fixture", roleId: "fixture", evidence: "fake adapter" };
  host.registerAgentAdapter({
    kind: "pi", label: "Pi", admission: role, readOnlyRole: role, directBranchRole: role,
    assignedFolderWriterRole: role, worktreeRole: role, preparedInputs: true,
    trustedHost, trustedHostTargetModes: trustedHost ? ["read-only", "current-branch"] : [],
    readinessCheck: async () => ({ eligible: true, status: "ready", expectedVersion: "1", installedVersion: "1",
      expectedCliVersion: "1", installedCliVersion: "1", runtimeIdentityVerified: true, confinementVerified: true,
      runtimeRevision: RUNTIME, modelOptions: MODELS,
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => ({ target: "/workspace" }),
    createSession: async (request) => {
      if (calls.verifyTrustedSelection && request.trustedHost != null)
        request.trustedHost.resolveCurrentSelection();
      if (request.targetMode === "read-only" && request.trustedHost == null) {
        if (calls.beforeReadOnlyMount) await calls.beforeReadOnlyMount();
        calls.readOnlyMount = projectReadOnlyMount(request.projectRoot);
      }
      if (request.targetMode === "current-branch" && request.trustedHost == null && request.checkoutWriterProof != null) {
        calls.currentCheckoutMount = currentCheckoutMountArgs(request);
      }
      calls.sessions.push({ target: request.target, projectRoot: request.projectRoot, targetMode: request.targetMode,
        trustedHost: request.trustedHost != null });
      return { sessionId: `session-${calls.sessions.length}`, connectionId: "connection", jobId: "job", provider: "pi", model: "model" };
    },
    resumeSession: async (request) => {
      calls.sessions.push({ target: request.target, projectRoot: request.projectRoot, targetMode: request.targetMode });
      return { sessionId: request.sessionId, connectionId: "resumed-connection", jobId: "resumed-job",
        provider: "pi", model: "model", resumed: true, resumedFromSessionId: request.sessionId };
    },
    sendMessage: async (request) => {
      const row = { target: request.target, targetMode: request.targetMode, verifier: request.verifyCurrentCheckout ?? null,
        liveProof: null, liveError: null };
      calls.prompts.push(row);
      // The writer verifier is bound to the call that owns this prompt. Prove it
      // while that call is live, as the real adapter does before each prompt.
      if (row.verifier) { try { row.liveProof = await row.verifier(); } catch (error) { row.liveError = error.message; } }
      if (calls.refuseBeforeWrite) return { turnComplete: false, sessionClosed: false, sessionRetained: true,
        nextJobId: request.jobId, messages: [], terminalSummary: { outcome: "BLOCKED", completeness: "COMPLETE",
          reason: "PROMPT_PRE_WRITE_REFUSED", failure: { code: "PROMPT_PRE_WRITE_REFUSED", method: "session/prompt",
            updatesObserved: 0, replaySafe: false, transportCause: "trusted-host-authority-changed" } } };
      if (calls.failNextPrompt) {
        calls.failNextPrompt = false;
        return { turnComplete: false, sessionClosed: true, cleanupComplete: true, messages: [],
          terminalSummary: { outcome: "FAILED", completeness: "COMPLETE", reason: "REMOTE_ERROR" } };
      }
      return { messages: [{ messageId: `reply-${calls.prompts.length}`, actor: "agent", text: "done" }],
        turnComplete: true, sessionClosed: calls.closeAfterPrompt, cleanupComplete: calls.closeAfterPrompt,
        nextJobId: `next-${calls.prompts.length}` };
    },
    cancel: async (request) => ({ cancelled: true, reconciled: true, jobId: request.jobId, descendants: [] }),
    shutdown: async () => ({ confirmedEmpty: true }),
  });
  const mcpConnection = { hostId: "local", connection: {}, disposed: false,
    isLocalAppServerConnection: () => true, captureRequestLifetime: () => () => {},
    registerInternalNotificationHandler: () => () => {}, getConversation: () => null, getTurn: () => null };
  const nativeItems = new Map();
  const native = async ({ taskId, turnId, callId, message, targetMode, intentId = null, writeScope = null, completion = null,
      extra = {}, projectRoot = source }) => {
    const args = { message, target_mode: targetMode, agent_kind: "pi", purpose_label: "assigned workspace test",
      ...(intentId ? { intent_id: intentId } : {}), ...(writeScope ? { write_scope: writeScope } : {}),
      ...(completion ? { completion } : {}), ...extra };
    const item = { type: "mcpToolCall", id: callId, server: "codex_app", tool: "acp_send_child_task",
      status: "inProgress", arguments: structuredClone(args) };
    const key = `${taskId}: ${turnId}`;
    nativeItems.set(key, [...(nativeItems.get(key) ?? []), item]);
    mcpConnection.readThread = async () => ({ id: taskId, cwd: projectRoot,
      turns: [{ id: turnId, status: "inProgress", items: nativeItems.get(key) }] });
    observeMcpSource(mcpConnection, { method: "turn/started", params: { threadId: taskId, turn: { id: turnId, status: "inProgress" } } });
    observeMcpSource(mcpConnection, { method: "item/started", params: { threadId: taskId, turnId, item } });
    return mcpIngress(() => mcpConnection, { callerSource: "codex", hostId: "local", params: {
      namespace: "codex_app", tool: item.tool, threadId: taskId, turnId, callId, arguments: args } },
      new AbortController().signal, (bound, argumentsValue) => dispatchNative(host, bound, argumentsValue), coreIngress);
  };
  const grant = async ({ taskId, turnId, workspace = null, projectFolder = null, targetMode = null, projectRoot = source, hostAccess = false }) => {
    const config = { kind: "pi", modelId: "model", effortId: "high", catalogRevision: CATALOG, runtimeRevision: RUNTIME,
      ...(targetMode ? { targetMode } : {}), ...(workspace ? { workspace } : {}),
      ...(projectFolder ? { projectFolder } : {}) };
    const selection = { conversationId: taskId, agentKinds: ["pi"], agentConfigs: [config], projectRoot,
      ...(hostAccess ? { trustedHosts: [{ agentKind: "pi", modelId: "model", effortId: "high",
        accessMode: "trusted-full-host", routeId: "pi-host" }] } : {}),
      diagnostics: ["host-resource-summary"] };
    return { selection, prepared: await host.prepareGrant(selection),
      commit: async (intentId) => host.grantCommit({ ...selection, threadId: taskId, turnId, intentId }) };
  };
  // A second read-only handle on the same durable state, for stored-record checks.
  const store = createChildTaskStore({ rootDir: path.join(root, "state") });
  const record = async (childId) => (await store.read({ childId })).child;
  return { root, source, folder, plain, host, calls, native, grant, record };
}

async function grantAndCommit(env, options) {
  const granted = await env.grant(options);
  assert.equal(granted.prepared.ok, true, granted.prepared.error);
  const committed = await granted.commit(granted.prepared.json.intentId);
  assert.equal(committed.ok, true, committed.error);
  return committed;
}

// A failed turn leaves its delivery held. A prompted resume is refused; the
// prompt-free resume proves the saved scope before any new prompt is accepted.
async function assertPromptedResumeRefused(env, { taskId, turnId, childId, prefixes }) {
  const sessions = env.calls.sessions.length;
  const prompts = env.calls.prompts.length;
  const refused = await env.native({ taskId, turnId, callId: `${turnId}-prompted`, message: "resume with a prompt",
    targetMode: "current-branch", writeScope: { prefixes }, intentId: `${turnId}_prompted`,
    extra: { resume_child_id: childId } });
  assert.equal(refused.success, false, "a held turn does not authorize a prompted resume");
  assert.match(refused.contentItems[0].text, /WRITE_SCOPE_UNVERIFIED/);
  assert.equal(env.calls.sessions.length, sessions, "the refusal opens no session");
  assert.equal(env.calls.prompts.length, prompts, "the refusal sends no prompt");
}

function promptFreeResume(env, { taskId, turnId, childId }) {
  return env.native({ taskId, turnId, callId: `${turnId}-resume`, message: "", targetMode: "current-branch",
    extra: { resume_child_id: childId } });
}

function assertFolderDispatch(reply) {
  const fields = [reply, reply?.result, reply?.error];
  for (const part of reply?.contentItems ?? reply?.result?.content ?? reply?.content ?? []) {
    if (typeof part?.text !== "string") continue;
    try { fields.push(JSON.parse(part.text)); } catch { /* Content can be plain text. */ }
  }
  const code = fields.map(field => field?.code).find(value => typeof value === "string" && /^[a-z0-9_-]+$/i.test(value));
  const details = fields.flatMap(field => [field?.error, field?.message, field?.reason]).filter(value => typeof value === "string").join(" ");
  const safeDetails = details.replace(/\/[^\s]+/g, "[path]").replace(/\b\S*\d\S*\b/g, "[value]").slice(0, 190);
  assert.ok(reply?.success, `project folder dispatch failed (${code || "no error code"}; ${safeDetails})`);
}

for (const targetMode of ["read-only", "current-branch", "isolated-worktree"]) {
  test(`project folder grants launch only the selected subtree for ${targetMode}`, async (t) => {
    const env = await setup(t);
    const relativePath = "packages/backend";
    const folder = path.join(env.source, relativePath);
    await mkdir(folder, { recursive: true });
    await writeFile(path.join(folder, "service.txt"), "backend\n");
    execFileSync("git", ["-C", env.source, "add", relativePath]);
    execFileSync("git", ["-C", env.source, ...GIT, "commit", "-qm", "Project subtree fixture"]);

    const taskId = "01a00000-0000-7000-8000-000000000160";
    const turnId = `turn-${targetMode}`;
    await grantAndCommit(env, { taskId, turnId, projectFolder: relativePath, targetMode });
    const sent = await env.native({ taskId, turnId, callId: "call-subtree", message: "Check the service",
      targetMode, intentId: "send_granted_subtree",
      ...(targetMode === "read-only" ? { completion: "dispatch" } : { writeScope: { prefixes: ["service.txt"] } }) });
    assertFolderDispatch(sent);
    assert.equal(env.calls.sessions.length, 1);
    const session = env.calls.sessions[0];
    assert.notEqual(session.target, env.source);
    if (targetMode === "isolated-worktree") {
      assert.equal(session.projectRoot, env.source, "adapters receive the source checkout as provenance, never a path object");
      assert.notEqual(session.target, folder);
      assert.equal(await readFile(path.join(session.target, "service.txt"), "utf8"), "backend\n");
      await assert.rejects(readFile(path.join(session.target, "README.md")), { code: "ENOENT" });
    } else if (targetMode === "current-branch") {
      assert.equal(session.target, folder);
      assert.equal(session.projectRoot, folder);
      assert.deepEqual(env.calls.currentCheckoutMount, ["--bind", folder, "/workspace"]);
    } else {
      assert.equal(session.projectRoot, folder);
      assert.deepEqual(env.calls.readOnlyMount, ["--ro-bind", folder, "/workspace"]);
    }
  });
}

test("a native folder proposal requires specific owner approval before launch", async (t) => {
  const taskId = "01a00000-0000-7000-8000-000000000161";
  const turnId = "turn-propose-folder";
  const targetMode = "read-only";
  const relativePath = "backend";
  let approved = false;
  const approvals = [];
  const generation = "sha256:" + "a".repeat(64);
  const env = await setup(t, { checkPlanFolderApproval: (origin, folder) => {
    approvals.push({ origin, folder });
    return approved && (folder.wantGeneration === true ? generation : true);
  } });
  const folder = path.join(env.source, relativePath);
  await mkdir(folder);
  await grantAndCommit(env, { taskId, turnId, targetMode });
  const proposal = { taskId, turnId, targetMode, completion: "dispatch", message: "Check backend",
    extra: { project_folder: relativePath } };
  const refused = await env.native({ ...proposal, callId: "call-unapproved-folder", intentId: "subtree_unapproved" });
  assert.equal(refused?.success, false);
  assert.equal(env.calls.sessions.length, 0);
  approved = true;
  const accepted = await env.native({ ...proposal, callId: "call-approved-folder", intentId: "subtree_approved" });
  assertFolderDispatch(accepted);
  assert.equal(env.calls.sessions[0]?.projectRoot, folder);
  assert.deepEqual(approvals.filter(entry => entry.folder.wantGeneration !== true).at(-1), {
    origin: { sourceThreadId: taskId, sourceTurnId: turnId },
    folder: { relativePath, targetMode, agentKind: "pi", modelId: "model", effortId: "high" },
  });
});

test("a trusted project folder sets the working directory without a sandbox mount", async (t) => {
  const { env, folder, taskId } = await startTrustedFolder(t);
  const branch = execFileSync("git", ["-C", folder, "branch", "--show-current"], { encoding: "utf8" }).trim();
  assert.ok(branch);
  execFileSync("git", ["-C", folder, "switch", "--quiet", "--detach"]);
  assert.equal((await onlyChild(env, taskId)).branch, branch);
});

test("a detached trusted project folder starts without inventing a branch", async (t) => {
  const { env, taskId } = await startTrustedFolder(t, { detached: true });
  assert.equal((await onlyChild(env, taskId)).branch ?? null, null);
});

async function startTrustedFolder(t, { detached = false } = {}) {
  const env = await setup(t, { trustedHost: true });
  if (detached) execFileSync("git", ["-C", env.source, "switch", "--quiet", "--detach"]);
  const relativePath = "backend";
  const folder = path.join(env.source, relativePath);
  await mkdir(folder);
  const taskId = "01a00000-0000-7000-8000-000000000162";
  const turnId = "turn-trusted-project-folder";
  const targetMode = "read-only";
  await grantAndCommit(env, { taskId, turnId, targetMode, projectFolder: relativePath, hostAccess: true });
  const sent = await env.native({ taskId, turnId, targetMode, callId: "call-trusted-folder", completion: "dispatch",
    message: "Inspect the backend", intentId: "trusted_project_folder" });
  assertFolderDispatch(sent);
  assert.equal(env.calls.sessions[0]?.projectRoot, folder);
  assert.equal(env.calls.sessions[0]?.trustedHost, true);
  assert.equal(env.calls.readOnlyMount, undefined);
  return { env, folder, taskId };
}

async function onlyChild(env, conversationId) {
  const listed = await env.host.list({ conversationId, sessionState: "all" });
  return listed.json.children[0];
}

test("an assigned plain folder never reports an unrelated enclosing checkout's branch", async (t) => {
  const env = await setup(t);
  // The fixture root encloses the plain folder but is not the granted project.
  execFileSync("git", ["init", "-q", "-b", "enclosing", env.root]);
  const taskId = "01a00000-0000-7000-8000-000000000163";
  await grantAndCommit(env, { taskId, turnId: "turn-enclosed", workspace: { path: env.plain, access: "read-only" } });
  const sent = await env.native({ taskId, turnId: "turn-enclosed", callId: "call-enclosed", message: "inspect",
    targetMode: "read-only", completion: "dispatch", intentId: "assigned_enclosed" });
  assert.equal(sent?.success, true);
  assert.equal((await onlyChild(env, taskId)).branch ?? null, null);
});

test("a read-write grant binds the owner's folder; the native writer runs on that exact folder and keeps its dirty work", async (t) => {
  const env = await setup(t);
  const before = await treeSnapshot(env.folder);
  const taskId = "01a00000-0000-7000-8000-000000000101";
  await grantAndCommit(env, { taskId, turnId: "turn-rw", workspace: { path: env.folder, access: "read-write" }, targetMode: "current-branch" });
  const view = await env.host.codexGrant({ conversationId: taskId, sourceThreadId: taskId, sourceTurnId: "turn-rw", sourceHostId: "local" });
  assert.equal(view.ok, true, view.error);
  assert.deepEqual(view.json.agents.map(({ targetMode, workspace }) => [targetMode, workspace]),
    [["current-branch", { path: env.folder, access: "read-write" }]]);

  const sent = await env.native({ taskId, turnId: "turn-rw", callId: "call-rw", message: "edit the owner folder",
    targetMode: "current-branch", writeScope: { prefixes: ["."] }, intentId: "intent_rw_one" });
  assert.equal(sent.success, true, JSON.stringify(sent));
  assert.equal(env.calls.sessions[0].target, env.folder);
  assert.equal(env.calls.sessions[0].projectRoot, env.folder);
  assert.equal(env.calls.prompts[0].target, env.folder);
  assert.equal(env.calls.prompts[0].liveError, null, "the verifier accepts the live grant and folder");
  const proof = env.calls.prompts[0].liveProof;
  // Once the owning call has ended its authority is retired: a later prompt cannot reuse it.
  await assert.rejects(env.calls.prompts[0].verifier(), /assigned workspace authorization changed/);
  assert.equal(proof.checkoutPath, env.folder);
  assert.equal(proof.headCommit, execFileSync("git", ["-C", env.folder, "rev-parse", "HEAD"], { encoding: "utf8" }).trim());

  const child = await onlyChild(env, taskId);
  const stored = await env.record(child.childId);
  assert.equal(stored.targetMode, "current-branch");
  assert.equal(stored.projectRoot, env.folder);
  assert.equal(stored.target, env.folder);
  assert.equal(stored.branch, proof.branchRef.slice("refs/heads/".length));
  assert.equal(stored.assignedWorkspace.path, env.folder);
  assert.equal(stored.assignedWorkspace.access, "read-write");
  assert.equal(stored.currentCheckout.checkoutPath, env.folder, "a Git writer keeps the checkout proof it was granted");
  assert.equal(stored.worktree, undefined, "no isolated clone is recorded for an owner folder");
  assert.deepEqual(await treeSnapshot(env.folder), before, "admission and the prompt must not change the owner's folder");
});

test("a read-write folder whose HEAD moves after the grant is refused before any further prompt", async (t) => {
  const env = await setup(t);
  const taskId = "01a00000-0000-7000-8000-000000000102";
  await grantAndCommit(env, { taskId, turnId: "turn-move", workspace: { path: env.folder, access: "read-write" }, targetMode: "current-branch" });
  const first = await env.native({ taskId, turnId: "turn-move", callId: "call-move-1", message: "first",
    targetMode: "current-branch", writeScope: { prefixes: ["."] }, intentId: "intent_move_one" });
  assert.equal(first.success, true, JSON.stringify(first));
  const child = await onlyChild(env, taskId);
  await writeFile(path.join(env.folder, "owner-commit.txt"), "the owner commits\n");
  execFileSync("git", ["-C", env.folder, "add", "owner-commit.txt"]);
  execFileSync("git", ["-C", env.folder, ...GIT, "commit", "-qm", "owner commit"]);
  const promptsBefore = env.calls.prompts.length;
  const followUp = await env.native({ taskId, turnId: "turn-move", callId: "call-move-2", message: "second",
    targetMode: "current-branch", writeScope: { prefixes: ["."] }, intentId: "intent_move_two" });
  assert.equal(followUp.success, false, "a moved HEAD must not receive another prompt");
  assert.equal(env.calls.prompts.length, promptsBefore);
  assert.ok(child.childId);
});

test("a second writer cannot take a folder while another writer on it is active", async (t) => {
  const env = await setup(t);
  const first = "01a00000-0000-7000-8000-000000000103", second = "01a00000-0000-7000-8000-000000000104";
  await grantAndCommit(env, { taskId: first, turnId: "turn-first", workspace: { path: env.folder, access: "read-write" }, targetMode: "current-branch" });
  const started = await env.native({ taskId: first, turnId: "turn-first", callId: "call-first", message: "hold the folder",
    targetMode: "current-branch", writeScope: { prefixes: ["."] }, intentId: "intent_first" });
  assert.equal(started.success, true, JSON.stringify(started));
  await grantAndCommit(env, { taskId: second, turnId: "turn-second", workspace: { path: env.folder, access: "read-write" }, targetMode: "current-branch" });
  const refused = await env.native({ taskId: second, turnId: "turn-second", callId: "call-second", message: "take the folder",
    targetMode: "current-branch", writeScope: { prefixes: ["."] }, intentId: "intent_second" });
  assert.equal(refused.success, false);
  assert.match(JSON.stringify(refused), /active writer/);
  assert.equal(env.calls.sessions.length, 1, "the refused writer must not start a session");
});

test("a read-only grant on the same folder is allowed alongside a writer and mounts it as its project", async (t) => {
  const env = await setup(t);
  const taskId = "01a00000-0000-7000-8000-000000000105";
  await grantAndCommit(env, { taskId, turnId: "turn-ro", workspace: { path: env.folder, access: "read-only" } });
  // The native ingress intercepts a read-only send only with a minted intent and dispatch completion.
  const sent = await env.native({ taskId, turnId: "turn-ro", callId: "call-ro", message: "inspect the folder",
    targetMode: "read-only", completion: "dispatch", intentId: "intent_ro_one" });
  assert.equal(sent.success, true, JSON.stringify(sent));
  assert.equal(env.calls.sessions[0].target, '/workspace');
  assert.equal(env.calls.sessions[0].projectRoot, env.folder);
  assert.equal(env.calls.sessions[0].targetMode, "read-only");
  assert.deepEqual(env.calls.readOnlyMount, ["--ro-bind", env.folder, "/workspace"]);
  assert.equal(env.calls.prompts[0].verifier, null, "a read-only session has no writer verifier");
});

test("a read-only folder grant still refuses a source checkout outside the granted project", async (t) => {
  const env = await setup(t);
  const projectRoot = path.join(env.source, "nested-project");
  await mkdir(projectRoot);
  const taskId = "01a00000-0000-7000-8000-000000000175";
  await grantAndCommit(env, { taskId, turnId: "turn-foreign", projectRoot,
    workspace: { path: env.folder, access: "read-only" } });
  const sent = await env.native({ taskId, turnId: "turn-foreign", callId: "call-foreign", message: "inspect the folder",
    projectRoot, targetMode: "read-only", completion: "dispatch", intentId: "intent_foreign_root" });
  assert.equal(sent.success, false);
  assert.match(sent.contentItems[0].text, /native source checkout root does not match the granted project/);
  assert.equal(env.calls.sessions.length, 0, "no session is opened");
  assert.equal(env.calls.prompts.length, 0, "no prompt is sent");
});

test("a replaced assigned folder is refused in the real read-only launch path", async t => {
  const env = await setup(t);
  const taskId = "01a00000-0000-7000-8000-000000000116";
  await grantAndCommit(env, { taskId, turnId: "turn-swap", workspace: { path: env.plain, access: "read-only" } });
  env.calls.beforeReadOnlyMount = async () => {
    await rename(env.plain, `${env.plain}-original`);
    await mkdir(env.plain);
  };
  const result = await env.native({ taskId, turnId: "turn-swap", callId: "call-swap", message: "inspect",
    targetMode: "read-only", completion: "dispatch", intentId: "assigned_swap" });
  assert.equal(result.success, false);
  assert.equal(env.calls.prompts.length, 0, "no model prompt reaches the replacement folder");
});

test("an assigned folder can be read and written without a chat project", async t => {
  const env = await setup(t);
  for (const [index, access] of ["read-only", "read-write"].entries()) {
    const taskId = index ? "01a00000-0000-7000-8000-000000000112" : "01a00000-0000-7000-8000-000000000111";
    const targetMode = access === "read-write" ? "current-branch" : "read-only";
    await grantAndCommit(env, { taskId, turnId: "turn-projectless", projectRoot: null,
      workspace: { path: env.folder, access }, targetMode });
    const sent = await env.native({ taskId, turnId: "turn-projectless", callId: "call-projectless",
      projectRoot: null, message: "use the chosen folder", targetMode,
      intentId: `projectless_${index}`,
      ...(access === "read-write" ? { writeScope: { prefixes: ["."] } } : { completion: "dispatch" }) });
    assert.equal(sent.success, true, JSON.stringify(sent));
    assert.equal(env.calls.sessions.at(-1).projectRoot, env.folder);
  }
});

test("an explicitly selected ambient folder is usable for read-only work", async t => {
  const env = await setup(t);
  const taskId = "01a00000-0000-7000-8000-000000000113";
  await grantAndCommit(env, { taskId, turnId: "turn-ambient", projectRoot: null,
    workspace: { path: "/tmp", access: "read-only" }, targetMode: "read-only" });
  const sent = await env.native({ taskId, turnId: "turn-ambient", callId: "call-ambient",
    projectRoot: null, message: "inspect the selected folder", targetMode: "read-only",
    intentId: "ambient_read", completion: "dispatch" });
  assert.equal(sent.success, true, JSON.stringify(sent));
  assert.equal(env.calls.sessions.at(-1).projectRoot, "/tmp");
});

test("trusted full-host grants use the selected existing folder for both access modes", async t => {
  const cases = [
    { access: "read-only", projectless: false },
    { access: "read-write", projectless: false },
    { access: "read-only", projectless: true },
    { access: "read-write", projectless: true },
  ];
  for (const [index, { access, projectless }] of cases.entries()) {
    const env = await setup(t, { trustedHost: true });
    env.calls.verifyTrustedSelection = true;
    const projectRoot = projectless ? null : env.source;
    const taskId = `01a00000-0000-7000-8000-${String(114 + index).padStart(12, "0")}`;
    const targetMode = access === "read-write" ? "current-branch" : "read-only";
    await grantAndCommit(env, { taskId, turnId: "turn-host", hostAccess: true, projectRoot,
      workspace: { path: env.folder, access }, targetMode });
    const sent = await env.native({ taskId, turnId: "turn-host", callId: "call-host", projectRoot,
      message: "use the chosen folder", targetMode, intentId: `host_folder_${index}`,
      ...(access === "read-write" ? { writeScope: { prefixes: ["."] } } : { completion: "dispatch" }) });
    assert.equal(sent.success, true, JSON.stringify(sent));
    assert.equal(env.calls.sessions.at(-1).projectRoot, env.folder);
    assert.equal(env.calls.sessions.at(-1).trustedHost, true);
  }
});

test("a retained pre-write refusal never records a provider response in the send intent", async t => {
  const env = await setup(t, { trustedHost: true });
  env.calls.refuseBeforeWrite = true;
  const taskId = "01a00000-0000-7000-8000-000000000119";
  await grantAndCommit(env, { taskId, turnId: "turn-refused", hostAccess: true,
    workspace: { path: env.folder, access: "read-write" }, targetMode: "current-branch" });
  const sent = await env.native({ taskId, turnId: "turn-refused", callId: "call-refused",
    message: "refuse before writing", targetMode: "current-branch", intentId: "prewrite_refusal",
    writeScope: { prefixes: ["."] } });
  assert.equal(sent.success, false);
  const body = JSON.parse(sent.contentItems[0].text);
  assert.equal(body.code, "prompt_pre_write_refused");
  assert.equal(body.delivery, "not-dispatched");
  assert.equal(body.status, "running");
  const ledger = createChildTransferLedger({ rootDir: path.join(env.root, "state") });
  const intent = await ledger.readSendIntent(taskId, "prewrite_refusal");
  assert.equal(intent.state, "held");
  assert.equal(intent.delivery, "invoked-unconfirmed", "a host refusal is not a provider response");
  assert.equal(intent.receipt.delivery, "not-dispatched");
});

test("a plain directory is a writable workspace with no Git metadata to bind", async (t) => {
  const env = await setup(t);
  const taskId = "01a00000-0000-7000-8000-000000000106";
  await grantAndCommit(env, { taskId, turnId: "turn-plain", workspace: { path: env.plain, access: "read-write" }, targetMode: "current-branch" });
  const sent = await env.native({ taskId, turnId: "turn-plain", callId: "call-plain", message: "write notes",
    targetMode: "current-branch", writeScope: { prefixes: ["."] }, intentId: "intent_plain" });
  assert.equal(sent.success, true, JSON.stringify(sent));
  assert.equal(env.calls.prompts[0].target, env.plain);
  assert.equal(env.calls.prompts[0].liveError, null);
  const proof = env.calls.prompts[0].liveProof;
  assert.equal(proof.headCommit, null);
  assert.equal(proof.gitDirectory, null);
  assert.equal(await readFile(path.join(env.plain, "notes.txt"), "utf8"), "keep this\n");
});

test("a grant is refused when its access does not match its target, or when the folder cannot be proven writable", async (t) => {
  const env = await setup(t);
  const mismatch = await env.grant({ taskId: "01a00000-0000-7000-8000-000000000107", turnId: "t",
    workspace: { path: env.folder, access: "read-write" }, targetMode: "read-only" });
  assert.equal(mismatch.prepared.ok, false);
  const linkedFolder = path.join(env.root, "linked-folder");
  await mkdir(linkedFolder);
  const outside = path.join(env.root, "outside.txt");
  await writeFile(outside, "shared\n");
  await link(outside, path.join(linkedFolder, "inside.txt"));
  const unprovable = await env.grant({ taskId: "01a00000-0000-7000-8000-000000000108", turnId: "t",
    workspace: { path: linkedFolder, access: "read-write" }, targetMode: "current-branch" });
  assert.equal(unprovable.prepared.ok, false);
  assert.match(String(unprovable.prepared.error), /cannot be written/);
});

test("a writer's folder is never supplied by an owner-direct send without a grant", async (t) => {
  const env = await setup(t);
  const sent = await env.host.commitOwnerDirectSend({ conversationId: PARENT_B, agentKind: "pi", message: "no grant",
    // The fixture adapter now has a direct-branch role, so only the missing
    // acknowledgement keeps this ungranted send from reaching the folder.
    targetMode: "current-branch", acknowledgedDirectBranch: false, agentConfig: { kind: "pi", modelId: "model", effortId: "high",
      catalogRevision: CATALOG, runtimeRevision: RUNTIME }, projectRoot: env.folder });
  assert.notEqual(sent.ok, true);
  assert.match(String(sent.error), /unavailable or not acknowledged|granted workspace folder|explicit direct-branch acknowledgement/);
  assert.equal(env.calls.sessions.length, 0);
});

test("simultaneous writer starts cannot both claim the same existing folder", async (t) => {
  const env = await setup(t);
  const taskId = "01a00000-0000-7000-8000-000000000110", turnId = "turn-concurrent";
  await grantAndCommit(env, { taskId, turnId, workspace: { path: env.folder, access: "read-write" }, targetMode: "current-branch" });
  const sends = await Promise.all([0, 1].map(index => env.native({ taskId, turnId, callId: `concurrent-${index}`,
    message: "work in the folder", targetMode: "current-branch", writeScope: { prefixes: ["."] }, intentId: `concurrent_${index}` })));
  assert.equal(sends.filter(result => result.success === true).length, 1);
  const refused = sends.find(result => result.success !== true);
  assert.match(JSON.stringify(refused), /assigned_folder_busy/);
  assert.equal(env.calls.sessions.length, 1);
});

test("a granted writer resumes on its own folder, and its resumed prompt is bound to that folder", async (t) => {
  const env = await setup(t);
  const taskId = "01a00000-0000-7000-8000-000000000109";
  await grantAndCommit(env, { taskId, turnId: "turn-resume-1", workspace: { path: env.folder, access: "read-write" }, targetMode: "current-branch" });
  env.calls.failNextPrompt = true;
  await env.native({ taskId, turnId: "turn-resume-1", callId: "call-resume-1", message: "first, then fail",
    targetMode: "current-branch", writeScope: { prefixes: ["."] }, intentId: "intent_resume_one" });
  const child = await onlyChild(env, taskId);
  assert.equal(child.status, "failed", "only a failed child can be resumed");
  await grantAndCommit(env, { taskId, turnId: "turn-resume-2", workspace: { path: env.folder, access: "read-write" }, targetMode: "current-branch" });
  await assertPromptedResumeRefused(env, { taskId, turnId: "turn-resume-2", childId: child.childId, prefixes: ["."] });
  const attached = await promptFreeResume(env, { taskId, turnId: "turn-resume-2", childId: child.childId });
  assert.equal(attached.success, true, JSON.stringify(attached));
  assert.equal(env.calls.prompts.length, 1, "a prompt-free resume sends nothing");
  env.calls.closeAfterPrompt = true;
  const resumed = await env.native({ taskId, turnId: "turn-resume-2", callId: "call-resume-2", message: "resume the work",
    targetMode: "current-branch", writeScope: { prefixes: ["."] }, intentId: "intent_resume_two",
    extra: { child_id: child.childId } });
  assert.equal(resumed.success, true, JSON.stringify(resumed));
  assert.equal(env.calls.prompts.length, 2);
  const last = env.calls.prompts.at(-1);
  assert.equal(last.target, env.folder);
  assert.equal(last.liveError, null);
  const proof = last.liveProof;
  assert.equal(proof.checkoutPath, env.folder);
  assert.equal((await env.record(child.childId)).assignedWorkspace.path, env.folder);
  // The completed follow-up saved its own proof, so this resume takes one step.
  await grantAndCommit(env, { taskId, turnId: "turn-resume-3", workspace: { path: env.folder, access: "read-write" }, targetMode: "current-branch" });
  const again = await env.native({ taskId, turnId: "turn-resume-3", callId: "call-resume-3", message: "continue",
    targetMode: "current-branch", writeScope: { prefixes: ["."] }, intentId: "intent_resume_three",
    extra: { resume_child_id: child.childId } });
  assert.equal(again.success, true, JSON.stringify(again));
  assert.equal(env.calls.prompts.length, 3);
  assert.equal(env.calls.prompts.at(-1).target, env.folder);
});


test("a folder approval replaced before dispatch refuses the send, even when another row still matches", async (t) => {
  const taskId = "01a00000-0000-7000-8000-000000000170";
  const turnId = "turn-folder-generation";
  const targetMode = "read-only";
  let generationCalls = 0;
  const env = await setup(t, { checkPlanFolderApproval: (origin, folder) => {
    // The exact tuple stays approved in every row, but a revised plan and a
    // fresh decision change the generation after admission.
    if (folder.wantGeneration !== true) return true;
    generationCalls += 1;
    return "sha256:" + (generationCalls === 1 ? "a" : "b").repeat(64);
  } });
  await mkdir(path.join(env.source, "backend"));
  await grantAndCommit(env, { taskId, turnId, targetMode });
  const sent = await env.native({ taskId, turnId, targetMode, callId: "call-generation", completion: "dispatch",
    message: "Check backend", intentId: "folder_generation", extra: { project_folder: "backend" } });
  assert.equal(sent?.success, false, "a different approval generation never authorizes the earlier admission");
  assert.equal(env.calls.prompts.length, 0, "no prompt reaches the provider");
  assert.ok(generationCalls >= 2, "the generation was compared again before contact");
});

async function scopedIsolatedChild(t, taskId) {
  const env = await setup(t);
  const relativePath = "packages/backend";
  const folder = path.join(env.source, relativePath);
  await mkdir(folder, { recursive: true });
  await writeFile(path.join(folder, "service.txt"), "backend\n");
  execFileSync("git", ["-C", env.source, "add", relativePath]);
  execFileSync("git", ["-C", env.source, ...GIT, "commit", "-qm", "Project subtree fixture"]);
  await grantAndCommit(env, { taskId, turnId: "turn-scoped-1", projectFolder: relativePath, targetMode: "isolated-worktree" });
  const sent = await env.native({ taskId, turnId: "turn-scoped-1", callId: "call-scoped-1", message: "first",
    targetMode: "isolated-worktree", intentId: "scoped_first", writeScope: { prefixes: ["service.txt"] } });
  assertFolderDispatch(sent);
  const child = await onlyChild(env, taskId);
  return { env, child, folder, leaf: env.calls.sessions[0].target };
}

test("a scoped isolated child stays active through read, list, a writer commit and a same-child follow-up", async (t) => {
  const taskId = "01a00000-0000-7000-8000-000000000171";
  const { env, child, leaf } = await scopedIsolatedChild(t, taskId);
  const afterList = await env.record(child.childId);
  assert.equal(afterList.worktree.scopeKind, "scoped-isolated");
  assert.equal(afterList.worktree.lifecycleState, "active", "listing never invalidates a healthy scoped snapshot");
  const read = await env.host.codexRead({ conversationId: taskId, sourceThreadId: taskId, sourceTurnId: "turn-scoped-1",
    sourceHostId: "local", sourceCallId: "read-scoped-1", childId: child.childId });
  assert.equal((await env.record(child.childId)).worktree.lifecycleState, "active", JSON.stringify(read?.error ?? null));
  // The writer commits inside its own leaf; the baseline is its synthetic root, not the parent commit.
  await writeFile(path.join(leaf, "result.txt"), "done\n");
  execFileSync("git", ["-C", leaf, "add", "result.txt"]);
  execFileSync("git", ["-C", leaf, ...GIT, "commit", "-qm", "result"]);
  await env.host.list({ conversationId: taskId, sessionState: "all" });
  assert.equal((await env.record(child.childId)).worktree.lifecycleState, "active");
  await grantAndCommit(env, { taskId, turnId: "turn-scoped-2", projectFolder: "packages/backend", targetMode: "isolated-worktree" });
  const followUp = await env.native({ taskId, turnId: "turn-scoped-2", callId: "call-scoped-2", message: "second",
    targetMode: "isolated-worktree", intentId: "scoped_second", writeScope: { prefixes: ["service.txt"] },
    extra: { child_id: child.childId } });
  assert.equal(followUp?.success, true, JSON.stringify(followUp));
  assert.equal(env.calls.prompts.at(-1).target, leaf, "the follow-up runs in the same independent snapshot");
  await assert.rejects(readFile(path.join(leaf, "README.md")), { code: "ENOENT" });
  assert.equal((await env.record(child.childId)).worktree.scopedHead.length >= 40, true, "baseline is the recorded synthetic root");
});

test("a scoped current-branch folder resumes only on its unchanged plain leaf", async (t) => {
  const env = await setup(t);
  const relativePath = "packages/leaf";
  const leaf = path.join(env.source, relativePath);
  await mkdir(leaf, { recursive: true });
  await writeFile(path.join(leaf, "work.txt"), "leaf\n");
  const taskId = "01a00000-0000-7000-8000-000000000172";
  await grantAndCommit(env, { taskId, turnId: "turn-leaf-1", projectFolder: relativePath, targetMode: "current-branch" });
  env.calls.failNextPrompt = true;
  await env.native({ taskId, turnId: "turn-leaf-1", callId: "call-leaf-1", message: "first, then fail",
    targetMode: "current-branch", writeScope: { prefixes: ["work.txt"] }, intentId: "leaf_first" });
  const child = await onlyChild(env, taskId);
  assert.equal(child.status, "failed");
  // A replaced leaf is refused rather than rebaselined.
  await rename(leaf, `${leaf}-original`);
  await mkdir(leaf);
  await grantAndCommit(env, { taskId, turnId: "turn-leaf-replaced", projectFolder: relativePath, targetMode: "current-branch" });
  const sessionsBeforeReplaced = env.calls.sessions.length;
  const replaced = await promptFreeResume(env, { taskId, turnId: "turn-leaf-replaced", childId: child.childId });
  assert.equal(replaced?.success, false, "a replaced leaf never resumes");
  assert.equal(env.calls.sessions.length, sessionsBeforeReplaced, "a replaced leaf refusal opens no session");
  assert.equal(env.calls.prompts.length, 1, "a replaced leaf refusal makes no provider call");
  assert.ok(replaced.contentItems?.[0]?.text?.length > 0, "the refusal states a reason");
  // The original leaf resumes, so the refusal above was caused by the replacement.
  await rm(leaf, { recursive: true });
  await rename(`${leaf}-original`, leaf);
  await grantAndCommit(env, { taskId, turnId: "turn-leaf-2", projectFolder: relativePath, targetMode: "current-branch" });
  await assertPromptedResumeRefused(env, { taskId, turnId: "turn-leaf-2", childId: child.childId, prefixes: ["work.txt"] });
  const attached = await promptFreeResume(env, { taskId, turnId: "turn-leaf-2", childId: child.childId });
  assert.equal(attached?.success, true, JSON.stringify(attached));
  const resumed = await env.native({ taskId, turnId: "turn-leaf-2", callId: "call-leaf-2", message: "resume",
    targetMode: "current-branch", writeScope: { prefixes: ["work.txt"] }, intentId: "leaf_second",
    extra: { child_id: child.childId } });
  assert.equal(resumed?.success, true, JSON.stringify(resumed));
  assert.equal(env.calls.prompts.at(-1).target, leaf);
});

test("a follow-up to a saved current-checkout folder writer keeps its saved folder under a sibling grant, and an owner send needs its own confirmation", async (t) => {
  const env = await setup(t);
  for (const name of ["packages/one", "packages/two"]) {
    await mkdir(path.join(env.source, name), { recursive: true });
    await writeFile(path.join(env.source, name, "work.txt"), `${name}\n`);
  }
  const taskId = "01a00000-0000-7000-8000-000000000177";
  await grantAndCommit(env, { taskId, turnId: "turn-sib-1", projectFolder: "packages/one", targetMode: "current-branch" });
  const first = await env.native({ taskId, turnId: "turn-sib-1", callId: "call-sib-1", message: "first",
    targetMode: "current-branch", writeScope: { prefixes: ["work.txt"] }, intentId: "sib_first" });
  assert.equal(first?.success, true, JSON.stringify(first));
  const child = await onlyChild(env, taskId);
  const savedFolder = path.join(env.source, "packages/one");
  await grantAndCommit(env, { taskId, turnId: "turn-sib-2", projectFolder: "packages/two", targetMode: "current-branch" });
  const followUp = await env.native({ taskId, turnId: "turn-sib-2", callId: "call-sib-2", message: "sibling grant",
    targetMode: "current-branch", writeScope: { prefixes: ["work.txt"] }, intentId: "sib_second",
    extra: { child_id: child.childId } });
  assert.equal(followUp?.success, true, JSON.stringify(followUp));
  assert.equal(env.calls.prompts.at(-1).target, savedFolder, "the saved folder, not the sibling, is the working directory");
});

test("a saved scoped folder child is refused before contact under another project root", async (t) => {
  const env = await setup(t);
  await mkdir(path.join(env.source, "packages/one"), { recursive: true });
  await writeFile(path.join(env.source, "packages/one", "work.txt"), "one\n");
  const other = path.join(path.dirname(env.source), "other-project");
  await mkdir(path.join(other, "packages/two"), { recursive: true });
  await writeFile(path.join(other, "packages/two", "work.txt"), "two\n");
  execFileSync("git", ["-C", other, "init", "-q", "-b", "main"]);
  execFileSync("git", ["-C", other, "add", "."]);
  execFileSync("git", ["-C", other, ...GIT, "commit", "-qm", "Other project"]);
  const taskId = "01a00000-0000-7000-8000-000000000180";
  await grantAndCommit(env, { taskId, turnId: "turn-root-1", projectFolder: "packages/one", targetMode: "current-branch" });
  const first = await env.native({ taskId, turnId: "turn-root-1", callId: "call-root-1", message: "first",
    targetMode: "current-branch", writeScope: { prefixes: ["work.txt"] }, intentId: "root_first" });
  assert.equal(first?.success, true, JSON.stringify(first));
  const child = await onlyChild(env, taskId);
  const prompts = env.calls.prompts.length;
  await grantAndCommit(env, { taskId, turnId: "turn-root-2", projectRoot: other, projectFolder: "packages/two", targetMode: "current-branch" });
  const followUp = await env.native({ taskId, turnId: "turn-root-2", callId: "call-root-2", message: "after root switch",
    targetMode: "current-branch", writeScope: { prefixes: ["work.txt"] }, intentId: "root_second", projectRoot: other,
    extra: { child_id: child.childId } });
  assert.equal(followUp?.success, false);
  const body = JSON.parse(followUp.contentItems[0].text);
  assert.equal(body.delivery, "not-dispatched");
  assert.match(body.error, /different project/);
  assert.equal(env.calls.prompts.length, prompts, "the refused follow-up makes no provider call");
});

test("a folder grant confirms an owner follow-up to its own saved folder writer and never to a sibling's", async (t) => {
  const env = await setup(t);
  for (const name of ["packages/one", "packages/two"]) {
    await mkdir(path.join(env.source, name), { recursive: true });
    await writeFile(path.join(env.source, name, "work.txt"), `${name}\n`);
  }
  const taskId = "01a00000-0000-7000-8000-000000000178";
  await grantAndCommit(env, { taskId, turnId: "turn-own-1", projectFolder: "packages/one", targetMode: "current-branch" });
  const first = await env.native({ taskId, turnId: "turn-own-1", callId: "call-own-1", message: "first",
    targetMode: "current-branch", writeScope: { prefixes: ["work.txt"] }, intentId: "own_first" });
  assert.equal(first?.success, true, JSON.stringify(first));
  const child = await onlyChild(env, taskId);
  const ownerSend = (message) => env.host.commitOwnerDirectSend({ conversationId: taskId, agentKind: "pi", message,
    targetMode: "current-branch", childId: child.childId, projectRoot: env.source,
    agentConfig: { kind: "pi", modelId: "model", effortId: "high", catalogRevision: CATALOG, runtimeRevision: RUNTIME } });
  const prompts = env.calls.prompts.length;
  await grantAndCommit(env, { taskId, turnId: "turn-own-2", projectFolder: "packages/two", targetMode: "current-branch" });
  const sibling = await ownerSend("sibling grant");
  assert.notEqual(sibling.ok, true, "a sibling folder grant does not confirm the saved checkout");
  assert.match(String(sibling.error), /explicit direct-branch acknowledgement/);
  assert.equal(env.calls.prompts.length, prompts, "the refused owner follow-up makes no provider call");
  await grantAndCommit(env, { taskId, turnId: "turn-own-3", projectFolder: "packages/one", targetMode: "current-branch" });
  const same = await ownerSend("own grant");
  assert.equal(same.ok, true, JSON.stringify(same));
});

test("an exact replay of a scoped send returns its recorded receipt instead of an intent conflict", async (t) => {
  const env = await setup(t);
  const relativePath = "packages/backend";
  await mkdir(path.join(env.source, relativePath), { recursive: true });
  await writeFile(path.join(env.source, relativePath, "service.txt"), "backend\n");
  execFileSync("git", ["-C", env.source, "add", "packages"]);
  execFileSync("git", ["-C", env.source, ...GIT, "commit", "-qm", "Replay fixture"]);
  const taskId = "01a00000-0000-7000-8000-000000000181";
  await grantAndCommit(env, { taskId, turnId: "turn-replay", projectFolder: relativePath, targetMode: "isolated-worktree" });
  const send = (callId) => env.native({ taskId, turnId: "turn-replay", callId, message: "same task",
    targetMode: "isolated-worktree", writeScope: { prefixes: ["service.txt"] }, intentId: "scoped_replay" });
  const first = await send("call-replay-1");
  assert.equal(first?.success, true, JSON.stringify(first));
  const sessions = env.calls.sessions.length, prompts = env.calls.prompts.length;
  const replay = await send("call-replay-2");
  const text = JSON.stringify(replay);
  assert.equal(text.includes("conflict"), false, "an identical replay is not a conflicting intent");
  assert.equal(env.calls.sessions.length, sessions, "a replay starts no second session");
  assert.equal(env.calls.prompts.length, prompts, "a replay sends no second prompt");
});

test("filesystem inputs are refused in a project-folder scope with a typed pre-contact code", async (t) => {
  // Working inputs resolve against the whole parent checkout through staging,
  // harness verification and the trusted-host launch check, so a folder scope
  // does not support them; only owned artifacts may cross that boundary.
  const env = await setup(t);
  const relativePath = "packages/backend";
  await mkdir(path.join(env.source, relativePath), { recursive: true });
  await mkdir(path.join(env.source, "packages/other"), { recursive: true });
  await writeFile(path.join(env.source, relativePath, "service.txt"), "backend\n");
  await writeFile(path.join(env.source, "packages/other", "secret.txt"), "sibling\n");
  execFileSync("git", ["-C", env.source, "add", "packages"]);
  execFileSync("git", ["-C", env.source, ...GIT, "commit", "-qm", "Inputs fixture"]);
  const taskId = "01a00000-0000-7000-8000-000000000179";
  await grantAndCommit(env, { taskId, turnId: "turn-inputs", projectFolder: relativePath, targetMode: "isolated-worktree" });
  for (const [name, source] of [["sibling", "packages/other/secret.txt"], ["in-scope", "packages/backend/service.txt"]]) {
    const refused = await env.native({ taskId, turnId: "turn-inputs", callId: `call-inputs-${name}`, message: "use the input",
      targetMode: "isolated-worktree", writeScope: { prefixes: ["service.txt"] }, intentId: `inputs_${name}`,
      extra: { inputs: [{ source, destination: "copied.txt", purpose: "working-baseline" }] } });
    assert.equal(refused?.success, false, name);
    const body = JSON.parse(refused.contentItems[0].text);
    assert.equal(body.code, "inputs-outside-project-folder", name);
    assert.equal(body.delivery, "not-dispatched", name);
    assert.equal(env.calls.sessions.length, 0, `${name} input refusal must precede any session`);
  }
});

test("an owner one-click start with a committed folder reaches the adapter with the granted subtree", async (t) => {
  const env = await setup(t);
  const relativePath = "backend";
  const folder = path.join(env.source, relativePath);
  await mkdir(folder);
  const taskId = "01a00000-0000-7000-8000-000000000173";
  await grantAndCommit(env, { taskId, turnId: "turn-one-click", projectFolder: relativePath, targetMode: "read-only" });
  const started = await env.host.startGrantedChild({ conversationId: taskId, agentKind: "pi",
    message: "Inspect backend", idempotencyKey: "one-click-folder-1" });
  assert.equal(started?.ok, true, JSON.stringify(started?.error ?? started?.code ?? null));
  assert.equal(env.calls.sessions[0]?.projectRoot, folder);
  assert.equal(started.json?.grantedStart?.projectFolder?.relativePath, relativePath);
  const grantView = await env.host.codexGrant({ conversationId: taskId, sourceThreadId: taskId, sourceTurnId: "turn-one-click", sourceHostId: "local" });
  assert.equal(grantView.json.agents[0].projectFolder.relativePath, relativePath, "the grant read names its effective folder");
});

for (const targetMode of ["isolated-worktree", "current-branch"]) test(`an owner one-click ${targetMode} start with a committed folder is confined to the granted subtree`, async (t) => {
  const env = await setup(t);
  const relativePath = "backend";
  const folder = path.join(env.source, relativePath);
  await mkdir(folder);
  await writeFile(path.join(folder, "service.txt"), "backend\n");
  await writeFile(path.join(env.source, "README.md"), "outside\n").catch(() => {});
  execFileSync("git", ["-C", env.source, "add", "."]);
  execFileSync("git", ["-C", env.source, ...GIT, "commit", "-qm", "One-click folder fixture"]);
  const taskId = `01a00000-0000-7000-8000-00000000018${targetMode === "current-branch" ? 2 : 1}`;
  await grantAndCommit(env, { taskId, turnId: "turn-one-click-w", projectFolder: relativePath, targetMode });
  const started = await env.host.startGrantedChild({ conversationId: taskId, agentKind: "pi",
    message: "Edit backend", idempotencyKey: `one-click-${targetMode}`,
    ...(targetMode === "current-branch" ? { acknowledgedDirectBranch: false } : {}) });
  assert.equal(started?.ok, true, JSON.stringify(started?.error ?? started?.code ?? null));
  assert.equal(started.json?.grantedStart?.projectFolder?.relativePath, relativePath);
  const session = env.calls.sessions[0];
  if (targetMode === "isolated-worktree") {
    assert.notEqual(session.target, folder);
    assert.equal(await readFile(path.join(session.target, "service.txt"), "utf8"), "backend\n");
    await assert.rejects(readFile(path.join(session.target, "README.md")), { code: "ENOENT" });
  } else {
    assert.equal(session.target, folder);
  }
});

test("resuming a scoped isolated child is refused before any checkout state changes", async (t) => {
  const taskId = "01a00000-0000-7000-8000-000000000174";
  const { env, child, leaf } = await scopedIsolatedChild(t, taskId);
  env.calls.failNextPrompt = true;
  await env.native({ taskId, turnId: "turn-scoped-1", callId: "call-scoped-fail", message: "fail now",
    targetMode: "isolated-worktree", intentId: "scoped_fail", writeScope: { prefixes: ["service.txt"] },
    extra: { child_id: child.childId } });
  const before = JSON.stringify((await env.record(child.childId)).worktree);
  await grantAndCommit(env, { taskId, turnId: "turn-scoped-3", projectFolder: "packages/backend", targetMode: "isolated-worktree" });
  const resumed = await env.native({ taskId, turnId: "turn-scoped-3", callId: "call-scoped-resume", message: "resume",
    targetMode: "isolated-worktree", intentId: "scoped_resume", writeScope: { prefixes: ["service.txt"] },
    extra: { resume_child_id: child.childId } });
  assert.equal(resumed?.success, false);
  assert.equal(JSON.stringify((await env.record(child.childId)).worktree), before, "the checkout record is untouched");
  assert.equal((await lstat(leaf)).isDirectory(), true, "the checkout stays for recovery");
});

test("a follow-up keeps its child's saved scope when a later turn grants a different project folder", async (t) => {
  const env = await setup(t);
  await mkdir(path.join(env.source, "backend"));
  const taskId = "01a00000-0000-7000-8000-000000000175";
  await grantAndCommit(env, { taskId, turnId: "turn-unscoped-1", targetMode: "read-only" });
  const first = await env.native({ taskId, turnId: "turn-unscoped-1", callId: "call-unscoped-1", message: "first",
    targetMode: "read-only", completion: "dispatch", intentId: "unscoped_first" });
  assert.equal(first?.success, true, JSON.stringify(first));
  const child = await onlyChild(env, taskId);
  await grantAndCommit(env, { taskId, turnId: "turn-unscoped-2", projectFolder: "backend", targetMode: "read-only" });
  const followUp = await env.native({ taskId, turnId: "turn-unscoped-2", callId: "call-unscoped-2", message: "second",
    targetMode: "read-only", completion: "dispatch", intentId: "unscoped_second", extra: { child_id: child.childId } });
  assert.equal(followUp?.success, true, "the later grant's folder must not refuse an unscoped child's follow-up");
});

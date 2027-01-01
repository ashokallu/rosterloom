// Provider-free checks for Claude Code's trusted full-host path: the pinned
// runtime descriptor, route registration, the explicit adapter/launcher
// separation, and one real stdio launch through the shared trusted-host
// transport. No provider, credential or installed Claude CLI is contacted.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFile, chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { beforeTransportRefusal, isBeforeTransportRefusal } from "./host-catalog-lease.mjs";
import { fileURLToPath } from "node:url";

import { createInMemoryTransportPair } from "../../scripts/acp/in-memory-transport.mjs";
import { ScriptedAgent } from "../../scripts/acp/lab/scripted-agent.mjs";
import { StdioJsonRpcTransport } from "../../scripts/acp/stdio-transport.mjs";
import { attachTrustedHostMcp } from "./host-trusted-host-mcp.mjs";
import { TRUSTED_HOST_SYSTEM_PROMPT_APPEND } from "../../scripts/acp/claude-notification-transport.mjs";
import { createClaudeReadOnlyAdapter } from "./host-claude-adapter.mjs";
import { CLAUDE_TRUSTED_HOST_ROUTE_ID } from "./host-claude-runtime.mjs";
import { createTrustedHostActiveRegistry, createTrustedHostRoutes, createTrustedHostSelection } from "./host-trusted-host-access.mjs";
import {
  createHostRetainedRuntime, createTrustedHostTransportForSelection, hostRetainedRuntimeDigest,
} from "./host-trusted-host-launch.mjs";

const scriptsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../scripts");
const revision = "a".repeat(64);
const modelId = "opus[1m]";
const effortId = "high";
const offered = [{ id: modelId, label: "Opus 5", effortOptions: [{ id: effortId, label: "High" }] }];
const catalogRevision = createHash("sha256").update(JSON.stringify(offered)).digest("hex");
const selection = { modelId, effortId, runtimeRevision: revision, catalogRevision };
const hostAccess = Object.freeze({ readHost: true, writeHost: true, runHostCommands: true,
  useHostNetwork: true });

function configOptions(current, { hostMode = true } = {}) {
  return [
    { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: current.mode,
      options: [{ value: "default", name: "Default" }, { value: "acceptEdits", name: "Accept edits" },
        ...(hostMode ? [{ value: "bypassPermissions", name: "Bypass permissions" }] : [])] },
    { id: "model", name: "Model", category: "model", type: "select", currentValue: current.model,
      options: [{ value: modelId, name: "Opus 5" }] },
    { id: "effort", name: "Effort", category: "thought_level", type: "select", currentValue: current.effort,
      options: [{ value: effortId, name: "High" }] },
  ];
}

// An in-memory Claude ACP peer. It records what the adapter asked for and, if
// asked, raises one native permission prompt during the turn.
function scriptedClaude({ hostMode = true, permissionPrompt = false, reply = "host reply" } = {}) {
  const pair = createInMemoryTransportPair();
  const current = { mode: "default", model: modelId, effort: effortId };
  const record = { newSession: null, permissionOutcome: null };
  let reaps = 0;
  pair.client.reap = async () => { reaps += 1; return { status: "CONFIRMED_EMPTY" }; };
  const agent = new ScriptedAgent(pair.agent, { handlers: {
    "session/new"(frame, peer) {
      record.newSession = structuredClone(frame.params);
      peer.sendResult(frame.id, { sessionId: "claude-host", configOptions: configOptions(current, { hostMode }) });
    },
    "session/set_config_option"(frame, peer) {
      current[frame.params.configId] = frame.params.value;
      peer.sendResult(frame.id, { configOptions: configOptions(current, { hostMode }) });
    },
    "session/prompt"(frame, peer) {
      void (async () => {
        if (permissionPrompt) {
          peer.sendRaw({ jsonrpc: "2.0", id: "perm-1", method: "session/request_permission", params: {
            sessionId: "claude-host",
            toolCall: { toolCallId: "bash-1", kind: "execute", status: "pending", title: "ps -e" },
            options: [{ optionId: "allow", name: "Allow once", kind: "allow_once" },
              { optionId: "always", name: "Always allow", kind: "allow_always" },
              { optionId: "reject", name: "Reject once", kind: "reject_once" }] } });
          for (let attempt = 0; attempt < 200 && record.permissionOutcome === null; attempt += 1) {
            const response = peer.responses.find((row) => row.id === "perm-1");
            if (response) record.permissionOutcome = response.result?.outcome ?? response.error ?? null;
            else await new Promise((resolve) => setTimeout(resolve, 5));
          }
        }
        peer.sendNotification("session/update", { sessionId: "claude-host",
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply } } });
        peer.sendResult(frame.id, { stopReason: "end_turn" });
      })().catch((error) => { peer.errors.push(error); peer.close("synthetic prompt failure"); });
    },
  } });
  return { transport: pair.client, agent, record, current, reaps: () => reaps };
}

async function claudeAdapter({ createConfinedTransport, createTrustedHostTransport, ownerHome = '/synthetic-owner' } = {}) {
  const adapter = await createClaudeReadOnlyAdapter({
    featureDir: scriptsDir,
    ownerHome,
    shutdownRuntime: async () => ({ confirmedEmpty: true, pendingStartupCount: 0, activeLeaseCount: 0 }),
    runtimeRole: { roleId: "claude-readonly-contributor", admittedBy: "fixture", evidence: "fixture" },
    verifyRuntime: async () => ({ eligible: true, adapterVersion: "0.100.0", cliVersion: "2.1.318",
      runtimeIdentityVerified: true, confinementVerified: true, runtimeRevision: revision }),
    resolveReadOnlyTarget: async () => "/workspace",
    probeModelOptions: async () => ({ modelOptions: offered, runtimeRevision: revision,
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
    createConfinedTransport: createConfinedTransport ?? (async () => {
      throw new Error("the confined launcher must not be reached");
    }),
    ...(createTrustedHostTransport === undefined ? {} : { createTrustedHostTransport }),
  });
  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  return adapter;
}

const opaqueSelection = Object.freeze({ snapshot() { return {}; } });

test("a Claude host selection never falls back to the confined launcher", async (t) => {
  const projectRoot = await realpath(await mkdtemp(path.join(os.tmpdir(), 'claude-host-project-')));
  t.after(() => rm(projectRoot, { recursive: true, force: true }));
  let confinedLaunches = 0;
  const countingConfined = async () => { confinedLaunches += 1; throw new Error("confined launch reached"); };

  // No host launcher injected: the adapter does not advertise the capability
  // and refuses an explicit selection instead of starting a sandbox.
  const plain = await claudeAdapter({ createConfinedTransport: countingConfined });
  assert.equal(plain.trustedHost, false);
  await assert.rejects(plain.createSession({ childId: "plain", parentTaskId: "task", targetMode: "read-only",
    target: "/workspace", projectRoot, selection,
    trustedHost: { selection: opaqueSelection } }), /host launcher is unavailable/u);
  assert.equal(confinedLaunches, 0);
  assert.equal((await plain.shutdown()).confirmedEmpty, true);

  const hostResults = [];
  const reaped = [];
  const adapter = await claudeAdapter({ createConfinedTransport: countingConfined,
    createTrustedHostTransport: async () => hostResults.shift() });
  assert.equal(adapter.trustedHost, true);
  const base = { parentTaskId: "task", targetMode: "read-only", target: "/workspace",
    projectRoot, selection, trustedHost: { selection: opaqueSelection } };

  await assert.rejects(adapter.createSession({ ...base, childId: "no-selection", trustedHost: {} }),
    /selection or host launcher is unavailable/u);

  const unproven = Object.assign(new Error("workspace overlap"), { code: "ACP_TRUSTED_HOST_CONCURRENCY_REFUSED" });
  hostResults.push({ ok: false, reason: "concurrency-refused", startupError: unproven });
  await assert.rejects(adapter.createSession({ ...base, childId: "unproven-refusal" }), (error) =>
    error.code === "CLAUDE_TRUSTED_HOST_LAUNCH_REFUSED" && !isBeforeTransportRefusal(error));
  const proven = beforeTransportRefusal(unproven);
  hostResults.push({ ok: false, reason: "concurrency-refused", startupError: proven });
  await assert.rejects(adapter.createSession({ ...base, childId: "prelaunch-refusal" }), (error) => error === proven);

  hostResults.push({ ok: false, reason: "selection-expired", detail: null, plan: null });
  await assert.rejects(adapter.createSession({ ...base, childId: "refused" }), (error) =>
    error.code === "CLAUDE_TRUSTED_HOST_LAUNCH_REFUSED" && error.launchReason === "selection-expired" &&
    /trusted host access: selection-expired/u.test(error.message));

  // A confined-shaped result from the host seam is not host access.
  const confinedShaped = createInMemoryTransportPair().client;
  confinedShaped.reap = async () => { reaped.push("confined-shaped"); return { status: "CONFIRMED_EMPTY" }; };
  hostResults.push({ confined: true, transport: confinedShaped });
  await assert.rejects(adapter.createSession({ ...base, childId: "confined-shaped" }),
    /did not confirm trusted host access/u);

  // A host launch whose CLI does not offer the host permission mode is
  // refused and reaped; it is not continued in a confined mode.
  const noHostMode = scriptedClaude({ hostMode: false });
  hostResults.push({ ok: true, transport: noHostMode.transport, hostAccess });
  await assert.rejects(adapter.createSession({ ...base, childId: "no-host-mode" }),
    /admitted bypassPermissions permission mode/u);
  assert.equal(noHostMode.reaps() >= 1, true);
  assert.deepEqual(reaped, ["confined-shaped"]);
  assert.equal(confinedLaunches, 0, "no host refusal reached the confined launcher");
  assert.equal(hostResults.length, 0);
  assert.equal((await adapter.shutdown()).confirmedEmpty, true);
});

test("an ordinary Claude session keeps its confined launcher, mode and tool boundary", async () => {
  let hostLaunches = 0;
  const confined = scriptedClaude();
  const adapter = await claudeAdapter({
    createConfinedTransport: async () => ({ confined: true, transport: confined.transport }),
    createTrustedHostTransport: async () => { hostLaunches += 1; throw new Error("host launch reached"); },
  });
  const created = await adapter.createSession({ childId: "ordinary", parentTaskId: "task",
    targetMode: "read-only", target: "/workspace", projectRoot: "/synthetic-project", selection });
  assert.equal(hostLaunches, 0);
  assert.equal(created.accessMode, undefined);
  assert.equal(confined.current.mode, "default");
  assert.equal(confined.record.newSession.cwd, "/workspace");
  assert.deepEqual(confined.record.newSession._meta.claudeCode.options.tools, ["Read", "Glob", "Grep"]);
  assert.equal((await adapter.shutdown()).confirmedEmpty, true);
  confined.agent.assertHealthy();
});

test("Claude host authority is independent of the workspace target", async (t) => {
  const projectRoot = await realpath(await mkdtemp(path.join(os.tmpdir(), 'claude-host-project-')));
  t.after(() => rm(projectRoot, { recursive: true, force: true }));
  const clone = path.join(projectRoot, 'clone'); await mkdir(clone);
  const launches = [];
  const peers = [];
  const adapter = await claudeAdapter({ ownerHome: projectRoot, createTrustedHostTransport: async (params) => {
    launches.push(params);
    const peer = scriptedClaude({ permissionPrompt: true });
    peers.push(peer);
    return { ok: true, transport: peer.transport, hostAccess, usageHome: "/tmp/should-not-be-read" };
  } });
  const trustedHost = { selection: opaqueSelection };
  const worktree = { lifecycleState: "active", path: clone };
  const checkoutWriterProof = { checkoutPath: projectRoot };
  const cases = [
    ["read-only", { targetMode: "read-only", target: "/workspace", projectRoot }, projectRoot],
    ["isolated-worktree", { targetMode: "isolated-worktree", target: worktree.path, worktree,
      projectRoot: null, writerScopeAuthority: { schema: 1, isCurrent: () => true } }, worktree.path],
    ["current-branch", { targetMode: "current-branch", target: projectRoot,
      projectRoot, checkoutWriterProof,
      verifyCurrentCheckout: async () => checkoutWriterProof }, projectRoot],
  ];
  for (const [index, [label, target, cwd]] of cases.entries()) {
    const childId = `host-${label}`;
    const created = await adapter.createSession({ childId, parentTaskId: "task", selection, trustedHost, ...target });
    const peer = peers[index];
    assert.equal(launches[index].trustedHost, trustedHost, label);
    assert.equal(launches[index].modelId, modelId, label);
    assert.deepEqual(launches[index].workspaceClaim, { targetMode: label, root: cwd }, label);
    assert.doesNotThrow(() => launches[index].assertTargetCurrent());
    assert.equal(created.accessMode, "trusted-full-host", label);
    assert.deepEqual(created.hostAccess, hostAccess, label);
    assert.equal(peer.record.newSession.cwd, cwd, label);
    assert.equal(peer.current.mode, "bypassPermissions", label);
    assert.deepEqual(peer.record.newSession._meta, { systemPrompt: { append: TRUSTED_HOST_SYSTEM_PROMPT_APPEND } }, label);
    let captured;
    const sent = await adapter.sendMessage({ childId, sessionId: created.sessionId, jobId: created.jobId,
      text: "inspect the host", verifyCurrentCheckout: target.verifyCurrentCheckout,
      captureUsageArtifact: async artifact => { captured = artifact; return null; } });
    assert.equal(sent.turnComplete, true, label);
    assert.equal(sent.messages[0].text, "host reply", label);
    assert.deepEqual(captured, { agentKind: 'claude', root: projectRoot, sessionId: created.sessionId }, label);
    assert.deepEqual(sent.usageArtifact, captured, label);
    // The owner's selection is the permission input; the answer is one-shot.
    assert.deepEqual(peer.record.permissionOutcome, { outcome: "selected", optionId: "allow" }, label);
    const cancelled = await adapter.cancel({ childId, sessionId: created.sessionId, jobId: sent.nextJobId });
    assert.equal(cancelled.reconciled, true, label);
    peer.agent.assertHealthy();
  }
  await assert.rejects(adapter.createSession({ childId: "host-no-project", parentTaskId: "task", selection,
    trustedHost, targetMode: "read-only", target: "/workspace", projectRoot: null }),
  /exact host directory/u);
  await assert.rejects(adapter.createSession({ childId: "host-stale-clone", parentTaskId: "task", selection,
    trustedHost, targetMode: "isolated-worktree", target: worktree.path,
    worktree: { ...worktree, lifecycleState: "released" } }), /exact host directory/u);
  assert.equal(launches.length, cases.length, "an invalid host directory reaches no launcher");
  assert.equal((await adapter.shutdown()).confirmedEmpty, true);
});

test("Claude host launch refuses stale targets before prompting", async (t) => {
  const projectRoot = await realpath(await mkdtemp(path.join(os.tmpdir(), 'claude-host-project-')));
  t.after(() => rm(projectRoot, { recursive: true, force: true }));
  const clone = path.join(projectRoot, 'clone'); await mkdir(clone);
  const launches = [], peers = [];
  const adapter = await claudeAdapter({ createTrustedHostTransport: async params => {
    launches.push(params); const peer = scriptedClaude(); peers.push(peer);
    return { ok: true, transport: peer.transport, hostAccess };
  } });
  const trustedHost = { selection: opaqueSelection };
  const worktree = { lifecycleState: "active", path: clone };
  await assert.rejects(adapter.createSession({ childId: "stale-clone", parentTaskId: "task", selection, trustedHost,
    targetMode: "isolated-worktree", target: worktree.path, worktree,
    writerScopeAuthority: { schema: 1, isCurrent: () => false } }), /ACP_WRITER_TARGET_AUTHORIZATION_CHANGED/);
  assert.equal(launches.length, 0);
  const proof = { checkoutPath: projectRoot, headCommit: "a".repeat(40) };
  let checks = 0;
  await assert.rejects(adapter.createSession({ childId: "stale-checkout", parentTaskId: "task", selection, trustedHost,
    targetMode: "current-branch", target: proof.checkoutPath, projectRoot: proof.checkoutPath,
    checkoutWriterProof: proof, verifyCurrentCheckout: async () => ++checks === 1 ? proof :
      { ...proof, headCommit: "b".repeat(40) } }), /CURRENT_CHECKOUT_PROMPT_AUTHORIZATION_CHANGED/);
  assert.equal(launches.length, 1);
  assert.equal(peers[0].record.newSession, null, "changed checkout is rejected before ACP session creation");
  await adapter.shutdown();
});

test("a selected Claude host session runs the selected runtime as the desktop user over real stdio", async (t) => {
  if (process.platform !== "linux" || typeof process.getuid !== "function") {
    t.skip("the trusted-host launcher observes Linux /proc identities");
    return;
  }
  const root = await mkdtemp(path.join(os.tmpdir(), "claude-trusted-host-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = path.join(root, "project");
  await mkdir(project);
  const useHostMcp = process.execPath.endsWith("/resources/cua_node/bin/node");
  // Launcher-level fixture only: a user-owned copy of the test runner's Node
  // stands in for the retained executable so the shared transport, adapter and
  // lifecycle run for real without a provider. Production uses the selected
  // system runtime and verifies its dependency identity before launch.
  const node = path.join(root, "retained-node");
  await copyFile(process.execPath, node);
  await chmod(node, 0o755);
  const sentinel = path.join(root, "host-sentinel.json");
  const script = String.raw`
    const fs = require("node:fs");
    const readline = require("node:readline");
    const rl = readline.createInterface({ input: process.stdin });
    const send = (value) => process.stdout.write(JSON.stringify(value) + "\n");
    const state = { mode: "default", model: "opus[1m]", effort: "high" };
    let newSession = null;
    const options = () => [
      { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: state.mode,
        options: [{ value: "default", name: "Default" }, { value: "bypassPermissions", name: "Bypass" }] },
      { id: "model", name: "Model", category: "model", type: "select", currentValue: state.model,
        options: [{ value: "opus[1m]", name: "Opus 5" }] },
      { id: "effort", name: "Effort", category: "thought_level", type: "select", currentValue: state.effort,
        options: [{ value: "high", name: "High" }] },
    ];
    rl.on("line", (line) => {
      const frame = JSON.parse(line);
      if (frame.method === "initialize") {
        send({ jsonrpc: "2.0", id: frame.id, result: { protocolVersion: 1,
          agentCapabilities: { sessionCapabilities: { close: {} } } } });
      } else if (frame.method === "session/new") {
        newSession = frame.params;
        send({ jsonrpc: "2.0", id: frame.id, result: { sessionId: "claude-real-host", configOptions: options() } });
      } else if (frame.method === "session/set_config_option") {
        state[frame.params.configId] = frame.params.value;
        send({ jsonrpc: "2.0", id: frame.id, result: { configOptions: options() } });
      } else if (frame.method === "session/prompt") {
        fs.writeFileSync(process.env.CLAUDE_HOST_SENTINEL, JSON.stringify({ uid: process.getuid(),
          sessionCwd: newSession.cwd, mode: state.mode, meta: newSession._meta,
          mcpNames: newSession.mcpServers.map(server => server.name),
          cli: process.env.CLAUDE_CODE_EXECUTABLE }));
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "claude-real-host",
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "claude host ok" } } } });
        send({ jsonrpc: "2.0", id: frame.id, result: { stopReason: "end_turn" } });
      } else if (frame.method === "session/close") {
        send({ jsonrpc: "2.0", id: frame.id, result: {} });
      }
    });
    process.stdin.on("end", () => process.exit(0));
  `;
  const retained = await createHostRetainedRuntime({
    routeId: CLAUDE_TRUSTED_HOST_ROUTE_ID, agentKind: "claude-code", modelId, effortId,
    command: node, args: ["-e", script], cwd: root,
    env: { PATH: "/usr/bin:/bin", CLAUDE_HOST_SENTINEL: sentinel,
      CLAUDE_CODE_EXECUTABLE: path.join(root, "pinned-claude"), DISABLE_AUTOUPDATER: "1" },
    executableSha256: createHash("sha256").update(await readFile(node)).digest("hex"),
    dependencyClosureDigest: "c".repeat(64),
    authorizedUid: process.getuid(), expiresAt: Date.now() + 120_000,
  });
  assert.equal(retained.ok, true, retained.reason);
  const routes = createTrustedHostRoutes();
  routes.register("claude-code", { routeId: CLAUDE_TRUSTED_HOST_ROUTE_ID, accessModes: ["trusted-full-host"],
    runtimeDigest: retained.runtime.runtimeDigest, runtimeDescriptor: retained.runtime,
    launchReady: true, launchReason: "provider-free Claude host fixture is ready" });
  const agentConfig = { kind: "claude-code", modelId, effortId };
  const grant = { active: true, taskId: "claude-task", turnId: "claude-turn", ownerEpoch: 1,
    agentConfigs: [agentConfig] };
  const minted = createTrustedHostSelection({ currentGrant: () => grant,
    route: routes.get(CLAUDE_TRUSTED_HOST_ROUTE_ID), agentConfig, osUid: process.getuid(),
    bootId: (await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim() });
  assert.equal(minted.ok, true, minted.reason);

  let confinedLaunches = 0;
  let hostLaunches = 0;
  const activeRegistry = createTrustedHostActiveRegistry();
  const adapter = await claudeAdapter({
    createConfinedTransport: async () => { confinedLaunches += 1; throw new Error("confined launch reached"); },
    createTrustedHostTransport: async ({ trustedHost, childId, workspaceClaim, assertTargetCurrent }) => {
      hostLaunches += 1;
      const launched = await createTrustedHostTransportForSelection({ selection: trustedHost?.selection, routes,
        sessionId: childId, StdioJsonRpcTransport, workspaceClaim, activeRegistry,
        assertSelectionCurrent: assertTargetCurrent, readyTimeoutMs: 10_000 });
      if (!launched.ok || !useHostMcp) return launched;
      const transport = await attachTrustedHostMcp(launched.transport, {
        featureDir: path.dirname(fileURLToPath(import.meta.url)), coreDir: path.join(scriptsDir, 'acp'),
        projectRoot: project, workspaceClaim, childId, route: 'claude-code', assertTargetCurrent,
        env: { HOME: root, XDG_CONFIG_HOME: path.join(root, 'config') },
      });
      return { ...launched, transport };
    },
  });
  t.after(() => adapter.shutdown());
  const trustedHost = Object.freeze({ selection: minted.selection });
  const created = await adapter.createSession({ childId: "claude-real-host-child", parentTaskId: "claude-task",
    targetMode: "read-only", target: "/workspace", projectRoot: project, selection, trustedHost });
  assert.equal(created.accessMode, "trusted-full-host");
  assert.equal(created.hostAccess.runHostCommands, true);
  const sent = await adapter.sendMessage({ childId: "claude-real-host-child", sessionId: created.sessionId,
    jobId: created.jobId, text: "return provider-free host evidence" });
  assert.equal(sent.turnComplete, true);
  assert.equal(sent.messages[0].text, "claude host ok");
  assert.deepEqual(JSON.parse(await readFile(sentinel, "utf8")), {
    uid: process.getuid(), sessionCwd: project, mode: "bypassPermissions",
    meta: { systemPrompt: { append: TRUSTED_HOST_SYSTEM_PROMPT_APPEND } },
    mcpNames: useHostMcp ? ["codex-project-tools"] : [],
    cli: path.join(root, "pinned-claude"),
  });
  const cancelled = await adapter.cancel({ childId: "claude-real-host-child", sessionId: created.sessionId,
    jobId: sent.nextJobId });
  assert.equal(cancelled.reconciled, true, "the owned process group was confirmed empty");
  assert.equal(cancelled.cancelled, true);

  // Revoking the owner's selection stops new host work; nothing falls back.
  minted.selection.revoke("fixture revocation");
  await assert.rejects(adapter.createSession({ childId: "claude-after-revoke", parentTaskId: "claude-task",
    targetMode: "read-only", target: "/workspace", projectRoot: project, selection, trustedHost }),
  (error) => error.code === "ACP_TRUSTED_HOST_SELECTION_RETIRED" &&
    error.launchReason === "selection-not-ready" && /fixture revocation/u.test(error.message) &&
    isBeforeTransportRefusal(error));
  assert.equal(hostLaunches, 2);
  assert.equal(confinedLaunches, 0);
  assert.equal((await adapter.shutdown()).confirmedEmpty, true);
});
